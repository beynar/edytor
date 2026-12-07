import { isMac, isMacPlatform } from '../core/editor.js';
import type { BlockId, Point, Selection } from '../core/types.js';

export const BLOCK_ATTR = 'data-edytor-block';
export const CONTENT_ATTR = 'data-edytor-content';
export const ATOM_ATTR = 'data-edytor-atom';
export const CARET_ANCHOR_ATTR = 'data-edytor-caret-anchor';
export { isMac, isMacPlatform };

const B_SEL = `[${BLOCK_ATTR}]`;
const C_SEL = `[${CONTENT_ATTR}]`;
const ga = (el: Element | null | undefined, k: string) => el?.getAttribute(k) ?? null;

export const bindEvents = (
	target: EventTarget,
	entries: readonly [string, EventListener][]
): (() => void) => {
	for (const [ev, fn] of entries) target.addEventListener(ev, fn);
	return () => {
		for (const [ev, fn] of entries) target.removeEventListener(ev, fn);
	};
};

export const getSelectionFor = (host: HTMLElement): globalThis.Selection | null => {
	const root = host.getRootNode?.() as
		| (ShadowRoot & { getSelection?: () => globalThis.Selection | null })
		| Document;
	return root && root !== host.ownerDocument && typeof root.getSelection === 'function'
		? root.getSelection()
		: host.ownerDocument.getSelection();
};

export const elOf = (t: EventTarget | null): HTMLElement | null =>
	t instanceof Node ? (t.nodeType === 1 ? (t as HTMLElement) : t.parentElement) : null;

export const blockIdOf = (host: HTMLElement, target: EventTarget | null): BlockId | null => {
	const el = elOf(target);
	const b = el && host.contains(el) ? el.closest(B_SEL) : null;
	return b && host.contains(b) ? ga(b, BLOCK_ATTR) : null;
};

export const isInEditableCaption = (host: HTMLElement, target: EventTarget | null): boolean => {
	const el = elOf(target);
	const c = el && host.contains(el) ? el.closest(C_SEL) : null;
	return !!c && host.contains(c) && ga(c, 'contenteditable') === 'true';
};

export const blockElOf = (host: HTMLElement, id: BlockId): HTMLElement | null =>
	host.querySelector(`[${BLOCK_ATTR}="${id.replace(/"/g, '\\"')}"]`);

const walkLeaves = (
	root: HTMLElement,
	visit: (leaf: Text | HTMLElement, start: number, len: number) => boolean | void
) => {
	let off = 0;
	const walk = (n: Node): boolean => {
		if (n.nodeType === 3) {
			const len = (n as Text).data.length;
			if (visit(n as Text, off, len) === true) return true;
			off += len;
		} else if (n.nodeType === 1) {
			const el = n as HTMLElement;
			if (el.hasAttribute(CARET_ANCHOR_ATTR)) return false;
			if (el.hasAttribute(ATOM_ATTR)) {
				if (visit(el, off, 1) === true) return true;
				off++;
				return false;
			}
			for (let c = el.firstChild; c; c = c.nextSibling) if (walk(c)) return true;
		}
		return false;
	};
	walk(root);
};

/** Read the canonical text representation of a block's content element (atoms as '\uFFFC'). */
export const readDomText = (contentEl: HTMLElement): string => {
	let out = '';
	walkLeaves(contentEl, (leaf) => {
		out +=
			leaf.nodeType === 3
				? leaf.parentElement?.classList?.contains('Apple-converted-space')
					? (leaf as Text).data.replace(/\u00A0/g, ' ')
					: (leaf as Text).data
				: '\uFFFC';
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
		if (res !== undefined) return ((found = res), true);
	});
	return found;
};

/** Resolve a DOM `(node, offset)` inside `host` to a single canonical `Point = { block, offset }`. */
export const domToPoint = (host: HTMLElement, node: Node | null, offset: number): Point | null => {
	if (!node || !host.contains(node)) return null;
	const el = elOf(node);
	const contentEl = el?.closest(C_SEL) as HTMLElement | null;

	if (!contentEl && node.nodeType === 1) {
		const container = node as HTMLElement;
		if (node === host) {
			const blocks = host.querySelectorAll<HTMLElement>(B_SEL);
			if (!blocks.length) return null;
			if (offset <= 0) {
				const id = ga(blocks[0], BLOCK_ATTR);
				return id ? { block: id, offset: 0 } : null;
			}
			if (offset >= host.childNodes.length) {
				const last = blocks[blocks.length - 1]!;
				const id = ga(last, BLOCK_ATTR);
				const c = last.querySelector<HTMLElement>(C_SEL);
				return id ? { block: id, offset: c ? readDomText(c).length : 0 } : null;
			}
		}
		const child = container.childNodes[offset] as HTMLElement | undefined;
		if (child?.nodeType === 1) {
			const nested = child.hasAttribute(BLOCK_ATTR)
				? child
				: (child.closest(B_SEL) ?? child.querySelector<HTMLElement>(B_SEL));
			const nid = ga(nested, BLOCK_ATTR);
			if (nid && (node === host || nested !== container)) return { block: nid, offset: 0 };
		}
		if (node === host) return null;
	}

	const blockEl = (contentEl ?? el)?.closest(B_SEL) as HTMLElement | null;
	const block = ga(blockEl, BLOCK_ATTR);
	if (!block || !blockEl) return null;
	const content = contentEl ?? blockEl.querySelector<HTMLElement>(C_SEL);
	if (!content) return { block, offset: 0 };

	const atomEl = el?.closest(`[${ATOM_ATTR}]`);
	if (atomEl && content.contains(atomEl)) {
		const found = findLeafOffset(content, (leaf, start) =>
			leaf === atomEl ? start + (offset > 0 ? 1 : 0) : undefined
		);
		if (found !== null) return { block, offset: found };
	}

	const anchorEl = el?.closest(`[${CARET_ANCHOR_ATTR}]`);
	if (anchorEl && content.contains(anchorEl)) {
		let pos = 0;
		walkLeaves(content, (leaf, start, len) =>
			anchorEl.compareDocumentPosition(leaf) & 4 ? ((pos = start), true) : void (pos = start + len)
		);
		return { block, offset: pos };
	}

	if (node.nodeType === 3) {
		const data = (node as Text).data;
		let off = Math.min(offset, data.length);
		if (off > 0 && off < data.length) {
			const hi = data.charCodeAt(off - 1);
			const lo = data.charCodeAt(off);
			if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) off++;
		}
		return {
			block,
			offset:
				findLeafOffset(content, (leaf, start) => (leaf === node ? start + off : undefined)) ?? 0
		};
	}

	const container = node as HTMLElement;
	const target = container.childNodes[offset] ?? null;
	let total = 0;
	const resolved = findLeafOffset(content, (leaf, start, len) => {
		const rel = target ? 0 : container.compareDocumentPosition(leaf);
		if (
			target
				? leaf === target || target.contains(leaf)
				: container !== content && !(rel & 16) && !!(rel & 4)
		)
			return start;
		total = start + len;
	});
	return { block, offset: resolved ?? total };
};

/** Resolve a canonical `Point = { block, offset }` to a concrete DOM `(node, offset)`. */
export const pointToDom = (
	contentOf: (id: BlockId) => HTMLElement | undefined,
	point: Point,
	preferOutside = false
): { node: Node; offset: number } | null => {
	const content = contentOf(point.block);
	if (!content) return null;
	if (preferOutside && !point.offset) return { node: content, offset: 0 };
	let hit: { node: Node; offset: number } | null = null;
	let lastText: Text | null = null;
	let totalLen = 0;
	walkLeaves(content, (leaf, start, len) => {
		totalLen = start + len;
		if (leaf.nodeType === 3) {
			lastText = leaf as Text;
			if (point.offset < totalLen || (point.offset === totalLen && !preferOutside)) {
				return ((hit = { node: leaf, offset: Math.max(0, point.offset - start) }), true);
			}
		} else if (leaf.parentNode && point.offset <= start + 1) {
			const idx = Array.prototype.indexOf.call(leaf.parentNode.childNodes, leaf);
			return (
				(hit = { node: leaf.parentNode, offset: point.offset <= start ? idx : idx + 1 }),
				true
			);
		}
	});
	if (hit) return hit;
	if (preferOutside && point.offset >= totalLen)
		return { node: content, offset: content.childNodes.length };
	return lastText
		? { node: lastText, offset: (lastText as Text).data.length }
		: { node: content, offset: 0 };
};

const voidBlockIdOf = (host: HTMLElement, node: Node | null): BlockId | null => {
	if (!node || !host.contains(node) || isInEditableCaption(host, node)) return null;
	const b = elOf(node)?.closest(B_SEL);
	return ga(b, 'contenteditable') === 'false' ? ga(b, BLOCK_ATTR) : null;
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
	let [aNode, aOff, fNode, fOff] = [
		dom.anchorNode,
		dom.anchorOffset,
		dom.focusNode,
		dom.focusOffset
	];
	const root = host.getRootNode?.() as Document | ShadowRoot;
	if ((!aNode || !host.contains(aNode)) && root && root !== host.ownerDocument) {
		const getComp = (dom as unknown as { getComposedRanges?: (...a: unknown[]) => StaticRange[] })
			.getComposedRanges;
		if (typeof getComp === 'function') {
			let r: StaticRange | undefined;
			try {
				r = getComp.call(dom, { shadowRoots: [root] })?.[0];
			} catch {
				try {
					r = getComp.call(dom, root)?.[0];
				} catch {
					r = undefined;
				}
			}
			if (r)
				[aNode, aOff, fNode, fOff] = [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
		}
	}
	const res = aNode && fNode ? readEndpointPair(host, aNode, aOff, fNode, fOff) : null;
	return !res
		? null
		: 'voidId' in res
			? { kind: 'blocks', ids: [res.voidId] }
			: { kind: 'range', anchor: res.start, focus: res.end };
};

export const firstTargetRange = (e: InputEvent): StaticRange | undefined => {
	try {
		return e.getTargetRanges?.()[0];
	} catch {
		return undefined;
	}
};

export const staticRangeToPoints = (
	host: HTMLElement,
	sr?: StaticRange
): { start: Point; end: Point } | null => {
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

/** Map `InputEvent.getTargetRanges()[0]` (Safari/Android autocorrect, swipe-delete, dead keys) to canonical points. */
export const targetRangeToPoints = (
	host: HTMLElement,
	e: InputEvent
): { start: Point; end: Point } | null => staticRangeToPoints(host, firstTargetRange(e));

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
		if (dom.rangeCount && dom.anchorNode && host.contains(dom.anchorNode)) dom.removeAllRanges();
		return;
	}
	const withMarks =
		sel.marks !== undefined &&
		sel.anchor.block === sel.focus.block &&
		sel.anchor.offset === sel.focus.offset;
	let a = pointToDom(contentOf, sel.anchor, withMarks);
	let f = withMarks ? a : pointToDom(contentOf, sel.focus);
	if (!a || !f) return;

	if (withMarks && caretAnchor) {
		const content = contentOf(sel.anchor.block);
		if (
			content &&
			((a.node === content && content.childNodes.length > 0) ||
				(a.node.nodeType === 3 && !a.offset && (a.node as Text).data.startsWith('\n')))
		) {
			const parent = a.node === content ? content : a.node.parentNode;
			const before = a.node === content ? (content.childNodes[a.offset] ?? null) : a.node;
			if (parent) a = f = { node: caretAnchor.place(parent, before), offset: 1 };
		}
	}
	if (
		dom.anchorNode === a.node &&
		dom.anchorOffset === a.offset &&
		dom.focusNode === f.node &&
		dom.focusOffset === f.offset
	) {
		return;
	}
	try {
		if (typeof dom.setBaseAndExtent === 'function')
			return dom.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
	} catch {
		// Fall back to forward Range restoration if setBaseAndExtent throws
	}
	try {
		const r = host.ownerDocument.createRange();
		const [s, e] =
			(a.node === f.node
				? a.offset - f.offset
				: a.node.compareDocumentPosition(f.node) & 2
					? 1
					: -1) <= 0
				? [a, f]
				: [f, a];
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
	if (!win || !dom?.rangeCount || !dom.focusNode || !host.contains(dom.focusNode)) return;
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
	const delta = (top: number, bot: number) =>
		rect.top < top + 24 ? rect.top - top - 24 : rect.bottom > bot - 24 ? rect.bottom - bot + 24 : 0;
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
