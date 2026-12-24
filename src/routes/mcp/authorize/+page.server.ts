import { error, redirect } from '@sveltejs/kit';
import { approve, isAdmin, mcpEnabled, OAuthError, readAuthRequest, redirectTo } from '$lib/server/mcp/auth';
import type { Actions, PageServerLoad } from './$types';

async function read(url: URL) {
	if (!mcpEnabled()) error(404, 'Not found');
	try {
		return await readAuthRequest(url);
	} catch (err) {
		if (err instanceof OAuthError) error(400, err.message);
		throw err;
	}
}

/** Consent page. Uses the real store login only, never the dev placeholder customer. */
export const load: PageServerLoad = async ({ url, locals, setHeaders }) => {
	const request = await read(url);
	if (!locals.account) redirect(303, `/account/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
	// No framing, so another site can't trick an admin into clicking Allow. The referrer policy must not
	// be `no-referrer`: browsers would then post the form with `Origin: null`, which the cross-site check refuses.
	setHeaders({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'", 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
	const to = new URL(request.redirectUri);
	return {
		email: locals.account.email,
		admin: isAdmin(locals.account.email),
		clientName: request.client.name,
		returnHost: to.host,
		local: to.protocol === 'http:'
	};
};

export const actions: Actions = {
	default: async ({ url, locals, request }) => {
		const auth = await read(url);
		const email = locals.account?.email;
		if (!email || !isAdmin(email)) error(403, 'This account is not an AD-Forge admin.');
		const allowed = (await request.formData()).get('decision') === 'allow';
		redirect(303, allowed ? approve(auth, email) : redirectTo(auth, { error: 'access_denied' }));
	}
};
