import { error, json } from '@sveltejs/kit';
import { mcpEnabled } from '$lib/server/mcp/auth';
import { receiveModel, UploadError } from '$lib/server/mcp/models';
import type { RequestHandler } from './$types';

/** Receive a model file as the raw request body, named by `?name=`. The link is the permission (see models.ts). */
export const PUT: RequestHandler = async ({ params, url, request }) => {
	if (!mcpEnabled()) error(404, 'Not found');
	// SvelteKit's Node server drops a body that comes without a type.
	if (!request.headers.has('content-type')) return json({ message: 'Send the file with the header Content-Type: application/octet-stream.' }, { status: 415 });
	try {
		const { fileName, size, triangles } = await receiveModel(params.id, params.token, url.searchParams.get('name') ?? '', request.body);
		return json({ ok: true, fileName, size, triangles });
	} catch (err) {
		if (err instanceof UploadError) return json({ message: err.message }, { status: err.status });
		// The Node server's own BODY_SIZE_LIMIT, when it's below ours.
		if ((err as { status?: number }).status === 413) return json({ message: 'The model is too large for this server.' }, { status: 413 });
		throw err;
	}
};
