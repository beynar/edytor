import { nestBlock, unnestBlock } from '../commands/blocks.js';
import { nextId } from '../core/local.js';
import { blocksInRange, blocksSelection, isCollapsed, orderedRange } from '../core/selection.js';
import type { BlockId, DocView, Editor, Plugin, Tx } from '../core/types.js';
import { BLOCK_ATTR } from '../view/domSelection.js';
import { createOverlay, type RectLike } from '../view/overlay.js';
import { canUploadFile, insertUploadedFiles } from './media.js';

export type DropPlacement = 'before' | 'after' | 'inside' | 'left' | 'right';

export type DropTarget = {
	readonly blockId: BlockId;
	readonly placement: DropPlacement;
	readonly parent: BlockId | null;
	readonly index: number;
	readonly rect: RectLike;
};

export type BlockDndHandle = {
	startDrag(blockId: BlockId | readonly BlockId[]): readonly BlockId[];
	destroy(): void;
};

const DND_MIME = 'application/x-v9-blocks';

const isSelfOrDescendant = (
	doc: DocView,
	candidate: BlockId,
	ancestors: ReadonlySet<BlockId>
): boolean => {
	let cur: BlockId | null = candidate;
	while (cur !== null) {
		if (ancestors.has(cur)) return true;
		cur = doc.parentOf(cur);
	}
	return false;
};

/** Normalize a set of block IDs: live only, top-level roots (no redundant descendants), sorted in display order. */
const normalizeMoveIds = (doc: DocView, raw: readonly BlockId[]): BlockId[] => {
	const live = new Set(raw.filter((id) => doc.block(id) !== undefined));
	if (!live.size) return [];
	const roots: BlockId[] = [];
	for (const id of live) {
		let cur = doc.parentOf(id);
		let nested = false;
		while (cur !== null) {
			if (live.has(cur)) {
				nested = true;
				break;
			}
			cur = doc.parentOf(cur);
		}
		if (!nested) roots.push(id);
	}
	roots.sort((a, b) => doc.indexOf(a) - doc.indexOf(b));
	return roots;
};

const collectEnclosingLayouts = (doc: DocView, ids: readonly BlockId[]): Set<BlockId> => {
	const layouts = new Set<BlockId>();
	for (const id of ids) {
		let cur = doc.parentOf(id);
		while (cur !== null) {
			if (doc.block(cur)?.type === 'columns') layouts.add(cur);
			cur = doc.parentOf(cur);
		}
	}
	return layouts;
};

const normalizeLayoutsInTx = (tx: Tx, layoutIds: ReadonlySet<BlockId>) => {
	for (const layoutId of layoutIds) {
		if (tx.doc.block(layoutId)?.type !== 'columns') continue;
		const pos = tx.doc.positionOf(layoutId);
		if (!pos) continue;
		const cols = tx.doc.children(layoutId);
		const emptyCols = cols.filter((cid) => tx.doc.children(cid).length === 0);
		const nonEmptyCols = cols.filter((cid) => tx.doc.children(cid).length > 0);
		if (emptyCols.length === 0 && cols.length >= 2) continue;
		if (nonEmptyCols.length === 0) {
			tx.remove([layoutId], false);
		} else if (nonEmptyCols.length === 1) {
			const promoted = tx.doc.children(nonEmptyCols[0]!);
			if (promoted.length) tx.move(promoted, pos.parent, pos.index);
			tx.remove([layoutId], false);
		} else {
			if (emptyCols.length) tx.remove(emptyCols, false);
			tx.patch(layoutId, { data: { count: nonEmptyCols.length } });
		}
	}
};

/**
 * Backend-agnostic move to a pre-removal sibling index `preIndex` under `parent`.
 * Normalizes any emptied source `columns` layouts atomically inside the same undo step.
 */
const commitMove = (
	editor: Editor,
	rawIds: readonly BlockId[],
	parent: BlockId | null,
	preIndex: number,
	selectMoved = false
): boolean => {
	if (editor.readonly) return false;
	const ids = normalizeMoveIds(editor.doc, rawIds);
	if (!ids.length) return false;
	if (!editor.canPlace(ids, parent)) return false;
	const moving = new Set(ids);
	if (parent !== null && isSelfOrDescendant(editor.doc, parent, moving)) return false;

	const siblings = editor.doc.children(parent);
	const clampedPre = Math.max(0, Math.min(preIndex, siblings.length));
	let beforeMoving = 0;
	for (let i = 0; i < clampedPre; i++) {
		if (moving.has(siblings[i]!)) beforeMoving++;
	}
	const postIndex = clampedPre - beforeMoving;

	// Skip no-op moves where order is already identical
	const remaining = siblings.filter((id) => !moving.has(id));
	const expected = [...remaining.slice(0, postIndex), ...ids, ...remaining.slice(postIndex)];
	if (expected.length === siblings.length && expected.every((id, i) => id === siblings[i])) {
		return false;
	}

	const srcLayouts = collectEnclosingLayouts(editor.doc, ids);
	return !!editor.transact((tx) => {
		tx.move(ids, parent, clampedPre);
		normalizeLayoutsInTx(tx, srcLayouts);
		if (selectMoved) tx.select(blocksSelection(ids));
		return true;
	});
};

const hasLayoutInSubtree = (editor: Editor, id: BlockId): boolean => {
	const b = editor.doc.block(id);
	if (!b) return false;
	if (editor.roleOf(b.type)?.layout) return true;
	return editor.doc.children(id).some((kid) => hasLayoutInSubtree(editor, kid));
};

/** Drop `rawIds` beside `targetId` (`left` or `right`), creating or extending a `columns` layout. */
const commitBesideMove = (
	editor: Editor,
	rawIds: readonly BlockId[],
	targetId: BlockId,
	side: 'left' | 'right'
): boolean => {
	if (editor.readonly || !editor.blocks.has('columns')) return false;
	const ids = normalizeMoveIds(editor.doc, rawIds);
	if (!ids.length) return false;
	if (!editor.canPlace(ids, null) || ids.some((id) => hasLayoutInSubtree(editor, id))) return false;
	const targetBlk = editor.doc.block(targetId);
	if (!targetBlk || targetBlk.type === 'tableCell' || targetBlk.type === 'tableRow') return false;
	const moving = new Set(ids);
	if (isSelfOrDescendant(editor.doc, targetId, moving)) return false;

	const srcLayouts = collectEnclosingLayouts(editor.doc, ids);
	return !!editor.transact((tx) => {
		const targetPos = tx.doc.positionOf(targetId);
		if (!targetPos) return false;

		// If target is already inside a column of a `columns` layout, add a new column beside it.
		const parentBlock = targetPos.parent ? tx.doc.block(targetPos.parent) : undefined;
		if (parentBlock?.type === 'column') {
			const colPos = tx.doc.positionOf(parentBlock.id);
			const layout = colPos?.parent ? tx.doc.block(colPos.parent) : undefined;
			if (colPos && layout?.type === 'columns') {
				const newColId = nextId('b');
				const insertAt = side === 'left' ? colPos.index : colPos.index + 1;
				tx.insert(layout.id, insertAt, [{ id: newColId, type: 'column' }]);
				tx.move(ids, newColId, 0);
				srcLayouts.add(layout.id);
				normalizeLayoutsInTx(tx, srcLayouts);
				if (tx.doc.block(layout.id)) {
					tx.patch(layout.id, { data: { count: tx.doc.children(layout.id).length } });
				}
				tx.select(blocksSelection(ids));
				return true;
			}
		}

		// Otherwise wrap target + dragged block(s) in a 2-column `columns` layout.
		const layoutId = nextId('b');
		const leftColId = nextId('b');
		const rightColId = nextId('b');
		tx.insert(targetPos.parent, targetPos.index, [
			{
				id: layoutId,
				type: 'columns',
				data: { count: 2 },
				children: [
					{ id: leftColId, type: 'column' },
					{ id: rightColId, type: 'column' }
				]
			}
		]);
		if (side === 'left') {
			tx.move(ids, leftColId, 0);
			tx.move([targetId], rightColId, 0);
		} else {
			tx.move([targetId], leftColId, 0);
			tx.move(ids, rightColId, 0);
		}
		normalizeLayoutsInTx(tx, srcLayouts);
		tx.select(blocksSelection(ids));
		return true;
	});
};

const NESTABLE_TYPES = new Set([
	'paragraph',
	'heading',
	'toggle',
	'callout',
	'bullet',
	'ordered',
	'todo',
	'quote'
]);
const NO_BESIDE_TYPES = new Set(['columns', 'column', 'table', 'tableRow', 'tableCell']);

const dropReachPx = (host: HTMLElement): number => {
	const raw = host.ownerDocument.defaultView
		?.getComputedStyle?.(host)
		?.getPropertyValue('--edytor-drop-reach')
		?.trim();
	const n = raw ? Number.parseFloat(raw) : NaN;
	return Number.isFinite(n) && n >= 0 ? n : 240;
};

/** Move the currently selected block(s) up (-1) or down (+1) among their siblings. */
export const moveSelectedBlocks = (editor: Editor, dir: -1 | 1): boolean => {
	if (editor.readonly) return false;
	const sel = editor.selection;
	if (!sel) return false;

	const raw =
		sel.kind === 'blocks'
			? sel.ids
			: (() => {
					const r = orderedRange(editor.doc, sel);
					return r ? blocksInRange(editor.doc, r.start, r.end) : [];
				})();
	const ids = normalizeMoveIds(editor.doc, raw);
	if (!ids.length) return false;

	const parent = editor.doc.parentOf(ids[0]!);
	if (!ids.every((id) => editor.doc.parentOf(id) === parent)) return false;
	const siblings = editor.doc.children(parent);
	const firstIdx = siblings.indexOf(ids[0]!);
	const lastIdx = siblings.indexOf(ids[ids.length - 1]!);
	if (firstIdx < 0 || lastIdx < 0) return false;

	if (dir < 0) {
		if (firstIdx <= 0) return false;
		return commitMove(editor, ids, parent, firstIdx - 1);
	}
	if (lastIdx >= siblings.length - 1) return false;
	return commitMove(editor, ids, parent, lastIdx + 2);
};

const ownRowRect = (el: HTMLElement): RectLike => {
	const r = el.getBoundingClientRect();
	const child = el.querySelector(`[${BLOCK_ATTR}]`) as HTMLElement | null;
	if (child) {
		const cr = child.getBoundingClientRect();
		if (cr.height > 0 && cr.top >= r.top && cr.top < r.bottom) {
			return { top: r.top, left: r.left, width: r.width, height: Math.max(1, cr.top - r.top) };
		}
	}
	return r;
};

/** Compute `before` / `after` / `inside` / `left` / `right` drop target given pointer coords. */
export const computeDropTarget = (
	editor: Editor,
	host: HTMLElement,
	eventTarget: EventTarget | null,
	clientY: number,
	draggingIds: readonly BlockId[],
	clientX?: number
): DropTarget | null => {
	const moving = new Set(draggingIds);
	const doc = host.ownerDocument;
	let blockEl: HTMLElement | null = null;

	const resolveDropBlockEl = (cand: HTMLElement | null): HTMLElement | null => {
		let cur = cand;
		while (cur && host.contains(cur)) {
			const id = cur.getAttribute(BLOCK_ATTR);
			const b = id ? editor.doc.block(id) : undefined;
			if (!b) return null;
			// Table cells/rows are inside a table island/container: climb to the enclosing table.
			if (b.type === 'tableCell' || b.type === 'tableRow') {
				cur = cur.parentElement?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
				continue;
			}
			if (b.type === 'columns' || b.type === 'column') return null;
			return cur;
		}
		return null;
	};

	// 1. In real browsers with clientX, hit-test accurately with elementsFromPoint first.
	if (clientX !== undefined && typeof doc.elementsFromPoint === 'function') {
		for (const hit of doc.elementsFromPoint(clientX, clientY)) {
			const cand = resolveDropBlockEl(hit.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null);
			if (!cand) continue;
			const id = cand.getAttribute(BLOCK_ATTR);
			if (!id) continue;
			// Directly over a block being dragged: show no drop target rather than jumping to a sibling.
			if (isSelfOrDescendant(editor.doc, id, moving)) return null;
			blockEl = cand;
			break;
		}
	}

	// 2. Fallback to eventTarget (synthetic DragEvents in jsdom / tests).
	if (!blockEl && eventTarget instanceof Node && host.contains(eventTarget)) {
		const el =
			eventTarget.nodeType === 1 ? (eventTarget as HTMLElement) : eventTarget.parentElement;
		const cand = resolveDropBlockEl((el?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null) ?? null);
		if (cand) {
			const id = cand.getAttribute(BLOCK_ATTR);
			if (id && isSelfOrDescendant(editor.doc, id, moving)) return null;
			blockEl = cand;
		}
	}

	// 3. Margin fallback: find the vertically nearest non-container block inside host.
	if (!blockEl || !host.contains(blockEl)) {
		const all = host.querySelectorAll(`[${BLOCK_ATTR}]`);
		let bestDist = Infinity;
		for (let i = 0; i < all.length; i++) {
			const el = all[i] as HTMLElement;
			const id = el.getAttribute(BLOCK_ATTR);
			if (!id || isSelfOrDescendant(editor.doc, id, moving)) continue;
			const b = editor.doc.block(id);
			if (
				b &&
				(b.type === 'columns' ||
					b.type === 'column' ||
					b.type === 'tableRow' ||
					b.type === 'tableCell')
			)
				continue;
			const r = ownRowRect(el);
			if (r.height <= 0 && r.width <= 0) continue;
			// If pointer is vertically inside this block's band (and horizontally aligned in columns), prefer it.
			if (clientX !== undefined && b && editor.doc.parentOf(id)) {
				const pType = editor.doc.block(editor.doc.parentOf(id)!)?.type;
				const colReach = Math.max(48, Math.min(120, dropReachPx(host) / 2));
				if (
					pType === 'column' &&
					(clientX < r.left - colReach || clientX > r.left + r.width + colReach)
				)
					continue;
			}
			const dist =
				clientY >= r.top && clientY <= r.top + r.height
					? 0
					: Math.min(Math.abs(clientY - r.top), Math.abs(clientY - (r.top + r.height)));
			if (dist < bestDist) {
				bestDist = dist;
				blockEl = el;
			}
		}
	}
	if (!blockEl) return null;

	const blockId = blockEl.getAttribute(BLOCK_ATTR);
	if (!blockId) return null;
	const blk = editor.doc.block(blockId);
	const pos = editor.doc.positionOf(blockId);
	if (!blk || !pos) return null;
	if (isSelfOrDescendant(editor.doc, blockId, moving)) return null;

	const rowRect = ownRowRect(blockEl);
	const h = rowRect.height || 1;
	const ratio = (clientY - rowRect.top) / h;
	const role = editor.roleOf(blk.type);
	const isVoid = !!role?.void;
	const isIsland = !!role?.island;
	const isTable = !!role?.table;

	let placement: DropPlacement;
	const inNarrowLayout = !!blockEl.closest('[data-edytor-columns][data-narrow="true"]');
	const hostNarrow = host.clientWidth > 0 && host.clientWidth < 480;
	if (clientX !== undefined) {
		const canBeside =
			!inNarrowLayout &&
			!hostNarrow &&
			editor.blocks.has('columns') &&
			!NO_BESIDE_TYPES.has(blk.type) &&
			draggingIds.length > 0 &&
			editor.canPlace(draggingIds, null) &&
			!draggingIds.some((id) => hasLayoutInSubtree(editor, id));
		const inVertBand = clientY >= rowRect.top - 4 && clientY <= rowRect.top + rowRect.height + 4;
		const rightZone = Math.max(28, rowRect.width * 0.12);
		if (
			canBeside &&
			inVertBand &&
			clientX >= rowRect.left + rowRect.width - rightZone &&
			clientX <= rowRect.left + rowRect.width + 120
		) {
			placement = 'right';
		} else if (
			canBeside &&
			inVertBand &&
			clientX < rowRect.left - 44 &&
			clientX >= rowRect.left - 140
		) {
			placement = 'left';
		} else if (ratio < 0.5) {
			placement = 'before';
		} else if (
			!isVoid &&
			!isIsland &&
			!isTable &&
			NESTABLE_TYPES.has(blk.type) &&
			clientX > rowRect.left + 28 &&
			(draggingIds.length === 0 || editor.canPlace(draggingIds, blockId))
		) {
			placement = 'inside';
		} else {
			placement = 'after';
		}
	} else if (isVoid || isIsland || isTable) {
		placement = ratio < 0.5 ? 'before' : 'after';
	} else if (ratio < 0.25) {
		placement = 'before';
	} else if (ratio > 0.75) {
		placement = 'after';
	} else {
		placement =
			draggingIds.length === 0 || editor.canPlace(draggingIds, blockId) ? 'inside' : 'after';
	}

	let parent = placement === 'inside' ? blockId : pos.parent;
	let index =
		placement === 'inside'
			? // Lower half of an expanded parent with existing visible children inserts before the first child (`index: 0`)
				editor.doc.children(blockId).length > 0 && !(blk.type === 'toggle' && !blk.data?.open)
				? 0
				: editor.doc.children(blockId).length
			: placement === 'before'
				? pos.index
				: pos.index + 1;
	let outdentEl: HTMLElement = blockEl;

	// Pointer-X ancestor level picking when dropping `'after'` the last child of a nested parent:
	// sliding the pointer left past a parent's indent edge outdents to that ancestor's level.
	if (placement === 'after' && clientX !== undefined && parent !== null) {
		let curId: BlockId = blockId;
		let curParent: BlockId | null = parent;
		while (curParent !== null) {
			const pBlk = editor.doc.block(curParent);
			if (!pBlk || editor.roleOf(pBlk.type)?.container) break;
			const siblings = editor.doc.children(curParent);
			if (siblings[siblings.length - 1] !== curId) break;
			const curEl = host.querySelector(
				`[${BLOCK_ATTR}="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(curId) : curId}"]`
			) as HTMLElement | null;
			const pEl = host.querySelector(
				`[${BLOCK_ATTR}="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(curParent) : curParent}"]`
			) as HTMLElement | null;
			if (!curEl || !pEl) break;
			const curLeft = curEl.getBoundingClientRect().left;
			const pLeft = pEl.getBoundingClientRect().left;
			if (clientX >= (curLeft + pLeft) / 2) break;
			const pPos = editor.doc.positionOf(curParent);
			if (!pPos) break;
			curId = curParent;
			parent = pPos.parent;
			index = pPos.index + 1;
			curParent = pPos.parent;
			outdentEl = pEl;
		}
	}

	if (parent !== null && isSelfOrDescendant(editor.doc, parent, moving)) return null;
	if (
		placement !== 'left' &&
		placement !== 'right' &&
		draggingIds.length > 0 &&
		!editor.canPlace(draggingIds, parent)
	) {
		return null;
	}

	const outdentRect = outdentEl.getBoundingClientRect();
	const rect = placement === 'before' || placement === 'after' ? outdentRect : rowRect;
	return { blockId: outdentEl.getAttribute(BLOCK_ATTR) ?? blockId, placement, parent, index, rect };
};

/**
 * Attaches native HTML5 Drag-and-Drop block reordering onto `host`.
 * Supports `[data-edytor-drag-handle]`, draggable `[data-edytor-block]` elements,
 * and imperative `startDrag(blockId)`. Renders `[data-edytor-drop-line]` on the overlay.
 */
export const attachBlockDnd = (editor: Editor, host: HTMLElement): BlockDndHandle => {
	const doc = host.ownerDocument;
	const overlay = createOverlay(host);
	const layer = overlay.layer('dnd');

	let draggingIds: BlockId[] = [];
	let lastTarget: DropTarget | null = null;
	let lineEl: HTMLElement | null = null;
	let backdropEl: HTMLElement | null = null;
	let destroyed = false;

	const clearLine = () => {
		lineEl?.remove();
		lineEl = null;
		backdropEl?.remove();
		backdropEl = null;
	};

	const findBlockEl = (id: BlockId): HTMLElement | null => {
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
		return host.querySelector(`[${BLOCK_ATTR}="${safeId}"]`) as HTMLElement | null;
	};

	const clearDraggingAttrs = () => {
		for (const id of draggingIds) {
			findBlockEl(id)?.removeAttribute('data-edytor-dragging');
		}
		host.removeAttribute('data-edytor-dnd-active');
	};

	const reset = () => {
		clearDraggingAttrs();
		clearLine();
		draggingIds = [];
		lastTarget = null;
	};

	const commitTarget = (ids: readonly BlockId[], target: DropTarget): boolean => {
		if (target.placement === 'left' || target.placement === 'right') {
			return commitBesideMove(editor, ids, target.blockId, target.placement);
		}
		return commitMove(editor, ids, target.parent, target.index, true);
	};

	const renderIndicator = (target: DropTarget) => {
		if (!lineEl) {
			lineEl = doc.createElement('div');
			layer.appendChild(lineEl);
		}
		lineEl.setAttribute('data-edytor-drop-line', target.placement);
		lineEl.setAttribute('data-edytor-drop-target', target.blockId);
		lineEl.setAttribute('data-edytor-drop-indicator', 'true');
		lineEl.setAttribute('data-position', target.placement);
		lineEl.removeAttribute('data-edytor-drop-backdrop');
		lineEl.removeAttribute('data-shown');

		const rel = overlay.rectRelative(target.rect);
		if (target.placement === 'left' || target.placement === 'right') {
			backdropEl?.remove();
			backdropEl = null;
			let x = target.placement === 'left' ? rel.left : rel.left + rel.width;
			let top = rel.top;
			let height = Math.max(16, rel.height);
			const blockEl = findBlockEl(target.blockId);
			const colEl = blockEl?.closest('[data-edytor-column]') as HTMLElement | null;
			const layoutEl = colEl?.closest('[data-edytor-columns]') as HTMLElement | null;
			if (layoutEl) {
				const lr = overlay.rectRelative(layoutEl.getBoundingClientRect());
				top = lr.top;
				height = Math.max(16, lr.height);
			}
			if (colEl) {
				const adjCol = (
					target.placement === 'left' ? colEl.previousElementSibling : colEl.nextElementSibling
				) as HTMLElement | null;
				if (adjCol?.hasAttribute('data-edytor-column')) {
					const cr = overlay.rectRelative(colEl.getBoundingClientRect());
					const ar = overlay.rectRelative(adjCol.getBoundingClientRect());
					x =
						target.placement === 'left'
							? (ar.left + ar.width + cr.left) / 2
							: (cr.left + cr.width + ar.left) / 2;
				}
			}
			lineEl.style.cssText =
				`position:absolute;left:${x - 2}px;top:${top}px;width:4px;height:${height}px;` +
				'background:var(--edytor-drop-indicator-color,rgba(35,131,226,0.55));border-radius:2px;pointer-events:none;';
		} else if (target.placement === 'inside') {
			if (!backdropEl) {
				backdropEl = doc.createElement('div');
				backdropEl.setAttribute('data-edytor-drop-backdrop', 'true');
				backdropEl.setAttribute('data-shown', 'true');
				layer.prepend(backdropEl);
			}
			backdropEl.style.cssText =
				`position:absolute;left:${rel.left}px;top:${rel.top}px;width:${rel.width}px;height:${rel.height}px;` +
				'background:var(--edytor-drop-backdrop-color,rgba(35,131,226,0.12));border-radius:4px;pointer-events:none;';
			const indent = Math.min(24, Math.max(0, rel.width - 16));
			lineEl.style.cssText =
				`position:absolute;left:${rel.left + indent}px;top:${rel.top + rel.height - 2}px;width:${Math.max(16, rel.width - indent)}px;height:4px;` +
				'background:var(--edytor-drop-indicator-color,rgba(35,131,226,0.55));border-radius:2px;pointer-events:none;';
		} else {
			backdropEl?.remove();
			backdropEl = null;
			const siblings = editor.doc.children(target.parent);
			const prevId = target.index > 0 ? siblings[target.index - 1] : undefined;
			const nextId = target.index < siblings.length ? siblings[target.index] : undefined;
			const prevEl = prevId ? findBlockEl(prevId) : null;
			const nextEl = nextId ? findBlockEl(nextId) : null;
			const prevRel = prevEl ? overlay.rectRelative(prevEl.getBoundingClientRect()) : null;
			const nextRel = nextEl ? overlay.rectRelative(nextEl.getBoundingClientRect()) : null;
			const y =
				prevRel && nextRel
					? (prevRel.top + prevRel.height + nextRel.top) / 2
					: prevRel
						? prevRel.top + prevRel.height
						: nextRel
							? nextRel.top
							: target.placement === 'before'
								? rel.top
								: rel.top + rel.height;
			const left = prevRel && nextRel ? Math.min(prevRel.left, nextRel.left) : rel.left;
			const right =
				prevRel && nextRel
					? Math.max(prevRel.left + prevRel.width, nextRel.left + nextRel.width)
					: rel.left + rel.width;
			lineEl.style.cssText =
				`position:absolute;left:${left}px;top:${y - 2}px;width:${Math.max(16, right - left)}px;height:4px;` +
				'background:var(--edytor-drop-indicator-color,rgba(35,131,226,0.55));border-radius:2px;pointer-events:none;';
		}
	};

	const startDrag = (input: BlockId | readonly BlockId[]): readonly BlockId[] => {
		reset();
		if (editor.readonly) return [];
		let list: readonly BlockId[];
		if (typeof input === 'string') {
			const sel = editor.selection;
			if (sel?.kind === 'blocks' && sel.ids.includes(input)) {
				list = sel.ids;
			} else if (sel?.kind === 'range' && !isCollapsed(sel)) {
				const r = orderedRange(editor.doc, sel);
				const spanned = r ? blocksInRange(editor.doc, r.start, r.end) : [];
				list = spanned.length > 1 && spanned.includes(input) ? spanned : [input];
			} else {
				list = [input];
			}
		} else {
			list = input;
		}
		draggingIds = normalizeMoveIds(editor.doc, list);
		if (draggingIds.length) {
			host.setAttribute('data-edytor-dnd-active', 'true');
			for (const id of draggingIds) {
				findBlockEl(id)?.setAttribute('data-edytor-dragging', 'true');
			}
		}
		return draggingIds;
	};

	const resolveDragStartId = (target: EventTarget | null): BlockId | null => {
		if (!(target instanceof Node)) return null;
		const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
		if (!el) return null;
		const handle = el.closest('[data-edytor-drag-handle]') as HTMLElement | null;
		if (handle) {
			const explicit = handle.getAttribute('data-edytor-drag-handle');
			if (explicit) return explicit;
			return handle.closest(`[${BLOCK_ATTR}]`)?.getAttribute(BLOCK_ATTR) ?? null;
		}
		const blockEl = el.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
		if (blockEl && (blockEl.draggable || blockEl.getAttribute('draggable') === 'true')) {
			return blockEl.getAttribute(BLOCK_ATTR);
		}
		return null;
	};

	const instanceId = `dnd_${Math.random().toString(36).slice(2)}`;

	const onDragStart = (e: DragEvent) => {
		if (destroyed || editor.readonly) return;
		const blockId = resolveDragStartId(e.target);
		if (!blockId) return;
		// Scope document-level dragstart strictly to blocks belonging to this editor's host
		const blockEl = findBlockEl(blockId);
		if (!blockEl) return;
		const ids = startDrag(blockId);
		if (!ids.length) return;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			try {
				e.dataTransfer.setData(DND_MIME, JSON.stringify({ inst: instanceId, ids }));
				e.dataTransfer.setData('text/plain', editor.doc.textOf(blockId) || blockId);
				if (typeof e.dataTransfer.setDragImage === 'function') {
					e.dataTransfer.setDragImage(blockEl, 16, 16);
				}
			} catch {
				// Ignore synthetic DataTransfer restrictions
			}
		}
	};

	const readTransferIds = (e: DragEvent): BlockId[] => {
		if (draggingIds.length) return draggingIds;
		try {
			const raw = e.dataTransfer?.getData(DND_MIME);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (
					parsed &&
					typeof parsed === 'object' &&
					parsed.inst === instanceId &&
					Array.isArray(parsed.ids)
				) {
					return parsed.ids.filter((x: unknown): x is BlockId => typeof x === 'string');
				}
			}
		} catch {
			// Ignore invalid transfer payloads
		}
		return [];
	};

	const isWithinReach = (
		clientX: number,
		clientY: number,
		target?: EventTarget | null
	): boolean => {
		if (target instanceof Node && host.contains(target)) return true;
		const r = host.getBoundingClientRect();
		const reach = dropReachPx(host);
		return (
			clientX >= r.left - reach &&
			clientX <= r.right + reach &&
			clientY >= r.top - reach &&
			clientY <= r.bottom + reach
		);
	};

	const findScrollParent = (): HTMLElement | null => {
		let cur = host.parentElement;
		const win = doc.defaultView;
		while (cur && cur !== doc.body && cur !== doc.documentElement) {
			const ov = win?.getComputedStyle?.(cur)?.overflowY;
			if ((ov === 'auto' || ov === 'scroll') && cur.scrollHeight > cur.clientHeight + 2) {
				return cur;
			}
			cur = cur.parentElement;
		}
		return null;
	};

	let autoScrollRaf: number | null = null;
	let autoScrollY = 0;
	const stopAutoScroll = () => {
		if (autoScrollRaf !== null) {
			doc.defaultView?.cancelAnimationFrame?.(autoScrollRaf);
			autoScrollRaf = null;
		}
	};
	const tickAutoScroll = () => {
		autoScrollRaf = null;
		if (destroyed || !ptrDragging) return;
		const win = doc.defaultView;
		if (!win) return;
		const scroller = findScrollParent();
		const zone = 56;
		let delta = 0;
		if (scroller) {
			const sr = scroller.getBoundingClientRect();
			if (autoScrollY < sr.top + zone) {
				delta = -Math.ceil(((sr.top + zone - autoScrollY) / zone) * 14);
			} else if (autoScrollY > sr.bottom - zone) {
				delta = Math.ceil(((autoScrollY - (sr.bottom - zone)) / zone) * 14);
			}
			if (delta) scroller.scrollTop += delta;
		} else {
			const vh = win.innerHeight || 0;
			if (autoScrollY < zone) {
				delta = -Math.ceil(((zone - autoScrollY) / zone) * 14);
			} else if (vh > 0 && autoScrollY > vh - zone) {
				delta = Math.ceil(((autoScrollY - (vh - zone)) / zone) * 14);
			}
			if (delta) win.scrollBy?.(0, delta);
		}
		if (delta) {
			autoScrollRaf = win.requestAnimationFrame?.(tickAutoScroll) ?? null;
		}
	};
	const updateAutoScroll = (clientY: number) => {
		autoScrollY = clientY;
		if (autoScrollRaf === null && doc.defaultView?.requestAnimationFrame) {
			autoScrollRaf = doc.defaultView.requestAnimationFrame(tickAutoScroll);
		}
	};

	const hasExternalFiles = (dt: DataTransfer | null): boolean => {
		if (!dt) return false;
		if (dt.files && dt.files.length > 0) {
			return [...dt.files].some((f) => canUploadFile(editor, f));
		}
		if (dt.types && Array.from(dt.types).includes('Files')) {
			const items = dt.items ? [...dt.items].filter((i) => i.kind === 'file') : [];
			if (!items.length) return true;
			return items.some((i) => {
				const fake = { type: i.type || '' } as File;
				return canUploadFile(editor, fake);
			});
		}
		return false;
	};

	const onDragOver = (e: DragEvent) => {
		if (destroyed || editor.readonly) return;
		const ids = readTransferIds(e);
		const isFileDrag = !ids.length && hasExternalFiles(e.dataTransfer);
		if (!ids.length && !isFileDrag) return;
		if (!isWithinReach(e.clientX, e.clientY, e.target)) {
			clearLine();
			lastTarget = null;
			return;
		}
		const cx = e.clientX > 0 ? e.clientX : undefined;
		const target = computeDropTarget(editor, host, e.target, e.clientY, ids, cx);
		if (!target) {
			clearLine();
			lastTarget = null;
			return;
		}
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = isFileDrag ? 'copy' : 'move';
		lastTarget = target;
		renderIndicator(target);
	};

	const onDragLeave = (e: DragEvent) => {
		if (!e.relatedTarget && !draggingIds.length) {
			clearLine();
		}
	};

	const onDrop = (e: DragEvent) => {
		if (destroyed || editor.readonly) return;
		const ids = readTransferIds(e);
		const files = !ids.length && e.dataTransfer?.files?.length ? [...e.dataTransfer.files] : [];
		if (!ids.length && !files.length) return;
		if (!isWithinReach(e.clientX, e.clientY, e.target) && !lastTarget) return;
		const hasCoords =
			typeof e.clientY === 'number' &&
			!Number.isNaN(e.clientY) &&
			!(e.clientY === 0 && e.clientX === 0 && lastTarget);
		const cx = e.clientX > 0 ? e.clientX : undefined;
		const target = hasCoords
			? (computeDropTarget(editor, host, e.target, e.clientY, ids, cx) ?? lastTarget)
			: lastTarget;
		e.preventDefault();
		e.stopPropagation();
		reset();
		if (files.length) {
			insertUploadedFiles(
				editor,
				files,
				target ? { parent: target.parent, index: target.index } : undefined
			);
			return;
		}
		if (target) commitTarget(ids, target);
	};

	const onDragEnd = () => reset();

	// Pointer-driven handle drag: reliable across Chrome/Safari/Firefox/touch
	// even on <button data-edytor-drag-handle>, while preserving <4px click for BlockMenu.
	let ptrArmedId: BlockId | null = null;
	let ptrStartX = 0;
	let ptrStartY = 0;
	let ptrDragging = false;
	let suppressClick = false;
	let ghostEl: HTMLElement | null = null;
	let ghostOffX = 8;
	let ghostOffY = 10;

	const clearGhost = () => {
		ghostEl?.remove();
		ghostEl = null;
	};

	const onPointerDown = (e: PointerEvent) => {
		if (destroyed || editor.readonly || e.button !== 0) return;
		if (!(e.target instanceof Node)) return;
		const el = e.target.nodeType === 1 ? (e.target as HTMLElement) : e.target.parentElement;
		const handle = el?.closest('[data-edytor-drag-handle]') as HTMLElement | null;
		if (!handle) return;
		const blockId =
			handle.getAttribute('data-edytor-drag-handle') ??
			handle.closest(`[${BLOCK_ATTR}]`)?.getAttribute(BLOCK_ATTR) ??
			null;
		if (!blockId || !findBlockEl(blockId)) return;
		ptrArmedId = blockId;
		ptrStartX = e.clientX;
		ptrStartY = e.clientY;
		ptrDragging = false;
	};

	const onPointerMove = (e: PointerEvent) => {
		if (destroyed || !ptrArmedId) return;
		if (!ptrDragging) {
			if (Math.hypot(e.clientX - ptrStartX, e.clientY - ptrStartY) < 4) return;
			const ids = startDrag(ptrArmedId);
			if (!ids.length) {
				ptrArmedId = null;
				return;
			}
			ptrDragging = true;
			doc.body?.style.setProperty('user-select', 'none');
			doc.body?.style.setProperty('cursor', 'grabbing');
			// Clear blinking DOM caret so it doesn't stay stuck inside the dragged block.
			try {
				doc.getSelection()?.removeAllRanges();
			} catch {
				// Ignore selection errors
			}
			const srcEl = findBlockEl(ptrArmedId);
			if (srcEl) {
				const r = srcEl.getBoundingClientRect();
				const scale = 0.85;
				const width = Math.min(r.width || 320, 560);
				ghostOffX = Math.max(-16, Math.min(24, (e.clientX - r.left) * scale));
				ghostOffY = Math.max(4, Math.min(24, (e.clientY - r.top) * scale));
				const wrapper = doc.createElement('div');
				wrapper.setAttribute('data-edytor-drag-preview', 'true');
				wrapper.setAttribute('aria-hidden', 'true');
				const cs = doc.defaultView?.getComputedStyle(host);
				const font = cs
					? `font-family:${cs.fontFamily};font-size:${cs.fontSize};line-height:${cs.lineHeight};color:${cs.color};`
					: '';
				wrapper.style.cssText =
					`position:fixed;left:${e.clientX - ghostOffX}px;top:${e.clientY - ghostOffY}px;` +
					`width:${width}px;max-height:320px;overflow:hidden;opacity:0.65;pointer-events:none;z-index:9999;` +
					`transform:scale(${scale});transform-origin:top left;${font}`;
				const previewIds = draggingIds.slice(0, 6);
				for (const pid of previewIds) {
					const pel = findBlockEl(pid);
					if (!pel) continue;
					const clone = pel.cloneNode(true) as HTMLElement;
					clone.removeAttribute('data-edytor-dragging');
					const srcSelects = pel.querySelectorAll('select');
					const cloneSelects = clone.querySelectorAll('select');
					for (let i = 0; i < srcSelects.length && i < cloneSelects.length; i++) {
						cloneSelects[i]!.value = srcSelects[i]!.value;
					}
					for (const node of [clone, ...clone.querySelectorAll('[contenteditable]')]) {
						node.removeAttribute('contenteditable');
					}
					wrapper.appendChild(clone);
				}
				doc.body?.appendChild(wrapper);
				ghostEl = wrapper;
			}
		}
		if (ghostEl) {
			ghostEl.style.left = `${e.clientX - ghostOffX}px`;
			ghostEl.style.top = `${e.clientY - ghostOffY}px`;
		}
		updateAutoScroll(e.clientY);
		if (!isWithinReach(e.clientX, e.clientY, e.target)) {
			clearLine();
			lastTarget = null;
			return;
		}
		const target = computeDropTarget(editor, host, e.target, e.clientY, draggingIds, e.clientX);
		if (target) {
			lastTarget = target;
			renderIndicator(target);
		} else {
			clearLine();
			lastTarget = null;
		}
	};

	const finishPointerDrag = (commit: boolean) => {
		stopAutoScroll();
		if (!ptrArmedId) return;
		const wasDragging = ptrDragging;
		const ids = [...draggingIds];
		const target = lastTarget;
		ptrArmedId = null;
		ptrDragging = false;
		clearGhost();
		doc.body?.style.removeProperty('user-select');
		doc.body?.style.removeProperty('cursor');
		if (wasDragging) {
			suppressClick = true;
			setTimeout(() => {
				suppressClick = false;
			}, 100);
			reset();
			if (commit && target && ids.length) {
				commitTarget(ids, target);
			}
		}
	};

	const onPointerUp = () => finishPointerDrag(true);
	const onPointerCancel = () => finishPointerDrag(false);
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'Escape' && ptrDragging) {
			e.preventDefault();
			finishPointerDrag(false);
		}
	};
	const onCaptureClick = (e: MouseEvent) => {
		if (!suppressClick) return;
		suppressClick = false;
		e.preventDefault();
		e.stopPropagation();
	};

	doc.addEventListener('dragstart', onDragStart as EventListener);
	doc.addEventListener('dragover', onDragOver as EventListener);
	host.addEventListener('dragleave', onDragLeave as EventListener);
	doc.addEventListener('drop', onDrop as EventListener);
	doc.addEventListener('dragend', onDragEnd);
	doc.addEventListener('pointerdown', onPointerDown as EventListener);
	doc.addEventListener('pointermove', onPointerMove as EventListener);
	doc.addEventListener('pointerup', onPointerUp as EventListener);
	doc.addEventListener('pointercancel', onPointerCancel as EventListener);
	doc.addEventListener('keydown', onKeyDown as EventListener);
	doc.addEventListener('click', onCaptureClick as EventListener, true);

	return {
		startDrag,
		destroy() {
			if (destroyed) return;
			destroyed = true;
			finishPointerDrag(false);
			reset();
			doc.removeEventListener('dragstart', onDragStart as EventListener);
			doc.removeEventListener('dragover', onDragOver as EventListener);
			host.removeEventListener('dragleave', onDragLeave as EventListener);
			doc.removeEventListener('drop', onDrop as EventListener);
			doc.removeEventListener('dragend', onDragEnd);
			doc.removeEventListener('pointerdown', onPointerDown as EventListener);
			doc.removeEventListener('pointermove', onPointerMove as EventListener);
			doc.removeEventListener('pointerup', onPointerUp as EventListener);
			doc.removeEventListener('pointercancel', onPointerCancel as EventListener);
			doc.removeEventListener('keydown', onKeyDown as EventListener);
			doc.removeEventListener('click', onCaptureClick as EventListener, true);
			overlay.destroy();
		}
	};
};

const indentOrOutdentSelected = (editor: Editor, dir: -1 | 1): boolean => {
	if (editor.readonly) return false;
	const sel = editor.selection;
	if (!sel) return false;
	const raw =
		sel.kind === 'blocks'
			? sel.ids
			: (() => {
					const r = orderedRange(editor.doc, sel);
					return r ? blocksInRange(editor.doc, r.start, r.end) : [];
				})();
	const ids = normalizeMoveIds(editor.doc, raw);
	if (!ids.length) return false;
	let moved = false;
	if (dir > 0) {
		for (const id of ids) {
			if (nestBlock(editor, id)) moved = true;
		}
	} else {
		for (let i = ids.length - 1; i >= 0; i--) {
			if (unnestBlock(editor, ids[i]!)) moved = true;
		}
	}
	return moved;
};

/** Plugin adding `Alt+ArrowUp/Down/Left/Right` keyboard block move & nest/outdent commands. */
export const dndPlugin = (): Plugin => () => ({
	keymap: {
		'alt+arrowup': (editor) => moveSelectedBlocks(editor, -1),
		'alt+arrowdown': (editor) => moveSelectedBlocks(editor, 1),
		'alt+arrowleft': (editor) => indentOrOutdentSelected(editor, -1),
		'alt+arrowright': (editor) => indentOrOutdentSelected(editor, 1)
	}
});
