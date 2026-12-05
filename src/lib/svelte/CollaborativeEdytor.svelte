<script lang="ts">
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import { createCrdtBackend } from '../crdt/v9/backend.js';
	import { createPresence, type PresenceHandle } from '../crdt/v9/presence.js';
	import { connectSync } from '../crdt/v9/sync.js';
	import type { BlockId, Editor, JsonDoc, KeyHandler, Plugin } from '../core/types.js';
	import { BLOCK_ATTR, CONTENT_ATTR } from '../view/domSelection.js';
	import { mountRemoteCarets } from '../view/remoteCarets.js';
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
		'aria-label': ariaLabel,
		class: className = '',
		children,
		editor = $bindable<Editor | undefined>(undefined),
		presence = $bindable<PresenceHandle | undefined>(undefined)
	}: {
		room: string;
		url?: string;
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
		'aria-label'?: string;
		class?: string;
		children?: Snippet<[{ editor: Editor }]>;
		editor?: Editor;
		presence?: PresenceHandle;
	} = $props();

	const backend = untrack(() => createCrdtBackend({ initial, defaultType: defaultBlockType }));
	const sync = untrack(() => connectSync(backend, { room, url, offline, token, user }));

	let wrapper = $state.raw<HTMLDivElement | undefined>(undefined);

	const contentOf = (root: HTMLElement, id: BlockId): HTMLElement | undefined => {
		const blockEl = root.querySelector(`[${BLOCK_ATTR}="${id.replace(/["\\]/g, '\\$&')}"]`);
		if (!blockEl) return undefined;
		for (const el of blockEl.querySelectorAll(`[${CONTENT_ATTR}]`)) {
			if (el.closest(`[${BLOCK_ATTR}]`) === blockEl) return el as HTMLElement;
		}
		return undefined;
	};

	$effect(() => {
		const ed = editor;
		const host = wrapper;
		if (!ed) return;
		const p = createPresence(
			ed,
			sync.awareness,
			untrack(() => user)
		);
		presence = p;
		const editorEl = host?.querySelector('[data-v9-editor]') as HTMLElement | null;
		const carets =
			host && editorEl ? mountRemoteCarets(ed, host, (id) => contentOf(editorEl, id), p) : null;
		return () => {
			carets?.destroy();
			p.destroy();
			presence = undefined;
		};
	});

	$effect(() => {
		if (!user) return;
		const prev = sync.awareness.getLocalState()?.user;
		const prevColor =
			typeof prev === 'object' &&
			prev !== null &&
			typeof (prev as Record<string, unknown>).color === 'string'
				? ((prev as Record<string, unknown>).color as string)
				: undefined;
		const color = user.color ?? prevColor;
		sync.awareness.setLocalStateField('user', { name: user.name, ...(color ? { color } : {}) });
	});

	onDestroy(() => {
		sync.destroy();
		backend.destroy();
	});
</script>

<div style="position:relative" bind:this={wrapper}>
	<Edytor
		{backend}
		{plugins}
		{blocks}
		{marks}
		{keymap}
		{defaultBlockType}
		{placeholder}
		{readonly}
		aria-label={ariaLabel}
		class={className}
		{children}
		bind:editor
	/>
</div>
