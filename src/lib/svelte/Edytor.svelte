<script lang="ts" module>
	export { useEdytor, type SvelteBlockDef, type SvelteMarkDef } from './mount.svelte.js';
</script>

<script lang="ts">
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import { createEditor } from '../core/editor.js';
	import type { DocBackend, Editor, JsonDoc, KeyHandler, Plugin } from '../core/types.js';
	import {
		adaptBlocks,
		adaptMarks,
		attachEdytor,
		setEdytorContext,
		type SvelteBlockDef,
		type SvelteMarkDef
	} from './mount.svelte.js';

	let {
		backend,
		initial,
		plugins,
		blocks,
		marks,
		keymap,
		defaultBlockType,
		placeholder,
		readonly = false,
		translate = 'no',
		spellcheck = true,
		autocorrect = 'off',
		autocomplete = 'off',
		autocapitalize,
		'aria-label': ariaLabel,
		class: className = '',
		children,
		editor = $bindable<Editor | undefined>(undefined)
	}: {
		backend?: DocBackend;
		initial?: JsonDoc;
		plugins?: readonly Plugin[];
		blocks?: Record<string, SvelteBlockDef>;
		marks?: Record<string, SvelteMarkDef>;
		keymap?: Record<string, KeyHandler>;
		defaultBlockType?: string;
		placeholder?: string;
		readonly?: boolean;
		translate?: 'yes' | 'no';
		spellcheck?: boolean;
		autocorrect?: 'on' | 'off';
		autocomplete?: 'on' | 'off';
		autocapitalize?: 'on' | 'off' | 'none' | 'characters' | 'sentences' | 'words';
		'aria-label'?: string;
		class?: string;
		children?: Snippet<[{ editor: Editor }]>;
		editor?: Editor;
	} = $props();

	const ed = untrack(() =>
		createEditor({
			backend,
			initial,
			plugins,
			blocks: adaptBlocks(blocks),
			marks: adaptMarks(marks),
			keymap,
			defaultBlockType,
			placeholder,
			readonly
		})
	);
	editor = ed;
	setEdytorContext(ed);

	let lastReadonly = untrack(() => readonly);
	$effect(() => {
		if (readonly !== lastReadonly) {
			lastReadonly = readonly;
			ed.readonly = readonly;
		}
	});

	const attach = (node: HTMLDivElement) => attachEdytor(ed, node, autocorrect, autocomplete);

	onDestroy(() => {
		ed.destroy();
	});
</script>

<div
	class={className}
	aria-label={ariaLabel}
	{translate}
	{spellcheck}
	{autocapitalize}
	use:attach
></div>
{#if children}
	{@render children({ editor: ed })}
{/if}
