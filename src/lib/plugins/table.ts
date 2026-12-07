import { insertText } from '../commands/text.js';
import { nextId } from '../core/local.js';
import { caret, isCollapsed } from '../core/selection.js';
import type { BlockId, BlockMenuAction, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';
import { tableEnglish } from '../labels.js';
import { observeResize, startDrag } from '../utils/dom.js';
import { setAttrs } from './dom.js';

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

/** Set explicit pixel widths for a table's columns in a single atomic undo step (`data.columns`). */
export const setTableColumnWidths = (
	editor: Editor,
	tableId: BlockId,
	widths: readonly number[]
): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table') return false;
		const cleaned = widths.map((w) => Math.max(60, Math.round(Number(w) || 120)));
		tx.patch(tableId, { data: { columns: cleaned } });
		return true;
	});

const atCellEdgeLine = (ev: KeyboardEvent | undefined, cellId: BlockId, top: boolean): boolean => {
	const host = (ev?.target instanceof HTMLElement ? ev.target : null)?.closest?.(
		'[data-edytor]'
	) as HTMLElement | null;
	const cellEl = host?.querySelector(
		`[data-edytor-block="${cellId.replace(/"/g, '\\"')}"] [data-edytor-content]`
	) as HTMLElement | null;
	const dom = cellEl?.ownerDocument.getSelection();
	if (!cellEl || !dom || !dom.rangeCount) return true;
	const cr = dom.getRangeAt(0).getBoundingClientRect();
	const br = cellEl.getBoundingClientRect();
	const lh = cr.height || 18;
	return !(br.height > lh * 1.6 && (top ? cr.top - br.top : br.bottom - cr.bottom) > lh * 0.9);
};

const stepTableVertical = (ed: Editor, ev: KeyboardEvent | undefined, dir: -1 | 1): boolean => {
	const ctx = findActiveCellContext(ed);
	const sel = ed.selection;
	if (!ctx || sel?.kind !== 'range' || !isCollapsed(sel)) return false;
	const text = ed.doc.textOf(ctx.cellId);
	if (
		dir < 0
			? text.lastIndexOf('\n', sel.anchor.offset - 1) >= 0
			: text.indexOf('\n', sel.anchor.offset) >= 0
	)
		return false;
	if (!atCellEdgeLine(ev, ctx.cellId, dir < 0)) return false;
	const adjRow = ctx.rows[ctx.rowIndex + dir];
	if (adjRow) {
		const cells = ed.doc.children(adjRow);
		const target = cells[Math.min(ctx.colIndex, cells.length - 1)];
		if (target) {
			ed.setSelection(caret(target, dir < 0 ? ed.doc.lengthOf(target) : 0));
			return true;
		}
	}
	const ord = ed.doc.order();
	const tIdx = ed.doc.indexOf(ctx.tableId);
	for (let i = tIdx + dir; i >= 0 && i < ord.length; i += dir) {
		const id = ord[i]!;
		if (dir > 0) {
			let cur: BlockId | null = id;
			let inside = false;
			while (cur) {
				if (cur === ctx.tableId) {
					inside = true;
					break;
				}
				cur = ed.doc.parentOf(cur);
			}
			if (inside) continue;
		}
		const b = ed.doc.block(id);
		if (b && !ed.roleOf(b.type)?.container) {
			ed.setSelection(
				ed.roleOf(b.type)?.void
					? { kind: 'blocks', ids: [id] }
					: caret(id, dir < 0 ? ed.doc.lengthOf(id) : 0)
			);
			return true;
		}
	}
	if (dir > 0 && !ed.readonly) {
		ed.transact((tx) => {
			const [newId] = tx.insert(null, tx.doc.children(null).length, [
				{ type: ed.defaultBlockType }
			]);
			if (newId) tx.select(caret(newId, 0));
			return true;
		});
	}
	return true;
};

const patchTable = (editor: Editor, tableId: BlockId, data: Record<string, unknown>): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(tableId)?.type !== 'table') return false;
		tx.patch(tableId, { data });
		return true;
	});

/** Table plugin: registers `table`, `tableRow`, and `tableCell` blocks plus Tab / Shift+Tab / Arrow navigation and column resizing. */
export const tablePlugin = (): Plugin => (pluginEditor) => {
	let lastCell: BlockId | null = null;
	const offSel = pluginEditor.onSelection(() => {
		const ctx = findActiveCellContext(pluginEditor);
		if (ctx) lastCell = ctx.cellId;
	});

	const tableMenu = (ed: Editor, tableId: BlockId): readonly BlockMenuAction[] => {
		const blk = ed.doc.block(tableId);
		if (!blk || blk.type !== 'table') return [];
		const t = tableEnglish;
		const rows = ed.doc.children(tableId);
		const ctx = findActiveCellContext(ed);
		let rowIdx = rows.length - 1;
		let colIdx = rows.length ? Math.max(0, ed.doc.children(rows[rowIdx]!).length - 1) : 0;
		if (ctx?.tableId === tableId) {
			rowIdx = ctx.rowIndex;
			colIdx = ctx.colIndex;
		} else if (lastCell) {
			const rId = ed.doc.parentOf(lastCell);
			const rPos = rId && ed.doc.parentOf(rId) === tableId ? rows.indexOf(rId) : -1;
			if (rPos >= 0) {
				rowIdx = rPos;
				const cPos = ed.doc.children(rows[rPos]!).indexOf(lastCell);
				if (cPos >= 0) colIdx = cPos;
			}
		}
		const rowId = rows[rowIdx];
		const specs: readonly (readonly [string, string, string, () => boolean, boolean?])[] = [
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
			[
				'header-row',
				t.headerRow,
				'table.header-row',
				() => patchTable(ed, tableId, { headerRow: blk.data.headerRow !== true }),
				blk.data.headerRow === true
			],
			[
				'header-column',
				t.headerColumn,
				'table.header-column',
				() => patchTable(ed, tableId, { headerColumn: blk.data.headerColumn !== true }),
				blk.data.headerColumn === true
			],
			[
				'full-width',
				t.fullWidth,
				'table.full-width',
				() =>
					patchTable(ed, tableId, { fullWidth: blk.data.fullWidth === false, columns: undefined }),
				blk.data.fullWidth !== false
			]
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
					const win = doc.defaultView;
					const scrollWrap = doc.createElement('div');
					scrollWrap.className = 'v9-table-scroll';
					scrollWrap.setAttribute('data-edytor-table-scroll', '');
					scrollWrap.style.position = 'relative';
					childrenSlot.setAttribute('data-edytor-table-grid', '');
					scrollWrap.appendChild(childrenSlot);

					const resizeLayer = doc.createElement('div');
					resizeLayer.className = 'v9-table-resize-layer';
					resizeLayer.contentEditable = 'false';
					resizeLayer.setAttribute('data-edytor-control', '');
					scrollWrap.appendChild(resizeLayer);

					host.appendChild(scrollWrap);

					let cancelDrag: (() => void) | null = null;
					let lastSig = '';
					const handleCleanups: (() => void)[] = [];
					const clearHandles = () => {
						for (const fn of handleCleanups.splice(0)) fn();
						if (resizeLayer.childElementCount) resizeLayer.replaceChildren();
					};

					const readColWidths = (
						b: { data?: Record<string, unknown> },
						colCount: number
					): number[] | null => {
						const raw = b.data?.columns;
						if (!Array.isArray(raw) || raw.length === 0) return null;
						const widths: number[] = [];
						for (let i = 0; i < colCount; i++) {
							const entry = raw[i];
							const w =
								typeof entry === 'number'
									? entry
									: entry && typeof entry === 'object' && 'width' in entry
										? Number((entry as { width?: unknown }).width)
										: NaN;
							widths.push(Number.isFinite(w) && w >= 60 ? Math.round(w) : 120);
						}
						return widths;
					};

					const setCellW = (el: HTMLElement, v: string) => {
						if (el.style.width !== v) el.style.width = v;
						if (el.style.minWidth !== v) el.style.minWidth = v;
						if (el.style.maxWidth !== v) el.style.maxWidth = v;
					};

					const applyWidthsToDom = (widths: number[] | null) => {
						const rows = [...childrenSlot.children].filter(
							(c): c is HTMLElement =>
								c instanceof HTMLElement && c.getAttribute('data-edytor-type') === 'tableRow'
						);
						const totalPx = widths ? `${widths.reduce((a, b) => a + b, 0)}px` : '';
						if (childrenSlot.style.width !== totalPx) childrenSlot.style.width = totalPx;
						for (const row of rows) {
							const cells = row.querySelectorAll<HTMLElement>(
								':scope > [data-edytor-children] > [data-edytor-type="tableCell"]'
							);
							for (let i = 0; i < cells.length; i++) {
								setCellW(cells[i]!, widths ? `${widths[i] ?? 120}px` : '');
							}
						}
					};

					const syncHandles = (force = false) => {
						if (cancelDrag) return;
						const cur = ed.doc.block(block.id);
						if (!cur) return;
						const rows = ed.doc.children(block.id);
						if (!rows.length) {
							clearHandles();
							lastSig = '';
							return;
						}
						const colCount = ed.doc.children(rows[0]!).length;
						if (!colCount) return;

						if (force) {
							const explicit = readColWidths(cur, colCount);
							applyWidthsToDom(
								explicit ?? (cur.data?.fullWidth === false ? Array(colCount).fill(120) : null)
							);
						}

						if (ed.readonly) {
							clearHandles();
							resizeLayer.hidden = true;
							lastSig = 'ro';
							return;
						}
						resizeLayer.hidden = false;

						const firstRowEl = childrenSlot.querySelector<HTMLElement>(
							'[data-edytor-type="tableRow"]'
						);
						const cellEls = firstRowEl
							? [...firstRowEl.querySelectorAll<HTMLElement>('[data-edytor-type="tableCell"]')]
							: [];
						const gridRect = childrenSlot.getBoundingClientRect();
						if (!cellEls.length || gridRect.height <= 0) return;

						const xs = cellEls.map((c) =>
							Math.min(
								Math.round(c.getBoundingClientRect().right - gridRect.left),
								Math.max(0, Math.round(gridRect.width) - 5)
							)
						);
						const gh = Math.round(gridRect.height);
						const sig = `${gh}|${xs.join(',')}`;
						if (!force && sig === lastSig) return;
						lastSig = sig;
						clearHandles();

						for (let i = 0; i < cellEls.length; i++) {
							const x = xs[i]!;
							const band = doc.createElement('div');
							setAttrs(band, {
								'data-edytor-table-resize': String(i),
								'data-edytor-control': '',
								role: 'separator',
								'aria-orientation': 'vertical',
								'aria-label': `Resize column ${i + 1}`
							});
							band.style.left = `${x}px`;
							band.style.height = `${gh}px`;
							band.style.touchAction = 'none';

							const onDown = (e: PointerEvent) => {
								if (cancelDrag || e.button !== 0 || ed.readonly || !win) return;
								e.preventDefault();
								e.stopPropagation();
								const startX = e.clientX;
								const startWidths = cellEls.map((c) =>
									Math.max(60, Math.round(c.getBoundingClientRect().width || 120))
								);
								const containerW = scrollWrap.clientWidth || gridRect.width || 600;
								const origTotal = startWidths.reduce((a, b) => a + b, 0);
								const atFullWidth = origTotal >= containerW - 4 && origTotal <= containerW + 4;
								let latest = [...startWidths];
								let moved = false;
								band.setAttribute('data-dragging', 'true');

								cancelDrag = startDrag(
									band,
									e,
									(me) => {
										const dx = me.clientX - startX;
										const next = [...startWidths];
										const nextW = Math.max(60, Math.round(startWidths[i]! + dx));
										const actualDx = nextW - startWidths[i]!;
										next[i] = nextW;
										if (atFullWidth && i < startWidths.length - 1) {
											next[i + 1] = Math.max(60, startWidths[i + 1]! - actualDx);
										}
										latest = next;
										moved = true;
										applyWidthsToDom(latest);
										const ncr = cellEls[i]!.getBoundingClientRect();
										const ngr = childrenSlot.getBoundingClientRect();
										band.style.left = `${ncr.right - ngr.left}px`;
									},
									(commit) => {
										cancelDrag = null;
										band.removeAttribute('data-dragging');
										if (commit && moved && !ed.readonly) {
											setTableColumnWidths(ed, block.id, latest);
										} else {
											applyWidthsToDom(readColWidths(ed.doc.block(block.id) ?? cur, colCount));
											syncHandles(true);
										}
									}
								);
							};

							band.addEventListener('pointerdown', onDown);
							handleCleanups.push(() => band.removeEventListener('pointerdown', onDown));
							resizeLayer.appendChild(band);
						}
					};

					const offResize = observeResize(childrenSlot, () => syncHandles());

					const offChange = ed.onChange((c) => {
						if (
							c.orderChanged.size &&
							(c.orderChanged.has(block.id) ||
								ed.doc.children(block.id).some((r) => c.orderChanged.has(r)))
						) {
							syncHandles(true);
						}
					});
					queueMicrotask(() => syncHandles(true));

					return {
						update: () => {
							if (ed.readonly) cancelDrag?.();
							syncHandles(true);
						},
						destroy: () => {
							cancelDrag?.();
							clearHandles();
							offResize();
							offChange();
						}
					};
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
			arrowup: (ed, ev) => stepTableVertical(ed, ev, -1),
			arrowdown: (ed, ev) => stepTableVertical(ed, ev, 1),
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
	};
};
