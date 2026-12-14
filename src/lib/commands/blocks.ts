import { newSet } from '../utils/collections.js';
import {
	roleFor,
	runCommand,
	blockIndex,
	blockLength,
	blockOf,
	blockPosition,
	childrenOf,
	parentOfBlock
} from '../core/access.js';
import { blockToSpec, hasKeys, pruneMoveIds } from '../core/local.js';
import { blocksSelection, caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Marks, Tx } from '../core/types.js';
import { clearMarksPatch, isSpecialRole, outdentInTx, resetDataOf } from './text.js';

export { outdentInTx };

export const insertBlocks = (
	editor: Editor,
	parent: BlockId | null,
	index: number,
	specs: readonly BlockSpec[]
): readonly BlockId[] => editor.transact((tx) => tx.insert(parent, index, specs)) ?? [];

export const deleteBlocks = (editor: Editor, ids: readonly BlockId[], promote = false): boolean =>
	runCommand(editor, (tx) => (tx.remove(ids, promote), true));

export const moveBlocks = (
	editor: Editor,
	ids: readonly BlockId[],
	parent: BlockId | null,
	index: number
): boolean =>
	editor.canPlace(ids, parent) && runCommand(editor, (tx) => (tx.move(ids, parent, index), true));

export const prepareCodeInTx = (editor: Editor, tx: Tx, id: BlockId, fromRuns = false): void => {
	const d = tx.doc,
		blk = blockOf(d, id);
	if (!blk) return;
	const kids = childrenOf(d, id),
		pos = blockPosition(d, id);
	if (kids[0] && pos) tx.move(kids, pos.parent, pos.index + 1);
	const len = blockLength(d, id);
	if (!len) return;
	const clear: Marks = fromRuns ? {} : clearMarksPatch(editor);
	if (fromRuns)
		for (const r of blk.runs) if (!('atom' in r)) for (const k in r.marks) clear[k] = null;
	if (hasKeys(clear)) tx.format(id, 0, len, clear);
};

export const setBlockType = (editor: Editor, id: BlockId, type: string): boolean =>
	runCommand(editor, (tx) => {
		const bt = blockOf(tx.doc, id)?.type;
		if (!bt) return;
		let data: Record<string, unknown> | undefined;
		if (bt !== type) {
			if (type === 'code') prepareCodeInTx(editor, tx, id);
			data = resetDataOf(editor, bt);
		}
		return (tx.patch(id, { type, ...(data && { data }) }), true);
	});

export const setBlockData = (
	editor: Editor,
	id: BlockId | null,
	data: Record<string, unknown>
): boolean => runCommand(editor, (tx) => (tx.patch(id, { data }), true));

/** Indent a block under its previous sibling. */
export const nestBlock = (editor: Editor, id: BlockId): boolean =>
	runCommand(editor, (tx) => {
		const d = tx.doc,
			pos = blockPosition(d, id),
			prev = pos?.index && childrenOf(d, pos.parent)[pos.index - 1];
		return (
			prev && editor.canPlace([id], prev) && (tx.move([id], prev, childrenOf(d, prev).length), true)
		);
	});

/** Outdent a block to sit right after its parent, adopting any following siblings as its children. */
export const unnestBlock = (editor: Editor, id: BlockId): boolean =>
	runCommand(editor, (tx) => outdentInTx(editor, tx, id));

export const rootBlockIds = (doc: Editor['doc'], raw: readonly BlockId[]): BlockId[] =>
	pruneMoveIds(
		raw.filter((id) => blockOf(doc, id)),
		(id) => parentOfBlock(doc, id)
	).sort((a, b) => blockIndex(doc, a) - blockIndex(doc, b));

/** Move one or more sibling blocks up (`-1`) or down (`1`) by one slot. */
export const moveBlocksStep = (
	editor: Editor,
	rawIds: readonly BlockId[],
	dir: -1 | 1
): boolean => {
	const { doc } = editor,
		ids = rootBlockIds(doc, rawIds);
	if (!ids[0]) return false;
	const parent = parentOfBlock(doc, ids[0]),
		siblings = childrenOf(doc, parent),
		selected = newSet(ids),
		up = dir < 0;
	if (
		ids.some((id) => parentOfBlock(doc, id) !== parent) ||
		selected.has(siblings.at(up ? 0 : -1)!)
	)
		return false;
	// Move each contiguous run past its neighbour. Disjoint runs occupy
	// independent slots, so no intermediate index correction is necessary.
	return runCommand(editor, (tx) => {
		for (let i = 0; siblings[i]; i++) {
			if (!selected.has(siblings[i]!)) continue;
			const start = i;
			while (selected.has(siblings[i + 1]!)) i++;
			const moving = up ? siblings.slice(start, i + 1) : [siblings[i + 1]!];
			if (editor.canPlace(moving, parent)) tx.move(moving, parent, start - +up);
		}
		return tx.ops[0];
	});
};

/** Duplicate one or more blocks (with their subtrees) right below the last selected block. */
export const duplicateBlocks = (editor: Editor, rawIds: readonly BlockId[]): readonly BlockId[] =>
	editor.transact((tx) => {
		const d = tx.doc,
			ids = rootBlockIds(d, rawIds),
			lastPos = ids[0] && blockPosition(d, ids.at(-1)!);
		if (!lastPos || !editor.canPlace(ids, lastPos.parent)) return;
		const specs = ids.map((id) => blockToSpec(d, id, false, true)!),
			created = tx.insert(lastPos.parent, lastPos.index + 1, specs);
		if (created[0])
			tx.select(
				created[1] || isSpecialRole(roleFor(editor, specs[0]!.type))
					? blocksSelection(created)
					: caret(created[0], 0)
			);
		return created;
	}) ?? [];

/** Duplicate a block (with its subtree) right below itself, minting fresh atom IDs. */
export const duplicateBlock = (editor: Editor, id: BlockId): BlockId | undefined =>
	duplicateBlocks(editor, [id])[0];
