/**
 * This oracle owns Edytor v9.3's collaborative table column-identity, O(1)
 * normalization, and native rectangular multi-cell selection promises across
 * `tablePlugin` and `clipboard.ts`, checked on both `createLocalBackend` and
 * `createCrdtBackend` as well as headless `loadDocument` room readers. It owns
 * `src/lib/plugins/table.ts` and `src/lib/commands/clipboard.ts`.
 *
 * ```ts
 * insertTable(editor, 2, 3) // → data.columns = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }]
 * tableColumns(editor.doc, tid) // → canonical { id, width? }[] matching every cell's data.column
 * // Peer A adds a column while Peer B adds a row; sync + local edit
 * // → normalizeTableInTx pads missing (rowId, colId) deterministically; peers & room agree
 * cellRect(editor) // → { tableId, r0, r1, c0, c1, cellIds } iff blocksSelection is a true rectangle
 * // Delete on cellRect → clears text in 1 tx keeping grid; undo() restores all cell text
 * // Copy/paste cellRect → emits TSV + HTML + lossless fragment; paste preserves grid & column IDs
 * ```
 *
 * The obvious mistake in collaborative tables is addressing columns by array
 * index and storing bare numbers in `data.columns`. When Peer A inserts or
 * moves a column while Peer B adds a row or edits a cell, positional indexes
 * shift, cells attach to the wrong columns, and concurrent padding mints two
 * duplicate cells for the same `(rowId, colId)` slot.
 *
 * Three moving parts govern the contract: the **stable column list**
 * (`table.data.columns` as `{ id, width? }[]` paired with `cell.data.column`),
 * the **deterministic pad normalizer** (`normalizeTableInTx`, using a
 * deterministic `padCellId(rowId, colId)` so concurrent pads merge via
 * incarnation identity while empty unlisted orphans are removed), and the
 * **rectangular cell selection** (`cellRect` over `blocksSelection(cellIds)`
 * with Shift+Arrow expansion, grid-preserving Delete, mark toggling, and
 * TSV/HTML/fragment clipboard round-tripping).
 *
 * Laws:
 * - For every sequence of table operations (`addTableRow`, `addTableColumn`,
 *   `deleteTableRow`, `deleteTableColumn`, `moveTableRow`, `moveTableColumn`,
 *   `setTableColumnWidths`, cell typing, `cellRect` Delete/bold/copy-paste,
 *   `undo`, `redo`), `createLocalBackend` and `createCrdtBackend` stay
 *   rectangular, keep `tableColumns` aligned with every cell's `data.column`,
 *   match the independent grid model, and agree on visible grid and widths.
 * - For every multi-peer CRDT table history (both canonical `{ id }` and legacy
 *   numeric-width `[120, 200]` seeds) with concurrent row/column/width/text ops
 *   and reordered/duplicated delivery via `scheduleFrom`, all peers converge
 *   identically after sync + normalization, preserve surviving text (including
 *   both peers' text under concurrent deterministic cell padding), and agree
 *   with a headless `loadDocument` room reader.
 * - For every rectangular cell selection, `cellRect` accepts true rectangles
 *   and rejects diagonals or mixed-table sets, Shift+Arrows expand/contract
 *   from the anchor, Delete clears text in 1 undoable step keeping the grid,
 *   `toggleMark` formats every selected cell, and copy/paste round-trips TSV,
 *   HTML, and lossless fragments cleanly into offset targets.
 *
 * Limits: Headless editor + keymap + clipboard drivers verify all state, CRDT,
 * and serialization contracts; pointer drag and CSS highlight rendering in real
 * browsers are verified in `tests/editor-dom/table-rect-selection.spec.ts`.
 */
import { Steps } from '../oracles/steps.js';
import fc from 'fast-check';
import { test, expect } from 'vitest';
import { oracleProperty, pass, scheduleFrom, violation } from '@tanstack/oracles';
import { pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';
import { deleteBackward, insertText, toggleMark } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { blocksSelection, caret } from '../../lib/core/selection.js';
import type { BlockId, DocView, Editor, JsonDoc } from '../../lib/core/types.js';
import { Y } from '../../lib/crdt/engine.js';
import { asEngineDoc } from '../../lib/crdt/structs.js';
import type { EdytorDoc } from '../../lib/crdt/edytor-doc.js';
import { bindCrdt, defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
import { createCrdtBackend, type CrdtBackend } from '../../lib/crdt/v9/backend.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import {
	addTableColumn,
	addTableRow,
	cellRect,
	deleteTableColumn,
	deleteTableRow,
	ensureColumnIds,
	insertTable,
	mergeTableCells,
	moveTableColumn,
	moveTableRow,
	normalizeTable,
	setTableColumnWidths,
	splitTableCell,
	tableColumns,
	tablePlugin
} from '../../lib/plugins/table.js';
import { resolveTableSpans, spanNum } from '../../lib/utils/tableSpan.js';

// ── Shared pure helpers ─────────────────────────────────────────────────────

const runKey = (ed: Editor, chord: string): boolean => {
	for (const fn of ed.keymap.get(chord) ?? [])
		if (fn(ed, undefined as unknown as KeyboardEvent)) return true;
	return false;
};

const makeDataTransfer = (map: Record<string, string>): DataTransfer =>
	({
		files: [],
		types: Object.keys(map),
		getData: (t: string) => map[t] ?? ''
	}) as unknown as DataTransfer;

type GridSnap = {
	readonly rows: readonly (readonly { readonly text: string; readonly bold: boolean }[])[];
	readonly widths: readonly (number | null)[];
};

const readGrid = (doc: DocView, tableId: BlockId): GridSnap | null => {
	const tbl = doc.block(tableId);
	if (tbl?.type !== 'table') return null;
	const cols = tableColumns(doc, tableId);
	const rows = doc.children(tableId).map((rid) =>
		doc.children(rid).map((cid) => {
			const b = doc.block(cid)!;
			const text = doc.textOf(cid);
			const bold =
				text.length > 0 && b.runs.every((r) => 'atom' in r || !r.text || r.marks?.bold === true);
			return { text, bold };
		})
	);
	return { rows, widths: cols.map((c) => c.width ?? null) };
};

const checkTableCanonical = (doc: DocView, tableId: BlockId): string | null => {
	const tbl = doc.block(tableId);
	if (!tbl) return null;
	if (tbl.type !== 'table') return `expected table, got ${tbl.type}`;
	const rows = doc.children(tableId);
	if (!rows.length) return 'live table has 0 rows';
	const cols = tableColumns(doc, tableId);
	if (!cols.length) return 'tableColumns returned empty';
	const raw = tbl.data?.columns;
	if (!Array.isArray(raw) || raw.length !== cols.length)
		return `data.columns length mismatch: ${JSON.stringify(raw)} vs ${cols.length}`;
	const idSet = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object' || typeof (entry as { id?: unknown }).id !== 'string')
			return `non-canonical column entry: ${JSON.stringify(entry)}`;
		const id = (entry as { id: string }).id;
		if (!id || idSet.has(id)) return `empty or duplicate column id: ${id}`;
		idSet.add(id);
		const w = (entry as { width?: unknown }).width;
		if (w !== undefined && (typeof w !== 'number' || !Number.isFinite(w) || w < 60))
			return `invalid column width: ${String(w)}`;
	}
	for (const rid of rows) {
		if (doc.block(rid)?.type !== 'tableRow') return 'child is not tableRow';
		const cells = doc.children(rid);
		if (cells.length !== cols.length)
			return `ragged row ${rid}: ${cells.length} cells !== ${cols.length} cols`;
		const rowCols = new Set<string>();
		for (let ci = 0; ci < cells.length; ci++) {
			const cid = cells[ci]!;
			const cb = doc.block(cid);
			if (cb?.type !== 'tableCell') return 'row child is not tableCell';
			const cId = cb.data?.column;
			if (typeof cId !== 'string' || !idSet.has(cId))
				return `cell ${cid} has invalid data.column=${String(cId)}`;
			if (cId !== cols[ci]!.id)
				return `cell ${cid} col ${cId} !== expected col ${cols[ci]!.id} at index ${ci}`;
			rowCols.add(cId);
		}
		if (rowCols.size !== cols.length) return `duplicate cell column in row ${rid}`;
	}
	return null;
};

// ── Law 1: Dual-backend parity, stable column IDs & independent grid model ──

type DualOp =
	| { kind: 'add-row'; idx: number }
	| { kind: 'add-col'; idx: number }
	| { kind: 'del-row'; idx: number }
	| { kind: 'del-col'; idx: number }
	| { kind: 'move-row'; from: number; to: number }
	| { kind: 'move-col'; from: number; to: number }
	| { kind: 'set-widths'; base: number }
	| { kind: 'type'; r: number; c: number; text: string }
	| { kind: 'rect-delete'; r0: number; c0: number; r1: number; c1: number }
	| { kind: 'rect-delete-back'; r0: number; c0: number; r1: number; c1: number }
	| { kind: 'rect-type'; r0: number; c0: number; r1: number; c1: number; text: string }
	| { kind: 'rect-bold'; r0: number; c0: number; r1: number; c1: number }
	| { kind: 'rect-copy-paste'; r0: number; c0: number; dr: number; dc: number }
	| { kind: 'undo' }
	| { kind: 'redo' };

type DualHistory = {
	readonly initRows: number;
	readonly initCols: number;
	readonly ops: readonly DualOp[];
};

const safeTok = fc.constantFrom('a', 'b1', 'hi', 'xy', 'z9');

const dualOpArb: fc.Arbitrary<DualOp> = fc.oneof(
	fc.record({ kind: fc.constant('add-row' as const), idx: fc.integer({ min: 0, max: 4 }) }),
	fc.record({ kind: fc.constant('add-col' as const), idx: fc.integer({ min: 0, max: 4 }) }),
	fc.record({ kind: fc.constant('del-row' as const), idx: fc.integer({ min: 0, max: 4 }) }),
	fc.record({ kind: fc.constant('del-col' as const), idx: fc.integer({ min: 0, max: 4 }) }),
	fc.record({
		kind: fc.constant('move-row' as const),
		from: fc.integer({ min: 0, max: 4 }),
		to: fc.integer({ min: 0, max: 5 })
	}),
	fc.record({
		kind: fc.constant('move-col' as const),
		from: fc.integer({ min: 0, max: 4 }),
		to: fc.integer({ min: 0, max: 5 })
	}),
	fc.record({ kind: fc.constant('set-widths' as const), base: fc.integer({ min: 60, max: 200 }) }),
	fc.record({
		kind: fc.constant('type' as const),
		r: fc.integer({ min: 0, max: 3 }),
		c: fc.integer({ min: 0, max: 3 }),
		text: safeTok
	}),
	fc.record({
		kind: fc.constant('rect-delete' as const),
		r0: fc.integer({ min: 0, max: 2 }),
		c0: fc.integer({ min: 0, max: 2 }),
		r1: fc.integer({ min: 0, max: 2 }),
		c1: fc.integer({ min: 0, max: 2 })
	}),
	fc.record({
		kind: fc.constant('rect-delete-back' as const),
		r0: fc.integer({ min: 0, max: 2 }),
		c0: fc.integer({ min: 0, max: 2 }),
		r1: fc.integer({ min: 0, max: 2 }),
		c1: fc.integer({ min: 0, max: 2 })
	}),
	fc.record({
		kind: fc.constant('rect-type' as const),
		r0: fc.integer({ min: 0, max: 2 }),
		c0: fc.integer({ min: 0, max: 2 }),
		r1: fc.integer({ min: 0, max: 2 }),
		c1: fc.integer({ min: 0, max: 2 }),
		text: safeTok
	}),
	fc.record({
		kind: fc.constant('rect-bold' as const),
		r0: fc.integer({ min: 0, max: 2 }),
		c0: fc.integer({ min: 0, max: 2 }),
		r1: fc.integer({ min: 0, max: 2 }),
		c1: fc.integer({ min: 0, max: 2 })
	}),
	fc.record({
		kind: fc.constant('rect-copy-paste' as const),
		r0: fc.integer({ min: 0, max: 1 }),
		c0: fc.integer({ min: 0, max: 1 }),
		dr: fc.integer({ min: 0, max: 1 }),
		dc: fc.integer({ min: 0, max: 1 })
	}),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) })
);

const dualHistoryArb: fc.Arbitrary<DualHistory> = fc.record({
	initRows: fc.integer({ min: 2, max: 3 }),
	initCols: fc.integer({ min: 2, max: 3 }),
	ops: fc.array(dualOpArb, { minLength: 1, maxLength: 10 })
});

// Independent pure grid model (zero production runtime imports)
type ModelCell = { text: string; bold: boolean };
type ModelTable = { rows: ModelCell[][]; widths: (number | null)[] } | null;

const cloneModel = (m: ModelTable): ModelTable =>
	m ? { rows: m.rows.map((r) => r.map((c) => ({ ...c }))), widths: [...m.widths] } : null;

const runDualModel = (h: DualHistory): ModelTable => {
	let cur: ModelTable = {
		rows: Array.from({ length: h.initRows }, () =>
			Array.from({ length: h.initCols }, () => ({ text: '', bold: false }))
		),
		widths: Array.from({ length: h.initCols }, () => null)
	};
	const undoStack: ModelTable[] = [];
	const redoStack: ModelTable[] = [];
	const commit = (next: ModelTable) => {
		undoStack.push(cloneModel(cur));
		redoStack.length = 0;
		cur = next;
	};
	for (const op of h.ops) {
		if (op.kind === 'undo') {
			if (undoStack.length) {
				redoStack.push(cloneModel(cur));
				cur = undoStack.pop()!;
			}
			continue;
		}
		if (op.kind === 'redo') {
			if (redoStack.length) {
				undoStack.push(cloneModel(cur));
				cur = redoStack.pop()!;
			}
			continue;
		}
		if (!cur) continue;
		const R = cur.rows.length;
		const C = cur.widths.length;
		switch (op.kind) {
			case 'add-row': {
				const at = Math.min(op.idx, R);
				const next = cloneModel(cur)!;
				next.rows.splice(
					at,
					0,
					Array.from({ length: C }, () => ({ text: '', bold: false }))
				);
				commit(next);
				break;
			}
			case 'add-col': {
				const at = Math.min(op.idx, C);
				const next = cloneModel(cur)!;
				next.widths.splice(at, 0, null);
				for (const r of next.rows) r.splice(at, 0, { text: '', bold: false });
				commit(next);
				break;
			}
			case 'del-row': {
				const idx = op.idx % R;
				if (R <= 1) commit(null);
				else {
					const next = cloneModel(cur)!;
					next.rows.splice(idx, 1);
					commit(next);
				}
				break;
			}
			case 'del-col': {
				const idx = op.idx % C;
				if (C <= 1) commit(null);
				else {
					const next = cloneModel(cur)!;
					next.widths.splice(idx, 1);
					for (const r of next.rows) r.splice(idx, 1);
					commit(next);
				}
				break;
			}
			case 'move-row': {
				const from = op.from % R;
				const slot = Math.min(op.to, R);
				if (slot === from || slot === from + 1) break;
				const next = cloneModel(cur)!;
				const [row] = next.rows.splice(from, 1);
				const at = slot > from ? slot - 1 : slot;
				next.rows.splice(at, 0, row!);
				commit(next);
				break;
			}
			case 'move-col': {
				const from = op.from % C;
				const slot = Math.min(op.to, C);
				if (slot === from || slot === from + 1) break;
				const next = cloneModel(cur)!;
				const at = slot > from ? slot - 1 : slot;
				const [w] = next.widths.splice(from, 1);
				next.widths.splice(at, 0, w!);
				for (const r of next.rows) {
					const [cell] = r.splice(from, 1);
					r.splice(at, 0, cell!);
				}
				commit(next);
				break;
			}
			case 'set-widths': {
				const next = cloneModel(cur)!;
				next.widths = Array.from({ length: C }, (_, i) => Math.max(60, op.base + i * 20));
				if (next.widths.some((w, i) => w !== cur!.widths[i])) commit(next);
				break;
			}
			case 'type': {
				const r = op.r % R;
				const c = op.c % C;
				const next = cloneModel(cur)!;
				const cell = next.rows[r]![c]!;
				cell.text = cell.text + op.text;
				commit(next);
				break;
			}
			case 'rect-delete':
			case 'rect-delete-back': {
				const r0 = Math.min(op.r0 % R, op.r1 % R);
				const r1 = Math.max(op.r0 % R, op.r1 % R);
				const c0 = Math.min(op.c0 % C, op.c1 % C);
				const c1 = Math.max(op.c0 % C, op.c1 % C);
				const next = cloneModel(cur)!;
				let any = false;
				for (let r = r0; r <= r1; r++) {
					for (let c = c0; c <= c1; c++) {
						if (next.rows[r]![c]!.text.length > 0) {
							next.rows[r]![c] = { text: '', bold: false };
							any = true;
						}
					}
				}
				if (any) commit(next);
				break;
			}
			case 'rect-type': {
				const r0 = Math.min(op.r0 % R, op.r1 % R);
				const r1 = Math.max(op.r0 % R, op.r1 % R);
				const c0 = Math.min(op.c0 % C, op.c1 % C);
				const c1 = Math.max(op.c0 % C, op.c1 % C);
				const next = cloneModel(cur)!;
				for (let r = r0; r <= r1; r++) {
					for (let c = c0; c <= c1; c++) {
						next.rows[r]![c] = { text: '', bold: false };
					}
				}
				next.rows[r0]![c0] = { text: op.text, bold: false };
				commit(next);
				break;
			}
			case 'rect-bold': {
				const r0 = Math.min(op.r0 % R, op.r1 % R);
				const r1 = Math.max(op.r0 % R, op.r1 % R);
				const c0 = Math.min(op.c0 % C, op.c1 % C);
				const c1 = Math.max(op.c0 % C, op.c1 % C);
				const next = cloneModel(cur)!;
				let anyNonEmpty = false;
				let allBold = true;
				for (let r = r0; r <= r1; r++) {
					for (let c = c0; c <= c1; c++) {
						const cell = next.rows[r]![c]!;
						if (cell.text.length > 0) {
							anyNonEmpty = true;
							if (!cell.bold) allBold = false;
						}
					}
				}
				if (anyNonEmpty) {
					const target = !allBold;
					for (let r = r0; r <= r1; r++) {
						for (let c = c0; c <= c1; c++) {
							if (next.rows[r]![c]!.text.length > 0) next.rows[r]![c]!.bold = target;
						}
					}
					commit(next);
				}
				break;
			}
			case 'rect-copy-paste': {
				const sr0 = Math.min(op.r0, R - 1);
				const sc0 = Math.min(op.c0, C - 1);
				const sr1 = Math.min(sr0 + op.dr, R - 1);
				const sc1 = Math.min(sc0 + op.dc, C - 1);
				const copied = [];
				for (let r = sr0; r <= sr1; r++) {
					const row: ModelCell[] = [];
					for (let c = sc0; c <= sc1; c++) row.push({ ...cur.rows[r]![c]! });
					copied.push(row);
				}
				// Paste at (R - 1, C - 1) to test expansion + overwrite
				const pr0 = R - 1;
				const pc0 = C - 1;
				const needR = Math.max(R, pr0 + copied.length);
				const needC = Math.max(C, pc0 + copied[0]!.length);
				let mutated = needR > R || needC > C;
				const next = cloneModel(cur)!;
				while (next.widths.length < needC) next.widths.push(null);
				for (const row of next.rows) {
					while (row.length < needC) row.push({ text: '', bold: false });
				}
				while (next.rows.length < needR) {
					next.rows.push(Array.from({ length: needC }, () => ({ text: '', bold: false })));
				}
				for (let dr = 0; dr < copied.length; dr++) {
					for (let dc = 0; dc < copied[dr]!.length; dc++) {
						const prev = next.rows[pr0 + dr]![pc0 + dc]!;
						const src = copied[dr]![dc]!;
						if (prev.text.length > 0 || src.text.length > 0) mutated = true;
						next.rows[pr0 + dr]![pc0 + dc] = { ...src };
					}
				}
				if (mutated) commit(next);
				break;
			}
		}
	}
	return cur;
};

const runDualDriver = (ed: Editor, h: DualHistory) => {
	ed.setSelection(caret('p0', 0));
	const tid = insertTable(ed, h.initRows, h.initCols)!;
	ed.backend.stopCapturing();
	let issue: string | null = checkTableCanonical(ed.doc, tid);
	let undoDepth = 0;
	let redoDepth = 0;
	const markCommit = () => {
		ed.backend.stopCapturing();
		undoDepth++;
		redoDepth = 0;
	};
	for (const op of h.ops) {
		if (issue) break;
		if (op.kind === 'undo') {
			if (undoDepth > 0) {
				ed.undo();
				undoDepth--;
				redoDepth++;
			}
			issue = checkTableCanonical(ed.doc, tid);
			continue;
		}
		if (op.kind === 'redo') {
			if (redoDepth > 0) {
				ed.redo();
				undoDepth++;
				redoDepth--;
			}
			issue = checkTableCanonical(ed.doc, tid);
			continue;
		}
		if (!ed.doc.block(tid)) continue;
		const rows = ed.doc.children(tid);
		const R = rows.length;
		const C = tableColumns(ed.doc, tid).length;
		switch (op.kind) {
			case 'add-row':
				addTableRow(ed, tid, Math.min(op.idx, R));
				markCommit();
				break;
			case 'add-col':
				addTableColumn(ed, tid, Math.min(op.idx, C));
				markCommit();
				break;
			case 'del-row':
				deleteTableRow(ed, rows[op.idx % R]!);
				markCommit();
				break;
			case 'del-col':
				deleteTableColumn(ed, tid, op.idx % C);
				markCommit();
				break;
			case 'move-row': {
				const from = op.from % R;
				const slot = Math.min(op.to, R);
				if (moveTableRow(ed, tid, from, slot)) markCommit();
				break;
			}
			case 'move-col': {
				const from = op.from % C;
				const slot = Math.min(op.to, C);
				if (moveTableColumn(ed, tid, from, slot)) markCommit();
				break;
			}
			case 'set-widths': {
				const vBefore = ed.doc.version;
				setTableColumnWidths(
					ed,
					tid,
					Array.from({ length: C }, (_, i) => Math.max(60, op.base + i * 20))
				);
				if (ed.doc.version !== vBefore) markCommit();
				break;
			}
			case 'type': {
				const cid = ed.doc.children(rows[op.r % R]!)[op.c % C]!;
				ed.setSelection(caret(cid, ed.doc.lengthOf(cid)));
				insertText(ed, op.text);
				markCommit();
				break;
			}
			case 'rect-delete':
			case 'rect-delete-back': {
				const r0 = Math.min(op.r0 % R, op.r1 % R);
				const r1 = Math.max(op.r0 % R, op.r1 % R);
				const c0 = Math.min(op.c0 % C, op.c1 % C);
				const c1 = Math.max(op.c0 % C, op.c1 % C);
				const ids: BlockId[] = [];
				let any = false;
				for (let r = r0; r <= r1; r++) {
					for (let c = c0; c <= c1; c++) {
						const cid = ed.doc.children(rows[r]!)[c]!;
						ids.push(cid);
						if (ed.doc.lengthOf(cid) > 0) any = true;
					}
				}
				ed.setSelection(blocksSelection(ids));
				if (op.kind === 'rect-delete') runKey(ed, 'delete');
				else deleteBackward(ed);
				if (ids.some((id) => !ed.doc.block(id))) issue = `${op.kind} removed tableCell block`;
				if (any) markCommit();
				break;
			}
			case 'rect-type': {
				const r0 = Math.min(op.r0 % R, op.r1 % R);
				const r1 = Math.max(op.r0 % R, op.r1 % R);
				const c0 = Math.min(op.c0 % C, op.c1 % C);
				const c1 = Math.max(op.c0 % C, op.c1 % C);
				const ids: BlockId[] = [];
				for (let r = r0; r <= r1; r++) {
					for (let c = c0; c <= c1; c++) ids.push(ed.doc.children(rows[r]!)[c]!);
				}
				ed.setSelection(blocksSelection(ids));
				insertText(ed, op.text);
				if (ids.some((id) => !ed.doc.block(id))) issue = 'rect-type removed tableCell block';
				markCommit();
				break;
			}
			case 'rect-bold': {
				const r0 = Math.min(op.r0 % R, op.r1 % R);
				const r1 = Math.max(op.r0 % R, op.r1 % R);
				const c0 = Math.min(op.c0 % C, op.c1 % C);
				const c1 = Math.max(op.c0 % C, op.c1 % C);
				const ids: BlockId[] = [];
				let any = false;
				for (let r = r0; r <= r1; r++) {
					for (let c = c0; c <= c1; c++) {
						const cid = ed.doc.children(rows[r]!)[c]!;
						ids.push(cid);
						if (ed.doc.lengthOf(cid) > 0) any = true;
					}
				}
				ed.setSelection(blocksSelection(ids));
				const did = toggleMark(ed, 'bold');
				if (did && any) markCommit();
				break;
			}
			case 'rect-copy-paste': {
				const sr0 = Math.min(op.r0, R - 1);
				const sc0 = Math.min(op.c0, C - 1);
				const sr1 = Math.min(sr0 + op.dr, R - 1);
				const sc1 = Math.min(sc0 + op.dc, C - 1);
				const ids: BlockId[] = [];
				for (let r = sr0; r <= sr1; r++) {
					for (let c = sc0; c <= sc1; c++) ids.push(ed.doc.children(rows[r]!)[c]!);
				}
				ed.setSelection(blocksSelection(ids));
				const ser = serializeSelection(ed);
				const targetCell = ed.doc.children(rows[R - 1]!)[C - 1]!;
				ed.setSelection(blocksSelection([targetCell]));
				if (ser) {
					const v0 = ed.doc.version;
					pasteDataTransfer(
						ed,
						makeDataTransfer({
							'text/plain': ser.plain,
							'text/html': ser.html,
							...(ser.fragment ? { 'application/x-edytor-fragment': ser.fragment } : {})
						})
					);
					if (ed.doc.version !== v0) markCommit();
				}
				break;
			}
		}
		if (!issue) issue = checkTableCanonical(ed.doc, tid);
	}
	return { snap: readGrid(ed.doc, tid), issue };
};

oracleProperty({
	id: 'table-dual-backend-stable-columns',
	owns: ['src/lib/plugins/table.ts', 'src/lib/commands/clipboard.ts'],
	law: {
		statement:
			'For every sequence of table structure, width, text, rectangular-selection, clipboard, and undo/redo ops, createLocalBackend and createCrdtBackend maintain canonical { id, width? }[] columns aligned with cell.data.column, stay rectangular, match the independent grid model, and agree identically.',
		authority: 'Phase 2 stable column IDs & rectangular cell selection contract',
		limits:
			'Compares visible grid text, uniform cell bold marks, column widths, and canonical column invariants.'
	},
	histories: {
		arbitrary: dualHistoryArb,
		runs: 40,
		fixedSeeds: [3101],
		bases: 2,
		states: [
			'stable-col-ids-preserved',
			'rect-clear-and-undo',
			'rect-bold-and-copy-paste',
			'delete-last-col-removes-table'
		],
		constructed: [
			{
				name: 'move-resize-delete-preserves-column-ids',
				enters: ['stable-col-ids-preserved'],
				build: (): DualHistory => ({
					initRows: 2,
					initCols: 3,
					ops: [
						{ kind: 'type', r: 0, c: 0, text: 'a' },
						{ kind: 'type', r: 0, c: 2, text: 'z9' },
						{ kind: 'set-widths', base: 100 },
						{ kind: 'move-col', from: 0, to: 3 },
						{ kind: 'add-col', idx: 1 },
						{ kind: 'del-col', idx: 0 }
					]
				})
			},
			{
				name: 'rect-delete-clears-and-undo-restores',
				enters: ['rect-clear-and-undo'],
				build: (): DualHistory => ({
					initRows: 2,
					initCols: 2,
					ops: [
						{ kind: 'type', r: 0, c: 0, text: 'hi' },
						{ kind: 'type', r: 1, c: 1, text: 'xy' },
						{ kind: 'rect-delete', r0: 0, c0: 0, r1: 1, c1: 1 },
						{ kind: 'undo' },
						{ kind: 'rect-type', r0: 0, c0: 0, r1: 1, c1: 1, text: 'z9' },
						{ kind: 'undo' },
						{ kind: 'rect-delete-back', r0: 0, c0: 0, r1: 1, c1: 1 },
						{ kind: 'undo' }
					]
				})
			},
			{
				name: 'rect-bold-and-copy-paste-seq',
				enters: ['rect-bold-and-copy-paste'],
				build: (): DualHistory => ({
					initRows: 2,
					initCols: 2,
					ops: [
						{ kind: 'type', r: 0, c: 0, text: 'hi' },
						{ kind: 'type', r: 0, c: 1, text: 'b1' },
						{ kind: 'rect-bold', r0: 0, c0: 0, r1: 0, c1: 1 },
						{ kind: 'rect-copy-paste', r0: 0, c0: 0, dr: 0, dc: 1 }
					]
				})
			},
			{
				name: 'delete-last-col-removes-table-seq',
				enters: ['delete-last-col-removes-table'],
				build: (): DualHistory => ({
					initRows: 2,
					initCols: 2,
					ops: [
						{ kind: 'del-col', idx: 1 },
						{ kind: 'del-col', idx: 0 }
					]
				})
			}
		]
	},
	model: (h) => runDualModel(h),
	reached: (h) => {
		const s = new Set<string>();
		const kinds = h.ops.map((o) => o.kind);
		if (kinds.includes('set-widths') && kinds.includes('move-col') && kinds.includes('del-col'))
			s.add('stable-col-ids-preserved');
		if (kinds.includes('rect-delete') && kinds.includes('undo')) s.add('rect-clear-and-undo');
		if (kinds.includes('rect-bold') && kinds.includes('rect-copy-paste'))
			s.add('rect-bold-and-copy-paste');
		if (runDualModel(h) === null && kinds.includes('del-col'))
			s.add('delete-last-col-removes-table');
		return s;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = { children: [{ id: 'p0', type: 'paragraph', runs: [] }] };
		const localEd = createEditor({
			backend: createLocalBackend({ initial }),
			plugins: [richTextPlugin(), tablePlugin()]
		});
		const crdtEd = createEditor({
			backend: createCrdtBackend({ initial }),
			plugins: [richTextPlugin(), tablePlugin()]
		});
		try {
			const resL = runDualDriver(localEd, h);
			const resC = runDualDriver(crdtEd, h);
			const expected = runDualModel(h);
			const expStr = JSON.stringify(expected);
			const locStr = JSON.stringify(resL.snap);
			const crdtStr = JSON.stringify(resC.snap);
			observe('dual-result', {
				issueL: resL.issue,
				issueC: resC.issue,
				localMatchesModel: locStr === expStr,
				crdtMatchesModel: crdtStr === expStr,
				dualParity: locStr === crdtStr
			});
		} finally {
			localEd.destroy();
			crdtEd.destroy();
		}
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, unknown> | undefined;
		if (o && !o.issueL && !o.issueC && o.localMatchesModel && o.crdtMatchesModel && o.dualParity)
			return pass;
		return violation(
			'dual-result',
			`Dual-backend table invariant failed: ${JSON.stringify(o)}`,
			'table-dual-backend-stable-columns'
		);
	},
	calibrations: [
		{
			name: 'detects-dual-parity-drift',
			history: { constructed: 'rect-bold-and-copy-paste-seq' },
			law: 'table-dual-backend-stable-columns',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, unknown>), dualParity: false }
				}))
		}
	]
});

// ── Law 2: Multi-peer CRDT table chaos + deterministic padding + room parity ─

type PeerTableOp =
	| { kind: 'add-row'; idx: number }
	| { kind: 'add-col'; idx: number }
	| { kind: 'del-col'; idx: number }
	| { kind: 'move-col'; from: number; to: number }
	| { kind: 'set-widths'; base: number }
	| { kind: 'type-cell'; r: number; c: number; tok: string };

type CollabTableHistory = {
	readonly seedKind: 'canonical' | 'legacy-numeric';
	readonly peers: 2 | 3;
	readonly ops0: readonly PeerTableOp[];
	readonly ops1: readonly PeerTableOp[];
	readonly ops2: readonly PeerTableOp[];
	readonly scheduleChoices: readonly number[];
	readonly duplicateUpdates: boolean;
	readonly concurrentPad: boolean;
};

const peerOpArb: fc.Arbitrary<PeerTableOp> = fc.oneof(
	fc.record({ kind: fc.constant('add-row' as const), idx: fc.integer({ min: 0, max: 3 }) }),
	fc.record({ kind: fc.constant('add-col' as const), idx: fc.integer({ min: 0, max: 3 }) }),
	fc.record({ kind: fc.constant('del-col' as const), idx: fc.integer({ min: 0, max: 2 }) }),
	fc.record({
		kind: fc.constant('move-col' as const),
		from: fc.integer({ min: 0, max: 2 }),
		to: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({ kind: fc.constant('set-widths' as const), base: fc.integer({ min: 80, max: 180 }) }),
	fc.record({
		kind: fc.constant('type-cell' as const),
		r: fc.integer({ min: 0, max: 2 }),
		c: fc.integer({ min: 0, max: 2 }),
		tok: fc.constantFrom('P', 'Q', 'R')
	})
);

const collabTableArb: fc.Arbitrary<CollabTableHistory> = fc.record({
	seedKind: fc.constantFrom('canonical' as const, 'legacy-numeric' as const),
	peers: fc.constantFrom(2 as const, 3 as const),
	ops0: fc.array(peerOpArb, { minLength: 1, maxLength: 3 }),
	ops1: fc.array(peerOpArb, { minLength: 1, maxLength: 3 }),
	ops2: fc.array(peerOpArb, { minLength: 0, maxLength: 2 }),
	scheduleChoices: fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 2, maxLength: 12 }),
	duplicateUpdates: fc.boolean(),
	concurrentPad: fc.boolean()
});

const makeSeedTable = (seedKind: 'canonical' | 'legacy-numeric'): JsonDoc => ({
	children: [
		{ id: 'p0', type: 'paragraph', runs: [{ text: 'lead' }] },
		{
			id: 'T1',
			type: 'table',
			data:
				seedKind === 'canonical'
					? { columns: [{ id: 'c1' }, { id: 'c2' }] }
					: { columns: [120, 200] },
			children: [
				{
					id: 'R1',
					type: 'tableRow',
					children: [
						{
							id: 'A1',
							type: 'tableCell',
							...(seedKind === 'canonical' ? { data: { column: 'c1' } } : {}),
							runs: [{ text: 'a1' }]
						},
						{
							id: 'B1',
							type: 'tableCell',
							...(seedKind === 'canonical' ? { data: { column: 'c2' } } : {}),
							runs: [{ text: 'b1' }]
						}
					]
				},
				{
					id: 'R2',
					type: 'tableRow',
					children: [
						{
							id: 'A2',
							type: 'tableCell',
							...(seedKind === 'canonical' ? { data: { column: 'c1' } } : {}),
							runs: [{ text: 'a2' }]
						},
						{
							id: 'B2',
							type: 'tableCell',
							...(seedKind === 'canonical' ? { data: { column: 'c2' } } : {}),
							runs: [{ text: 'b2' }]
						}
					]
				}
			]
		}
	]
});

const roomTableTexts = (state: Uint8Array): readonly (readonly string[])[] | null => {
	const room = loadDocument(state, { actor: { id: 'room' }, semantics: defaultSemantics });
	try {
		room.sync();
		const json = room.facade.toJSON();
		const tbl = json.children.find((b) => b.id === 'T1');
		if (!tbl) return null;
		return (tbl.children ?? []).map((r) =>
			(r.children ?? []).map((c) =>
				(c.content ?? []).map((x) => ('text' in x ? x.text : '\uFFFC')).join('')
			)
		);
	} finally {
		room.destroy();
	}
};

const clientTableTexts = (doc: DocView): readonly (readonly string[])[] | null => {
	if (!doc.block('T1')) return null;
	return doc.children('T1').map((r) => doc.children(r).map((c) => doc.textOf(c)));
};

oracleProperty({
	id: 'table-crdt-multi-peer-chaos-and-room-parity',
	owns: ['src/lib/plugins/table.ts'],
	law: {
		statement:
			'For every multi-peer CRDT table history (canonical { id } or legacy numeric [120, 200] seeds) with concurrent structure/width/text ops and out-of-order/duplicated sync via scheduleFrom, all peers converge identically after sync + normalization, preserve surviving text (including concurrent deterministic cell padding), and agree 100% with a headless loadDocument room reader.',
		authority: 'Phase 2 collaborative table convergence & room parity contract',
		limits: 'Tests 2–3 in-process CRDT peers with scheduled incremental update delivery.'
	},
	histories: {
		arbitrary: collabTableArb,
		runs: 35,
		fixedSeeds: [3202],
		bases: 2,
		states: [
			'concurrent-add-row-and-add-col',
			'concurrent-add-row-and-del-col',
			'legacy-numeric-concurrent-ops',
			'concurrent-move-and-resize'
		],
		constructed: [
			{
				name: 'concurrent-add-row-add-col-pad',
				enters: ['concurrent-add-row-and-add-col'],
				build: (base): CollabTableHistory => ({
					...base,
					seedKind: 'canonical',
					peers: 2,
					ops0: [{ kind: 'add-col', idx: 2 }],
					ops1: [{ kind: 'add-row', idx: 2 }],
					ops2: [],
					concurrentPad: true
				})
			},
			{
				name: 'concurrent-add-row-del-col',
				enters: ['concurrent-add-row-and-del-col'],
				build: (base): CollabTableHistory => ({
					...base,
					seedKind: 'canonical',
					peers: 2,
					ops0: [{ kind: 'del-col', idx: 1 }],
					ops1: [{ kind: 'add-row', idx: 2 }],
					ops2: [],
					concurrentPad: false
				})
			},
			{
				name: 'legacy-numeric-concurrent',
				enters: ['legacy-numeric-concurrent-ops'],
				build: (base): CollabTableHistory => ({
					...base,
					seedKind: 'legacy-numeric',
					peers: 2,
					ops0: [
						{ kind: 'add-col', idx: 1 },
						{ kind: 'type-cell', r: 0, c: 0, tok: 'P' }
					],
					ops1: [
						{ kind: 'add-row', idx: 2 },
						{ kind: 'set-widths', base: 140 }
					],
					ops2: [],
					concurrentPad: true
				})
			},
			{
				name: 'concurrent-move-and-resize-3p',
				enters: ['concurrent-move-and-resize'],
				build: (base): CollabTableHistory => ({
					...base,
					seedKind: 'canonical',
					peers: 3,
					ops0: [{ kind: 'move-col', from: 0, to: 2 }],
					ops1: [{ kind: 'set-widths', base: 150 }],
					ops2: [{ kind: 'type-cell', r: 1, c: 0, tok: 'R' }],
					concurrentPad: false
				})
			}
		]
	},
	model: () => true,
	reached: (h) => {
		const s = new Set<string>();
		const k0 = h.ops0.map((o) => o.kind);
		const k1 = h.ops1.map((o) => o.kind);
		if (
			h.concurrentPad &&
			((k0.includes('add-col') && k1.includes('add-row')) ||
				(k1.includes('add-col') && k0.includes('add-row')))
		)
			s.add('concurrent-add-row-and-add-col');
		if (
			(k0.includes('del-col') && k1.includes('add-row')) ||
			(k1.includes('del-col') && k0.includes('add-row'))
		)
			s.add('concurrent-add-row-and-del-col');
		if (h.seedKind === 'legacy-numeric') s.add('legacy-numeric-concurrent-ops');
		if (
			(k0.includes('move-col') && k1.includes('set-widths')) ||
			(k1.includes('move-col') && k0.includes('set-widths'))
		)
			s.add('concurrent-move-and-resize');
		return s;
	},
	driver: async (h, observe) => {
		const initial = makeSeedTable(h.seedKind);
		const backends: CrdtBackend[] = Array.from({ length: h.peers }, () =>
			createCrdtBackend({ initial })
		);
		const editors = backends.map((backend) =>
			createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] })
		);
		const outboxes: Uint8Array[][] = Array.from({ length: h.peers }, () => []);
		for (let i = 0; i < h.peers; i++) {
			backends[i]!.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
				if (origin !== 'remote' && origin !== 'seed') outboxes[i]!.push(new Uint8Array(u));
			});
		}

		const writtenTokens: { cellId: BlockId; tok: string }[] = [];
		const deletedColIds = new Set<string>();
		const applyPeerOps = (pi: number, ops: readonly PeerTableOp[]) => {
			const ed = editors[pi]!;
			for (let oi = 0; oi < ops.length; oi++) {
				const op = ops[oi]!;
				if (!ed.doc.block('T1')) break;
				const rows = ed.doc.children('T1');
				const cols = tableColumns(ed.doc, 'T1');
				if (!rows.length || !cols.length) break;
				switch (op.kind) {
					case 'add-row':
						addTableRow(ed, 'T1', Math.min(op.idx, rows.length));
						break;
					case 'add-col':
						addTableColumn(ed, 'T1', Math.min(op.idx, cols.length));
						break;
					case 'del-col':
						deletedColIds.add(cols[op.idx % cols.length]!.id);
						deleteTableColumn(ed, 'T1', op.idx % cols.length);
						break;
					case 'move-col':
						moveTableColumn(ed, 'T1', op.from % cols.length, Math.min(op.to, cols.length));
						break;
					case 'set-widths':
						setTableColumnWidths(
							ed,
							'T1',
							cols.map((_, i) => op.base + i * 25)
						);
						break;
					case 'type-cell': {
						const r = rows[op.r % rows.length]!;
						const cells = ed.doc.children(r);
						if (!cells.length) break;
						const ci = op.c % cells.length;
						const cid = cells[ci]!;
						const tok = `${op.tok}${pi}_${oi}`;
						ed.setSelection(caret(cid, ed.doc.lengthOf(cid)));
						insertText(ed, tok);
						writtenTokens.push({ cellId: cid, tok });
						break;
					}
				}
			}
		};

		const fullSync = () => {
			const states = backends.map((b) => b.encodeState());
			for (let i = 0; i < h.peers; i++) {
				for (let j = 0; j < h.peers; j++) {
					if (i !== j) backends[i]!.applyUpdate(states[j]!, 'remote');
				}
			}
		};

		let err: string | null = null;
		let padMergeOk = true;
		let preConverged = false;
		let preRoomParity = false;
		let preSurvivingOk = false;

		const expectedSurvivingInitTexts = (): string[] => {
			const out: string[] = [];
			if (!deletedColIds.has('c1')) out.push('a1', 'a2');
			if (!deletedColIds.has('c2')) out.push('b1', 'b2');
			return out;
		};

		const checkSurviving = (
			grid: readonly (readonly string[])[] | null,
			room: readonly (readonly string[])[] | null
		): boolean => {
			const mustKeep = expectedSurvivingInitTexts();
			if (!mustKeep.length) return true;
			if (!grid || !room) return false;
			const flatC = grid.flat();
			const flatR = room.flat();
			return mustKeep.every(
				(tok) => flatC.some((s) => s.includes(tok)) && flatR.some((s) => s.includes(tok))
			);
		};

		const activeOpLists = [h.ops0, h.ops1, h.ops2].slice(0, h.peers);
		const hadStructOrWidth = activeOpLists.some((ops) => ops.some((o) => o.kind !== 'type-cell'));

		try {
			for (let i = 0; i < h.peers; i++) applyPeerOps(i, activeOpLists[i]!);

			// Deliver incremental updates out of order & optionally duplicated via scheduleFrom
			const sched = scheduleFrom(h.scheduleChoices);
			const deliveries: Promise<void>[] = [];
			for (let from = 0; from < h.peers; from++) {
				for (let k = 0; k < outboxes[from]!.length; k++) {
					const pkt = outboxes[from]![k]!;
					for (let to = 0; to < h.peers; to++) {
						if (to === from) continue;
						const deliver = () => backends[to]!.applyUpdate(pkt, 'remote');
						deliveries.push(
							sched.schedule(undefined, `p${from}->p${to}#${k}`, `q${from}_${to}`).then(deliver)
						);
						if (h.duplicateUpdates) {
							deliveries.push(
								sched
									.schedule(undefined, `dup_p${from}->p${to}#${k}`, `d${from}_${to}`)
									.then(deliver)
							);
						}
					}
				}
			}
			await sched.waitIdle();
			await Promise.all(deliveries);

			// Check convergence, room parity & non-deleted surviving columns BEFORE any local normalize!
			const preClientGrids = editors.map((ed) => clientTableTexts(ed.doc));
			const preGridStrs = preClientGrids.map((g) => JSON.stringify(g));
			const preColsAll = editors.map((ed) => JSON.stringify(tableColumns(ed.doc, 'T1')));
			preConverged =
				preGridStrs.every((g) => g === preGridStrs[0]) &&
				preColsAll.every((c) => c === preColsAll[0]);
			const preRoom = roomTableTexts(backends[0]!.encodeState());
			preRoomParity = JSON.stringify(preRoom) === preGridStrs[0];
			preSurvivingOk = checkSurviving(preClientGrids[0]!, preRoom);

			// Concurrent independent deterministic padding test on peers 0 and 1
			if (h.concurrentPad && editors[0]!.doc.block('T1') && editors[1]!.doc.block('T1')) {
				const before0 = editors[0]!.doc.children('T1').flatMap((r) => editors[0]!.doc.children(r));
				const set0 = new Set(before0);
				// Trigger local normalize on BOTH peers independently before syncing
				normalizeTable(editors[0]!, 'T1');
				normalizeTable(editors[1]!, 'T1');
				const after0 = editors[0]!.doc.children('T1').flatMap((r) => editors[0]!.doc.children(r));
				const padded = after0.find((id) => !set0.has(id) && id.startsWith('tc_'));
				if (padded && editors[1]!.doc.block(padded)) {
					editors[0]!.setSelection(caret(padded, 0));
					insertText(editors[0]!, 'PAD0');
					editors[1]!.setSelection(caret(padded, 0));
					insertText(editors[1]!, 'PAD1');
					fullSync();
					const merged = editors[0]!.doc.textOf(padded);
					padMergeOk = merged.includes('PAD0') && merged.includes('PAD1');
				} else {
					fullSync();
				}
			}
			// Trigger one quiescent local edit on peer 0 if table still exists (runs normalizeTableInTx)
			if (editors[0]!.doc.block('T1')) {
				const r0 = editors[0]!.doc.children('T1')[0];
				const c0 = r0 ? editors[0]!.doc.children(r0)[0] : undefined;
				if (c0) {
					editors[0]!.setSelection(caret(c0, editors[0]!.doc.lengthOf(c0)));
					insertText(editors[0]!, '.');
				} else {
					normalizeTable(editors[0]!, 'T1');
				}
			}
			fullSync();
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}

		const canonicalIssues = editors.map((ed) => {
			const tbl = ed.doc.block('T1');
			if (!tbl) return null;
			const rawCols = tbl.data?.columns;
			const isObjCols = Array.isArray(rawCols) && rawCols.some((c) => !!c && typeof c === 'object');
			// Untouched legacy [120, 200] tables where peers only typed text intentionally keep numeric widths
			if (h.seedKind === 'legacy-numeric' && !hadStructOrWidth && !isObjCols) {
				const rows = ed.doc.children('T1');
				if (rows.length !== 2 || rows.some((r) => ed.doc.children(r).length !== 2))
					return 'legacy typing-only table lost rectangular shape';
				return null;
			}
			return checkTableCanonical(ed.doc, 'T1');
		});
		const postClientGrids = editors.map((ed) => clientTableTexts(ed.doc));
		const grids = postClientGrids.map((g) => JSON.stringify(g));
		const colsAll = editors.map((ed) => JSON.stringify(tableColumns(ed.doc, 'T1')));
		const converged = grids.every((g) => g === grids[0]) && colsAll.every((c) => c === colsAll[0]);

		const postRoom = roomTableTexts(backends[0]!.encodeState());
		const roomGrid = JSON.stringify(postRoom);
		const roomParity = roomGrid === grids[0];

		// Verify zero text loss for non-deleted initial columns AND tokens written to surviving cells
		const survivingTextOk =
			checkSurviving(postClientGrids[0]!, postRoom) &&
			(!editors[0]!.doc.block('T1') ||
				writtenTokens.every(
					(t) =>
						!editors[0]!.doc.block(t.cellId) || editors[0]!.doc.textOf(t.cellId).includes(t.tok)
				));

		for (const ed of editors) ed.destroy();
		for (const b of backends) b.destroy();

		observe('collab-table', {
			err,
			preConverged,
			preRoomParity,
			preSurvivingOk,
			converged,
			canonicalIssue: canonicalIssues.find((x) => x !== null) ?? null,
			survivingTextOk,
			padMergeOk,
			roomParity
		});
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, unknown> | undefined;
		if (
			o &&
			!o.err &&
			o.preConverged &&
			o.preRoomParity &&
			o.preSurvivingOk &&
			o.converged &&
			!o.canonicalIssue &&
			o.survivingTextOk &&
			o.padMergeOk &&
			o.roomParity
		)
			return pass;
		return violation(
			'collab-table',
			`Collaborative table law failed: ${JSON.stringify(o)}`,
			'table-crdt-multi-peer-chaos-and-room-parity'
		);
	},
	calibrations: [
		{
			name: 'detects-room-parity-mismatch',
			history: { constructed: 'concurrent-add-row-add-col-pad' },
			law: 'table-crdt-multi-peer-chaos-and-room-parity',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, unknown>), roomParity: false }
				}))
		}
	]
});

// ── Law 3: Rectangular cell selection & clipboard round-trip ────────────────

type ArrowStep = 'up' | 'down' | 'left' | 'right';
type RectHistory = {
	readonly rows: number;
	readonly cols: number;
	readonly startR: number;
	readonly startC: number;
	readonly steps: readonly ArrowStep[];
	readonly pasteR: number;
	readonly pasteC: number;
	readonly pastePlainOntoRect: boolean;
};

const rectHistoryArb: fc.Arbitrary<RectHistory> = fc.record({
	rows: fc.integer({ min: 2, max: 4 }),
	cols: fc.integer({ min: 2, max: 4 }),
	startR: fc.integer({ min: 0, max: 3 }),
	startC: fc.integer({ min: 0, max: 3 }),
	steps: fc.array(
		fc.constantFrom('up' as const, 'down' as const, 'left' as const, 'right' as const),
		{
			minLength: 1,
			maxLength: 5
		}
	),
	pasteR: fc.integer({ min: 0, max: 3 }),
	pasteC: fc.integer({ min: 0, max: 3 }),
	pastePlainOntoRect: fc.boolean()
});

const computeExpectedRect = (h: RectHistory) => {
	const ar = h.startR % h.rows;
	const ac = h.startC % h.cols;
	let fr = ar;
	let fc_ = ac;
	let active = false;
	for (const s of h.steps) {
		if (!active) {
			if (s === 'down') {
				if (ar + 1 < h.rows) {
					fr = ar + 1;
					active = true;
				} else {
					// Exits container vertically below the table
					return null;
				}
			} else if (s === 'up') {
				if (ar - 1 >= 0) {
					fr = ar - 1;
					active = true;
				} else {
					// Exits container vertically into paragraph above table
					return null;
				}
			} else if (s === 'right' && ac + 1 < h.cols) {
				fc_ = ac + 1;
				active = true;
			} else if (s === 'left' && ac - 1 >= 0) {
				fc_ = ac - 1;
				active = true;
			}
		} else {
			if (s === 'down') fr = Math.min(h.rows - 1, fr + 1);
			else if (s === 'up') fr = Math.max(0, fr - 1);
			else if (s === 'right') fc_ = Math.min(h.cols - 1, fc_ + 1);
			else if (s === 'left') fc_ = Math.max(0, fc_ - 1);
		}
	}
	if (!active) return null;
	return {
		r0: Math.min(ar, fr),
		r1: Math.max(ar, fr),
		c0: Math.min(ac, fc_),
		c1: Math.max(ac, fc_)
	};
};

oracleProperty({
	id: 'table-rect-selection-and-clipboard-roundtrip',
	owns: ['src/lib/plugins/table.ts', 'src/lib/commands/clipboard.ts'],
	law: {
		statement:
			'For every rectangular cell selection history, cellRect accepts true rectangles and rejects diagonals, Shift+Arrows expand/contract from the anchor cell, Delete clears all selected cell text in 1 undoable step keeping the grid, toggleMark bolds all selected cells, and copy/paste round-trips TSV/HTML/fragment losslessly across local and CRDT backends.',
		authority: 'Phase 2 native rectangular multi-cell selection & clipboard contract',
		limits:
			'Driven headlessly through keymap and clipboard commands without DOM pointer coordinates.'
	},
	histories: {
		arbitrary: rectHistoryArb,
		runs: 40,
		fixedSeeds: [3303],
		bases: 2,
		states: [
			'expand-and-contract-shift-arrows',
			'delete-clear-and-single-undo',
			'bold-and-fragment-paste-offset',
			'plain-paste-onto-rect'
		],
		constructed: [
			{
				name: 'expand-and-contract-arrows',
				enters: ['expand-and-contract-shift-arrows'],
				build: (): RectHistory => ({
					rows: 3,
					cols: 3,
					startR: 0,
					startC: 0,
					steps: ['down', 'right', 'left'],
					pasteR: 1,
					pasteC: 1,
					pastePlainOntoRect: false
				})
			},
			{
				name: 'delete-clear-and-undo-case',
				enters: ['delete-clear-and-single-undo'],
				build: (): RectHistory => ({
					rows: 2,
					cols: 2,
					startR: 0,
					startC: 0,
					steps: ['down', 'right'],
					pasteR: 0,
					pasteC: 0,
					pastePlainOntoRect: false
				})
			},
			{
				name: 'bold-and-fragment-paste-offset-case',
				enters: ['bold-and-fragment-paste-offset'],
				build: (): RectHistory => ({
					rows: 3,
					cols: 3,
					startR: 0,
					startC: 0,
					steps: ['right', 'down'],
					pasteR: 2,
					pasteC: 2,
					pastePlainOntoRect: false
				})
			},
			{
				name: 'plain-paste-onto-rect-case',
				enters: ['plain-paste-onto-rect'],
				build: (): RectHistory => ({
					rows: 2,
					cols: 2,
					startR: 0,
					startC: 0,
					steps: ['right', 'down'],
					pasteR: 0,
					pasteC: 0,
					pastePlainOntoRect: true
				})
			}
		]
	},
	model: (h) => computeExpectedRect(h),
	reached: (h) => {
		const s = new Set<string>();
		const rect = computeExpectedRect(h);
		if (rect && h.steps.includes('right') && h.steps.includes('left'))
			s.add('expand-and-contract-shift-arrows');
		if (rect && rect.r1 > rect.r0 && rect.c1 > rect.c0) s.add('delete-clear-and-single-undo');
		if (rect && !h.pastePlainOntoRect && (h.pasteR > 0 || h.pasteC > 0))
			s.add('bold-and-fragment-paste-offset');
		if (rect && h.pastePlainOntoRect) s.add('plain-paste-onto-rect');
		return s;
	},
	driver: (h, observe) => {
		const runOne = (crdt: boolean) => {
			const initial: JsonDoc = {
				children: [
					{ id: 'p0', type: 'paragraph', runs: [] },
					{ id: 'p1', type: 'paragraph', runs: [] }
				]
			};
			const ed = createEditor({
				backend: crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial }),
				plugins: [richTextPlugin(), tablePlugin()]
			});
			try {
				ed.setSelection(caret('p0', 0));
				const tid = insertTable(ed, h.rows, h.cols)!;
				// Verify ensureColumnIds is idempotent on fresh table
				const ensured = ensureColumnIds(
					{
						doc: ed.doc,
						ops: [],
						selection: undefined,
						push: () => {},
						splice: () => {},
						format: () => {},
						insert: () => [],
						remove: () => {},
						move: () => {},
						patch: () => {},
						split: () => '',
						merge: () => {},
						select: () => {}
					},
					tid
				);
				const rows = ed.doc.children(tid);
				for (let r = 0; r < h.rows; r++) {
					const cs = ed.doc.children(rows[r]!);
					for (let c = 0; c < h.cols; c++) {
						ed.setSelection(caret(cs[c]!, 0));
						insertText(ed, `r${r}c${c}`);
					}
				}
				ed.backend.stopCapturing();

				// Non-rectangular diagonal must be rejected by cellRect
				const diagIds = [ed.doc.children(rows[0]!)[0]!, ed.doc.children(rows[1]!)[1]!];
				ed.setSelection(blocksSelection(diagIds));
				const diagRejected = cellRect(ed) === null;

				// Start caret at edge so Shift+Left/Right enters rect immediately
				const ar = h.startR % h.rows;
				const ac = h.startC % h.cols;
				const startCell = ed.doc.children(rows[ar]!)[ac]!;
				const firstStep = h.steps[0]!;
				ed.setSelection(caret(startCell, firstStep === 'left' ? 0 : ed.doc.lengthOf(startCell)));

				for (const s of h.steps) {
					const chord = `shift+arrow${s}`;
					// If still in startCell (not yet in rect and hasn't exited table), position at edge for Left/Right
					if (
						!cellRect(ed) &&
						(s === 'left' || s === 'right') &&
						ed.selection?.kind === 'range' &&
						ed.selection.anchor.block === startCell &&
						ed.selection.focus.block === startCell
					) {
						ed.setSelection(caret(startCell, s === 'left' ? 0 : ed.doc.lengthOf(startCell)));
					}
					runKey(ed, chord);
				}

				const cr = cellRect(ed);
				const exp = computeExpectedRect(h);
				const rectMatches =
					exp === null
						? cr === null
						: !!cr &&
							cr.tableId === tid &&
							cr.r0 === exp.r0 &&
							cr.r1 === exp.r1 &&
							cr.c0 === exp.c0 &&
							cr.c1 === exp.c1 &&
							cr.cellIds.length === (exp.r1 - exp.r0 + 1) * (exp.c1 - exp.c0 + 1);

				let deleteUndoOk = true;
				let boldOk = true;
				let clipOk = true;
				let escapeOk = true;
				if (cr && exp) {
					// 1. Delete clears text keeping grid + 1-step undo restores
					const beforeTexts = cr.cellIds.map((id) => ed.doc.textOf(id));
					runKey(ed, 'delete');
					const clearedAll = cr.cellIds.every((id) => ed.doc.textOf(id) === '');
					const gridKept = ed.doc.children(tid).length === h.rows;
					ed.undo();
					const restored = cr.cellIds.every((id, i) => ed.doc.textOf(id) === beforeTexts[i]);
					deleteUndoOk = clearedAll && gridKept && restored;

					// 2. Bold across rectangle
					ed.setSelection(blocksSelection(cr.cellIds));
					toggleMark(ed, 'bold');
					boldOk = cr.cellIds.every((id) =>
						ed.doc.block(id)!.runs.every((r) => 'atom' in r || r.marks?.bold === true)
					);

					// 3. Serialize & paste round-trip
					const ser = serializeSelection(ed);
					const expTsv = Array.from({ length: exp.r1 - exp.r0 + 1 }, (_, dr) =>
						Array.from(
							{ length: exp.c1 - exp.c0 + 1 },
							(_, dc) => `r${exp.r0 + dr}c${exp.c0 + dc}`
						).join('\t')
					).join('\n');
					const tsvOk = ser?.plain === expTsv && !!ser?.html.includes('<table>') && !!ser?.fragment;

					if (h.pastePlainOntoRect) {
						pasteDataTransfer(ed, makeDataTransfer({ 'text/plain': 'PLAIN' }));
						const topLeftText = ed.doc.textOf(cr.cellIds[0]!);
						const restEmpty = cr.cellIds.slice(1).every((id) => ed.doc.textOf(id) === '');
						clipOk =
							tsvOk &&
							topLeftText === 'PLAIN' &&
							restEmpty &&
							checkTableCanonical(ed.doc, tid) === null;
					} else if (ser) {
						const pr = h.pasteR % h.rows;
						const pc = h.pasteC % h.cols;
						const targetCell = ed.doc.children(ed.doc.children(tid)[pr]!)[pc]!;
						ed.setSelection(blocksSelection([targetCell]));
						pasteDataTransfer(
							ed,
							makeDataTransfer({
								'text/plain': ser.plain,
								'text/html': ser.html,
								'application/x-edytor-fragment': ser.fragment!
							})
						);
						const afterRows = ed.doc.children(tid);
						let cellsMatch = true;
						for (let dr = 0; dr <= exp.r1 - exp.r0; dr++) {
							for (let dc = 0; dc <= exp.c1 - exp.c0; dc++) {
								const cid = ed.doc.children(afterRows[pr + dr]!)[pc + dc]!;
								const expectedText = `r${exp.r0 + dr}c${exp.c0 + dc}`;
								const b = ed.doc.block(cid)!;
								if (
									ed.doc.textOf(cid) !== expectedText ||
									!b.runs.every((r) => 'atom' in r || r.marks?.bold === true)
								)
									cellsMatch = false;
							}
						}
						clipOk = tsvOk && cellsMatch && checkTableCanonical(ed.doc, tid) === null;
					}

					// 4. Escape collapses active rect to top-left caret
					ed.setSelection(blocksSelection(cr.cellIds));
					runKey(ed, 'escape');
					escapeOk =
						ed.selection?.kind === 'range' &&
						ed.selection.anchor.block === cr.cellIds[0] &&
						ed.selection.anchor.offset === 0;
				}

				return {
					ensuredOk: ensured.length === h.cols,
					diagRejected,
					rectMatches,
					deleteUndoOk,
					boldOk,
					clipOk,
					escapeOk
				};
			} finally {
				ed.destroy();
			}
		};
		const loc = runOne(false);
		const crdt = runOne(true);
		observe('rect-result', {
			modelMatch:
				loc.ensuredOk &&
				crdt.ensuredOk &&
				loc.diagRejected &&
				crdt.diagRejected &&
				loc.rectMatches &&
				crdt.rectMatches &&
				loc.deleteUndoOk &&
				crdt.deleteUndoOk &&
				loc.boldOk &&
				crdt.boldOk &&
				loc.clipOk &&
				crdt.clipOk &&
				loc.escapeOk &&
				crdt.escapeOk,
			loc,
			crdt
		});
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as { modelMatch?: boolean } | undefined;
		if (o?.modelMatch) return pass;
		return violation(
			'rect-result',
			`Rectangular cell selection invariant failed: ${JSON.stringify(o)}`,
			'table-rect-selection-and-clipboard-roundtrip'
		);
	},
	calibrations: [
		{
			name: 'detects-rect-model-mismatch',
			history: { constructed: 'bold-and-fragment-paste-offset-case' },
			law: 'table-rect-selection-and-clipboard-roundtrip',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, unknown>), modelMatch: false }
				}))
		}
	]
});

// ── Law 4: Multi-peer CRDT table span convergence & room parity ─────────────

type SpanPeerOp =
	| { kind: 'merge'; r0: number; c0: number; r1: number; c1: number }
	| { kind: 'split'; r: number; c: number }
	| { kind: 'type'; r: number; c: number; text: string }
	| { kind: 'add-row'; idx: number }
	| { kind: 'add-col'; idx: number }
	| { kind: 'del-row'; idx: number }
	| { kind: 'del-col'; idx: number }
	| { kind: 'move-row'; from: number; to: number }
	| { kind: 'move-col'; from: number; to: number }
	| { kind: 'undo' }
	| { kind: 'redo' };

type CollabSpanHistory = {
	readonly seedFilled: boolean;
	readonly preMerge: boolean;
	readonly peers: 2 | 3 | 4 | 5;
	readonly ops3: readonly SpanPeerOp[];
	readonly ops4: readonly SpanPeerOp[];
	readonly ops0: readonly SpanPeerOp[];
	readonly ops1: readonly SpanPeerOp[];
	readonly ops2: readonly SpanPeerOp[];
	readonly scheduleChoices: readonly number[];
	readonly duplicateUpdates: boolean;
	readonly concurrentNormalize: boolean;
};

const rescuedAnchor = {
	seedFilled: true,
	preMerge: true,
	peers: 2,
	ops0: [
		{ kind: 'add-col', idx: 0 },
		{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 },
		{ kind: 'type', r: 0, c: 0, text: 'hello' }
	],
	ops1: [{ kind: 'del-row', idx: 0 }],
	ops2: [],
	concurrentNormalize: false
} as const satisfies Partial<CollabSpanHistory>;
const partitionedWriters = {
	seedFilled: false,
	preMerge: false,
	peers: 5,
	ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
	ops1: [{ kind: 'type', r: 0, c: 1, text: 'hello' }],
	ops2: [{ kind: 'add-col', idx: 2 }],
	ops3: [{ kind: 'add-row', idx: 1 }],
	ops4: [{ kind: 'type', r: 2, c: 2, text: 'Z' }, { kind: 'undo' }, { kind: 'redo' }],
	concurrentNormalize: true,
	duplicateUpdates: true
} as const satisfies Partial<CollabSpanHistory>;
const spanPeerOpArb: fc.Arbitrary<SpanPeerOp> = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant('merge' as const),
			r0: fc.integer({ min: 0, max: 2 }),
			c0: fc.integer({ min: 0, max: 2 }),
			r1: fc.integer({ min: 0, max: 2 }),
			c1: fc.integer({ min: 0, max: 2 })
		})
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('split' as const),
			r: fc.integer({ min: 0, max: 2 }),
			c: fc.integer({ min: 0, max: 2 })
		})
	},
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant('type' as const),
			r: fc.integer({ min: 0, max: 2 }),
			c: fc.integer({ min: 0, max: 2 }),
			text: fc.constantFrom('hello', 'X', 'Y', 'Z')
		})
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('add-row' as const),
			idx: fc.integer({ min: 0, max: 3 })
		})
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('add-col' as const),
			idx: fc.integer({ min: 0, max: 3 })
		})
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('del-row' as const),
			idx: fc.integer({ min: 0, max: 3 })
		})
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('del-col' as const),
			idx: fc.integer({ min: 0, max: 3 })
		})
	},
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant('move-row' as const),
			from: fc.integer({ min: 0, max: 3 }),
			to: fc.integer({ min: 0, max: 4 })
		})
	},
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant('move-col' as const),
			from: fc.integer({ min: 0, max: 3 }),
			to: fc.integer({ min: 0, max: 4 })
		})
	},
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('undo' as const) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('redo' as const) }) }
);

const collabSpanArb: fc.Arbitrary<CollabSpanHistory> = fc.record({
	seedFilled: fc.boolean(),
	preMerge: fc.boolean(),
	peers: fc.constantFrom(2 as const, 3 as const, 4 as const, 5 as const),
	ops3: fc.array(spanPeerOpArb, { minLength: 1, maxLength: 3 }),
	ops4: fc.array(spanPeerOpArb, { minLength: 1, maxLength: 3 }),
	ops0: fc.array(spanPeerOpArb, { minLength: 1, maxLength: 5 }),
	ops1: fc.array(spanPeerOpArb, { minLength: 1, maxLength: 5 }),
	ops2: fc.array(spanPeerOpArb, { minLength: 0, maxLength: 3 }),
	scheduleChoices: fc.array(fc.integer({ min: 0, max: 15 }), { minLength: 2, maxLength: 16 }),
	duplicateUpdates: fc.boolean(),
	concurrentNormalize: fc.boolean()
});

const makeSpanSeedTable = (filled: boolean): JsonDoc => ({
	children: [
		{ id: 'p0', type: 'paragraph', runs: [{ text: 'lead' }] },
		{
			id: 'T1',
			type: 'table',
			data: { columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
			children: [0, 1, 2].map((r) => ({
				id: `R${r}`,
				type: 'tableRow',
				children: [0, 1, 2].map((c) => ({
					id: `C${r}${c}`,
					type: 'tableCell',
					data: { column: `c${c + 1}` },
					runs: filled ? [{ text: `v${r}${c}` }] : []
				}))
			}))
		}
	]
});

for (const [kind, make] of [
	['local', createLocalBackend],
	['crdt', createCrdtBackend]
] as const) {
	test(kind + ' detects a resurrected column and its cells', () => {
		const backend = make({ initial: makeSpanSeedTable(true) });
		const ed = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			const resurrected = () =>
				ed.doc
					.children('T1')
					.flatMap((row) =>
						ed.doc.children(row).filter((cell) => ed.doc.block(cell)?.data.column === 'c2')
					);
			expect(deleteTableColumn(ed, 'T1', 1)).toBe(true);
			expect(resurrected()).toEqual([]);
			// The reference still requires deletion. Replay an extraneous undo upstream.
			expect(ed.undo()).toBe(true);
			expect(resurrected()).toEqual(['C01', 'C11', 'C21']);
			expect(ed.redo()).toBe(true);
			expect(resurrected()).toEqual([]);
		} finally {
			ed.destroy();
			backend.destroy();
		}
	});
}

type FullCellSnap = {
	readonly row: string | undefined;
	readonly id: string | undefined;
	readonly column: unknown;
	readonly text: string;
	readonly cs: number;
	readonly rs: number;
};
type FullTableSnap = {
	readonly outside: readonly (readonly unknown[])[];
	readonly cols: readonly string[];
	readonly rows: readonly (readonly FullCellSnap[])[];
} | null;

const clientFullTableState = (doc: DocView): FullTableSnap => {
	const tbl = doc.block('T1');
	if (!tbl) return null;
	return {
		outside: doc
			.children(null)
			.filter((id) => id !== 'T1')
			.map((id) => [id, doc.block(id)?.type, doc.block(id)?.data.column, doc.textOf(id)]),
		cols: tableColumns(doc, 'T1').map((c) => c.id),
		rows: doc.children('T1').map((rid) =>
			doc.children(rid).map((cid) => {
				const d = doc.block(cid)!.data;
				return {
					row: rid,
					id: cid,
					column: d.column,
					text: doc.textOf(cid),
					cs: spanNum(d.colspan),
					rs: spanNum(d.rowspan)
				};
			})
		)
	};
};

const roomFullTableState = (state: Uint8Array): FullTableSnap => {
	const room = loadDocument(state, { actor: { id: 'room' }, semantics: defaultSemantics });
	try {
		room.sync();
		const json = room.facade.toJSON();
		const tbl = json.children.find((b) => b.id === 'T1');
		if (!tbl) return null;
		const rawCols = Array.isArray(tbl.data?.columns) ? tbl.data.columns : [];
		const seen = new Set<string>();
		const cols: string[] = [];
		for (const c of rawCols) {
			const id = c && typeof c === 'object' ? String((c as { id?: unknown }).id ?? '') : '';
			if (id && !seen.has(id)) {
				seen.add(id);
				cols.push(id);
			}
		}
		const unlisted: string[] = [];
		const rows = (tbl.children ?? []).map((r) =>
			(r.children ?? []).map((c) => {
				const text = (c.content ?? []).map((x) => ('text' in x ? x.text : '\uFFFC')).join('');
				const cid = typeof c.data?.column === 'string' ? c.data.column : '';
				const sc = Array.isArray(c.data?.spanCols) ? c.data.spanCols : null;
				const rescued = sc?.some((x) => typeof x === 'string' && seen.has(x));
				if (text.length > 0 && cid && !seen.has(cid) && !rescued) unlisted.push(cid);
				return {
					row: r.id,
					id: c.id,
					column: c.data?.column,
					text,
					cs: spanNum(c.data?.colspan),
					rs: spanNum(c.data?.rowspan)
				};
			})
		);
		for (const cid of unlisted.sort()) {
			if (!seen.has(cid)) {
				seen.add(cid);
				cols.push(cid);
			}
		}
		return {
			outside: json.children
				.filter((b) => b.id !== 'T1')
				.map((b) => [
					b.id,
					b.type,
					b.data?.column,
					(b.content ?? []).map((x) => ('text' in x ? x.text : '\ufffc')).join('')
				]),
			cols,
			rows
		};
	} finally {
		room.destroy();
	}
};

const checkTableSpansClean = (doc: DocView, tableId: BlockId): string | null => {
	const canon = checkTableCanonical(doc, tableId);
	if (canon) return canon;
	if (!doc.block(tableId)) return null;
	const grid = doc.children(tableId).map((r) => doc.children(r));
	const g = resolveTableSpans(
		grid,
		(id) => [spanNum(doc.block(id)?.data.colspan), spanNum(doc.block(id)?.data.rowspan)],
		(id) => !doc.lengthOf(id)
	);
	const R = grid.length;
	for (let r = 0; r < R; r++) {
		const row = grid[r]!;
		for (let c = 0; c < row.length; c++) {
			const cid = row[c]!;
			const d = doc.block(cid)!.data;
			if (
				d.colspan !== undefined &&
				(typeof d.colspan !== 'number' || !Number.isInteger(d.colspan) || d.colspan < 2)
			)
				return `cell ${cid} has invalid raw colspan=${String(d.colspan)}`;
			if (
				d.rowspan !== undefined &&
				(typeof d.rowspan !== 'number' || !Number.isInteger(d.rowspan) || d.rowspan < 2)
			)
				return `cell ${cid} has invalid raw rowspan=${String(d.rowspan)}`;
			if (g.covered.has(cid)) {
				if (doc.lengthOf(cid) > 0) return `covered cell ${cid} is non-empty!`;
				if (d.colspan !== undefined || d.rowspan !== undefined)
					return `covered cell ${cid} retained stale span (${String(d.colspan)}, ${String(d.rowspan)})`;
			} else {
				const sp = g.spans.get(cid);
				if (!sp) return `uncovered cell ${cid} missing from resolved spans`;
				const rawCs = spanNum(d.colspan);
				const rawRs = spanNum(d.rowspan);
				if (rawCs !== sp.cs || rawRs !== sp.rs)
					return `cell ${cid} stale/out-of-bounds/overlapping span raw=(${rawCs},${rawRs}) resolved=(${sp.cs},${sp.rs})`;
				if (sp.c + sp.cs > g.cols || sp.r + sp.rs > R)
					return `cell ${cid} span out of bounds (${sp.r}+${sp.rs}>${R} or ${sp.c}+${sp.cs}>${g.cols})`;
				for (let dr = 0; dr < sp.rs; dr++) {
					for (let dc = 0; dc < sp.cs; dc++) {
						if (g.owner[sp.r + dr]?.[sp.c + dc] !== cid)
							return `cell ${cid} overlaps another owner at (${sp.r + dr},${sp.c + dc})`;
					}
				}
			}
		}
	}
	return null;
};

const selectSpanBox = (ed: Editor, r0: number, c0: number, r1: number, c1: number): boolean => {
	if (!ed.doc.block('T1')) return false;
	const grid = ed.doc.children('T1').map((r) => ed.doc.children(r));
	if (!grid.length || !grid[0]!.length) return false;
	const g = resolveTableSpans(
		grid,
		(id) => [spanNum(ed.doc.block(id)?.data.colspan), spanNum(ed.doc.block(id)?.data.rowspan)],
		(id) => !ed.doc.lengthOf(id)
	);
	const R = grid.length;
	const C = g.cols;
	const loR = Math.min(r0 % R, r1 % R);
	const hiR = Math.max(r0 % R, r1 % R);
	const loC = Math.min(c0 % C, c1 % C);
	const hiC = Math.max(c0 % C, c1 % C);
	// Expand bounding box to fixpoint over existing spans so cellRect accepts it
	let aR = loR;
	let bR = hiR;
	let aC = loC;
	let bC = hiC;
	let owners = new Set<BlockId>();
	for (let grew = true; grew; ) {
		grew = false;
		owners = new Set<BlockId>();
		for (let r = aR; r <= bR; r++) {
			for (let c = aC; c <= bC; c++) {
				const own = g.owner[r]?.[c];
				if (!own) return false;
				owners.add(own);
				const sp = g.spans.get(own);
				if (sp) {
					const er = sp.r + sp.rs - 1;
					const ec = sp.c + sp.cs - 1;
					if (sp.r < aR || er > bR || sp.c < aC || ec > bC) {
						aR = Math.min(aR, sp.r);
						bR = Math.max(bR, er);
						aC = Math.min(aC, sp.c);
						bC = Math.max(bC, ec);
						grew = true;
					}
				}
			}
		}
	}
	if (owners.size < 2) return false;
	ed.setSelection(blocksSelection([...owners]));
	return true;
};

// The deletion wins over an edit in the removed cell, even if another
// replica already moved it. A promoted anchor takes the surviving slot.
function deletion(doc: DocView, rows: readonly string[], index: number, column: boolean) {
	const grid = rows.map((row) => doc.children(row));
	const removed: BlockId[] = [],
		promotions: BlockId[][] = [],
		destinations: { anchor: BlockId; row: BlockId | null; column: unknown }[] = [];
	const line = column ? grid.map((cells) => cells[index]) : grid[index]!;
	for (const [i, id] of line.entries()) {
		if (!id) continue;
		const span = doc.block(id)?.data[column ? 'colspan' : 'rowspan'];
		const next = column ? grid[i]?.[index + 1] : grid[index + 1]?.[i];
		if (next && Number(span) > 1) {
			promotions.push([id, next]);
			destinations.push({
				anchor: id,
				row: doc.parentOf(next),
				column: doc.block(next)?.data.column
			});
		} else removed.push(id);
	}
	return { removed, promotions, destinations };
}
type SpanStep = {
	deletion?: ReturnType<typeof deletion>;
	merge?: BlockId[];
	claimed?: BlockId[];
	deletedRow?: BlockId;
	deletedCol?: string;
	deletedTable?: boolean;
	split?: BlockId;
};
type TokenRule = { tok: string; targets: number[]; count: 0 | 1 | 'optional' };
type Evidence = { texts: string[]; rules: TokenRule[] };

// Occurrences are counted within cells. A single copy in a different
// cell violates the contract even when all readers agree on its text.
function tokenIssue({ texts, rules }: Evidence) {
	for (const { tok, targets, count } of rules) {
		const found = texts.flatMap((text, i) => Array<number>(text.split(tok).length - 1).fill(i));
		if (
			found.length > 1 ||
			(count !== 'optional' && found.length !== count) ||
			found.some((i) => !targets.includes(i))
		)
			return { tok, count, targets, found };
	}
	return null;
}

async function runSpans(h: CollabSpanHistory, inject?: (ed: Editor) => void, purge = false) {
	const initial = makeSpanSeedTable(h.seedFilled);
	const backends: CrdtBackend[] = Array.from({ length: h.peers }, () =>
		createCrdtBackend({ initial })
	);
	// The relative writer order breaks ties between concurrent inserts.
	// Encode it in the replayable schedule, outside the seed-writer band.
	backends.forEach((b, i) => {
		b.ydoc.clientID = 2 ** 28 + 16 * h.scheduleChoices[i % h.scheduleChoices.length]! + i;
	});
	const editors = backends.map((backend) =>
		createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] })
	);
	const outboxes: Uint8Array[][] = Array.from({ length: h.peers }, () => []);
	for (let i = 0; i < h.peers; i++) {
		backends[i]!.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
			if (origin !== 'remote' && origin !== 'seed') outboxes[i]!.push(new Uint8Array(u));
		});
	}

	// Accepted commands, including structural steps, have distinct undo slots.
	const logs = editors.map(() => new Steps<SpanStep>());
	const typedTokens: {
		cellId: BlockId;
		origRowId: BlockId | null;
		origColId: string;
		tok: string;
		step: SpanStep;
	}[] = [];
	const initialMerge: SpanStep = { merge: ['C00', 'C01', 'C10', 'C11'] };
	const applySpanOps = (pi: number, ops: readonly SpanPeerOp[]) => {
		const ed = editors[pi]!;
		for (let oi = 0; oi < ops.length; oi++) {
			const op = ops[oi]!;
			if (op.kind === 'undo') {
				expect(ed.undo()).toBe(logs[pi]!.undo());
				continue;
			}
			if (op.kind === 'redo') {
				expect(ed.redo()).toBe(logs[pi]!.redo());
				continue;
			}
			if (!ed.doc.block('T1')) break;
			const rows = ed.doc.children('T1');
			const cols = tableColumns(ed.doc, 'T1');
			if (!rows.length || !cols.length) break;
			const version = ed.doc.version;
			const step: SpanStep = {};
			switch (op.kind) {
				case 'merge':
					if (selectSpanBox(ed, op.r0, op.c0, op.r1, op.c1)) {
						const selIds = ed.selection?.kind === 'blocks' ? [...ed.selection.ids] : [];
						const claimed = selIds.length
							? [selIds[0]!, ...selIds.slice(1).filter((id) => ed.doc.lengthOf(id) > 0)]
							: [];
						if (mergeTableCells(ed)) {
							step.merge = selIds;
							step.claimed = claimed;
							ed.backend.stopCapturing();
						}
					}
					break;
				case 'split': {
					const r = rows[op.r % rows.length]!;
					const cells = ed.doc.children(r);
					if (!cells.length) break;
					const cid = cells[op.c % cells.length]!;
					ed.setSelection(caret(cid, 0));
					const splitTarget = ed.selection?.kind === 'range' ? ed.selection.anchor.block : cid;
					if (splitTableCell(ed)) {
						step.split = splitTarget;
						ed.backend.stopCapturing();
					}
					break;
				}
				case 'type': {
					const r = rows[op.r % rows.length]!;
					const cells = ed.doc.children(r);
					if (!cells.length) break;
					const cid = cells[op.c % cells.length]!;
					const tok = `${op.text}_${pi}_${oi}`;
					ed.setSelection(caret(cid, ed.doc.lengthOf(cid)));
					const actualCell = ed.selection?.kind === 'range' ? ed.selection.anchor.block : cid;
					const origRowId = ed.doc.parentOf(actualCell);
					const origColId = String(ed.doc.block(actualCell)?.data.column ?? '');
					expect(insertText(ed, tok)).toBe(true);
					expect(ed.doc.version).not.toBe(version);
					ed.backend.stopCapturing();
					typedTokens.push({ cellId: actualCell, origRowId, origColId, tok, step });
					break;
				}
				case 'add-row':
					addTableRow(ed, 'T1', Math.min(op.idx, rows.length));
					ed.backend.stopCapturing();
					break;
				case 'add-col':
					addTableColumn(ed, 'T1', Math.min(op.idx, cols.length));
					ed.backend.stopCapturing();
					break;
				case 'del-row': {
					const rid = rows[op.idx % rows.length]!;
					step.deletedRow = rid;
					step.deletedTable = rows.length === 1;
					step.deletion = deletion(ed.doc, rows, rows.indexOf(rid), false);
					deleteTableRow(ed, rid);
					ed.backend.stopCapturing();
					break;
				}
				case 'del-col': {
					const ci = op.idx % cols.length;
					step.deletedCol = cols[ci]!.id;
					step.deletedTable = cols.length === 1;
					step.deletion = deletion(ed.doc, rows, ci, true);
					deleteTableColumn(ed, 'T1', ci);
					ed.backend.stopCapturing();
					break;
				}
				case 'move-row':
					if (moveTableRow(ed, 'T1', op.from % rows.length, Math.min(op.to, rows.length)))
						ed.backend.stopCapturing();
					break;
				case 'move-col':
					if (moveTableColumn(ed, 'T1', op.from % cols.length, Math.min(op.to, cols.length)))
						ed.backend.stopCapturing();
					break;
			}
			if (ed.doc.version !== version) logs[pi]!.push(step);
		}
	};

	const fullSync = () => {
		const states = backends.map((b) => b.encodeState());
		for (let i = 0; i < h.peers; i++) {
			for (let j = 0; j < h.peers; j++) {
				if (i !== j) backends[i]!.applyUpdate(states[j]!, 'remote');
			}
		}
	};

	let err: string | null = null;
	let preConverged = false;
	let preRoomParity = false;

	const activeOpLists = [h.ops0, h.ops1, h.ops2, h.ops3, h.ops4].slice(0, h.peers);
	const preMergedTokens: string[] = [];

	try {
		if (h.preMerge) {
			if (selectSpanBox(editors[0]!, 0, 0, 1, 1) && mergeTableCells(editors[0]!)) {
				editors[0]!.backend.stopCapturing();
				logs[0]!.push(initialMerge);
				fullSync();
				for (const box of outboxes) box.length = 0;
				if (h.seedFilled) preMergedTokens.push('v00', 'v01', 'v10', 'v11');
			}
		}
		for (let i = 0; i < h.peers; i++) applySpanOps(i, activeOpLists[i]!);

		inject?.(editors[0]!);
		// Deliver incremental updates out of order & optionally duplicated via scheduleFrom
		const sched = scheduleFrom(h.scheduleChoices);
		const deliveries: Promise<void>[] = [];
		for (let from = 0; from < h.peers; from++) {
			for (let k = 0; k < outboxes[from]!.length; k++) {
				const pkt = outboxes[from]![k]!;
				for (let to = 0; to < h.peers; to++) {
					if (to === from) continue;
					const deliver = () => backends[to]!.applyUpdate(pkt, 'remote');
					deliveries.push(
						sched.schedule(undefined, `sp${from}->p${to}#${k}`, `sq${from}_${to}`).then(deliver)
					);
					if (h.duplicateUpdates) {
						deliveries.push(
							sched
								.schedule(undefined, `sdup_p${from}->p${to}#${k}`, `sd${from}_${to}`)
								.then(deliver)
						);
					}
				}
			}
		}
		await sched.waitIdle();
		await Promise.all(deliveries);

		// Pre-normalize convergence & room parity
		const preStates = editors.map((ed) => JSON.stringify(clientFullTableState(ed.doc)));
		preConverged = preStates.every((s) => s === preStates[0]);
		const preRoom = JSON.stringify(roomFullTableState(backends[0]!.encodeState()));
		preRoomParity = preRoom === preStates[0];

		// Normalize table (either concurrently across peers or on peer 0) and sync
		if (h.concurrentNormalize) {
			for (const ed of editors) {
				if (ed.doc.block('T1')) normalizeTable(ed, 'T1');
			}
		} else if (editors[0]!.doc.block('T1')) {
			normalizeTable(editors[0]!, 'T1');
		}
		fullSync();
		// One final normalize pass on peer 0 + sync in case concurrent normalizations raced with padding
		if (editors[0]!.doc.block('T1') && normalizeTable(editors[0]!, 'T1')) fullSync();
	} catch (e) {
		err = e instanceof Error ? e.message : String(e);
	}

	if (h.peers > 3) {
		for (const ed of editors) if (normalizeTable(ed, 'T1')) err = 'normalization not idempotent';
	}
	const postClientObjs = editors.map((ed) => clientFullTableState(ed.doc));
	const postStates = postClientObjs.map((s) => JSON.stringify(s));
	const converged = postStates.every((s) => s === postStates[0]);
	const postRoom = JSON.stringify(roomFullTableState(backends[0]!.encodeState()));
	let afterPurge: FullTableSnap | undefined;
	if (purge) {
		const room = loadDocument(backends[0]!.encodeState(), {
			actor: { id: 'purger' },
			semantics: defaultSemantics
		});
		try {
			room.sync();
			const { doc, facade } = room;
			const horizon = { at: 1, sv: Y.encodeStateVector(doc) };
			doc.transact(
				() => bindCrdt(Y).doc.purge(asEngineDoc(doc), facade as EdytorDoc, horizon),
				Symbol('purge')
			);
			afterPurge = roomFullTableState(Y.encodeStateAsUpdate(doc));
		} finally {
			room.destroy();
		}
	}
	const roomParity = postRoom === postStates[0];

	const cleanIssues = editors.map((ed) => checkTableSpansClean(ed.doc, 'T1'));
	const cleanIssue = cleanIssues.find((x) => x !== null) ?? null;

	// Verify concurrently typed tokens on non-deleted, non-undone cells survive VISIBLY (never hidden under a span!)
	let visibleTextPreserved = true;
	const active = new Set(logs.flatMap((log) => log.active));
	const deletedRowIds = new Set([...active].map((s) => s.deletedRow));
	const deletedColIds = new Set([...active].map((s) => s.deletedCol));
	const tableDeleted = [...active].some((s) => s.deletedTable);
	const preMergeSplit = [...active].some((s) => s.split === 'C00');
	const merges = [...active].flatMap((s) => s.deletion?.promotions ?? (s.merge ? [s.merge] : []));
	const claimedMerges = [...active].flatMap(
		(s) => s.deletion?.promotions ?? (s.claimed ? [s.claimed] : [])
	);
	const deletedCells = new Set([...active].flatMap((s) => s.deletion?.removed ?? []));
	const rules: TokenRule[] = [];
	const ids: BlockId[] = [];
	const texts: string[] = [];
	if (editors[0]!.doc.block('T1')) {
		const d0 = editors[0]!.doc;
		const grid0 = d0.children('T1').map((r) => d0.children(r));
		const g0 = resolveTableSpans(
			grid0,
			(id) => [spanNum(d0.block(id)?.data.colspan), spanNum(d0.block(id)?.data.rowspan)],
			(id) => !d0.lengthOf(id)
		);
		ids.push(...g0.spans.keys());
		const visibleTexts = ids.map((id) => d0.textOf(id));
		texts.push(...visibleTexts);
		const visible = visibleTexts.join('\n');
		// The deterministic rescue and redo scenarios retain even edits whose
		// original cell or undo step disappeared during the partition.
		for (const fixture of [rescuedAnchor, partitionedWriters]) {
			if (
				Object.entries(fixture).every(
					([key, v]) => JSON.stringify(h[key as keyof CollabSpanHistory]) === JSON.stringify(v)
				)
			) {
				for (const tok of fixture === rescuedAnchor ? ['hello_0_2'] : ['hello_1_0', 'Z_4_0'])
					if (visible.split(tok).length !== 2) visibleTextPreserved = false;
			}
		}
		// P0 #1: pre-merged anchor tokens must survive when the anchor's surviving span covers at least one surviving row and col (or R0+c1 if split back to 1x1) and the initial merge is active
		const preMergeRowSurvived = preMergeSplit
			? !deletedRowIds.has('R0')
			: !(deletedRowIds.has('R0') && deletedRowIds.has('R1'));
		const preMergeColSurvived = preMergeSplit
			? !deletedColIds.has('c1')
			: !(deletedColIds.has('c1') && deletedColIds.has('c2'));
		if (
			preMergedTokens.length &&
			visibleTextPreserved &&
			active.has(initialMerge) &&
			preMergeRowSurvived &&
			preMergeColSurvived
		) {
			const allVis = visibleTexts.join('\n');
			if (!preMergedTokens.every((tok) => allVis.includes(tok))) visibleTextPreserved = false;
		}
		// P1 #4 multiplicity + untouched filled-cell preservation law
		if (h.seedFilled && visibleTextPreserved) {
			const outsideIds = d0.children(null).filter((id) => id !== 'T1');
			const allVis = [...visibleTexts, ...outsideIds.map((id) => d0.textOf(id))].join('\n');
			for (const m of allVis.matchAll(/v[0-2][0-2]/g)) {
				const tok = m[0]!;
				if (allVis.split(tok).length - 1 > 1) {
					visibleTextPreserved = false;
					break;
				}
			}
			const tableVis = visibleTexts.join('\n');
			for (let r = 0; r < 3 && visibleTextPreserved; r++)
				for (let c = 0; c < 3 && visibleTextPreserved; c++) {
					const cid = `C${r}${c}`,
						rid = `R${r}`,
						colId = `c${c + 1}`,
						tok = `v${r}${c}`;
					if (deletedRowIds.has(rid) || deletedColIds.has(colId) || deletedCells.has(cid)) continue;
					const touchedByMerge =
						(h.preMerge && r <= 1 && c <= 1) || merges.some((m) => m.includes(cid));
					if (touchedByMerge) continue;
					const inOverflow =
						outsideIds.includes(cid) &&
						d0.block(cid)?.type === 'paragraph' &&
						d0.block(cid)?.data.column === colId &&
						d0.textOf(cid).includes(tok) &&
						ids.some((id) => d0.parentOf(id) === rid && d0.block(id)?.data.column === colId);
					if (!tableVis.includes(tok) && !inOverflow) visibleTextPreserved = false;
				}
		}
	}

	// Two occupied cells cannot share a grid slot. When undo restores the
	// original cell against a competing promotion, its own block can surface
	// as a paragraph. Count every root, but only accept that exact identity
	// and column when the promoted anchor occupies the intended slot.
	const doc = editors[0]!.doc;
	const outside = doc.children(null).filter((id) => id !== 'T1');
	const destinations = [...active].flatMap((s) => s.deletion?.destinations ?? []);
	texts.push(...outside.map((id) => doc.textOf(id)));
	for (const t of typedTokens) {
		// Only a merge may move a token. Follow the intended source -> anchor
		// links, including nested and competing claims, never a final text lookup.
		const candidates = new Set([t.cellId]);
		for (const src of candidates)
			for (const m of claimedMerges) if (m.includes(src)) candidates.add(m[0]!);
		const targets = ids.flatMap((id, i) => (candidates.has(id) ? [i] : []));
		const anchorDests = destinations.filter(({ anchor }) => anchor === t.cellId);
		const overflow = outside.indexOf(t.cellId);
		const overflowCol =
			overflow >= 0 && doc.block(t.cellId)?.type === 'paragraph'
				? doc.block(t.cellId)?.data.column
				: undefined;
		const origOverflow =
			overflowCol === t.origColId &&
			(destinations.some(
				({ anchor }) =>
					ids.includes(anchor) &&
					doc.parentOf(anchor) === t.origRowId &&
					doc.block(anchor)?.data.column === t.origColId
			) ||
				([...active].some((s) => s.split) &&
					ids.some(
						(id) => doc.parentOf(id) === t.origRowId && doc.block(id)?.data.column === t.origColId
					)));
		const promotedOverflow =
			overflowCol !== undefined &&
			anchorDests.some(
				({ row, column }) =>
					column === overflowCol &&
					ids.some((id) => doc.parentOf(id) === row && doc.block(id)?.data.column === column)
			);
		if (origOverflow || promotedOverflow) targets.push(ids.length + overflow);
		// Deleting the anchor's old address does not delete a promoted cell.
		// Combine independent row/col promotion destinations so simultaneous
		// two-axis deletion still requires the surviving intersection.
		const rowSurvived =
			(t.origRowId !== null && !deletedRowIds.has(t.origRowId)) ||
			anchorDests.some(({ row }) => row !== null && !deletedRowIds.has(row));
		const colSurvived =
			!deletedColIds.has(t.origColId) ||
			anchorDests.some(({ column }) => column !== undefined && !deletedColIds.has(String(column)));
		const claimedCandidates = new Set([t.cellId]);
		for (const src of claimedCandidates)
			for (const m of claimedMerges) if (m.includes(src)) claimedCandidates.add(m[0]!);
		const mergedIntoDeleted = [...claimedCandidates].some(
			(id) =>
				id !== t.cellId &&
				deletedCells.has(id) &&
				!destinations.some(
					({ anchor, row, column }) =>
						anchor === id &&
						row !== null &&
						!deletedRowIds.has(row) &&
						column !== undefined &&
						!deletedColIds.has(String(column))
				)
		);
		const removed =
			tableDeleted ||
			deletedCells.has(t.cellId) ||
			!rowSurvived ||
			!colSurvived ||
			mergedIntoDeleted;
		rules.push({ tok: t.tok, targets, count: !active.has(t.step) ? 0 : removed ? 'optional' : 1 });
	}
	for (const ed of editors) ed.destroy();
	for (const b of backends) b.destroy();

	return {
		err,
		preConverged,
		preRoomParity,
		converged,
		roomParity,
		cleanIssue,
		afterPurge,
		beforePurge: purge ? postClientObjs[0] : undefined,
		outside,
		evidence: { texts, rules },
		visibleTextPreserved
	};
}

// Replay the sensitivity probes with and without a merge. Corrupt the
// document itself before transport. All replicas, including the room,
// should agree even in the corrupted cases.
for (const preMerge of [false, true]) {
	test.each([
		'control',
		'drop',
		'duplicate',
		'wrong-cell',
		'drop-undo',
		'duplicate-undo',
		'undo',
		'redo'
	])('table 3404 merge=' + preMerge + ' with %s', async (fault) => {
		const undo = fault.includes('undo');
		const h: CollabSpanHistory = {
			seedFilled: false,
			preMerge,
			peers: 2,
			ops0: [{ kind: 'type', r: 0, c: 0, text: 'hello' }],
			ops1: [{ kind: 'type', r: 2, c: 2, text: 'Z' }],
			ops2: [],
			ops3: [],
			ops4: [],
			duplicateUpdates: false,
			concurrentNormalize: false,
			scheduleChoices: [2, 0]
		};
		const trace = await runSpans(
			{
				...h,
				ops0: undo
					? [...h.ops0, { kind: 'type', r: 2, c: 1, text: 'X' }, { kind: 'undo' }]
					: fault === 'redo'
						? [...h.ops0, { kind: 'undo' }, { kind: 'redo' }]
						: h.ops0
			},
			(ed) => {
				const text = ed.doc.textOf('C00');
				expect(text).toBe('hello_0_0');
				expect(ed.doc.textOf('C21')).toBe('');
				if (['control', 'undo', 'redo'].includes(fault)) return;
				ed.transact((tx) => {
					if (!fault.startsWith('duplicate')) tx.splice('C00', 0, text.length);
					if (!fault.startsWith('drop')) tx.splice('C02', 0, 0, text);
				});
			}
		);
		expect(trace).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(trace.visibleTextPreserved && !tokenIssue(trace.evidence)).toBe(
			['control', 'undo', 'redo'].includes(fault)
		);
	});
}
oracleProperty({
	id: 'table-spans-crdt-convergence',
	owns: ['src/lib/plugins/table.ts', 'src/lib/utils/tableSpan.ts'],
	law: {
		statement:
			'For every 2–5 peer CRDT history mixing mergeTableCells, splitTableCell, typing, row/column add/delete/move, and undo/redo under delayed/reordered/duplicated delivery (including concurrent merge-vs-type, crossing colspan-vs-rowspan, L-shape overlaps, and delete-vs-merge), all peers and a headless loadDocument room reader converge 100% identically after sync + normalizeTable, preserve concurrently typed text visibly with zero data loss, maintain canonical rows, and leave zero stale, out-of-bounds, or overlapping spans.',
		authority: 'CRDT-safe native colspan & rowspan convergence and data-preservation contract',
		limits:
			'Tests 2–5 in-process CRDT peers with scheduled incremental update delivery and headless room reader.'
	},
	histories: {
		arbitrary: collabSpanArb,
		runs: 60,
		fixedSeeds: [3404],
		bases: 2,
		states: [
			'merge-vs-concurrent-type',
			'concurrent-colspan-vs-rowspan',
			'concurrent-l-shape-overlap',
			'concurrent-delete-vs-merge',
			'concurrent-identical-merge',
			'concurrent-anchor-row-and-col-delete'
		],
		constructed: [
			{
				name: 'undo-vs-redo-of-same-column',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: false,
					preMerge: false,
					peers: 2,
					ops0: [{ kind: 'del-col', idx: 0 }, { kind: 'undo' }],
					ops1: [{ kind: 'del-col', idx: 0 }, { kind: 'undo' }, { kind: 'redo' }],
					ops2: [],
					duplicateUpdates: false,
					concurrentNormalize: false
				})
			},
			{
				name: 'typing-in-merged-cell-vs-nested-source-delete',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					peers: 2,
					seedFilled: true,
					preMerge: false,
					ops0: [
						{ kind: 'merge', r0: 1, c0: 1, r1: 1, c1: 2 },
						{ kind: 'merge', r0: 1, c0: 0, r1: 1, c1: 2 },
						{ kind: 'type', r: 1, c: 0, text: 'hello' }
					],
					ops1: [
						{ kind: 'del-col', idx: 2 },
						{ kind: 'del-col', idx: 1 }
					],
					ops2: []
				})
			},
			{
				name: 'typing-in-merged-cell-vs-source-row-delete',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					peers: 2,
					seedFilled: true,
					preMerge: false,
					ops0: [
						{ kind: 'merge', r0: 0, c0: 1, r1: 2, c1: 1 },
						{ kind: 'type', r: 0, c: 1, text: 'hello' }
					],
					ops1: [{ kind: 'del-row', idx: 2 }],
					ops2: []
				})
			},
			{
				name: 'typing-in-merged-cell-vs-source-column-delete',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					peers: 2,
					seedFilled: true,
					preMerge: false,
					ops0: [
						{ kind: 'merge', r0: 1, c0: 0, r1: 1, c1: 2 },
						{ kind: 'type', r: 1, c: 0, text: 'hello' }
					],
					ops1: [{ kind: 'del-col', idx: 2 }],
					ops2: []
				})
			},
			{
				name: 'undo-merge-vs-source-row-delete-and-two-writers',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: true,
					preMerge: true,
					peers: 5,
					ops0: [{ kind: 'undo' }],
					ops1: [{ kind: 'del-row', idx: 1 }],
					ops2: [],
					ops3: [{ kind: 'type', r: 0, c: 0, text: 'hello' }],
					ops4: [{ kind: 'type', r: 0, c: 0, text: 'hello' }]
				})
			},
			{
				name: 'pad-after-rescued-anchor',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					...rescuedAnchor
				})
			},
			{
				name: 'five-partitioned-writers',
				enters: ['merge-vs-concurrent-type'],
				build: (base): CollabSpanHistory => ({
					...base,
					...partitionedWriters
				})
			},
			{
				name: 'merge-vs-concurrent-type-zero-loss',
				enters: ['merge-vs-concurrent-type'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: true,
					preMerge: false,
					peers: 2,
					ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
					ops1: [{ kind: 'type', r: 0, c: 1, text: 'hello' }],
					ops2: [],
					concurrentNormalize: true
				})
			},
			{
				name: 'concurrent-colspan-vs-rowspan-overlap',
				enters: ['concurrent-colspan-vs-rowspan'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: false,
					preMerge: false,
					peers: 2,
					ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
					ops1: [{ kind: 'merge', r0: 0, c0: 1, r1: 1, c1: 1 }],
					ops2: [],
					concurrentNormalize: true
				})
			},
			{
				name: 'concurrent-colspan-vs-rowspan-filled',
				enters: ['concurrent-colspan-vs-rowspan'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: true,
					preMerge: false,
					peers: 2,
					ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
					ops1: [{ kind: 'merge', r0: 0, c0: 1, r1: 1, c1: 1 }],
					ops2: [],
					concurrentNormalize: true
				})
			},
			{
				name: 'concurrent-l-shape-overlap',
				enters: ['concurrent-l-shape-overlap'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: false,
					preMerge: false,
					peers: 2,
					ops0: [{ kind: 'merge', r0: 0, c0: 1, r1: 1, c1: 1 }],
					ops1: [{ kind: 'merge', r0: 1, c0: 0, r1: 1, c1: 1 }],
					ops2: [],
					concurrentNormalize: false
				})
			},
			{
				name: 'concurrent-delete-vs-merge-3p',
				enters: ['concurrent-delete-vs-merge'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: true,
					preMerge: false,
					peers: 3,
					ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 2, c1: 1 }, { kind: 'undo' }, { kind: 'redo' }],
					ops1: [{ kind: 'del-row', idx: 2 }],
					ops2: [{ kind: 'del-col', idx: 1 }],
					concurrentNormalize: true
				})
			},
			{
				name: 'concurrent-move-col-dup-columns-parity',
				enters: [],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: false,
					preMerge: false,
					peers: 2,
					ops0: [
						{ kind: 'move-col', from: 0, to: 3 },
						{ kind: 'move-col', from: 0, to: 2 }
					],
					ops1: [
						{ kind: 'move-col', from: 2, to: 0 },
						{ kind: 'split', r: 0, c: 0 }
					],
					ops2: [],
					scheduleChoices: [0, 0],
					duplicateUpdates: false,
					concurrentNormalize: false
				})
			},
			{
				name: 'concurrent-identical-merge-no-dup',
				enters: ['concurrent-identical-merge'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: true,
					preMerge: false,
					peers: 2,
					ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
					ops1: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
					ops2: [],
					concurrentNormalize: true
				})
			},
			{
				name: 'concurrent-anchor-row-and-col-delete',
				enters: ['concurrent-anchor-row-and-col-delete'],
				build: (base): CollabSpanHistory => ({
					...base,
					seedFilled: true,
					preMerge: true,
					peers: 2,
					ops0: [{ kind: 'del-row', idx: 0 }],
					ops1: [{ kind: 'del-col', idx: 0 }],
					ops2: [],
					concurrentNormalize: true
				})
			}
		]
	},
	model: () => true,
	reached: (h) => {
		const s = new Set<string>();
		const hasMerge = (ops: readonly SpanPeerOp[]) => ops.some((o) => o.kind === 'merge');
		const hasType = (ops: readonly SpanPeerOp[]) => ops.some((o) => o.kind === 'type');
		const hasDel = (ops: readonly SpanPeerOp[]) =>
			ops.some((o) => o.kind === 'del-row' || o.kind === 'del-col');
		if ((hasMerge(h.ops0) && hasType(h.ops1)) || (hasMerge(h.ops1) && hasType(h.ops0)))
			s.add('merge-vs-concurrent-type');
		const normBox = (m: Extract<SpanPeerOp, { kind: 'merge' }>) => ({
			r0: Math.min(m.r0, m.r1),
			r1: Math.max(m.r0, m.r1),
			c0: Math.min(m.c0, m.c1),
			c1: Math.max(m.c0, m.c1)
		});
		const merges0 = h.ops0
			.filter((o): o is Extract<SpanPeerOp, { kind: 'merge' }> => o.kind === 'merge')
			.map(normBox);
		const merges1 = h.ops1
			.filter((o): o is Extract<SpanPeerOp, { kind: 'merge' }> => o.kind === 'merge')
			.map(normBox);
		for (const a of merges0) {
			for (const b of merges1) {
				const overlap = a.r0 <= b.r1 && b.r0 <= a.r1 && a.c0 <= b.c1 && b.c0 <= a.c1;
				if (!overlap) continue;
				const aHoriz = a.c1 > a.c0 && a.r1 === a.r0;
				const aVert = a.r1 > a.r0 && a.c1 === a.c0;
				const bHoriz = b.c1 > b.c0 && b.r1 === b.r0;
				const bVert = b.r1 > b.r0 && b.c1 === b.c0;
				if (
					a.r0 === b.r0 &&
					a.r1 === b.r1 &&
					a.c0 === b.c0 &&
					a.c1 === b.c1 &&
					(a.r1 > a.r0 || a.c1 > a.c0)
				)
					s.add('concurrent-identical-merge');
				if ((aHoriz && bVert) || (aVert && bHoriz)) {
					const hBox = aHoriz ? a : b;
					const vBox = aVert ? a : b;
					if (vBox.r0 < hBox.r0) s.add('concurrent-l-shape-overlap');
					else s.add('concurrent-colspan-vs-rowspan');
				}
			}
		}
		if (
			(hasMerge(h.ops0) && (hasDel(h.ops1) || hasDel(h.ops2))) ||
			(hasMerge(h.ops1) && (hasDel(h.ops0) || hasDel(h.ops2)))
		)
			s.add('concurrent-delete-vs-merge');
		if (
			h.preMerge &&
			h.ops0.some((o) => o.kind === 'del-row') &&
			h.ops1.some((o) => o.kind === 'del-col')
		)
			s.add('concurrent-anchor-row-and-col-delete');
		return s;
	},
	driver: async (h, observe) => observe('collab-spans', await runSpans(h)),
	check: (_h, observations) => {
		const o = observations[0]?.value as Awaited<ReturnType<typeof runSpans>> | undefined;
		if (
			o &&
			!o.err &&
			o.preConverged &&
			o.preRoomParity &&
			o.converged &&
			o.roomParity &&
			!o.cleanIssue &&
			o.visibleTextPreserved &&
			!tokenIssue(o.evidence)
		)
			return pass;
		return violation(
			'collab-spans',
			`Collaborative table spans law failed: ${JSON.stringify({ ...o, issue: o && tokenIssue(o.evidence) })}`,
			'table-spans-crdt-convergence'
		);
	},
	calibrations: [
		{
			name: 'detects-span-overlap-or-stale-span',
			history: { constructed: 'concurrent-colspan-vs-rowspan-overlap' },
			law: 'table-spans-crdt-convergence',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, unknown>), cleanIssue: 'injected overlap' }
				}))
		},
		{
			name: 'detects-concurrent-typed-text-loss',
			history: { constructed: 'merge-vs-concurrent-type-zero-loss' },
			law: 'table-spans-crdt-convergence',
			corrupt: (obs) =>
				obs.map((o) => {
					const v = o.value as Awaited<ReturnType<typeof runSpans>>;
					return {
						...o,
						value: {
							...v,
							evidence: {
								...v.evidence,
								texts: v.evidence.texts.map((text) => text.replace('hello_1_0', ''))
							}
						}
					};
				})
		}
	]
});

test.each(['row', 'col'] as const)(
	'promoting the anchor preserves a concurrent edit in the surviving %s',
	async (axis) => {
		const row = axis === 'row';
		const result = await runSpans({
			seedFilled: false,
			preMerge: true,
			peers: 2,
			ops0: [{ kind: row ? 'del-row' : 'del-col', idx: 0 }],
			ops1: [
				{ kind: 'split', r: 0, c: 0 },
				{ kind: 'type', r: row ? 1 : 0, c: row ? 0 : 1, text: 'hello' }
			],
			ops2: [],
			ops3: [],
			ops4: [],
			scheduleChoices: [0, 0],
			duplicateUpdates: true,
			concurrentNormalize: true
		});
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(result.evidence.texts[0]).toBe('hello_1_1');
	}
);
test('a concurrent horizontal merge in a deleted row cannot hide a surviving source', async () => {
	const result = await runSpans({
		seedFilled: true,
		preMerge: false,
		peers: 3,
		ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 1, c1: 0 }],
		ops1: [
			{ kind: 'type', r: 1, c: 0, text: 'hello' },
			{ kind: 'add-col', idx: 0 },
			{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }
		],
		ops2: [{ kind: 'del-row', idx: 0 }],
		ops3: [],
		ops4: [],
		scheduleChoices: [0, 0],
		duplicateUpdates: false,
		concurrentNormalize: false
	});
	expect(result.evidence.texts.join('|')).toContain('v10hello_1_0');
});
test('a concurrent horizontal merge cannot steal a promoted anchor', async () => {
	const result = await runSpans({
		seedFilled: true,
		preMerge: true,
		peers: 2,
		ops0: [
			{ kind: 'split', r: 0, c: 0 },
			{ kind: 'type', r: 1, c: 0, text: 'hello' },
			{ kind: 'add-col', idx: 0 },
			{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }
		],
		ops1: [{ kind: 'del-row', idx: 0 }],
		ops2: [],
		ops3: [],
		ops4: [],
		scheduleChoices: [0, 0],
		duplicateUpdates: false,
		concurrentNormalize: false
	});
	expect(result.evidence.texts.join('|')).toContain('v10');
	expect(result.evidence.texts.join('|')).toContain('hello_0_1');
});

test.each(['row', 'col'] as const)(
	'2048 undo of a filled merge against anchor %s deletion',
	async (axis) => {
		const row = axis === 'row';
		const result = await runSpans(
			{
				seedFilled: true,
				preMerge: true,
				peers: 2,
				ops0: [{ kind: 'undo' }, { kind: 'type', r: row ? 1 : 0, c: row ? 0 : 1, text: 'hello' }],
				ops1: [{ kind: row ? 'del-row' : 'del-col', idx: 0 }],
				ops2: [],
				ops3: [],
				ops4: [],
				scheduleChoices: [0, 0],
				duplicateUpdates: false,
				concurrentNormalize: false
			},
			undefined,
			true
		);
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(result.outside).toEqual(['p0', row ? 'C10' : 'C01']);
		expect(tokenIssue(result.evidence)).toBeNull();
		expect(result.afterPurge).toEqual(result.beforePurge);
		expect(result.evidence.texts.join('|')).toContain((row ? 'v10' : 'v01') + 'hello_0_1');
	}
);

test.each([
	{ scheduleChoices: [0, 1, 2], withBreak: false },
	{ scheduleChoices: [2, 1, 0], withBreak: false },
	{ scheduleChoices: [1, 0, 2], withBreak: false },
	{ scheduleChoices: [2, 0, 1], withBreak: true }
])(
	'a vertical merge in a missing column cannot hide an adjacent edit ($scheduleChoices)',
	async ({ scheduleChoices, withBreak }) => {
		const result = await runSpans(
			{
				seedFilled: true,
				preMerge: false,
				peers: 3,
				ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }],
				ops1: [
					{ kind: 'add-row', idx: 0 },
					{ kind: 'merge', r0: 0, c0: 0, r1: 1, c1: 0 }
				],
				ops2: [
					{ kind: 'type', r: 0, c: 1, text: 'hello' },
					{ kind: 'del-col', idx: 0 }
				],
				ops3: [],
				ops4: [],
				scheduleChoices,
				duplicateUpdates: true,
				concurrentNormalize: true
			},
			withBreak
				? (ed) => {
						// Type a second LF using the same writer as the merge separator.
						const at = ed.doc.textOf('C00').indexOf('v01');
						expect(at).toBeGreaterThan(0);
						ed.transact((tx) => tx.splice('C00', at, 0, '\n'));
					}
				: undefined,
			true
		);
		expect(result.evidence.texts).toContain((withBreak ? '\n' : '') + 'v01hello_2_0');
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(tokenIssue(result.evidence)).toBeNull();
		expect(result.afterPurge).toEqual(result.beforePurge);
	}
);
test.each(['row', 'col'] as const)(
	'a promoted anchor retains its edit after removing its %s',
	async (axis) => {
		for (const fault of [false, true]) {
			const o = await runSpans(
				{
					seedFilled: false,
					preMerge: true,
					peers: 2,
					ops0: [{ kind: 'type', r: 0, c: 0, text: 'hello' }],
					ops1: [{ kind: axis === 'row' ? 'del-row' : 'del-col', idx: 0 }],
					ops2: [],
					ops3: [],
					ops4: [],
					scheduleChoices: [0, 0],
					duplicateUpdates: true,
					concurrentNormalize: true
				},
				fault
					? (ed) => {
							const text = ed.doc.textOf('C00');
							expect(text).toBe('hello_0_0');
							ed.transact((tx) => tx.splice('C00', 0, text.length));
						}
					: undefined
			);
			expect(o).toMatchObject({
				err: null,
				preConverged: true,
				preRoomParity: true,
				converged: true,
				roomParity: true,
				cleanIssue: null
			});
			expect(o.evidence.rules[0]?.targets).toHaveLength(1);
			expect(!!tokenIssue(o.evidence)).toBe(fault);
		}
	}
);

test.each(['del-row', 'del-col'] as const)(
	'removing the entire span with %s allows the edit to disappear',
	async (kind) => {
		const deletion = { kind, idx: 0 };
		const result = await runSpans(
			{
				seedFilled: false,
				preMerge: true,
				peers: 2,
				ops0: [{ kind: 'type', r: 0, c: 0, text: 'hello' }],
				ops1: [deletion, deletion],
				ops2: [],
				ops3: [],
				ops4: [],
				scheduleChoices: [1, 0],
				duplicateUpdates: true,
				concurrentNormalize: true
			},
			undefined,
			true
		);
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(result.evidence.rules[0]?.count).toBe('optional');
		expect(tokenIssue(result.evidence)).toBeNull();
		expect(result.afterPurge).toEqual(result.beforePurge);
	}
);

test('withdrawn row shell settling in settleShells matches cold reload for spanning cells (P0-1)', () => {
	const initial = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r0',
						type: 'tableRow',
						children: [
							{ id: 'a00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: '00' }] },
							{ id: 'a01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: '01' }] }
						]
					},
					{
						id: 'r2',
						type: 'tableRow',
						children: [
							{ id: 'a20', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: '20' }] },
							{ id: 'a21', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: '21' }] }
						]
					}
				]
			}
		]
	};
	const a = createCrdtBackend({ initial });
	a.ydoc.clientID = 100;
	const b = createCrdtBackend();
	b.applyUpdate(a.encodeState(), 'remote');
	b.ydoc.clientID = 300;
	const c = createCrdtBackend();
	c.applyUpdate(a.encodeState(), 'remote');
	c.ydoc.clientID = 200;
	try {
		a.commit([
			{
				op: 'insert',
				parent: 'T1',
				index: 1,
				blocks: [
					{
						id: 'r1',
						type: 'tableRow',
						children: [
							{ id: 'a10', type: 'tableCell', data: { column: 'c1' } },
							{ id: 'a11', type: 'tableCell', data: { column: 'c2' } }
						]
					}
				]
			}
		]);
		const uInsert = a.encodeState();
		b.applyUpdate(uInsert, 'remote');
		c.applyUpdate(uInsert, 'remote');

		// Peer C writes 'H' in a10, holding withdrawn r1 alive when A undoes r1.
		c.commit([{ op: 'splice', block: 'a10', offset: 0, del: 0, ins: 'H' }]);
		a.undo();

		// Peer B (higher clientID) inserts spanning cell s in r0 (spanRows: [r0, r1]) claiming a21.
		b.commit([
			{
				op: 'insert',
				parent: 'r0',
				index: 2,
				blocks: [
					{
						id: 's',
						type: 'tableCell',
						data: { column: 'c2', rowspan: 2, spanRows: ['r0', 'r1'], spanCols: ['c2'] }
					}
				]
			},
			{ op: 'merge', from: 'a21', into: 's' }
		]);

		// Peer C deletes r0 and merges a21 into a20.
		c.commit([
			{ op: 'remove', ids: ['r0'] },
			{ op: 'merge', from: 'a21', into: 'a20' }
		]);

		// Peer A syncs B and C while r1 is still alive via 'H'.
		a.applyUpdate(b.encodeState(), 'remote');
		a.applyUpdate(c.encodeState(), 'remote');
		// Before 'H' is deleted, withdrawn r1 is held alive so span s still owns a21.
		expect(a.textOf('a20')).toBe('20');

		// Peer C deletes 'H' and syncs to A, flipping r1.deleted via settleShells.
		c.commit([{ op: 'splice', block: 'a10', offset: 0, del: 1 }]);
		a.applyUpdate(c.encodeState(), 'remote');

		const cold = createCrdtBackend();
		cold.applyUpdate(a.encodeState(), 'remote');
		try {
			expect(a.toJSON()).toEqual(cold.toJSON());
			expect(a.textOf('a20')).toBe('2021');
			expect(cold.textOf('a20')).toBe('2021');
		} finally {
			cold.destroy();
		}
	} finally {
		a.destroy();
		b.destroy();
		c.destroy();
	}
});

test.each([
	[0, 1],
	[1, 0]
])(
	'appending to a newly merged cell survives concurrent undo of prior merge (seed 71511, order %j)',
	async (first, second) => {
		const result = await runSpans(
			{
				seedFilled: true,
				preMerge: true,
				peers: 2,
				ops0: [{ kind: 'undo' }],
				ops1: [
					{ kind: 'split', r: 0, c: 0 },
					{ kind: 'merge', r0: 0, c0: 1, r1: 0, c1: 2 },
					{ kind: 'type', r: 0, c: 1, text: 'X' }
				],
				ops2: [],
				ops3: [],
				ops4: [],
				scheduleChoices: [first, second],
				duplicateUpdates: false,
				concurrentNormalize: false
			},
			undefined,
			true
		);
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(result.evidence.texts.join('|')).toContain('X_1_2');
		expect(tokenIssue(result.evidence)).toBeNull();
		expect(result.afterPurge).toEqual(result.beforePurge);
	}
);

test.each([
	{ scheduleChoices: [0, 1, 2], withBreak: false },
	{ scheduleChoices: [2, 1, 0], withBreak: false },
	{ scheduleChoices: [1, 0, 2], withBreak: false },
	{ scheduleChoices: [2, 0, 1], withBreak: true }
])(
	'undo+redo of a losing merge does not leak its separator ($scheduleChoices, break=$withBreak)',
	async ({ scheduleChoices, withBreak }) => {
		const result = await runSpans(
			{
				seedFilled: true,
				preMerge: false,
				peers: 3,
				ops0: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 1 }, { kind: 'undo' }, { kind: 'redo' }],
				ops1: [
					{ kind: 'add-row', idx: 0 },
					{ kind: 'merge', r0: 0, c0: 0, r1: 1, c1: 0 }
				],
				ops2: [
					{ kind: 'type', r: 0, c: 1, text: 'hello' },
					{ kind: 'del-col', idx: 0 }
				],
				ops3: [],
				ops4: [],
				scheduleChoices,
				duplicateUpdates: true,
				concurrentNormalize: true
			},
			withBreak
				? (ed) => {
						const at = ed.doc.textOf('C00').indexOf('v01');
						expect(at).toBeGreaterThan(0);
						ed.transact((tx) => tx.splice('C00', at, 0, '\n'));
					}
				: undefined,
			true
		);
		expect(result.evidence.texts).toContain((withBreak ? '\n' : '') + 'v01hello_2_0');
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(tokenIssue(result.evidence)).toBeNull();
		expect(result.afterPurge).toEqual(result.beforePurge);
	}
);

test('purge does not materialize a phantom newline after undo+redo of a dead losing merge with a winner', async () => {
	const result = await runSpans(
		{
			seedFilled: true,
			preMerge: false,
			peers: 2,
			ops0: [{ kind: 'merge', r0: 1, c0: 0, r1: 1, c1: 1 }, { kind: 'undo' }, { kind: 'redo' }],
			ops1: [
				{ kind: 'merge', r0: 0, c0: 1, r1: 1, c1: 1 },
				{ kind: 'del-col', idx: 0 }
			],
			ops2: [],
			ops3: [],
			ops4: [],
			scheduleChoices: [0, 1],
			duplicateUpdates: false,
			concurrentNormalize: false
		},
		undefined,
		true
	);
	expect(result).toMatchObject({
		err: null,
		preConverged: true,
		preRoomParity: true,
		converged: true,
		roomParity: true,
		cleanIssue: null
	});
	expect(result.evidence.texts).toContain('v01\nv11');
	expect(result.evidence.texts).not.toContain('v01\n\nv11');
	expect(result.afterPurge).toEqual(result.beforePurge);
});

test.each(['del-col', 'del-row'] as const)(
	'filled-table merge, split and %s 0 preserves a concurrent edit in surviving cell (1,1)',
	async (delKind) => {
		const result = await runSpans(
			{
				seedFilled: true,
				preMerge: false,
				peers: 2,
				ops0: [
					{ kind: 'merge', r0: 0, c0: 0, r1: 1, c1: 1 },
					{ kind: 'split', r: 0, c: 0 },
					{ kind: delKind, idx: 0 }
				],
				ops1: [{ kind: 'type', r: 1, c: 1, text: 'X' }],
				ops2: [],
				ops3: [],
				ops4: [],
				scheduleChoices: [0, 1],
				duplicateUpdates: false,
				concurrentNormalize: false
			},
			undefined,
			true
		);
		expect(result).toMatchObject({
			err: null,
			preConverged: true,
			preRoomParity: true,
			converged: true,
			roomParity: true,
			cleanIssue: null
		});
		expect(result.evidence.texts.join('|')).toContain('X_1_0');
		expect(tokenIssue(result.evidence)).toBeNull();
		expect(result.afterPurge).toEqual(result.beforePurge);
	}
);

test('oracle catches fault injection on simultaneous two-axis promotion and untouched filled cells', async () => {
	for (const fault of [false, true]) {
		const twoAxis = await runSpans(
			{
				seedFilled: false,
				preMerge: true,
				peers: 3,
				ops0: [{ kind: 'type', r: 0, c: 0, text: 'hello' }],
				ops1: [{ kind: 'del-row', idx: 0 }],
				ops2: [{ kind: 'del-col', idx: 0 }],
				ops3: [],
				ops4: [],
				scheduleChoices: [0, 1, 2],
				duplicateUpdates: false,
				concurrentNormalize: false
			},
			fault
				? (ed) => {
						const text = ed.doc.textOf('C00');
						expect(text).toBe('hello_0_0');
						ed.transact((tx) => tx.splice('C00', 0, text.length));
					}
				: undefined
		);
		expect(twoAxis.evidence.rules[0]?.count).toBe(1);
		expect(!!tokenIssue(twoAxis.evidence)).toBe(fault);
	}
	const untouched = await runSpans(
		{
			seedFilled: true,
			preMerge: false,
			peers: 2,
			ops0: [],
			ops1: [],
			ops2: [],
			ops3: [],
			ops4: [],
			scheduleChoices: [0, 1],
			duplicateUpdates: false,
			concurrentNormalize: false
		},
		(ed) => {
			ed.transact((tx) => tx.splice('C22', 0, ed.doc.textOf('C22').length));
		}
	);
	expect(untouched.visibleTextPreserved).toBe(false);
});

test('split + type on merge placeholder preserves text against concurrent undo of filled merge (seed 190584951)', async () => {
	const result = await runSpans(
		{
			seedFilled: true,
			preMerge: true,
			peers: 4,
			ops0: [{ kind: 'undo' }],
			ops1: [{ kind: 'add-row', idx: 0 }],
			ops2: [],
			ops3: [
				{ kind: 'split', r: 0, c: 0 },
				{ kind: 'type', r: 1, c: 0, text: 'hello' }
			],
			ops4: [],
			scheduleChoices: [0, 0],
			duplicateUpdates: false,
			concurrentNormalize: false
		},
		undefined,
		true
	);
	expect(result).toMatchObject({
		err: null,
		preConverged: true,
		preRoomParity: true,
		converged: true,
		roomParity: true,
		cleanIssue: null,
		visibleTextPreserved: true
	});
	expect(tokenIssue(result.evidence)).toBeNull();
	expect(result.evidence.texts.join('|')).toContain('v10');
	expect(result.evidence.texts.join('|')).toContain('hello_3_1');
	expect(result.afterPurge).toEqual(result.beforePurge);
});

test('waking an inactive spanCell after a claimed tombstone in ownerSeeds matches cold reload (Neon P0-1)', () => {
	const initial: JsonDoc = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r1',
						type: 'tableRow',
						children: [
							{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A' }] },
							{ id: 'a2', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'A2' }] }
						]
					},
					{
						id: 'r2',
						type: 'tableRow',
						children: [
							{ id: 'b1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'B' }] },
							{ id: 'b2', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B2' }] }
						]
					},
					{
						id: 'r3',
						type: 'tableRow',
						children: [
							{ id: 'c1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'C' }] },
							{ id: 'c2', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'C2' }] }
						]
					}
				]
			}
		]
	};
	const b1 = createCrdtBackend({ initial }),
		b2 = createCrdtBackend(),
		b3 = createCrdtBackend();
	const syncAll = () => {
		const states = [b1, b2, b3].map((b) => b.encodeState());
		for (const b of [b1, b2, b3]) for (const s of states) b.applyUpdate(s, 'remote');
	};
	syncAll();
	const mkEd = (backend: CrdtBackend) =>
		createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
	const e1 = mkEd(b1),
		e2 = mkEd(b2),
		e3 = mkEd(b3);
	try {
		// b1 enters spanCells first
		e1.setSelection(blocksSelection(['b1', 'c1']));
		expect(mergeTableCells(e1)).toBe(true);
		b1.stopCapturing();
		syncAll();

		// Add top row r0 (x1="X" in c1) and merge x1+a1+b1 so x1 enters spanCells after b1
		const r0 = addTableRow(e1, 'T1', 0)!;
		const x1 = b1.children(r0)[0]!;
		e1.transact((tx) => tx.splice(x1, 0, 0, 'X'));
		b1.stopCapturing();
		e1.setSelection(blocksSelection([x1, 'a1', 'b1']));
		expect(mergeTableCells(e1)).toBe(true);
		b1.stopCapturing();

		// Concurrently p2 deletes r2 & r3, p3 deletes column c1
		expect(deleteTableRow(e2, 'r2')).toBe(true);
		expect(deleteTableRow(e2, 'r3')).toBe(true);
		expect(deleteTableColumn(e3, 'T1', 0)).toBe(true);
		b3.stopCapturing();
		syncAll();

		// p3 undoes deleting column c1 -> x1 wakes up after b1 in spanCells/ownerSeeds
		expect(e3.undo()).toBe(true);
		syncAll();

		const cold = createCrdtBackend();
		try {
			cold.applyUpdate(b1.encodeState(), 'remote');
			expect(cold.textOf(x1)).toBe('X\nA\nB\nC');
			expect(b1.textOf(x1)).toBe('X\nA\nB\nC');
			expect(b2.textOf(x1)).toBe('X\nA\nB\nC');
			expect(b3.textOf(x1)).toBe('X\nA\nB\nC');
		} finally {
			cold.destroy();
		}
	} finally {
		e1.destroy();
		e2.destroy();
		e3.destroy();
		b1.destroy();
		b2.destroy();
		b3.destroy();
	}
});

test('nested placeholder collision after split + merge + split preserves edited placeholder (Astra P1-B)', async () => {
	const result = await runSpans(
		{
			seedFilled: true,
			preMerge: true,
			peers: 2,
			ops0: [{ kind: 'undo' }],
			ops1: [
				{ kind: 'split', r: 0, c: 0 },
				{ kind: 'merge', r0: 0, c0: 1, r1: 0, c1: 2 },
				{ kind: 'split', r: 0, c: 1 },
				{ kind: 'type', r: 0, c: 2, text: 'X' }
			],
			ops2: [],
			ops3: [],
			ops4: [],
			scheduleChoices: [0, 1],
			duplicateUpdates: false,
			concurrentNormalize: false
		},
		undefined,
		true
	);
	expect(result.converged).toBe(true);
	expect(result.roomParity).toBe(true);
	expect(result.evidence.texts.join('|')).toContain('X_1_3');
	expect(result.afterPurge).toEqual(result.beforePurge);
});

test('nested merges of withdrawn placeholders keep identical visible table after purge (Astra P1-C)', async () => {
	for (const swap of [false, true]) {
		const result = await runSpans(
			{
				seedFilled: true,
				preMerge: true,
				peers: 2,
				ops0: swap
					? [
							{ kind: 'split', r: 0, c: 0 },
							{ kind: 'merge', r0: 1, c0: 1, r1: 1, c1: 2 },
							{ kind: 'merge', r0: 0, c0: 1, r1: 1, c1: 2 }
						]
					: [{ kind: 'undo' }],
				ops1: swap
					? [{ kind: 'undo' }]
					: [
							{ kind: 'split', r: 0, c: 0 },
							{ kind: 'merge', r0: 1, c0: 1, r1: 1, c1: 2 },
							{ kind: 'merge', r0: 0, c0: 1, r1: 1, c1: 2 }
						],
				ops2: [],
				ops3: [],
				ops4: [],
				scheduleChoices: [0, 1],
				duplicateUpdates: false,
				concurrentNormalize: false
			},
			undefined,
			true
		);
		expect(result.converged).toBe(true);
		expect(result.roomParity).toBe(true);
		expect(result.afterPurge).toEqual(result.beforePurge);
	}
});

test('purge retains withdrawn shell and tail continuation while post-horizon text delete is undoable (Neon P1-4)', () => {
	const initial: JsonDoc = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r1',
						type: 'tableRow',
						children: [
							{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A' }] },
							{ id: 'a2', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'A2' }] }
						]
					}
				]
			}
		]
	};
	const b1 = createCrdtBackend({ initial }),
		b2 = createCrdtBackend();
	b2.applyUpdate(b1.encodeState(), 'remote');
	const e1 = createEditor({ backend: b1, plugins: [richTextPlugin(), tablePlugin()] }),
		e2 = createEditor({ backend: b2, plugins: [richTextPlugin(), tablePlugin()] });
	try {
		const r0 = addTableRow(e1, 'T1', 0)!;
		const x1 = b1.children(r0)[0]!;
		b1.stopCapturing();
		b2.applyUpdate(b1.encodeState(), 'remote');

		// p1 undoes creating r0 (wd.p1 on r0 & x1)
		expect(e1.undo()).toBe(true);

		// Concurrently p2 merges x1 + a1 and appends 'Z' (creating tail.p2.*)
		e2.setSelection(blocksSelection([x1, 'a1']));
		expect(mergeTableCells(e2)).toBe(true);
		b2.stopCapturing();
		e2.transact((tx) => tx.splice(x1, b2.lengthOf(x1), 0, 'Z'));
		b2.stopCapturing();

		b1.applyUpdate(b2.encodeState(), 'remote');
		b2.applyUpdate(b1.encodeState(), 'remote');
		expect(b1.textOf(x1)).toBe('AZ');

		// Capture horizon BEFORE p2 deletes 'Z'
		const horizon = { at: 1, sv: Y.encodeStateVector(b1.ydoc) };

		// Post-horizon delete of 'Z' (still undoable in p2)
		e2.transact((tx) => tx.splice(x1, b2.lengthOf(x1) - 1, 1));
		b2.stopCapturing();
		b1.applyUpdate(b2.encodeState(), 'remote');

		const room = loadDocument(b1.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		try {
			room.sync();
			room.doc.transact(
				() => bindCrdt(Y).doc.purge(asEngineDoc(room.doc), room.facade as EdytorDoc, horizon),
				Symbol('purge')
			);
			const purged = Y.encodeStateAsUpdate(room.doc);
			const b3 = createCrdtBackend();
			try {
				b3.applyUpdate(purged, 'remote');
				expect(e2.undo()).toBe(true);
				b3.applyUpdate(b2.encodeState(), 'remote');
				expect(b2.textOf(x1)).toBe('AZ');
				expect(b3.textOf(x1)).toBe('AZ');
			} finally {
				b3.destroy();
			}
		} finally {
			room.destroy();
		}
	} finally {
		e1.destroy();
		e2.destroy();
		b1.destroy();
		b2.destroy();
	}
});

test('merge separator detection preserves user newline with unrelated deleted attr, handles concurrent prefix and two losing merges by one client (Astra P1-D + Neon P1-5)', () => {
	// 1. User '\n' + unrelated overwritten data.x at k+1 + empty-anchor merge + del-row 0 + purge
	{
		const initial: JsonDoc = {
			children: [
				{ id: 'P', type: 'paragraph', runs: [{ text: 'note' }] },
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [] }]
						},
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'C10', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v10' }] }
							]
						}
					]
				}
			]
		};
		const b1 = createCrdtBackend({ initial }),
			b2 = createCrdtBackend();
		const e1 = createEditor({ backend: b1, plugins: [richTextPlugin(), tablePlugin()] }),
			e2 = createEditor({ backend: b2, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			e1.transact((tx) => tx.splice('C10', 0, 0, '\n'));
			e1.transact((tx) => tx.patch('P', { data: { x: 'A' } }));
			e1.transact((tx) => tx.patch('P', { data: { x: 'B' } }));
			b2.applyUpdate(b1.encodeState(), 'remote');
			e1.setSelection(blocksSelection(['C00', 'C10']));
			expect(mergeTableCells(e1)).toBe(true);
			expect(deleteTableRow(e2, 'R0')).toBe(true);
			const s1 = b1.encodeState(),
				s2 = b2.encodeState();
			b1.applyUpdate(s2, 'remote');
			b2.applyUpdate(s1, 'remote');
			expect(b1.textOf('C10')).toBe('\nv10');
			expect(b2.textOf('C10')).toBe('\nv10');
			const room = loadDocument(b1.encodeState(), {
				actor: { id: 'room' },
				semantics: defaultSemantics
			});
			try {
				room.sync();
				const h = { at: 1, sv: Y.encodeStateVector(room.doc) };
				room.doc.transact(
					() => bindCrdt(Y).doc.purge(asEngineDoc(room.doc), room.facade as EdytorDoc, h),
					Symbol('purge')
				);
				const fresh = createCrdtBackend();
				try {
					fresh.applyUpdate(Y.encodeStateAsUpdate(room.doc), 'remote');
					expect(fresh.textOf('C10')).toBe('\nv10');
				} finally {
					fresh.destroy();
				}
			} finally {
				room.destroy();
			}
		} finally {
			e1.destroy();
			e2.destroy();
			b1.destroy();
			b2.destroy();
		}
	}

	// 2. Concurrent prefix 'X' before losing merge separator (writer ordering where 'X' sorts left of '\n')
	{
		const y1 = new Y.Doc(),
			y2 = new Y.Doc();
		y1.clientID = 268435457;
		y2.clientID = 268435472;
		const initial: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v00' }] }
							]
						},
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'C10', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v10' }] }
							]
						}
					]
				}
			]
		};
		const b1 = createCrdtBackend({ ydoc: y1, initial }),
			b2 = createCrdtBackend({ ydoc: y2 });
		b2.applyUpdate(b1.encodeState(), 'remote');
		const e1 = createEditor({ backend: b1, plugins: [richTextPlugin(), tablePlugin()] }),
			e2 = createEditor({ backend: b2, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			e1.setSelection(blocksSelection(['C00', 'C10']));
			expect(mergeTableCells(e1)).toBe(true);
			e2.transact((tx) => tx.splice('C10', 0, 0, 'X'));
			expect(deleteTableRow(e2, 'R0')).toBe(true);
			const s1 = b1.encodeState(),
				s2 = b2.encodeState();
			b1.applyUpdate(s2, 'remote');
			b2.applyUpdate(s1, 'remote');
			expect(b1.textOf('C10')).toBe('Xv10');
			expect(b2.textOf('C10')).toBe('Xv10');
		} finally {
			e1.destroy();
			e2.destroy();
			b1.destroy();
			b2.destroy();
			y1.destroy();
			y2.destroy();
		}
	}

	// 3. Two losing merges targeting the same cell by the same client hide BOTH separators
	{
		const initial: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A1' }] },
								{ id: 'b1', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B1' }] }
							]
						},
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{ id: 'a2', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A2' }] },
								{ id: 'x', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'X' }] }
							]
						}
					]
				}
			]
		};
		const b1 = createCrdtBackend({ initial }),
			b2 = createCrdtBackend();
		b2.applyUpdate(b1.encodeState(), 'remote');
		const e1 = createEditor({ backend: b1, plugins: [richTextPlugin(), tablePlugin()] }),
			e2 = createEditor({ backend: b2, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			e1.setSelection(blocksSelection(['b1', 'x']));
			expect(mergeTableCells(e1)).toBe(true);
			expect(deleteTableRow(e2, 'r1')).toBe(true);
			let s1 = b1.encodeState(),
				s2 = b2.encodeState();
			b1.applyUpdate(s2, 'remote');
			b2.applyUpdate(s1, 'remote');
			expect(b1.textOf('x')).toBe('X');

			e1.setSelection(blocksSelection(['a2', 'x']));
			expect(mergeTableCells(e1)).toBe(true);
			expect(deleteTableColumn(e2, 'T1', 0)).toBe(true);
			s1 = b1.encodeState();
			s2 = b2.encodeState();
			b1.applyUpdate(s2, 'remote');
			b2.applyUpdate(s1, 'remote');
			expect(b1.textOf('x')).toBe('X');
			expect(b2.textOf('x')).toBe('X');
		} finally {
			e1.destroy();
			e2.destroy();
			b1.destroy();
			b2.destroy();
		}
	}
});

test('normalizeTable on CRDT does not drop duplicate listed-column placeholder and lose concurrent edit (Astra P1-A)', async () => {
	for (const mode of ['row', 'col'] as const) {
		for (const swap of [false, true]) {
			const typeOps: SpanPeerOp[] =
				mode === 'row'
					? [
							{ kind: 'split', r: 0, c: 0 },
							{ kind: 'type', r: 1, c: 0, text: 'X' }
						]
					: [
							{ kind: 'split', r: 0, c: 0 },
							{ kind: 'type', r: 1, c: 1, text: 'X' }
						];
			const delOps: SpanPeerOp[] =
				mode === 'row'
					? [
							{ kind: 'split', r: 0, c: 0 },
							{ kind: 'del-row', idx: 0 }
						]
					: [
							{ kind: 'split', r: 0, c: 0 },
							{ kind: 'del-col', idx: 0 }
						];
			const result = await runSpans(
				{
					seedFilled: true,
					preMerge: true,
					peers: 2,
					ops0: swap ? delOps : typeOps,
					ops1: swap ? typeOps : delOps,
					ops2: [],
					ops3: [],
					ops4: [],
					scheduleChoices: [0, 1],
					duplicateUpdates: false,
					concurrentNormalize: true
				},
				undefined,
				true
			);
			expect(result.converged).toBe(true);
			expect(result.roomParity).toBe(true);
			expect(result.cleanIssue).toBeNull();
			expect(result.evidence.texts.join('|')).toContain(swap ? 'X_1_1' : 'X_0_1');
			expect(result.afterPurge).toEqual(result.beforePurge);
		}
	}
});

test('oracle accepts intentional deletion of split-merged content and 2-axis promoted overflow (Astra P2-4)', async () => {
	// 1. Seed -1089362516: type(1,0) -> merge(0,0..1,0) -> split(0,0) -> del-row 0
	const r1 = await runSpans({
		seedFilled: false,
		preMerge: false,
		peers: 2,
		ops0: [
			{ kind: 'type', r: 1, c: 0, text: 'hello' },
			{ kind: 'merge', r0: 1, c0: 0, r1: 0, c1: 0 },
			{ kind: 'split', r: 0, c: 0 },
			{ kind: 'del-row', idx: 0 }
		],
		ops1: [{ kind: 'merge', r0: 0, c0: 0, r1: 0, c1: 0 }],
		ops2: [],
		ops3: [],
		ops4: [],
		scheduleChoices: [0, 0],
		duplicateUpdates: false,
		concurrentNormalize: false
	});
	expect(r1.converged).toBe(true);
	expect(tokenIssue(r1.evidence)).toBeNull();

	// 2. Empty premerged 3-peer case: A undo + type(1,1), B del-col 0, C type anchor + del-row 0
	const r2 = await runSpans({
		seedFilled: false,
		preMerge: true,
		peers: 3,
		ops0: [{ kind: 'undo' }, { kind: 'type', r: 1, c: 1, text: 'Z' }],
		ops1: [{ kind: 'del-col', idx: 0 }],
		ops2: [
			{ kind: 'type', r: 0, c: 0, text: 'A' },
			{ kind: 'del-row', idx: 0 }
		],
		ops3: [],
		ops4: [],
		scheduleChoices: [0, 1, 2],
		duplicateUpdates: false,
		concurrentNormalize: false
	});
	expect(r2.converged).toBe(true);
	expect(r2.roomParity).toBe(true);
	expect(tokenIssue(r2.evidence)).toBeNull();
});

test('non-shell spanning cell in withdrawn row shell converges across delivery orders and cold reload (Neon P0-1)', () => {
	const mk = (clientId: number) => {
		const ydoc = new Y.Doc();
		ydoc.clientID = clientId;
		const b = createCrdtBackend({ ydoc });
		const e = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
		return { b, e };
	};
	const seed: JsonDoc = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r2',
						type: 'tableRow',
						children: [
							{ id: 'c20', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: '20' }] },
							{ id: 'c21', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: '21' }] }
						]
					}
				]
			}
		]
	};
	const p1 = mk(10),
		p2 = mk(20),
		pA = mk(30),
		pB = mk(40);
	p1.b.seed(seed);
	const base = p1.b.encodeState();
	for (const p of [p2, pA, pB]) p.b.applyUpdate(base, 'remote');

	// Peer 1 adds row r1 at index 0, sync to all
	addTableRow(p1.e, 'T1', 0);
	const r1Id = p1.b.children('T1')[0]!;
	p1.b.stopCapturing();
	const s1 = p1.b.encodeState();
	for (const p of [p2, pA, pB]) p.b.applyUpdate(s1, 'remote');

	// Peer 1 undoes r1 (wd.p1 on r1 and its cells)
	const sv1 = Y.encodeStateVector(p1.b.ydoc);
	expect(p1.e.undo()).toBe(true);
	const u1 = Y.encodeStateAsUpdate(p1.b.ydoc, sv1);

	// Peer 2 adds column c3 (creating non-shell cell s in r1 and s2 in r2), types 'S', merges [s, s2], deletes r2
	const sv2 = Y.encodeStateVector(p2.b.ydoc);
	addTableColumn(p2.e, 'T1', 2);
	const s = p2.b.children(r1Id)[2]!;
	const s2 = p2.b.children('r2')[2]!;
	p2.e.setSelection(caret(s, 0));
	insertText(p2.e, 'S');
	p2.e.setSelection({ kind: 'blocks', ids: [s, s2] });
	expect(mergeTableCells(p2.e)).toBe(true);
	expect(deleteTableRow(p2.e, 'r2')).toBe(true);
	const u2 = Y.encodeStateAsUpdate(p2.b.ydoc, sv2);

	pA.b.applyUpdate(u1, 'remote');
	pA.b.applyUpdate(u2, 'remote');
	pB.b.applyUpdate(u2, 'remote');
	pB.b.applyUpdate(u1, 'remote');

	const cold = mk(50);
	cold.b.applyUpdate(pA.b.encodeState(), 'remote');

	expect(pA.b.toJSON()).toEqual(pB.b.toJSON());
	expect(pA.b.toJSON()).toEqual(cold.b.toJSON());
	expect(pA.b.textOf(s)).toBe('S');

	for (const p of [p1, p2, pA, pB, cold]) {
		p.e.destroy();
		p.b.destroy();
	}
});

test('first-time arrival of already-deleted tableRow queues span re-evaluation (Neon P0-2)', () => {
	const mk = (clientId: number) => {
		const ydoc = new Y.Doc();
		ydoc.clientID = clientId;
		const b = createCrdtBackend({ ydoc });
		const e = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
		return { b, e };
	};
	const seed: JsonDoc = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r0',
						type: 'tableRow',
						children: [
							{ id: 'a00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: '00' }] },
							{ id: 'a01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: '01' }] }
						]
					},
					{
						id: 'r2',
						type: 'tableRow',
						children: [
							{ id: 'a20', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: '20' }] },
							{ id: 'a21', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: '21' }] }
						]
					}
				]
			}
		]
	};
	const b2 = mk(200),
		b3 = mk(300),
		b4 = mk(100),
		pA = mk(400);
	b2.b.seed(seed);
	const base = b2.b.encodeState();
	for (const p of [b3, b4, pA]) p.b.applyUpdate(base, 'remote');
	const baseSv = Y.encodeStateVector(b2.b.ydoc);

	// b2 inserts r1 at index 1 and syncs to b3
	b2.e.transact((tx) =>
		tx.insert('T1', 1, [
			{
				id: 'r1',
				type: 'tableRow',
				children: [
					{ id: 'a10', type: 'tableCell', data: { column: 'c1' }, runs: [] },
					{ id: 'a11', type: 'tableCell', data: { column: 'c2' }, runs: [] }
				]
			}
		])
	);
	b3.b.applyUpdate(Y.encodeStateAsUpdate(b2.b.ydoc, baseSv), 'remote');

	// b3 inserts spanning cell s in r0 with spanRows: ['r0', 'r1'] and merges a21 into s
	const sv3 = Y.encodeStateVector(b3.b.ydoc);
	b3.e.transact((tx) => {
		tx.insert('r0', 2, [
			{
				id: 's',
				type: 'tableCell',
				data: { column: 'c2', rowspan: 2, spanRows: ['r0', 'r1'], spanCols: ['c2'] },
				runs: []
			}
		]);
		tx.merge('a21', 's');
	});
	const u3 = Y.encodeStateAsUpdate(b3.b.ydoc, sv3);

	// b4 deletes r0 and merges a21 into a20
	const sv4 = Y.encodeStateVector(b4.b.ydoc);
	b4.e.transact((tx) => {
		tx.remove(['r0']);
		tx.merge('a21', 'a20');
	});
	const u4 = Y.encodeStateAsUpdate(b4.b.ydoc, sv4);

	// b2 deletes r1 -> combined delta u2 from baseSv (r1 arrives already deleted)
	b2.e.transact((tx) => tx.remove(['r1']));
	const u2 = Y.encodeStateAsUpdate(b2.b.ydoc, baseSv);

	pA.b.applyUpdate(u3, 'remote');
	pA.b.applyUpdate(u4, 'remote');
	pA.b.applyUpdate(u2, 'remote');

	const cold = mk(500);
	cold.b.applyUpdate(pA.b.encodeState(), 'remote');
	expect(pA.b.textOf('a20')).toBe(cold.b.textOf('a20'));
	expect(pA.b.textOf('a20')).toBe('2021');

	for (const p of [b2, b3, b4, pA, cold]) {
		p.e.destroy();
		p.b.destroy();
	}
});

test('losing merge separator stays hidden when same writer later wins another merge (Astra #1 + Neon P1-2)', () => {
	const mk = (clientId: number) => {
		const ydoc = new Y.Doc();
		ydoc.clientID = clientId;
		const b = createCrdtBackend({ ydoc });
		const e = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
		return { b, e };
	};
	const seed: JsonDoc = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r1',
						type: 'tableRow',
						children: [
							{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A1' }] },
							{ id: 'b1', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B1' }] }
						]
					},
					{
						id: 'r2',
						type: 'tableRow',
						children: [
							{ id: 'a2', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A2' }] },
							{ id: 'x', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'X' }] }
						]
					}
				]
			}
		]
	};
	const p1 = mk(10),
		p2 = mk(20);
	p1.b.seed(seed);
	p2.b.applyUpdate(p1.b.encodeState(), 'remote');

	// Peer A merges [b1, x], Peer B concurrently deletes r1
	p1.e.setSelection({ kind: 'blocks', ids: ['b1', 'x'] });
	expect(mergeTableCells(p1.e)).toBe(true);
	expect(deleteTableRow(p2.e, 'r1')).toBe(true);
	p1.b.applyUpdate(p2.b.encodeState(), 'remote');
	p2.b.applyUpdate(p1.b.encodeState(), 'remote');
	expect(p1.b.textOf('x')).toBe('X');

	// Same peer A merges [a2, x]
	p1.e.setSelection({ kind: 'blocks', ids: ['a2', 'x'] });
	expect(mergeTableCells(p1.e)).toBe(true);
	p2.b.applyUpdate(p1.b.encodeState(), 'remote');

	expect(p1.b.textOf('a2')).toBe('A2\nX');
	expect(p2.b.textOf('a2')).toBe('A2\nX');

	const cold = mk(30);
	cold.b.applyUpdate(p1.b.encodeState(), 'remote');
	expect(cold.b.textOf('a2')).toBe('A2\nX');

	const room = loadDocument(p1.b.encodeState(), {
		actor: { id: 'purger' },
		semantics: defaultSemantics
	});
	room.sync();
	room.doc.transact(
		() =>
			bindCrdt(Y).doc.purge(asEngineDoc(room.doc), room.facade as EdytorDoc, {
				at: 1,
				sv: Y.encodeStateVector(room.doc)
			}),
		Symbol('purge')
	);
	const afterPurge = mk(40);
	afterPurge.b.applyUpdate(Y.encodeStateAsUpdate(room.doc), 'remote');
	room.destroy();
	expect(afterPurge.b.textOf('a2')).toBe('A2\nX');

	for (const p of [p1, p2, cold, afterPurge]) {
		p.e.destroy();
		p.b.destroy();
	}
});

test('losing merge on a marked table cell does not leak phantom newline before or after undo/redo/purge (Neon P1-1)', () => {
	for (const withUndoRedo of [false, true]) {
		const mk = (clientId: number) => {
			const ydoc = new Y.Doc();
			ydoc.clientID = clientId;
			const b = createCrdtBackend({ ydoc });
			const e = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
			return { b, e };
		};
		const seed: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v00' }] },
								{
									id: 'C01',
									type: 'tableCell',
									data: { column: 'c2' },
									runs: [{ text: 'v01', marks: { bold: true, link: 'https://edytor.dev' } }]
								}
							]
						}
					]
				}
			]
		};
		const p1 = mk(10),
			p2 = mk(20);
		p1.b.seed(seed);
		p2.b.applyUpdate(p1.b.encodeState(), 'remote');

		p1.e.setSelection({ kind: 'blocks', ids: ['C00', 'C01'] });
		expect(mergeTableCells(p1.e)).toBe(true);
		p1.b.stopCapturing();
		if (withUndoRedo) {
			expect(p1.e.undo()).toBe(true);
			expect(p1.e.redo()).toBe(true);
		}
		expect(deleteTableColumn(p2.e, 'T1', 0)).toBe(true);
		p1.b.applyUpdate(p2.b.encodeState(), 'remote');
		p2.b.applyUpdate(p1.b.encodeState(), 'remote');

		expect(p1.b.textOf('C01')).toBe('v01');
		expect(p2.b.textOf('C01')).toBe('v01');

		const room = loadDocument(p1.b.encodeState(), {
			actor: { id: 'purger' },
			semantics: defaultSemantics
		});
		room.sync();
		room.doc.transact(
			() =>
				bindCrdt(Y).doc.purge(asEngineDoc(room.doc), room.facade as EdytorDoc, {
					at: 1,
					sv: Y.encodeStateVector(room.doc)
				}),
			Symbol('purge')
		);
		const fresh = mk(30);
		fresh.b.applyUpdate(Y.encodeStateAsUpdate(room.doc), 'remote');
		room.destroy();
		expect(fresh.b.textOf('C01')).toBe('v01');

		for (const p of [p1, p2, fresh]) {
			p.e.destroy();
			p.b.destroy();
		}
	}
});

test('tablePlugin.normalize preserves unrelated valid spans when CRDT retains dissolved duplicate placeholder (Neon P1-3)', () => {
	const mk = (clientId: number) => {
		const ydoc = new Y.Doc();
		ydoc.clientID = clientId;
		const b = createCrdtBackend({ ydoc });
		const e = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
		return { b, e };
	};
	const seed: JsonDoc = {
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
				children: [
					{
						id: 'R0',
						type: 'tableRow',
						children: [
							{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v00' }] },
							{ id: 'C01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'v01' }] },
							{ id: 'C02', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'v02' }] }
						]
					},
					{
						id: 'R1',
						type: 'tableRow',
						children: [
							{ id: 'C10', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v10' }] },
							{ id: 'C11', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'v11' }] },
							{ id: 'C12', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'v12' }] }
						]
					}
				]
			}
		]
	};
	const eA = mk(10),
		eB = mk(20);
	eA.b.seed(seed);
	eB.b.applyUpdate(eA.b.encodeState(), 'remote');

	// Concurrent identical merge [C00, C10] + eA merges [C02, C12]
	eA.e.setSelection({ kind: 'blocks', ids: ['C00', 'C10'] });
	expect(mergeTableCells(eA.e)).toBe(true);
	eA.e.setSelection({ kind: 'blocks', ids: ['C02', 'C12'] });
	expect(mergeTableCells(eA.e)).toBe(true);
	eB.e.setSelection({ kind: 'blocks', ids: ['C00', 'C10'] });
	expect(mergeTableCells(eB.e)).toBe(true);

	eA.b.applyUpdate(eB.b.encodeState(), 'remote');
	eB.b.applyUpdate(eA.b.encodeState(), 'remote');
	expect(eA.b.block('C02')?.data.rowspan).toBe(2);

	// Typing into unrelated cell C01 triggers tablePlugin.normalize during inCommit
	eA.e.setSelection(caret('C01', 0));
	expect(insertText(eA.e, '!')).toBe(true);
	expect(eA.b.block('C02')?.data.rowspan).toBe(2);
	expect(eA.b.textOf('C01')).toBe('!v01');

	for (const p of [eA, eB]) {
		p.e.destroy();
		p.b.destroy();
	}
});

test('oracle catches loss of concurrent edit when another peer independently merges empty source then deletes anchor (Astra #9)', async () => {
	const h: CollabSpanHistory = {
		seedFilled: false,
		preMerge: false,
		peers: 2,
		ops0: [{ kind: 'type', r: 1, c: 0, text: 'hello' }],
		ops1: [
			{ kind: 'merge', r0: 0, c0: 0, r1: 1, c1: 0 },
			{ kind: 'split', r: 0, c: 0 },
			{ kind: 'del-row', idx: 0 }
		],
		ops2: [],
		ops3: [],
		ops4: [],
		scheduleChoices: [0, 1],
		duplicateUpdates: false,
		concurrentNormalize: false
	};
	const healthy = await runSpans(h);
	expect(healthy.converged).toBe(true);
	expect(tokenIssue(healthy.evidence)).toBeNull();

	const corrupted = await runSpans(h, (ed0) => {
		ed0.transact((tx) => {
			for (const id of ed0.doc.order()) {
				const t = ed0.doc.textOf(id);
				const at = t.indexOf('hello_0_0');
				if (at >= 0) tx.splice(id, at, 'hello_0_0'.length);
			}
		});
	});
	expect(tokenIssue(corrupted.evidence)).not.toBeNull();

	// Astra P2-3: relocating hello_0_0 from C10 into C00 without a source claim must also be rejected
	const hReloc: CollabSpanHistory = {
		...h,
		ops1: [
			{ kind: 'merge', r0: 0, c0: 0, r1: 1, c1: 0 },
			{ kind: 'split', r: 0, c: 0 }
		]
	};
	const relocated = await runSpans(hReloc, (ed0) => {
		ed0.transact((tx) => {
			const t = ed0.doc.textOf('C10');
			const at = t.indexOf('hello_0_0');
			if (at >= 0) {
				tx.splice('C10', at, 'hello_0_0'.length);
				tx.splice('C00', ed0.doc.lengthOf('C00'), 0, 'hello_0_0');
			}
		});
	});
	expect(tokenIssue(relocated.evidence)).not.toBeNull();
});

test('cold load and role adoption hide inactive spanCell immediately and clear cached runs (Neon P2-1 + Astra P3-1)', () => {
	const ydoc = new Y.Doc();
	ydoc.clientID = 10;
	const b = createCrdtBackend({ ydoc });
	const e = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
	b.seed({
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'R0',
						type: 'tableRow',
						children: [
							{
								id: 'C00',
								type: 'tableCell',
								data: { column: 'c1', spanRows: ['R0'], spanCols: ['c1'] },
								runs: [{ text: 'v00' }]
							},
							{ id: 'C01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'v01' }] }
						]
					},
					{
						id: 'R1',
						type: 'tableRow',
						children: [
							{ id: 'C10', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'v10' }] },
							{ id: 'C11', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'v11' }] }
						]
					}
				]
			}
		]
	});
	// Remove column c1 from T1 so C00 is a live span-only cell whose spanCols disappeared
	b.commit([{ op: 'patch', target: 'T1', data: { columns: [{ id: 'c2' }] } }], 'local');
	const full = Y.encodeStateAsUpdate(b.ydoc);

	// 1. Cold loadDocument: immediately read displayLength/contentItems before any tree read
	const loaded = loadDocument(full, {
		actor: { id: 'r', name: 'R' },
		semantics: defaultSemantics
	});
	expect(loaded.facade.displayLength('C00')).toBe(0);
	expect(loaded.facade.contentItems('C00')).toEqual([]);
	loaded.destroy();

	// 2. Pre-read raw textOf before adopting table roles on the same Y.Doc (Astra P3-1)
	const y2 = new Y.Doc();
	Y.applyUpdate(y2, full);
	const raw = createCrdtBackend({ ydoc: y2, semantics: {} });
	expect(raw.textOf('C00')).toBe('v00');
	const adopted = createCrdtBackend({ ydoc: y2 });
	expect(adopted.block('C00')).toBeUndefined();
	expect(adopted.textOf('C00')).toBe('');

	adopted.destroy();
	raw.destroy();
	e.destroy();
	b.destroy();
});

test('withdrawn spanCell shell recovers identically live vs cold load on row undo and claimer undo (Neon P1-2)', () => {
	// (a) Row undo revives a withdrawn spanCell shell whose row was deleted
	{
		const yA = new Y.Doc();
		yA.clientID = 10;
		const yB = new Y.Doc();
		yB.clientID = 20;
		const bA = createCrdtBackend({ ydoc: yA });
		const bB = createCrdtBackend({ ydoc: yB });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		bA.seed({
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'a' }] },
								{ id: 'C01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'b' }] }
							]
						},
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'C10', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'c' }] },
								{ id: 'C11', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'd' }] }
							]
						}
					]
				}
			]
		});
		Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');

		// Peer A inserts a new row R2 with spanCell C20, then undoes to withdraw C20 into shells;
		// concurrently Peer B writes text into C20 so C20 stays alive via shellHolds, then deletes R2 and undoes.
		eA.transact((tx) => {
			tx.insert('T1', 2, [
				{
					id: 'R2',
					type: 'tableRow',
					children: [
						{
							id: 'C20',
							type: 'tableCell',
							data: { column: 'c1', spanRows: ['R2'], spanCols: ['c1'] },
							runs: []
						},
						{ id: 'C21', type: 'tableCell', data: { column: 'c2' }, runs: [] }
					]
				}
			]);
		});
		Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');
		// Peer A undoes creation -> C20 gets wd.10 (becomes a shell); Peer B keeps R2 & writes into C20
		expect(eA.undo()).toBe(true);
		eB.transact((tx) => tx.splice('C20', 0, 0, 'X'));
		bB.stopCapturing();
		eB.transact((tx) => tx.splice('C21', 0, 0, 'Y'));
		Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');
		Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');
		// Now Peer B deletes R2 (making C20 inactive) and syncs, then undoes the deletion of R2
		bB.stopCapturing();
		eB.transact((tx) => tx.remove(['R2']));
		Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');
		expect(eB.undo()).toBe(true);
		Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');

		const cold = loadDocument(Y.encodeStateAsUpdate(yA), {
			actor: { id: 'r', name: 'R' },
			semantics: defaultSemantics
		});
		const liveA = bA.order().map((id) => [id, bA.textOf(id)]);
		const liveB = bB.order().map((id) => [id, bB.textOf(id)]);
		const coldDoc = createCrdtBackend({
			ydoc: (() => {
				const d = new Y.Doc();
				Y.applyUpdate(d, Y.encodeStateAsUpdate(yA));
				return d;
			})()
		});
		const coldList = coldDoc.order().map((id) => [id, coldDoc.textOf(id)]);
		expect(liveA).toEqual(coldList);
		expect(liveB).toEqual(coldList);
		expect(bA.textOf('C20')).toBe('X');
		coldDoc.destroy();
		cold.destroy();
		eA.destroy();
		eB.destroy();
		bA.destroy();
		bB.destroy();
	}

	// (b) Claimer undo revives a withdrawn spanCell shell whose row is deleted
	{
		const yA = new Y.Doc();
		yA.clientID = 11;
		const yB = new Y.Doc();
		yB.clientID = 21;
		const bA = createCrdtBackend({ ydoc: yA });
		const bB = createCrdtBackend({ ydoc: yB });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		bA.seed({
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'a' }] },
								{ id: 'C01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'b' }] }
							]
						}
					]
				}
			]
		});
		Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');

		// Peer A inserts R1 with C10 (spanCell), syncs, then undoes so C10 is in shells
		eA.transact((tx) => {
			tx.insert('T1', 1, [
				{
					id: 'R1',
					type: 'tableRow',
					children: [
						{
							id: 'C10',
							type: 'tableCell',
							data: { column: 'c1', spanRows: ['R1'], spanCols: ['c1'] },
							runs: []
						},
						{ id: 'C11', type: 'tableCell', data: { column: 'c2' }, runs: [] }
					]
				}
			]);
		});
		Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');
		expect(eA.undo()).toBe(true);
		// Peer B writes into C10, merges C00+C10 (so C00 claims C10), then deletes R1 and C00, then undoes C00
		eB.transact((tx) => tx.splice('C10', 0, 0, 'X'));
		bB.stopCapturing();
		eB.transact((tx) => tx.merge('C10', 'C00'));
		bB.stopCapturing();
		eB.transact((tx) => tx.remove(['R1']));
		Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');
		Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');
		bB.stopCapturing();
		eB.transact((tx) => tx.remove(['C00']));
		Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');
		expect(eB.undo()).toBe(true);
		Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');

		const yCold = new Y.Doc();
		Y.applyUpdate(yCold, Y.encodeStateAsUpdate(yA));
		const bCold = createCrdtBackend({ ydoc: yCold });
		expect(bA.order().map((id) => [id, bA.textOf(id)])).toEqual(
			bCold.order().map((id) => [id, bCold.textOf(id)])
		);
		expect(bB.order().map((id) => [id, bB.textOf(id)])).toEqual(
			bCold.order().map((id) => [id, bCold.textOf(id)])
		);
		expect(bA.textOf('C00')).toContain('X');
		bCold.destroy();
		eA.destroy();
		eB.destroy();
		bA.destroy();
		bB.destroy();
	}
});

test('cold-load roles() clears cached losing merge separator on non-claimer cell (Neon P2-2)', () => {
	const yA = new Y.Doc();
	yA.clientID = 10;
	const yB = new Y.Doc();
	yB.clientID = 20;
	const bA = createCrdtBackend({ ydoc: yA });
	const bB = createCrdtBackend({ ydoc: yB });
	const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
	const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
	bA.seed({
		children: [
			{
				id: 'T1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'R0',
						type: 'tableRow',
						children: [
							{ id: 'C00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A1' }] },
							{ id: 'C01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B1' }] }
						]
					},
					{
						id: 'R1',
						type: 'tableRow',
						children: [
							{ id: 'C10', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A2' }] },
							{ id: 'C11', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'X' }] }
						]
					}
				]
			}
		]
	});
	Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');
	// Peer A merges C01 + C11 (writing separator '\n' into C11); concurrently Peer B deletes R0
	eA.transact((tx) => {
		tx.splice('C11', 0, 0, '\n');
		tx.merge('C11', 'C01');
	});
	eB.transact((tx) => tx.remove(['R0']));
	Y.applyUpdate(yA, Y.encodeStateAsUpdate(yB), 'remote');
	Y.applyUpdate(yB, Y.encodeStateAsUpdate(yA), 'remote');
	expect(bA.textOf('C11')).toBe('X');

	// Cold load onto a fresh Y.Doc: read C11 BEFORE adopting table roles, subscribe onReport, then adopt roles (Neon P2-2)
	const yCold = new Y.Doc();
	Y.applyUpdate(yCold, Y.encodeStateAsUpdate(yA));
	const raw = createCrdtBackend({ ydoc: yCold, semantics: {} });
	expect(raw.textOf('C11')).toBe('\nX');
	const reported: Set<BlockId>[] = [];
	const offRaw = raw.onChange((c) => reported.push(new Set(c.dirty)));
	const adopted = createCrdtBackend({ ydoc: yCold });
	offRaw();
	expect(adopted.textOf('C11')).toBe('X');
	expect(reported.some((s) => s.has('C11'))).toBe(true);

	adopted.destroy();
	raw.destroy();
	eA.destroy();
	eB.destroy();
	bA.destroy();
	bB.destroy();
});

test('mergeTableCells keeps absorbed span footprint so losing outer merge rescues inner anchor into surviving row (seed -685043215)', async () => {
	const trace = await runSpans({
		seedFilled: true,
		preMerge: true,
		peers: 2,
		ops0: [
			{ kind: 'move-row', from: 2, to: 0 },
			{ kind: 'merge', r0: 1, c0: 0, r1: 0, c1: 0 },
			{ kind: 'del-row', idx: 1 }
		],
		ops1: [
			{ kind: 'del-row', idx: 2 },
			{ kind: 'type', r: 0, c: 0, text: 'hello' }
		],
		ops2: [],
		ops3: [],
		ops4: [],
		scheduleChoices: [0, 0],
		duplicateUpdates: false,
		concurrentNormalize: false
	});
	expect(trace).toMatchObject({
		err: null,
		preConverged: true,
		preRoomParity: true,
		converged: true,
		roomParity: true,
		cleanIssue: null,
		visibleTextPreserved: true
	});
	expect(tokenIssue(trace.evidence)).toBeNull();
});
