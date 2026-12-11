import { duplicateBlocks } from '../commands/blocks.js';
import {
	cloneSpec,
	flattenRuns,
	registerTableClipboard,
	selectTail,
	spliceRuns
} from '../commands/clipboard.js';
import { deleteBackward, insertDefaultInTx, insertText } from '../commands/text.js';
import { clamp0, nextId, runsLen, str, UNTRACKED_ORIGIN } from '../core/local.js';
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
	tx.patch(tid, { data: { columns: [...columns] } });
const rm1 = (tx: Tx, id: BlockId) => tx.remove([id], false);
const tagAttr = (k: string) => () => ({ [`${DT}-${k}`]: '' });
const selTx = (tx: Tx, id: BlockId, off = 0) => tx.select(caret(id, off));
const wipeCell = (tx: Tx, id: BlockId) => {
	const n = lenOf(tx.doc, id);
	if (n) tx.splice(id, 0, n);
};

const sync = (
	tx: Tx,
	tid: BlockId,
	mode: 0 | 1 | 3 = 1
): [TableColumn[], Map<BlockId, string>, (readonly BlockId[])[]?, number?] => {
	const d = tx.doc,
		cols: TableColumn[] = [],
		cellCol = new Map<BlockId, string>(),
		tbl = blkOf(d, tid);
	if (tbl?.type !== TB) return [cols, cellCol];
	const rows = kids(d, tid),
		grid = rows.map((r) => kids(d, r)),
		mc = max(0, ...grid.map((r) => r.length)),
		pad = mode === 3;
	if (pad && !mc) return (rm1(tx, tid), [cols, cellCol]);
	const colOf = (id: BlockId) => str(blkOf(d, id)?.data.column),
		arr = isArr(tbl.data.columns) ? tbl.data.columns : null,
		canon = !!arr?.length && arr.every((c) => str((c as TableColumn | null)?.id));
	if (
		pad &&
		!canon &&
		(!arr || arr.length === mc) &&
		grid.every((cs) => cs.length === mc && !cs.some(colOf))
	)
		return [cols, cellCol];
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
	} else {
		for (let i = 0, n = pad ? mc : max(mc, arr?.length ?? 0); i < n; i++)
			add(`c${i + 1}`, colW(arr?.[i]));
	}
	if (!mode) return [cols, cellCol];
	rows.forEach((rid, ri) => {
		const cs = grid[ri]!,
			used = new Set<string>(),
			unlab: number[] = [],
			bind = (cid: BlockId, id: string) => (used.add(id), cellCol.set(cid, id));
		let len = cs.length;
		cs.forEach((cid, ci) => {
			const c = colOf(cid);
			c ? (seen.has(c) ? bind(cid, c) : pad && canon && (rm1(tx, cid), len--)) : unlab.push(ci);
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
	return [cols, cellCol, grid, mc];
};

/** Read the canonical ordered column definitions (`{ id, width? }[]`) of a table. */
export const tableColumns = (doc: DocView, tableId: BlockId): readonly TableColumn[] =>
	sync({ doc } as Tx, tableId, 0)[0];

/** Ensure a table has canonical `{ id, width? }[]` columns and labelled `tableCell.data.column` entries. */
export const ensureColumnIds = (tx: Tx, tableId: BlockId): readonly TableColumn[] =>
	sync(tx, tableId)[0];

/** Normalize a table in place: remove empty tables, pad ragged rows deterministically, and align `data.columns`. */
export const normalizeTableInTx = (tx: Tx, tableId: BlockId): boolean => {
	const n = tx.ops.length;
	return (sync(tx, tableId, 3), tx.ops.length > n);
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

const rectIds = (d: DocView, tid: BlockId, r0: number, r1: number, c0: number, c1: number) =>
	kids(d, tid)
		.slice(min(r0, r1), max(r0, r1) + 1)
		.flatMap((r) => kids(d, r).slice(min(c0, c1), max(c0, c1) + 1));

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
		const [t, , , r, c] = loc;
		tid = t;
		r0 = min(r0, r);
		r1 = max(r1, r);
		c0 = min(c0, c);
		c1 = max(c1, c);
	}
	const cellIds = rectIds(d, tid!, r0, r1, c0, c1),
		n = cellIds.length;
	return n === set.size && n === (r1 - r0 + 1) * (c1 - c0 + 1)
		? { tableId: tid!, r0, r1, c0, c1, cellIds }
		: null;
};

const withTable = <T>(
	ed: Editor,
	tid: BlockId | null,
	fn: (tx: Tx, rows: readonly BlockId[]) => T
): T | undefined => {
	inStruct = true;
	try {
		return ed.transact((tx) =>
			typeOf(tx.doc, tid) === TB ? fn(tx, kids(tx.doc, tid!)) : undefined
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
		const [cols, , grid] = sync(tx, tableId),
			at = clamp0(index ?? cols.length, cols.length),
			cid = nextId('c');
		cols.splice(at, 0, { id: cid });
		patchCols(tx, tableId, cols);
		return rows.map((r, ri) => tx.insert(r, clamp0(at, grid![ri]!.length), [mkCell(cid)])[0]!);
	}) ?? [];

/** Delete a table row (or the whole table if it is the last remaining row). */
export const deleteTableRow = (editor: Editor, rowId: BlockId): boolean => {
	const tid = parOf(editor.doc, rowId);
	return !!withTable(editor, tid, (tx, rows) => {
		const i = rows.indexOf(rowId),
			fb = rows[i + 1] ?? rows[i - 1];
		if (i < 0) return false;
		rm1(tx, fb ? rowId : tid!);
		const fc = fb && activeCell(editor)?.[1] === rowId && kids(tx.doc, fb)[0];
		return (fc && selTx(tx, fc), true);
	});
};

/** Delete column `colIndex` from every row of `tableId` (or remove the table if it is the last column). */
export const deleteTableColumn = (editor: Editor, tableId: BlockId, colIndex: number): boolean =>
	!!withTable(editor, tableId, (tx) => {
		const [cols, cellCol, grid] = sync(tx, tableId);
		if (!grid!.length || !cols[colIndex]) return false;
		if (cols.length < 2) return (rm1(tx, tableId), true);
		const cid = cols.splice(colIndex, 1)[0]!.id,
			sb = activeCell(editor)?.[2];
		let fb: BlockId | undefined;
		for (const cs of grid!)
			cs.forEach((c, i) => {
				if (cellCol.get(c) === cid) (rm1(tx, c), sb === c && (fb = cs[i + 1] ?? cs[i - 1]));
			});
		return (patchCols(tx, tableId, cols), fb && selTx(tx, fb), true);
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
		const [cols, cellCol, grid] = sync(tx, tableId);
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
		const d = pluginEditor.doc;
		let lastCell: BlockId | null = null;
		let rs: readonly [BlockId, BlockId] | null = null;
		const clean = new Set<BlockId>();

		const act = () => activeCell(pluginEditor),
			cOf = (id: BlockId | null) => cellOf(d, id),
			kOf = (id: BlockId) => kids(d, id),
			rectCells = () => cellRect(pluginEditor)?.cellIds,
			rectEnds = (ids: readonly BlockId[]) =>
				rs && ids.includes(rs[0]) && ids.includes(rs[1]) ? rs : ([ids[0]!, ids.at(-1)!] as const),
			go = (id: BlockId, end?: boolean | number) => (
				pluginEditor.setSelection(caret(id, end ? lenOf(d, id) : 0)),
				true
			);

		const selRect = (a: BlockId, f: BlockId): boolean => {
			const la = cOf(a),
				lf = cOf(f),
				ids = la && lf?.[0] === la[0] ? rectIds(d, la[0], la[3], lf[3], la[4], lf[4]) : [];
			return !!ids.length && ((rs = [a, f]), pluginEditor.setSelection(blocksSelection(ids)), true);
		};

		const offSel = pluginEditor.onSelection((s) => {
			if (isRange(s) && typeOf(d, s.anchor.block) === TC) lastCell = s.anchor.block;
			if (!isBlocks(s)) rs = null;
		});
		const offChg = pluginEditor.onChange((c) => {
			if (!c.local || c.history || c.orderChanged.size || c.removed.size) clean.clear();
			else for (const id of c.dirty) clean.delete(id);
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
					const [cols, , grid, mc] = sync(tx, tableId);
					const need = max(cols.length, mc!, c0 + max(...pRows.map((r) => r.length)));
					if (cols.length < need) {
						while (cols.length < need) cols.push({ id: nextId('c') });
						patchCols(tx, tableId, cols);
					}
					let lastId!: BlockId;
					const pEnd = r0 + pRows.length;
					for (let ri = 0; ri < max(rows.length, pEnd); ri++) {
						const pCells = pRows[ri - r0] ?? [],
							rid = rows[ri],
							cur = grid![ri] ?? [],
							len = cur.length,
							added =
								len < need
									? fill(need - len, (k) =>
											mkCell(cols[len + k]!.id, undefined, pCells[len + k - c0]?.runs)
										)
									: [];
						if (added.length)
							tx.insert(rid ?? tableId, rid ? len : ri, rid ? added : [mkRow(added)]);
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
				const isBlk = isBlocks(pluginEditor.selection);
				let tid: BlockId | null = null,
					count = 0;
				const grid: BlockId[][] = [];
				for (const id of ids) {
					const loc = cOf(id);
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
				if (count < 2 - +isBlk) return null;
				const comp = <T>(a: T[]) => a.filter(Boolean),
					rows = comp(grid).map(comp),
					sl = rows.map((r) => r.map(sliceId)),
					jn = (f: (c: { plain: string; html: string }) => string, a: string, b: string) =>
						sl.map((r) => r.map(f).join(a)).join(b);
				return {
					plain: jn((c) => c.plain, '\t', '\n'),
					html: `<${TB}><tr>${jn((c) => `<td>${c.html}</td>`, '', '</tr><tr>')}</tr></${TB}>`,
					...(isBlk && {
						fragment: JSON.stringify([
							{
								type: TB,
								children: rows.map((r) => ({
									type: TR,
									children: r.map((c) => ({ type: TC, runs: blkOf(d, c)!.runs }))
								}))
							}
						])
					})
				};
			}
		});

		const tableMenu = (_: Editor, tid: BlockId): readonly BlockMenuAction[] => {
			const blk = blkOf(d, tid);
			if (blk?.type !== TB) return [];
			const rows = kOf(tid),
				hit = [act(), cOf(lastCell)].find((x) => x?.[0] === tid),
				rIdx = hit ? hit[3] : rows.length - 1,
				rowId = rows[rIdx],
				out: BlockMenuAction[] = [],
				push = (
					k: keyof typeof tableMenuLabels,
					run: () => boolean,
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
									? { ...data, columns: ensureColumnIds(tx, tid).map(({ id }) => ({ id })) }
									: data!
							}),
							true
						)
					);
			if (rowId) {
				const cIdx = hit ? hit[4] : max(0, kOf(rowId).length - 1),
					A = 'action.',
					AD = `${A}delete`;
				push('insertRowAbove', add(1, rIdx), `${A}up`);
				push('insertRowBelow', add(1, rIdx + 1), `${A}down`);
				push('insertColumnLeft', add(0, cIdx), `${TB}.left`);
				push('insertColumnRight', add(0, cIdx + 1), `${TB}.right`);
				push('deleteRow', () => deleteTableRow(pluginEditor, rowId), AD);
				push('deleteColumn', () => deleteTableColumn(pluginEditor, tid, cIdx), AD);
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
				const ids = rectCells();
				if (ids) {
					const dir = dr + dc > 0;
					if (!extend) return go(ids.at(dir ? -1 : 0)!, dir);
					const [a, f] = rectEnds(ids),
						[, , , r, c, rows] = cOf(f)!,
						cs = kOf(rows[clamp0(r + dr, rows.length - 1)]!);
					return selRect(a, cs[clamp0(c + dc, cs.length - 1)]!);
				}
				const s = pluginEditor.selection;
				if (!isRange(s) || (!extend && (!dr || !isCollapsed(s)))) return false;
				const p = extend ? s.focus : s.anchor,
					loc = cOf(p.block);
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
						cs = row ? kOf(row) : [];
					t = cs[min(c, cs.length - 1)];
					if (!t)
						return (
							exitContainerVertical(
								pluginEditor,
								d.order(),
								tid,
								d.indexOf(tid),
								dr,
								!!extend,
								s.anchor
							),
							true
						);
					if (!extend) return go(t, dr < 0);
				} else {
					if (dc < 0 ? p.offset > 0 : p.offset < lenOf(d, cid)) return false;
					t = kOf(rid)[c + dc];
				}
				return !!t && (selRect(s.anchor.block, t) || selRect(cid, t));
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
			const cells = c[5].flatMap(kOf),
				next = cells[cells.indexOf(c[2]) + dir];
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
										if (!seen.has(cur))
											(seen.add(cur), !normalizeTableInTx(tx, cur) && clean.add(cur));
										break;
									}
						},
			blocks: {
				[TB]: {
					tag: DIV,
					role: { container: true, table: true },
					defaultChild: TR,
					menu: tableMenu,
					blockAttrs: ({ data }) => {
						const H = `${DT}-header-`;
						return {
							[DT]: '',
							[`${H}row`]: data.headerRow ? 'true' : null,
							[`${H}column`]: data.headerColumn ? 'true' : null,
							[`${DT}-full-width`]: `${data.fullWidth !== false}`
						};
					},
					mount: (host, { block, childrenSlot }) => {
						const doc = host.ownerDocument,
							tid = block.id,
							V = 'v9-table-',
							scrollWrap = domEl(doc, DIV, {
								class: `${V}scroll`,
								[`${DT}-scroll`]: '',
								style: 'position:relative'
							});
						childrenSlot.setAttribute(`${DT}-grid`, '');
						let lastSig = '';
						const offs: (() => void)[] = [],
							dragOffs: (() => void)[] = [],
							stopDrag = () => flushFns(dragOffs),
							clrSel = (cancel?: number) => {
								doc.getSelection()?.removeAllRanges();
								const h = cancel != null && closest<HTMLElement>(host, HOST_SEL);
								if (h) (cancel && h.dispatchEvent(new Event(PC)), h.focus({ preventScroll: true }));
							},
							cellIdOf = (t: EventTarget | null) => {
								const el = !closest(t, `[${DE}-control]`) && closest(t, CELL_SEL);
								return el && childrenSlot.contains(el) ? el.getAttribute(`${DE}-block`) : null;
							},
							onS = (ev: string, fn: (e: never) => void) =>
								on(childrenSlot, ev, fn as EventListener, offs);
						onS('mousedown', (e: MouseEvent) => {
							if (!e.button && e.shiftKey && cellRect(pluginEditor)?.tableId === tid) stopEv(e);
						});
						onS(`${PE}down`, (e: PointerEvent) => {
							const start = !e.button ? cellIdOf(e.target) : null;
							if (!start) return;
							if (e.shiftKey) {
								const ids = rectCells(),
									active = ids ? rectEnds(ids)[0] : act()?.[2];
								if (active && active !== start && selRect(active, start)) (stopEv(e), clrSel(0));
								return;
							}
							stopDrag();
							let dragged = 0,
								last = start;
							const onDoc = (ev: string, fn: EventListener) =>
								on(doc, ev, fn, dragOffs, true as unknown as AddEventListenerOptions);
							onDoc(`${PE}move`, ((me: PointerEvent) => {
								const h = cellIdOf(doc.elementFromPoint?.(me.clientX, me.clientY) ?? me.target);
								if (h && h !== last)
									((dragged = 1), (last = h), me.preventDefault(), clrSel(), selRect(start, h));
							}) as EventListener);
							onDoc(`${PE}up`, ((ue: PointerEvent) => {
								stopDrag();
								if (dragged) (ue.stopPropagation(), clrSel(1));
							}) as EventListener);
							onDoc(PC, stopDrag);
						});

						const qAll = (s: string, el: Element | null = childrenSlot) =>
								el ? [...el.querySelectorAll<HTMLElement>(s)] : [],
							applyW = (ws: number[] | null) => {
								childrenSlot.style.width = ws ? `${sumNums(ws)}px` : '';
								for (const r of qAll(ROW_SEL))
									qAll(CELL_SEL, r).forEach((el, i) => {
										const s = el.style;
										s.width = s.minWidth = s.maxWidth = ws ? `${ws[i] ?? 120}px` : '';
									});
							};

						const rh = createResizeLayer(
							doc,
							`${V}resize-layer`,
							childrenSlot,
							pluginEditor,
							(c) => {
								const oc = c.orderChanged;
								return !!oc.size && (oc.has(tid) || kOf(tid).some((r) => oc.has(r)));
							},
							(force, clearHandles, resizeLayer, _cleanups, addHandle) => {
								const cur = blkOf(d, tid);
								if (!cur) return;
								const reset = (s = '') => (clearHandles(), void (lastSig = s)),
									r0 = kOf(tid)[0],
									n = r0 ? kOf(r0).length : 0;
								if (!n) return reset();
								if (force) {
									const { columns: raw, fullWidth } = cur.data,
										arr = isArr(raw) && raw.some(colW) ? raw : null;
									applyW(
										arr || fullWidth === false ? fill(n, (i) => clampW(colW(arr?.[i]))) : null
									);
								}
								if ((resizeLayer.hidden = pluginEditor.readonly)) return reset('ro');
								const cellEls = qAll(CELL_SEL, qAll(ROW_SEL)[0] ?? null),
									gr = rect(childrenSlot),
									gh = rnd(gr.height);
								if (!cellEls.length || gh <= 0) return;
								const leftOf = (el: Element, b = gr) => rect(el).right - b.left,
									maxX = max(0, rnd(gr.width) - 5),
									xs = cellEls.map((c) => min(rnd(leftOf(c)), maxX)),
									sig = `${gh}|${xs}`;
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
											const sw = cellEls.map((c) => clampW(rect(c).width)),
												atFull =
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
														`${leftOf(cellEls[i]!, rect(childrenSlot))}px`;
												},
												onEnd: (commit) =>
													commit && latest !== sw
														? setTableColumnWidths(pluginEditor, tid, latest)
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
