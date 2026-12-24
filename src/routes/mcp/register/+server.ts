import { error, json } from '@sveltejs/kit';
import { mcpEnabled, OAuthError, registerClient } from '$lib/server/mcp/auth';
import type { RequestHandler } from './$types';

/** Dynamic client registration: Claude introduces itself before sign-in. Grants nothing by itself. */
export const POST: RequestHandler = async ({ request }) => {
	if (!mcpEnabled()) error(404, 'Not found');
	try {
		return json(await registerClient(await request.json().catch(() => null)), { status: 201, headers: { 'Cache-Control': 'no-store' } });
	} catch (err) {
		if (!(err instanceof OAuthError)) throw err;
		return json({ error: err.code, error_description: err.message }, { status: 400 });
	}
};
