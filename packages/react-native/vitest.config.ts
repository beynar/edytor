import { defineConfig } from 'vitest/config';

// The unit lane of this package: Node, no DOM, no React Native. It runs with the
// repository's vitest and stays out of the root lanes (which read `src/` only).
export default defineConfig({
	// Run from the package's directory (`pnpm test` does): the root is the working directory.
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts'],
		restoreMocks: true
	}
});
