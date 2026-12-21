import { childrenOf, blockOf, selectionOf, roleFor } from '../core/access.js';
import { isReadonly } from '../core/editor.js';
import { findAncestor, isDescendantOf } from '../commands/text.js';
import { nextId } from '../core/local.js';
import { caret, isRange } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';
import { COLUMNS_RESIZE } from '../labels.js';
import { prevent, clamp } from '../utils/dom.js';
import {
	activeElOf,
	bindEvents,
	CONTENT_ATTR,
	edAttr,
	ga,
	getSelectionFor
} from '../view/domSelection.js';
import { exitContainerVertical, registerVerticalExit } from '../view/navigation.js';
import { attr } from '../view/render.js';
import {
	controlText,
	createResizeLayer,
	flowInsertPos,
	on,
	rect,
	stopCap,
	sumNums
} from './dom.js';
import { ensureShellDelete } from './shellDelete.js';

const COL = 'column';
const COL_ATTR = edAttr(COL);
const RATTR = `${COL_ATTR}-resize`;
const { round } = Math;
const flex = (w: number) => `${w} 1 0`;
const isCols = (b?: { type: string }) => b?.type === 'columns';
const posNum = (v: unknown) => (Number.isFinite(v) && (v as number) > 0 ? (v as number) : 0);
const unwrapCols = (
	tx: Tx,
	layoutId: BlockId,
	pos: { parent: BlockId | null; index: number },
	cols: readonly BlockId[]
) => {
	const promoted = cols.flatMap((c) => childrenOf(tx.doc, c));
	if (promoted.length) tx.move(promoted, pos.parent, pos.index);
	tx.remove([layoutId], false);
	return promoted;
};

/** Normalize any `columns` layout whose columns were emptied inside the current transaction (1 atomic undo step). */
export const normalizeColumnsInTx = (
	tx: Tx,
	layoutId: BlockId | null
): readonly BlockId[] | null => {
	const d = tx.doc,
		pos = layoutId && isCols(d.block(layoutId)) ? d.positionOf(layoutId) : null;
	if (!pos) return null;
	const cols = d.children(layoutId!);
	if (cols.some((cid) => d.block(cid)?.type !== COL)) return null;
	const empty: BlockId[] = [];
	const live: BlockId[] = [];
	for (const cid of cols) (d.children(cid).length ? live : empty).push(cid);
	if (live.length <= 1) return unwrapCols(tx, layoutId!, pos, live);
	if (!empty.length && d.block(layoutId!)!.data.count === live.length) return null;
	if (empty.length) tx.remove(empty, false);
	return (tx.patch(layoutId!, { data: { count: live.length } }), []);
};

const resizePair = (weights: readonly number[], i: number, deltaFrac: number): number[] => {
	const sum = sumNums(weights) || 1;
	const minW = sum * 0.1;
	const pair = weights[i]! + weights[i + 1]!;
	const nextLeft = clamp(weights[i]! + deltaFrac * sum, minW, pair - minW);
	const next = [...weights];
	((next[i] = nextLeft), (next[i + 1] = pair - nextLeft));
	return next;
};

const makeCol = (defaultType: string): [BlockId, BlockSpec & { id: BlockId }] => {
	const paraId = nextId('b');
	return [
		paraId,
		{ id: nextId('b'), type: 'column', children: [{ id: paraId, type: defaultType }] }
	];
};

/** Insert a multi-column layout block (`count` columns, each seeded with an empty paragraph). */
export const insertColumns = (editor: Editor, count = 2): BlockId | undefined =>
	editor.transact((tx) => {
		const n = Math.max(1, Math.floor(count));
		const layoutId = nextId('b');
		const cols = Array.from({ length: n }, () => makeCol(editor.defaultBlockType));
		const { parent, index } = flowInsertPos(editor, tx, (_bt, pt) => {
			const r = pt ? roleFor(editor, pt) : undefined;
			return !!pt && (/^(?:columns?|table(?:Row)?)$/.test(pt) || !!(r?.island || r?.layout));
		});
		tx.insert(parent, index, [
			{ id: layoutId, type: 'columns', data: { count: n }, children: cols.map((c) => c[1]) }
		]);
		if (cols[0]) tx.select(caret(cols[0][0], 0));
		return layoutId;
	});

/** Append a new column (with an empty default paragraph) to an existing `columns` layout. */
export const addLayoutColumn = (editor: Editor, layoutId: BlockId): BlockId | undefined =>
	editor.transact((tx) => {
		const d = tx.doc;
		if (!isCols(d.block(layoutId))) return undefined;
		const n = d.children(layoutId).length;
		const [paraId, spec] = makeCol(editor.defaultBlockType);
		tx.insert(layoutId, n, [spec]);
		tx.patch(layoutId, { data: { count: n + 1 } });
		tx.select(caret(paraId, 0));
		return spec.id;
	});

/** Set proportional width weights (`data.width`) for a layout's columns in a single atomic undo step. */
export const setColumnWidths = (
	editor: Editor,
	layoutId: BlockId,
	widths: readonly number[]
): boolean => {
	stopCap(editor);
	const ok = !!editor.transact((tx) => {
		const d = tx.doc,
			cols = isCols(d.block(layoutId)) ? d.children(layoutId) : null;
		if (
			!cols ||
			cols.length < 2 ||
			cols.length !== widths.length ||
			widths.some((w) => !posNum(+w))
		)
			return false;
		cols.forEach((cid, i) => tx.patch(cid, { data: { width: round(widths[i]! * 1e4) / 1e4 } }));
		return true;
	});
	if (ok) stopCap(editor);
	return ok;
};

const selectPromoted = (
	editor: Editor,
	tx: Tx,
	promoted: readonly BlockId[],
	layoutId: BlockId,
	colIds: readonly BlockId[]
) => {
	const sel = tx.selection ?? selectionOf(editor);
	const b = isRange(sel) ? sel.anchor.block : null;
	if (
		promoted.length &&
		(!sel || (b && (b === layoutId || colIds.includes(b) || !blockOf(tx.doc, b))))
	)
		tx.select(caret(promoted[0]!, 0));
};

/** Promote all blocks inside every column out to the layout's parent and remove the `columns` wrapper. */
export const dissolveColumns = (editor: Editor, layoutId: BlockId): boolean =>
	!!editor.transact((tx) => {
		const d = tx.doc,
			pos = isCols(d.block(layoutId)) ? d.positionOf(layoutId) : null;
		if (!pos) return false;
		const colIds = d.children(layoutId);
		selectPromoted(editor, tx, unwrapCols(tx, layoutId, pos, colIds), layoutId, colIds);
		return true;
	});

/** Multi-column layout plugin registering `columns` and `column` container blocks with proportional weights, resize handles, and responsive stacking (<480px). */
export const columnsPlugin = (): Plugin => (editor) => {
	ensureShellDelete(editor);
	registerVerticalExit(editor, (ed, ord, edgeBlock, idx, dir, extend, onEdge, adjIdx, anchor) => {
		const d = ed.doc,
			col = onEdge ? findAncestor(d, edgeBlock, (_, b) => b?.type === COL) : null,
			layout = col && d.parentOf(col);
		return !layout ||
			!isCols(d.block(layout)) ||
			(ord[adjIdx] && isDescendantOf(d, ord[adjIdx]!, col!))
			? null
			: exitContainerVertical(ed, ord, layout, idx, dir, extend, anchor);
	});
	return {
		blocks: {
			columns: {
				tag: 'div',
				role: { container: true, layout: true },
				defaultChild: COL,
				blockAttrs: (b) => ({
					class: 'v9-columns',
					[`${COL_ATTR}s`]: '',
					'data-columns': `${b.data.count ?? 2}`
				}),
				mount: (host, { block, editor: ed, childrenSlot }) => {
					const d = ed.doc;
					host.style.position = 'relative';

					let isNarrow = false,
						lastCols = '';
					const colsOf = () => d.children(block.id),
						getWeights = (colIds: readonly BlockId[]) =>
							colIds.map((id) => posNum(d.block(id)?.data.width) || 1 / colIds.length),
						colElsOf = () => [
							...childrenSlot.querySelectorAll<HTMLElement>(`:scope > [${COL_ATTR}]`)
						],
						midX = (l: HTMLElement, r: HTMLElement, hostLeft = 0) => {
							const lr = rect(l),
								rr = rect(r);
							return lr.width > 0 && rr.width > 0 ? (lr.right + rr.left) / 2 - hostLeft : -1;
						};

					// Clamp Chromium flex-gap selection when dragging into the left half of a column gap.
					let gapRow: [HTMLElement, HTMLElement] | null = null;
					const clampGap = () => {
						const s = gapRow && getSelectionFor(host);
						if (s && gapRow![0].contains(s.anchorNode) && !gapRow![0].contains(s.focusNode))
							s.extend(gapRow![1], gapRow![1].childNodes.length);
					};
					const offGap1 = on(host, 'mousemove', ((e: MouseEvent) => {
						gapRow = null;
						const s = e.buttons === 1 && !rh.isDragging() ? getSelectionFor(host) : null;
						if (!s?.anchorNode) return;
						const cols = colElsOf();
						for (let i = 0; i < cols.length - 1; i++) {
							const col = cols[i]!;
							if (
								col.contains(s.anchorNode) &&
								e.clientX > rect(col).right &&
								e.clientX < midX(col, cols[i + 1]!)
							) {
								for (const el of col.querySelectorAll<HTMLElement>(`[${CONTENT_ATTR}]`)) {
									const b = rect(el);
									if (e.clientY >= b.top && e.clientY <= b.bottom)
										return ((gapRow = [col, el]), clampGap());
								}
							}
						}
					}) as EventListener);
					const offGap2 = bindEvents(host.ownerDocument, {
						selectionchange: clampGap,
						mouseup: () => (gapRow = null)
					});

					const rh = createResizeLayer(
						'v9-column-resize-layer',
						host,
						ed,
						(c) =>
							c.orderChanged.has(block.id) ||
							(!!c.dirty.size && colsOf().some((id) => c.dirty.has(id))),
						(force, clearHandles, handlesLayer, handleCleanups, addHandle) => {
							const w = host.clientWidth,
								nextNarrow = w > 0 && w < (isNarrow ? 500 : 480);
							if (nextNarrow !== isNarrow)
								((isNarrow = nextNarrow), attr(host, 'data-narrow', isNarrow ? 'true' : null));
							const colIds = colsOf(),
								n = colIds.length - 1;
							if ((handlesLayer.hidden = isNarrow || isReadonly(ed)) || n < 1)
								return (clearHandles(), void (lastCols = ''));
							const colEls = colElsOf();
							if (colEls.length !== colIds.length) return;
							const hr = rect(host),
								midAt = (i: number) => {
									const x = midX(colEls[i]!, colEls[i + 1]!, hr.left);
									return round(x >= 0 ? x : ((i + 1) / colIds.length) * (hr.width || 100));
								},
								key = `${colIds}`;
							if (!force && key === lastCols) {
								for (let i = 0; i < n; i++)
									(handlesLayer.children[i] as HTMLElement).style.left = `${midAt(i)}px`;
								return;
							}
							lastCols = key;
							const act = activeElOf(host),
								focused = act && handlesLayer.contains(act) ? ga(act, RATTR) : null;
							clearHandles();
							const curWeights = getWeights(colIds),
								wSum = sumNums(curWeights) || 1,
								commitWidths = (ws: readonly number[]) => {
									if (ws.some((w) => !posNum(+w))) return;
									stopCap(ed);
									ed.transact((tx) => {
										const cs = colsOf();
										if (cs.length === ws.length)
											cs.forEach((cid, j) =>
												tx.patch(cid, { data: { width: round(ws[j]! * 1e4) / 1e4 } })
											);
									});
									stopCap(ed);
								};
							for (let i = 0; i < n; i++) {
								const leftEl = colEls[i]!,
									rightEl = colEls[i + 1]!,
									flexPair = (l: string, r: string) => (
										(leftEl.style.flex = l),
										(rightEl.style.flex = r)
									),
									idx = `${i}`,
									sep = addHandle(
										{
											[RATTR]: idx,
											tabindex: '0',
											'aria-valuemin': '10',
											'aria-valuemax': '90',
											'aria-valuenow': `${round((curWeights[i]! / wSum) * 100)}`,
											'aria-label': controlText(ed, COLUMNS_RESIZE),
											style: `left:${midAt(i)}px`
										},
										(e) => {
											const curIds = colsOf();
											if (i >= curIds.length - 1) return null;
											const startWeights = getWeights(curIds),
												totalPx =
													sumNums(colEls.map((el) => rect(el).width)) || rect(host).width || 600,
												origL = leftEl.style.flex,
												origR = rightEl.style.flex;
											let latest = startWeights;
											return {
												onMove: (me) => {
													if (isReadonly(ed)) return rh.cancel();
													latest = resizePair(startWeights, i, (me.clientX - e.clientX) / totalPx);
													flexPair(flex(latest[i]!), flex(latest[i + 1]!));
													const x = midX(leftEl, rightEl, rect(host).left);
													if (x >= 0) sep.style.left = `${x}px`;
												},
												onEnd: (commit) =>
													commit && latest !== startWeights && !isReadonly(ed)
														? commitWidths(latest)
														: (flexPair(origL, origR), rh.run(true))
											};
										}
									);
								on(
									sep,
									'keydown',
									((ke: KeyboardEvent) => {
										const step = ke.shiftKey ? 0.05 : 0.02,
											delta = ke.key === 'ArrowLeft' ? -step : ke.key === 'ArrowRight' ? step : 0;
										if (!delta || isReadonly(ed)) return;
										prevent(ke);
										const curIds = colsOf();
										if (i < curIds.length - 1)
											commitWidths(resizePair(getWeights(curIds), i, delta));
									}) as EventListener,
									handleCleanups
								);
								if (focused === idx) sep.focus({ preventScroll: true });
							}
						},
						() => (offGap1(), offGap2())
					);
					host.append(childrenSlot, rh.layer);
					return rh.lifecycle;
				}
			},
			[COL]: {
				tag: 'div',
				role: { container: true },
				defaultChild: 'paragraph',
				blockAttrs: (b) => {
					const w = posNum(b.data.width);
					return {
						class: 'v9-column',
						[COL_ATTR]: '',
						style: w ? `flex: ${flex(w)}` : null
					};
				}
			}
		},
		normalize(tx, touched) {
			const d = tx.doc;
			const layouts = new Set<BlockId>();
			for (const id of touched) {
				const lid = id && (isCols(d.block(id)) ? id : findAncestor(d, id, (_, b) => isCols(b)));
				if (lid) layouts.add(lid);
			}
			const repaired: BlockId[] = [];
			for (const layoutId of [...layouts].sort((a, b) => d.indexOf(b) - d.indexOf(a))) {
				if (repaired.some((c) => isDescendantOf(d, c, layoutId))) continue;
				const cols = d.children(layoutId);
				const promoted = normalizeColumnsInTx(tx, layoutId);
				if (promoted) {
					repaired.push(layoutId);
					selectPromoted(editor, tx, promoted, layoutId, cols);
				}
			}
		}
	};
};
