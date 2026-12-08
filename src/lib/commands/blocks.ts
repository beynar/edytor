import { blockToSpec, hasKeys, pruneMoveIds } from '../core/local.js';
import { blocksSelection, caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Marks, Tx } from '../core/types.js';
import { NON_INHERIT_MARK, outdentInTx, resetDataOf } from './text.js';

export { outdentInTx };

export const insertBlocks = (
	editor: Editor,
	parent: BlockId | null,
	index: number,
	specs: readonly BlockSpec[]
): readonly BlockId[] => editor.transact((tx) => tx.insert(parent, index, specs)) ?? [];

export const deleteBlocks = (editor: Editor, ids: readonly BlockId[], promote = false): boolean =>
	!!editor.transact((tx) => {
		tx.remove(ids, promote);
		return true;
	});

export const moveBlocks = (
	editor: Editor,
	ids: readonly BlockId[],
	parent: BlockId | null,
	index: number
): boolean =>
	editor.canPlace(ids, parent) && !!editor.transact((tx) => (tx.move(ids, parent, index), true));

export const prepareCodeInTx = (editor: Editor, tx: Tx, id: BlockId, fromRuns = false): void => {
	const blk = tx.doc.block(id);
	if (!blk) return;
	const kids = tx.doc.children(id);
	const pos = tx.doc.positionOf(id);
	if (kids.length && pos) tx.move(kids, pos.parent, pos.index + 1);
	const len = tx.doc.lengthOf(id);
	if (!len) return;
	const clear: Marks = {};
	if (fromRuns) {
		for (const r of blk.runs)
			if (!('atom' in r) && r.marks) for (const k in r.marks) clear[k] = null;
	} else {
		for (const k of editor.marks.keys()) if (!NON_INHERIT_MARK.test(k)) clear[k] = null;
	}
	if (hasKeys(clear)) tx.format(id, 0, len, clear);
};

export const setBlockType = (editor: Editor, id: BlockId, type: string): boolean =>
	!!editor.transact((tx) => {
		const blk = tx.doc.block(id);
		if (!blk) return false;
		const reset = blk.type !== type ? resetDataOf(editor, blk.type) : undefined;
		if (type === 'code' && blk.type !== 'code') prepareCodeInTx(editor, tx, id);
		return (tx.patch(id, { type, ...(reset ? { data: reset } : {}) }), true);
	});

export const setBlockData = (
	editor: Editor,
	id: BlockId | null,
	data: Record<string, unknown>
): boolean => !!editor.transact((tx) => (tx.patch(id, { data }), true));

/** Indent a block under its previous sibling. */
export const nestBlock = (editor: Editor, id: BlockId): boolean =>
	!!editor.transact((tx) => {
		const pos = tx.doc.positionOf(id);
		const prev = pos && pos.index > 0 ? tx.doc.children(pos.parent)[pos.index - 1] : undefined;
		return (
			!!prev &&
			editor.canPlace([id], prev) &&
			(tx.move([id], prev, tx.doc.children(prev).length), true)
		);
	});

/** Outdent a block to sit right after its parent, adopting any following siblings as its children. */
export const unnestBlock = (editor: Editor, id: BlockId): boolean =>
	!!editor.transact((tx) => outdentInTx(editor, tx, id));

export const rootBlockIds = (doc: Editor['doc'], raw: readonly BlockId[]): BlockId[] =>
	pruneMoveIds(
		raw.filter((id) => doc.block(id) !== undefined),
		(id) => doc.parentOf(id)
	).sort((a, b) => doc.indexOf(a) - doc.indexOf(b));

/** Move one or more sibling blocks up (`-1`) or down (`1`) by one slot. */
export const moveBlocksStep = (
	editor: Editor,
	rawIds: readonly BlockId[],
	dir: -1 | 1
): boolean => {
	const { doc } = editor;
	const ids = rootBlockIds(doc, rawIds);
	if (!ids.length) return false;
	const parent = doc.parentOf(ids[0]!);
	if (ids.some((id) => doc.parentOf(id) !== parent)) return false;
	const siblings = doc.children(parent);
	const first = siblings.indexOf(ids[0]!);
	const last = siblings.indexOf(ids.at(-1)!);
	if (first < 0 || last < 0) return false;
	if (dir < 0) return first > 0 && moveBlocks(editor, ids, parent, first - 1);
	if (last >= siblings.length - 1) return false;
	const idSet = new Set(ids);
	const runs: [number, number][] = [];
	for (let i = 0; i < siblings.length; i++) {
		if (!idSet.has(siblings[i]!)) continue;
		const start = i;
		while (i + 1 < siblings.length && idSet.has(siblings[i + 1]!)) i++;
		runs.push([start, i]);
	}
	return !!editor.transact((tx) => {
		let moved = false;
		for (let r = runs.length - 1; r >= 0; r--) {
			const [start, end] = runs[r]!;
			const nextSib = siblings[end + 1];
			if (nextSib && editor.canPlace([nextSib], parent))
				(tx.move([nextSib], parent, start), (moved = true));
		}
		return moved;
	});
};

/** Duplicate one or more blocks (with their subtrees) right below the last selected block. */
export const duplicateBlocks = (editor: Editor, rawIds: readonly BlockId[]): readonly BlockId[] =>
	editor.transact((tx) => {
		const ids = rootBlockIds(tx.doc, rawIds);
		const lastPos = ids.length ? tx.doc.positionOf(ids.at(-1)!) : null;
		if (!lastPos || !editor.canPlace(ids, lastPos.parent)) return [];
		const specs = ids
			.map((id) => blockToSpec(tx.doc, id, false, true))
			.filter(Boolean) as BlockSpec[];
		const created = tx.insert(lastPos.parent, lastPos.index + 1, specs);
		if (created.length) {
			const r = editor.roleOf(specs[0]!.type);
			tx.select(
				created.length === 1 && !r?.void && !r?.container
					? caret(created[0]!, 0)
					: blocksSelection(created)
			);
		}
		return created;
	}) ?? [];

/** Duplicate a block (with its subtree) right below itself, minting fresh atom IDs. */
export const duplicateBlock = (editor: Editor, id: BlockId): BlockId | undefined =>
	duplicateBlocks(editor, [id])[0];
