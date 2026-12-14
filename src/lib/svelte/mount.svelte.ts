import { getContext, mount, setContext, unmount, untrack, type Snippet } from 'svelte';
import type { BlockDef, BlockRecord, Editor, MarkDef } from '../core/types.js';
import { applyAttrs } from '../view/render.js';
import { createView } from '../view/view.js';
import Island from './Island.svelte';

const EDYTOR_CTX = Symbol();

export const useEdytor = (): Editor => {
	const ed = getContext<Editor | undefined>(EDYTOR_CTX);
	if (!ed) throw new Error('useEdytor() must be called inside <Edytor>.');
	return ed;
};

export const setEdytorContext = (ed: Editor) => setContext(EDYTOR_CTX, ed);

export type SvelteMarkDef = MarkDef & {
	snippet?: Snippet<[{ value: unknown; children: Snippet }]>;
};

export type SvelteBlockDef = BlockDef & {
	snippet?: Snippet<[{ block: BlockRecord; editor: Editor; content: Snippet; children: Snippet }]>;
};

export const adaptDefs = <T extends U & { snippet?: unknown; mount?: unknown }, U>(
	defs: Record<string, T> | undefined,
	reactive?: boolean
): Record<string, U> | undefined => {
	if (!defs) return;
	const out: Record<string, U> = {};
	for (const k in defs) {
		const def = defs[k]!;
		out[k] =
			def.snippet && !def.mount
				? {
						...def,
						mount: (target: HTMLElement, p: Record<string, unknown>) => {
							const props = $state<Record<string, unknown>>({ ...p, snippet: def.snippet! }),
								inst = mount(Island as never, { target, props: props as never }),
								destroy = () => void unmount(inst);
							return reactive
								? {
										update: (block: BlockRecord) => {
											props.block = block;
										},
										destroy
									}
								: destroy;
						}
					}
				: def;
	}
	return out;
};

export const attachEdytor = (
	ed: Editor,
	node: HTMLDivElement,
	autocorrect = 'off',
	autocomplete = 'off'
) => untrack(() => (applyAttrs(node, { autocorrect, autocomplete }), createView(ed, node).destroy));
