import { insertText } from '../commands/text.js';
import { nextId } from '../core/local.js';
import { caret, isCollapsed } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';

type CellSpec = BlockSpec & { readonly id: BlockId };
type RowSpec = BlockSpec & { readonly id: BlockId; readonly children: readonly CellSpec[] };

const makeCellSpec = (): CellSpec => ({ id: nextId('b'), type: 'tableCell' });

const makeRowSpec = (cols: number): RowSpec => ({
	id: nextId('b'),
	type: 'tableRow',
	children: Array.from({ length: Math.max(1, cols) }, makeCellSpec)
});

const insertionPosition = (editor: Editor, tx: Tx): { parent: BlockId | null; index: number } => {
	const sel = editor.selection;
	let anchorId: BlockId | null =
		sel?.kind === 'range'
			? sel.anchor.block
			: sel?.kind === 'blocks' && sel.ids.length
				? sel.ids[sel.ids.length - 1]!
				: null;
	// Never insert a table inside a tableCell / tableRow / island: climb out to the enclosing flow slot.
	while (anchorId) {
		const b = tx.doc.block(anchorId);
		const p = tx.doc.parentOf(anchorId);
		const pb = p ? tx.doc.block(p) : undefined;
		if (
			b?.type === 'tableCell' ||
			b?.type === 'tableRow' ||
			(pb && (editor.roleOf(pb.type)?.island || editor.roleOf(pb.type)?.table))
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

const findActiveCellContext = (
	editor: Editor
): {
	tableId: BlockId;
	rowId: BlockId;
	cellId: BlockId;
	rows: readonly BlockId[];
	rowIndex: number;
	colIndex: number;
	cells: BlockId[];
	index: number;
} | null => {
	const sel = editor.selection;
	if (sel?.kind !== 'range') return null;

	let cur: BlockId | null = sel.anchor.block;
	let cellId: BlockId | null = null;
	while (cur !== null) {
		const b = editor.doc.block(cur);
		if (b?.type === 'tableCell') {
			cellId = cur;
			break;
		}
		cur = editor.doc.parentOf(cur);
	}
	if (!cellId) return null;

	const rowId = editor.doc.parentOf(cellId);
	if (!rowId || editor.doc.block(rowId)?.type !== 'tableRow') return null;
	const tableId = editor.doc.parentOf(rowId);
	if (!tableId || editor.doc.block(tableId)?.type !== 'table') return null;

	const rows = editor.doc.children(tableId);
	const rowIndex = rows.indexOf(rowId);
	const colIndex = editor.doc.children(rowId).indexOf(cellId);
	const cells: BlockId[] = [];
	for (const rId of rows) {
		cells.push(...editor.doc.children(rId));
	}
	const index = cells.indexOf(cellId);
	return index >= 0 ? { tableId, rowId, cellId, rows, rowIndex, colIndex, cells, index } : null;
};

/** Insert a `rows × cols` table after the current selection and place the caret in the first cell. */
export const insertTable = (editor: Editor, rows = 3, cols = 3): BlockId | undefined =>
	editor.transact((tx) => {
		const rowSpecs = Array.from({ length: Math.max(1, rows) }, () => makeRowSpec(cols));
		const tableId = nextId('b');
		const { parent, index } = insertionPosition(editor, tx);
		tx.insert(parent, index, [{ id: tableId, type: 'table', children: rowSpecs }]);
		const firstCell = rowSpecs[0]?.children[0]?.id;
		if (firstCell) tx.select(caret(firstCell, 0));
		return tableId;
	});

/** Insert a new row matching the table's column count at `index` (defaults to the end). */
export const addTableRow = (
	editor: Editor,
	tableId: BlockId,
	index?: number
): BlockId | undefined =>
	editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table') return undefined;
		const rows = tx.doc.children(tableId);
		const cols = Math.max(1, rows.length ? tx.doc.children(rows[0]!).length : 1);
		const at = index === undefined ? rows.length : Math.max(0, Math.min(index, rows.length));
		const rowSpec = makeRowSpec(cols);
		tx.insert(tableId, at, [rowSpec]);
		const firstCell = rowSpec.children[0]?.id;
		if (firstCell) tx.select(caret(firstCell, 0));
		return rowSpec.id;
	});

/** Insert a new column across every row of `tableId` at `index` (defaults to the end). */
export const addTableColumn = (
	editor: Editor,
	tableId: BlockId,
	index?: number
): readonly BlockId[] =>
	editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table') return [];
		const rows = tx.doc.children(tableId);
		if (!rows.length) return [];
		const created: BlockId[] = [];
		for (const rowId of rows) {
			const cells = tx.doc.children(rowId);
			const at = index === undefined ? cells.length : Math.max(0, Math.min(index, cells.length));
			const cell = makeCellSpec();
			tx.insert(rowId, at, [cell]);
			created.push(cell.id);
		}
		return created;
	}) ?? [];

/** Delete a table row (or the whole table if it is the last remaining row). */
export const deleteTableRow = (editor: Editor, rowId: BlockId): boolean =>
	!!editor.transact((tx) => {
		const row = tx.doc.block(rowId);
		if (!row || row.type !== 'tableRow') return false;
		const tableId = row.parent;
		if (tableId && tx.doc.block(tableId)?.type === 'table') {
			const rows = tx.doc.children(tableId);
			if (rows.length <= 1) {
				tx.remove([tableId], false);
				return true;
			}
			const rowIdx = rows.indexOf(rowId);
			const fallbackRow = rows[rowIdx + 1] ?? rows[rowIdx - 1];
			tx.remove([rowId], false);
			const sel = editor.selection;
			if (sel?.kind === 'range' && tx.doc.parentOf(sel.anchor.block) === rowId && fallbackRow) {
				const fallbackCell = tx.doc.children(fallbackRow)[0];
				if (fallbackCell) tx.select(caret(fallbackCell, 0));
			}
			return true;
		}
		tx.remove([rowId], false);
		return true;
	});

/** Delete column `colIndex` from every row of `tableId` (or remove the table if it is the last column). */
export const deleteTableColumn = (editor: Editor, tableId: BlockId, colIndex: number): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table' || colIndex < 0) return false;
		const rows = tx.doc.children(tableId);
		if (!rows.length) return false;

		const maxCols = Math.max(...rows.map((r) => tx.doc.children(r).length));
		if (colIndex >= maxCols) return false;
		if (maxCols <= 1) {
			tx.remove([tableId], false);
			return true;
		}

		const toRemove: BlockId[] = [];
		for (const rowId of rows) {
			const cell = tx.doc.children(rowId)[colIndex];
			if (cell) toRemove.push(cell);
		}
		if (!toRemove.length) return false;
		tx.remove(toRemove, false);
		return true;
	});

/** Move row `fromIndex` to pre-removal slot `toIndex` within `tableId`. */
export const moveTableRow = (
	editor: Editor,
	tableId: BlockId,
	fromIndex: number,
	toIndex: number
): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table') return false;
		const rows = tx.doc.children(tableId);
		if (fromIndex < 0 || fromIndex >= rows.length) return false;
		const slot = Math.max(0, Math.min(toIndex, rows.length));
		if (slot === fromIndex || slot === fromIndex + 1) return false;
		tx.move([rows[fromIndex]!], tableId, slot);
		return true;
	});

/** Move column `fromIndex` to pre-removal slot `toIndex` across every row of `tableId`. */
export const moveTableColumn = (
	editor: Editor,
	tableId: BlockId,
	fromIndex: number,
	toIndex: number
): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table') return false;
		const rows = tx.doc.children(tableId);
		if (!rows.length || fromIndex < 0) return false;
		const maxCols = Math.max(...rows.map((r) => tx.doc.children(r).length));
		if (fromIndex >= maxCols) return false;
		const slot = Math.max(0, Math.min(toIndex, maxCols));
		if (slot === fromIndex || slot === fromIndex + 1) return false;
		let moved = false;
		for (const rowId of rows) {
			const cells = tx.doc.children(rowId);
			const cell = cells[fromIndex];
			if (!cell) continue;
			const rowSlot = Math.max(0, Math.min(slot, cells.length));
			if (rowSlot !== fromIndex && rowSlot !== fromIndex + 1) {
				tx.move([cell], rowId, rowSlot);
				moved = true;
			}
		}
		return moved;
	});

/** Table plugin: registers `table`, `tableRow`, and `tableCell` blocks plus Tab / Shift+Tab navigation. */
export const tablePlugin = (): Plugin => () => ({
	blocks: {
		table: {
			tag: 'div',
			role: { container: true, table: true },
			defaultChild: 'tableRow',
			blockAttrs: (b) => ({
				'data-edytor-table': '',
				...(b.data?.headerRow ? { 'data-edytor-table-header-row': 'true' } : {})
			}),
			mount: (host, { childrenSlot }) => {
				childrenSlot.setAttribute('data-edytor-table-grid', '');
				host.appendChild(childrenSlot);
			}
		},
		tableRow: {
			tag: 'div',
			role: { container: true },
			defaultChild: 'tableCell',
			blockAttrs: () => ({ 'data-edytor-table-row': '' })
		},
		tableCell: {
			tag: 'div',
			role: { island: true },
			blockAttrs: () => ({ 'data-edytor-table-cell': '' })
		}
	},
	keymap: {
		enter: (ed) => {
			if (!findActiveCellContext(ed)) return false;
			return insertText(ed, '\n');
		},
		'mod+enter': (ed) => {
			const ctx = findActiveCellContext(ed);
			if (!ctx) return false;
			return !!ed.transact((tx) => {
				const pos = tx.doc.positionOf(ctx.tableId);
				if (!pos) return false;
				const [newId] = tx.insert(pos.parent, pos.index + 1, [{ type: ed.defaultBlockType }]);
				if (newId) tx.select(caret(newId, 0));
				return true;
			});
		},
		backspace: (ed) => {
			const ctx = findActiveCellContext(ed);
			const sel = ed.selection;
			if (!ctx || sel?.kind !== 'range' || !isCollapsed(sel) || sel.anchor.offset !== 0) {
				return false;
			}
			// Never destroy or merge a tableCell on Backspace at offset 0.
			return true;
		},
		delete: (ed) => {
			const ctx = findActiveCellContext(ed);
			const sel = ed.selection;
			if (
				!ctx ||
				sel?.kind !== 'range' ||
				!isCollapsed(sel) ||
				sel.anchor.offset < ed.doc.lengthOf(ctx.cellId)
			) {
				return false;
			}
			// Never merge the next tableCell into the current one on Delete at end.
			return true;
		},
		arrowup: (ed) => {
			const ctx = findActiveCellContext(ed);
			const sel = ed.selection;
			if (!ctx || sel?.kind !== 'range' || !isCollapsed(sel)) return false;
			const text = ed.doc.textOf(ctx.cellId);
			// Only leave cell upward if caret is on the first line of the cell.
			if (text.lastIndexOf('\n', sel.anchor.offset - 1) >= 0) return false;
			if (ctx.rowIndex > 0) {
				const prevRow = ctx.rows[ctx.rowIndex - 1]!;
				const prevCells = ed.doc.children(prevRow);
				const target = prevCells[Math.min(ctx.colIndex, prevCells.length - 1)];
				if (target) {
					ed.setSelection(caret(target, ed.doc.lengthOf(target)));
					return true;
				}
			}
			return false;
		},
		arrowdown: (ed) => {
			const ctx = findActiveCellContext(ed);
			const sel = ed.selection;
			if (!ctx || sel?.kind !== 'range' || !isCollapsed(sel)) return false;
			const text = ed.doc.textOf(ctx.cellId);
			// Only leave cell downward if caret is on the last line of the cell.
			if (text.indexOf('\n', sel.anchor.offset) >= 0) return false;
			if (ctx.rowIndex + 1 < ctx.rows.length) {
				const nextRow = ctx.rows[ctx.rowIndex + 1]!;
				const nextCells = ed.doc.children(nextRow);
				const target = nextCells[Math.min(ctx.colIndex, nextCells.length - 1)];
				if (target) {
					ed.setSelection(caret(target, 0));
					return true;
				}
			}
			return false;
		},
		tab: (ed) => {
			const ctx = findActiveCellContext(ed);
			if (!ctx) return false;
			if (ctx.index + 1 < ctx.cells.length) {
				ed.setSelection(caret(ctx.cells[ctx.index + 1]!, 0));
			} else {
				addTableRow(ed, ctx.tableId);
			}
			return true;
		},
		'shift+tab': (ed) => {
			const ctx = findActiveCellContext(ed);
			if (!ctx) return false;
			if (ctx.index > 0) {
				ed.setSelection(caret(ctx.cells[ctx.index - 1]!, 0));
			}
			return true;
		}
	}
});
