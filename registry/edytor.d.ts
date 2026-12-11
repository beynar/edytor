/**
 * In this repository the registry's `edytor` imports are the package's
 * source (`src/lib`), as `vite.config.ts` resolves them; in an app they are
 * the installed package.
 */
declare module 'edytor' {
	export * from '$lib/index.js';
}
declare module 'edytor/core' {
	export * from '$lib/core-entry.js';
}
declare module 'edytor/svelte' {
	export * from '$lib/svelte/index.js';
}
declare module 'edytor/react' {
	export * from '$lib/react/index.js';
}
declare module 'edytor/collab' {
	export * from '$lib/collab-entry.js';
}
declare module 'edytor/review' {
	export * from '$lib/review/index.js';
}
declare module 'edytor/ai' {
	export * from '$lib/ai/index.js';
}
declare module 'edytor/ai/agent' {
	export * from '$lib/ai/agent.js';
}
declare module 'edytor/export' {
	export * from '$lib/export/index.js';
}
declare module 'edytor/migrate' {
	export * from '$lib/crdt/v9/migrate.js';
}
declare module 'edytor/themes/notion.css';
