import type { BlockId, Point, Selection } from '../core/types.js';

export const BLOCK_ATTR = 'data-v9-block';
export const CONTENT_ATTR = 'data-v9-content';
export const ATOM_ATTR = 'data-v9-atom';

/** Walk all editable leaves (Text nodes and [data-v9-atom] elements) inside a block's content element. */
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
	point: Point
): { node: Node; offset: number } | null => {
	const content = contentOf(point.block);
	if (!content) return null;
	let hit: { node: Node; offset: number } | null = null;
	let lastText: Text | null = null;
	walkLeaves(content, (leaf, start, len) => {
		if (leaf.nodeType === 3) {
			lastText = leaf as Text;
			if (point.offset <= start + len) {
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
	if (lastText) return { node: lastText, offset: (lastText as Text).data.length };
	return { node: content, offset: 0 };
};

/** Read the browser's live DOM Selection inside `host` as a canonical `Selection`. */
export const readDomSelection = (host: HTMLElement): Selection => {
	const dom = host.ownerDocument.getSelection();
	if (!dom || dom.rangeCount === 0) return null;
	const anchor = domToPoint(host, dom.anchorNode, dom.anchorOffset);
	const focus = domToPoint(host, dom.focusNode, dom.focusOffset);
	if (!anchor || !focus) return null;
	return { kind: 'range', anchor, focus };
};

/** Project a canonical `Selection` into the browser's DOM Selection synchronously. */
export const writeDomSelection = (
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined,
	sel: Selection
): void => {
	const dom = host.ownerDocument.getSelection();
	if (!dom) return;
	if (!sel || sel.kind !== 'range') {
		if (dom.anchorNode && host.contains(dom.anchorNode)) dom.removeAllRanges();
		return;
	}
	const a = pointToDom(contentOf, sel.anchor);
	const f = pointToDom(contentOf, sel.focus);
	if (!a || !f) return;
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
