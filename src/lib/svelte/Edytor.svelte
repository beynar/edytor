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
	import { createView, type ViewHandle } from '../view/view.js';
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
		'aria-label'?: string;
		class?: string;
		children?: Snippet<[{ editor: Editor }]>;
		editor?: Editor;
	} = $props();

	const adaptMarks = (
		defs?: Record<string, SvelteMarkDef>
	): Record<string, MarkDef> | undefined => {
		if (!defs) return undefined;
		const out: Record<string, MarkDef> = {};
		for (const [k, def] of Object.entries(defs)) {
			if (def.snippet && !def.mount) {
				const snippet = def.snippet;
				out[k] = {
					...def,
					mount: (host, { value, slot }) => {
						const inst = mount(MarkIsland, { target: host, props: { snippet, value, slot } });
						return () => void unmount(inst);
					}
				};
			} else {
				out[k] = def;
			}
		}
		return out;
	};

	const adaptBlocks = (
		defs?: Record<string, SvelteBlockDef>
	): Record<string, BlockDef> | undefined => {
		if (!defs) return undefined;
		const out: Record<string, BlockDef> = {};
		for (const [k, def] of Object.entries(defs)) {
			if (def.snippet && !def.mount) {
				const snippet = def.snippet;
				out[k] = {
					...def,
					mount: (host, { block, editor: ed, contentSlot, childrenSlot }) => {
						const props = $state({ snippet, block, editor: ed, contentSlot, childrenSlot });
						const inst = mount(BlockIsland, { target: host, props });
						return {
							update: (next) => {
								props.block = next;
							},
							destroy: () => void unmount(inst)
						};
					}
				};
			} else {
				out[k] = def;
			}
		}
		return out;
	};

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

	$effect(() => {
		ed.readonly = readonly;
	});

	let view: ViewHandle | null = null;
	const attach = (node: HTMLDivElement) => {
		view = createView(ed, node);
		return {
			destroy: () => {
				view?.destroy();
				view = null;
			}
		};
	};

	onDestroy(() => {
		ed.destroy();
	});
</script>

<div class={className} aria-label={ariaLabel} use:attach></div>
{#if children}
	{@render children({ editor: ed })}
{/if}
