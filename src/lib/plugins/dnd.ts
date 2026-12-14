import { isString } from '../utils/collections.js';
import {
	blockPosition,
	parentOfBlock,
	childrenOf,
	blockOf,
	selectionOf,
	roleFor
} from '../core/access.js';
import { moveBlocksStep, nestBlock, rootBlockIds, unnestBlock } from '../commands/blocks.js';
import { findAncestor, stopCap } from '../commands/text.js';
import { eventChord, historyAction, isMacPlatform, isReadonly } from '../core/editor.js';
import { clamp0, nextId } from '../core/local.js';
import {
	blocksInRange,
	blocksSelection,
	isBlocks,
	isCollapsed,
	isRange,
	orderedRange
} from '../core/selection.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { prevent, clamp, elOf, selfAndAll, styleOf } from '../utils/dom.js';
import {
	BLOCK_ATTR,
	blockElOf,
	edAttr,
	ga,
	getSelectionFor,
	hasAttr
} from '../view/domSelection.js';
import { createOverlay, type RectLike } from '../view/overlay.js';
import { domEl, flushFns, on, rect, stopEv } from './dom.js';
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
const B_SEL = /* @__PURE__ */ (() => `[${BLOCK_ATTR}]`)();
const COL_ATTR = /* @__PURE__ */ edAttr('column');
const COLS_ATTR = /* @__PURE__ */ edAttr('columns');
const DRAGGING_ATTR = /* @__PURE__ */ edAttr('dragging');
const DND_ATTR = /* @__PURE__ */ edAttr('dnd');
const EDITOR_SEL = '[data-edytor]';
const HOSTS = `${EDITOR_SEL},[${DND_ATTR}]`;
const HANDLE_ATTR = /* @__PURE__ */ edAttr('drag-handle');
const BACKDROP_ATTR = /* @__PURE__ */ edAttr('drop-backdrop');
const NESTABLE_TYPES = /* @__PURE__ */ new Set([
	'paragraph',
	'heading',
	'toggle',
	'callout',
	'bullet',
	'ordered',
	'todo',
	'quote'
]);
const isTablePart = (t: string) => t === 'tableCell' || t === 'tableRow';
const isColPart = (t: string) => t === 'columns' || t === 'column';
const isBeside = (p: DropPlacement): p is 'left' | 'right' => p === 'left' || p === 'right';
const IND_CSS =
	'background:var(--edytor-drop-indicator-color,rgba(35,131,226,0.55));border-radius:2px;pointer-events:none;';
const BACKDROP_CSS =
	'background:var(--edytor-drop-backdrop-color,rgba(35,131,226,0.12));border-radius:4px;pointer-events:none;';

const isSelfOrDescendant = (
	doc: DocView,
	candidate: BlockId,
	ancestors: ReadonlySet<BlockId>
): boolean =>
	ancestors.has(candidate) || findAncestor(doc, candidate, (c) => ancestors.has(c)) !== null;

const commitMove = (
	editor: Editor,
	rawIds: readonly BlockId[],
	parent: BlockId | null,
	preIndex: number,
	selectMoved = false
): boolean => {
	if (isReadonly(editor)) return false;
	const { doc } = editor;
	const ids = rootBlockIds(doc, rawIds);
	const moving = new Set(ids);
	if (
		!ids.length ||
		!editor.canPlace(ids, parent) ||
		(parent && isSelfOrDescendant(doc, parent, moving))
	)
		return false;
	const siblings = childrenOf(doc, parent);
	const clampedPre = clamp0(preIndex, siblings.length);
	let postIndex = clampedPre;
	for (let i = 0; i < clampedPre; i++) if (moving.has(siblings[i]!)) postIndex--;
	const remaining = siblings.filter((id) => !moving.has(id));
	const expected = [...remaining.slice(0, postIndex), ...ids, ...remaining.slice(postIndex)];
	if (expected.length === siblings.length && expected.every((id, i) => id === siblings[i]))
		return false;
	return !!editor.transact((tx) => {
		tx.move(ids, parent, clampedPre);
		if (selectMoved) tx.select(blocksSelection(ids));
		return true;
	});
};

const hasLayoutInSubtree = (editor: Editor, id: BlockId): boolean => {
	const b = blockOf(editor.doc, id);
	return (
		!!b &&
		(!!roleFor(editor, b.type)?.layout ||
			childrenOf(editor.doc, id).some((kid) => hasLayoutInSubtree(editor, kid)))
	);
};

const canBesideIds = (editor: Editor, ids: readonly BlockId[]): boolean =>
	ids.length > 0 &&
	editor.blocks.has('columns') &&
	editor.canPlace(ids, null) &&
	!ids.some((id) => hasLayoutInSubtree(editor, id));

/** Drop `rawIds` beside `targetId` (`left` or `right`), creating or extending a `columns` layout. */
const commitBesideMove = (
	editor: Editor,
	rawIds: readonly BlockId[],
	targetId: BlockId,
	side: 'left' | 'right'
): boolean => {
	if (isReadonly(editor)) return false;
	const { doc } = editor;
	const ids = rootBlockIds(doc, rawIds);
	const targetBlk = blockOf(doc, targetId);
	if (
		!canBesideIds(editor, ids) ||
		!targetBlk ||
		isTablePart(targetBlk.type) ||
		isSelfOrDescendant(doc, targetId, new Set(ids))
	)
		return false;

	return !!editor.transact((tx) => {
		const targetPos = blockPosition(tx.doc, targetId);
		if (!targetPos) return false;

		// If target is already inside a column of a `columns` layout, add a new column beside it.
		const parentBlock = targetPos.parent ? blockOf(tx.doc, targetPos.parent) : undefined;
		const colPos =
			parentBlock?.type === 'column' ? blockPosition(tx.doc, parentBlock.id) : undefined;
		const layout = colPos?.parent ? blockOf(tx.doc, colPos.parent) : undefined;
		if (colPos && layout?.type === 'columns') {
			const newColId = nextId('b');
			tx.insert(layout.id, colPos.index + (side === 'left' ? 0 : 1), [
				{ id: newColId, type: 'column' }
			]);
			tx.move(ids, newColId, 0);
		} else {
			// Otherwise wrap target + dragged block(s) in a 2-column `columns` layout.
			const leftColId = nextId('b');
			const rightColId = nextId('b');
			tx.insert(targetPos.parent, targetPos.index, [
				{
					id: nextId('b'),
					type: 'columns',
					data: { count: 2 },
					children: [
						{ id: leftColId, type: 'column' },
						{ id: rightColId, type: 'column' }
					]
				}
			]);
			const [first, second] = side === 'left' ? [ids, [targetId]] : [[targetId], ids];
			tx.move(first, leftColId, 0);
			tx.move(second, rightColId, 0);
		}
		tx.select(blocksSelection(ids));
		return true;
	});
};

const dropReachPx = (host: HTMLElement): number => {
	const n = Number.parseFloat(styleOf(host)?.getPropertyValue('--edytor-drop-reach') ?? '');
	return Number.isFinite(n) && n >= 0 ? n : 240;
};

const selectedRootIds = (editor: Editor): BlockId[] => {
	const sel = !isReadonly(editor) ? selectionOf(editor) : null,
		d = editor.doc;
	if (!sel) return [];
	const r = orderedRange(d, sel);
	return rootBlockIds(d, isBlocks(sel) ? sel.ids : r ? blocksInRange(d, r.start, r.end) : []);
};

/** Move the currently selected block(s) up (-1) or down (+1) among their siblings. */
export const moveSelectedBlocks = (editor: Editor, dir: -1 | 1): boolean =>
	moveBlocksStep(editor, selectedRootIds(editor), dir);

const ownRowRect = (el: HTMLElement): RectLike => {
	const r = rect(el);
	const child = el.querySelector(B_SEL);
	if (child) {
		const cr = rect(child);
		if (cr.height > 0 && cr.top >= r.top && cr.top < r.bottom)
			return { top: r.top, left: r.left, width: r.width, height: Math.max(1, cr.top - r.top) };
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
	const { doc } = editor;
	const moving = new Set(draggingIds);
	const domDoc = host.ownerDocument;
	let blockEl: HTMLElement | null = null;

	const resolveDropBlockEl = (cand: HTMLElement | null): HTMLElement | null => {
		for (let cur = cand; cur && host.contains(cur); ) {
			const id = ga(cur, BLOCK_ATTR);
			const b = id ? blockOf(doc, id) : undefined;
			if (!b) return null;
			// Table cells/rows are inside a table island/container: climb to the enclosing table.
			if (isTablePart(b.type)) {
				cur = cur.parentElement?.closest<HTMLElement>(B_SEL) ?? null;
				continue;
			}
			return isColPart(b.type) ? null : cur;
		}
		return null;
	};

	const acceptCand = (raw: Element | null): 'hit' | 'self' | null => {
		const cand = resolveDropBlockEl(raw?.closest<HTMLElement>(B_SEL) ?? null);
		const id = ga(cand, BLOCK_ATTR);
		if (!cand || !id) return null;
		if (isSelfOrDescendant(doc, id, moving)) return 'self';
		blockEl = cand;
		return 'hit';
	};

	// 1. In real browsers with clientX, hit-test accurately with elementsFromPoint first.
	if (clientX !== undefined && typeof domDoc.elementsFromPoint === 'function') {
		for (const hit of domDoc.elementsFromPoint(clientX, clientY)) {
			const res = acceptCand(hit);
			if (res === 'self') return null;
			if (res) break;
		}
	}

	// 2. Fallback to eventTarget (synthetic DragEvents in jsdom / tests).
	if (!blockEl) {
		const evEl = elOf(eventTarget);
		if (evEl && host.contains(evEl) && acceptCand(evEl) === 'self') return null;
	}

	// 3. Margin fallback: find the vertically nearest non-container block inside host.
	if (!blockEl || !host.contains(blockEl)) {
		let bestDist = Infinity;
		let colReach: number | undefined;
		for (const el of host.querySelectorAll<HTMLElement>(B_SEL)) {
			const id = ga(el, BLOCK_ATTR);
			if (!id || isSelfOrDescendant(doc, id, moving)) continue;
			const b = blockOf(doc, id);
			if (b && (isColPart(b.type) || isTablePart(b.type))) continue;
			const r = ownRowRect(el);
			if (r.height <= 0 && r.width <= 0) continue;
			// If pointer is vertically inside this block's band (and horizontally aligned in columns), prefer it.
			const pId = clientX !== undefined && b ? parentOfBlock(doc, id) : null;
			if (pId && blockOf(doc, pId)?.type === 'column') {
				colReach ??= clamp(dropReachPx(host) / 2, 48, 120);
				if (clientX! < r.left - colReach || clientX! > r.left + r.width + colReach) continue;
			}
			const dist =
				clientY >= r.top && clientY <= r.top + r.height
					? 0
					: Math.min(Math.abs(clientY - r.top), Math.abs(clientY - (r.top + r.height)));
			if (dist < bestDist) ((bestDist = dist), (blockEl = el));
		}
	}

	const blockId = ga(blockEl, BLOCK_ATTR);
	const blk = blockId ? blockOf(doc, blockId) : undefined;
	const pos = blockId ? blockPosition(doc, blockId) : undefined;
	if (!blockEl || !blockId || !blk || !pos || isSelfOrDescendant(doc, blockId, moving)) return null;

	const rowRect = ownRowRect(blockEl);
	const ratio = (clientY - rowRect.top) / (rowRect.height || 1);
	const role = roleFor(editor, blk.type);
	const flat = !!(role?.void || role?.island || role?.table);
	const canInside = !draggingIds.length || editor.canPlace(draggingIds, blockId);

	let placement: DropPlacement;
	if (clientX !== undefined) {
		const canBeside =
			!blockEl.closest(`[${COLS_ATTR}][data-narrow="true"]`) &&
			!(host.clientWidth > 0 && host.clientWidth < 480) &&
			blk.type !== 'table' &&
			canBesideIds(editor, draggingIds);
		const inVertBand = clientY >= rowRect.top - 4 && clientY <= rowRect.top + rowRect.height + 4;
		const rightZone = Math.max(28, rowRect.width * 0.12);
		const leftAnchor = Math.min(rowRect.left, rect(blockEl.closest(`[${COL_ATTR}]`) ?? host).left);
		if (
			canBeside &&
			inVertBand &&
			clientX >= rowRect.left + rowRect.width - rightZone &&
			clientX <= rowRect.left + rowRect.width + 120
		)
			placement = 'right';
		else if (canBeside && inVertBand && clientX < leftAnchor - 44 && clientX >= leftAnchor - 140)
			placement = 'left';
		else if (ratio < 0.5) placement = 'before';
		else if (!flat && NESTABLE_TYPES.has(blk.type) && clientX > rowRect.left + 28 && canInside)
			placement = 'inside';
		else placement = 'after';
	} else if (flat) placement = ratio < 0.5 ? 'before' : 'after';
	else
		placement = ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : canInside ? 'inside' : 'after';

	let parent = placement === 'inside' ? blockId : pos.parent;
	const kidsLen = childrenOf(doc, blockId).length;
	let index =
		placement === 'inside'
			? // Lower half of an expanded parent with existing visible children inserts before the first child (`index: 0`)
				kidsLen > 0 && !(blk.type === 'toggle' && !blk.data?.open)
				? 0
				: kidsLen
			: pos.index + (placement === 'before' ? 0 : 1);
	let outdentEl: HTMLElement = blockEl;

	// Pointer-X ancestor level picking when dropping `'after'` the last child of a nested parent:
	// sliding the pointer left past a parent's indent edge outdents to that ancestor's level.
	if (placement === 'after' && clientX !== undefined && parent !== null) {
		for (let curId: BlockId = blockId, curParent: BlockId | null = parent; curParent !== null; ) {
			const pBlk = blockOf(doc, curParent);
			if (!pBlk || roleFor(editor, pBlk.type)?.container) break;
			if (childrenOf(doc, curParent).at(-1) !== curId) break;
			const curEl = blockElOf(host, curId);
			const pEl = blockElOf(host, curParent);
			if (!curEl || !pEl || clientX >= (rect(curEl).left + rect(pEl).left) / 2) break;
			const pPos = blockPosition(doc, curParent);
			if (!pPos) break;
			curId = curParent;
			parent = curParent = pPos.parent;
			index = pPos.index + 1;
			outdentEl = pEl;
		}
	}

	if (parent !== null && isSelfOrDescendant(doc, parent, moving)) return null;
	if (!isBeside(placement) && draggingIds.length > 0 && !editor.canPlace(draggingIds, parent))
		return null;

	return {
		blockId: ga(outdentEl, BLOCK_ATTR) ?? blockId,
		placement,
		parent,
		index,
		rect: placement === 'before' || placement === 'after' ? rect(outdentEl) : rowRect
	};
};

/**
 * Attaches native HTML5 Drag-and-Drop block reordering onto `host`.
 * Supports `[data-edytor-drag-handle]`, draggable `[data-edytor-block]` elements,
 * and imperative `startDrag(blockId)`. Renders `[data-edytor-drop-line]` on the overlay.
 */
export const attachBlockDnd = (editor: Editor, host: HTMLElement): BlockDndHandle => {
	const model = editor.doc;
	const doc = host.ownerDocument;
	const win = doc.defaultView;
	const overlay = createOverlay(host);
	const layer = overlay.layer('dnd');

	let draggingIds: BlockId[] = [];
	let lastTarget: DropTarget | null = null;
	let lineEl: HTMLElement | null = null;
	let backdropEl: HTMLElement | null = null;
	let destroyed = false;

	const clearBackdrop = () => {
		backdropEl?.remove();
		backdropEl = null;
	};
	const clearLine = () => {
		lineEl?.remove();
		lineEl = null;
		clearBackdrop();
	};
	const findBlockEl = (id: BlockId) => blockElOf(host, id);
	const relRect = (el: Element | null) => (el ? overlay.rectRelative(rect(el)) : null);
	const setBox = (el: HTMLElement, l: number, t: number, w: number, h: number, css = IND_CSS) => {
		el.style.cssText = `position:absolute;left:${l}px;top:${t}px;width:${w}px;height:${h}px;${css}`;
	};

	const reset = () => {
		for (const id of draggingIds) findBlockEl(id)?.removeAttribute(DRAGGING_ATTR);
		host.removeAttribute(edAttr('dnd-active'));
		clearLine();
		draggingIds = [];
		lastTarget = null;
	};

	// A grip can move a block before the host ever receives focus. Focusing
	// contenteditable would let Blink invent a caret on undo. Keep only the
	// drop's history shortcuts until the next interaction changes the target.
	let dropHistory: number | undefined;
	const releaseDrop = () => {
		dropHistory = undefined;
	};
	const commitTarget = (ids: readonly BlockId[], target: DropTarget) => {
		stopCap(editor);
		const moved = isBeside(target.placement)
			? commitBesideMove(editor, ids, target.blockId, target.placement)
			: commitMove(editor, ids, target.parent, target.index, true);
		if (moved && doc.activeElement === doc.body) dropHistory = model.version;
	};

	const renderIndicator = (target: DropTarget) => {
		lineEl ??= layer.appendChild(doc.createElement('div'));
		lineEl.setAttribute(edAttr('drop-line'), target.placement);
		lineEl.setAttribute(edAttr('drop-target'), target.blockId);
		lineEl.setAttribute(edAttr('drop-indicator'), 'true');
		lineEl.setAttribute('data-position', target.placement);
		lineEl.removeAttribute(BACKDROP_ATTR);
		lineEl.removeAttribute('data-shown');

		const rel = overlay.rectRelative(target.rect);
		if (target.placement !== 'inside') clearBackdrop();
		if (isBeside(target.placement)) {
			const isLeft = target.placement === 'left';
			let x = isLeft ? rel.left : rel.left + rel.width;
			let top = rel.top;
			let height = Math.max(16, rel.height);
			const colEl = findBlockEl(target.blockId)?.closest<HTMLElement>(`[${COL_ATTR}]`) ?? null;
			const lr = relRect(colEl?.closest(`[${COLS_ATTR}]`) ?? null);
			if (lr) ((top = lr.top), (height = Math.max(16, lr.height)));
			const adjCol = (
				isLeft ? colEl?.previousElementSibling : colEl?.nextElementSibling
			) as HTMLElement | null;
			if (colEl && adjCol && hasAttr(adjCol, COL_ATTR)) {
				const cr = relRect(colEl)!;
				const ar = relRect(adjCol)!;
				x = isLeft ? (ar.left + ar.width + cr.left) / 2 : (cr.left + cr.width + ar.left) / 2;
			}
			setBox(lineEl, x - 2, top, 4, height);
		} else if (target.placement === 'inside') {
			if (!backdropEl) {
				backdropEl = domEl(doc, 'div', { [BACKDROP_ATTR]: 'true', 'data-shown': 'true' });
				layer.prepend(backdropEl);
			}
			setBox(backdropEl, rel.left, rel.top, rel.width, rel.height, BACKDROP_CSS);
			const indent = clamp(rel.width - 16, 0, 24);
			setBox(
				lineEl,
				rel.left + indent,
				rel.top + rel.height - 2,
				Math.max(16, rel.width - indent),
				4
			);
		} else {
			const siblings = model.children(target.parent);
			const prevRel = target.index > 0 ? relRect(findBlockEl(siblings[target.index - 1]!)) : null;
			const nextRel =
				target.index < siblings.length ? relRect(findBlockEl(siblings[target.index]!)) : null;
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
			setBox(lineEl, left, y - 2, Math.max(16, right - left), 4);
		}
	};

	const startDrag = (input: BlockId | readonly BlockId[]): readonly BlockId[] => {
		reset();
		if (isReadonly(editor)) return [];
		let list: readonly BlockId[] = isString(input) ? [input] : input;
		if (isString(input)) {
			const sel = selectionOf(editor);
			if (isBlocks(sel) && sel.ids.includes(input)) list = sel.ids;
			else if (isRange(sel) && !isCollapsed(sel)) {
				const r = orderedRange(model, sel);
				const spanned = r ? blocksInRange(model, r.start, r.end) : [];
				if (spanned.length > 1 && spanned.includes(input)) list = spanned;
			}
		}
		draggingIds = rootBlockIds(model, list);
		if (draggingIds.length) {
			host.setAttribute(edAttr('dnd-active'), 'true');
			for (const id of draggingIds) findBlockEl(id)?.setAttribute(DRAGGING_ATTR, 'true');
		}
		return draggingIds;
	};

	const instanceId = nextId('dnd');
	host.setAttribute(DND_ATTR, instanceId);
	// A public DnD host can be the editor itself or a wrapper around it.
	const ownsRoot = (root: Element) =>
		root === host ||
		(!host.matches(EDITOR_SEL) &&
			!root.hasAttribute(DND_ATTR) &&
			host.querySelector(EDITOR_SEL) === root);
	const resolveDragStartId = (target: EventTarget | null, handleOnly = false): BlockId | null => {
		const el = elOf(target);
		if (!el) return null;
		const handle = el.closest(`[${HANDLE_ATTR}]`);
		const block = el.closest<HTMLElement>(B_SEL);
		if (!handle && (handleOnly || !block?.draggable)) return null;
		const id = ga(handle, HANDLE_ATTR) || ga(block, BLOCK_ATTR);
		if (!id) return null;
		const owner = ga(handle, edAttr('drag-owner'));
		if (owner) return owner === instanceId ? id : null;
		const root = el.closest(HOSTS);
		if (root) return ownsRoot(root) ? id : null;
		// Legacy external handles have only a block ID. Resolve it in the
		// nearest editor scope. A stale ID must never widen the search.
		for (let scope = el.parentElement; scope; scope = scope.parentElement) {
			const roots = scope.querySelectorAll<HTMLElement>(HOSTS);
			if (!roots.length) continue;
			const matches = [...roots].filter(
				(candidate) => blockElOf(candidate, id)?.closest(HOSTS) === candidate
			);
			return matches.length === 1 && ownsRoot(matches[0]!) ? id : null;
		}
		return null;
	};

	const onDragStart = (e: DragEvent) => {
		if (destroyed || isReadonly(editor)) return;
		const blockId = resolveDragStartId(e.target);
		// Scope document-level dragstart strictly to blocks belonging to this editor's host
		const blockEl = blockId ? findBlockEl(blockId) : null;
		if (!blockId || !blockEl || !startDrag(blockId).length) return;
		const dt = e.dataTransfer;
		if (dt) {
			dt.effectAllowed = 'move';
			try {
				dt.setData(DND_MIME, JSON.stringify({ inst: instanceId, ids: draggingIds }));
				dt.setData('text/plain', model.textOf(blockId) || blockId);
				dt.setDragImage?.(blockEl, 16, 16);
			} catch {
				// Ignore synthetic DataTransfer restrictions
			}
		}
	};

	const readTransferIds = (e: DragEvent): BlockId[] => {
		if (draggingIds.length) return draggingIds;
		try {
			const raw = e.dataTransfer?.getData(DND_MIME);
			const parsed = raw && JSON.parse(raw);
			if (parsed?.inst === instanceId && Array.isArray(parsed.ids))
				return parsed.ids.filter(isString);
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
		const r = rect(host);
		const reach = dropReachPx(host);
		return (
			clientX >= r.left - reach &&
			clientX <= r.right + reach &&
			clientY >= r.top - reach &&
			clientY <= r.bottom + reach
		);
	};

	const findScrollParent = (): HTMLElement | null => {
		for (
			let cur = host.parentElement;
			cur && cur !== doc.body && cur !== doc.documentElement;
			cur = cur.parentElement
		) {
			const ov = styleOf(cur)?.overflowY;
			if ((ov === 'auto' || ov === 'scroll') && cur.scrollHeight > cur.clientHeight + 2) return cur;
		}
		return null;
	};

	let autoScrollRaf: number | null = null;
	let autoScrollY = 0;
	const stopAutoScroll = () => {
		if (autoScrollRaf !== null)
			(win?.cancelAnimationFrame?.(autoScrollRaf), (autoScrollRaf = null));
	};
	const tickAutoScroll = () => {
		autoScrollRaf = null;
		if (destroyed || !ptrDragging || !win) return;
		const scroller = findScrollParent();
		const zone = 56;
		const sr = scroller && rect(scroller);
		const top = sr?.top ?? 0;
		const bottom = sr?.bottom ?? (win.innerHeight || 0);
		const delta =
			autoScrollY < top + zone
				? -Math.ceil(((top + zone - autoScrollY) / zone) * 14)
				: bottom > 0 && autoScrollY > bottom - zone
					? Math.ceil(((autoScrollY - (bottom - zone)) / zone) * 14)
					: 0;
		if (!delta) return;
		if (scroller) scroller.scrollTop += delta;
		else win.scrollBy?.(0, delta);
		autoScrollRaf = win.requestAnimationFrame?.(tickAutoScroll) ?? null;
	};
	const updateAutoScroll = (clientY: number) => {
		autoScrollY = clientY;
		if (autoScrollRaf === null && win?.requestAnimationFrame)
			autoScrollRaf = win.requestAnimationFrame(tickAutoScroll);
	};

	const hasExternalFiles = (dt: DataTransfer | null): boolean => {
		if (!dt) return false;
		if (dt.files?.length) return [...dt.files].some((f) => canUploadFile(editor, f));
		if (dt.types && [...dt.types].includes('Files')) {
			const items = dt.items ? [...dt.items].filter((i) => i.kind === 'file') : [];
			return (
				!items.length || items.some((i) => canUploadFile(editor, { type: i.type || '' } as File))
			);
		}
		return false;
	};

	const clearDrop = () => (clearLine(), (lastTarget = null));
	const applyTarget = (target: DropTarget | null) =>
		target ? ((lastTarget = target), renderIndicator(target), true) : (clearDrop(), false);

	// Only block drags have an extended drop zone. Files belong to the
	// same editor that owns the element under the pointer.
	const fileTarget = (e: DragEvent) => {
		const root = elOf(e.target)?.closest(HOSTS);
		return root && ownsRoot(root);
	};
	const onDragOver = (e: DragEvent) => {
		if (destroyed || isReadonly(editor)) return;
		const ids = readTransferIds(e);
		const isFileDrag = !ids.length && hasExternalFiles(e.dataTransfer);
		if (!ids.length && !isFileDrag) return;
		if (
			(isFileDrag ? !fileTarget(e) : !isWithinReach(e.clientX, e.clientY, e.target)) ||
			!applyTarget(
				computeDropTarget(
					editor,
					host,
					e.target,
					e.clientY,
					ids,
					e.clientX > 0 ? e.clientX : undefined
				)
			)
		)
			return void clearDrop();
		prevent(e);
		if (e.dataTransfer) e.dataTransfer.dropEffect = isFileDrag ? 'copy' : 'move';
	};

	const onDragLeave = (e: DragEvent) => {
		const rel = e.relatedTarget;
		if (!draggingIds.length && (!rel || (rel instanceof Node && !host.contains(rel)))) clearDrop();
	};

	const onDrop = (e: DragEvent) => {
		if (destroyed || isReadonly(editor)) return;
		const ids = readTransferIds(e);
		const files = !ids.length && e.dataTransfer?.files?.length ? [...e.dataTransfer.files] : [];
		if (
			(!ids.length && !files.length) ||
			(files.length
				? !fileTarget(e)
				: !isWithinReach(e.clientX, e.clientY, e.target) && !lastTarget)
		)
			return;
		const hasCoords =
			typeof e.clientY === 'number' &&
			!Number.isNaN(e.clientY) &&
			!(e.clientY === 0 && e.clientX === 0 && lastTarget);
		const target = hasCoords
			? (computeDropTarget(
					editor,
					host,
					e.target,
					e.clientY,
					ids,
					e.clientX > 0 ? e.clientX : undefined
				) ?? lastTarget)
			: lastTarget;
		stopEv(e);
		reset();
		if (files.length)
			insertUploadedFiles(
				editor,
				files,
				target ? { parent: target.parent, index: target.index } : undefined
			);
		else if (target) commitTarget(ids, target);
	};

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

	const onPointerDown = (e: PointerEvent) => {
		suppressClick = false;
		if (destroyed || isReadonly(editor) || e.button !== 0) return;
		const blockId = resolveDragStartId(e.target, true);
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
			if (!startDrag(ptrArmedId).length) return void (ptrArmedId = null);
			ptrDragging = true;
			doc.body?.style.setProperty('user-select', 'none');
			doc.body?.style.setProperty('cursor', 'grabbing');
			// Clear blinking DOM caret so it doesn't stay stuck inside the dragged block.
			try {
				getSelectionFor(host)?.removeAllRanges();
			} catch {
				// Ignore selection errors
			}
			const srcEl = findBlockEl(ptrArmedId);
			if (srcEl) {
				const r = rect(srcEl);
				const scale = 0.85;
				ghostOffX = clamp((e.clientX - r.left) * scale, -16, 24);
				ghostOffY = clamp((e.clientY - r.top) * scale, 4, 24);
				const cs = styleOf(host);
				const font = cs
					? `font-family:${cs.fontFamily};font-size:${cs.fontSize};line-height:${cs.lineHeight};color:${cs.color};`
					: '';
				const wrapper = domEl(doc, 'div', {
					[edAttr('drag-preview')]: 'true',
					'aria-hidden': 'true',
					style:
						`position:fixed;left:${e.clientX - ghostOffX}px;top:${e.clientY - ghostOffY}px;` +
						`width:${Math.min(r.width || 320, 560)}px;max-height:320px;overflow:hidden;opacity:0.65;pointer-events:none;z-index:9999;` +
						`transform:scale(${scale});transform-origin:top left;${font}`
				});
				for (const pid of draggingIds.slice(0, 6)) {
					const pel = findBlockEl(pid);
					if (!pel) continue;
					const clone = pel.cloneNode(true) as HTMLElement;
					clone.removeAttribute(DRAGGING_ATTR);
					const srcSelects = pel.querySelectorAll('select');
					const cloneSelects = clone.querySelectorAll('select');
					for (let i = 0; i < srcSelects.length && i < cloneSelects.length; i++)
						cloneSelects[i]!.value = srcSelects[i]!.value;
					for (const node of selfAndAll(clone, '[contenteditable]'))
						node.removeAttribute('contenteditable');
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
		if (!isWithinReach(e.clientX, e.clientY, e.target)) clearDrop();
		else applyTarget(computeDropTarget(editor, host, e.target, e.clientY, draggingIds, e.clientX));
	};

	const finishPointerDrag = (commit: boolean) => {
		stopAutoScroll();
		if (!ptrArmedId) return;
		const wasDragging = ptrDragging;
		const ids = [...draggingIds];
		const target = lastTarget;
		ptrArmedId = null;
		ptrDragging = false;
		ghostEl?.remove();
		ghostEl = null;
		doc.body?.style.removeProperty('user-select');
		doc.body?.style.removeProperty('cursor');
		if (wasDragging) {
			suppressClick = true;
			setTimeout(() => (suppressClick = false), 100);
			reset();
			if (commit && target && ids.length) commitTarget(ids, target);
		}
	};

	const onKeyDown = (e: KeyboardEvent) => {
		const act =
			dropHistory !== undefined &&
			e.target === doc.body &&
			!e.defaultPrevented &&
			dropHistory === model.version
				? historyAction(eventChord(e))
				: null;
		if (act && editor[act]()) {
			prevent(e);
			if (dropHistory !== undefined) dropHistory = model.version;
		}
		if (e.key === 'Escape' && ptrDragging) (prevent(e), finishPointerDrag(false));
	};
	const onCaptureClick = (e: MouseEvent) => {
		if (suppressClick) ((suppressClick = false), stopEv(e));
	};

	const cleanups: (() => void)[] = [];
	const docListeners: [string, EventListener, boolean?][] = [
		['dragstart', onDragStart as EventListener],
		['dragover', onDragOver as EventListener],
		['drop', onDrop as EventListener],
		['dragend', reset],
		['pointerdown', releaseDrop, true],
		['focusin', releaseDrop, true],
		['pointerdown', onPointerDown as EventListener],
		['pointermove', onPointerMove as EventListener],
		['pointerup', () => finishPointerDrag(true)],
		['pointercancel', () => finishPointerDrag(false)],
		['keydown', onKeyDown as EventListener],
		['click', onCaptureClick as EventListener, true]
	];
	for (const [ev, fn, cap] of docListeners)
		on(doc, ev, fn, cleanups, cap ? { capture: true } : undefined);
	on(host, 'dragleave', onDragLeave as EventListener, cleanups);

	return {
		startDrag,
		destroy() {
			if (destroyed) return;
			destroyed = true;
			if (ga(host, DND_ATTR) === instanceId) host.removeAttribute(DND_ATTR);
			finishPointerDrag(false);
			reset();
			flushFns(cleanups);
			overlay.destroy();
		}
	};
};

const indentOrOutdentSelected = (editor: Editor, dir: -1 | 1): boolean => {
	const ids = selectedRootIds(editor);
	let moved = false;
	for (const id of dir > 0 ? ids : [...ids].reverse())
		if ((dir > 0 ? nestBlock : unnestBlock)(editor, id)) moved = true;
	return moved;
};

/** Move blocks with Alt+Up/Down. For a block selection on Apple platforms,
 * Option+Left/Right navigates by word, so Control+Option indents instead. */
export const dndPlugin = (): Plugin => () => {
	const mac = isMacPlatform();
	const horizontal =
		(dir: -1 | 1, reserveWord = false) =>
		(editor: Editor) =>
			!(reserveWord && isBlocks(selectionOf(editor))) && indentOrOutdentSelected(editor, dir);
	return {
		keymap: {
			'alt+arrowup': (editor) => moveSelectedBlocks(editor, -1),
			'alt+arrowdown': (editor) => moveSelectedBlocks(editor, 1),
			'alt+arrowleft': horizontal(-1, mac),
			'alt+arrowright': horizontal(1, mac),
			...(mac
				? {
						'ctrl+alt+arrowleft': horizontal(-1),
						'ctrl+alt+arrowright': horizontal(1)
					}
				: {})
		}
	};
};
