import { getContext, mount, setContext, unmount, type Snippet } from 'svelte';
import type { BlockDef, BlockRecord, Editor, MarkDef } from '../core/types.js';
import { createView } from '../view/view.js';
import BlockIsland from './BlockIsland.svelte';
import MarkIsland from './MarkIsland.svelte';

const EDYTOR_CTX = Symbol();

export const useEdytor = (): Editor => {
	const ed = getContext<Editor | undefined>(EDYTOR_CTX);
	if (!ed) throw new Error('useEdytor() must be called inside <Edytor>.');
	return ed;
};

export const setEdytorContext = (ed: Editor): void => {
	setContext(EDYTOR_CTX, ed);
};

export type SvelteMarkDef = MarkDef & {
	snippet?: Snippet<[{ value: unknown; children: Snippet }]>;
};

export type SvelteBlockDef = BlockDef & {
	snippet?: Snippet<[{ block: BlockRecord; editor: Editor; content: Snippet; children: Snippet }]>;
};

const adaptDefs = <T extends U & { snippet?: unknown; mount?: unknown }, U>(
	defs: Record<string, T> | undefined,
	wrap: (def: T) => U
): Record<string, U> | undefined =>
	defs &&
	Object.fromEntries(
		Object.entries(defs).map(([k, d]) => [k, d.snippet && !d.mount ? wrap(d) : d])
	);

export const adaptMarks = (defs?: Record<string, SvelteMarkDef>) =>
	adaptDefs<SvelteMarkDef, MarkDef>(defs, (def) => ({
		...def,
		mount: (target, p) => {
			const inst = mount(MarkIsland, { target, props: { ...p, snippet: def.snippet! } });
			return () => void unmount(inst);
		}
	}));

export const adaptBlocks = (defs?: Record<string, SvelteBlockDef>) =>
	adaptDefs<SvelteBlockDef, BlockDef>(defs, (def) => ({
		...def,
		mount: (target, p) => {
			const props = $state({ ...p, snippet: def.snippet! });
			const inst = mount(BlockIsland, { target, props });
			return {
				update: (block) => {
					props.block = block;
				},
				destroy: () => void unmount(inst)
			};
		}
	}));

export const attachEdytor = (
	ed: Editor,
	node: HTMLDivElement,
	autocorrect: string,
	autocomplete: string
) => (
	node.setAttribute('autocorrect', autocorrect),
	node.setAttribute('autocomplete', autocomplete),
	createView(ed, node)
);
