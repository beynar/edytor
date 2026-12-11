<script lang="ts" module>
	export { useEdytor, type SvelteBlockDef, type SvelteMarkDef } from './mount.svelte.js';
</script>

<script lang="ts">
	import { BROWSER } from 'esm-env';
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import { buildEditor } from '../core/editor.js';
	import type { DocBackend, Editor, JsonDoc, KeyHandler, Plugin } from '../core/types.js';
	import { staticTree, staticTreeFromEditor } from '../ssr/tree.js';
	import { createRenderer } from '../view/render.js';
	import {
		adaptBlocks,
		adaptMarks,
		attachEdytor,
		setEdytorContext,
		type SvelteBlockDef,
		type SvelteMarkDef
	} from './mount.svelte.js';
	import SsrNodes from './SsrNodes.svelte';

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
		ssr,
		ssrDoc,
		previewBackend = null,
		id,
		'aria-label': ariaLabel,
		'aria-labelledby': ariaLabelledby,
		'aria-describedby': ariaDescribedby,
		class: className = '',
		children,
		editor = $bindable<Editor | undefined>(undefined)
	}: {
		backend: DocBackend;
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
		ssr?: boolean;
		ssrDoc?: JsonDoc;
		previewBackend?: DocBackend | null;
		id?: string;
		'aria-label'?: string;
		'aria-labelledby'?: string;
		'aria-describedby'?: string;
		class?: string;
		children?: Snippet<[{ editor: Editor }]>;
		editor?: Editor;
	} = $props();

	const ed = untrack(() =>
		buildEditor(backend, {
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

	let lastRo = untrack(() => readonly);
	$effect(() => {
		if (readonly !== lastRo) ed.readonly = lastRo = readonly;
	});

	const attach = (node: HTMLDivElement, pb: DocBackend | null) => {
		let cleanup: (() => void) | undefined;
		const mountMode = (next: DocBackend | null) => {
			cleanup?.();
			if (next) {
				const ped = untrack(() =>
					buildEditor(next, {
						blocks: Object.fromEntries(ed.blocks),
						marks: Object.fromEntries(ed.marks),
						atoms: Object.fromEntries(ed.atoms),
						defaultBlockType,
						readonly: true
					})
				);
				node.contentEditable = 'false';
				const r = createRenderer(ped, node);
				r.renderAll();
				cleanup = () => {
					r.destroy();
					ped.destroy();
				};
			} else {
				const handle = attachEdytor(
					ed,
					node,
					untrack(() => autocorrect),
					untrack(() => autocomplete)
				);
				cleanup = () => handle.destroy();
			}
		};
		mountMode(pb);
		return {
			update: (next: DocBackend | null) => {
				if (next !== pb) {
					pb = next;
					mountMode(pb);
				}
			},
			destroy: () => {
				cleanup?.();
				cleanup = undefined;
			}
		};
	};

	onDestroy(ed.destroy);
</script>

<div
	{id}
	class={className}
	data-edytor=""
	aria-busy={previewBackend ? true : undefined}
	aria-label={ariaLabel}
	aria-labelledby={ariaLabelledby}
	aria-describedby={ariaDescribedby}
	{translate}
	{spellcheck}
	{autocapitalize}
	use:attach={previewBackend}
>
	{#if !BROWSER && ssr !== false}
		<SsrNodes nodes={ssrDoc ? staticTree(ssrDoc, ed) : staticTreeFromEditor(ed)} />
	{/if}
</div>
{#if children && !previewBackend}
	{@render children({ editor: ed })}
{/if}
