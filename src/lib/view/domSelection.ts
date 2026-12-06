import type { BlockId, Point, Selection } from '../core/types.js';

export const BLOCK_ATTR = 'data-edytor-block';
export const CONTENT_ATTR = 'data-edytor-content';
export const ATOM_ATTR = 'data-edytor-atom';
export const CARET_ANCHOR_ATTR = 'data-edytor-caret-anchor';
export const isMac =
	typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');
export const elOf = (target: EventTarget | null): HTMLElement | null =>
	target instanceof Node
		? target.nodeType === 1
			? (target as HTMLElement)
			: target.parentElement
		: null;

/** Walk all editable leaves (Text nodes and [data-edytor-atom] elements) inside a block's content element. */
const walkLeaves = (
	root: HTMLElement,
	visit: (leaf: Text | HTMLElement, start: number, len: number) => boolean | void
) => {
	let offset = 0;
	const walk = (node: Node): boolean => {
		if (node.nodeType === 3) {
			const t = node as Text;
			const len = t.data.length;
			if (visit(t, offset, len) === true) return true;
			offset += len;
			return false;
		}
		if (node.nodeType === 1) {
			const el = node as HTMLElement;
			if (el.hasAttribute(CARET_ANCHOR_ATTR)) return false;
			if (el.hasAttribute(ATOM_ATTR)) {
				if (visit(el, offset, 1) === true) return true;
				offset += 1;
				return false;
			}
			for (let c = el.firstChild; c; c = c.nextSibling) {
				if (walk(c)) return true;
			}
		}
		return false;
	};
	walk(root);
};

/** Read the canonical text representation of a block's content element (atoms as '\uFFFC'). */
export const readDomText = (contentEl: HTMLElement): string => {
	let out = '';
	walkLeaves(contentEl, (leaf) => {
		out += leaf.nodeType === 3 ? (leaf as Text).data : '\uFFFC';
	});
	return out;
};

/** Resolve a DOM `(node, offset)` inside `host` to a single canonical `Point = { block, offset }`. */
export const domToPoint = (host: HTMLElement, node: Node | null, offset: number): Point | null => {
	if (!node || !host.contains(node)) return null;
	const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
	const contentEl = el?.closest(`[${CONTENT_ATTR}]`) as HTMLElement | null;
	const blockEl = (contentEl ?? el)?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
	const blockId = blockEl?.getAttribute(BLOCK_ATTR) as BlockId | null;
	if (!blockId || !blockEl) return null;
	const content = contentEl ?? (blockEl.querySelector(`[${CONTENT_ATTR}]`) as HTMLElement | null);
	if (!content) return { block: blockId, offset: 0 };

	// Point inside an inline atom element (length 1 '\uFFFC')
	const atomEl = el?.closest(`[${ATOM_ATTR}]`) as HTMLElement | null;
	if (atomEl && content.contains(atomEl)) {
		let found: number | null = null;
		walkLeaves(content, (leaf, start) => {
			if (leaf === atomEl) {
				found = start + (offset > 0 ? 1 : 0);
				return true;
			}
		});
		if (found !== null) return { block: blockId, offset: found };
	}

	// Point inside transient caret anchor (outside a mark at end-of-line/block): map to offset right before anchor
	const anchorEl = el?.closest(`[${CARET_ANCHOR_ATTR}]`) as HTMLElement | null;
	if (anchorEl && content.contains(anchorEl)) {
		let pos = 0;
		walkLeaves(content, (leaf, start, len) => {
			if (anchorEl.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_FOLLOWING) {
				pos = start;
				return true;
			}
			pos = start + len;
		});
		return { block: blockId, offset: pos };
	}

	// Fast-path: point is directly inside a Text node
	if (node.nodeType === 3) {
		let found: number | null = null;
		walkLeaves(content, (leaf, start) => {
			if (leaf === node) {
				found = start + Math.min(offset, (leaf as Text).data.length);
				return true;
			}
		});
		return found !== null ? { block: blockId, offset: found } : { block: blockId, offset: 0 };
	}

	// Point is on an Element boundary: count characters/atoms strictly before child `offset`
	const container = node as HTMLElement;
	const targetChild = offset < container.childNodes.length ? container.childNodes[offset]! : null;
	let total = 0;
	let resolved: number | null = null;
	walkLeaves(content, (leaf, start, len) => {
		if (targetChild && (leaf === targetChild || targetChild.contains(leaf))) {
			resolved = start;
			return true;
		}
		if (
			!targetChild &&
			container !== content &&
			!(container.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_CONTAINED_BY) &&
			container.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_FOLLOWING
		) {
			resolved = start;
			return true;
		}
		total = start + len;
	});
	return { block: blockId, offset: resolved ?? total };
};

/** Resolve a canonical `Point = { block, offset }` to a concrete DOM `(node, offset)`. */
export const pointToDom = (
	contentOf: (id: BlockId) => HTMLElement | undefined,
	point: Point,
	preferOutside = false
): { node: Node; offset: number } | null => {
	const content = contentOf(point.block);
	if (!content) return null;
	if (preferOutside && point.offset === 0) {
		return { node: content, offset: 0 };
	}
	let hit: { node: Node; offset: number } | null = null;
	let lastText: Text | null = null;
	let totalLen = 0;
	walkLeaves(content, (leaf, start, len) => {
		totalLen = start + len;
		if (leaf.nodeType === 3) {
			lastText = leaf as Text;
			const atEndOfLeaf = point.offset === start + len;
			if (point.offset < start + len || (atEndOfLeaf && !preferOutside)) {
				hit = { node: leaf, offset: Math.max(0, point.offset - start) };
				return true;
			}
		} else {
			// Inline atom element (length 1)
			const parent = leaf.parentNode;
			if (parent) {
				const idx = Array.prototype.indexOf.call(parent.childNodes, leaf);
				if (point.offset <= start) {
					hit = { node: parent, offset: idx };
					return true;
				}
				if (point.offset === start + 1) {
					hit = { node: parent, offset: idx + 1 };
					return true;
				}
			}
		}
	});
	if (hit) return hit;
	if (preferOutside && point.offset >= totalLen) {
		return { node: content, offset: content.childNodes.length };
	}
	if (lastText) return { node: lastText, offset: (lastText as Text).data.length };
	return { node: content, offset: 0 };
};

const voidBlockIdOf = (host: HTMLElement, node: Node | null): BlockId | null => {
	if (!node || !host.contains(node)) return null;
	const el = elOf(node);
	const content = el?.closest(`[${CONTENT_ATTR}]`) as HTMLElement | null;
	if (content && host.contains(content) && content.getAttribute('contenteditable') === 'true') {
		return null;
	}
	const b = el?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
	return b && b.getAttribute('contenteditable') === 'false' ? b.getAttribute(BLOCK_ATTR) : null;
};

/** Read the browser's live DOM Selection inside `host` as a canonical `Selection`. */
export const readDomSelection = (host: HTMLElement): Selection => {
	const dom = host.ownerDocument.getSelection();
	if (!dom || dom.rangeCount === 0) return null;
	const voidA = voidBlockIdOf(host, dom.anchorNode);
	const voidF = voidBlockIdOf(host, dom.focusNode);
	if (voidA && voidA === voidF) return { kind: 'blocks', ids: [voidA] };
	const anchor = domToPoint(host, dom.anchorNode, dom.anchorOffset);
	const focus = domToPoint(host, dom.focusNode, dom.focusOffset);
	if (!anchor || !focus) return null;
	return { kind: 'range', anchor, focus };
};

/** Map `InputEvent.getTargetRanges()[0]` (Safari/Android autocorrect, swipe-delete, dead keys) to canonical points. */
export const targetRangeToPoints = (
	host: HTMLElement,
	e: InputEvent
): { start: Point; end: Point } | null => {
	let sr: StaticRange | undefined;
	try {
		sr = e.getTargetRanges?.()[0];
	} catch {
		return null;
	}
	if (!sr) return null;
	const voidS = voidBlockIdOf(host, sr.startContainer);
	const voidE = voidBlockIdOf(host, sr.endContainer);
	if (voidS && voidS === voidE) return null;
	const start = domToPoint(host, sr.startContainer, sr.startOffset);
	const end = domToPoint(host, sr.endContainer, sr.endOffset);
	return start && end ? { start, end } : null;
};

/** Project a canonical `Selection` into the browser's DOM Selection synchronously. */
export const writeDomSelection = (
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined,
	sel: Selection,
	caretAnchor?: { clear(): void; place(parent: Node, before: Node | null): Text }
): void => {
	const dom = host.ownerDocument.getSelection();
	if (!dom) return;
	caretAnchor?.clear();
	if (!sel || sel.kind !== 'range') {
		if (dom.rangeCount > 0 && dom.anchorNode && host.contains(dom.anchorNode)) {
			dom.removeAllRanges();
		}
		return;
	}
	const collapsedWithMarks =
		sel.marks !== undefined &&
		sel.anchor.block === sel.focus.block &&
		sel.anchor.offset === sel.focus.offset;
	let a = pointToDom(contentOf, sel.anchor, collapsedWithMarks);
	let f = collapsedWithMarks ? a : pointToDom(contentOf, sel.focus);
	if (!a || !f) return;

	// Chrome renders an invisible (0,0) caret right outside a mark at end-of-block or before '\n'.
	// Delegate transient ZWS caret anchor placement to the renderer so domSelection never writes DOM.
	if (collapsedWithMarks && caretAnchor) {
		const content = contentOf(sel.anchor.block);
		const needsAnchor =
			content &&
			((a.node === content && content.childNodes.length > 0) ||
				(a.node.nodeType === 3 && a.offset === 0 && (a.node as Text).data.startsWith('\n')));
		if (needsAnchor && content) {
			const parent = a.node === content ? content : a.node.parentNode;
			const before = a.node === content ? (content.childNodes[a.offset] ?? null) : a.node;
			if (parent) {
				const zws = caretAnchor.place(parent, before);
				a = f = { node: zws, offset: 1 };
			}
		}
	}
	// Avoid redundant DOM selection writes when already identical
	if (
		dom.anchorNode === a.node &&
		dom.anchorOffset === a.offset &&
		dom.focusNode === f.node &&
		dom.focusOffset === f.offset
	)
		return;
	try {
		if (typeof dom.setBaseAndExtent === 'function') {
			dom.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
		} else {
			const r = host.ownerDocument.createRange();
			r.setStart(a.node, a.offset);
			r.setEnd(f.node, f.offset);
			dom.removeAllRanges();
			dom.addRange(r);
		}
	} catch {
		// Detached or transiently unmounted DOM node
	}
};

const hasRect = (r?: DOMRect): r is DOMRect =>
	!!r && (r.height > 0 || r.top !== 0 || r.bottom !== 0);

/** Gently scroll the caret into view only when its rect lies outside the visible viewport/scroller. */
export const scrollCaretIntoView = (host: HTMLElement): void => {
	const doc = host.ownerDocument;
	const win = doc.defaultView;
	const dom = doc.getSelection();
	if (!win || !dom || !dom.rangeCount || !dom.focusNode || !host.contains(dom.focusNode)) return;

	let rect: DOMRect | undefined;
	try {
		const r = doc.createRange();
		r.setStart(dom.focusNode, dom.focusOffset);
		r.collapse(true);
		const first = r.getClientRects?.()[0];
		rect = hasRect(first)
			? first
			: (() => {
					const br = elOf(dom.focusNode)?.getBoundingClientRect?.();
					return hasRect(br) ? br : undefined;
				})();
	} catch {
		return;
	}
	if (!rect) return;

	const m = 24;
	let sc: HTMLElement | null = host;
	while (sc && sc !== doc.body && sc !== doc.documentElement) {
		const ov = win.getComputedStyle?.(sc)?.overflowY;
		if ((ov === 'auto' || ov === 'scroll') && sc.scrollHeight > sc.clientHeight) {
			const sr = sc.getBoundingClientRect();
			if (rect.top < sr.top + m) sc.scrollTop += rect.top - sr.top - m;
			else if (rect.bottom > sr.bottom - m) sc.scrollTop += rect.bottom - sr.bottom + m;
			return;
		}
		sc = sc.parentElement;
	}
	const vh = win.innerHeight || doc.documentElement.clientHeight;
	if (!vh) return;
	if (rect.top < m) win.scrollBy?.(0, rect.top - m);
	else if (rect.bottom > vh - m) win.scrollBy?.(0, rect.bottom - (vh - m));
};
