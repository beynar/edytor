<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { createCrdtBackend } from '../crdt/backend.js';
	import { connectSync } from '../crdt/sync.js';
	import type { Editor, JsonDoc, KeyHandler, Plugin } from '../core/types.js';
	import Edytor, { type SvelteBlockDef, type SvelteMarkDef } from './Edytor.svelte';

	let {
		room,
		url,
		offline = true,
		token,
		user,
		initial,
		plugins,
		blocks,
		marks,
		keymap,
		defaultBlockType,
		placeholder,
		readonly = false,
		class: className = '',
		editor = $bindable<Editor | undefined>(undefined)
	}: {
		room: string;
		url: string;
		offline?: boolean;
		token?: string | (() => string | Promise<string>);
		user?: { name: string; color?: string };
		initial?: JsonDoc;
		plugins?: readonly Plugin[];
		blocks?: Record<string, SvelteBlockDef>;
		marks?: Record<string, SvelteMarkDef>;
		keymap?: Record<string, KeyHandler>;
		defaultBlockType?: string;
		placeholder?: string;
		readonly?: boolean;
		class?: string;
		editor?: Editor;
	} = $props();

	const backend = untrack(() => createCrdtBackend({ initial, defaultType: defaultBlockType }));
	const sync = untrack(() => connectSync(backend, { room, url, offline, token, user }));

	onDestroy(() => {
		sync.destroy();
		backend.destroy();
	});
</script>

<Edytor
	{backend}
	{plugins}
	{blocks}
	{marks}
	{keymap}
	{defaultBlockType}
	{placeholder}
	{readonly}
	class={className}
	bind:editor
/>
