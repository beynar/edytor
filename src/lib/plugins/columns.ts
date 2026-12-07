import { nextId } from '../core/local.js';
import { caret } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';
import { observeResize, startDrag } from '../utils/dom.js';
import { setAttrs } from './dom.js';

const insertionPosition = (editor: Editor, tx: Tx): { parent: BlockId | null; index: number } => {
	const sel = editor.selection;
	let anchorId: BlockId | null =
		sel?.kind === 'range'
			? sel.anchor.block
			: sel?.kind === 'blocks' && sel.ids.length
				? sel.ids[sel.ids.length - 1]!
				: null;
	// Never nest columns inside a column, table, or island: climb out to the nearest legal parent.
	while (anchorId) {
		const p = tx.doc.parentOf(anchorId);
		const pb = p ? tx.doc.block(p) : undefined;
		if (
			pb &&
			(['column', 'columns', 'tableRow', 'table'].includes(pb.type) ||
				editor.roleOf(pb.type)?.island ||
				editor.roleOf(pb.type)?.layout)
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
		const { parent, index } = insertionPosition(editor, tx);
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
): boolean =>
	!!editor.transact((tx) => {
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

					const handlesLayer = doc.createElement('div');
					handlesLayer.className = 'v9-column-resize-layer';
					handlesLayer.contentEditable = 'false';
					handlesLayer.setAttribute('data-edytor-control', '');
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
						const raw = colIds.map((id) => {
							const w = ed.doc.block(id)?.data?.width;
							return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : NaN;
						});
						const hasAny = raw.some((v) => !Number.isNaN(v));
						if (!hasAny) return colIds.map(() => 1 / colIds.length);
						const fallback = 1 / colIds.length;
						return raw.map((v) => (Number.isNaN(v) ? fallback : v));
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
						const colEls = [...childrenSlot.children].filter(
							(c): c is HTMLElement =>
								c instanceof HTMLElement && c.hasAttribute('data-edytor-column')
						);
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

						for (let i = 0; i < colIds.length - 1; i++) {
							const leftEl = colEls[i]!;
							const rightEl = colEls[i + 1]!;
							const midX = mids[i]!;

							const sep = doc.createElement('div');
							setAttrs(sep, {
								'data-edytor-column-resize': String(i),
								'data-edytor-control': '',
								role: 'separator',
								'aria-orientation': 'vertical',
								'aria-label': `Resize columns ${i + 1} and ${i + 2}`
							});
							sep.tabIndex = 0;
							sep.style.left = `${midX}px`;
							sep.style.touchAction = 'none';

							const adjustByFraction = (deltaFrac: number) => {
								if (ed.readonly) return;
								const curIds = ed.doc.children(block.id);
								if (curIds.length < 2 || i >= curIds.length - 1) return;
								const weights = getWeights(curIds);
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
								setColumnWidths(ed, block.id, next);
							};

							const onKeyDown = (ke: KeyboardEvent) => {
								const d = ke.key === 'ArrowLeft' ? -0.02 : ke.key === 'ArrowRight' ? 0.02 : 0;
								if (!d) return;
								ke.preventDefault();
								adjustByFraction(d);
							};

							const onPointerDown = (e: PointerEvent) => {
								if (draggingCleanup || e.button !== 0 || ed.readonly || !win) return;
								e.preventDefault();
								e.stopPropagation();
								const curIds = ed.doc.children(block.id);
								if (curIds.length < 2 || i >= curIds.length - 1) return;
								const startWeights = getWeights(curIds);
								const totalSum = startWeights.reduce((a, b) => a + b, 0) || 1;
								const minW = totalSum * 0.1;
								const pairSum = startWeights[i]! + startWeights[i + 1]!;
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
										const dx = me.clientX - startX;
										const deltaWeight = (dx / totalPx) * totalSum;
										const nextLeft = Math.max(
											minW,
											Math.min(pairSum - minW, startWeights[i]! + deltaWeight)
										);
										const nextRight = pairSum - nextLeft;
										latest = [...startWeights];
										latest[i] = nextLeft;
										latest[i + 1] = nextRight;
										moved = true;
										leftEl.style.flex = `${nextLeft} 1 0`;
										rightEl.style.flex = `${nextRight} 1 0`;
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
				const emptyCols = cols.filter((cid) => editor.doc.children(cid).length === 0);
				const nonEmptyCols = cols.filter((cid) => editor.doc.children(cid).length > 0);
				if (emptyCols.length === 0 && cols.length >= 2 && layout.data.count === cols.length) {
					continue;
				}
				editor.transact((tx) => {
					const pos = tx.doc.positionOf(layoutId);
					if (!pos) return false;
					if (nonEmptyCols.length === 0) {
						tx.remove([layoutId], false);
						return true;
					}
					if (nonEmptyCols.length === 1) {
						const promoted = tx.doc.children(nonEmptyCols[0]!);
						if (promoted.length) tx.move(promoted, pos.parent, pos.index);
						tx.remove([layoutId], false);
						const sel = editor.selection;
						const invalidSel =
							!sel ||
							(sel.kind === 'range' &&
								(sel.anchor.block === layoutId || cols.includes(sel.anchor.block)));
						if (promoted.length && invalidSel) tx.select(caret(promoted[0]!, 0));
						return true;
					}
					if (emptyCols.length) tx.remove(emptyCols, false);
					if (layout.data.count !== nonEmptyCols.length) {
						tx.patch(layoutId, { data: { count: nonEmptyCols.length } });
					}
					return true;
				}, 'columns-normalize');
			}
		}
	};
};
