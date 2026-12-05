import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [svelte()],
	resolve: {
		conditions: ['browser']
	},
	test: {
		include: ['src/v9/__tests__/**/*.test.ts'],
		environment: 'jsdom'
	}
});
