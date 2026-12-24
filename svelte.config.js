import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	// Consult https://svelte.dev/docs/kit/integrations
	// for more information about preprocessors
	preprocess: vitePreprocess(),

	kit: {
		// A plain Node server (`node build`): quotes run OrcaSlicer, which serverless hosts can't.
		// Upload size is capped by the BODY_SIZE_LIMIT env var at runtime (see nixpacks.toml).
		adapter: adapter(),
		// Done in hooks.server.ts instead, identically except for the MCP token endpoint: OAuth clients
		// post forms to it from their own servers, with no Origin header, which this check always refuses.
		csrf: { checkOrigin: false }
	}
};

export default config;
