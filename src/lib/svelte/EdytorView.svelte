<script lang="ts" module>
	export { useEdytor, type SvelteBlockDef, type SvelteMarkDef } from './mount.svelte.js';
</script>

<script lang="ts">
	import { BROWSER } from 'esm-env';
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import { buildEditor } from '../core/editor.js';
	import type {
		BlockDef,
		DocBackend,
		Editor,
		JsonDoc,
		KeyHandler,
		MarkDef,
		Plugin
	} from '../core/types.js';
	import { staticTree, staticTreeFromEditor } from '../ssr/tree.js';
	import { createRenderer } from '../view/render.js';
	import {
		adaptDefs,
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
		readonly,
		translate,
		spellcheck,
		autocorrect,
		autocomplete,
		autocapitalize,
		ssr,
		ssrDoc,
		previewBackend = null,
		id,
		'aria-label': ariaLabel,
		'aria-labelledby': ariaLabelledby,
		'aria-describedby': ariaDescribedby,
		class: className,
		children,
		editor = $bindable<Editor | undefined>()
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

	let lastRo!: boolean;
	const ed = untrack(
		() => (
			(lastRo = !!readonly),
			buildEditor(backend, {
				initial,
				plugins,
				blocks: adaptDefs<SvelteBlockDef, BlockDef>(blocks, true),
				marks: adaptDefs<SvelteMarkDef, MarkDef>(marks),
				keymap,
				defaultBlockType,
				placeholder,
				readonly: lastRo
			})
		)
	);
	editor = ed;
	setEdytorContext(ed);

	$effect(() => {
		const ro = !!readonly;
		if (ro !== lastRo) ed.readonly = lastRo = ro;
	});

	const from = Object.fromEntries;
	const activePreview = $derived(previewBackend ?? null);
	const attach = (node: HTMLDivElement) => {
		const next = activePreview;
		return untrack(() => {
			if (next) {
				const ped = buildEditor(next, {
					blocks: from(ed.blocks),
					marks: from(ed.marks),
					atoms: from(ed.atoms),
					defaultBlockType,
					readonly: true
				});
				node.setAttribute('data-edytor', '');
				node.contentEditable = 'false';
				const r = createRenderer(ped, node);
				r.renderAll();
				return () => {
					r.destroy();
					ped.destroy();
				};
			}
			return attachEdytor(ed, node, autocorrect, autocomplete);
		});
	};

	onDestroy(ed.destroy);
</script>

<div
	{id}
	class={`${className ?? ''}`}
	data-edytor=""
	aria-busy={previewBackend ? true : undefined}
	aria-label={ariaLabel}
	aria-labelledby={ariaLabelledby}
	aria-describedby={ariaDescribedby}
	translate={translate ?? 'no'}
	spellcheck={spellcheck ?? true}
	{autocapitalize}
	{@attach attach}
>
	{#if !BROWSER && ssr !== false}
		<SsrNodes nodes={ssrDoc ? staticTree(ssrDoc, ed) : staticTreeFromEditor(ed)} />
	{/if}
</div>
{#if children && !previewBackend}
	{@render children({ editor: ed })}
{/if}
