import { isMac, isMacPlatform } from '../core/editor.js';
import type { BlockId, Point, Selection } from '../core/types.js';

export const BLOCK_ATTR = 'data-edytor-block';
export const CONTENT_ATTR = 'data-edytor-content';
export const ATOM_ATTR = 'data-edytor-atom';
export const CARET_ANCHOR_ATTR = 'data-edytor-caret-anchor';
export { isMac, isMacPlatform };

export const getSelectionFor = (host: HTMLElement): globalThis.Selection | null => {
	const root = host.getRootNode?.() as
		| (ShadowRoot & { getSelection?: () => globalThis.Selection | null })
		| Document;
	if (root && root !== host.ownerDocument && typeof root.getSelection === 'function') {
		return root.getSelection();
	}
	return host.ownerDocument.getSelection();
};
export const elOf = (target: EventTarget | null): HTMLElement | null =>
	target instanceof Node
		? target.nodeType === 1
			? (target as HTMLElement)
			: target.parentElement
		: null;

export const isInEditableCaption = (host: HTMLElement, target: EventTarget | null): boolean => {
	const el = elOf(target);
	const content =
		el && host.contains(el) ? (el.closest(`[${CONTENT_ATTR}]`) as HTMLElement | null) : null;
	return !!content && host.contains(content) && content.getAttribute('contenteditable') === 'true';
};

export const blockElOf = (host: HTMLElement, id: BlockId): HTMLElement | null =>
	host.querySelector(`[${BLOCK_ATTR}="${id.replace(/"/g, '\\"')}"]`) as HTMLElement | null;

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
		if (leaf.nodeType === 3) {
			const raw = (leaf as Text).data;
			out += leaf.parentElement?.classList?.contains('Apple-converted-space')
				? raw.replace(/\u00A0/g, ' ')
				: raw;
		} else {
			out += '\uFFFC';
		}
	});
	return out;
};

const findLeafOffset = (
	content: HTMLElement,
	check: (leaf: Text | HTMLElement, start: number, len: number) => number | undefined
): number | null => {
	let found: number | null = null;
	walkLeaves(content, (leaf, start, len) => {
		const res = check(leaf, start, len);
		if (res !== undefined) {
			found = res;
			return true;
		}
	});
	return found;
};

/** Resolve a DOM `(node, offset)` inside `host` to a single canonical `Point = { block, offset }`. */
export const domToPoint = (host: HTMLElement, node: Node | null, offset: number): Point | null => {
	if (!node || !host.contains(node)) return null;
	// Whole-editor container range (`selectNodeContents(host)`): map to first/last block endpoints.
	if (node === host) {
		const blocks = host.querySelectorAll<HTMLElement>(`[${BLOCK_ATTR}]`);
		if (!blocks.length) return null;
		if (offset <= 0) {
			const id = blocks[0]!.getAttribute(BLOCK_ATTR);
			return id ? { block: id, offset: 0 } : null;
		}
		if (offset >= host.childNodes.length) {
			const last = blocks[blocks.length - 1]!;
			const id = last.getAttribute(BLOCK_ATTR);
			const content = last.querySelector<HTMLElement>(`[${CONTENT_ATTR}]`);
			return id ? { block: id, offset: content ? readDomText(content).length : 0 } : null;
		}
		const child = host.childNodes[offset] as HTMLElement | undefined;
		const b = child?.nodeType === 1 ? (child.closest(`[${BLOCK_ATTR}]`) ?? child.querySelector(`[${BLOCK_ATTR}]`)) : null;
		const id = b?.getAttribute(BLOCK_ATTR);
		return id ? { block: id, offset: 0 } : null;
	}
	const el = elOf(node);
	const contentEl = el?.closest(`[${CONTENT_ATTR}]`) as HTMLElement | null;
	// Parent element-boundary selection right before nested `[data-edytor-children]` targets the first child block.
	if (!contentEl && node.nodeType === 1) {
		const child = (node as HTMLElement).childNodes[offset] as HTMLElement | undefined;
		if (child?.nodeType === 1) {
			const nested = child.hasAttribute(BLOCK_ATTR)
				? child
				: child.querySelector<HTMLElement>(`[${BLOCK_ATTR}]`);
			const nid = nested?.getAttribute(BLOCK_ATTR);
			if (nid) return { block: nid, offset: 0 };
		}
	}
	const blockEl = (contentEl ?? el)?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
	const blockId = blockEl?.getAttribute(BLOCK_ATTR) as BlockId | null;
	if (!blockId || !blockEl) return null;
	const content = contentEl ?? (blockEl.querySelector(`[${CONTENT_ATTR}]`) as HTMLElement | null);
	if (!content) return { block: blockId, offset: 0 };

	const atomEl = el?.closest(`[${ATOM_ATTR}]`) as HTMLElement | null;
	if (atomEl && content.contains(atomEl)) {
		const found = findLeafOffset(content, (leaf, start) =>
			leaf === atomEl ? start + (offset > 0 ? 1 : 0) : undefined
		);
		if (found !== null) return { block: blockId, offset: found };
	}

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

	if (node.nodeType === 3) {
		const data = (node as Text).data;
		let off = Math.min(offset, data.length);
		// Normalize split UTF-16 surrogate pairs to grapheme boundary
		if (
			off > 0 &&
			off < data.length &&
			data.charCodeAt(off - 1) >= 0xd800 &&
			data.charCodeAt(off - 1) <= 0xdbff &&
			data.charCodeAt(off) >= 0xdc00 &&
			data.charCodeAt(off) <= 0xdfff
		) {
			off += 1;
		}
		const found = findLeafOffset(content, (leaf, start) =>
			leaf === node ? start + off : undefined
		);
		return { block: blockId, offset: found ?? 0 };
	}

	const container = node as HTMLElement;
	const targetChild = container.childNodes[offset] ?? null;
	let total = 0;
	const resolved = findLeafOffset(content, (leaf, start, len) => {
		if (
			targetChild
				? leaf === targetChild || targetChild.contains(leaf)
				: container !== content &&
					!(container.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_CONTAINED_BY) &&
					Boolean(container.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_FOLLOWING)
		) {
			return start;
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
	if (!node || !host.contains(node) || isInEditableCaption(host, node)) return null;
	const b = elOf(node)?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
	return b?.getAttribute('contenteditable') === 'false' ? b.getAttribute(BLOCK_ATTR) : null;
};

const readEndpointPair = (
	host: HTMLElement,
	n1: Node | null,
	o1: number,
	n2: Node | null,
	o2: number
): { voidId: BlockId } | { start: Point; end: Point } | null => {
	const v1 = voidBlockIdOf(host, n1);
	if (v1 && v1 === voidBlockIdOf(host, n2)) return { voidId: v1 };
	const start = domToPoint(host, n1, o1);
	const end = domToPoint(host, n2, o2);
	return start && end ? { start, end } : null;
};

/** Read the browser's live DOM Selection inside `host` as a canonical `Selection`. */
export const readDomSelection = (host: HTMLElement): Selection => {
	const dom = getSelectionFor(host);
	if (!dom) return null;
	let aNode = dom.anchorNode;
	let aOff = dom.anchorOffset;
	let fNode = dom.focusNode;
	let fOff = dom.focusOffset;
	const root = host.getRootNode?.() as Document | ShadowRoot;
	if ((!aNode || !host.contains(aNode)) && root && root !== host.ownerDocument) {
		const getComp = (
			dom as unknown as {
				getComposedRanges?: (opts: { shadowRoots: ShadowRoot[] } | ShadowRoot) => StaticRange[];
			}
		).getComposedRanges;
		if (typeof getComp === 'function') {
			let ranges: StaticRange[] | undefined;
			try {
				ranges = getComp.call(dom, { shadowRoots: [root as ShadowRoot] });
			} catch {
				try {
					ranges = getComp.call(dom, root as ShadowRoot);
				} catch {
					ranges = undefined;
				}
			}
			const r = ranges?.[0];
			if (r) {
				aNode = r.startContainer;
				aOff = r.startOffset;
				fNode = r.endContainer;
				fOff = r.endOffset;
			}
		}
	}
	if (!aNode || !fNode) return null;
	const res = readEndpointPair(host, aNode, aOff, fNode, fOff);
	if (!res) return null;
	return 'voidId' in res
		? { kind: 'blocks', ids: [res.voidId] }
		: { kind: 'range', anchor: res.start, focus: res.end };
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
	const res = readEndpointPair(
		host,
		sr.startContainer,
		sr.startOffset,
		sr.endContainer,
		sr.endOffset
	);
	return res && 'start' in res ? res : null;
};

/** Project a canonical `Selection` into the browser's DOM Selection synchronously. */
export const writeDomSelection = (
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined,
	sel: Selection,
	caretAnchor?: { clear(): void; place(parent: Node, before: Node | null): Text }
): void => {
	const dom = getSelectionFor(host);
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
			return;
		}
	} catch {
		// Fall back to forward Range restoration if setBaseAndExtent throws
	}
	try {
		const r = host.ownerDocument.createRange();
		const cmp =
			a.node === f.node
				? a.offset - f.offset
				: a.node.compareDocumentPosition(f.node) & Node.DOCUMENT_POSITION_PRECEDING
					? 1
					: -1;
		const [s, e] = cmp <= 0 ? [a, f] : [f, a];
		r.setStart(s.node, s.offset);
		r.setEnd(e.node, e.offset);
		dom.removeAllRanges();
		dom.addRange(r);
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
		const cand = hasRect(first) ? first : elOf(dom.focusNode)?.getBoundingClientRect?.();
		rect = hasRect(cand) ? cand : undefined;
	} catch {
		return;
	}
	if (!rect) return;

	const m = 24;
	const delta = (top: number, bot: number) =>
		rect.top < top + m ? rect.top - top - m : rect.bottom > bot - m ? rect.bottom - bot + m : 0;
	for (
		let sc: HTMLElement | null = host;
		sc && sc !== doc.body && sc !== doc.documentElement;
		sc = sc.parentElement
	) {
		const ov = win.getComputedStyle?.(sc)?.overflowY;
		if ((ov === 'auto' || ov === 'scroll') && sc.scrollHeight > sc.clientHeight) {
			const sr = sc.getBoundingClientRect();
			sc.scrollTop += delta(sr.top, sr.bottom);
			return;
		}
	}
	const vh = win.innerHeight || doc.documentElement.clientHeight;
	const d = vh ? delta(0, vh) : 0;
	if (d) win.scrollBy?.(0, d);
};
