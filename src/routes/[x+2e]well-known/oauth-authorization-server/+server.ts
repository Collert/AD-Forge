import { error, json } from '@sveltejs/kit';
import { appOrigin } from '$lib/server/customer-account';
import { mcpEnabled, SCOPE } from '$lib/server/mcp/auth';
import type { RequestHandler } from './$types';

/** The admin MCP server's OAuth endpoints (RFC 8414). */
export const GET: RequestHandler = ({ url }) => {
	if (!mcpEnabled()) error(404, 'Not found');
	const origin = appOrigin(url);
	return json({
		issuer: origin,
		authorization_endpoint: `${origin}/mcp/authorize`,
		token_endpoint: `${origin}/mcp/token`,
		registration_endpoint: `${origin}/mcp/register`,
		response_types_supported: ['code'],
		grant_types_supported: ['authorization_code', 'refresh_token'],
		code_challenge_methods_supported: ['S256'],
		token_endpoint_auth_methods_supported: ['none'],
		scopes_supported: [SCOPE]
	});
};
