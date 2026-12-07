<script lang="ts" module>
	import { getContext, setContext, type Snippet } from 'svelte';
	import type { BlockDef, BlockRecord, Editor, MarkDef } from '../core/types.js';

	const EDYTOR_CTX = Symbol('edytor');

	export const useEdytor = (): Editor => {
		const ed = getContext<Editor | undefined>(EDYTOR_CTX);
		if (!ed) throw new Error('useEdytor() must be called inside <Edytor>.');
		return ed;
	};

	export type SvelteMarkDef = MarkDef & {
		snippet?: Snippet<[{ value: unknown; children: Snippet }]>;
	};

	export type SvelteBlockDef = BlockDef & {
		snippet?: Snippet<
			[{ block: BlockRecord; editor: Editor; content: Snippet; children: Snippet }]
		>;
	};
</script>

<script lang="ts">
	import { mount, onDestroy, untrack, unmount } from 'svelte';
	import { createEditor, type EditorOptions } from '../core/editor.js';
	import type { DocBackend, JsonDoc, KeyHandler, Plugin } from '../core/types.js';
	import { createView } from '../view/view.js';
	import BlockIsland from './BlockIsland.svelte';
	import MarkIsland from './MarkIsland.svelte';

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

	const adaptDefs = <T extends U & { snippet?: unknown; mount?: unknown }, U>(
		defs: Record<string, T> | undefined,
		wrap: (def: T) => U
	): Record<string, U> | undefined =>
		defs &&
		Object.fromEntries(
			Object.entries(defs).map(([k, d]) => [k, d.snippet && !d.mount ? wrap(d) : d])
		);

	const adaptMarks = (defs?: Record<string, SvelteMarkDef>) =>
		adaptDefs<SvelteMarkDef, MarkDef>(defs, (def) => ({
			...def,
			mount: (host, { value, slot }) => {
				const inst = mount(MarkIsland, {
					target: host,
					props: { snippet: def.snippet!, value, slot }
				});
				return () => void unmount(inst);
			}
		}));

	const adaptBlocks = (defs?: Record<string, SvelteBlockDef>) =>
		adaptDefs<SvelteBlockDef, BlockDef>(defs, (def) => ({
			...def,
			mount: (host, { block, editor: ed, contentSlot, childrenSlot }) => {
				const props = $state({
					snippet: def.snippet!,
					block,
					editor: ed,
					contentSlot,
					childrenSlot
				});
				const inst = mount(BlockIsland, { target: host, props });
				return {
					update: (next) => {
						props.block = next;
					},
					destroy: () => void unmount(inst)
				};
			}
		}));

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
		} satisfies EditorOptions)
	);
	editor = ed;
	setContext(EDYTOR_CTX, ed);

	let lastReadonly = untrack(() => readonly);
	$effect(() => {
		if (readonly !== lastReadonly) {
			lastReadonly = readonly;
			ed.readonly = readonly;
		}
	});

	const attach = (node: HTMLDivElement) => {
		node.setAttribute('autocorrect', autocorrect);
		node.setAttribute('autocomplete', autocomplete);
		const view = createView(ed, node);
		return { destroy: () => view.destroy() };
	};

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
