import { nextId } from '../core/local.js';
import { caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';

const insertionPosition = (editor: Editor, tx: Tx): { parent: BlockId | null; index: number } => {
	const sel = editor.selection;
	let anchorId: BlockId | null =
		sel?.kind === 'range'
			? sel.anchor.block
			: sel?.kind === 'blocks' && sel.ids.length
				? sel.ids[sel.ids.length - 1]!
				: null;
	// Never nest columns inside a column, table, or island: climb out to the nearest legal parent.
	while (anchorId) {
		const p = tx.doc.parentOf(anchorId);
		const pb = p ? tx.doc.block(p) : undefined;
		if (
			pb &&
			(pb.type === 'column' ||
				pb.type === 'columns' ||
				pb.type === 'tableRow' ||
				pb.type === 'table' ||
				editor.roleOf(pb.type)?.island ||
				editor.roleOf(pb.type)?.layout)
		) {
			anchorId = p;
			continue;
		}
		break;
	}
	if (anchorId) {
		const pos = tx.doc.positionOf(anchorId);
		if (pos) return { parent: pos.parent, index: pos.index + 1 };
	}
	return { parent: null, index: tx.doc.children(null).length };
};

/** Insert a multi-column layout block (`count` columns, each seeded with an empty paragraph). */
export const insertColumns = (editor: Editor, count = 2): BlockId | undefined =>
	editor.transact((tx) => {
		const n = Math.max(1, Math.floor(count));
		const layoutId = nextId('b');
		let firstParaId: BlockId | undefined;
		const colSpecs: BlockSpec[] = Array.from({ length: n }, () => {
			const paraId = nextId('b');
			firstParaId ??= paraId;
			return {
				id: nextId('b'),
				type: 'column',
				children: [{ id: paraId, type: editor.defaultBlockType }]
			};
		});
		const { parent, index } = insertionPosition(editor, tx);
		tx.insert(parent, index, [
			{ id: layoutId, type: 'columns', data: { count: n }, children: colSpecs }
		]);
		if (firstParaId) tx.select(caret(firstParaId, 0));
		return layoutId;
	});

/** Append a new column (with an empty default paragraph) to an existing `columns` layout. */
export const addLayoutColumn = (editor: Editor, layoutId: BlockId): BlockId | undefined =>
	editor.transact((tx) => {
		if (tx.doc.block(layoutId)?.type !== 'columns') return undefined;
		const existing = tx.doc.children(layoutId);
		const colId = nextId('b');
		const paraId = nextId('b');
		tx.insert(layoutId, existing.length, [
			{
				id: colId,
				type: 'column',
				children: [{ id: paraId, type: editor.defaultBlockType }]
			}
		]);
		tx.patch(layoutId, { data: { count: existing.length + 1 } });
		tx.select(caret(paraId, 0));
		return colId;
	});

/** Promote all blocks inside every column out to the layout's parent and remove the `columns` wrapper. */
export const dissolveColumns = (editor: Editor, layoutId: BlockId): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(layoutId)?.type !== 'columns') return false;
		const pos = tx.doc.positionOf(layoutId);
		if (!pos) return false;

		const colIds = tx.doc.children(layoutId);
		const promoted: BlockId[] = [];
		for (const colId of colIds) {
			promoted.push(...tx.doc.children(colId));
		}

		if (promoted.length) {
			tx.move(promoted, pos.parent, pos.index);
		}
		tx.remove([layoutId], false);

		const sel = editor.selection;
		const removingSel =
			sel?.kind === 'range' && (sel.anchor.block === layoutId || colIds.includes(sel.anchor.block));
		if (promoted.length && (!sel || removingSel)) {
			tx.select(caret(promoted[0]!, 0));
		}
		return true;
	});

/** Multi-column layout plugin registering `columns` and `column` container blocks. */
export const columnsPlugin = (): Plugin => (editor) => ({
	blocks: {
		columns: {
			tag: 'div',
			class: 'v9-columns',
			role: { container: true, layout: true },
			defaultChild: 'column',
			blockAttrs: (b) => ({
				class: 'v9-columns',
				'data-edytor-columns': '',
				'data-columns': String(b.data.count ?? 2)
			})
		},
		column: {
			tag: 'div',
			class: 'v9-column',
			role: { container: true },
			defaultChild: 'paragraph',
			blockAttrs: () => ({ class: 'v9-column', 'data-edytor-column': '' })
		}
	},
	onChange(change) {
		if (
			editor.readonly ||
			change.origin === 'undo' ||
			change.origin === 'redo' ||
			change.origin === 'remote' ||
			change.origin === 'columns-normalize'
		) {
			return;
		}
		const touchedColumn =
			change.removed.size > 0 ||
			[...change.orderChanged].some(
				(pid) => pid !== null && editor.doc.block(pid)?.type === 'column'
			);
		if (!touchedColumn) return;
		const layouts = editor.doc.order().filter((id) => editor.doc.block(id)?.type === 'columns');
		if (!layouts.length) return;

		for (const layoutId of layouts) {
			const layout = editor.doc.block(layoutId);
			if (!layout) continue;
			const cols = editor.doc.children(layoutId);
			const emptyCols = cols.filter((cid) => editor.doc.children(cid).length === 0);
			const nonEmptyCols = cols.filter((cid) => editor.doc.children(cid).length > 0);
			if (emptyCols.length === 0 && cols.length >= 2 && layout.data.count === cols.length) {
				continue;
			}
			editor.transact((tx) => {
				const pos = tx.doc.positionOf(layoutId);
				if (!pos) return false;
				if (nonEmptyCols.length === 0) {
					tx.remove([layoutId], false);
					return true;
				}
				if (nonEmptyCols.length === 1) {
					const promoted = tx.doc.children(nonEmptyCols[0]!);
					if (promoted.length) tx.move(promoted, pos.parent, pos.index);
					tx.remove([layoutId], false);
					const sel = editor.selection;
					const invalidSel =
						!sel ||
						(sel.kind === 'range' &&
							(sel.anchor.block === layoutId || cols.includes(sel.anchor.block)));
					if (promoted.length && invalidSel) tx.select(caret(promoted[0]!, 0));
					return true;
				}
				if (emptyCols.length) tx.remove(emptyCols, false);
				if (layout.data.count !== nonEmptyCols.length) {
					tx.patch(layoutId, { data: { count: nonEmptyCols.length } });
				}
				return true;
			}, 'columns-normalize');
		}
	}
});
