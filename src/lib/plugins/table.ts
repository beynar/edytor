import { duplicateBlocks } from '../commands/blocks.js';
import {
	cloneSpec,
	flattenRuns,
	registerTableClipboard,
	selectTail,
	spliceRuns
} from '../commands/clipboard.js';
import { deleteBackward, insertDefaultInTx, insertText } from '../commands/text.js';
import { clamp0, hasKeys, nextId, str, UNTRACKED_ORIGIN } from '../core/local.js';
import { blocksSelection, caret, isBlocks, isCollapsed, isRange } from '../core/selection.js';
import type {
	BlockId,
	BlockMenuAction,
	BlockSpec,
	ContentRun,
	DocView,
	Editor,
	Op,
	Plugin,
	Selection,
	Tx
} from '../core/types.js';
import { tableMenuLabels } from '../labels.js';
import { closest, styleOf } from '../utils/dom.js';
import { resolveTableSpans, spanNum } from '../utils/tableSpan.js';
import { BLOCK_ATTR, CONTROL_ATTR, bindEvents, edAttr, ga } from '../view/domSelection.js';
import { exitContainerVertical, isOnVisualEdge } from '../view/navigation.js';
import { applyAttrs, attr } from '../view/render.js';
import {
	addEl,
	createResizeLayer,
	flowInsertPos,
	flushFns,
	hostOf,
	on,
	rect,
	stopEv,
	sumNums
} from './dom.js';
import { ensureShellDelete } from './shellDelete.js';

export type TableColumn = { readonly id: string; readonly width?: number };
export type TablePluginOptions = { readonly normalize?: boolean };
export type CellRect = {
	readonly tableId: BlockId;
	readonly r0: number;
	readonly r1: number;
	readonly c0: number;
	readonly c1: number;
	readonly cellIds: readonly BlockId[];
};

type CellLoc = readonly [
	tid: BlockId,
	rid: BlockId,
	cid: BlockId,
	r: number,
	c: number,
	rows: readonly BlockId[]
];

const TB = 'table';
const TR = 'tableRow';
const TC = 'tableCell';
const DT = edAttr(TB);
const CELL_SEL = `[${edAttr('type')}="${TC}"]`;
const DIV = 'div';
const PE = 'pointer';
const PC = `${PE}cancel`;
let inStruct = false;

const { max, min, round: rnd } = Math;
const isArr = Array.isArray;
const blkOf = (d: DocView, id: BlockId) => d.block(id);
const parOf = (d: DocView, id: BlockId) => d.parentOf(id);
const kids = (d: DocView, id: BlockId) => d.children(id);
const lenOf = (d: DocView, id: BlockId) => d.lengthOf(id);
const fill = <T>(n: number, fn: (i: number) => T): T[] =>
	Array.from({ length: n }, (_, i) => fn(i));
const clampW = (v: unknown) => max(60, rnd(Number(v) || 120));
const colW = (e: unknown): number | undefined => {
	const v = typeof e === 'number' ? e : (e as TableColumn | null)?.width;
	return Number.isFinite(v) && (v as number) > 0 ? (v as number) : undefined;
};
const typeOf = (d: DocView, id: BlockId | null | undefined) => (id ? blkOf(d, id)?.type : '');
const h32 = (a: string, b: string) => {
	let h = 0x811c9dc5;
	for (const c of `${a}\0${b}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
	return (h >>> 0).toString(36);
};
const mkCell = (
	col: string,
	id: BlockId = nextId('b'),
	runs?: readonly ContentRun[],
	extra?: Record<string, unknown>
): BlockSpec & { readonly id: BlockId } => ({
	id,
	type: TC,
	data: { column: col, ...extra },
	...(runs?.length ? { runs } : {})
});
const mkRow = (children: (BlockSpec & { readonly id: BlockId })[]) => ({
	id: nextId('b'),
	type: TR,
	children
});
const patchCols = (tx: Tx, tid: BlockId, columns: readonly TableColumn[]) =>
	tx.patch(tid, { data: { columns: [...columns] } });
const rm1 = (tx: Tx, id: BlockId) => tx.remove([id], false);
const tagAttr = (k: string) => () => ({ [`${DT}-${k}`]: '' });
const selTx = (tx: Tx, id: BlockId, off = 0) => tx.select(caret(id, off));
const wipeCell = (tx: Tx, id: BlockId) => {
	const n = lenOf(tx.doc, id);
	if (n) tx.splice(id, 0, n);
};
const rawSpan = (data?: Record<string, unknown>) =>
	[spanNum(data?.colspan), spanNum(data?.rowspan)] as const;
const spanData = (cs: number, rs: number) =>
	cs > 1 || rs > 1 ? { ...(cs > 1 && { colspan: cs }), ...(rs > 1 && { rowspan: rs }) } : undefined;
const stepAxis = (pos: number, sz: number, d: -1 | 0 | 1) => pos + (d > 0 ? sz : d);
const spanGrid = (d: DocView, tid: BlockId) => {
	const grid = kids(d, tid).map((r) => kids(d, r));
	return {
		grid,
		...resolveTableSpans(
			grid,
			(id) => rawSpan(blkOf(d, id)?.data),
			(id) => !lenOf(d, id)
		)
	};
};
type SpanGrid = ReturnType<typeof spanGrid>;
const ownerOf = (g: SpanGrid, loc: CellLoc) => g.owner[loc[3]]?.[loc[4]] ?? loc[2];
const spanOf = (g: SpanGrid, loc: CellLoc) => g.spans.get(ownerOf(g, loc));
const spanRect = (g: SpanGrid, ids: Iterable<BlockId>, expand?: 1) => {
	let r0 = 1e9,
		r1 = -1,
		c0 = 1e9,
		c1 = -1;
	const grow = (sp: { r: number; c: number; rs: number; cs: number }) => {
		const er = sp.r + sp.rs - 1,
			ec = sp.c + sp.cs - 1,
			hit = sp.r < r0 || er > r1 || sp.c < c0 || ec > c1;
		if (hit) ((r0 = min(r0, sp.r)), (r1 = max(r1, er)), (c0 = min(c0, sp.c)), (c1 = max(c1, ec)));
		return hit;
	};
	for (const id of ids) {
		const sp = g.spans.get(id);
		if (!sp) {
			if (expand) return null;
			continue;
		}
		grow(sp);
	}
	if (r1 < r0 || c1 < c0) return null;
	let seen!: Set<BlockId>,
		complete = false;
	for (let grew = expand; grew; ) {
		grew = undefined;
		seen = new Set();
		complete = true;
		for (let r = r0; r <= r1; r++)
			for (let c = c0; c <= c1; c++) {
				const own = g.owner[r]?.[c],
					sp = own && g.spans.get(own);
				own ? seen.add(own) : (complete = false);
				if (sp && grow(sp)) grew = 1;
			}
	}
	return { r0, r1, c0, c1, ids: expand ? [...seen] : [], complete };
};
const patchSpan = (tx: Tx, id: BlockId, cs = 1, rs = 1) => {
	const cur = blkOf(tx.doc, id)?.data,
		wCs = cs > 1 ? cs : undefined,
		wRs = rs > 1 ? rs : undefined,
		data: Record<string, number | undefined> = {};
	if (cur?.colspan !== wCs) data.colspan = wCs;
	if (cur?.rowspan !== wRs) data.rowspan = wRs;
	if (hasKeys(data)) tx.patch(id, { data });
};
const reconcileSpans = (tx: Tx, tid: BlockId) => {
	const g = spanGrid(tx.doc, tid);
	for (const cid of g.grid.flat()) {
		const sp = g.spans.get(cid);
		patchSpan(tx, cid, sp?.cs, sp?.rs);
	}
};
const crossesSpan = (d: DocView, tid: BlockId, col: 0 | 1, at: number, slot: number): boolean => {
	const g = spanGrid(d, tid);
	for (const sp of g.spans.values()) {
		const pos = col ? sp.c : sp.r,
			sz = col ? sp.cs : sp.rs;
		if (sz > 1 && ((at >= pos && at < pos + sz) || (slot > pos && slot < pos + sz))) return true;
	}
	return false;
};
const shiftSpans = (
	tx: Tx,
	tid: BlockId,
	col: 0 | 1,
	at: number,
	mode: -1 | 1,
	cols?: readonly TableColumn[],
	cellCol?: Map<BlockId, string>
): void => {
	const d = tx.doc,
		g = spanGrid(d, tid),
		rows = kids(d, tid);
	if (!g.hasSpans) return;
	const set = (id: BlockId, sp: { cs: number; rs: number }, dm: number) =>
		patchSpan(tx, id, sp.cs + (col ? dm : 0), sp.rs + (col ? 0 : dm));
	for (const [id, sp] of g.spans) {
		const pos = col ? sp.c : sp.r,
			sz = col ? sp.cs : sp.rs;
		if (pos < at && pos + sz > at) set(id, sp, mode);
		else if (mode < 0 && pos === at && sz > 1) {
			const nb = col ? g.grid[sp.r]?.[at + 1] : g.grid[at + 1]?.[sp.c];
			if (!nb) continue;
			if (col) {
				const nc = cols?.[at + 1]?.id;
				rm1(tx, nb);
				if (nc) (tx.patch(id, { data: { column: nc } }), cellCol?.set(id, nc));
			} else {
				const nr = rows[at + 1]!;
				tx.move([id], nr, kids(d, nr).indexOf(nb) + 1);
				rm1(tx, nb);
			}
			set(id, sp, -1);
		}
	}
};
const sync = (
	tx: Tx,
	tid: BlockId,
	pad?: 1
): [TableColumn[], Map<BlockId, string>, (readonly BlockId[])[]?] => {
	const d = tx.doc,
		cols: TableColumn[] = [],
		cellCol = new Map<BlockId, string>(),
		empty: [TableColumn[], Map<BlockId, string>] = [cols, cellCol],
		tbl = blkOf(d, tid);
	if (tbl?.type !== TB) return empty;
	const rows = kids(d, tid),
		grid = rows.map((r) => kids(d, r)),
		mc = max(0, ...grid.map((r) => r.length));
	if (pad && !mc) return (rm1(tx, tid), empty);
	const colOf = (id: BlockId) => str(blkOf(d, id)?.data.column),
		arr = isArr(tbl.data.columns) ? tbl.data.columns : null,
		canon = !!arr?.length && arr.every((c) => str((c as TableColumn | null)?.id));
	if (
		pad &&
		!canon &&
		(!arr || arr.length === mc) &&
		grid.every((cs) => cs.length === mc && !cs.some(colOf))
	)
		return (reconcileSpans(tx, tid), empty);
	const seen = new Set<string>(),
		add = (id: string, w?: number) => (seen.add(id), cols.push(w ? { id, width: w } : { id }));
	let dirty = !canon;
	if (canon) {
		for (const e of arr as TableColumn[]) seen.has(e.id) ? (dirty = true) : add(e.id, colW(e));
		for (const id of grid
			.flat()
			.map((cid) => (lenOf(d, cid) ? colOf(cid) : ''))
			.sort())
			if (id && !seen.has(id)) (add(id), (dirty = true));
	} else
		for (let i = 0, n = pad ? mc : max(mc, arr?.length ?? 0); i < n; i++)
			add(`c${i + 1}`, colW(arr?.[i]));
	rows.forEach((rid, ri) => {
		const cs = grid[ri]!,
			used = new Map<string, BlockId>(),
			unlab: number[] = [],
			bind = (cid: BlockId, id: string) => (used.set(id, cid), cellCol.set(cid, id)),
			drop = (cid: BlockId) => pad && canon && (rm1(tx, cid), len--);
		let len = cs.length;
		cs.forEach((cid, ci) => {
			const c = colOf(cid),
				prev = c && used.get(c);
			!c
				? unlab.push(ci)
				: seen.has(c) && !prev
					? bind(cid, c)
					: prev && !lenOf(d, prev) && lenOf(d, cid)
						? (bind(cid, c), drop(prev))
						: (!seen.has(c) || !lenOf(d, cid)) && drop(cid);
		});
		for (const ci of unlab) {
			let id: string | undefined = cols[ci]?.id;
			if (!id || used.has(id)) id = cols.find((c) => !used.has(c.id))?.id;
			if (!id) {
				let k = cols.length;
				while (seen.has((id = `c${++k}`)));
				add(id);
				dirty = true;
			}
			const cid = cs[ci]!;
			bind(cid, id);
			tx.patch(cid, { data: { column: id } });
		}
		if (pad)
			cols.forEach(({ id }, ci) => {
				if (!used.has(id))
					tx.insert(rid, clamp0(ci, len++), [mkCell(id, `tc_${h32(rid, id)}_${h32(id, rid)}`)]);
			});
	});
	if (dirty && cols.length) patchCols(tx, tid, cols);
	if (pad) reconcileSpans(tx, tid);
	return [cols, cellCol, grid];
};

/** Read the canonical ordered column definitions (`{ id, width? }[]`) of a table. */
export const tableColumns = (doc: DocView, tableId: BlockId): readonly TableColumn[] => {
	const cols: TableColumn[] = [],
		tbl = blkOf(doc, tableId);
	if (tbl?.type !== TB) return cols;
	const grid = kids(doc, tableId).map((r) => kids(doc, r)),
		mc = max(0, ...grid.map((r) => r.length)),
		arr = isArr(tbl.data.columns) ? tbl.data.columns : null,
		canon = !!arr?.length && arr.every((c) => str((c as TableColumn | null)?.id)),
		seen = new Set<string>(),
		add = (id: string, w?: number) => (seen.add(id), cols.push(w ? { id, width: w } : { id }));
	if (canon) {
		for (const e of arr as TableColumn[]) if (!seen.has(e.id)) add(e.id, colW(e));
		for (const id of grid
			.flat()
			.map((cid) => (lenOf(doc, cid) ? str(blkOf(doc, cid)?.data.column) : ''))
			.sort())
			if (id && !seen.has(id)) add(id);
	} else
		for (let i = 0, n = max(mc, arr?.length ?? 0); i < n; i++) add(`c${i + 1}`, colW(arr?.[i]));
	return cols;
};

/** Ensure a table has canonical `{ id, width? }[]` columns and labelled `tableCell.data.column` entries. */
export const ensureColumnIds = (tx: Tx, tableId: BlockId): readonly TableColumn[] =>
	sync(tx, tableId)[0];

/** Normalize a table in place: remove empty tables, pad ragged rows deterministically, and align `data.columns`. */
export const normalizeTableInTx = (tx: Tx, tableId: BlockId): boolean => {
	const n = tx.ops.length;
	return (sync(tx, tableId, 1), tx.ops.length > n);
};

/** Normalize a table in a single transaction (pad ragged rows, remove empty tables, align column definitions). */
export const normalizeTable = (editor: Editor, tableId: BlockId): boolean =>
	!!editor.transact((tx) => normalizeTableInTx(tx, tableId));

const cellOf = (d: DocView, id: BlockId | null): CellLoc | null => {
	if (typeOf(d, id) !== TC) return null;
	const rid = parOf(d, id!),
		tid = typeOf(d, rid) === TR ? parOf(d, rid!) : null;
	if (typeOf(d, tid) !== TB) return null;
	const rows = kids(d, tid!);
	return [tid!, rid!, id!, rows.indexOf(rid!), kids(d, rid!).indexOf(id!), rows];
};

const activeCell = (ed: Editor) =>
	isRange(ed.selection) ? cellOf(ed.doc, ed.selection.anchor.block) : null;
const visOwner = (d: DocView, id: BlockId): BlockId => {
	const loc = lenOf(d, id) ? null : cellOf(d, id);
	return loc ? ownerOf(spanGrid(d, loc[0]), loc) : id;
};

const tableOfIds = (d: DocView, ids: Iterable<BlockId>, wrap?: 1): [BlockId, BlockId[]] | null => {
	let tid: BlockId | null = null;
	const cells: BlockId[] = [];
	for (const id of ids) {
		const loc = cellOf(d, id);
		if (loc) {
			if (tid && tid !== loc[0]) return null;
			tid = loc[0];
			cells.push(id);
		} else {
			const t = wrap && typeOf(d, id);
			if (t !== TB && t !== TR) return null;
		}
	}
	return tid ? [tid, cells] : null;
};

/** Return the rectangular multi-cell selection if the current blocks selection forms one in a single table. */
export const cellRect = (editor: Editor): CellRect | null => {
	const sel = editor.selection;
	if (!isBlocks(sel) || !sel.ids.length) return null;
	const d = editor.doc,
		set = new Set(sel.ids),
		hit = tableOfIds(d, set);
	if (!hit) return null;
	const [tid] = hit,
		res = spanRect(spanGrid(d, tid), set, 1);
	if (!res) return null;
	const { complete, ids, ...box } = res;
	return complete && ids.length === set.size && ids.every((id) => set.has(id))
		? { tableId: tid, ...box, cellIds: ids }
		: null;
};

const splitTargets = (ed: Editor): { tableId: BlockId; ids: BlockId[] } | null => {
	const r = cellRect(ed),
		loc = r ? null : activeCell(ed),
		tid = r?.tableId ?? loc?.[0];
	if (!tid) return null;
	const g = spanGrid(ed.doc, tid),
		ids = (r ? r.cellIds : [loc![2]]).filter((id) => {
			const sp = g.spans.get(id);
			return !!sp && (sp.cs > 1 || sp.rs > 1);
		});
	return ids.length ? { tableId: tid, ids } : null;
};

/** Return `true` when the active selection is a multi-cell table rectangle that can be merged. */
export const canMergeTableCells = (editor: Editor): boolean =>
	!editor.readonly && (cellRect(editor)?.cellIds.length ?? 0) >= 2;

/** Return `true` when the active cell or cell rectangle contains a spanned cell that can be split. */
export const canSplitTableCell = (editor: Editor): boolean =>
	!editor.readonly && !!splitTargets(editor);

/** Merge the active rectangular cell selection into its top-left cell (joining non-empty runs in one undoable transaction). */
export const mergeTableCells = (editor: Editor): boolean => {
	const rect = !editor.readonly ? cellRect(editor) : null;
	if (!rect || rect.cellIds.length < 2) return false;
	const { tableId, r0, r1, c0, c1 } = rect;
	return !!withTable(editor, tableId, (tx, rows, d) => {
		const [cols] = sync(tx, tableId),
			g = spanGrid(d, tableId),
			anchor = g.owner[r0]?.[c0],
			cs = c1 - c0 + 1,
			rs = r1 - r0 + 1;
		if (!anchor || (cs < 2 && rs < 2)) return false;
		const aLen = lenOf(d, anchor);
		let curLen = aLen;
		for (let r = r0; r <= r1; r++) {
			const rid = rows[r]!;
			for (let c = c0; c <= c1; c++) {
				const cid = g.grid[r]?.[c];
				if (!cid || cid === anchor) continue;
				const n = lenOf(d, cid);
				if (n) {
					if (curLen > 0) (tx.splice(anchor, curLen, 0, '\n'), curLen++);
					tx.insert(rid, kids(d, rid).indexOf(cid) + 1, [mkCell(cols[c]!.id)]);
					tx.merge(cid, anchor);
					curLen += n;
				} else patchSpan(tx, cid);
			}
		}
		patchSpan(tx, anchor, cs, rs);
		selTx(tx, anchor, aLen);
		return true;
	});
};

/** Split the active merged cell (or every merged cell in the selected rectangle) back into 1×1 cells in one undoable transaction. */
export const splitTableCell = (editor: Editor): boolean => {
	const hit = !editor.readonly ? splitTargets(editor) : null;
	return (
		!!hit &&
		!!withTable(editor, hit.tableId, (tx, _, d) => {
			for (const id of hit.ids) patchSpan(tx, id);
			sync(tx, hit.tableId, 1);
			selTx(tx, hit.ids[0]!, lenOf(d, hit.ids[0]!));
			return true;
		})
	);
};

const withTable = <T>(
	ed: Editor,
	tid: BlockId | null,
	fn: (tx: Tx, rows: readonly BlockId[], d: DocView) => T
): T | undefined => {
	inStruct = true;
	try {
		return ed.transact((tx) =>
			typeOf(tx.doc, tid) === TB ? fn(tx, kids(tx.doc, tid!), tx.doc) : undefined
		);
	} finally {
		inStruct = false;
	}
};

/** Insert a `rows × cols` table after the current selection and place the caret in the first cell. */
export const insertTable = (editor: Editor, rows = 3, cols = 3): BlockId | undefined =>
	editor.transact((tx) => {
		const cs = fill(max(1, cols), (i) => ({ id: `c${i + 1}` }));
		const rs = fill(max(1, rows), () => mkRow(cs.map((c) => mkCell(c.id))));
		const tableId = nextId('b');
		const { parent, index } = flowInsertPos(editor, tx, (bt, pt) => {
			const r = pt ? editor.roleOf(pt) : undefined;
			return bt === TC || bt === TR || !!(r?.island || r?.table);
		});
		tx.insert(parent, index, [{ id: tableId, type: TB, data: { columns: cs }, children: rs }]);
		selTx(tx, rs[0]!.children[0]!.id);
		return tableId;
	});

/** Insert a new row matching the table's column count at `index` (defaults to the end). */
export const addTableRow = (
	editor: Editor,
	tableId: BlockId,
	index?: number
): BlockId | undefined =>
	withTable(editor, tableId, (tx, rows) => {
		const cols = sync(tx, tableId)[0],
			at = clamp0(index ?? rows.length, rows.length);
		shiftSpans(tx, tableId, 0, at, 1);
		const row = mkRow((cols.length ? cols : [{ id: 'c1' }]).map((c) => mkCell(c.id)));
		tx.insert(tableId, at, [row]);
		selTx(tx, row.children[0]!.id);
		return row.id;
	});

/** Insert a new column across every row of `tableId` at `index` (defaults to the end). */
export const addTableColumn = (
	editor: Editor,
	tableId: BlockId,
	index?: number
): readonly BlockId[] =>
	withTable(editor, tableId, (tx, rows) => {
		if (!rows.length) return [];
		const [cols, , grid] = sync(tx, tableId),
			at = clamp0(index ?? cols.length, cols.length),
			cid = nextId('c');
		shiftSpans(tx, tableId, 1, at, 1);
		cols.splice(at, 0, { id: cid });
		patchCols(tx, tableId, cols);
		return rows.map((r, ri) => tx.insert(r, clamp0(at, grid![ri]!.length), [mkCell(cid)])[0]!);
	}) ?? [];

const focusFb = (tx: Tx, fb: BlockId, bad: (own: BlockId) => boolean) => {
	const own = visOwner(tx.doc, fb);
	selTx(tx, bad(own) ? fb : own);
};

/** Delete a table row (or the whole table if it is the last remaining row). */
export const deleteTableRow = (editor: Editor, rowId: BlockId): boolean => {
	const tid = parOf(editor.doc, rowId);
	return !!withTable(editor, tid, (tx, rows, d) => {
		const i = rows.indexOf(rowId),
			fb = rows[i + 1] ?? rows[i - 1];
		if (i < 0) return false;
		if (fb) shiftSpans(tx, tid!, 0, i, -1);
		rm1(tx, fb ? rowId : tid!);
		if (fb && activeCell(editor)?.[1] === rowId) {
			const fc = kids(d, fb)[0];
			if (fc) focusFb(tx, fc, (own) => parOf(d, own) === rowId);
		}
		return true;
	});
};

/** Delete column `colIndex` from every row of `tableId` (or remove the table if it is the last column). */
export const deleteTableColumn = (editor: Editor, tableId: BlockId, colIndex: number): boolean =>
	!!withTable(editor, tableId, (tx) => {
		const [cols, cellCol, grid] = sync(tx, tableId);
		if (!grid!.length || !cols[colIndex]) return false;
		if (cols.length < 2) return (rm1(tx, tableId), true);
		shiftSpans(tx, tableId, 1, colIndex, -1, cols, cellCol);
		const cid = cols.splice(colIndex, 1)[0]!.id,
			sb = activeCell(editor)?.[2];
		let fb: BlockId | undefined;
		for (const cs of grid!)
			cs.forEach((c, i) => {
				if (cellCol.get(c) === cid) (rm1(tx, c), sb === c && (fb = cs[i + 1] ?? cs[i - 1]));
			});
		patchCols(tx, tableId, cols);
		if (fb) focusFb(tx, fb, (own) => cellCol.get(own) === cid);
		return true;
	});

/** Move row `fromIndex` to pre-removal slot `toIndex` within `tableId`. */
export const moveTableRow = (editor: Editor, tableId: BlockId, from: number, to: number): boolean =>
	!!withTable(editor, tableId, (tx, rows, d) => {
		const slot = clamp0(to, rows.length);
		return (
			!!rows[from] &&
			slot !== from &&
			slot !== from + 1 &&
			!crossesSpan(d, tableId, 0, from, slot) &&
			(tx.move([rows[from]!], tableId, slot), true)
		);
	});

/** Move column `fromIndex` to pre-removal slot `toIndex` across every row of `tableId`. */
export const moveTableColumn = (
	editor: Editor,
	tableId: BlockId,
	from: number,
	to: number
): boolean =>
	!!withTable(editor, tableId, (tx, rows, d) => {
		const [cols, cellCol, grid] = sync(tx, tableId);
		const slot = clamp0(to, cols.length);
		if (
			!rows.length ||
			!cols[from] ||
			slot === from ||
			slot === from + 1 ||
			crossesSpan(d, tableId, 1, from, slot)
		)
			return false;
		const mid = cols[from]!.id;
		const at = clamp0(slot > from ? slot - 1 : slot, cols.length - 1);
		cols.splice(at, 0, cols.splice(from, 1)[0]!);
		patchCols(tx, tableId, cols);
		rows.forEach((r, ri) => {
			const cs = grid![ri]!;
			const idx = cs.findIndex((c) => cellCol.get(c) === mid);
			const t = clamp0(at, cs.length - 1);
			if (idx >= 0 && cs.length > 1 && idx !== t)
				tx.move([cs[idx]!], r, clamp0(t > idx ? t + 1 : t, cs.length));
		});
		return true;
	});

/** Set explicit pixel widths for a table's columns in a single atomic undo step (`data.columns`). */
export const setTableColumnWidths = (
	editor: Editor,
	tableId: BlockId,
	widths: readonly number[]
): boolean =>
	!!withTable(editor, tableId, (tx) => {
		const [cols] = sync(tx, tableId);
		const n = max(cols.length, widths.length);
		return (
			n > 0 &&
			(patchCols(
				tx,
				tableId,
				fill(n, (i) => ({
					id: cols[i]?.id ?? `c${i + 1}`,
					width: clampW(widths[i] ?? cols[i]?.width)
				}))
			),
			true)
		);
	});

/** Table plugin: registers `table`, `tableRow`, and `tableCell` blocks plus navigation, normalization, rectangular cell selection, and column resizing. */
export const tablePlugin =
	(options?: TablePluginOptions): Plugin =>
	(pluginEditor) => {
		ensureShellDelete(pluginEditor);
		const d = pluginEditor.doc;
		let lastCell: BlockId | null = null;
		let rs: readonly [BlockId, BlockId] | null = null;
		const clean = new Set<BlockId>();

		const act = () => activeCell(pluginEditor),
			cOf = (id: BlockId | null) => cellOf(d, id),
			rectCells = () => cellRect(pluginEditor)?.cellIds,
			rectEnds = (ids: readonly BlockId[]) =>
				rs && ids.includes(rs[0]) && ids.includes(rs[1]) ? rs : ([ids[0]!, ids.at(-1)!] as const),
			go = (id: BlockId, end?: boolean | number) => (
				pluginEditor.setSelection(caret(id, end ? lenOf(d, id) : 0)),
				true
			);

		const selRect = (a: BlockId, f: BlockId): boolean => {
			const la = cOf(a),
				lf = cOf(f);
			if (!la || lf?.[0] !== la[0]) return false;
			const g = spanGrid(d, la[0]),
				ids = spanRect(g, [ownerOf(g, la), ownerOf(g, lf)], 1)?.ids;
			return (
				!!ids?.length && ((rs = [a, f]), pluginEditor.setSelection(blocksSelection(ids)), true)
			);
		};

		const fixCaret = (s: Selection) => {
			const a = isRange(s) ? s.anchor.block : null;
			if (typeOf(d, a) !== TC) return;
			const own = visOwner(d, a!),
				f = (s as Extract<Selection, { kind: 'range' }>).focus.block;
			own !== a || visOwner(d, f) !== f ? go(own) : (lastCell = a);
		};
		const offSel = pluginEditor.onSelection((s) => {
			fixCaret(s);
			if (!isBlocks(s)) rs = null;
		});
		const offChg = pluginEditor.onChange((c) => {
			if (!c.local || c.history || c.orderChanged.size || c.removed.size) clean.clear();
			else for (const id of c.dirty) clean.delete(id);
			fixCaret(pluginEditor.selection);
		});

		registerTableClipboard(pluginEditor, {
			paste(_, tx, blockId, rawSpecs, isComplex) {
				const ids = rectCells(),
					cid = ids ? ids[0]! : blockId,
					ctx = cOf(cid);
				if (!ctx) return false;
				const cloneAll = (pt: string | null = null) =>
					rawSpecs.map((s) => cloneSpec(pluginEditor, s, pt));
				const pRows =
					rawSpecs.length === 1 && rawSpecs[0]!.type === TB
						? (cloneAll()[0]!.children ?? []).map((r) => r.children ?? []).filter((c) => c.length)
						: [];
				if (pRows.length) {
					const [tableId, , , r0, c0, rows] = ctx;
					const [cols, , grid] = sync(tx, tableId);
					const pW = max(...pRows.map((r) => r.length)),
						pEnd = r0 + pRows.length,
						need = max(cols.length, c0 + pW);
					for (const [id, sp] of spanGrid(d, tableId).spans)
						if (sp.r < pEnd && sp.r + sp.rs > r0 && sp.c < c0 + pW && sp.c + sp.cs > c0)
							patchSpan(tx, id);
					if (cols.length < need) {
						while (cols.length < need) cols.push({ id: nextId('c') });
						patchCols(tx, tableId, cols);
					}
					let lastId!: BlockId;
					for (let ri = 0; ri < max(rows.length, pEnd); ri++) {
						const pCells = pRows[ri - r0] ?? [],
							rid = rows[ri],
							cur = grid![ri] ?? [],
							len = cur.length,
							added = fill(max(0, need - len), (k) => {
								const i = len + k,
									pc = pCells[i - c0];
								return mkCell(cols[i]!.id, undefined, pc?.runs, spanData(...rawSpan(pc?.data)));
							});
						if (added.length)
							tx.insert(rid ?? tableId, rid ? len : ri, rid ? added : [mkRow(added)]);
						pCells.forEach((pc, c) => {
							const cell = cur[c0 + c];
							if (cell) {
								wipeCell(tx, cell);
								spliceRuns(tx, cell, 0, pc.runs);
								patchSpan(tx, cell, ...rawSpan(pc.data));
							}
						});
						if (ri === pEnd - 1) {
							const lc = c0 + pCells.length - 1;
							lastId = cur[lc] ?? added[lc - len]!.id;
						}
					}
					const vis = visOwner(d, lastId);
					return (selTx(tx, vis, lenOf(d, vis)), true);
				}
				if (ids) {
					const flat = flattenRuns({ type: TB, children: cloneAll() });
					if (!isComplex || flat.length) {
						for (const id of ids) wipeCell(tx, id);
						return (selTx(tx, cid, spliceRuns(tx, cid, 0, flat)), true);
					}
				}
				const pos = isComplex ? d.positionOf(ctx[0]) : null;
				if (!pos) return false;
				selectTail(
					pluginEditor,
					tx,
					tx.insert(pos.parent, pos.index + 1, cloneAll(typeOf(d, pos.parent) || null)).at(-1)
				);
				return true;
			},
			serialize(_, ids, sliceId) {
				const isBlk = isBlocks(pluginEditor.selection),
					hit = tableOfIds(d, ids, 1);
				if (!hit || hit[1].length < 2 - +isBlk) return null;
				const [tid, cellIds] = hit,
					g = spanGrid(d, tid),
					b = spanRect(g, cellIds);
				if (!b) return null;
				const { r0, r1, c0, c1 } = b,
					idSet = new Set(cellIds),
					plainRows: string[] = [],
					htmlRows: string[] = [],
					fragRows: BlockSpec[] = [],
					emitted = new Set<BlockId>();
				for (let r = r0; r <= r1; r++) {
					const pr: string[] = [],
						hr: string[] = [],
						fr: BlockSpec[] = [];
					for (let c = c0; c <= c1; c++) {
						const own = g.owner[r]?.[c];
						if (!own || !idSet.has(own)) continue;
						if (emitted.has(own)) {
							pr.push('');
							fr.push({ type: TC });
							continue;
						}
						emitted.add(own);
						const sp = g.spans.get(own)!,
							cs = min(sp.cs - (c - sp.c), c1 - c + 1),
							rs = min(sp.rs - (r - sp.r), r1 - r + 1),
							sl = sliceId(own);
						pr.push(/["\t\n]/.test(sl.plain) ? `"${sl.plain.replace(/"/g, '""')}"` : sl.plain);
						hr.push(
							`<td${cs > 1 ? ` colspan="${cs}"` : ''}${rs > 1 ? ` rowspan="${rs}"` : ''}>${sl.html}</td>`
						);
						fr.push({ type: TC, data: spanData(cs, rs), runs: blkOf(d, own)!.runs });
					}
					if (fr.length) {
						plainRows.push(pr.join('\t'));
						htmlRows.push(`<tr>${hr.join('')}</tr>`);
						fragRows.push({ type: TR, children: fr });
					}
				}
				return {
					plain: plainRows.join('\n'),
					html: `<${TB}>${htmlRows.join('')}</${TB}>`,
					...(isBlk && { fragment: JSON.stringify([{ type: TB, children: fragRows }]) })
				};
			}
		});

		const tableMenu = (_: Editor, tid: BlockId): readonly BlockMenuAction[] => {
			const blk = blkOf(d, tid);
			if (blk?.type !== TB) return [];
			const rows = kids(d, tid),
				hit = [act(), cOf(lastCell)].find((x) => x?.[0] === tid),
				rIdx = hit ? hit[3] : rows.length - 1,
				rowId = rows[rIdx],
				out: BlockMenuAction[] = [],
				push = (
					k: keyof typeof tableMenuLabels,
					run: BlockMenuAction['run'],
					icon?: string,
					checked?: boolean
				) => {
					const id = `${TB}.${k.replace(/[A-Z]/g, '-$&').toLowerCase()}`;
					out.push({ id, label: tableMenuLabels[k], icon: icon || id, run, checked });
				},
				add = (row: number, at: number) => () =>
					row
						? !!addTableRow(pluginEditor, tid, at)
						: !!addTableColumn(pluginEditor, tid, at).length,
				patch = (resetW?: boolean | number, data?: Record<string, unknown>) =>
					!!withTable(
						pluginEditor,
						tid,
						(tx) => (
							tx.patch(tid, {
								data: resetW
									? { ...data, columns: sync(tx, tid)[0].map(({ id }) => ({ id })) }
									: data!
							}),
							true
						)
					);
			if (rowId) {
				const cIdx = hit ? hit[4] : max(0, kids(d, rowId).length - 1),
					A = 'action.',
					AD = `${A}delete`;
				push('insertRowAbove', add(1, rIdx), `${A}up`);
				push('insertRowBelow', add(1, rIdx + 1), `${A}down`);
				push('insertColumnLeft', add(0, cIdx), `${TB}.left`);
				push('insertColumnRight', add(0, cIdx + 1), `${TB}.right`);
				push('deleteRow', () => deleteTableRow(pluginEditor, rowId), AD);
				push('deleteColumn', () => deleteTableColumn(pluginEditor, tid, cIdx), AD);
				if (!pluginEditor.readonly) {
					const cr = cellRect(pluginEditor);
					if (cr?.tableId === tid && cr.cellIds.length > 1) push('mergeCells', mergeTableCells);
					if (splitTargets(pluginEditor)?.tableId === tid) push('splitCell', splitTableCell);
				}
				push('distributeColumns', () => patch(1));
			}
			for (const k of 'headerRow headerColumn fullWidth'.split(' ') as (
				| 'headerRow'
				| 'headerColumn'
				| 'fullWidth'
			)[]) {
				const fw = k === 'fullWidth',
					onV = fw ? blk.data[k] !== false : !!blk.data[k];
				push(k, () => patch(fw, { [k]: !onV }), '', onV);
			}
			return out;
		};

		const nav =
			(dr: -1 | 0 | 1, dc: -1 | 0 | 1, extend: boolean | number = 1) =>
			(_: Editor, ev?: KeyboardEvent): boolean => {
				const ids = rectCells();
				if (ids) {
					const dir = dr + dc > 0;
					if (!extend) return go(ids.at(dir ? -1 : 0)!, dir);
					const [a, f] = rectEnds(ids),
						lf = cOf(f)!,
						g = spanGrid(d, lf[0]),
						sf = spanOf(g, lf);
					if (!sf) return false;
					const tr = clamp0(stepAxis(sf.r, sf.rs, dr), g.grid.length - 1),
						tc = clamp0(stepAxis(sf.c, sf.cs, dc), g.cols - 1);
					return selRect(a, g.owner[tr]?.[tc] ?? f);
				}
				const s = pluginEditor.selection;
				if ((!dr && !dc) || !isRange(s) || (!extend && !isCollapsed(s))) return false;
				const p = extend ? s.focus : s.anchor,
					loc = cOf(p.block);
				if (!loc) return false;
				const [tid, , cid] = loc,
					g = spanGrid(d, tid),
					sp = spanOf(g, loc);
				if (!sp || (!dr && !extend && !g.hasSpans)) return false;
				if (dr) {
					if (
						!extend &&
						!isOnVisualEdge(hostOf(ev?.target) || undefined, cid, d.textOf(cid), p.offset, dr)
					)
						return false;
				} else if (dc < 0 ? p.offset > 0 : p.offset < lenOf(d, cid)) return false;
				const t =
					g.owner[stepAxis(sp.r, sp.rs, dr)]?.[stepAxis(sp.c, sp.cs, dc)] ??
					(!dr && !extend ? [...g.spans.keys()][[...g.spans.keys()].indexOf(cid) + dc] : undefined);
				if (!t)
					return (
						(!!dr || !extend) &&
						(exitContainerVertical(
							pluginEditor,
							d.order(),
							tid,
							d.indexOf(tid),
							(dr || dc) as -1 | 1,
							!!extend,
							s.anchor
						),
						true)
					);
				return !extend ? go(t, dr < 0 || dc < 0) : selRect(s.anchor.block, t) || selRect(cid, t);
			};

		const edge = (end?: number) => () => {
			const s = pluginEditor.selection,
				p = isRange(s) && isCollapsed(s) ? s.anchor : null;
			return rectCells()
				? deleteBackward(pluginEditor)
				: !!p && typeOf(d, p.block) === TC && (end ? p.offset >= lenOf(d, p.block) : !p.offset);
		};

		const stepCell = (dir: -1 | 1) => () => {
			const ids = rectCells(),
				c = ids ? cOf(ids.at(dir > 0 ? -1 : 0)!) : act();
			if (!c) return false;
			const g = spanGrid(d, c[0]),
				cells = [...g.spans.keys()],
				next = cells[cells.indexOf(ownerOf(g, c)) + dir];
			return (
				next ? go(next) : dir > 0 ? addTableRow(pluginEditor, c[0]) : ids && go(ids[0]!),
				true
			);
		};

		const keymap: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean> = {
			enter: () => {
				const ids = rectCells();
				return ids ? go(ids[0]!, 1) : !!act() && insertText(pluginEditor, '\n');
			},
			escape: nav(0, 0, 0),
			'mod+d': () => {
				const c = act();
				return !!c && !!duplicateBlocks(pluginEditor, [c[0]]).length;
			},
			'mod+enter': () => {
				const c = act(),
					p = c && d.positionOf(c[0]);
				return (
					!!p &&
					!!pluginEditor.transact((tx) =>
						insertDefaultInTx(pluginEditor, tx, p.parent, p.index + 1)
					)
				);
			},
			backspace: edge(),
			delete: edge(1),
			tab: stepCell(1),
			'shift+tab': stepCell(-1)
		};
		'up down left right'.split(' ').forEach((k, i) => {
			const v = (i % 2 ? 1 : -1) as -1 | 1,
				dr = (i < 2 ? v : 0) as -1 | 0 | 1,
				dc = (i < 2 ? 0 : v) as -1 | 0 | 1;
			keymap[`arrow${k}`] = nav(dr, dc, 0);
			keymap[`shift+arrow${k}`] = nav(dr, dc);
		});

		return {
			onDestroy: () => (offSel(), offChg()),
			onBeforeCommit(tx) {
				const ops = tx.ops,
					ids = !inStruct && !UNTRACKED_ORIGIN.test(tx.origin as string) && rectCells();
				if (
					ids &&
					ops.some((o) => o.op === 'remove' && o.ids.length && o.ids.every((i) => ids.includes(i)))
				) {
					let ins: BlockId | undefined, sp: Extract<Op, { op: 'splice' }> | undefined;
					for (const o of ops.splice(0))
						o.op === 'insert'
							? (ins = o.blocks[0]?.id)
							: o.op === 'splice' && o.block === ins && (sp = o);
					ids.forEach((c) => wipeCell(tx, c));
					const a = ids[0]!;
					if (sp) tx.splice(a, 0, 0, sp.ins, sp.marks);
					sp || ins
						? selTx(tx, a, sp ? ((sp.ins as string).length ?? 1) : 0)
						: tx.select(blocksSelection(ids));
				} else if (ops.some((o) => o.op !== 'splice' && o.op !== 'format')) clean.clear();
			},
			normalize:
				options?.normalize === false
					? undefined
					: (tx, touched) => {
							const seen = new Set(clean);
							for (const id of touched)
								for (let cur = id; cur; cur = parOf(d, cur))
									if (typeOf(d, cur) === TB) {
										if (!seen.has(cur)) {
											seen.add(cur);
											const n = tx.ops.length;
											sync(tx, cur, 1);
											if (tx.ops.length === n) clean.add(cur);
										}
										break;
									}
						},
			blocks: {
				[TB]: {
					tag: DIV,
					role: { container: true, table: true },
					defaultChild: TR,
					menu: tableMenu,
					blockAttrs: ({ data: dt }) => ({
						[DT]: '',
						[`${DT}-header-row`]: dt.headerRow ? 'true' : null,
						[`${DT}-header-column`]: dt.headerColumn ? 'true' : null,
						[`${DT}-full-width`]: `${dt.fullWidth !== false}`
					}),
					mount: (host, { block, childrenSlot }) => {
						const doc = host.ownerDocument,
							tid = block.id,
							scrollWrap = addEl(host, DIV, {
								class: 'v9-table-scroll',
								[`${DT}-scroll`]: '',
								style: 'position:relative'
							});
						attr(childrenSlot, `${DT}-grid`, '');
						let lastSig = '';
						const dragOffs: (() => void)[] = [],
							stopDrag = () => flushFns(dragOffs),
							clrSel = (cancel?: number) => {
								doc.getSelection()?.removeAllRanges();
								const h = cancel != null && hostOf(host);
								if (h) (cancel && h.dispatchEvent(new Event(PC)), h.focus({ preventScroll: true }));
							},
							cellIdOf = (t: EventTarget | null) => {
								const el = !closest(t, `[${CONTROL_ATTR}]`) && closest(t, CELL_SEL);
								return el && childrenSlot.contains(el) ? ga(el, BLOCK_ATTR) : null;
							},
							offSlot = bindEvents(childrenSlot, [
								[
									'mousedown',
									((e: MouseEvent) => {
										if (!e.button && e.shiftKey && cellRect(pluginEditor)?.tableId === tid)
											stopEv(e);
									}) as EventListener
								],
								[
									`${PE}down`,
									((e: PointerEvent) => {
										const start = !e.button ? cellIdOf(e.target) : null;
										if (!start) return;
										if (e.shiftKey) {
											const ids = rectCells(),
												active = ids ? rectEnds(ids)[0] : act()?.[2];
											if (active && active !== start && selRect(active, start))
												(stopEv(e), clrSel(0));
											return;
										}
										stopDrag();
										let dragged = 0,
											last = start;
										const onDoc = (name: string, fn: EventListener) =>
											on(doc, name, fn, dragOffs, true as unknown as AddEventListenerOptions);
										onDoc(`${PE}move`, ((me: PointerEvent) => {
											const h = cellIdOf(
												doc.elementFromPoint?.(me.clientX, me.clientY) ?? me.target
											);
											if (h && h !== last)
												((dragged = 1),
													(last = h),
													me.preventDefault(),
													clrSel(),
													selRect(start, h));
										}) as EventListener);
										onDoc(`${PE}up`, ((ue: PointerEvent) => {
											stopDrag();
											if (dragged) (ue.stopPropagation(), clrSel(1));
										}) as EventListener);
										onDoc(PC, stopDrag);
									}) as EventListener
								]
							]);

						let hadSpans = false,
							blocked = false,
							covIds = new Set<BlockId>();
						const ancSpan = new Map<BlockId, number>(),
							encSpan = (cs: number, rs: number) => (cs - 1) * 1e5 + rs - 1,
							rawKey = (id: BlockId) => encSpan(...rawSpan(blkOf(d, id)?.data)),
							applyW = (ws: number[] | null, nCols: number) => {
								const st = childrenSlot.style;
								st.width = ws ? `${sumNums(ws)}px` : '';
								st.gridTemplateColumns = ws
									? ws.map((w) => `${w}px`).join(' ')
									: `repeat(${nCols},minmax(0,1fr))`;
							},
							applySpans = (g: SpanGrid) => {
								const prev = hadSpans;
								hadSpans = g.hasSpans;
								covIds = g.covered;
								ancSpan.clear();
								blocked = false;
								for (const [cid, sp] of g.spans) {
									const k = rawKey(cid);
									if (k) ancSpan.set(cid, k);
									if (k !== encSpan(sp.cs, sp.rs)) blocked = true;
								}
								if (!prev && !hadSpans) return;
								const gridPos = (p: number, s: number) => `${p + 1}/span ${s}`,
									sa = (v?: number) => (v! > 1 ? `${v}` : null);
								for (const el of childrenSlot.querySelectorAll<HTMLElement>(CELL_SEL)) {
									const cid = ga(el, BLOCK_ATTR);
									if (!cid) continue;
									const cov = covIds.has(cid),
										sp = g.spans.get(cid),
										ca = cov ? 'true' : null,
										st = el.style,
										has = sp && hadSpans;
									applyAttrs(el, {
										[`${DT}-covered`]: ca,
										'aria-hidden': ca,
										contenteditable: cov ? 'false' : null,
										[`${DT}-colspan`]: sa(sp?.cs),
										[`${DT}-rowspan`]: sa(sp?.rs)
									});
									st.gridColumn = has ? gridPos(sp.c, sp.cs) : '';
									st.gridRow = has ? gridPos(sp.r, sp.rs) : '';
								}
							};

						const rh = createResizeLayer(
							'v9-table-resize-layer',
							childrenSlot,
							pluginEditor,
							(c) => {
								const oc = c.orderChanged;
								if (
									c.dirty.has(tid) ||
									(oc.size && (oc.has(tid) || kids(d, tid).some((r) => oc.has(r))))
								)
									return true;
								for (const id of c.dirty) {
									const rid = parOf(d, id);
									if (
										rid &&
										parOf(d, rid) === tid &&
										(covIds.has(id) ||
											(blocked && !lenOf(d, id)) ||
											rawKey(id) !== (ancSpan.get(id) ?? 0))
									)
										return true;
								}
								return false;
							},
							(force, clearHandles, resizeLayer, _cleanups, addHandle) => {
								const cur = blkOf(d, tid);
								if (!cur) return;
								const reset = (s = '') => (clearHandles(), void (lastSig = s)),
									g = spanGrid(d, tid),
									n = g.cols;
								if (!n) return reset();
								const { columns: raw, fullWidth } = cur.data,
									arr = isArr(raw) && raw.some(colW) ? raw : null,
									fixedWs =
										arr || fullWidth === false ? fill(n, (i) => clampW(colW(arr?.[i]))) : null;
								if (force) (applyW(fixedWs, n), applySpans(g));
								if ((resizeLayer.hidden = pluginEditor.readonly)) return reset('ro');
								const gr = rect(childrenSlot),
									gh = rnd(gr.height);
								if (gh <= 0) return;
								const parsed = (styleOf(childrenSlot)?.gridTemplateColumns ?? '')
									.split(/\s+/)
									.map(parseFloat)
									.filter(colW);
								const tw = parsed.length === n ? parsed : (fixedWs ?? fill(n, () => gr.width / n));
								const maxX = max(0, rnd(gr.width) - 5);
								let acc = 0;
								const xs = tw.map((w) => min(rnd((acc += w)), maxX));
								const sig = `${gh}|${xs}`;
								if (!force && sig === lastSig) return;
								reset(sig);
								xs.forEach((x, i) => {
									const el = addHandle(
										{
											[`${DT}-resize`]: `${i}`,
											'aria-label': tableMenuLabels.resize,
											style: `left:${x}px;height:${gh}px`
										},
										(e) => {
											const sw = tw.map(clampW),
												atFull =
													Math.abs(sumNums(sw) - (scrollWrap.clientWidth || gr.width || 600)) <= 4;
											let latest = sw;
											return {
												onMove: (me) => {
													const nx = [...sw],
														w0 = sw[i]!,
														nw = (nx[i] = clampW(w0 + me.clientX - e.clientX));
													if (atFull && sw[i + 1]) nx[i + 1] = max(60, sw[i + 1]! - nw + w0);
													applyW((latest = nx), n);
													el.style.left = `${sumNums(nx.slice(0, i + 1))}px`;
												},
												onEnd: (commit) =>
													commit && latest !== sw
														? withTable(pluginEditor, tid, (tx) =>
																patchCols(
																	tx,
																	tid,
																	sync(tx, tid)[0].map((c, j) =>
																		latest[j] ? { id: c.id, width: latest[j] } : c
																	)
																)
															)
														: rh.run(true)
											};
										}
									);
								});
							},
							() => (stopDrag(), offSlot())
						);
						scrollWrap.append(childrenSlot, rh.layer);
						return rh.lifecycle;
					}
				},
				[TR]: {
					tag: DIV,
					role: { container: true },
					defaultChild: TC,
					blockAttrs: tagAttr('row')
				},
				[TC]: {
					tag: DIV,
					role: { island: true },
					blockAttrs: tagAttr('cell')
				}
			},
			keymap
		};
	};
