import {
	blockOf as blkOf,
	blockLength as lenOf,
	parentOfBlock as parOf,
	childrenOf as kids,
	selectionOf,
	roleFor
} from '../core/access.js';
import { isReadonly } from '../core/editor.js';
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
import {
	blocksSelection,
	caret,
	isBlocks,
	isCaret,
	isRange,
	rangeSelection,
	point
} from '../core/selection.js';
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
import { isArr, max, min, newMap, newSet } from '../utils/collections.js';
import { prevent, closest, styleOf } from '../utils/dom.js';
import { resolveTableSpans, spanNum } from '../utils/tableSpan.js';
import {
	BLOCK_ATTR,
	domEndpoints,
	CONTROL_ATTR,
	bindEvents,
	edAttr,
	ga,
	prefixRange
} from '../view/domSelection.js';
import { exitContainerVertical, visualEdge } from '../view/navigation.js';
import { applyAttrs } from '../view/render.js';
import {
	controlText,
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

const { abs, round: rnd } = Math;
const SR = 'spanRows';
const SC = 'spanCols';
const DIRS = ['up', 'down', 'left', 'right'] as const;
const colId = (i: number) => `c${i + 1}`;
const dataOf = (d: DocView, id: BlockId) => blkOf(d, id)?.data;
const colOf = (d: DocView, id: BlockId) => str(dataOf(d, id)?.column);
const patchData = (tx: Tx, id: BlockId, data: Record<string, unknown>) => tx.patch(id, { data });
const fill = <T>(n: number, fn: (i: number) => T): T[] =>
	Array.from({ length: n }, (_, i) => fn(i));
const maxLen = (rs: readonly (readonly unknown[])[]) => rs.reduce((n, r) => max(n, r.length), 0);
const gridOf = (d: DocView, rows: readonly BlockId[]) => rows.map((r) => kids(d, r));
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
	id: BlockId = nextId(),
	runs?: readonly ContentRun[],
	extra?: Record<string, unknown>
): BlockSpec & { readonly id: BlockId } => ({
	id,
	type: TC,
	data: { column: col, ...extra },
	...(runs?.length && { runs })
});
const mkRow = (children: (BlockSpec & { readonly id: BlockId })[]) => ({
	id: nextId(),
	type: TR,
	children
});
const patchCols = (tx: Tx, tid: BlockId, columns: readonly TableColumn[]) =>
	patchData(tx, tid, { columns: [...columns] });
const rm1 = (tx: Tx, id: BlockId) => tx.remove([id], false);
const tagAttr = (k: string) => () => ({ role: k, [`${DT}-${k}`]: '' });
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
const spanGrid = (d: DocView, tid: BlockId, grid = gridOf(d, kids(d, tid))) => ({
	grid,
	...resolveTableSpans(
		grid,
		(id) => rawSpan(dataOf(d, id)),
		(id) => !lenOf(d, id)
	)
});
type SpanGrid = ReturnType<typeof spanGrid>;
const ownerOf = (g: SpanGrid, loc: CellLoc) => g.owner[loc[3]]?.[loc[4]] ?? loc[2];
const stepSpan = (g: SpanGrid, id: BlockId, dir: number) => {
	const ks = [...g.spans.keys()];
	return ks[ks.indexOf(id) + dir];
};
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
			if (expand || !g.covered.has(id)) return null;
			continue;
		}
		grow(sp);
	}
	if (r1 < 0) return null;
	let seen: Set<BlockId> | undefined,
		complete = false;
	for (let grew = expand; grew; ) {
		grew = undefined;
		seen = newSet();
		complete = true;
		for (let r = r0; r <= r1; r++)
			for (let c = c0; c <= c1; c++) {
				const own = g.owner[r]?.[c];
				if (own) {
					seen.add(own);
					if (grow(g.spans.get(own)!)) grew = 1;
				} else complete = false;
			}
	}
	return { r0, r1, c0, c1, ids: seen ? [...seen] : [], complete };
};
const spanArr = (d: DocView, id: BlockId, k: 'spanRows' | 'spanCols') => {
	const v = dataOf(d, id)?.[k];
	return isArr(v) ? (v as string[]) : null;
};
const effCol = (d: DocView, cid: BlockId, ok: Set<string>) => {
	const c = colOf(d, cid),
		sc = c && !ok.has(c) && spanArr(d, cid, SC);
	return (sc && sc.find((x) => ok.has(x))) || c;
};
const patchSpan = (
	tx: Tx,
	id: BlockId,
	cs = 1,
	rs = 1,
	meta?: readonly [readonly BlockId[], readonly string[]] | null
) => {
	const cur = dataOf(tx.doc, id),
		data: Record<string, unknown> = {},
		set = (k: string, v: unknown) => cur?.[k] !== v && (data[k] = v);
	set('colspan', cs > 1 ? cs : undefined);
	set('rowspan', rs > 1 ? rs : undefined);
	if (meta !== undefined) (set(SR, meta?.[0]), set(SC, meta?.[1]));
	if (hasKeys(data)) patchData(tx, id, data);
};
const moveSlot = (
	d: DocView,
	tid: BlockId,
	col: 0 | 1,
	arr: readonly unknown[],
	from: number,
	to: number
): number => {
	const slot = clamp0(to, arr.length);
	if (!arr[from] || slot === from || slot === from + 1) return -1;
	for (const sp of spanGrid(d, tid).spans.values()) {
		const pos = col ? sp.c : sp.r,
			sz = col ? sp.cs : sp.rs;
		if (sz > 1 && ((from >= pos && from < pos + sz) || (slot > pos && slot < pos + sz))) return -1;
	}
	return slot;
};
const shiftSpans = (
	tx: Tx,
	tid: BlockId,
	col: 0 | 1,
	at: number,
	mode: -1 | 1,
	cols?: readonly TableColumn[],
	cellCol?: Map<BlockId, string>,
	addedId?: string
): void => {
	const d = tx.doc,
		{ hasSpans, spans, grid } = spanGrid(d, tid);
	if (!hasSpans) return;
	const rows = kids(d, tid),
		colIds = (cols ?? tableColumns(d, tid)).map((c) => c.id);
	for (const [id, sp] of spans) {
		const pos = col ? sp.c : sp.r,
			sz = col ? sp.cs : sp.rs;
		if (pos >= at || pos + sz <= at) {
			if (mode > 0 || pos !== at || sz < 2) continue;
			const nb = col ? grid[sp.r]?.[at + 1] : grid[at + 1]?.[sp.c];
			if (!nb) continue;
			// The covered slot survives the deletion. A disconnected peer
			// may already have split the span and edited its empty cell.
			tx.merge(nb, id);
			if (col) {
				const nc = colIds[at + 1];
				if (nc) (patchData(tx, id, { column: nc }), cellCol?.set(id, nc));
			} else {
				const nr = rows[at + 1]!;
				tx.move([id], nr, kids(d, nr).indexOf(nb));
			}
		}
		const sr0 = spanArr(d, id, SR),
			sc0 = spanArr(d, id, SC);
		let meta: readonly [readonly BlockId[], readonly string[]] | undefined;
		if (mode > 0 || !sr0 || !sc0) {
			const sr = sr0 ? [...sr0] : rows.slice(sp.r, sp.r + sp.rs),
				sc = sc0 ? [...sc0] : colIds.slice(sp.c, sp.c + sp.cs);
			if (addedId) {
				const list = col ? sc : sr,
					i = list.indexOf((col ? colIds : rows)[at]!);
				list.splice(i >= 0 ? i : list.length, 0, addedId);
			}
			meta = [sr, sc];
		}
		patchSpan(tx, id, sp.cs + (col ? mode : 0), sp.rs + (col ? 0 : mode), meta);
	}
};
const readCols = (d: DocView, tid: BlockId, pad?: 1) => {
	const cols: TableColumn[] = [],
		seen = newSet<string>(),
		tbl = blkOf(d, tid);
	if (tbl?.type !== TB) return null;
	const rows = kids(d, tid),
		grid = gridOf(d, rows),
		mc = maxLen(grid),
		// Concurrent undo/redo can leave a null array entry without a cell.
		// Keep the surviving column identities instead of renumbering them.
		raw = isArr(tbl.data.columns) ? tbl.data.columns : null,
		arr = raw && raw.length > mc && raw.includes(null) ? raw.filter((c) => c !== null) : raw,
		canon = !!arr?.length && arr.every((c) => str((c as TableColumn | null)?.id)),
		add = (id: string, w?: number) => (seen.add(id), cols.push(w ? { id, width: w } : { id }));
	let dirty = !canon || raw !== arr;
	if (canon) {
		for (const e of arr as TableColumn[]) seen.has(e.id) ? (dirty = true) : add(e.id, colW(e));
		for (const id of grid
			.flat()
			.map((cid) => (lenOf(d, cid) ? effCol(d, cid, seen) : ''))
			.sort())
			if (id && !seen.has(id)) (add(id), (dirty = true));
	} else
		for (let i = 0, n = pad ? mc : max(mc, arr?.length ?? 0); i < n; i++)
			add(colId(i), colW(arr?.[i]));
	return [cols, seen, rows, grid, mc, arr, canon, dirty, add] as [
		TableColumn[],
		Set<string>,
		BlockId[],
		BlockId[][],
		number,
		unknown[] | null,
		boolean,
		boolean,
		typeof add
	];
};
const sync = (
	tx: Tx,
	tid: BlockId,
	pad?: 1
): [TableColumn[], Map<BlockId, string>, (readonly BlockId[])[]?] => {
	const d = tx.doc,
		cellCol = newMap<BlockId, string>(),
		r = readCols(d, tid, pad);
	if (!r) return [[], cellCol];
	let [cols, seen, rows, grid, mc, arr, canon, dirty, add] = r;
	if (pad && !mc) return (rm1(tx, tid), [[], cellCol]);
	let normGrid: (readonly BlockId[])[] | undefined;
	if (
		!(
			pad &&
			!canon &&
			(!arr || arr.length === mc) &&
			grid.every((cs) => cs.length === mc && !cs.some((id) => colOf(d, id)))
		)
	) {
		const crdt = !!(d as { isCrdt?: boolean }).isCrdt,
			score = (cid: BlockId) => {
				const dt = dataOf(d, cid),
					[c, rs] = rawSpan(dt);
				return (lenOf(d, cid) ? 2 : 0) + (c > 1 || rs > 1 || isArr(dt?.[SR]) ? 1 : 0);
			};
		normGrid = rows.map((rid, ri) => {
			const cs = grid[ri]!,
				used = newMap<string, BlockId>(),
				unlab: number[] = [],
				bind = (cid: BlockId, id: string) => (used.set(id, cid), cellCol.set(cid, id)),
				drop = (cid: BlockId) => pad && canon && (rm1(tx, cid), len--);
			let len = cs.length;
			cs.forEach((cid, ci) => {
				const raw = colOf(d, cid),
					c = effCol(d, cid, seen),
					prev = c && used.get(c);
				if (c && c !== raw) patchData(tx, cid, { column: c });
				if (!c) unlab.push(ci);
				else if (!seen.has(c)) drop(cid);
				else if (!prev) bind(cid, c);
				else if (score(cid) > score(prev)) (bind(cid, c), !crdt && drop(prev));
				else if (!crdt && !lenOf(d, cid)) drop(cid);
			});
			for (const ci of unlab) {
				let id: string | undefined = cols[ci]?.id;
				if (!id || used.has(id)) id = cols.find((c) => !used.has(c.id))?.id;
				if (!id) {
					let k = cols.length;
					while (seen.has((id = colId(k++))));
					add(id);
					dirty = true;
				}
				const cid = cs[ci]!;
				bind(cid, id);
				patchData(tx, cid, { column: id });
			}
			if (pad)
				cols.forEach(({ id }, ci) => {
					if (!used.has(id)) {
						const cid = `tc_${h32(rid, id)}_${h32(id, rid)}`;
						used.set(id, cid);
						tx.insert(rid, clamp0(ci, len++), [mkCell(id, cid)]);
					}
				});
			return cols.map((c) => used.get(c.id)).filter((id): id is BlockId => !!id);
		});
		if (dirty && cols.length) patchCols(tx, tid, cols);
	}
	if (pad) {
		const g = spanGrid(d, tid, normGrid);
		for (const cid of g.grid.flat()) {
			const sp = g.spans.get(cid);
			patchSpan(tx, cid, sp?.cs, sp?.rs);
		}
	}
	return [cols, cellCol, grid];
};

/** Read the canonical ordered column definitions (`{ id, width? }[]`) of a table. */
export const tableColumns = (doc: DocView, tableId: BlockId): readonly TableColumn[] =>
	readCols(doc, tableId)?.[0] ?? [];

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

/** Return the rectangular multi-cell selection if the current blocks selection forms one in a single table. */
export const cellRect = (editor: Editor): CellRect | null => {
	const sel = selectionOf(editor);
	if (!isBlocks(sel)) return null;
	const d = editor.doc,
		tid = cellOf(d, sel.ids[0]!)?.[0];
	if (!tid) return null;
	// The resolved grid validates every id. Avoid scanning sibling lists for each cell.
	const set = newSet(sel.ids),
		res = spanRect(spanGrid(d, tid), set, 1);
	if (!res) return null;
	const { complete, ids, ...box } = res;
	return complete && ids.length === set.size ? { tableId: tid, ...box, cellIds: ids } : null;
};

const mergeRect = (ed: Editor) => {
	const r = !isReadonly(ed) ? cellRect(ed) : null;
	return r && r.cellIds.length > 1 ? r : null;
};

const splitTargets = (ed: Editor): readonly [BlockId, BlockId[]] | null => {
	if (isReadonly(ed)) return null;
	const r = cellRect(ed),
		loc = r ? null : activeCell(ed),
		tid = r?.tableId ?? loc?.[0];
	if (!tid) return null;
	const g = spanGrid(ed.doc, tid),
		ids = (r ? r.cellIds : [loc![2]]).filter((id) => {
			const sp = g.spans.get(id);
			return !!sp && (sp.cs > 1 || sp.rs > 1);
		});
	return ids.length ? [tid, ids] : null;
};

/** Return `true` when the active selection is a multi-cell table rectangle that can be merged. */
export const canMergeTableCells = (editor: Editor): boolean => !!mergeRect(editor);

/** Return `true` when the active cell or cell rectangle contains a spanned cell that can be split. */
export const canSplitTableCell = (editor: Editor): boolean => !!splitTargets(editor);

/** Merge the active rectangular cell selection into its top-left cell (joining non-empty runs in one undoable transaction). */
export const mergeTableCells = (editor: Editor): boolean => {
	const rect = mergeRect(editor);
	if (!rect) return false;
	const { tableId, r0, r1, c0, c1 } = rect;
	return !!withTable(editor, tableId, (tx, rows, d) => {
		const [cols, , rawGrid] = sync(tx, tableId),
			{ owner, grid } = spanGrid(d, tableId, rawGrid),
			anchor = owner[r0]?.[c0];
		if (!anchor) return false;
		const aLen = lenOf(d, anchor);
		let hasText = aLen > 0;
		for (let r = r0; r <= r1; r++) {
			const rid = rows[r]!;
			for (let c = c0; c <= c1; c++) {
				const cid = grid[r]?.[c];
				if (!cid || cid === anchor) continue;
				patchSpan(tx, cid);
				if (lenOf(d, cid)) {
					tx.insert(rid, kids(d, rid).indexOf(cid) + 1, [mkCell(cols[c]!.id, nextId('tp'))]);
					if (hasText) tx.splice(cid, 0, 0, '\n');
					tx.merge(cid, anchor);
					hasText = true;
				}
			}
		}
		patchSpan(tx, anchor, c1 - c0 + 1, r1 - r0 + 1, [
			rows.slice(r0, r1 + 1),
			cols.slice(c0, c1 + 1).map((c) => c.id)
		]);
		selTx(tx, anchor, aLen);
		return true;
	});
};

/** Split the active merged cell (or every merged cell in the selected rectangle) back into 1×1 cells in one undoable transaction. */
export const splitTableCell = (editor: Editor): boolean => {
	const hit = splitTargets(editor);
	return (
		!!hit &&
		!!withTable(editor, hit[0], (tx, _, d) => {
			// Keep the original footprint for a concurrent promotion onto a deleted row or column.
			for (const id of hit[1]) patchSpan(tx, id);
			sync(tx, hit[0], 1);
			const first = hit[1][0]!;
			selTx(tx, first, lenOf(d, first));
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
		const cs = fill(max(1, cols), (i) => ({ id: colId(i) }));
		const rs = fill(max(1, rows), () => mkRow(cs.map((c) => mkCell(c.id))));
		const tableId = nextId();
		const { parent, index } = flowInsertPos(editor, tx, (bt, pt) => {
			const r = pt ? roleFor(editor, pt) : undefined;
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
			at = clamp0(index ?? rows.length, rows.length),
			row = mkRow((cols.length ? cols : [{ id: 'c1' }]).map((c) => mkCell(c.id)));
		shiftSpans(tx, tableId, 0, at, 1, cols, undefined, row.id);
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
		shiftSpans(tx, tableId, 1, at, 1, cols, undefined, cid);
		cols.splice(at, 0, { id: cid });
		patchCols(tx, tableId, cols);
		return rows.map((r, ri) => tx.insert(r, clamp0(at, grid![ri]!.length), [mkCell(cid)])[0]!);
	}) ?? [];

const focusFb = (tx: Tx, fb: BlockId | undefined, bad: (own: BlockId) => boolean) => {
	if (!fb) return;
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
		if (fb && activeCell(editor)?.[1] === rowId)
			focusFb(tx, kids(d, fb)[0], (own) => parOf(d, own) === rowId);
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
		focusFb(tx, fb, (own) => cellCol.get(own) === cid);
		return true;
	});

/** Move row `fromIndex` to pre-removal slot `toIndex` within `tableId`. */
export const moveTableRow = (editor: Editor, tableId: BlockId, from: number, to: number): boolean =>
	!!withTable(editor, tableId, (tx, rows, d) => {
		const slot = moveSlot(d, tableId, 0, rows, from, to);
		return slot >= 0 && (tx.move([rows[from]!], tableId, slot), true);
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
		const slot = rows.length ? moveSlot(d, tableId, 1, cols, from, to) : -1;
		if (slot < 0) return false;
		const mid = cols[from]!.id,
			at = slot > from ? slot - 1 : slot;
		cols.splice(at, 0, cols.splice(from, 1)[0]!);
		patchCols(tx, tableId, cols);
		rows.forEach((r, ri) => {
			const cs = grid![ri]!,
				idx = cs.findIndex((c) => cellCol.get(c) === mid),
				t = clamp0(at, cs.length - 1);
			if (idx >= 0 && cs.length > 1 && idx !== t) tx.move([cs[idx]!], r, t > idx ? t + 1 : t);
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
					id: cols[i]?.id ?? colId(i),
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
		const clean = newSet<BlockId>();

		const act = () => activeCell(pluginEditor),
			cOf = (id: BlockId | null) => cellOf(d, id),
			box = () => cellRect(pluginEditor),
			rectCells = () => box()?.cellIds,
			rectEnds = (ids: readonly BlockId[]) =>
				rs && ids.includes(rs[0]) && ids.includes(rs[1]) ? rs : ([ids[0]!, ids.at(-1)!] as const),
			sel = () => selectionOf(pluginEditor),
			setSel = (s: Selection) => pluginEditor.setSelection(s),
			go = (id: BlockId, end?: boolean | number) => (
				setSel(caret(id, end ? lenOf(d, id) : 0)),
				true
			);

		const selRect = (a: BlockId, f: BlockId): boolean => {
			const la = cOf(a),
				lf = cOf(f);
			if (!la || lf?.[0] !== la[0]) return false;
			const g = spanGrid(d, la[0]),
				ids = spanRect(g, [ownerOf(g, la), ownerOf(g, lf)], 1)?.ids;
			return !!ids?.length && ((rs = [a, f]), setSel(blocksSelection(ids)), true);
		};

		const fixCaret = (s: Selection) => {
			if (!isRange(s)) return;
			const a = s.anchor.block,
				f = s.focus.block,
				oa = visOwner(d, a),
				of = f === a ? oa : visOwner(d, f);
			if (oa !== a || of !== f)
				setSel(
					rangeSelection(oa !== a ? point(oa, 0) : s.anchor, of !== f ? point(of, 0) : s.focus)
				);
			else if (typeOf(d, a) === TC) lastCell = a;
		};
		const offSel = pluginEditor.onSelection((s) => {
			fixCaret(s);
			if (!isBlocks(s)) rs = null;
		});
		const offChg = pluginEditor.onChange((c) => {
			if (!c.local || c.history || c.orderChanged.size || c.removed.size) clean.clear();
			else for (const id of c.dirty) clean.delete(id);
			fixCaret(sel());
		});

		registerTableClipboard(pluginEditor, {
			parsePlain(text) {
				const tabs = text.includes('\t');
				if (!tabs && !/[\r\n]/.test(text)) return;
				const b = box();
				if (!b) return;
				const { tableId, r0, r1, c0, c1 } = b,
					column = c0 === c1 ? r1 - r0 : 0;
				if (!column && !tabs) return;
				// Read spreadsheet fields before Markdown or line splitting can alter their contents.
				const rows: BlockSpec[] = [];
				let cells: BlockSpec[] = [];
				let width = 0,
					fields = 0;
				const field = /(?:"((?:[^"]|"")*)"|([^\t\r\n]*))(\t|\r\n?|\n|$)/y;
				for (;;) {
					const [, quoted, raw, sep] = field.exec(text)!;
					const value = quoted?.replace(/""/g, '"') ?? raw!;
					cells.push({ type: TC, runs: value ? [{ text: value }] : [] });
					if (sep === '\t') continue;

					width = max(width, cells.length);
					fields += cells.length;
					rows.push({ type: TR, children: cells });
					if (!sep || (field.lastIndex === text.length && (tabs || rows.length !== column))) break;
					cells = [];
				}
				if (tabs || rows.length === column + 1) {
					// Limit the rectangular expansion including the existing grid.
					// A sparse sheet past the import budget remains literal text.
					const h = kids(d, tableId).length,
						w = tableColumns(d, tableId).length;
					if (max(h, r0 + rows.length) * max(w, c0 + width) - h * w > max(1e4, fields))
						return [{ type: pluginEditor.defaultBlockType, runs: [{ text }] }];
					return [{ type: TB, children: rows }];
				}
			},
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
					const pW = maxLen(pRows),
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
				const cellIds = ids.filter((id) => {
					const t = typeOf(d, id);
					return t !== TB && t !== TR;
				});
				const isBlk = isBlocks(sel());
				if (cellIds.length < (isBlk ? 1 : 2)) return null;
				const loc = cOf(cellIds[0]!);
				if (!loc) return null;
				const g = spanGrid(d, loc[0]),
					b = spanRect(g, cellIds);
				if (!b) return null;
				const { r0, r1, c0, c1 } = b,
					idSet = newSet(cellIds),
					plainRows: string[] = [],
					fragRows: BlockSpec[] = [],
					emitted = newSet<BlockId>();
				let html = '';
				for (let r = r0; r <= r1; r++) {
					const pr: string[] = [],
						fr: BlockSpec[] = [];
					let hr = '';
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
							cs = min(sp.c + sp.cs, c1 + 1) - c,
							rs = min(sp.r + sp.rs, r1 + 1) - r,
							sl = sliceId(own),
							pt = sl.plain;
						pr.push(
							(r0 < r1 || c0 < c1) && /["\t\n\r]/.test(pt) ? `"${pt.replace(/"/g, '""')}"` : pt
						);
						hr += `<td${cs > 1 ? ` colspan="${cs}"` : ''}${rs > 1 ? ` rowspan="${rs}"` : ''}>${sl.html}</td>`;
						fr.push({ type: TC, data: spanData(cs, rs), runs: blkOf(d, own)!.runs });
					}
					if (fr.length) {
						plainRows.push(pr.join('\t'));
						html += `<tr>${hr}</tr>`;
						fragRows.push({ type: TR, children: fr });
					}
				}
				return {
					plain: plainRows.join('\n'),
					html: `<${TB}>${html}</${TB}>`,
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
				patch = (resetW?: boolean | number, data?: Record<string, unknown>) =>
					!!withTable(
						pluginEditor,
						tid,
						(tx) => (
							patchData(
								tx,
								tid,
								resetW ? { ...data, columns: sync(tx, tid)[0].map(({ id }) => ({ id })) } : data!
							),
							true
						)
					);
			if (rowId) {
				const cIdx = hit ? hit[4] : max(0, kids(d, rowId).length - 1),
					AD = 'action.delete';
				['RowAbove', 'RowBelow', 'ColumnLeft', 'ColumnRight'].forEach((name, i) => {
					const isRow = i < 2;
					push(
						`insert${name}` as keyof typeof tableMenuLabels,
						() =>
							isRow
								? !!addTableRow(pluginEditor, tid, rIdx + (i & 1))
								: !!addTableColumn(pluginEditor, tid, cIdx + (i & 1)).length,
						`${isRow ? 'action' : TB}.${DIRS[i]}`
					);
				});
				push('deleteRow', () => deleteTableRow(pluginEditor, rowId), AD);
				push('deleteColumn', () => deleteTableColumn(pluginEditor, tid, cIdx), AD);
				if (mergeRect(pluginEditor)?.tableId === tid) push('mergeCells', mergeTableCells);
				if (splitTargets(pluginEditor)?.[0] === tid) push('splitCell', splitTableCell);
				push('distributeColumns', () => patch(1));
			}
			for (const k of ['headerRow', 'headerColumn', 'fullWidth'] as const) {
				const fw = k === 'fullWidth',
					onV = fw ? blk.data[k] !== false : !!blk.data[k];
				push(k, () => patch(fw, { [k]: !onV }), '', onV);
			}
			return out;
		};

		const nav =
			(dr: -1 | 0 | 1, dc: -1 | 0 | 1, extend: boolean | number = 1) =>
			(_: Editor, ev?: KeyboardEvent): boolean => {
				const ids = rectCells(),
					s = sel(),
					dir = (dr || dc) as -1 | 0 | 1;
				if (ids && !extend) return go(ids.at(dir > 0 ? -1 : 0)!, dir > 0);
				const ends = ids && rectEnds(ids),
					p = (extend ? isRange : isCaret)(s) ? s.focus : null,
					loc = ends ? cOf(ends[1]) : dir && p ? cOf(p.block) : null;
				if (!loc) return false;
				const [tid, , cid] = loc,
					g = spanGrid(d, tid),
					sp = g.spans.get(ownerOf(g, loc));
				if (!sp) return false;
				const nr = stepAxis(sp.r, sp.rs, dr),
					nc = stepAxis(sp.c, sp.cs, dc);
				if (ends)
					return selRect(
						ends[0],
						g.owner[clamp0(nr, g.grid.length - 1)]?.[clamp0(nc, g.cols - 1)] ?? ends[1]
					);
				if (!dr && !extend && !g.hasSpans) return false;
				if (dr && !extend) {
					const host = hostOf(ev?.target) || undefined;
					const edge = visualEdge(host, cid, d.textOf(cid), p!.offset, dr);
					if (edge !== true) {
						// WebKit can display a downstream caret while moving Up
						// from the preceding line. Stay in this cell at the seam.
						if (!edge) return false;
						const ep = domEndpoints(host!);
						if (!ep?.[2]) return false;
						const lines = prefixRange(edge, ep[2], ep[3]).getClientRects();
						// Inline marks can give one visual line several boxes.
						const first = lines[0];
						return (
							!!first && lines[lines.length - 1]!.top - first.top < first.height / 2 && go(cid)
						);
					}
				} else if (!dr && (dc < 0 ? p!.offset > 0 : p!.offset < lenOf(d, cid))) return false;
				const t = g.owner[nr]?.[nc] ?? (!dr && !extend ? stepSpan(g, cid, dc) : undefined),
					anc = (s as Extract<Selection, { kind: 'range' }>).anchor;
				if (!t)
					return (
						(!!dr || !extend) &&
						(exitContainerVertical(
							pluginEditor,
							d.order(),
							tid,
							d.indexOf(tid),
							dir as -1 | 1,
							!!extend,
							anc
						),
						true)
					);
				return !extend ? go(t, dir < 0) : selRect(anc.block, t) || selRect(cid, t);
			};

		const edge = (end?: number) => () => {
			const s = sel(),
				p = isCaret(s) ? s.anchor : null;
			return rectCells()
				? deleteBackward(pluginEditor)
				: !!p && typeOf(d, p.block) === TC && (end ? p.offset >= lenOf(d, p.block) : !p.offset);
		};

		const stepCell = (dir: -1 | 1) => () => {
			const ids = rectCells(),
				c = ids ? cOf(ids.at(dir > 0 ? -1 : 0)!) : act();
			if (!c) return false;
			const g = spanGrid(d, c[0]),
				next = stepSpan(g, ownerOf(g, c), dir);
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
		DIRS.forEach((k, i) => {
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
							const seen = newSet(clean);
							for (const id of touched)
								for (let cur = id; cur && !seen.has(cur); cur = parOf(d, cur))
									if (typeOf(d, cur) === TB) {
										seen.add(cur);
										if (!normalizeTableInTx(tx, cur)) clean.add(cur);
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
						applyAttrs(childrenSlot, { [`${DT}-grid`]: '', role: 'table' });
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
							offSlot = bindEvents(childrenSlot, {
								mousedown: ((e: MouseEvent) => {
									if (!e.button && e.shiftKey && box()?.tableId === tid) stopEv(e);
								}) as EventListener,
								[`${PE}down`]: ((e: PointerEvent) => {
									const start = !e.button && e.pointerType !== 'touch' ? cellIdOf(e.target) : null;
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
										const h = cellIdOf(doc.elementFromPoint?.(me.clientX, me.clientY) ?? me.target);
										if (h && h !== last)
											((dragged = 1), (last = h), prevent(me), clrSel(), selRect(start, h));
									}) as EventListener);
									onDoc(`${PE}up`, ((ue: PointerEvent) => {
										stopDrag();
										if (dragged) (ue.stopPropagation(), clrSel(1));
									}) as EventListener);
									onDoc(PC, stopDrag);
								}) as EventListener
							});

						let hadSpans = false,
							blocked = false,
							covIds = newSet<BlockId>();
						const ancSpan = newMap<BlockId, number>(),
							encSpan = (cs: number, rs: number) => (cs - 1) * 1e5 + rs - 1,
							rawKey = (id: BlockId) => encSpan(...rawSpan(dataOf(d, id))),
							applyW = (ws: number[] | null, nCols: number) => {
								const st = childrenSlot.style;
								st.width = ws ? `${sumNums(ws)}px` : '';
								st.gridTemplateColumns = ws
									? ws.map((w) => `${w}px`).join(' ')
									: `repeat(${nCols},minmax(0,1fr))`;
							};

						const rh = createResizeLayer(
							'v9-table-resize-layer',
							childrenSlot,
							pluginEditor,
							({ dirty, orderChanged: oc }) => {
								if (
									dirty.has(tid) ||
									(oc.size && (oc.has(tid) || kids(d, tid).some((r) => oc.has(r))))
								)
									return true;
								for (const id of dirty) {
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
									{ cols: n, hasSpans, covered, spans } = spanGrid(d, tid);
								if (!n) return reset();
								const { columns: raw, fullWidth } = cur.data,
									arr = isArr(raw) && raw.some(colW) ? raw : null,
									fixedWs =
										arr || fullWidth === false ? fill(n, (i) => clampW(colW(arr?.[i]))) : null;
								if (force) {
									applyW(fixedWs, n);
									const prev = hadSpans;
									hadSpans = hasSpans;
									covIds = covered;
									ancSpan.clear();
									blocked = false;
									for (const [cid, sp] of spans) {
										const k = rawKey(cid);
										if (k) ancSpan.set(cid, k);
										if (k !== encSpan(sp.cs, sp.rs)) blocked = true;
									}
									if (prev || hadSpans) {
										const gridPos = (p?: number, s?: number) =>
												hadSpans && s ? `${p! + 1}/span ${s}` : '',
											sa = (v?: number) => (v! > 1 ? `${v}` : null);
										for (const el of childrenSlot.querySelectorAll<HTMLElement>(CELL_SEL)) {
											const cid = ga(el, BLOCK_ATTR);
											if (!cid) continue;
											const cov = covIds.has(cid),
												sp = spans.get(cid),
												cs = sa(sp?.cs),
												rs = sa(sp?.rs),
												ca = cov ? 'true' : null,
												st = el.style;
											applyAttrs(el, {
												[`${DT}-covered`]: ca,
												'aria-hidden': ca,
												'aria-colspan': cs,
												'aria-rowspan': rs,
												contenteditable: cov ? 'false' : null,
												[`${DT}-colspan`]: cs,
												[`${DT}-rowspan`]: rs
											});
											st.gridColumn = gridPos(sp?.c, sp?.cs);
											st.gridRow = gridPos(sp?.r, sp?.rs);
										}
									}
								}
								if ((resizeLayer.hidden = isReadonly(pluginEditor))) return reset('ro');
								const gr = rect(childrenSlot),
									gw = gr.width,
									gh = rnd(gr.height);
								if (gh <= 0) return;
								const parsed = (styleOf(childrenSlot)?.gridTemplateColumns ?? '')
									.split(/\s+/)
									.map(parseFloat)
									.filter(colW);
								const tw = parsed.length === n ? parsed : (fixedWs ?? fill(n, () => gw / n));
								const maxX = max(0, rnd(gw) - 5);
								let acc = 0;
								const xs = tw.map((w) => min(rnd((acc += w)), maxX));
								const sig = `${gh}|${xs}`;
								if (!force && sig === lastSig) return;
								reset(sig);
								xs.forEach((x, i) => {
									const el = addHandle(
										{
											[`${DT}-resize`]: `${i}`,
											'aria-label': controlText(pluginEditor, tableMenuLabels.resize),
											style: `left:${x}px;height:${gh}px`
										},
										(e) => {
											const sw = tw.map(clampW),
												atFull = abs(sumNums(sw) - (scrollWrap.clientWidth || gw || 600)) <= 4;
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
