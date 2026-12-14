import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { edytorAlias } from './edytor-alias';

export default defineConfig({
	resolve: {
		alias: [
			...edytorAlias,
			{
				find: /^\$lib\/(.*)$/,
				replacement: fileURLToPath(new URL('./src/lib/$1', import.meta.url))
			},
			{ find: /^\$lib$/, replacement: fileURLToPath(new URL('./src/lib', import.meta.url)) }
		]
	},
	test: {
		include: ['src/tests/v9/**/*.oracle.{test,node}.ts'],
		environment: 'node',
		testTimeout: 120000
	}
});
