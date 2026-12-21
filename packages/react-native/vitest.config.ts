import { defineConfig } from 'vitest/config';

// The unit lane of this package: Node, no DOM, no React Native. It runs with the
// repository's vitest and stays out of the root lanes (which read `src/` only).
export default defineConfig({
	// The host tests install their native primitives with vi.mock. jsdom's import analysis
	// also needs to resolve this optional peer before the mock can run.
	plugins: [
		{
			name: 'native-peer',
			resolveId(id) {
				return id === 'react-native' || id === 'react-native-webview' ? '\0' + id : null;
			},
			load(id) {
				return id === '\0react-native' || id === '\0react-native-webview' ? 'export {}' : null;
			}
		}
	],
	// Run from the package's directory (`pnpm test` does): the root is the working directory.
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts'],
		restoreMocks: true
	}
});
