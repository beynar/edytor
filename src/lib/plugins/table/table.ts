import type { Snippet } from 'svelte';
import type { Block } from '$lib/block/block.svelte.js';
import type { TableAddPayload, TableChrome, TableGripPayload } from './chrome.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { Commands } from '$lib/plugins.js';
import type { Prepared } from '$lib/crdt/index.js';
import * as ops from './ops.js';
import type { Text } from '$lib/text/text.svelte.js';
import { caretBox, sameLine } from '$lib/surface/lines.js';

export type TablePluginOptions = {
	rows?: number;
	columns?: number;
	columnWidth?: number;
	minColumnWidth?: number;
	fullWidth?: boolean;
	grip?: Snippet<[TableGripPayload]>;
	menu?: Snippet<[TableChrome]>;
	add?: Snippet<[TableAddPayload]>;
};

type TableOp =
	| 'insertTableRow'
	| 'deleteTableRows'
	| 'insertTableColumn'
	| 'deleteTableColumn'
	| 'moveTableColumn'
	| 'moveTableRows'
	| 'fillTableCell';

export type TableGrid = { columns: string[]; rows: { id: string; cells: (string | null)[] }[] };
export type CellPosition = { table: Block; grid: TableGrid; row: number; column: number };

export const tableOf = (b: Block | null | undefined): Block | null => {
	const id = b?.id ? b.edytor.facade.tableOf(b.id) : null;
	return id === null ? null : (b!.edytor.idToBlock.get(id) ?? null);
};

export const gridOf = (t: Block | null | undefined): TableGrid | null =>
	t?.id ? t.edytor.facade.tableGrid(t.id) : null;

export const positionOf = (cell: Block | null | undefined): CellPosition | null => {
	if (!cell?.id || !cell.edytor.facade.isTableCell(cell.id)) return null;
	const table = tableOf(cell);
	const grid = gridOf(table);
	if (!table || !grid) return null;
	for (let row = 0; row < grid.rows.length; row++) {
		const column = grid.rows[row]!.cells.indexOf(cell.id);
		if (column >= 0) return { table, grid, row, column };
	}
	return null;
};

export const cellAt = (t: Block, g: TableGrid, r: number, c: number) => {
	const id = g.rows[r]?.cells[c];
	return id ? (t.edytor.idToBlock.get(id) ?? null) : null;
};

export const caretCell = (e: Edytor): Block | null => {
	const b = e.selection.textRange().startText?.parent;
	return b?.id && e.facade.isTableCell(b.id) ? b : null;
};

const run = <O extends TableOp>(
	t: Block,
	op: O,
	payload: Commands[O],
	prep: (f: Edytor['facade'], p: Commands[O]) => Prepared
) => {
	const res = t.edytor.dispatcher.plan(op, payload, (p) => prep(t.edytor.facade, p), t);
	return res.status === 'refused' ? null : res;
};

export const insertRow = (t: Block, index: number, caret = false): Block | null => {
	const p = run(t, 'insertTableRow', { index }, (f, x) => ops.insertTableRow(f, t.id, x.index));
	const row = p ? (t.edytor.idToBlock.get(p.ids[0]!) ?? null) : null;
	if (row && caret) t.edytor.dispatcher.caretIn(row.children[0]?.firstText, 0);
	return row;
};

export const deleteRows = (t: Block, rows: readonly Block[]) =>
	run(t, 'deleteTableRows', { rows: [...rows] }, (f, x) =>
		ops.deleteTableRows(
			f,
			x.rows.map((r) => r.id)
		)
	) !== null;

export const insertColumn = (t: Block, index: number, width?: number, caret?: number) => {
	const ok =
		run(t, 'insertTableColumn', { index, width }, (f, x) =>
			ops.insertTableColumn(f, t.id, x.index, x.width)
		) !== null;
	const g = ok && caret !== undefined ? gridOf(t) : null;
	if (g) {
		const at = Math.max(0, Math.min(Math.trunc(index) || 0, g.columns.length - 1));
		const text = cellAt(t, g, caret!, at)?.firstText;
		if (text) t.edytor.dispatcher.caretIn(text, 0);
	}
	return ok;
};

export const deleteColumn = (t: Block, column: string | number) =>
	run(t, 'deleteTableColumn', { column }, (f, x) => ops.deleteTableColumn(f, t.id, x.column)) !==
	null;

export const moveColumn = (t: Block, column: string | number, to: number) =>
	run(t, 'moveTableColumn', { column, to }, (f, x) =>
		ops.moveTableColumn(f, t.id, x.column, x.to)
	) !== null;

export const moveRows = (t: Block, rows: readonly Block[], to: number) =>
	run(t, 'moveTableRows', { rows: [...rows], to }, (f, x) =>
		ops.moveTableRows(
			f,
			x.rows.map((r) => r.id),
			x.to
		)
	) !== null;

export const fillCell = (t: Block, row: string, column: string | number): Block | null => {
	const p = run(t, 'fillTableCell', { row, column }, (f, x) =>
		ops.fillTableCell(f, x.row, x.column)
	);
	const cell = p ? (t.edytor.idToBlock.get(p.ids[0]!) ?? null) : null;
	if (cell) t.edytor.dispatcher.caretIn(cell.firstText, 0);
	return cell;
};

export const isFullWidth = (data: Record<string, unknown> | undefined, fallback: boolean) =>
	typeof data?.fullWidth === 'boolean' ? data.fullWidth : fallback;

export const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

export const widthOf = (col: unknown, fallback: number): number => {
	const w = (col as { width?: unknown } | null)?.width;
	return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : fallback;
};

const colId = (c: unknown) => (c as { id?: unknown } | null)?.id;
const colEntries = (t: Block) => {
	const s = t.edytor.facade.blockDataOf(t.id)?.columns;
	return Array.isArray(s) ? s : [];
};

export const columnWidths = (t: Block, def: number) => {
	const e = colEntries(t);
	return (gridOf(t)?.columns ?? []).map((id) =>
		widthOf(
			e.find((c) => colId(c) === id),
			def
		)
	);
};

export const patchColumnWidths = (
	t: Block,
	ids: readonly (string | undefined)[],
	ws: number | readonly (number | undefined)[],
	def: number
) => {
	const e = colEntries(t);
	const items = t.edytor.facade.dataItemIds(t.id, ['columns']);
	const ops = ids.flatMap((id, i) => {
		const at = e.findIndex((c) => colId(c) === id);
		const item = items[at];
		const w = typeof ws === 'number' ? ws : ws[i];
		return at < 0 || item === undefined || w === undefined || w === widthOf(e[at], def)
			? []
			: [{ path: ['columns', item, 'width'], value: w }];
	});
	if (ops.length) t.edytor.patchData(t.id, ops);
};

export const distributeColumns = (t: Block, def: number, min: number) => {
	const cols = gridOf(t)?.columns;
	if (!cols || cols.length < 2) return;
	const ws = columnWidths(t, def);
	patchColumnWidths(
		t,
		cols,
		Math.max(min, Math.round(ws.reduce((s, x) => s + x, 0) / cols.length)),
		def
	);
};

export const tabFrom = (cell: Block, step: 1 | -1): boolean => {
	const at = positionOf(cell);
	if (!at) return false;
	const { table, grid } = at;
	const w = grid.columns.length;
	for (let i = at.row * w + at.column + step; i >= 0 && i < grid.rows.length * w; i += step) {
		const text = cellAt(table, grid, Math.floor(i / w), i % w)?.lastText;
		if (text) {
			table.edytor.selection.selectText(text, text.length);
			return true;
		}
	}
	if (step > 0) insertRow(table, grid.rows.length, true);
	return true;
};

export const verticalFrom = (cell: Block, step: 1 | -1): boolean => {
	const at = positionOf(cell);
	const e = cell.edytor;
	const { startText, yStart } = e.selection.textRange();
	if (!at || !e.selection.projection.isCollapsed || !startText) return false;
	if (step < 0 ? startText !== cell.firstText : startText !== cell.lastText) return false;
	const val = startText.stringContent;
	const col = yStart - val.lastIndexOf('\n', yStart - 1) - 1;
	const caret = caretBox(startText, yStart, step < 0);
	const edge = caret && caretBox(startText, step < 0 ? 0 : val.length, step < 0);
	if (caret && edge) {
		if (!sameLine(caret, edge)) {
			const other = caretBox(startText, yStart, step > 0);
			if (!other || !sameLine(other, edge)) return false;
			e.selection.selectText(startText, landing(startText, -step as 1 | -1, caret, col));
			return true;
		}
	} else if (step < 0 ? val.lastIndexOf('\n', yStart - 1) >= 0 : val.indexOf('\n', yStart) >= 0)
		return false;
	for (let r = at.row + step; r >= 0 && r < at.grid.rows.length; r += step) {
		const target = cellAt(at.table, at.grid, r, at.column);
		const text = step < 0 ? target?.lastText : target?.firstText;
		if (!text) continue;
		e.selection.selectText(text, landing(text, step, caret, col));
		return true;
	}
	return false;
};

const landing = (text: Text, step: 1 | -1, caret: DOMRect | null, col: number): number => {
	const s = text.stringContent;
	const len = s.length;
	const edge = caret && caretBox(text, step > 0 ? 0 : len, step > 0);
	if (caret && edge) {
		let best = step > 0 ? 0 : len;
		let dist = Infinity;
		for (let o = best; o >= 0 && o <= len; o += step) {
			const box = caretBox(text, o, step > 0);
			if (!box || !sameLine(box, edge)) break;
			const d = Math.abs(box.left - caret.left);
			if (d < dist) [best, dist] = [o, d];
		}
		return best;
	}
	const start = step < 0 ? s.lastIndexOf('\n') + 1 : 0;
	const end = step < 0 ? len : (s.indexOf('\n') + 1 || len + 1) - 1;
	return Math.min(start + col, end);
};
