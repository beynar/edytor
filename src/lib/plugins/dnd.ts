import { moveBlocks } from '../commands/blocks.js';
import { blocksInRange, orderedRange } from '../core/selection.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { BLOCK_ATTR } from '../view/domSelection.js';
import { createOverlay, type RectLike } from '../view/overlay.js';

export type DropPlacement = 'before' | 'after' | 'inside';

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

/**
 * Backend-agnostic move to a pre-removal sibling index `preIndex` under `parent`.
 * Reconciles `local` (pre-removal index) vs `crdt` (post-exclusion index) semantics identically.
 */
const commitMove = (
	editor: Editor,
	rawIds: readonly BlockId[],
	parent: BlockId | null,
	preIndex: number
): boolean => {
	if (editor.readonly) return false;
	const ids = normalizeMoveIds(editor.doc, rawIds);
	if (!ids.length) return false;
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

	return moveBlocks(editor, ids, parent, editor.backend.isCrdt ? postIndex : clampedPre);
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

/** Compute `before` / `after` / `inside` drop target for a block element given `clientY`. */
export const computeDropTarget = (
	editor: Editor,
	host: HTMLElement,
	eventTarget: EventTarget | null,
	clientY: number,
	draggingIds: readonly BlockId[]
): DropTarget | null => {
	const moving = new Set(draggingIds);
	let blockEl: HTMLElement | null = null;
	if (eventTarget instanceof Node && host.contains(eventTarget)) {
		const el =
			eventTarget.nodeType === 1 ? (eventTarget as HTMLElement) : eventTarget.parentElement;
		blockEl = (el?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null) ?? null;
	}
	if (!blockEl || !host.contains(blockEl)) {
		// Fall back to the vertically nearest block inside host
		const all = host.querySelectorAll(`[${BLOCK_ATTR}]`);
		let bestDist = Infinity;
		for (let i = 0; i < all.length; i++) {
			const el = all[i] as HTMLElement;
			const id = el.getAttribute(BLOCK_ATTR);
			if (!id || isSelfOrDescendant(editor.doc, id, moving)) continue;
			const r = el.getBoundingClientRect();
			const mid = r.top + r.height / 2;
			const dist = Math.abs(clientY - mid);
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

	const rect = blockEl.getBoundingClientRect();
	const h = rect.height || 1;
	const ratio = (clientY - rect.top) / h;
	const isVoid = !!editor.roleOf(blk.type)?.void;

	let placement: DropPlacement;
	if (isVoid) {
		placement = ratio < 0.5 ? 'before' : 'after';
	} else if (ratio < 0.25) {
		placement = 'before';
	} else if (ratio > 0.75) {
		placement = 'after';
	} else {
		placement = 'inside';
	}

	const parent = placement === 'inside' ? blockId : pos.parent;
	if (parent !== null && isSelfOrDescendant(editor.doc, parent, moving)) return null;
	const index =
		placement === 'inside'
			? editor.doc.children(blockId).length
			: placement === 'before'
				? pos.index
				: pos.index + 1;

	return { blockId, placement, parent, index, rect };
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
	let destroyed = false;

	const clearLine = () => {
		lineEl?.remove();
		lineEl = null;
	};

	const findBlockEl = (id: BlockId): HTMLElement | null => {
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
		return host.querySelector(`[${BLOCK_ATTR}="${safeId}"]`) as HTMLElement | null;
	};

	const clearDraggingAttrs = () => {
		for (const id of draggingIds) {
			findBlockEl(id)?.removeAttribute('data-edytor-dragging');
		}
	};

	const reset = () => {
		clearDraggingAttrs();
		clearLine();
		draggingIds = [];
		lastTarget = null;
	};

	const renderIndicator = (target: DropTarget) => {
		if (!lineEl) {
			lineEl = doc.createElement('div');
			layer.appendChild(lineEl);
		}
		lineEl.setAttribute('data-edytor-drop-line', target.placement);
		lineEl.setAttribute('data-edytor-drop-target', target.blockId);

		const rel = overlay.rectRelative(target.rect);
		if (target.placement === 'inside') {
			lineEl.setAttribute('data-edytor-drop-backdrop', '');
			lineEl.setAttribute('data-shown', 'true');
			lineEl.style.cssText =
				`position:absolute;left:${rel.left}px;top:${rel.top}px;width:${rel.width}px;height:${rel.height}px;` +
				'border:2px solid rgba(35,131,226,0.5);background:rgba(35,131,226,0.12);border-radius:6px;pointer-events:none;box-sizing:border-box;';
		} else {
			lineEl.setAttribute('data-edytor-drop-indicator', '');
			const y = target.placement === 'before' ? rel.top : rel.top + rel.height;
			lineEl.style.cssText =
				`position:absolute;left:${rel.left}px;top:${y - 2}px;width:${rel.width}px;height:4px;` +
				'background:rgba(35,131,226,0.55);border-radius:2px;pointer-events:none;';
		}
	};

	const startDrag = (input: BlockId | readonly BlockId[]): readonly BlockId[] => {
		reset();
		if (editor.readonly) return [];
		const list: readonly BlockId[] =
			typeof input === 'string'
				? editor.selection?.kind === 'blocks' && editor.selection.ids.includes(input)
					? editor.selection.ids
					: [input]
				: input;
		draggingIds = normalizeMoveIds(editor.doc, list);
		for (const id of draggingIds) {
			findBlockEl(id)?.setAttribute('data-edytor-dragging', 'true');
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
				e.dataTransfer.setData(DND_MIME, JSON.stringify(ids));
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
				if (Array.isArray(parsed)) return parsed.filter((x): x is BlockId => typeof x === 'string');
			}
		} catch {
			// Ignore invalid transfer payloads
		}
		return [];
	};

	const isNearHost = (e: DragEvent): boolean => {
		if (e.target instanceof Node && host.contains(e.target)) return true;
		const r = host.getBoundingClientRect();
		return (
			e.clientX >= r.left - 80 &&
			e.clientX <= r.right + 40 &&
			e.clientY >= r.top - 40 &&
			e.clientY <= r.bottom + 80
		);
	};

	const onDragOver = (e: DragEvent) => {
		if (destroyed || editor.readonly) return;
		const ids = readTransferIds(e);
		if (!ids.length) return;
		if (!isNearHost(e)) {
			clearLine();
			lastTarget = null;
			return;
		}
		const target = computeDropTarget(editor, host, e.target, e.clientY, ids);
		if (!target) {
			clearLine();
			lastTarget = null;
			return;
		}
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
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
		if (!ids.length) return;
		if (!isNearHost(e) && !lastTarget) return;
		const hasCoords =
			typeof e.clientY === 'number' &&
			!Number.isNaN(e.clientY) &&
			!(e.clientY === 0 && e.clientX === 0 && lastTarget);
		const target = hasCoords
			? (computeDropTarget(editor, host, e.target, e.clientY, ids) ?? lastTarget)
			: lastTarget;
		e.preventDefault();
		e.stopPropagation();
		reset();
		if (target) commitMove(editor, ids, target.parent, target.index);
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
			const srcEl = findBlockEl(ptrArmedId);
			if (srcEl) {
				const clone = srcEl.cloneNode(true) as HTMLElement;
				const r = srcEl.getBoundingClientRect();
				clone.style.cssText =
					`position:fixed;left:${e.clientX + 12}px;top:${e.clientY + 12}px;width:${Math.min(r.width, 420)}px;` +
					'opacity:0.75;pointer-events:none;z-index:9999;background:var(--background,#fff);' +
					'border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,0.14);padding:4px 8px;overflow:hidden;';
				doc.body?.appendChild(clone);
				ghostEl = clone;
			}
		}
		if (ghostEl) {
			ghostEl.style.left = `${e.clientX + 12}px`;
			ghostEl.style.top = `${e.clientY + 12}px`;
		}
		const target = computeDropTarget(editor, host, e.target, e.clientY, draggingIds);
		if (target) {
			lastTarget = target;
			renderIndicator(target);
		} else {
			clearLine();
			lastTarget = null;
		}
	};

	const finishPointerDrag = (commit: boolean) => {
		if (!ptrArmedId) return;
		const wasDragging = ptrDragging;
		const ids = [...draggingIds];
		const target = lastTarget;
		ptrArmedId = null;
		ptrDragging = false;
		clearGhost();
		doc.body?.style.removeProperty('user-select');
		if (wasDragging) {
			suppressClick = true;
			setTimeout(() => {
				suppressClick = false;
			}, 100);
			reset();
			if (commit && target && ids.length) {
				commitMove(editor, ids, target.parent, target.index);
			}
		}
	};

	const onPointerUp = () => finishPointerDrag(true);
	const onPointerCancel = () => finishPointerDrag(false);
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
			doc.removeEventListener('click', onCaptureClick as EventListener, true);
			overlay.destroy();
		}
	};
};

/** Plugin adding `Alt+ArrowUp` and `Alt+ArrowDown` keyboard block move commands. */
export const dndPlugin = (): Plugin => () => ({
	keymap: {
		'alt+arrowup': (editor) => moveSelectedBlocks(editor, -1),
		'alt+arrowdown': (editor) => moveSelectedBlocks(editor, 1)
	}
});
