import { error } from '@sveltejs/kit';
import { mcpEnabled } from '$lib/server/mcp/auth';
import { openUpload, UploadError } from '$lib/server/mcp/models';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, setHeaders }) => {
	if (!mcpEnabled()) error(404, 'Not found');
	setHeaders({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
	try {
		await openUpload(params.id, params.token);
	} catch (err) {
		if (err instanceof UploadError) error(err.status, err.message);
		throw err;
	}
};
