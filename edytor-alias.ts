import { fileURLToPath } from 'node:url';

/**
 * The registry's source (`registry/`) imports the package by its published
 * name, as the app it is copied into does: in this repository that name is
 * src/lib (the app, the unit, DOM and CRDT lanes all resolve it here, never
 * through a built `dist/`).
 */
export const edytorAlias = [
	{ find: /^edytor$/, replacement: fileURLToPath(new URL('./src/lib/index.ts', import.meta.url)) },
	{
		find: /^edytor\/core$/,
		replacement: fileURLToPath(new URL('./src/lib/core-entry.ts', import.meta.url))
	},
	{
		find: /^edytor\/svelte$/,
		replacement: fileURLToPath(new URL('./src/lib/svelte/index.ts', import.meta.url))
	},
	{
		find: /^edytor\/react$/,
		replacement: fileURLToPath(new URL('./src/lib/react/index.ts', import.meta.url))
	},
	{
		find: /^edytor\/collab$/,
		replacement: fileURLToPath(new URL('./src/lib/collab-entry.ts', import.meta.url))
	},
	{
		find: /^edytor\/review$/,
		replacement: fileURLToPath(new URL('./src/lib/review/index.ts', import.meta.url))
	},
	{
		find: /^edytor\/ai$/,
		replacement: fileURLToPath(new URL('./src/lib/ai/index.ts', import.meta.url))
	},
	{
		find: /^edytor\/ai\/agent$/,
		replacement: fileURLToPath(new URL('./src/lib/ai/agent.ts', import.meta.url))
	},
	{
		find: /^edytor\/export$/,
		replacement: fileURLToPath(new URL('./src/lib/export/index.ts', import.meta.url))
	},
	{
		find: /^edytor\/themes\/(.*)$/,
		replacement: fileURLToPath(new URL('./src/lib/themes/$1', import.meta.url))
	}
];
