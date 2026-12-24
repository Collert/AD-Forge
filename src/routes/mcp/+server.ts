import { error, json } from '@sveltejs/kit';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { appOrigin } from '$lib/server/customer-account';
import { authenticate, mcpEnabled, SCOPE } from '$lib/server/mcp/auth';
import { createMcpServer } from '$lib/server/mcp/tools';
import type { RequestHandler } from './$types';

/**
 * The admin MCP server (see docs/mcp.md). Every request needs an admin's
 * bearer token. Stateless: each request gets its own server.
 */
export const POST: RequestHandler = async ({ request, url }) => {
	if (!mcpEnabled()) error(404, 'Not found');
	const origin = appOrigin(url);
	const admin = await authenticate(request);
	if (!admin) {
		// The header is how Claude finds out where to sign in.
		const invalid = request.headers.has('authorization') ? ', error="invalid_token"' : '';
		return json(
			{ error: 'unauthorized' },
			{ status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"${invalid}` } }
		);
	}

	const server = createMcpServer(admin, origin);
	const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
	await server.connect(transport);
	return transport.handleRequest(request);
};
