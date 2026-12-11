import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

/** BASE_PATH from the environment ('' or '/repo-name'), without needing @types/node. */
function basePath(): '' | `/${string}` {
	const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
	const base = env?.BASE_PATH ?? '';
	if (base !== '' && !base.startsWith('/')) throw new Error(`BASE_PATH must start with "/": ${base}`);
	return base as '' | `/${string}`;
}

/** The commit being built: GitHub Actions sets GITHUB_SHA; local builds say "dev". */
function buildCommit(): string {
	const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
	const sha = env?.GITHUB_SHA ?? '';
	return /^[0-9a-f]{40}$/.test(sha) ? sha : 'dev';
}

export default defineConfig({
	define: {
		__APP_COMMIT__: JSON.stringify(buildCommit()),
		__APP_BUILT_AT__: JSON.stringify(new Date().toISOString())
	},
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// WebUSB only exists in the browser, so the app is a fully static, client-rendered page
			// (see src/routes/+layout.ts) that can be hosted anywhere that serves files over HTTPS.
			adapter: adapter(),

			// GitHub Pages serves the site from /<repo-name>/; the deploy workflow sets BASE_PATH.
			// Locally it is empty, so `npm run dev` and `npm run preview` work at the root.
			paths: { base: basePath() }
		})
	],
	test: {
		include: ['src/**/*.test.ts', 'bridge/src/**/*.test.ts'],
		environment: 'node'
	}
});
