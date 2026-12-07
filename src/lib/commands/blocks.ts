import { nextId, pruneMoveIds } from '../core/local.js';
import { blocksSelection, caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor } from '../core/types.js';
import { outdentInTx } from './text.js';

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
): boolean => {
	if (!editor.canPlace(ids, parent)) return false;
	return !!editor.transact((tx) => {
		tx.move(ids, parent, index);
		return true;
	});
};

export const setBlockType = (editor: Editor, id: BlockId, type: string): boolean =>
	!!editor.transact((tx) => {
		tx.patch(id, { type });
		return true;
	});

export const setBlockData = (
	editor: Editor,
	id: BlockId | null,
	data: Record<string, unknown>
): boolean =>
	!!editor.transact((tx) => {
		tx.patch(id, { data });
		return true;
	});

/** Indent a block under its previous sibling. */
export const nestBlock = (editor: Editor, id: BlockId): boolean =>
	!!editor.transact((tx) => {
		const pos = tx.doc.positionOf(id);
		if (!pos || pos.index <= 0) return false;
		const prevSibling = tx.doc.children(pos.parent)[pos.index - 1]!;
		if (!editor.canPlace([id], prevSibling)) return false;
		tx.move([id], prevSibling, tx.doc.children(prevSibling).length);
		return true;
	});

/** Outdent a block to sit right after its parent, adopting any following siblings as its children. */
export const unnestBlock = (editor: Editor, id: BlockId): boolean =>
	!!editor.transact((tx) => outdentInTx(editor, tx, id));

const rootBlockIds = (doc: Editor['doc'], raw: readonly BlockId[]): BlockId[] =>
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
	const ids = rootBlockIds(editor.doc, rawIds);
	if (!ids.length) return false;
	const parent = editor.doc.parentOf(ids[0]!);
	if (ids.some((id) => editor.doc.parentOf(id) !== parent)) return false;
	const siblings = editor.doc.children(parent);
	const first = siblings.indexOf(ids[0]!);
	const last = siblings.indexOf(ids.at(-1)!);
	if (first < 0 || last < 0) return false;
	if (dir < 0) return first > 0 && moveBlocks(editor, ids, parent, first - 1);
	if (last >= siblings.length - 1) return false;
	// Moving the next sibling up to `first` swaps identically across local & CRDT backends.
	return moveBlocks(editor, [siblings[last + 1]!], parent, first);
};

/** Duplicate one or more blocks (with their subtrees) right below the last selected block. */
export const duplicateBlocks = (editor: Editor, rawIds: readonly BlockId[]): readonly BlockId[] =>
	editor.transact((tx) => {
		const ids = rootBlockIds(tx.doc, rawIds);
		if (!ids.length) return [];
		const lastPos = tx.doc.positionOf(ids.at(-1)!);
		if (!lastPos || !editor.canPlace(ids, lastPos.parent)) return [];
		const cloneTree = (bid: BlockId): BlockSpec => {
			const b = tx.doc.block(bid)!;
			return {
				type: b.type,
				data: structuredClone(b.data),
				runs: b.runs.map((r) =>
					'atom' in r
						? { ...r, id: nextId('a'), data: r.data ? structuredClone(r.data) : undefined }
						: r.marks
							? { text: r.text, marks: { ...r.marks } }
							: { text: r.text }
				),
				children: tx.doc.children(bid).map(cloneTree)
			};
		};
		const created = tx.insert(lastPos.parent, lastPos.index + 1, ids.map(cloneTree));
		if (created.length === 1 && !editor.roleOf(tx.doc.block(created[0]!)?.type ?? '')?.void) {
			tx.select(caret(created[0]!, 0));
		} else if (created.length) {
			tx.select(blocksSelection(created));
		}
		return created;
	}) ?? [];

/** Duplicate a block (with its subtree) right below itself, minting fresh atom IDs. */
export const duplicateBlock = (editor: Editor, id: BlockId): BlockId | undefined =>
	duplicateBlocks(editor, [id])[0];
