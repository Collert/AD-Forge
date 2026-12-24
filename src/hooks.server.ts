import { text, type Handle, type ServerInit } from '@sveltejs/kit';
import { getCatalog } from '$lib/server/catalog';
import { readSession } from '$lib/server/customer-account';

// Warm the catalog cache at startup so the first visitor doesn't wait on Shopify.
export const init: ServerInit = () => {
	getCatalog().catch((err) => console.error('Could not warm the catalog cache', err));
};

const FORM_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain', 'application/x-sveltekit-formdata'];

/**
 * SvelteKit's own cross-site form check (turned off in svelte.config.js), except for the MCP
 * token endpoint: it reads no cookies, so a cross-site post to it gains nothing.
 */
function isCrossSiteForm(request: Request, url: URL) {
	if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return false;
	const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
	return FORM_TYPES.includes(type) && request.headers.get('origin') !== url.origin && url.pathname !== '/mcp/token';
}

// The signed-in customer (if any), refreshed when their access token has expired.
export const handle: Handle = async ({ event, resolve }) => {
	if (isCrossSiteForm(event.request, event.url)) return text(`Cross-site ${event.request.method} form submissions are forbidden`, { status: 403 });
	event.locals.account = await readSession(event.cookies, event.url);
	return resolve(event);
};
