import { error, json } from '@sveltejs/kit';
import { appOrigin } from '$lib/server/customer-account';
import { mcpEnabled, resourceUrl, SCOPE } from '$lib/server/mcp/auth';
import type { RequestHandler } from './$types';

/** Tells MCP clients where to sign in (RFC 9728), at the root and at .../mcp. */
export const GET: RequestHandler = ({ url, params }) => {
	if (!mcpEnabled() || (params.path && params.path !== 'mcp')) error(404, 'Not found');
	return json({
		resource: resourceUrl(url),
		authorization_servers: [appOrigin(url)],
		scopes_supported: [SCOPE],
		bearer_methods_supported: ['header'],
		resource_name: 'AD-Forge Admin'
	});
};
