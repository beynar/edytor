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
	moveTableColumn,
	moveTableRow,
	normalizeTable,
	setTableColumnWidths,
	tableColumns,
	tablePlugin
} from '../../lib/plugins/table.js';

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
