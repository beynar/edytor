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

/**
 * A text segment's items as `JSONText` runs (`text.value`): empty items
 * dropped, adjacent runs with the same marks joined, each run's marks a
 * copy (none when it has no mark).
 */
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

/** The destination right after `block` among its siblings (`after: false`, right before it). */
export const siblingSlot = (block: Block, after = true): Destination => {
	const parent = block.parent;
	return {
		parent: !parent || parent.isRoot ? null : parent.id,
		index: block.index + Number(after)
	};
};

export class Handles {
	readonly root: Block;
	/** The handle of block `id`, live or not (the one a caller held stays the same object). */
	block!: (id: string) => Block;
	/** The handle of live block `id`; none for a dead or unknown id. */
	get!: (id: string) => Block | undefined;
	has!: (id: string) => boolean;
	/** The `ordinal`-th text segment of block `blockId`. */
	text!: (blockId: string, ordinal: number) => Text;
	/** The text whose id is `id` (`t:<block>:<ordinal>`), while its segment exists. */
	textById!: (id: string) => Text | undefined;
	/** The handle of atom `atomId`, shown in block `blockId`. */
	atom!: (blockId: string, atomId: string) => InlineBlock;
	/**
	 * Block `id`'s content parts — from its runs, which the index keeps per
	 * block and reads-your-writes (a write elsewhere re-derives nothing here).
	 */
	parts!: (id: string) => readonly Part[];
	/** Forget the handles of the blocks a commit removed. */
	prune!: (change: DocChange) => void;
	clear!: () => void;

	constructor(edytor: Edytor) {
		const root = (this.root = new Block(edytor, 'root'));
		const blocks = new Map<string, Block>();
		const texts = new Map<string, Text[]>();
		const atoms = new Map<string, InlineBlock>();
		const parts = new Map<string, readonly Part[]>();

		const block = (id: string): Block =>
			id === 'root' ? root : getOr(blocks, id, () => new Block(edytor, id));
		const get = (id: string): Block | undefined =>
			id === 'root' || (id && edytor.facade.isVisibleBlock(id)) ? block(id) : undefined;
		this.block = block;
		this.get = get;
		this.has = (id) => get(id) !== undefined;
		this.text = (blockId, ordinal) =>
			(getOr(texts, blockId, () => [])[ordinal] ??= new Text(edytor, blockId, ordinal));
		this.textById = (id) => {
			const at = id.lastIndexOf(':');
			const t = get(id.slice(2, at))?.content.filter((p) => p instanceof Text)[
				Number(id.slice(at + 1))
			];
			return t instanceof Text ? t : undefined;
		};
		this.atom = (blockId, atomId) => {
			const atom = getOr(atoms, atomId, () => new InlineBlock(edytor, blockId, atomId));
			atom.blockId = blockId;
			return atom;
		};
		this.parts = (id) => {
			if (id === 'root') return ROOT;
			const cur = partsOf(edytor.facade.runs(id));
			const last = parts.get(id);
			if (last && last !== cur && !edytor.facade.isVisibleBlock(id)) return last;
			parts.set(id, cur);
			return cur;
		};
		this.prune = (change) => {
			for (const id of change.removed) {
				for (const p of parts.get(id) ?? [])
					if (p.kind === 'inline' && atoms.get(p.id)?.blockId === id) atoms.delete(p.id);
				blocks.delete(id);
				texts.delete(id);
				parts.delete(id);
			}
		};
		this.clear = () => {
			blocks.clear();
			texts.clear();
			atoms.clear();
			parts.clear();
		};
	}
}
