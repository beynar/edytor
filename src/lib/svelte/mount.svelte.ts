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
	Island: typeof MarkIsland | typeof BlockIsland,
	reactive?: boolean
): Record<string, U> | undefined =>
	defs &&
	Object.fromEntries(
		Object.entries(defs).map(([k, def]) => [
			k,
			def.snippet && !def.mount
				? {
						...def,
						mount: (target: HTMLElement, p: Record<string, unknown>) => {
							let props: Record<string, unknown> = { ...p, snippet: def.snippet! };
							if (reactive) {
								const s = $state(props);
								props = s;
							}
							const inst = mount(Island as never, { target, props: props as never }),
								destroy = () => void unmount(inst);
							return reactive
								? {
										update: (block: BlockRecord) => {
											(props as { block: BlockRecord }).block = block;
										},
										destroy
									}
								: destroy;
						}
					}
				: def
		])
	);

export const adaptMarks = (defs?: Record<string, SvelteMarkDef>) =>
	adaptDefs<SvelteMarkDef, MarkDef>(defs, MarkIsland);

export const adaptBlocks = (defs?: Record<string, SvelteBlockDef>) =>
	adaptDefs<SvelteBlockDef, BlockDef>(defs, BlockIsland, true);

export const attachEdytor = (
	ed: Editor,
	node: HTMLDivElement,
	autocorrect = 'off',
	autocomplete = 'off'
) => {
	node.setAttribute('autocorrect', autocorrect);
	node.setAttribute('autocomplete', autocomplete);
	const view = createView(ed, node);
	return () => view.destroy();
};
