import {
	cloneSpec,
	registerTableClipboard,
	selectTail,
	spliceRuns
} from '../commands/clipboard.js';
import { insertDefaultInTx, insertText } from '../commands/text.js';
import { nextId, runsLen } from '../core/local.js';
import { caret, isCollapsed, rangeSelection } from '../core/selection.js';
import type { BlockId, BlockMenuAction, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';
import { tableMenuLabels } from '../labels.js';
import { exitContainerVertical, isOnVisualEdge } from '../view/navigation.js';
import { createResizeLayer, domEl, flowInsertPos } from './dom.js';
import { ensureShellDelete } from './shellDelete.js';

type CellSpec = BlockSpec & { readonly id: BlockId };
type RowSpec = BlockSpec & { readonly id: BlockId; readonly children: readonly CellSpec[] };

const makeCellSpec = (): CellSpec => ({ id: nextId('b'), type: 'tableCell' });

const makeRowSpec = (cols: number): RowSpec => ({
	id: nextId('b'),
	type: 'tableRow',
	children: Array.from({ length: Math.max(1, cols) }, makeCellSpec)
});

const findActiveCellContext = (editor: Editor, useFocus = false, cellOverride?: BlockId | null) => {
	const sel = editor.selection;
	let cur: BlockId | null =
		cellOverride ??
		(sel?.kind === 'range' ? (useFocus ? sel.focus.block : sel.anchor.block) : null);
	if (!cur) return null;
	const { doc } = editor;
	while (cur && doc.block(cur)?.type !== 'tableCell') cur = doc.parentOf(cur);
	const rowId = cur ? doc.parentOf(cur) : null;
	const tableId = rowId && doc.block(rowId)?.type === 'tableRow' ? doc.parentOf(rowId) : null;
	if (!cur || !rowId || !tableId || doc.block(tableId)?.type !== 'table') return null;
	const rows = doc.children(tableId);
	const cells = rows.flatMap((r) => doc.children(r));
	const index = cells.indexOf(cur);
	return index < 0
		? null
		: {
				tableId,
				rowId,
				cellId: cur,
				rows,
				rowIndex: rows.indexOf(rowId),
				colIndex: doc.children(rowId).indexOf(cur),
				cells,
				index
			};
};

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));
const clampW = (v: unknown) => Math.max(60, Math.round(Number(v) || 120));
const maxColsOf = (doc: Tx['doc'], rows: readonly BlockId[]) =>
	Math.max(0, ...rows.map((r) => doc.children(r).length));

const withTable = <T>(
	editor: Editor,
	tableId: BlockId,
	fn: (tx: Tx, rows: readonly BlockId[]) => T
): T | undefined =>
	editor.transact((tx) =>
		tx.doc.block(tableId)?.type === 'table' ? fn(tx, tx.doc.children(tableId)) : undefined
	);

/** Insert a `rows × cols` table after the current selection and place the caret in the first cell. */
export const insertTable = (editor: Editor, rows = 3, cols = 3): BlockId | undefined =>
	editor.transact((tx) => {
		const rowSpecs = Array.from({ length: Math.max(1, rows) }, () => makeRowSpec(cols));
		const tableId = nextId('b');
		const { parent, index } = flowInsertPos(
			editor,
			tx,
			(bt, pt) =>
				bt === 'tableCell' ||
				bt === 'tableRow' ||
				(!!pt && !!(editor.roleOf(pt)?.island || editor.roleOf(pt)?.table))
		);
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
	withTable(editor, tableId, (tx, rows) => {
		const rowSpec = makeRowSpec(rows.length ? tx.doc.children(rows[0]!).length : 1);
		tx.insert(tableId, index === undefined ? rows.length : clamp(index, rows.length), [rowSpec]);
		const firstCell = rowSpec.children[0]?.id;
		if (firstCell) tx.select(caret(firstCell, 0));
		return rowSpec.id;
	});

const patchTableColumns = (tx: Tx, tableId: BlockId, mutate: (cols: unknown[]) => unknown[]) => {
	const raw = tx.doc.block(tableId)?.data?.columns;
	if (Array.isArray(raw) && raw.length) tx.patch(tableId, { data: { columns: mutate([...raw]) } });
};

/** Normalize a table in place: remove empty tables, pad ragged rows to `maxCols`, and align `data.columns`. */
export const normalizeTableInTx = (tx: Tx, tableId: BlockId): boolean => {
	const tbl = tx.doc.block(tableId);
	if (tbl?.type !== 'table') return false;
	const rows = tx.doc.children(tableId);
	const maxCols = maxColsOf(tx.doc, rows);
	if (!rows.length || maxCols <= 0) return (tx.remove([tableId], false), true);
	let changed = false;
	for (const rowId of rows) {
		const count = tx.doc.children(rowId).length;
		if (count < maxCols) {
			tx.insert(rowId, count, Array.from({ length: maxCols - count }, makeCellSpec));
			changed = true;
		}
	}
	const rawCols = tbl.data?.columns;
	if (Array.isArray(rawCols) && rawCols.length !== maxCols) {
		const next = rawCols.slice(0, maxCols);
		while (next.length < maxCols) next.push(120);
		tx.patch(tableId, { data: { columns: next } });
		changed = true;
	}
	return changed;
};

/** Normalize a table in a single transaction (pad ragged rows, remove empty tables, align column widths). */
export const normalizeTable = (editor: Editor, tableId: BlockId): boolean =>
	!!editor.transact((tx) => normalizeTableInTx(tx, tableId));

/** Insert a new column across every row of `tableId` at `index` (defaults to the end). */
export const addTableColumn = (
	editor: Editor,
	tableId: BlockId,
	index?: number
): readonly BlockId[] =>
	withTable(editor, tableId, (tx, rows) => {
		if (!rows.length) return [];
		const maxCols = maxColsOf(tx.doc, rows);
		const colAt = index === undefined ? maxCols : clamp(index, maxCols);
		const created: BlockId[] = [];
		for (const rowId of rows) {
			const cells = tx.doc.children(rowId);
			const cell = makeCellSpec();
			tx.insert(rowId, clamp(colAt, cells.length), [cell]);
			created.push(cell.id);
		}
		patchTableColumns(tx, tableId, (cols) => {
			while (cols.length < maxCols) cols.push(120);
			cols.splice(clamp(colAt, cols.length), 0, 120);
			return cols;
		});
		return created;
	}) ?? [];

/** Delete a table row (or the whole table if it is the last remaining row). */
export const deleteTableRow = (editor: Editor, rowId: BlockId): boolean =>
	!!editor.transact((tx) => {
		const d = tx.doc;
		const row = d.block(rowId);
		if (row?.type !== 'tableRow') return false;
		const tableId = row.parent;
		if (tableId && d.block(tableId)?.type === 'table') {
			const rows = d.children(tableId);
			if (rows.length <= 1) return (tx.remove([tableId], false), true);
			const rowIdx = rows.indexOf(rowId);
			const fallbackRow = rows[rowIdx + 1] ?? rows[rowIdx - 1];
			tx.remove([rowId], false);
			const sel = editor.selection;
			const fallbackCell =
				sel?.kind === 'range' && d.parentOf(sel.anchor.block) === rowId && fallbackRow
					? d.children(fallbackRow)[0]
					: undefined;
			if (fallbackCell) tx.select(caret(fallbackCell, 0));
			return true;
		}
		return (tx.remove([rowId], false), true);
	});

/** Delete column `colIndex` from every row of `tableId` (or remove the table if it is the last column). */
export const deleteTableColumn = (editor: Editor, tableId: BlockId, colIndex: number): boolean =>
	!!withTable(editor, tableId, (tx, rows) => {
		const d = tx.doc;
		const maxCols = maxColsOf(d, rows);
		if (colIndex < 0 || !rows.length || colIndex >= maxCols) return false;
		if (maxCols <= 1) return (tx.remove([tableId], false), true);
		const toRemove: BlockId[] = [];
		let fallbackCell: BlockId | undefined;
		const selBlock = editor.selection?.kind === 'range' ? editor.selection.anchor.block : null;
		for (const rowId of rows) {
			const cells = d.children(rowId);
			const cell = cells[colIndex];
			if (cell) {
				toRemove.push(cell);
				if (selBlock === cell) fallbackCell = cells[colIndex + 1] ?? cells[colIndex - 1];
			}
		}
		tx.remove(toRemove, false);
		patchTableColumns(tx, tableId, (cols) => (cols.splice(colIndex, 1), cols));
		if (fallbackCell) tx.select(caret(fallbackCell, 0));
		return true;
	});

/** Move row `fromIndex` to pre-removal slot `toIndex` within `tableId`. */
export const moveTableRow = (
	editor: Editor,
	tableId: BlockId,
	fromIndex: number,
	toIndex: number
): boolean =>
	!!withTable(editor, tableId, (tx, rows) => {
		if (fromIndex < 0 || fromIndex >= rows.length) return false;
		const slot = clamp(toIndex, rows.length);
		return (
			slot !== fromIndex &&
			slot !== fromIndex + 1 &&
			(tx.move([rows[fromIndex]!], tableId, slot), true)
		);
	});

/** Move column `fromIndex` to pre-removal slot `toIndex` across every row of `tableId`. */
export const moveTableColumn = (
	editor: Editor,
	tableId: BlockId,
	fromIndex: number,
	toIndex: number
): boolean =>
	!!withTable(editor, tableId, (tx, rows) => {
		const maxCols = maxColsOf(tx.doc, rows);
		const slot = clamp(toIndex, maxCols);
		if (
			!rows.length ||
			fromIndex < 0 ||
			fromIndex >= maxCols ||
			slot === fromIndex ||
			slot === fromIndex + 1
		)
			return false;
		let moved = false;
		for (const rowId of rows) {
			const cells = tx.doc.children(rowId);
			const cell = cells[fromIndex];
			const rowSlot = clamp(slot, cells.length);
			if (cell && rowSlot !== fromIndex && rowSlot !== fromIndex + 1) {
				tx.move([cell], rowId, rowSlot);
				moved = true;
			}
		}
		if (moved) {
			patchTableColumns(tx, tableId, (cols) => {
				if (fromIndex < cols.length) {
					const [item] = cols.splice(fromIndex, 1);
					cols.splice(clamp(slot > fromIndex ? slot - 1 : slot, cols.length), 0, item);
				}
				return cols;
			});
		}
		return moved;
	});

/** Set explicit pixel widths for a table's columns in a single atomic undo step (`data.columns`). */
export const setTableColumnWidths = (
	editor: Editor,
	tableId: BlockId,
	widths: readonly number[]
): boolean => patchTable(editor, tableId, { columns: widths.map(clampW) });

const stepTableVertical = (
	ed: Editor,
	ev: KeyboardEvent | undefined,
	dir: -1 | 1,
	extend = false
): boolean => {
	const ctx = findActiveCellContext(ed, extend);
	const sel = ed.selection;
	if (!ctx || sel?.kind !== 'range' || (!extend && !isCollapsed(sel))) return false;
	const { doc } = ed;
	const focus = extend ? sel.focus : sel.anchor;
	const host =
		(ev?.target instanceof HTMLElement ? ev.target : null)?.closest<HTMLElement>('[data-edytor]') ??
		undefined;
	if (!extend && !isOnVisualEdge(host, ctx.cellId, doc.textOf(ctx.cellId), focus.offset, dir))
		return false;
	const adjRow = ctx.rows[ctx.rowIndex + dir];
	if (adjRow) {
		const cells = doc.children(adjRow);
		const target = cells[Math.min(ctx.colIndex, cells.length - 1)];
		if (target) {
			const pt = { block: target, offset: dir < 0 === extend ? 0 : doc.lengthOf(target) };
			return (
				ed.setSelection(extend ? rangeSelection(sel.anchor, pt) : caret(pt.block, pt.offset)),
				true
			);
		}
	}
	exitContainerVertical(
		ed,
		doc.order(),
		ctx.tableId,
		doc.indexOf(ctx.tableId),
		dir,
		extend,
		sel.anchor
	);
	return true;
};

const patchTable = (editor: Editor, tableId: BlockId, data: Record<string, unknown>): boolean =>
	!!withTable(editor, tableId, (tx) => (tx.patch(tableId, { data }), true));

const pasteTableIntoCellInTx = (
	tx: Tx,
	ctx: NonNullable<ReturnType<typeof findActiveCellContext>>,
	tableSpec: BlockSpec
): boolean => {
	const d = tx.doc;
	const { tableId, cellId, rows, rowIndex: r0, colIndex: c0 } = ctx;
	const pasteRows = (tableSpec.children ?? []).filter((r) => r.children?.length);
	if (!pasteRows.length) return false;
	const needCols = Math.max(
		maxColsOf(d, rows),
		c0 + Math.max(...pasteRows.map((r) => r.children!.length))
	);
	const mkCell = (pCells: readonly BlockSpec[], ci: number): BlockSpec => {
		const pc = pCells[ci - c0];
		return { id: nextId('b'), type: 'tableCell', ...(pc?.runs?.length ? { runs: pc.runs } : {}) };
	};
	let lastId = cellId;
	let lastOff = 0;
	const setLast = (b: BlockSpec) => ((lastId = b.id!), (lastOff = runsLen(b.runs ?? [])));
	const pEnd = r0 + pasteRows.length;
	for (let ri = 0, total = Math.max(rows.length, pEnd); ri < total; ri++) {
		const pCells = ri >= r0 && ri < pEnd ? pasteRows[ri - r0]!.children! : [];
		const lastCol = Math.min(needCols - 1, c0 + pCells.length - 1);
		if (ri < rows.length) {
			const rid = rows[ri]!;
			const cur = d.children(rid);
			if (cur.length < needCols) {
				const added = Array.from({ length: needCols - cur.length }, (_, k) =>
					mkCell(pCells, cur.length + k)
				);
				tx.insert(rid, cur.length, added);
				if (pCells.length && lastCol >= cur.length) setLast(added[lastCol - cur.length]!);
			}
			for (let c = 0; c < pCells.length && c0 + c < cur.length; c++) {
				const cid = cur[c0 + c]!;
				const len = d.lengthOf(cid);
				if (len) tx.splice(cid, 0, len);
				const off = spliceRuns(tx, cid, 0, pCells[c]!.runs);
				if (ri === pEnd - 1 && c === pCells.length - 1) ((lastId = cid), (lastOff = off));
			}
		} else {
			const cells = Array.from({ length: needCols }, (_, ci) => mkCell(pCells, ci));
			tx.insert(tableId, ri, [{ id: nextId('b'), type: 'tableRow', children: cells }]);
			setLast(cells[lastCol]!);
		}
	}
	return (tx.select(caret(lastId, lastOff)), true);
};

/** Table plugin: registers `table`, `tableRow`, and `tableCell` blocks plus Tab / Shift+Tab / Arrow navigation and column resizing. */
export const tablePlugin = (): Plugin => (pluginEditor) => {
	ensureShellDelete(pluginEditor);
	registerTableClipboard(pluginEditor, {
		paste(ed, tx, blockId, rawSpecs, isComplex) {
			const ctx =
				tx.doc.block(blockId)?.type === 'tableCell'
					? findActiveCellContext(ed, false, blockId)
					: null;
			if (!ctx) return false;
			if (
				rawSpecs.length === 1 &&
				rawSpecs[0]!.type === 'table' &&
				pasteTableIntoCellInTx(tx, ctx, rawSpecs[0]!)
			)
				return true;
			const tblPos = tx.doc.positionOf(ctx.tableId);
			if (!tblPos || !isComplex) return false;
			const pType = tblPos.parent ? (tx.doc.block(tblPos.parent)?.type ?? null) : null;
			selectTail(
				ed,
				tx,
				tx
					.insert(
						tblPos.parent,
						tblPos.index + 1,
						rawSpecs.map((s) => cloneSpec(ed, s, pType))
					)
					.at(-1)
			);
			return true;
		},
		serialize(ed, ids, sliceId) {
			const d = ed.doc;
			const cellIds = ids.filter((id) => d.block(id)?.type === 'tableCell');
			if (
				cellIds.length <= 1 ||
				!ids.every((id) => /^table(?:Cell|Row)?$/.test(d.block(id)?.type ?? ''))
			)
				return null;
			const byRow = new Map<BlockId, { plain: string; html: string }[]>();
			for (const id of cellIds) {
				const rowId = d.parentOf(id);
				if (rowId) (byRow.get(rowId) ?? byRow.set(rowId, []).get(rowId)!).push(sliceId(id));
			}
			const rows = [...byRow.values()];
			return {
				plain: rows.map((row) => row.map((c) => c.plain).join('\t')).join('\n'),
				html: `<table>${rows.map((row) => `<tr>${row.map((c) => `<td>${c.html}</td>`).join('')}</tr>`).join('')}</table>`
			};
		}
	});
	let lastCell: BlockId | null = null;
	const offSel = pluginEditor.onSelection(() => {
		const ctx = findActiveCellContext(pluginEditor);
		if (ctx) lastCell = ctx.cellId;
	});

	const tableMenu = (ed: Editor, tableId: BlockId): readonly BlockMenuAction[] => {
		const d = ed.doc;
		const blk = d.block(tableId);
		if (blk?.type !== 'table') return [];
		const t = tableMenuLabels;
		const rows = d.children(tableId);
		const rawCtx = findActiveCellContext(ed);
		const ctx = rawCtx?.tableId === tableId ? rawCtx : findActiveCellContext(ed, false, lastCell);
		const hit = ctx?.tableId === tableId ? ctx : null;
		const rowIdx = hit ? hit.rowIndex : rows.length - 1;
		const colIdx = hit
			? hit.colIndex
			: rows.length
				? Math.max(0, d.children(rows[rowIdx]!).length - 1)
				: 0;
		const rowId = rows[rowIdx];
		const tog = (k: 'headerRow' | 'headerColumn' | 'fullWidth', slug: string) => {
			const isFw = k === 'fullWidth';
			const on = isFw ? blk.data[k] !== false : blk.data[k] === true;
			return [
				slug,
				t[k],
				`table.${slug}`,
				() => patchTable(ed, tableId, isFw ? { fullWidth: !on, columns: undefined } : { [k]: !on }),
				on
			] as const;
		};
		const specs: (readonly [string, string, string, () => boolean, boolean?])[] = [
			...(rowId
				? ([
						[
							'insert-row-above',
							t.insertRowAbove,
							'action.up',
							() => !!addTableRow(ed, tableId, rowIdx)
						],
						[
							'insert-row-below',
							t.insertRowBelow,
							'action.down',
							() => !!addTableRow(ed, tableId, rowIdx + 1)
						],
						[
							'insert-column-left',
							t.insertColumnLeft,
							'table.left',
							() => addTableColumn(ed, tableId, colIdx).length > 0
						],
						[
							'insert-column-right',
							t.insertColumnRight,
							'table.right',
							() => addTableColumn(ed, tableId, colIdx + 1).length > 0
						],
						['delete-row', t.deleteRow, 'action.delete', () => deleteTableRow(ed, rowId)],
						[
							'delete-column',
							t.deleteColumn,
							'action.delete',
							() => deleteTableColumn(ed, tableId, colIdx)
						],
						[
							'distribute-columns',
							t.distributeColumns,
							'table.distribute-columns',
							() => patchTable(ed, tableId, { columns: undefined })
						]
					] as const)
				: []),
			tog('headerRow', 'header-row'),
			tog('headerColumn', 'header-column'),
			tog('fullWidth', 'full-width')
		];
		return specs.map(([slug, label, icon, run, checked]) => ({
			id: `table.${slug}`,
			label,
			icon,
			run,
			...(checked === undefined ? {} : { checked })
		}));
	};

	return {
		onDestroy: offSel,
		blocks: {
			table: {
				tag: 'div',
				role: { container: true, table: true },
				defaultChild: 'tableRow',
				menu: tableMenu,
				blockAttrs: (b) => ({
					'data-edytor-table': '',
					...(b.data?.headerRow ? { 'data-edytor-table-header-row': 'true' } : {}),
					...(b.data?.headerColumn ? { 'data-edytor-table-header-column': 'true' } : {}),
					'data-edytor-table-full-width': b.data?.fullWidth === false ? 'false' : 'true'
				}),
				mount: (host, { block, editor: ed, childrenSlot }) => {
					const doc = host.ownerDocument;
					const scrollWrap = domEl(doc, 'div', {
						class: 'v9-table-scroll',
						'data-edytor-table-scroll': ''
					});
					scrollWrap.style.position = 'relative';
					childrenSlot.setAttribute('data-edytor-table-grid', '');
					let lastSig = '';

					const readColWidths = (b: { data?: Record<string, unknown> }, colCount: number) => {
						const raw = b.data?.columns;
						if (!Array.isArray(raw) || !raw.length) return null;
						return Array.from({ length: colCount }, (_, i) => {
							const e = raw[i];
							return clampW(typeof e === 'number' ? e : (e as { width?: unknown })?.width);
						});
					};

					const cellsOfRow = (row: Element) =>
						row.querySelectorAll<HTMLElement>(
							':scope > [data-edytor-children] > [data-edytor-type="tableCell"]'
						);
					const applyWidthsToDom = (widths: number[] | null) => {
						childrenSlot.style.width = widths ? `${widths.reduce((a, b) => a + b, 0)}px` : '';
						for (const row of childrenSlot.querySelectorAll(
							':scope > [data-edytor-type="tableRow"]'
						))
							cellsOfRow(row).forEach(
								(el, i) =>
									(el.style.width =
										el.style.minWidth =
										el.style.maxWidth =
											widths ? `${widths[i] ?? 120}px` : '')
							);
					};

					const rh = createResizeLayer(
						doc,
						'v9-table-resize-layer',
						childrenSlot,
						ed,
						(c) =>
							!!c.orderChanged.size &&
							(c.orderChanged.has(block.id) ||
								ed.doc.children(block.id).some((r) => c.orderChanged.has(r))),
						(force, clearHandles, resizeLayer, _cleanups, bind) => {
							const cur = ed.doc.block(block.id);
							if (!cur) return;
							const rows = ed.doc.children(block.id);
							if (!rows.length) return (clearHandles(), void (lastSig = ''));
							const colCount = ed.doc.children(rows[0]!).length;
							if (!colCount) return;
							if (force)
								applyWidthsToDom(
									readColWidths(cur, colCount) ??
										(cur.data?.fullWidth === false ? Array(colCount).fill(120) : null)
								);
							resizeLayer.hidden = ed.readonly;
							if (ed.readonly) return (clearHandles(), void (lastSig = 'ro'));
							const firstRow = childrenSlot.querySelector('[data-edytor-type="tableRow"]');
							const cellEls = firstRow ? [...cellsOfRow(firstRow)] : [];
							const gridRect = childrenSlot.getBoundingClientRect();
							if (!cellEls.length || gridRect.height <= 0) return;
							const colRight = (c: HTMLElement, left: number) =>
								c.getBoundingClientRect().right - left;
							const xs = cellEls.map((c) =>
								Math.min(
									Math.round(colRight(c, gridRect.left)),
									Math.max(0, Math.round(gridRect.width) - 5)
								)
							);
							const gh = Math.round(gridRect.height);
							const sig = `${gh}|${xs.join(',')}`;
							if (!force && sig === lastSig) return;
							lastSig = sig;
							clearHandles();
							cellEls.forEach((_, i) => {
								const band = domEl(doc, 'div', {
									'data-edytor-table-resize': String(i),
									'data-edytor-control': '',
									role: 'separator',
									'aria-orientation': 'vertical',
									'aria-label': tableMenuLabels.resize,
									style: `left:${xs[i]}px;height:${gh}px`
								});
								bind(band, (e) => {
									const startWidths = cellEls.map((c) => clampW(c.getBoundingClientRect().width));
									const cw = scrollWrap.clientWidth || gridRect.width || 600;
									const atFullWidth = Math.abs(startWidths.reduce((a, b) => a + b, 0) - cw) <= 4;
									let latest = [...startWidths];
									let moved = false;
									return {
										onMove: (me) => {
											const next = [...startWidths];
											const nextW = clampW(startWidths[i]! + me.clientX - e.clientX);
											next[i] = nextW;
											if (atFullWidth && i < startWidths.length - 1)
												next[i + 1] = Math.max(60, startWidths[i + 1]! - (nextW - startWidths[i]!));
											latest = next;
											moved = true;
											applyWidthsToDom(latest);
											band.style.left = `${colRight(cellEls[i]!, childrenSlot.getBoundingClientRect().left)}px`;
										},
										onEnd: (commit) => {
											if (commit && moved && !ed.readonly)
												setTableColumnWidths(ed, block.id, latest);
											else
												(applyWidthsToDom(readColWidths(ed.doc.block(block.id) ?? cur, colCount)),
													rh.run(true));
										}
									};
								});
								resizeLayer.appendChild(band);
							});
						}
					);
					scrollWrap.append(childrenSlot, rh.layer);
					host.appendChild(scrollWrap);
					return rh.lifecycle;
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
		keymap: (() => {
			const edge = (ed: Editor, end: boolean) => {
				const c = findActiveCellContext(ed);
				const s = ed.selection;
				return (
					!!c &&
					s?.kind === 'range' &&
					isCollapsed(s) &&
					(end ? s.anchor.offset >= ed.doc.lengthOf(c.cellId) : !s.anchor.offset)
				);
			};
			const stepCell = (d: -1 | 1) => (ed: Editor) => {
				const c = findActiveCellContext(ed);
				if (!c) return false;
				const next = c.cells[c.index + d];
				if (next) ed.setSelection(caret(next, 0));
				else if (d > 0) addTableRow(ed, c.tableId);
				return true;
			};
			return {
				enter: (ed: Editor) => !!findActiveCellContext(ed) && insertText(ed, '\n'),
				'mod+enter': (ed: Editor) => {
					const ctx = findActiveCellContext(ed);
					return (
						!!ctx &&
						!!ed.transact((tx) => {
							const pos = tx.doc.positionOf(ctx.tableId);
							return !!pos && !!insertDefaultInTx(ed, tx, pos.parent, pos.index + 1);
						})
					);
				},
				backspace: (ed: Editor) => edge(ed, false),
				delete: (ed: Editor) => edge(ed, true),
				arrowup: (ed: Editor, ev?: KeyboardEvent) => stepTableVertical(ed, ev, -1),
				arrowdown: (ed: Editor, ev?: KeyboardEvent) => stepTableVertical(ed, ev, 1),
				'shift+arrowup': (ed: Editor, ev?: KeyboardEvent) => stepTableVertical(ed, ev, -1, true),
				'shift+arrowdown': (ed: Editor, ev?: KeyboardEvent) => stepTableVertical(ed, ev, 1, true),
				tab: stepCell(1),
				'shift+tab': stepCell(-1)
			};
		})()
	};
};
