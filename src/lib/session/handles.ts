import { Block } from '../block/block.svelte.js';
import { InlineBlock } from '../block/inlineBlock.svelte.js';
import { Text } from '../text/text.svelte.js';
import type { Destination, DocChange } from '../crdt/index.js';
import { partsOf, type Part } from '../crdt/parts.js';
import type { Edytor } from '../edytor.svelte.js';
import type { JSONText } from '../utils/json.js';
import { getOr } from '../utils.js';

export type TextRunItem = { text: string; marks?: Record<string, unknown> };
export type { Part as ContentPart } from '../crdt/parts.js';

export const segmentJSON = (items: readonly TextRunItem[]): JSONText[] => {
	const out: JSONText[] = [];
	for (const { text, marks = {} } of items) {
		if (!text) continue;
		const keys = Object.keys(marks);
		const last = out.at(-1);
		const held = last?.marks ?? {};
		if (last && Object.keys(held).length === keys.length && keys.every((k) => held[k] === marks[k]))
			last.text += text;
		else out.push(keys.length ? { text, marks: { ...marks } as JSONText['marks'] } : { text });
	}
	return out;
};

const ROOT = partsOf([]);

export const siblingSlot = (block: Block, after = true): Destination => {
	const parent = block.parent;
	return {
		parent: !parent || parent.isRoot ? null : parent.id,
		index: block.index + Number(after)
	};
};

export const createHandles = (edytor: Edytor) => {
	const root = new Block(edytor, 'root');
	const blocks = new Map<string, Block>();
	const texts = new Map<string, Text[]>();
	const atoms = new Map<string, InlineBlock>();
	const parts = new Map<string, readonly Part[]>();

	const block = (id: string): Block =>
		id === 'root' ? root : getOr(blocks, id, () => new Block(edytor, id));
	const get = (id: string): Block | undefined =>
		id === 'root' || (id && edytor.facade.isVisibleBlock(id)) ? block(id) : undefined;

	return {
		root,
		block,
		get,
		has: (id: string) => get(id) !== undefined,
		text: (blockId: string, ordinal: number) =>
			(getOr(texts, blockId, () => [])[ordinal] ??= new Text(edytor, blockId, ordinal)),
		textById: (id: string) => {
			const at = id.lastIndexOf(':');
			const t = get(id.slice(2, at))?.content.filter((p) => p instanceof Text)[
				Number(id.slice(at + 1))
			];
			return t instanceof Text ? t : undefined;
		},
		atom: (blockId: string, atomId: string) => {
			const atom = getOr(atoms, atomId, () => new InlineBlock(edytor, blockId, atomId));
			atom.blockId = blockId;
			return atom;
		},
		parts: (id: string): readonly Part[] => {
			if (id === 'root') return ROOT;
			const cur = partsOf(edytor.facade.runs(id));
			const last = parts.get(id);
			if (last && last !== cur && !edytor.facade.isVisibleBlock(id)) return last;
			parts.set(id, cur);
			return cur;
		},
		prune: (change: DocChange) => {
			for (const id of change.removed) {
				for (const p of parts.get(id) ?? [])
					if (p.kind === 'inline' && atoms.get(p.id)?.blockId === id) atoms.delete(p.id);
				blocks.delete(id);
				texts.delete(id);
				parts.delete(id);
			}
		},
		clear: () => (blocks.clear(), texts.clear(), atoms.clear(), parts.clear())
	};
};

export type Handles = ReturnType<typeof createHandles>;
