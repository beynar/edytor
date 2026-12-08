import { findAncestor, isDescendantOf, registerColumnsNormalizer } from '../commands/text.js';
import { nextId } from '../core/local.js';
import { caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';
import { COLUMNS_RESIZE } from '../labels.js';
import { bindEvents } from '../view/domSelection.js';
import { attr } from '../view/render.js';
import { exitContainerVertical, registerVerticalExit } from '../view/navigation.js';
import { createResizeLayer, domEl, flowInsertPos, on } from './dom.js';
import { ensureShellDelete } from './shellDelete.js';

/** Normalize any `columns` layout whose columns were emptied inside the current transaction (1 atomic undo step). */
export const normalizeColumnsInTx = (
	tx: Tx,
	layoutId: BlockId | null
): readonly BlockId[] | null => {
	const pos =
		layoutId && tx.doc.block(layoutId)?.type === 'columns' ? tx.doc.positionOf(layoutId) : null;
	if (!pos) return null;
	const cols = tx.doc.children(layoutId!);
	const empty: BlockId[] = [];
	const live: BlockId[] = [];
	for (const cid of cols) (tx.doc.children(cid).length ? live : empty).push(cid);
	if (!empty.length && cols.length >= 2) return null;
	if (live.length <= 1) {
		const promoted = live[0] ? tx.doc.children(live[0]) : [];
		if (promoted.length) tx.move(promoted, pos.parent, pos.index);
		tx.remove([layoutId!], false);
		return promoted;
	}
	if (empty.length) tx.remove(empty, false);
	tx.patch(layoutId!, { data: { count: live.length } });
	return [];
};

const posWeight = (b?: { data?: Record<string, unknown> }) => {
	const w = b?.data?.width;
	return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 0;
};
const sumNums = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const resizePair = (weights: readonly number[], i: number, deltaFrac: number): number[] => {
	const sum = sumNums(weights) || 1;
	const minW = sum * 0.1;
	const pair = weights[i]! + weights[i + 1]!;
	const nextLeft = Math.max(minW, Math.min(pair - minW, weights[i]! + deltaFrac * sum));
	const next = [...weights];
	((next[i] = nextLeft), (next[i + 1] = pair - nextLeft));
	return next;
};

const makeCol = (defaultType: string) => {
	const paraId = nextId('b');
	return {
		paraId,
		spec: {
			id: nextId('b'),
			type: 'column',
			children: [{ id: paraId, type: defaultType }]
		} as BlockSpec & { id: BlockId }
	};
};

/** Insert a multi-column layout block (`count` columns, each seeded with an empty paragraph). */
export const insertColumns = (editor: Editor, count = 2): BlockId | undefined =>
	editor.transact((tx) => {
		const n = Math.max(1, Math.floor(count));
		const layoutId = nextId('b');
		const cols = Array.from({ length: n }, () => makeCol(editor.defaultBlockType));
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
			{ id: layoutId, type: 'columns', data: { count: n }, children: cols.map((c) => c.spec) }
		]);
		if (cols[0]) tx.select(caret(cols[0].paraId, 0));
		return layoutId;
	});

/** Append a new column (with an empty default paragraph) to an existing `columns` layout. */
export const addLayoutColumn = (editor: Editor, layoutId: BlockId): BlockId | undefined =>
	editor.transact((tx) => {
		if (tx.doc.block(layoutId)?.type !== 'columns') return undefined;
		const existing = tx.doc.children(layoutId);
		const { paraId, spec } = makeCol(editor.defaultBlockType);
		tx.insert(layoutId, existing.length, [spec]);
		tx.patch(layoutId, { data: { count: existing.length + 1 } });
		tx.select(caret(paraId, 0));
		return spec.id;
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
		if (
			cols.length < 2 ||
			cols.length !== widths.length ||
			widths.some((w) => !Number.isFinite(+w) || +w <= 0)
		)
			return false;
		cols.forEach((cid, i) =>
			tx.patch(cid, { data: { width: Math.round(widths[i]! * 10000) / 10000 } })
		);
		return true;
	});
	if (ok) editor.backend.stopCapturing();
	return ok;
};

const selectPromoted = (
	editor: Editor,
	tx: Tx,
	promoted: readonly BlockId[],
	layoutId: BlockId,
	colIds: readonly BlockId[]
) => {
	const sel = editor.selection;
	if (
		promoted.length &&
		(!sel ||
			(sel.kind === 'range' &&
				(sel.anchor.block === layoutId || colIds.includes(sel.anchor.block))))
	)
		tx.select(caret(promoted[0]!, 0));
};

/** Promote all blocks inside every column out to the layout's parent and remove the `columns` wrapper. */
export const dissolveColumns = (editor: Editor, layoutId: BlockId): boolean =>
	!!editor.transact((tx) => {
		const pos = tx.doc.block(layoutId)?.type === 'columns' ? tx.doc.positionOf(layoutId) : null;
		if (!pos) return false;
		const colIds = tx.doc.children(layoutId);
		const promoted = colIds.flatMap((c) => tx.doc.children(c));
		if (promoted.length) tx.move(promoted, pos.parent, pos.index);
		tx.remove([layoutId], false);
		selectPromoted(editor, tx, promoted, layoutId, colIds);
		return true;
	});

/** Multi-column layout plugin registering `columns` and `column` container blocks with proportional weights, resize handles, and responsive stacking (<480px). */
export const columnsPlugin = (): Plugin => (editor) => {
	ensureShellDelete(editor);
	registerColumnsNormalizer(editor, normalizeColumnsInTx);
	registerVerticalExit(editor, (ed, ord, edgeBlock, idx, dir, extend, onEdge, adjIdx, anchor) => {
		const d = ed.doc;
		const col = findAncestor(d, edgeBlock, (_, b) => b?.type === 'column');
		const layout = col ? d.parentOf(col) : null;
		return !col ||
			!layout ||
			d.block(layout)?.type !== 'columns' ||
			!onEdge ||
			(ord[adjIdx] && isDescendantOf(d, ord[adjIdx]!, col))
			? null
			: exitContainerVertical(ed, ord, layout, idx, dir, extend, anchor);
	});
	return {
		blocks: {
			columns: {
				tag: 'div',
				role: { container: true, layout: true },
				defaultChild: 'column',
				blockAttrs: (b) => ({
					class: 'v9-columns',
					'data-edytor-columns': '',
					'data-columns': String(b.data.count ?? 2)
				}),
				mount: (host, { block, editor: ed, childrenSlot }) => {
					const doc = host.ownerDocument;
					host.style.position = 'relative';
					host.appendChild(childrenSlot);

					let isNarrow = false;
					let lastSig = '';
					const getWeights = (colIds: readonly BlockId[]) =>
						colIds.map((id) => posWeight(ed.doc.block(id)) || 1 / colIds.length);
					const colElsOf = () => [
						...childrenSlot.querySelectorAll<HTMLElement>(':scope > [data-edytor-column]')
					];
					const midX = (l: HTMLElement, r: HTMLElement, hostLeft: number) => {
						const [lr, rr] = [l.getBoundingClientRect(), r.getBoundingClientRect()];
						return lr.width > 0 && rr.width > 0 ? (lr.right + rr.left) / 2 - hostLeft : -1;
					};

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
						const s = e.buttons === 1 && !rh.isDragging() ? doc.getSelection() : null;
						if (!s?.anchorNode) return;
						const cols = colElsOf();
						for (let i = 0; i < cols.length - 1; i++) {
							const col = cols[i]!;
							const lr = col.getBoundingClientRect();
							if (
								e.clientX > lr.right &&
								e.clientX < midX(col, cols[i + 1]!, 0) &&
								col.contains(s.anchorNode)
							) {
								for (const el of col.querySelectorAll<HTMLElement>('[data-edytor-content]')) {
									const b = el.getBoundingClientRect();
									if (e.clientY >= b.top && e.clientY <= b.bottom)
										return ((gapRow = [col, el]), clampGap());
								}
							}
						}
					};
					const offGap1 = on(host, 'mousemove', onGapMove as EventListener);
					const offGap2 = bindEvents(doc, [
						['selectionchange', clampGap],
						['mouseup', () => (gapRow = null)]
					]);

					const rh = createResizeLayer(
						doc,
						'v9-column-resize-layer',
						host,
						ed,
						(c) =>
							c.orderChanged.has(block.id) ||
							(!!c.dirty.size && ed.doc.children(block.id).some((id) => c.dirty.has(id))),
						(force, clearHandles, handlesLayer, handleCleanups, bind) => {
							const w = host.clientWidth;
							const nextNarrow = w > 0 && (isNarrow ? w < 500 : w < 480);
							if (nextNarrow !== isNarrow) {
								isNarrow = nextNarrow;
								attr(host, 'data-narrow', isNarrow ? 'true' : null);
							}
							handlesLayer.hidden = isNarrow || ed.readonly;
							if (ed.readonly || isNarrow)
								return (clearHandles(), void (lastSig = isNarrow ? 'n' : 'ro'));
							const colIds = ed.doc.children(block.id);
							if (colIds.length < 2) return (clearHandles(), void (lastSig = ''));
							const colEls = colElsOf();
							if (colEls.length !== colIds.length) return;
							const hostRect = host.getBoundingClientRect();
							const mids = colIds.slice(0, -1).map((_, i) => {
								const x = midX(colEls[i]!, colEls[i + 1]!, hostRect.left);
								return Math.round(x >= 0 ? x : ((i + 1) / colIds.length) * (hostRect.width || 100));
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
							const wSum = sumNums(curWeights) || 1;
							for (let i = 0; i < colIds.length - 1; i++) {
								const [leftEl, rightEl] = [colEls[i]!, colEls[i + 1]!];
								const sep = domEl(doc, 'div', {
									'data-edytor-column-resize': String(i),
									'data-edytor-control': '',
									role: 'separator',
									'aria-orientation': 'vertical',
									'aria-valuemin': '10',
									'aria-valuemax': '90',
									'aria-valuenow': String(Math.round((curWeights[i]! / wSum) * 100)),
									'aria-label': COLUMNS_RESIZE,
									style: `left:${mids[i]}px`
								});
								sep.tabIndex = 0;
								on(
									sep,
									'keydown',
									((ke: KeyboardEvent) => {
										const step = ke.shiftKey ? 0.05 : 0.02;
										const d = ke.key === 'ArrowLeft' ? -step : ke.key === 'ArrowRight' ? step : 0;
										if (!d || ed.readonly) return;
										ke.preventDefault();
										const curIds = ed.doc.children(block.id);
										if (curIds.length >= 2 && i < curIds.length - 1)
											setColumnWidths(ed, block.id, resizePair(getWeights(curIds), i, d));
									}) as EventListener,
									handleCleanups
								);
								bind(sep, (e) => {
									const curIds = ed.doc.children(block.id);
									if (curIds.length < 2 || i >= curIds.length - 1) return null;
									const startWeights = getWeights(curIds);
									const totalPx =
										sumNums(colEls.map((el) => el.getBoundingClientRect().width)) ||
										host.getBoundingClientRect().width ||
										600;
									const [origL, origR] = [leftEl.style.flex, rightEl.style.flex];
									let latest = [...startWeights];
									let moved = false;
									return {
										onMove: (me) => {
											if (ed.readonly) return rh.cancel();
											latest = resizePair(startWeights, i, (me.clientX - e.clientX) / totalPx);
											moved = true;
											leftEl.style.flex = `${latest[i]} 1 0`;
											rightEl.style.flex = `${latest[i + 1]} 1 0`;
											const x = midX(leftEl, rightEl, host.getBoundingClientRect().left);
											if (x >= 0) sep.style.left = `${x}px`;
										},
										onEnd: (commit) => {
											if (commit && moved && !ed.readonly) setColumnWidths(ed, block.id, latest);
											else
												((leftEl.style.flex = origL), (rightEl.style.flex = origR), rh.run(true));
										}
									};
								});
								handlesLayer.appendChild(sep);
								if (focused === String(i)) sep.focus();
							}
						},
						() => (offGap1(), offGap2())
					);
					host.appendChild(rh.layer);
					return rh.lifecycle;
				}
			},
			column: {
				tag: 'div',
				role: { container: true },
				defaultChild: 'paragraph',
				blockAttrs: (b) => {
					const w = posWeight(b);
					return {
						class: 'v9-column',
						'data-edytor-column': '',
						style: w ? `flex: ${w} 1 0` : null
					};
				}
			}
		},
		onChange(change) {
			const d = editor.doc;
			if (
				editor.readonly ||
				!change.local ||
				change.history ||
				change.origin === 'columns-normalize' ||
				(!change.removed.size &&
					![...change.orderChanged].some((pid) => pid && d.block(pid)?.type === 'column'))
			)
				return;

			for (const layoutId of [...d.order()]) {
				const layout = d.block(layoutId);
				if (layout?.type !== 'columns') continue;
				const cols = d.children(layoutId);
				if (
					!cols.some((cid) => !d.children(cid).length) &&
					cols.length >= 2 &&
					layout.data.count === cols.length
				)
					continue;
				editor.transact((tx) => {
					const promoted = normalizeColumnsInTx(tx, layoutId);
					if (promoted === null)
						return (
							layout.data.count !== cols.length &&
							(tx.patch(layoutId, { data: { count: cols.length } }), true)
						);
					selectPromoted(editor, tx, promoted, layoutId, cols);
					return true;
				}, 'columns-normalize');
			}
		}
	};
};
