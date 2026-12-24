/**
 * Sign-in for the admin MCP server (/mcp): a small OAuth 2.1 authorization
 * server on top of the app's Shopify login. Claude registers itself, the admin
 * signs in with their store account and approves, and Claude gets tokens.
 *
 * Only the addresses in MCP_ADMIN_EMAILS can approve or use a connection. The
 * list is checked on every request, so removing an address cuts it off at once.
 * Unset: the MCP server is off.
 *
 * - Client ids are sealed descriptions of the client, so open registration
 *   stores nothing. Only Claude's callback and loopback addresses are accepted.
 * - Codes are single use, last a minute and need PKCE (S256).
 * - Tokens are random; only their hashes are kept, one file per connection in
 *   DATA_DIR/mcp/grants. Deleting a file ends that connection.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '$env/dynamic/private';
import { appOrigin } from '$lib/server/customer-account';
import { seal, unseal } from '$lib/server/seal';
import { dataDir } from '$lib/server/slicer/quotes';

export const SCOPE = 'forge:admin';

const CODE_MS = 60_000;
const ACCESS_MS = 3600_000;
const REFRESH_MS = 30 * 24 * 3600_000;
/** A just-replaced refresh token still works this long, in case its reply got lost. */
const REUSE_MS = 60_000;

/** The hosted Claude apps' OAuth callbacks. Claude Code uses a loopback address instead. */
const HOSTED_CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

export class OAuthError extends Error {
	constructor(
		readonly code: string,
		message: string
	) {
		super(message);
	}
}

// ---------- Who may use it ----------

function adminEmails() {
	return (env.MCP_ADMIN_EMAILS ?? '')
		.split(',')
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

export function mcpEnabled() {
	return adminEmails().length > 0;
}

export function isAdmin(email: string | null | undefined) {
	return !!email && adminEmails().includes(email.trim().toLowerCase());
}

export function resourceUrl(url: URL) {
	return `${appOrigin(url)}/mcp`;
}

// ---------- Clients ----------

export type Client = { kind: 'mcp-client'; name: string; redirectUris: string[] };

function isLoopback(uri: URL) {
	return uri.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname) && !uri.username && !uri.password && !uri.hash;
}

function allowedRedirect(uri: string) {
	return HOSTED_CALLBACKS.includes(uri) || (URL.canParse(uri) && isLoopback(new URL(uri)));
}

/** Loopback addresses match on any port: native apps pick a free one each time (RFC 8252). */
function sameRedirect(registered: string, given: string) {
	if (registered === given) return true;
	if (!URL.canParse(registered) || !URL.canParse(given)) return false;
	const [a, b] = [new URL(registered), new URL(given)];
	return isLoopback(a) && isLoopback(b) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/** Dynamic client registration (RFC 7591). */
export async function registerClient(input: unknown) {
	const body = (input ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
	const uris = body.redirect_uris;
	if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every((u) => typeof u === 'string' && u.length <= 200 && allowedRedirect(u))) {
		throw new OAuthError('invalid_redirect_uri', 'Only Claude apps can connect to this server.');
	}
	const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : 'Unnamed app';
	const client: Client = { kind: 'mcp-client', name, redirectUris: uris as string[] };
	return {
		client_id: await seal(client),
		client_id_issued_at: Math.floor(Date.now() / 1000),
		client_name: name,
		redirect_uris: client.redirectUris,
		grant_types: ['authorization_code', 'refresh_token'],
		response_types: ['code'],
		token_endpoint_auth_method: 'none',
		scope: SCOPE
	};
}

// ---------- Authorization ----------

export type AuthRequest = { clientId: string; client: Client; redirectUri: string; state: string | null; challenge: string };

/**
 * Read an authorization request. Throws an OAuthError; it carries no redirect,
 * as an error page is safer than bouncing to an address that isn't checked yet.
 */
export async function readAuthRequest(url: URL): Promise<AuthRequest> {
	const q = url.searchParams;
	const clientId = q.get('client_id') ?? '';
	const client = await unseal<Client>(clientId);
	// Other sealed values (session cookies) share the key, so check what it is.
	if (client?.kind !== 'mcp-client') throw new OAuthError('invalid_client', 'This app is not registered. Remove the connector and add it again.');
	const redirectUri = q.get('redirect_uri') ?? '';
	if (!allowedRedirect(redirectUri) || !client.redirectUris.some((r) => sameRedirect(r, redirectUri))) {
		throw new OAuthError('invalid_request', 'The return address does not match this app.');
	}
	if (q.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'Only the authorization code flow is supported.');
	const challenge = q.get('code_challenge') ?? '';
	if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) throw new OAuthError('invalid_request', 'PKCE with S256 is required.');
	checkResource(q.get('resource'), url);
	return { clientId, client, redirectUri, state: q.get('state'), challenge };
}

function checkResource(resource: string | null, url: URL) {
	if (resource && resource.replace(/\/$/, '') !== resourceUrl(url)) throw new OAuthError('invalid_target', 'Unknown resource.');
}

type Code = { email: string; request: AuthRequest; expires: number };
/** Waiting to be exchanged, by hash. In memory: they last a minute, and the app is one process. */
const codes = new Map<string, Code>();

/** The admin approved: a one-time code for the client, as the address to send the browser to. */
export function approve(request: AuthRequest, email: string): string {
	if (!isAdmin(email)) throw new OAuthError('access_denied', 'Not an admin.');
	const now = Date.now();
	for (const [key, c] of codes) if (c.expires < now) codes.delete(key);
	const code = secret();
	codes.set(hash(code), { email, request, expires: now + CODE_MS });
	return redirectTo(request, { code });
}

export function redirectTo(request: AuthRequest, params: Record<string, string>) {
	const to = new URL(request.redirectUri);
	for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
	if (request.state !== null) to.searchParams.set('state', request.state);
	return to.toString();
}

// ---------- Tokens ----------

type Hashed = { hash: string; expires: number };
type Grant = {
	email: string;
	clientName: string;
	clientHash: string;
	createdAt: string;
	access: Hashed[];
	refresh: Hashed;
	/** The refresh token before the current one. */
	previous?: Hashed;
	/** Hashes of older refresh tokens; one coming back means it was stolen. */
	spent: string[];
};

/** Exchange a code or refresh token (the /mcp/token endpoint). */
export async function exchangeToken(form: URLSearchParams, url: URL) {
	const clientId = form.get('client_id') ?? '';
	checkResource(form.get('resource'), url);
	switch (form.get('grant_type')) {
		case 'authorization_code': {
			const key = hash(form.get('code') ?? '');
			const code = codes.get(key);
			// Gone after the first try, right or wrong.
			codes.delete(key);
			if (
				!code ||
				code.expires < Date.now() ||
				code.request.clientId !== clientId ||
				code.request.redirectUri !== form.get('redirect_uri') ||
				createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== code.request.challenge ||
				!isAdmin(code.email)
			) {
				throw new OAuthError('invalid_grant', 'The code is invalid or has expired.');
			}
			await sweepGrants();
			const id = randomUUID();
			return issue(id, {
				email: code.email,
				clientName: code.request.client.name,
				clientHash: hash(clientId),
				createdAt: new Date().toISOString(),
				access: [],
				refresh: { hash: '', expires: 0 },
				spent: []
			});
		}
		case 'refresh_token':
			return refresh(form.get('refresh_token') ?? '', clientId);
		default:
			throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
	}
}

/** Refreshes in progress, by grant, so two at once can't both read the same state. */
const locks = new Map<string, Promise<unknown>>();

async function refresh(token: string, clientId: string) {
	const { id } = split(token);
	const run = (locks.get(id) ?? Promise.resolve()).then(async () => {
		const invalid = new OAuthError('invalid_grant', 'The refresh token is invalid or has expired.');
		const grant = await readGrant(id);
		if (!grant || grant.clientHash !== hash(clientId)) throw invalid;
		if (!isAdmin(grant.email)) {
			await rm(grantFile(id), { force: true });
			throw invalid;
		}
		if (matches(grant.refresh, token) || (grant.previous && matches(grant.previous, token))) return issue(id, grant);
		// A replaced token used again: someone else has a copy, so end the connection.
		if (grant.spent.includes(hash(token))) {
			console.warn(`MCP: a replaced refresh token of ${grant.email} was used again; connection ended.`);
			await rm(grantFile(id), { force: true });
		}
		throw invalid;
	});
	const settled = run.catch(() => {});
	locks.set(id, settled);
	try {
		return await run;
	} finally {
		if (locks.get(id) === settled) locks.delete(id);
	}
}

/** New tokens for a grant, replacing its refresh token. */
async function issue(id: string, grant: Grant) {
	const now = Date.now();
	const access = `${id}.${secret()}`;
	const refresh = `${id}.${secret()}`;
	const next: Grant = {
		...grant,
		access: [...grant.access.filter((a) => a.expires > now), { hash: hash(access), expires: now + ACCESS_MS }].slice(-10),
		refresh: { hash: hash(refresh), expires: now + REFRESH_MS },
		previous: grant.refresh.hash ? { hash: grant.refresh.hash, expires: now + REUSE_MS } : undefined,
		spent: [...grant.spent, grant.refresh.hash].filter(Boolean).slice(-1000)
	};
	const file = grantFile(id);
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
	await rename(`${file}.tmp`, file);
	return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: SCOPE };
}

/** The admin behind a request's bearer token, or null. */
export async function authenticate(request: Request): Promise<string | null> {
	const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
	if (!token) return null;
	const grant = await readGrant(split(token).id);
	return grant && isAdmin(grant.email) && grant.access.some((a) => matches(a, token)) ? grant.email : null;
}

// ---------- Helpers ----------

const grantsDir = () => path.join(dataDir(), 'mcp', 'grants');
const grantFile = (id: string) => path.join(grantsDir(), `${id}.json`);

async function readGrant(id: string): Promise<Grant | null> {
	if (!/^[0-9a-f-]{36}$/.test(id)) return null;
	return readFile(grantFile(id), 'utf8').then(
		(text) => JSON.parse(text) as Grant,
		() => null
	);
}

async function sweepGrants() {
	for (const file of await readdir(grantsDir()).catch(() => [])) {
		const id = file.replace(/\.json$/, '');
		const grant = await readGrant(id);
		if (grant && grant.refresh.expires < Date.now()) await rm(grantFile(id), { force: true });
	}
}

function split(token: string) {
	return { id: token.split('.', 1)[0] };
}

export function secret() {
	return randomBytes(32).toString('base64url');
}

export function hash(text: string) {
	return createHash('sha256').update(text).digest('hex');
}

function matches(stored: Hashed, token: string) {
	return stored.expires > Date.now() && sameHash(stored.hash, token);
}

/** Whether `token` hashes to `stored`. */
export function sameHash(stored: string, token: string) {
	const a = Buffer.from(stored);
	const b = Buffer.from(hash(token));
	return a.length === b.length && timingSafeEqual(a, b);
}
