import { error, json } from '@sveltejs/kit';
import { exchangeToken, mcpEnabled, OAuthError } from '$lib/server/mcp/auth';
import type { RequestHandler } from './$types';

/**
 * OAuth token endpoint. Exempt from the cross-site form check in
 * hooks.server.ts, so it must never act on cookies.
 */
export const POST: RequestHandler = async ({ request, url }) => {
	if (!mcpEnabled()) error(404, 'Not found');
	const headers = { 'Cache-Control': 'no-store' };
	try {
		return json(await exchangeToken(new URLSearchParams(await request.text()), url), { headers });
	} catch (err) {
		if (!(err instanceof OAuthError)) throw err;
		return json({ error: err.code, error_description: err.message }, { status: 400, headers });
	}
};
