import { isMac, isMacPlatform } from '../core/editor.js';
import { isSurrSplit } from '../core/local.js';
import { isCollapsed, isRange } from '../core/selection.js';
import type { BlockId, Point, Selection } from '../core/types.js';
import { elOf, rect as rectOf, styleOf } from '../utils/dom.js';

export const edAttr = (s: string) => `data-edytor-${s}`;
export const BLOCK_ATTR = edAttr('block');
export const CONTENT_ATTR = edAttr('content');
export const ATOM_ATTR = edAttr('atom');
export const CARET_ANCHOR_ATTR = edAttr('caret-anchor');
export const CHILDREN_ATTR = edAttr('children');
export const CONTROL_ATTR = edAttr('control');
export const EMPTY_ATTR = edAttr('empty');
export const RTL_RE = /[\u0591-\u07FF\u200F\uFB1D-\uFDFD\uFE70-\uFEFC]/;
export const LTR_RE = /[A-Za-z\u00C0-\u02B8\u0370-\u0590\u0800-\u1FFF\u2C00-\uFB1C]/;
export { elOf, isMac, isMacPlatform };

const B_SEL = `[${BLOCK_ATTR}]`;
const C_SEL = `[${CONTENT_ATTR}]`;
const CE = 'contenteditable';
export const ga = (el: Element | null | undefined, k: string) => el?.getAttribute(k) ?? null;
export const hasAttr = (el: Element, k: string) => el.hasAttribute(k);
const childIdx = (p: Node, c: Node) => [...p.childNodes].indexOf(c as ChildNode);

export const bindEvents = (
	target: EventTarget,
	entries: readonly [string, EventListener][]
): (() => void) => {
	for (const [ev, fn] of entries) target.addEventListener(ev, fn);
	return () => {
		for (const [ev, fn] of entries) target.removeEventListener(ev, fn);
	};
};

export const activeElOf = (host: HTMLElement): Element | null =>
	(host.getRootNode?.() as { activeElement?: Element | null } | undefined)?.activeElement ??
	host.ownerDocument.activeElement;

export const shadowRootsOf = (host: HTMLElement): ShadowRoot[] => {
	const out: ShadowRoot[] = [];
	for (let cur: Node | null = host; cur; ) {
		const r = cur.getRootNode?.();
		if (r && r !== host.ownerDocument && 'host' in r) {
			out.push(r as ShadowRoot);
			cur = (r as ShadowRoot).host;
		} else break;
	}
	return out;
};

export const getSelectionFor = (host: HTMLElement): globalThis.Selection | null =>
	(
		host.getRootNode?.() as { getSelection?: () => globalThis.Selection | null } | undefined
	)?.getSelection?.() ?? host.ownerDocument.getSelection();

const hostClosest = (host: HTMLElement, target: EventTarget | null, sel: string) => {
	const el = elOf(target);
	const hit = el && host.contains(el) ? el.closest(sel) : null;
	return hit && host.contains(hit) ? hit : null;
};
export const blockIdOf = (host: HTMLElement, target: EventTarget | null): BlockId | null =>
	ga(hostClosest(host, target, B_SEL), BLOCK_ATTR);

export const isInEditableCaption = (host: HTMLElement, target: EventTarget | null): boolean =>
	ga(hostClosest(host, target, C_SEL), CE) === 'true';

export const blockElOf = (host: HTMLElement, id: BlockId): HTMLElement | null =>
	host.querySelector(`[${BLOCK_ATTR}="${id.replace(/"/g, '\\"')}"]`);

const walkLeaves = (
	root: HTMLElement,
	visit: (leaf: Text | HTMLElement, start: number, len: number, text?: string) => boolean | void,
	includeAnchor = false
) => {
	let off = 0;
	const walk = (n: Node, inAnchor = false): boolean => {
		if (n.nodeType === 3) {
			const raw = (n as Text).data;
			const txt = inAnchor ? raw.replace(/\u200B/g, '') : raw;
			if (txt.length || !inAnchor) {
				if (visit(n as Text, off, txt.length, txt) === true) return true;
				off += txt.length;
			}
		} else if (n.nodeType === 1) {
			const el = n as HTMLElement;
			if (hasAttr(el, CARET_ANCHOR_ATTR)) {
				if (!includeAnchor) return false;
				inAnchor = true;
			} else if (hasAttr(el, ATOM_ATTR)) {
				return visit(el, off++, 1) === true;
			} else if (el !== root && (hasAttr(el, CONTROL_ATTR) || ga(el, CE) === 'false')) {
				return false;
			} else if (hasAttr(el, edAttr('mark'))) {
				const slot = el.querySelector<HTMLElement>(`[${edAttr('mark-slot')}]`);
				if (slot) return walk(slot, inAnchor);
			}
			for (let c = el.firstChild; c; c = c.nextSibling) if (walk(c, inAnchor)) return true;
		}
		return false;
	};
	walk(root);
};

/** Read the canonical text representation of a block's content element (atoms as '\uFFFC'). */
export const readDomText = (contentEl: HTMLElement): string => {
	let out = '';
	walkLeaves(
		contentEl,
		(leaf, _start, _len, txt) => {
			out +=
				txt === undefined
					? '\uFFFC'
					: leaf.parentElement?.classList?.contains('Apple-converted-space')
						? txt.replace(/\u00A0/g, ' ')
						: txt;
		},
		true
	);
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

const edgeBlockEl = (root: HTMLElement, last = false): HTMLElement | null => {
	const list = root.querySelectorAll<HTMLElement>(C_SEL);
	if (list.length) return (last ? list[list.length - 1]! : list[0]!).closest<HTMLElement>(B_SEL);
	const bs = root.querySelectorAll<HTMLElement>(B_SEL);
	return bs.length ? (last ? bs[bs.length - 1]! : bs[0]!) : null;
};

/** Resolve a DOM `(node, offset)` inside `host` to a single canonical `Point = { block, offset }`. */
export const domToPoint = (host: HTMLElement, node: Node | null, offset: number): Point | null => {
	if (!node || !host.contains(node)) return null;
	const el = elOf(node);
	const contentEl = el?.closest<HTMLElement>(C_SEL) ?? null;

	if (!contentEl && node.nodeType === 1) {
		if (node === host && (offset <= 0 || offset >= host.childNodes.length)) {
			const edge = edgeBlockEl(host, offset > 0);
			const id = ga(edge, BLOCK_ATTR);
			const c = offset > 0 ? edge?.querySelector<HTMLElement>(C_SEL) : null;
			return id ? { block: id, offset: c ? readDomText(c).length : 0 } : null;
		}
		const child = node.childNodes[offset] as HTMLElement | undefined;
		if (child?.nodeType === 1) {
			const nested = edgeBlockEl(child) ?? child.closest(B_SEL);
			const nid = ga(nested, BLOCK_ATTR);
			if (nid && (node === host || nested !== node)) return { block: nid, offset: 0 };
		}
		if (node === host) return null;
	}

	const blockEl = (contentEl ?? el)?.closest<HTMLElement>(B_SEL);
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
		if (node.nodeType === 3)
			pos += (node as Text).data.slice(0, offset).replace(/\u200B/g, '').length;
		return { block, offset: pos };
	}

	if (node.nodeType === 3) {
		const data = (node as Text).data;
		let off = Math.min(offset, data.length);
		if (isSurrSplit(data, off)) off++;
		return {
			block,
			offset:
				findLeafOffset(content, (leaf, start) => (leaf === node ? start + off : undefined)) ?? 0
		};
	}

	const target = node.childNodes[offset] ?? null;
	let total = 0;
	const resolved = findLeafOffset(content, (leaf, start, len) => {
		const rel = target ? 0 : node.compareDocumentPosition(leaf);
		if (
			target
				? leaf === target || !!(target.compareDocumentPosition(leaf) & 4)
				: node !== content && !(rel & 16) && !!(rel & 4)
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
			if (
				preferOutside &&
				point.offset === start &&
				leaf.parentNode &&
				leaf.parentNode !== content
			) {
				let w: Node = leaf;
				while (w.parentNode && w.parentNode !== content) w = w.parentNode;
				return ((hit = { node: content, offset: childIdx(content, w) }), true);
			}
			if (point.offset < totalLen || (point.offset === totalLen && !preferOutside))
				return ((hit = { node: leaf, offset: Math.max(0, point.offset - start) }), true);
		} else if (leaf.parentNode && point.offset <= start + 1) {
			const idx = childIdx(leaf.parentNode, leaf);
			return (
				(hit = { node: leaf.parentNode, offset: point.offset <= start ? idx : idx + 1 }),
				true
			);
		}
	});
	if (hit) return hit;
	if (preferOutside && point.offset >= totalLen) {
		return {
			node: content,
			offset: Math.max(
				0,
				content.childNodes.length - (content.lastChild?.nodeName === 'BR' ? 1 : 0)
			)
		};
	}
	return lastText
		? { node: lastText, offset: (lastText as Text).data.length }
		: { node: content, offset: 0 };
};

const voidBlockIdOf = (host: HTMLElement, node: Node | null, offset?: number): BlockId | null => {
	if (!node || !host.contains(node) || isInEditableCaption(host, node)) return null;
	const ch = node === host && offset !== undefined ? host.childNodes[offset] : null;
	const b = ch?.nodeType === 1 ? (ch as Element) : elOf(node)?.closest(B_SEL);
	return ga(b, CE) === 'false' ? ga(b, BLOCK_ATTR) : null;
};

const readEndpointPair = (
	host: HTMLElement,
	n1: Node | null,
	o1: number,
	n2: Node | null,
	o2: number
): { voidId: BlockId } | { start: Point; end: Point } | null => {
	const v1 = voidBlockIdOf(host, n1, o1);
	const v2 = voidBlockIdOf(host, n2, n2 === host && o2 > o1 ? o2 - 1 : o2);
	if (v1 && v1 === v2) return { voidId: v1 };
	const start = domToPoint(host, n1, o1);
	const end = domToPoint(host, n2, o2);
	return start && end ? { start, end } : null;
};

const domEndpoints = (
	host: HTMLElement,
	dom = getSelectionFor(host)
): [Node | null, number, Node | null, number] | null => {
	if (!dom) return null;
	const r0 = dom.rangeCount > 1 ? dom.getRangeAt(0) : null;
	const rN = r0 && dom.getRangeAt(dom.rangeCount - 1);
	let ep: [Node | null, number, Node | null, number] = rN
		? [r0!.startContainer, r0!.startOffset, rN.endContainer, rN.endOffset]
		: [dom.anchorNode, dom.anchorOffset, dom.focusNode, dom.focusOffset];
	if (!ep[0] || !host.contains(ep[0])) {
		const shadowRoots = shadowRootsOf(host);
		const fn = (dom as unknown as { getComposedRanges?: (...a: unknown[]) => StaticRange[] })
			.getComposedRanges;
		if (shadowRoots.length && fn) {
			let r: StaticRange | undefined;
			try {
				r = fn.call(dom, { shadowRoots })?.[0];
			} catch {
				// WebKit <18.2 (Safari 17.x) takes variadic (...shadowRoots) instead of an options dict
				try {
					r = fn.apply(dom, shadowRoots)?.[0];
				} catch {
					/* unsupported */
				}
			}
			if (r)
				ep =
					(dom as { direction?: string }).direction === 'backward'
						? [r.endContainer, r.endOffset, r.startContainer, r.startOffset]
						: [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
		}
	}
	return ep;
};

/** Read the browser's live DOM Selection inside `host` as a canonical `Selection`. */
export const readDomSelection = (host: HTMLElement): Selection => {
	const ep = domEndpoints(host);
	const res = ep?.[0] && ep[2] ? readEndpointPair(host, ...ep) : null;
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
	let a: { node: Node; offset: number } | null;
	let f: { node: Node; offset: number } | null;
	if (!isRange(sel)) {
		const empty = !sel && activeElOf(host) === host && host.querySelector(`[${EMPTY_ATTR}]`);
		if (!empty) {
			const a0 = dom.rangeCount ? domEndpoints(host, dom)?.[0] : null;
			if (a0 && host.contains(a0)) dom.removeAllRanges();
			return;
		}
		a = f = { node: empty, offset: 0 };
	} else {
		const withMarks = sel.marks !== undefined && isCollapsed(sel);
		a = pointToDom(contentOf, sel.anchor, withMarks);
		f = withMarks ? a : pointToDom(contentOf, sel.focus);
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
		dom.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
	} catch {
		try {
			const r = host.ownerDocument.createRange();
			const [s, e] = (
				a.node === f.node ? a.offset > f.offset : a.node.compareDocumentPosition(f.node) & 2
			)
				? [f, a]
				: [a, f];
			r.setStart(s.node, s.offset);
			r.setEnd(e.node, e.offset);
			(dom.removeAllRanges(), dom.addRange(r));
		} catch {
			// Detached node or stale offset
		}
	}
};

const hasRect = (r?: DOMRect): r is DOMRect =>
	!!r && (r.height > 0 || r.top !== 0 || r.bottom !== 0);

/** Measure the collapsed DOMRect of the browser's live focus caret inside `host`. */
export const focusCaretRect = (host: HTMLElement): DOMRect | null => {
	const ep = domEndpoints(host);
	const fNode = ep?.[2];
	if (!fNode || !host.contains(fNode)) return null;
	try {
		const r = host.ownerDocument.createRange();
		r.setStart(fNode, ep[3]);
		r.collapse(true);
		const first = r.getClientRects?.()[0];
		const cand = hasRect(first) ? first : elOf(fNode)?.getBoundingClientRect?.();
		return hasRect(cand) ? cand : null;
	} catch {
		return null;
	}
};

/** Gently scroll the caret into view only when its rect lies outside the visible viewport/scroller. */
export const scrollCaretIntoView = (host: HTMLElement): void => {
	const doc = host.ownerDocument;
	const win = doc.defaultView;
	const rect = win ? focusCaretRect(host) : null;
	if (!win || !rect) return;
	const delta = (a: number, b: number, lo: number, hi: number, pad: number) =>
		a < lo + pad ? a - lo - pad : b > hi - pad ? b - hi + pad : 0;
	const pos = [rect.top, rect.bottom, rect.left, rect.right];
	for (
		let sc: HTMLElement | null = host;
		sc && sc !== doc.body && sc !== doc.documentElement;
		sc =
			sc.assignedSlot ??
			sc.parentElement ??
			((sc.getRootNode?.() as ShadowRoot)?.host as HTMLElement | undefined) ??
			null
	) {
		const cs = styleOf(sc);
		const oy = /auto|scroll/.test(cs?.overflowY ?? '') && sc.scrollHeight > sc.clientHeight;
		const ox = /auto|scroll/.test(cs?.overflowX ?? '') && sc.scrollWidth > sc.clientWidth;
		if (!oy && !ox) continue;
		const sr = rectOf(sc);
		for (const [ok, k, a, b, lo, hi, pad] of [
			[oy, 'scrollTop', 0, 1, sr.top, sr.bottom, 24],
			[ox, 'scrollLeft', 2, 3, sr.left, sr.right, 16]
		] as const) {
			if (!ok) continue;
			const prev = sc[k];
			sc[k] += delta(pos[a]!, pos[b]!, lo, hi, pad);
			const ap = sc[k] - prev;
			((pos[a]! -= ap), (pos[b]! -= ap));
		}
	}
	const vv = win.visualViewport;
	const vpTop = vv?.offsetTop ?? 0;
	const vpBot = vv ? vpTop + vv.height : win.innerHeight || doc.documentElement.clientHeight;
	const dy = vpBot > vpTop ? delta(pos[0]!, pos[1]!, vpTop, vpBot, 24) : 0;
	if (dy) win.scrollBy?.(0, dy);
};
