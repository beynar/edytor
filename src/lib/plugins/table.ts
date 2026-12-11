import { duplicateBlocks } from '../commands/blocks.js';
import {
	cloneSpec,
	flattenRuns,
	registerTableClipboard,
	selectTail,
	spliceRuns
} from '../commands/clipboard.js';
import { insertDefaultInTx, insertText } from '../commands/text.js';
import { clamp0, nextId, runsLen, str } from '../core/local.js';
import { blocksSelection, caret, isBlocks, isCollapsed, isRange } from '../core/selection.js';
import type {
	BlockId,
	BlockMenuAction,
	BlockSpec,
	ContentRun,
	DocView,
	Editor,
	Plugin,
	Tx
} from '../core/types.js';
import { tableMenuLabels } from '../labels.js';
import { closest } from '../utils/dom.js';
import { exitContainerVertical, isOnVisualEdge } from '../view/navigation.js';
import {
	createResizeLayer,
	domEl,
	flowInsertPos,
	flushFns,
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
const DE = 'data-edytor';
const DT = `${DE}-${TB}`;
const HOST_SEL = `[${DE}]`;
const ROW_SEL = `[${DE}-type="${TR}"]`;
const CELL_SEL = `[${DE}-type="${TC}"]`;
const DIV = 'div';
const PC = 'pointercancel';

const { max, min, round: rnd } = Math;
const isArr = Array.isArray;
const fill = <T>(n: number, fn: (i: number) => T): T[] =>
	Array.from({ length: n }, (_, i) => fn(i));
const clampW = (v: unknown) => max(60, rnd(Number(v) || 120));
const colW = (e: unknown): number | undefined => {
	const v = typeof e === 'number' ? e : (e as TableColumn | null)?.width;
	return Number.isFinite(v) && (v as number) > 0 ? (v as number) : undefined;
};
const typeOf = (d: DocView, id: BlockId | null | undefined) => (id ? d.block(id)?.type : '');
const h32 = (a: string, b: string) => {
	let h = 0x811c9dc5;
	for (const c of `${a}\0${b}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
	return (h >>> 0).toString(36);
};
const mkCell = (
	col: string,
	id: BlockId = nextId('b'),
	runs?: readonly ContentRun[]
): BlockSpec & { readonly id: BlockId } => ({
	id,
	type: TC,
	data: { column: col },
	...(runs?.length ? { runs } : {})
});
const mkRow = (children: (BlockSpec & { readonly id: BlockId })[]) => ({
	id: nextId('b'),
	type: TR,
	children
});
const patchCols = (tx: Tx, tid: BlockId, columns: readonly TableColumn[]) =>
	tx.patch(tid, { data: { columns } });
const rm1 = (tx: Tx, id: BlockId) => tx.remove([id], false);
const selTx = (tx: Tx, id: BlockId, off = 0) => tx.select(caret(id, off));
const wipeCell = (tx: Tx, id: BlockId) => {
	const n = tx.doc.lengthOf(id);
	if (n) tx.splice(id, 0, n);
};
const go = (ed: Editor, id: BlockId, end?: boolean | number) => (
	ed.setSelection(caret(id, end ? ed.doc.lengthOf(id) : 0)),
	true
);

const sync = (
	tx: Tx,
	tid: BlockId,
	mode: 0 | 1 | 2 | 3 = 1
): [TableColumn[], Map<BlockId, string>, boolean, (readonly BlockId[])[]?, number?] => {
	const d = tx.doc;
	const cellCol = new Map<BlockId, string>();
	const tbl = d.block(tid);
	if (tbl?.type !== TB) return [[], cellCol, false];
	const rows = d.children(tid);
	const grid = rows.map((r) => d.children(r));
	const mc = max(0, ...grid.map((r) => r.length));
	const pad = mode === 3;
	if (pad && !mc) return (rm1(tx, tid), [[], cellCol, true]);
	const raw = tbl.data.columns;
	const colOf = (id: BlockId) => str(d.block(id)?.data.column);
	const arr = isArr(raw) ? raw : null;
	const canon = !!arr?.length && arr.every((c) => str((c as TableColumn | null)?.id));
	if (
		pad &&
		!canon &&
		(!arr || arr.length === mc) &&
		grid.every((cs) => cs.length === mc && !cs.some(colOf))
	)
		return [[], cellCol, false];
	const cols: TableColumn[] = [];
	const seen = new Set<string>();
	const add = (id: string, w?: number) => (seen.add(id), cols.push(w ? { id, width: w } : { id }));
	let dirty = !canon;
	if (canon) {
		for (const e of arr as TableColumn[]) seen.has(e.id) ? (dirty = true) : add(e.id, colW(e));
		for (const id of grid
			.flat()
			.map((cid) => (d.lengthOf(cid) ? colOf(cid) : ''))
			.sort())
			if (id && !seen.has(id)) (add(id), (dirty = true));
	} else {
		for (let i = 0, n = pad ? mc : max(mc, arr?.length ?? 0); i < n; i++)
			add(`c${i + 1}`, colW(arr?.[i]));
	}
	if (!mode) return [cols, cellCol, false];
	let changed = false;
	rows.forEach((rid, ri) => {
		const cs = grid[ri]!;
		const used = new Set<string>();
		const unlab: number[] = [];
		let len = cs.length;
		cs.forEach((cid, ci) => {
			const c = colOf(cid);
			if (c && seen.has(c)) (used.add(c), cellCol.set(cid, c));
			else if (c && pad && canon) (rm1(tx, cid), len--, (changed = true));
			else if (!c) unlab.push(ci);
		});
		for (const ci of unlab) {
			let id: string | undefined = cols[ci]?.id;
			if (!id || used.has(id)) id = cols.find((c) => !used.has(c.id))?.id;
			if (!id) {
				let k = cols.length;
				do id = `c${++k}`;
				while (seen.has(id));
				add(id);
				dirty = true;
			}
			const cid = cs[ci]!;
			used.add(id);
			cellCol.set(cid, id);
			tx.patch(cid, { data: { column: id } });
			changed = true;
		}
		if (pad)
			cols.forEach((col, ci) => {
				if (!used.has(col.id)) {
					tx.insert(rid, clamp0(ci, len++), [
						mkCell(col.id, `tc_${h32(rid, col.id)}_${h32(col.id, rid)}`)
					]);
					changed = true;
				}
			});
	});
	if (mode > 1 && dirty && cols.length) (patchCols(tx, tid, cols), (changed = true));
	return [cols, cellCol, changed, grid, mc];
};

/** Read the canonical ordered column definitions (`{ id, width? }[]`) of a table. */
export const tableColumns = (doc: DocView, tableId: BlockId): readonly TableColumn[] =>
	sync({ doc } as Tx, tableId, 0)[0];

/** Ensure a table has canonical `{ id, width? }[]` columns and labelled `tableCell.data.column` entries. */
export const ensureColumnIds = (tx: Tx, tableId: BlockId): readonly TableColumn[] =>
	sync(tx, tableId, 2)[0];

/** Normalize a table in place: remove empty tables, pad ragged rows deterministically, and align `data.columns`. */
export const normalizeTableInTx = (tx: Tx, tableId: BlockId): boolean => sync(tx, tableId, 3)[2];

/** Normalize a table in a single transaction (pad ragged rows, remove empty tables, align column definitions). */
export const normalizeTable = (editor: Editor, tableId: BlockId): boolean =>
	!!editor.transact((tx) => normalizeTableInTx(tx, tableId));

const cellOf = (d: DocView, id: BlockId | null): CellLoc | null => {
	if (typeOf(d, id) !== TC) return null;
	const rid = d.parentOf(id!);
	const tid = typeOf(d, rid) === TR ? d.parentOf(rid!) : null;
	if (typeOf(d, tid) !== TB) return null;
	const rows = d.children(tid!);
	return [tid!, rid!, id!, rows.indexOf(rid!), d.children(rid!).indexOf(id!), rows];
};

const activeCell = (ed: Editor) =>
	isRange(ed.selection) ? cellOf(ed.doc, ed.selection.anchor.block) : null;

const rectIds = (d: DocView, tid: BlockId, r0: number, r1: number, c0: number, c1: number) =>
	d
		.children(tid)
		.slice(min(r0, r1), max(r0, r1) + 1)
		.flatMap((r) => d.children(r).slice(min(c0, c1), max(c0, c1) + 1));

/** Return the rectangular multi-cell selection if the current blocks selection forms one in a single table. */
export const cellRect = (editor: Editor): CellRect | null => {
	const sel = editor.selection;
	if (!isBlocks(sel) || !sel.ids.length) return null;
	const d = editor.doc,
		set = new Set(sel.ids);
	let tid: BlockId | null = null,
		r0 = 1e9,
		r1 = -1,
		c0 = 1e9,
		c1 = -1;
	for (const id of set) {
		const loc = cellOf(d, id);
		if (!loc || (tid && tid !== loc[0])) return null;
		tid = loc[0];
		r0 = min(r0, loc[3]);
		r1 = max(r1, loc[3]);
		c0 = min(c0, loc[4]);
		c1 = max(c1, loc[4]);
	}
	const cellIds = rectIds(d, tid!, r0, r1, c0, c1),
		n = cellIds.length;
	return n === set.size && n === (r1 - r0 + 1) * (c1 - c0 + 1)
		? { tableId: tid!, r0, r1, c0, c1, cellIds }
		: null;
};

const withTable = <T>(
	ed: Editor,
	tid: BlockId,
	fn: (tx: Tx, rows: readonly BlockId[]) => T
): T | undefined =>
	ed.transact((tx) => (typeOf(tx.doc, tid) === TB ? fn(tx, tx.doc.children(tid)) : undefined));

/** Insert a `rows × cols` table after the current selection and place the caret in the first cell. */
export const insertTable = (editor: Editor, rows = 3, cols = 3): BlockId | undefined =>
	editor.transact((tx) => {
		const cs = fill(max(1, cols), (i) => ({ id: `c${i + 1}` }));
		const rs = fill(max(1, rows), () => mkRow(cs.map((c) => mkCell(c.id))));
		const tableId = nextId('b');
		const { parent, index } = flowInsertPos(
			editor,
			tx,
			(bt, pt) =>
				bt === TC ||
				bt === TR ||
				(!!pt && !!(editor.roleOf(pt)?.island || editor.roleOf(pt)?.table))
		);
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
		const cols = ensureColumnIds(tx, tableId);
		const row = mkRow((cols.length ? cols : [{ id: 'c1' }]).map((c) => mkCell(c.id)));
		tx.insert(tableId, clamp0(index ?? rows.length, rows.length), [row]);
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
		const [cols, , , grid] = sync(tx, tableId);
		const at = clamp0(index ?? cols.length, cols.length);
		const cid = nextId('c');
		cols.splice(at, 0, { id: cid });
		patchCols(tx, tableId, cols);
		return rows.map((r, ri) => {
			const c = mkCell(cid);
			tx.insert(r, clamp0(at, grid![ri]!.length), [c]);
			return c.id;
		});
	}) ?? [];

/** Delete a table row (or the whole table if it is the last remaining row). */
export const deleteTableRow = (editor: Editor, rowId: BlockId): boolean =>
	!!editor.transact((tx) => {
		const d = tx.doc;
		if (typeOf(d, rowId) !== TR) return false;
		const tid = d.parentOf(rowId),
			rows = typeOf(d, tid) === TB ? d.children(tid!) : [],
			i = rows.indexOf(rowId),
			fb = rows[i + 1] ?? rows[i - 1];
		rm1(tx, rows.length === 1 ? tid! : rowId);
		const fc = fb && activeCell(editor)?.[1] === rowId && d.children(fb)[0];
		if (fc) selTx(tx, fc);
		return true;
	});

/** Delete column `colIndex` from every row of `tableId` (or remove the table if it is the last column). */
export const deleteTableColumn = (editor: Editor, tableId: BlockId, colIndex: number): boolean =>
	!!withTable(editor, tableId, (tx) => {
		const [cols, cellCol, , grid] = sync(tx, tableId);
		if (!grid!.length || !cols[colIndex]) return false;
		if (cols.length < 2) return (rm1(tx, tableId), true);
		const cid = cols.splice(colIndex, 1)[0]!.id;
		let fb: BlockId | undefined;
		const sb = activeCell(editor)?.[2];
		for (const cs of grid!)
			cs.forEach((c, i) => {
				if (cellCol.get(c) === cid) {
					rm1(tx, c);
					if (sb === c) fb = cs[i + 1] ?? cs[i - 1];
				}
			});
		patchCols(tx, tableId, cols);
		if (fb) selTx(tx, fb);
		return true;
	});

/** Move row `fromIndex` to pre-removal slot `toIndex` within `tableId`. */
export const moveTableRow = (editor: Editor, tableId: BlockId, from: number, to: number): boolean =>
	!!withTable(editor, tableId, (tx, rows) => {
		const slot = clamp0(to, rows.length);
		return (
			!!rows[from] &&
			slot !== from &&
			slot !== from + 1 &&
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
	!!withTable(editor, tableId, (tx, rows) => {
		const [cols, cellCol, , grid] = sync(tx, tableId);
		const slot = clamp0(to, cols.length);
		if (!rows.length || !cols[from] || slot === from || slot === from + 1) return false;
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
		let lastCell: BlockId | null = null;
		let rs: readonly [BlockId, BlockId] | null = null;

		const rectCells = (ed: Editor) => cellRect(ed)?.cellIds;
		const rectEnds = (ids: readonly BlockId[]) =>
			rs && ids.includes(rs[0]) && ids.includes(rs[1]) ? rs : ([ids[0]!, ids.at(-1)!] as const);

		const selRect = (ed: Editor, a: BlockId, f: BlockId): boolean => {
			const la = cellOf(ed.doc, a),
				lf = cellOf(ed.doc, f);
			const ids = la && lf?.[0] === la[0] ? rectIds(ed.doc, la[0], la[3], lf[3], la[4], lf[4]) : [];
			return !!ids.length && ((rs = [a, f]), ed.setSelection(blocksSelection(ids)), true);
		};

		const offSel = pluginEditor.onSelection(() => {
			const ctx = activeCell(pluginEditor);
			if (ctx) lastCell = ctx[2];
			if (!rectCells(pluginEditor)) rs = null;
		});

		registerTableClipboard(pluginEditor, {
			paste(ed, tx, blockId, rawSpecs, isComplex) {
				const d = tx.doc;
				const ids = rectCells(ed);
				const cid = ids ? ids[0]! : blockId;
				const ctx = cellOf(d, cid);
				if (!ctx) return false;
				const pRows =
					rawSpecs.length === 1 && rawSpecs[0]!.type === TB
						? (rawSpecs[0]!.children ?? []).map((r) => r.children ?? []).filter((c) => c.length)
						: [];
				if (pRows.length) {
					const [tableId, , , r0, c0, rows] = ctx;
					const [cols, , changed, grid, mc] = sync(tx, tableId);
					const need = max(cols.length, mc!, c0 + max(...pRows.map((r) => r.length)));
					if (changed || cols.length < need) {
						while (cols.length < need) cols.push({ id: nextId('c') });
						patchCols(tx, tableId, cols);
					}
					let lastId!: BlockId;
					const pEnd = r0 + pRows.length;
					for (let ri = 0; ri < max(rows.length, pEnd); ri++) {
						const pCells = pRows[ri - r0] ?? [];
						const rid = rows[ri];
						const cur = grid![ri] ?? [];
						const len = cur.length;
						let added: (BlockSpec & { readonly id: BlockId })[] = [];
						if (len < need) {
							added = fill(need - len, (k) =>
								mkCell(cols[len + k]!.id, undefined, pCells[len + k - c0]?.runs)
							);
							tx.insert(rid ?? tableId, rid ? len : ri, rid ? added : [mkRow(added)]);
						}
						pCells.forEach((pc, c) => {
							const cell = cur[c0 + c];
							if (cell) (wipeCell(tx, cell), spliceRuns(tx, cell, 0, pc.runs));
						});
						if (ri === pEnd - 1) {
							const lc = c0 + pCells.length - 1;
							lastId = cur[lc] ?? added[lc - len]!.id;
						}
					}
					return (selTx(tx, lastId, runsLen(pRows.at(-1)!.at(-1)!.runs ?? [])), true);
				}
				if (ids) {
					for (const id of ids) wipeCell(tx, id);
					return (
						selTx(tx, cid, spliceRuns(tx, cid, 0, flattenRuns({ type: TB, children: rawSpecs }))),
						true
					);
				}
				const pos = isComplex ? d.positionOf(ctx[0]) : null;
				if (!pos) return false;
				const pt = typeOf(d, pos.parent) || null;
				selectTail(
					ed,
					tx,
					tx
						.insert(
							pos.parent,
							pos.index + 1,
							rawSpecs.map((s) => cloneSpec(ed, s, pt))
						)
						.at(-1)
				);
				return true;
			},
			serialize(ed, ids, sliceId) {
				const d = ed.doc;
				const isBlk = isBlocks(ed.selection);
				let tid: BlockId | null = null,
					count = 0;
				const grid: BlockId[][] = [];
				for (const id of ids) {
					const loc = cellOf(d, id);
					if (loc) {
						if (tid && tid !== loc[0]) return null;
						tid = loc[0];
						(grid[loc[3]] ??= [])[loc[4]] = id;
						count++;
					} else {
						const t = typeOf(d, id);
						if (t !== TB && t !== TR) return null;
					}
				}
				if (count < (isBlk ? 1 : 2)) return null;
				const rows = grid.filter(Boolean).map((r) => r.filter(Boolean));
				const sl = rows.map((r) => r.map(sliceId));
				return {
					plain: sl.map((r) => r.map((c) => c.plain).join('\t')).join('\n'),
					html: `<${TB}><tr>${sl.map((r) => r.map((c) => `<td>${c.html}</td>`).join('')).join('</tr><tr>')}</tr></${TB}>`,
					...(isBlk
						? {
								fragment: JSON.stringify([
									{
										type: TB,
										children: rows.map((r) => ({
											type: TR,
											children: r.map((c) => ({ type: TC, runs: d.block(c)!.runs }))
										}))
									}
								])
							}
						: {})
				};
			}
		});

		const tableMenu = (ed: Editor, tid: BlockId): readonly BlockMenuAction[] => {
			const d = ed.doc,
				blk = d.block(tid);
			if (blk?.type !== TB) return [];
			const rows = d.children(tid);
			const hit = [activeCell(ed), cellOf(d, lastCell)].find((x) => x?.[0] === tid);
			const rIdx = hit ? hit[3] : rows.length - 1;
			const rowId = rows[rIdx];
			const out: BlockMenuAction[] = [];
			const push = (
				k: keyof typeof tableMenuLabels,
				run: () => boolean,
				icon?: string,
				checked?: boolean
			) => {
				const id = `${TB}.${k.replace(/[A-Z]/g, '-$&').toLowerCase()}`;
				out.push({ id, label: tableMenuLabels[k], icon: icon ?? id, run, checked });
			};
			const add = (row: boolean, at: number) => () =>
				row ? !!addTableRow(ed, tid, at) : !!addTableColumn(ed, tid, at).length;
			const patch = (resetW?: boolean, data?: Record<string, unknown>) =>
				!!withTable(
					ed,
					tid,
					(tx) => (
						tx.patch(tid, {
							data: resetW
								? { ...data, columns: sync(tx, tid)[0].map((c) => ({ id: c.id })) }
								: data!
						}),
						true
					)
				);
			if (rowId) {
				const cIdx = hit ? hit[4] : max(0, d.children(rowId).length - 1);
				const A = 'action.',
					AD = `${A}delete`;
				push('insertRowAbove', add(true, rIdx), `${A}up`);
				push('insertRowBelow', add(true, rIdx + 1), `${A}down`);
				push('insertColumnLeft', add(false, cIdx), `${TB}.left`);
				push('insertColumnRight', add(false, cIdx + 1), `${TB}.right`);
				push('deleteRow', () => deleteTableRow(ed, rowId), AD);
				push('deleteColumn', () => deleteTableColumn(ed, tid, cIdx), AD);
				push('distributeColumns', () => patch(true));
			}
			for (const k of ['headerRow', 'headerColumn', 'fullWidth'] as const) {
				const fw = k === 'fullWidth',
					onV = fw ? blk.data[k] !== false : !!blk.data[k];
				push(k, () => patch(fw, { [k]: !onV }), undefined, onV);
			}
			return out;
		};

		const stepNav = (
			ed: Editor,
			dr: -1 | 0 | 1,
			dc: -1 | 0 | 1,
			extend: boolean,
			ev?: KeyboardEvent
		): boolean => {
			const d = ed.doc;
			const ids = rectCells(ed);
			if (ids) {
				const dir = dr + dc > 0;
				if (!extend) return go(ed, ids.at(dir ? -1 : 0)!, dir);
				const [a, f] = rectEnds(ids);
				const [, , , r, c, rows] = cellOf(d, f)!;
				const cs = d.children(rows[clamp0(r + dr, rows.length - 1)]!);
				return selRect(ed, a, cs[clamp0(c + dc, cs.length - 1)]!);
			}
			const s = ed.selection;
			if (!isRange(s) || (!extend && (!dr || !isCollapsed(s)))) return false;
			const p = extend ? s.focus : s.anchor;
			const loc = cellOf(d, p.block);
			if (!loc) return false;
			const [tid, rid, cid, r, c, rows] = loc;
			let t: BlockId | undefined;
			if (dr) {
				if (
					!extend &&
					!isOnVisualEdge(
						closest<HTMLElement>(ev?.target, HOST_SEL) || undefined,
						cid,
						d.textOf(cid),
						p.offset,
						dr
					)
				)
					return false;
				const row = rows[r + dr],
					cs = row ? d.children(row) : [];
				t = cs[min(c, cs.length - 1)];
				if (!t)
					return (
						exitContainerVertical(ed, d.order(), tid, d.indexOf(tid), dr, extend, s.anchor),
						true
					);
				if (!extend) return go(ed, t, dr < 0);
			} else {
				if (dc < 0 ? p.offset > 0 : p.offset < d.lengthOf(cid)) return false;
				t = d.children(rid)[c + dc];
			}
			const a = cellOf(d, s.anchor.block);
			return !!t && selRect(ed, a?.[0] === tid ? a[2] : cid, t);
		};

		const clearRect = (ed: Editor): boolean => {
			const ids = rectCells(ed);
			if (!ids) return false;
			ed.transact((tx) => {
				for (const id of ids) wipeCell(tx, id);
				tx.select(blocksSelection(ids));
			});
			return true;
		};

		const edge = (end: boolean) => (ed: Editor) => {
			if (clearRect(ed)) return true;
			const s = ed.selection;
			if (!isRange(s) || !isCollapsed(s)) return false;
			const p = s.anchor;
			return !!cellOf(ed.doc, p.block) && (end ? p.offset >= ed.doc.lengthOf(p.block) : !p.offset);
		};

		const stepCell = (dir: -1 | 1) => (ed: Editor) => {
			const d = ed.doc,
				ids = rectCells(ed),
				c = ids ? cellOf(d, ids.at(dir > 0 ? -1 : 0)!) : activeCell(ed);
			if (!c) return false;
			const cells = c[5].flatMap((r) => d.children(r));
			const next = cells[cells.indexOf(c[2]) + dir];
			return (next ? go(ed, next) : dir > 0 ? addTableRow(ed, c[0]) : ids && go(ed, ids[0]!), true);
		};

		const nav =
			(dr: -1 | 0 | 1, dc: -1 | 0 | 1, ext = true) =>
			(ed: Editor, ev?: KeyboardEvent) =>
				stepNav(ed, dr, dc, ext, ev);

		const keymap: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean> = {
			enter: (ed) => {
				const ids = rectCells(ed);
				return ids ? go(ed, ids[0]!, 1) : !!activeCell(ed) && !!insertText(ed, '\n');
			},
			escape: nav(0, 0, false),
			'mod+d': (ed) => {
				const c = activeCell(ed);
				return !!c && !!duplicateBlocks(ed, [c[0]]).length;
			},
			'mod+enter': (ed) => {
				const c = activeCell(ed);
				const p = c && ed.doc.positionOf(c[0]);
				return !!p && !!ed.transact((tx) => insertDefaultInTx(ed, tx, p.parent, p.index + 1));
			},
			backspace: edge(false),
			delete: edge(true),
			'mod+backspace': clearRect,
			'mod+delete': clearRect,
			'shift+backspace': clearRect,
			'shift+delete': clearRect,
			tab: stepCell(1),
			'shift+tab': stepCell(-1)
		};
		for (const [k, dr, dc] of [
			['up', -1, 0],
			['down', 1, 0],
			['left', 0, -1],
			['right', 0, 1]
		] as const) {
			keymap[`arrow${k}`] = nav(dr, dc, false);
			keymap[`shift+arrow${k}`] = nav(dr, dc);
		}

		return {
			onDestroy: offSel,
			normalize:
				options?.normalize === false
					? undefined
					: (tx, touched) => {
							const d = tx.doc,
								seen = new Set<BlockId>();
							for (const id of touched)
								for (let cur = id; cur; cur = d.parentOf(cur))
									if (typeOf(d, cur) === TB) {
										if (!seen.has(cur)) (seen.add(cur), normalizeTableInTx(tx, cur));
										break;
									}
						},
			blocks: {
				[TB]: {
					tag: DIV,
					role: { container: true, table: true },
					defaultChild: TR,
					menu: tableMenu,
					blockAttrs: (b) => {
						const d = b.data,
							H = `${DT}-header-`;
						return {
							[DT]: '',
							[`${H}row`]: d.headerRow ? 'true' : null,
							[`${H}column`]: d.headerColumn ? 'true' : null,
							[`${DT}-full-width`]: `${d.fullWidth !== false}`
						};
					},
					mount: (host, { block, editor: ed, childrenSlot }) => {
						const doc = host.ownerDocument,
							tid = block.id,
							d = ed.doc;
						const scrollWrap = domEl(doc, DIV, {
							class: 'v9-table-scroll',
							[`${DT}-scroll`]: '',
							style: 'position:relative'
						});
						childrenSlot.setAttribute(`${DT}-grid`, '');
						let lastSig = '';
						const offs: (() => void)[] = [],
							dragOffs: (() => void)[] = [],
							stopDrag = () => flushFns(dragOffs);
						const clrSel = (cancel?: boolean) => {
							doc.getSelection()?.removeAllRanges();
							const h = cancel !== undefined && closest<HTMLElement>(host, HOST_SEL);
							if (h) {
								if (cancel) h.dispatchEvent(new Event(PC));
								h.focus({ preventScroll: true });
							}
						};
						const cellIdOf = (t: EventTarget | null) => {
							const el = !closest(t, `[${DE}-control]`) ? closest(t, CELL_SEL) : null;
							return el && childrenSlot.contains(el) ? el.getAttribute(`${DE}-block`) : null;
						};
						on(
							childrenSlot,
							'mousedown',
							((e: MouseEvent) => {
								if (!e.button && e.shiftKey && cellRect(ed)?.tableId === tid) stopEv(e);
							}) as EventListener,
							offs
						);
						on(
							childrenSlot,
							'pointerdown',
							((e: PointerEvent) => {
								const start = !e.button ? cellIdOf(e.target) : null;
								if (!start) return;
								if (e.shiftKey) {
									const ids = rectCells(ed),
										active = ids ? rectEnds(ids)[0] : activeCell(ed)?.[2];
									if (active && active !== start && selRect(ed, active, start))
										(stopEv(e), clrSel(false));
									return;
								}
								stopDrag();
								let dragged = false,
									last = start;
								const onDoc = (ev: string, fn: EventListener) =>
									on(doc, ev, fn, dragOffs, true as unknown as AddEventListenerOptions);
								onDoc('pointermove', ((me: PointerEvent) => {
									const h = cellIdOf(doc.elementFromPoint?.(me.clientX, me.clientY) ?? me.target);
									if (!h || h === last) return;
									dragged = true;
									last = h;
									me.preventDefault();
									clrSel();
									selRect(ed, start, h);
								}) as EventListener);
								onDoc('pointerup', ((ue: PointerEvent) => {
									stopDrag();
									if (dragged) (ue.stopPropagation(), clrSel(true));
								}) as EventListener);
								onDoc(PC, stopDrag);
							}) as EventListener,
							offs
						);

						const qAll = (el: Element, s: string) => el.querySelectorAll<HTMLElement>(s);
						const applyW = (ws: number[] | null) => {
							childrenSlot.style.width = ws ? `${sumNums(ws)}px` : '';
							for (const r of qAll(childrenSlot, ROW_SEL))
								qAll(r, CELL_SEL).forEach((el, i) => {
									const s = el.style;
									s.width = s.minWidth = s.maxWidth = ws ? `${ws[i] ?? 120}px` : '';
								});
						};

						const rh = createResizeLayer(
							doc,
							'v9-table-resize-layer',
							childrenSlot,
							ed,
							(c) => {
								const oc = c.orderChanged;
								return !!oc.size && (oc.has(tid) || d.children(tid).some((r) => oc.has(r)));
							},
							(force, clearHandles, resizeLayer, _cleanups, addHandle) => {
								const cur = d.block(tid);
								if (!cur) return;
								const reset = (s = '') => (clearHandles(), void (lastSig = s));
								const r0 = d.children(tid)[0];
								const n = r0 ? d.children(r0).length : 0;
								if (!n) return reset();
								if (force) {
									const data = cur.data,
										raw = data.columns,
										arr = isArr(raw) && raw.some(colW) ? raw : null;
									applyW(
										arr || data.fullWidth === false ? fill(n, (i) => clampW(colW(arr?.[i]))) : null
									);
								}
								if ((resizeLayer.hidden = ed.readonly)) return reset('ro');
								const firstRow = qAll(childrenSlot, ROW_SEL)[0];
								const cellEls = firstRow ? [...qAll(firstRow, CELL_SEL)] : [];
								const gr = rect(childrenSlot);
								if (!cellEls.length || gr.height <= 0) return;
								const maxX = max(0, rnd(gr.width) - 5);
								const xs = cellEls.map((c) => min(rnd(rect(c).right - gr.left), maxX));
								const gh = rnd(gr.height);
								const sig = `${gh}|${xs}`;
								if (!force && sig === lastSig) return;
								reset(sig);
								xs.forEach((x, i) =>
									addHandle(
										{
											[`${DT}-resize`]: `${i}`,
											'aria-label': tableMenuLabels.resize,
											style: `left:${x}px;height:${gh}px`
										},
										(e) => {
											const sw = cellEls.map((c) => clampW(rect(c).width));
											const atFull =
												Math.abs(sumNums(sw) - (scrollWrap.clientWidth || gr.width || 600)) <= 4;
											let latest = sw;
											return {
												onMove: (me) => {
													const nx = [...sw],
														w0 = sw[i]!,
														nw = (nx[i] = clampW(w0 + me.clientX - e.clientX));
													if (atFull && sw[i + 1]) nx[i + 1] = max(60, sw[i + 1]! - nw + w0);
													applyW((latest = nx));
													(resizeLayer.children[i] as HTMLElement).style.left =
														`${rect(cellEls[i]!).right - rect(childrenSlot).left}px`;
												},
												onEnd: (commit) =>
													commit && latest !== sw
														? setTableColumnWidths(ed, tid, latest)
														: rh.run(true)
											};
										}
									)
								);
							},
							() => (stopDrag(), flushFns(offs))
						);
						host.appendChild(scrollWrap).append(childrenSlot, rh.layer);
						return rh.lifecycle;
					}
				},
				[TR]: {
					tag: DIV,
					role: { container: true },
					defaultChild: TC,
					blockAttrs: () => ({ [`${DT}-row`]: '' })
				},
				[TC]: {
					tag: DIV,
					role: { island: true },
					blockAttrs: () => ({ [`${DT}-cell`]: '' })
				}
			},
			keymap
		};
	};
