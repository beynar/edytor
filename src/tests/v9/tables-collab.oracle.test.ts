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
import fc from 'fast-check';
import { oracleProperty, pass, scheduleFrom, violation } from '@tanstack/oracles';
import { pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';
import { deleteBackward, insertText, toggleMark } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { blocksSelection, caret } from '../../lib/core/selection.js';
import type { BlockId, DocView, Editor, JsonDoc } from '../../lib/core/types.js';
import { defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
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
	readonly peers: 2 | 3;
	readonly ops0: readonly SpanPeerOp[];
	readonly ops1: readonly SpanPeerOp[];
	readonly ops2: readonly SpanPeerOp[];
	readonly scheduleChoices: readonly number[];
	readonly duplicateUpdates: boolean;
	readonly concurrentNormalize: boolean;
};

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
	peers: fc.constantFrom(2 as const, 3 as const),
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

type FullCellSnap = {
	readonly text: string;
	readonly cs: number;
	readonly rs: number;
};
type FullTableSnap = {
	readonly cols: readonly string[];
	readonly rows: readonly (readonly FullCellSnap[])[];
} | null;

const clientFullTableState = (doc: DocView): FullTableSnap => {
	const tbl = doc.block('T1');
	if (!tbl) return null;
	return {
		cols: tableColumns(doc, 'T1').map((c) => c.id),
		rows: doc.children('T1').map((rid) =>
			doc.children(rid).map((cid) => {
				const d = doc.block(cid)!.data;
				return {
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
		return { cols, rows };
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

oracleProperty({
	id: 'table-spans-crdt-convergence',
	owns: ['src/lib/plugins/table.ts', 'src/lib/utils/tableSpan.ts'],
	law: {
		statement:
			'For every 2–3 peer CRDT history mixing mergeTableCells, splitTableCell, typing, row/column add/delete/move, and undo/redo under delayed/reordered/duplicated delivery (including concurrent merge-vs-type, crossing colspan-vs-rowspan, L-shape overlaps, and delete-vs-merge), all peers and a headless loadDocument room reader converge 100% identically after sync + normalizeTable, preserve concurrently typed text visibly with zero data loss, maintain canonical rows, and leave zero stale, out-of-bounds, or overlapping spans.',
		authority: 'CRDT-safe native colspan & rowspan convergence and data-preservation contract',
		limits:
			'Tests 2–3 in-process CRDT peers with scheduled incremental update delivery and headless room reader.'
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
	driver: async (h, observe) => {
		const initial = makeSpanSeedTable(h.seedFilled);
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

		// Track tokens typed by peers whose cells were NOT deleted by any peer (must survive visibly!)
		const typedTokens: {
			cellId: BlockId;
			origRowId: BlockId | null;
			origColId: string;
			tok: string;
			peer: number;
		}[] = [];
		const deletedRowIds = new Set<BlockId>();
		const deletedColIds = new Set<string>();
		let preMergeSplit = false;
		const peerHadUndo = new Set<number>();

		const applySpanOps = (pi: number, ops: readonly SpanPeerOp[]) => {
			const ed = editors[pi]!;
			for (let oi = 0; oi < ops.length; oi++) {
				const op = ops[oi]!;
				if (op.kind === 'undo') {
					peerHadUndo.add(pi);
					ed.undo();
					continue;
				}
				if (op.kind === 'redo') {
					ed.redo();
					continue;
				}
				if (!ed.doc.block('T1')) break;
				const rows = ed.doc.children('T1');
				const cols = tableColumns(ed.doc, 'T1');
				if (!rows.length || !cols.length) break;
				switch (op.kind) {
					case 'merge':
						if (selectSpanBox(ed, op.r0, op.c0, op.r1, op.c1)) {
							const selIds = ed.selection?.kind === 'blocks' ? [...ed.selection.ids] : [];
							if (mergeTableCells(ed)) {
								if (selIds.length > 1) {
									const anchor = selIds[0]!;
									const moved = new Set(selIds);
									for (const t of typedTokens) {
										if (t.peer === pi && moved.has(t.cellId)) t.cellId = anchor;
									}
								}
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
							if (splitTarget === 'C00') preMergeSplit = true;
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
						insertText(ed, tok);
						ed.backend.stopCapturing();
						typedTokens.push({ cellId: actualCell, origRowId, origColId, tok, peer: pi });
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
						deletedRowIds.add(rid);
						deleteTableRow(ed, rid);
						ed.backend.stopCapturing();
						break;
					}
					case 'del-col': {
						const ci = op.idx % cols.length;
						deletedColIds.add(cols[ci]!.id);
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

		const activeOpLists = [h.ops0, h.ops1, h.ops2].slice(0, h.peers);
		const preMergedTokens: string[] = [];

		try {
			if (h.preMerge) {
				if (selectSpanBox(editors[0]!, 0, 0, 1, 1) && mergeTableCells(editors[0]!)) {
					editors[0]!.backend.stopCapturing();
					fullSync();
					for (const box of outboxes) box.length = 0;
					if (h.seedFilled) preMergedTokens.push('v00', 'v01', 'v10', 'v11');
				}
			}
			for (let i = 0; i < h.peers; i++) applySpanOps(i, activeOpLists[i]!);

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

		const postClientObjs = editors.map((ed) => clientFullTableState(ed.doc));
		const postStates = postClientObjs.map((s) => JSON.stringify(s));
		const converged = postStates.every((s) => s === postStates[0]);
		const postRoom = JSON.stringify(roomFullTableState(backends[0]!.encodeState()));
		const roomParity = postRoom === postStates[0];

		const cleanIssues = editors.map((ed) => checkTableSpansClean(ed.doc, 'T1'));
		const cleanIssue = cleanIssues.find((x) => x !== null) ?? null;

		// Verify concurrently typed tokens on non-deleted, non-undone cells survive VISIBLY (never hidden under a span!)
		let visibleTextPreserved = true;
		if (editors[0]!.doc.block('T1')) {
			const d0 = editors[0]!.doc;
			const grid0 = d0.children('T1').map((r) => d0.children(r));
			const g0 = resolveTableSpans(
				grid0,
				(id) => [spanNum(d0.block(id)?.data.colspan), spanNum(d0.block(id)?.data.rowspan)],
				(id) => !d0.lengthOf(id)
			);
			const visibleTexts = [...g0.spans.keys()].map((id) => d0.textOf(id));
			for (const t of typedTokens) {
				if (peerHadUndo.has(t.peer)) continue;
				if ((t.origRowId && deletedRowIds.has(t.origRowId)) || deletedColIds.has(t.origColId))
					continue;
				const blk = d0.block(t.cellId);
				if (!blk) continue;
				const rid = d0.parentOf(t.cellId);
				const colId = String(blk.data.column ?? '');
				if ((rid && deletedRowIds.has(rid)) || deletedColIds.has(colId)) continue;
				if (!visibleTexts.some((txt) => txt.includes(t.tok))) {
					visibleTextPreserved = false;
					break;
				}
			}
			// P0 #1: pre-merged anchor tokens must survive when the anchor's surviving span covers at least one surviving row and col (or R0+c1 if split back to 1x1) and no peer undid
			const preMergeRowSurvived = preMergeSplit
				? !deletedRowIds.has('R0')
				: !(deletedRowIds.has('R0') && deletedRowIds.has('R1'));
			const preMergeColSurvived = preMergeSplit
				? !deletedColIds.has('c1')
				: !(deletedColIds.has('c1') && deletedColIds.has('c2'));
			if (
				preMergedTokens.length &&
				visibleTextPreserved &&
				!peerHadUndo.size &&
				preMergeRowSurvived &&
				preMergeColSurvived
			) {
				const allVis = visibleTexts.join('\n');
				if (!preMergedTokens.every((tok) => allVis.includes(tok))) visibleTextPreserved = false;
			}
			// P1 #4 multiplicity law: when seeded filled, no seed token (v{r}{c}) may ever appear more than once!
			if (h.seedFilled && visibleTextPreserved) {
				const allVis = visibleTexts.join('\n');
				for (const m of allVis.matchAll(/\bv[0-2][0-2]\b/g)) {
					const tok = m[0]!;
					if (allVis.split(tok).length - 1 > 1) {
						visibleTextPreserved = false;
						break;
					}
				}
			}
		}

		for (const ed of editors) ed.destroy();
		for (const b of backends) b.destroy();

		observe('collab-spans', {
			err,
			preConverged,
			preRoomParity,
			converged,
			roomParity,
			cleanIssue,
			visibleTextPreserved
		});
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, unknown> | undefined;
		if (
			o &&
			!o.err &&
			o.preConverged &&
			o.preRoomParity &&
			o.converged &&
			o.roomParity &&
			!o.cleanIssue &&
			o.visibleTextPreserved
		)
			return pass;
		return violation(
			'collab-spans',
			`Collaborative table spans law failed: ${JSON.stringify(o)}`,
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
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, unknown>), visibleTextPreserved: false }
				}))
		}
	]
});
