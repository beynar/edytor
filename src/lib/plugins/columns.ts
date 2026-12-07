import { normalizeColumnsInTx } from '../commands/text.js';
import { nextId } from '../core/local.js';
import { caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin } from '../core/types.js';
import { columnsEnglish } from '../labels.js';
import { observeResize, startDrag } from '../utils/dom.js';
import { domEl, flowInsertPos, setAttrs } from './dom.js';

/** Insert a multi-column layout block (`count` columns, each seeded with an empty paragraph). */
export const insertColumns = (editor: Editor, count = 2): BlockId | undefined =>
	editor.transact((tx) => {
		const n = Math.max(1, Math.floor(count));
		const layoutId = nextId('b');
		let firstParaId: BlockId | undefined;
		const colSpecs: BlockSpec[] = Array.from({ length: n }, () => {
			const paraId = nextId('b');
			firstParaId ??= paraId;
			return {
				id: nextId('b'),
				type: 'column',
				children: [{ id: paraId, type: editor.defaultBlockType }]
			};
		});
		const { parent, index } = flowInsertPos(
			editor,
			tx,
			(_bt, pt) =>
				!!pt &&
				(['column', 'columns', 'tableRow', 'table'].includes(pt) ||
					!!editor.roleOf(pt)?.island ||
					!!editor.roleOf(pt)?.layout)
		);
		tx.insert(parent, index, [
			{ id: layoutId, type: 'columns', data: { count: n }, children: colSpecs }
		]);
		if (firstParaId) tx.select(caret(firstParaId, 0));
		return layoutId;
	});

/** Append a new column (with an empty default paragraph) to an existing `columns` layout. */
export const addLayoutColumn = (editor: Editor, layoutId: BlockId): BlockId | undefined =>
	editor.transact((tx) => {
		if (tx.doc.block(layoutId)?.type !== 'columns') return undefined;
		const existing = tx.doc.children(layoutId);
		const colId = nextId('b');
		const paraId = nextId('b');
		tx.insert(layoutId, existing.length, [
			{
				id: colId,
				type: 'column',
				children: [{ id: paraId, type: editor.defaultBlockType }]
			}
		]);
		tx.patch(layoutId, { data: { count: existing.length + 1 } });
		tx.select(caret(paraId, 0));
		return colId;
	});

/** Set proportional width weights (`data.width`) for a layout's columns in a single atomic undo step. */
export const setColumnWidths = (
	editor: Editor,
	layoutId: BlockId,
	widths: readonly number[]
): boolean => {
	editor.backend.stopCapturing();
	const ok = !!editor.transact((tx) => {
		if (tx.doc.block(layoutId)?.type !== 'columns') return false;
		const cols = tx.doc.children(layoutId);
		if (cols.length < 2 || cols.length !== widths.length) return false;
		for (let i = 0; i < cols.length; i++) {
			const w = Number(widths[i]);
			if (!Number.isFinite(w) || w <= 0) return false;
		}
		for (let i = 0; i < cols.length; i++) {
			tx.patch(cols[i]!, { data: { width: Math.round(widths[i]! * 10000) / 10000 } });
		}
		return true;
	});
	if (ok) editor.backend.stopCapturing();
	return ok;
};

/** Promote all blocks inside every column out to the layout's parent and remove the `columns` wrapper. */
export const dissolveColumns = (editor: Editor, layoutId: BlockId): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(layoutId)?.type !== 'columns') return false;
		const pos = tx.doc.positionOf(layoutId);
		if (!pos) return false;

		const colIds = tx.doc.children(layoutId);
		const promoted: BlockId[] = [];
		for (const colId of colIds) {
			promoted.push(...tx.doc.children(colId));
		}

		if (promoted.length) {
			tx.move(promoted, pos.parent, pos.index);
		}
		tx.remove([layoutId], false);

		const sel = editor.selection;
		const removingSel =
			sel?.kind === 'range' && (sel.anchor.block === layoutId || colIds.includes(sel.anchor.block));
		if (promoted.length && (!sel || removingSel)) {
			tx.select(caret(promoted[0]!, 0));
		}
		return true;
	});

/** Multi-column layout plugin registering `columns` and `column` container blocks with proportional weights, resize handles, and responsive stacking (<480px). */
export const columnsPlugin = (): Plugin => (editor) => {
	const layoutIds = new Set<BlockId>();
	for (const id of editor.doc.order()) {
		if (editor.doc.block(id)?.type === 'columns') layoutIds.add(id);
	}
	return {
		blocks: {
			columns: {
				tag: 'div',
				class: 'v9-columns',
				role: { container: true, layout: true },
				defaultChild: 'column',
				blockAttrs: (b) => ({
					class: 'v9-columns',
					'data-edytor-columns': '',
					'data-columns': String(b.data.count ?? 2)
				}),
				mount: (host, { block, editor: ed, childrenSlot }) => {
					const doc = host.ownerDocument;
					const win = doc.defaultView;
					host.style.position = 'relative';
					host.appendChild(childrenSlot);

					const handlesLayer = domEl(doc, 'div', {
						class: 'v9-column-resize-layer',
						'data-edytor-control': ''
					});
					handlesLayer.contentEditable = 'false';
					host.appendChild(handlesLayer);

					let draggingCleanup: (() => void) | null = null;
					let isNarrow = false;
					let lastSig = '';
					const handleCleanups: (() => void)[] = [];
					const clearHandles = () => {
						for (const fn of handleCleanups.splice(0)) fn();
						if (handlesLayer.childElementCount) handlesLayer.replaceChildren();
					};

					const getWeights = (colIds: readonly BlockId[]): number[] => {
						const fallback = 1 / colIds.length;
						return colIds.map((id) => {
							const w = ed.doc.block(id)?.data?.width;
							return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : fallback;
						});
					};

					const updateNarrow = () => {
						const w = host.clientWidth;
						// Hysteresis (enter < 480, exit >= 500) prevents scrollbar-width oscillation across the breakpoint.
						const next = w > 0 && (isNarrow ? w < 500 : w < 480);
						if (next !== isNarrow) {
							isNarrow = next;
							if (next) host.setAttribute('data-narrow', 'true');
							else host.removeAttribute('data-narrow');
						}
						handlesLayer.hidden = isNarrow || ed.readonly;
					};

					const colElsOf = () =>
						[...childrenSlot.children].filter(
							(c): c is HTMLElement =>
								c instanceof HTMLElement && c.hasAttribute('data-edytor-column')
						);

					const syncHandles = (force = false) => {
						if (draggingCleanup) return;
						updateNarrow();
						if (ed.readonly || isNarrow) {
							clearHandles();
							lastSig = isNarrow ? 'n' : 'ro';
							return;
						}

						const colIds = ed.doc.children(block.id);
						if (colIds.length < 2) {
							clearHandles();
							lastSig = '';
							return;
						}
						const colEls = colElsOf();
						if (colEls.length !== colIds.length) return;
						const hostRect = host.getBoundingClientRect();
						const mids = colIds.slice(0, -1).map((_, i) => {
							const lr = colEls[i]!.getBoundingClientRect();
							const rr = colEls[i + 1]!.getBoundingClientRect();
							return Math.round(
								lr.width > 0 && rr.width > 0
									? (lr.right + rr.left) / 2 - hostRect.left
									: ((i + 1) / colIds.length) * (hostRect.width || 100)
							);
						});
						const sig = `${colIds.join(',')}|${mids.join(',')}`;
						if (!force && sig === lastSig) return;
						lastSig = sig;

						const focused =
							doc.activeElement instanceof HTMLElement && handlesLayer.contains(doc.activeElement)
								? doc.activeElement.getAttribute('data-edytor-column-resize')
								: null;
						clearHandles();

						const curWeights = getWeights(colIds);
						const wSum = curWeights.reduce((a, b) => a + b, 0) || 1;
						for (let i = 0; i < colIds.length - 1; i++) {
							const leftEl = colEls[i]!;
							const rightEl = colEls[i + 1]!;
							const midX = mids[i]!;
							const pct = Math.round((curWeights[i]! / wSum) * 100);

							const sep = doc.createElement('div');
							setAttrs(sep, {
								'data-edytor-column-resize': String(i),
								'data-edytor-control': '',
								role: 'separator',
								'aria-orientation': 'vertical',
								'aria-valuemin': '10',
								'aria-valuemax': '90',
								'aria-valuenow': String(pct),
								'aria-label': columnsEnglish.resize
							});
							sep.tabIndex = 0;
							sep.style.left = `${midX}px`;
							sep.style.touchAction = 'none';

							const resizePair = (weights: number[], deltaFrac: number): number[] => {
								const sum = weights.reduce((a, b) => a + b, 0) || 1;
								const minW = sum * 0.1;
								const pair = weights[i]! + weights[i + 1]!;
								const nextLeft = Math.max(
									minW,
									Math.min(pair - minW, weights[i]! + deltaFrac * sum)
								);
								const next = [...weights];
								next[i] = nextLeft;
								next[i + 1] = pair - nextLeft;
								return next;
							};

							const onKeyDown = (ke: KeyboardEvent) => {
								const step = ke.shiftKey ? 0.05 : 0.02;
								const d = ke.key === 'ArrowLeft' ? -step : ke.key === 'ArrowRight' ? step : 0;
								if (!d || ed.readonly) return;
								ke.preventDefault();
								const curIds = ed.doc.children(block.id);
								if (curIds.length >= 2 && i < curIds.length - 1) {
									setColumnWidths(ed, block.id, resizePair(getWeights(curIds), d));
								}
							};

							const onPointerDown = (e: PointerEvent) => {
								if (draggingCleanup || e.button !== 0 || ed.readonly || !win) return;
								e.preventDefault();
								e.stopPropagation();
								const curIds = ed.doc.children(block.id);
								if (curIds.length < 2 || i >= curIds.length - 1) return;
								const startWeights = getWeights(curIds);
								const startX = e.clientX;
								const totalPx =
									colEls.reduce((acc, el) => acc + el.getBoundingClientRect().width, 0) ||
									host.getBoundingClientRect().width ||
									600;
								const origLeftFlex = leftEl.style.flex;
								const origRightFlex = rightEl.style.flex;
								let latest = [...startWeights];
								let moved = false;
								sep.setAttribute('data-dragging', 'true');

								draggingCleanup = startDrag(
									sep,
									e,
									(me) => {
										if (ed.readonly) {
											draggingCleanup?.();
											return;
										}
										latest = resizePair(startWeights, (me.clientX - startX) / totalPx);
										moved = true;
										leftEl.style.flex = `${latest[i]} 1 0`;
										rightEl.style.flex = `${latest[i + 1]} 1 0`;
										const nlr = leftEl.getBoundingClientRect();
										const nrr = rightEl.getBoundingClientRect();
										const nhr = host.getBoundingClientRect();
										if (nlr.width > 0 && nrr.width > 0) {
											sep.style.left = `${(nlr.right + nrr.left) / 2 - nhr.left}px`;
										}
									},
									(commit) => {
										draggingCleanup = null;
										sep.removeAttribute('data-dragging');
										if (commit && moved && !ed.readonly) {
											setColumnWidths(ed, block.id, latest);
										} else {
											leftEl.style.flex = origLeftFlex;
											rightEl.style.flex = origRightFlex;
											syncHandles(true);
										}
									}
								);
							};

							sep.addEventListener('keydown', onKeyDown);
							sep.addEventListener('pointerdown', onPointerDown);
							handleCleanups.push(() => {
								sep.removeEventListener('keydown', onKeyDown);
								sep.removeEventListener('pointerdown', onPointerDown);
							});
							handlesLayer.appendChild(sep);
							if (focused === String(i)) sep.focus();
						}
					};

					const offResize = observeResize(host, () => syncHandles());

					// Clamp Chromium flex-gap selection when dragging into the left half of a column gap.
					let gapRow: [HTMLElement, HTMLElement] | null = null;
					const clampGap = () => {
						const s = gapRow && doc.getSelection();
						if (
							!s?.anchorNode ||
							!gapRow![0].contains(s.anchorNode) ||
							(s.focusNode && gapRow![0].contains(s.focusNode))
						)
							return;
						const r = doc.createRange();
						r.selectNodeContents(gapRow![1]);
						s.extend(r.endContainer, r.endOffset);
					};
					const onGapMove = (e: MouseEvent) => {
						gapRow = null;
						const s = e.buttons === 1 && !draggingCleanup ? doc.getSelection() : null;
						if (!s?.anchorNode) return;
						const cols = colElsOf();
						for (let i = 0; i < cols.length - 1; i++) {
							const col = cols[i]!;
							const lr = col.getBoundingClientRect();
							if (
								e.clientX > lr.right &&
								e.clientX < (lr.right + cols[i + 1]!.getBoundingClientRect().left) / 2 &&
								col.contains(s.anchorNode)
							) {
								for (const el of col.querySelectorAll<HTMLElement>('[data-edytor-content]')) {
									const b = el.getBoundingClientRect();
									if (e.clientY >= b.top && e.clientY <= b.bottom) {
										gapRow = [col, el];
										clampGap();
										return;
									}
								}
							}
						}
					};
					const clearGap = () => (gapRow = null);
					const bindGap = (m: 'addEventListener' | 'removeEventListener') => {
						host[m]('mousemove', onGapMove as EventListener);
						doc[m]('selectionchange', clampGap);
						doc[m]('mouseup', clearGap);
					};
					bindGap('addEventListener');

					const offChange = ed.onChange((c) => {
						if (
							c.orderChanged.has(block.id) ||
							(c.dirty.size && ed.doc.children(block.id).some((id) => c.dirty.has(id)))
						) {
							syncHandles(true);
						}
					});
					queueMicrotask(() => syncHandles(true));

					return {
						update: () => {
							if (ed.readonly) draggingCleanup?.();
							syncHandles(true);
						},
						destroy: () => {
							draggingCleanup?.();
							clearHandles();
							bindGap('removeEventListener');
							offResize();
							offChange();
						}
					};
				}
			},
			column: {
				tag: 'div',
				class: 'v9-column',
				role: { container: true },
				defaultChild: 'paragraph',
				blockAttrs: (b) => {
					const w = b.data?.width;
					const style =
						typeof w === 'number' && Number.isFinite(w) && w > 0 ? `flex: ${w} 1 0` : null;
					return {
						class: 'v9-column',
						'data-edytor-column': '',
						...(style ? { style } : { style: null })
					};
				}
			}
		},
		onChange(change) {
			for (const id of change.removed) layoutIds.delete(id);
			for (const id of change.dirty) {
				if (editor.doc.block(id)?.type === 'columns') layoutIds.add(id);
				else layoutIds.delete(id);
			}
			if (
				editor.readonly ||
				!change.local ||
				change.history ||
				change.origin === 'columns-normalize' ||
				!layoutIds.size
			) {
				return;
			}
			let touchedColumn = change.removed.size > 0;
			if (!touchedColumn && change.orderChanged.size > 0) {
				for (const pid of change.orderChanged) {
					if (pid !== null && editor.doc.block(pid)?.type === 'column') {
						touchedColumn = true;
						break;
					}
				}
			}
			if (!touchedColumn) return;

			for (const layoutId of [...layoutIds]) {
				const layout = editor.doc.block(layoutId);
				if (!layout) continue;
				const cols = editor.doc.children(layoutId);
				const hasEmpty = cols.some((cid) => editor.doc.children(cid).length === 0);
				if (!hasEmpty && cols.length >= 2 && layout.data.count === cols.length) continue;
				editor.transact((tx) => {
					const promoted = normalizeColumnsInTx(tx, layoutId);
					if (promoted === null) {
						if (layout.data.count !== cols.length) {
							tx.patch(layoutId, { data: { count: cols.length } });
							return true;
						}
						return false;
					}
					const sel = editor.selection;
					const invalidSel =
						!sel ||
						(sel.kind === 'range' &&
							(sel.anchor.block === layoutId || cols.includes(sel.anchor.block)));
					if (promoted.length && invalidSel) tx.select(caret(promoted[0]!, 0));
					return true;
				}, 'columns-normalize');
			}
		}
	};
};
