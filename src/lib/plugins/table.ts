import { insertText } from '../commands/text.js';
import { nextId } from '../core/local.js';
import { caret, isCollapsed } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';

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

/** Table plugin: registers `table`, `tableRow`, and `tableCell` blocks plus Tab / Shift+Tab / Arrow navigation and column resizing. */
export const tablePlugin = (): Plugin => () => ({
	blocks: {
		table: {
			tag: 'div',
			role: { container: true, table: true },
			defaultChild: 'tableRow',
			blockAttrs: (b) => ({
				'data-edytor-table': '',
				...(b.data?.headerRow ? { 'data-edytor-table-header-row': 'true' } : {})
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

				const handleCleanups: (() => void)[] = [];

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

				const applyWidthsToDom = (widths: number[] | null) => {
					const rows = [...childrenSlot.children].filter(
						(c): c is HTMLElement =>
							c instanceof HTMLElement && c.getAttribute('data-edytor-type') === 'tableRow'
					);
					if (!widths) {
						childrenSlot.style.removeProperty('width');
						for (const row of rows) {
							const cells = row.querySelectorAll<HTMLElement>(
								':scope > [data-edytor-children] > [data-edytor-type="tableCell"]'
							);
							for (const cell of cells) {
								cell.style.removeProperty('width');
								cell.style.removeProperty('min-width');
								cell.style.removeProperty('max-width');
							}
						}
						return;
					}
					const total = widths.reduce((a, b) => a + b, 0);
					childrenSlot.style.width = `${total}px`;
					for (const row of rows) {
						const cells = row.querySelectorAll<HTMLElement>(
							':scope > [data-edytor-children] > [data-edytor-type="tableCell"]'
						);
						for (let i = 0; i < cells.length; i++) {
							const w = widths[i] ?? 120;
							cells[i]!.style.width = `${w}px`;
							cells[i]!.style.minWidth = `${w}px`;
							cells[i]!.style.maxWidth = `${w}px`;
						}
					}
				};

				const syncHandles = () => {
					for (const fn of handleCleanups.splice(0)) fn();
					resizeLayer.replaceChildren();
					const cur = ed.doc.block(block.id);
					if (!cur) return;
					const rows = ed.doc.children(block.id);
					if (!rows.length) return;
					const colCount = ed.doc.children(rows[0]!).length;
					if (!colCount) return;

					const explicit = readColWidths(cur, colCount);
					applyWidthsToDom(explicit);

					if (ed.readonly) {
						resizeLayer.hidden = true;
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

					for (let i = 0; i < cellEls.length; i++) {
						const cr = cellEls[i]!.getBoundingClientRect();
						const x = cr.right - gridRect.left;
						const band = doc.createElement('div');
						band.setAttribute('data-edytor-table-resize', String(i));
						band.setAttribute('data-edytor-control', '');
						band.setAttribute('role', 'separator');
						band.setAttribute('aria-orientation', 'vertical');
						band.setAttribute('aria-label', `Resize column ${i + 1}`);
						band.style.left = `${x}px`;
						band.style.height = `${gridRect.height}px`;

						const onDown = (e: PointerEvent) => {
							if (e.button !== 0 || ed.readonly || !win) return;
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

							const finish = (commit: boolean) => {
								win.removeEventListener('pointermove', onMove, true);
								win.removeEventListener('pointerup', onUp, true);
								win.removeEventListener('keydown', onEsc, true);
								band.removeAttribute('data-dragging');
								if (commit && moved && !ed.readonly) {
									setTableColumnWidths(ed, block.id, latest);
								} else {
									applyWidthsToDom(readColWidths(ed.doc.block(block.id) ?? cur, colCount));
									syncHandles();
								}
							};

							const onMove = (me: PointerEvent) => {
								const dx = me.clientX - startX;
								const next = [...startWidths];
								const nextW = Math.max(60, Math.round(startWidths[i]! + dx));
								const actualDx = nextW - startWidths[i]!;
								next[i] = nextW;
								// When table fills container and dragging an interior border, balance with neighbor column
								if (atFullWidth && i < startWidths.length - 1) {
									const nb = Math.max(60, startWidths[i + 1]! - actualDx);
									next[i + 1] = nb;
								}
								latest = next;
								moved = true;
								applyWidthsToDom(latest);
								const ncr = cellEls[i]!.getBoundingClientRect();
								const ngr = childrenSlot.getBoundingClientRect();
								band.style.left = `${ncr.right - ngr.left}px`;
							};
							const onUp = () => finish(true);
							const onEsc = (ke: KeyboardEvent) => {
								if (ke.key === 'Escape') {
									ke.preventDefault();
									finish(false);
								}
							};
							win.addEventListener('pointermove', onMove, true);
							win.addEventListener('pointerup', onUp, true);
							win.addEventListener('keydown', onEsc, true);
						};

						band.addEventListener('pointerdown', onDown);
						handleCleanups.push(() => band.removeEventListener('pointerdown', onDown));
						resizeLayer.appendChild(band);
					}
				};

				const ro =
					typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => syncHandles()) : null;
				ro?.observe(scrollWrap);
				const offSub = ed.subscribe(() => syncHandles());
				queueMicrotask(syncHandles);

				return {
					update: () => syncHandles(),
					destroy: () => {
						for (const fn of handleCleanups.splice(0)) fn();
						ro?.disconnect();
						offSub();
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
		arrowup: (ed, ev) => {
			const ctx = findActiveCellContext(ed);
			const sel = ed.selection;
			if (!ctx || sel?.kind !== 'range' || !isCollapsed(sel)) return false;
			const text = ed.doc.textOf(ctx.cellId);
			// Only leave cell upward if caret is on the first hard & visual line of the cell.
			if (text.lastIndexOf('\n', sel.anchor.offset - 1) >= 0) return false;
			const targetEl = ev?.target instanceof HTMLElement ? ev.target : null;
			const host = targetEl?.closest?.('[data-edytor]') as HTMLElement | null;
			const cellEl = host?.querySelector(
				`[data-edytor-block="${ctx.cellId.replace(/"/g, '\\"')}"] [data-edytor-content]`
			) as HTMLElement | null;
			const dom = cellEl?.ownerDocument.getSelection();
			if (cellEl && dom && dom.rangeCount > 0) {
				const cr = dom.getRangeAt(0).getBoundingClientRect();
				const br = cellEl.getBoundingClientRect();
				const lh = cr.height || 18;
				if (br.height > lh * 1.6 && cr.top - br.top > lh * 0.9) return false;
			}
			if (ctx.rowIndex > 0) {
				const prevRow = ctx.rows[ctx.rowIndex - 1]!;
				const prevCells = ed.doc.children(prevRow);
				const target = prevCells[Math.min(ctx.colIndex, prevCells.length - 1)];
				if (target) {
					ed.setSelection(caret(target, ed.doc.lengthOf(target)));
					return true;
				}
			}
			// On row 0: exit above the entire table (never jump sideways to another cell).
			const ord = ed.doc.order();
			const tIdx = ed.doc.indexOf(ctx.tableId);
			for (let i = tIdx - 1; i >= 0; i--) {
				const id = ord[i]!;
				const b = ed.doc.block(id);
				if (b && !ed.roleOf(b.type)?.container) {
					ed.setSelection(
						ed.roleOf(b.type)?.void ? { kind: 'blocks', ids: [id] } : caret(id, ed.doc.lengthOf(id))
					);
					return true;
				}
			}
			return true;
		},
		arrowdown: (ed, ev) => {
			const ctx = findActiveCellContext(ed);
			const sel = ed.selection;
			if (!ctx || sel?.kind !== 'range' || !isCollapsed(sel)) return false;
			const text = ed.doc.textOf(ctx.cellId);
			// Only leave cell downward if caret is on the last hard & visual line of the cell.
			if (text.indexOf('\n', sel.anchor.offset) >= 0) return false;
			const targetEl = ev?.target instanceof HTMLElement ? ev.target : null;
			const host = targetEl?.closest?.('[data-edytor]') as HTMLElement | null;
			const cellEl = host?.querySelector(
				`[data-edytor-block="${ctx.cellId.replace(/"/g, '\\"')}"] [data-edytor-content]`
			) as HTMLElement | null;
			const dom = cellEl?.ownerDocument.getSelection();
			if (cellEl && dom && dom.rangeCount > 0) {
				const cr = dom.getRangeAt(0).getBoundingClientRect();
				const br = cellEl.getBoundingClientRect();
				const lh = cr.height || 18;
				if (br.height > lh * 1.6 && br.bottom - cr.bottom > lh * 0.9) return false;
			}
			if (ctx.rowIndex + 1 < ctx.rows.length) {
				const nextRow = ctx.rows[ctx.rowIndex + 1]!;
				const nextCells = ed.doc.children(nextRow);
				const target = nextCells[Math.min(ctx.colIndex, nextCells.length - 1)];
				if (target) {
					ed.setSelection(caret(target, 0));
					return true;
				}
			}
			// On last row: exit below the entire table (never jump sideways to next cell).
			// If table is last in doc, append a trailing top-level paragraph.
			const ord = ed.doc.order();
			const isInTable = (id: BlockId) => {
				let cur: BlockId | null = id;
				while (cur) {
					if (cur === ctx.tableId) return true;
					cur = ed.doc.parentOf(cur);
				}
				return false;
			};
			const tIdx = ed.doc.indexOf(ctx.tableId);
			for (let i = tIdx + 1; i < ord.length; i++) {
				const id = ord[i]!;
				if (isInTable(id)) continue;
				const b = ed.doc.block(id);
				if (b && !ed.roleOf(b.type)?.container) {
					ed.setSelection(ed.roleOf(b.type)?.void ? { kind: 'blocks', ids: [id] } : caret(id, 0));
					return true;
				}
			}
			if (!ed.readonly) {
				ed.transact((tx) => {
					const kids = tx.doc.children(null);
					const [newId] = tx.insert(null, kids.length, [{ type: ed.defaultBlockType }]);
					if (newId) tx.select(caret(newId, 0));
					return true;
				});
			}
			return true;
		},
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
});
