import { nextId } from '../core/local.js';
import { caret } from '../core/selection.js';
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

/** Duplicate a block (with its subtree) right below itself, minting fresh atom IDs. */
export const duplicateBlock = (editor: Editor, id: BlockId): BlockId | undefined =>
	editor.transact((tx) => {
		const pos = tx.doc.positionOf(id);
		if (!pos || !tx.doc.block(id) || !editor.canPlace([id], pos.parent)) return undefined;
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
		const [created] = tx.insert(pos.parent, pos.index + 1, [cloneTree(id)]);
		if (created) tx.select(caret(created, 0));
		return created;
	});
