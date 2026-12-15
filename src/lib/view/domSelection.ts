import { isString, max, min } from '../utils/collections.js';
import { isMacPlatform } from '../core/editor.js';
import { isSurrSplit } from '../core/local.js';
import { blocksSelection, isCollapsed, isRange, point, rangeSelection } from '../core/selection.js';
import type { BlockId, Point, Selection } from '../core/types.js';
import {
	isTextNode,
	isElementNode,
	contains,
	closest,
	closestAttr,
	cmpPos,
	docOf,
	elOf,
	firstOf,
	kidsOf,
	parentOf,
	qs,
	rect as rectOf,
	styleOf,
	textOfNode
} from '../utils/dom.js';

/* @__NO_SIDE_EFFECTS__ */
export const edAttr = (s: string) => `data-edytor-${s}`;
export const [
	BLOCK_ATTR,
	CONTENT_ATTR,
	ATOM_ATTR,
	CARET_ANCHOR_ATTR,
	CHILDREN_ATTR,
	CONTROL_ATTR,
	EMPTY_ATTR,
	MARK_ATTR,
	MARK_SLOT_ATTR
] = /* @__PURE__ */ 'block content atom caret-anchor children control empty mark mark-slot'
	.split(' ')
	.map(edAttr) as [string, string, string, string, string, string, string, string, string];
export const RTL_RE = /[\u0591-\u07FF\u200F\uFB1D-\uFDFD\uFE70-\uFEFC]/;
export const LTR_RE = /[A-Za-z\u00C0-\u02B8\u0370-\u0590\u0800-\u1FFF\u2C00-\uFB1C]/;
export { elOf, isMacPlatform };

export const attrSel = (a: string) => `[${a}]`;
export const qsAttr = (el: ParentNode | null | undefined, a: string) => qs(el, attrSel(a));
export const ga = (el: Element | null | undefined, k: string) => el?.getAttribute(k) ?? null;
export const isCe = (el: Element | null | undefined, v = 'true') => ga(el, 'contenteditable') === v;
export const hasAttr = (el: Element, k: string) => el.hasAttribute(k);
export const isBr = (n?: Node | null) => n?.nodeName === 'BR';
const childIdx = (p: Node, c: Node) => [...kidsOf(p)].indexOf(c as ChildNode);
const domPt = (node: Node, offset: number) => ({ node, offset });

export const bindEvents = (
	target: EventTarget,
	handlers: Record<string, EventListener>
): (() => void) => {
	const toggle = (p: 'add' | 'remove') => {
		for (const ev in handlers) target[`${p}EventListener`](ev, handlers[ev]!);
	};
	return (toggle('add'), () => toggle('remove'));
};

const rootOf = (n: Node) =>
	n.getRootNode?.() as
		| (ShadowRoot & { getSelection?: () => globalThis.Selection | null })
		| undefined;
export const isDocRoot = (doc: Document, el: Element | null | undefined) =>
	!el || el === doc.body || el === doc.documentElement;

export const activeElOf = (host: HTMLElement): Element | null =>
	rootOf(host)?.activeElement ?? docOf(host).activeElement;

export const shadowRootsOf = (host: HTMLElement): ShadowRoot[] => {
	const out: ShadowRoot[] = [];
	for (let r = rootOf(host); r?.host; r = rootOf(r.host)) out.push(r);
	return out;
};

export const getSelectionFor = (host: HTMLElement): globalThis.Selection | null =>
	rootOf(host)?.getSelection?.() ?? docOf(host).getSelection();

export const hostClosest = <T extends Element = HTMLElement>(
	host: HTMLElement,
	target: EventTarget | null,
	sel: string
): T | null => {
	const hit = closest<T>(target, sel);
	return contains(host, hit) ? hit : null;
};
export const hostAttr = (host: HTMLElement, target: EventTarget | null, a: string) =>
	hostClosest(host, target, attrSel(a));
export const blockIdOf = (host: HTMLElement, target: EventTarget | null): BlockId | null =>
	ga(hostAttr(host, target, BLOCK_ATTR), BLOCK_ATTR);

export const isInEditableCaption = (host: HTMLElement, target: EventTarget | null): boolean =>
	isCe(hostAttr(host, target, CONTENT_ATTR));

export const blockElOf = (host: HTMLElement, id: BlockId): HTMLElement | null =>
	qs(host, `[${BLOCK_ATTR}="${id.replace(/"/g, '\\"')}"]`);

export const rangeAt = (sn: Node, so: number, en?: Node, eo?: number) => {
	const range = docOf(sn).createRange();
	range.setStart(sn, so);
	if (en) range.setEnd(en, eo!);
	return range;
};

export const setDomRange = (selection: globalThis.Selection, range: Range) => {
	selection.removeAllRanges();
	selection.addRange(range);
};

export const prefixRange = (root: Element, node: Node, offset: number) =>
	rangeAt(root, 0, node, offset);

const stripFiller = (text: string) => text.replace(/^\u200B|\u200B$/, '');

const walkLeaves = (
	root: HTMLElement,
	visit: (leaf: Text | HTMLElement, start: number, len: number, text?: string) => unknown,
	includeAnchor?: boolean
): number => {
	let off = 0;
	const walk = (n: Node): unknown => {
		const isEl = isElementNode(n),
			anchor = isEl && hasAttr(n, CARET_ANCHOR_ATTR);
		if (anchor && !includeAnchor) return;
		if (isTextNode(n) || anchor) {
			// A browser can split the temporary span into several text nodes.
			// It has one filler, even when the IME inserts before that filler.
			const txt = anchor ? stripFiller(textOfNode(n)) : (n as Text).data,
				len = txt.length;
			if (visit(n as Text | HTMLElement, off, len, txt)) return true;
			off += len;
		} else if (isEl) {
			if (hasAttr(n, ATOM_ATTR)) return visit(n as HTMLElement, off, 1) || !++off;
			if (n !== root && (hasAttr(n, CONTROL_ATTR) || isCe(n, 'false'))) return;
			for (
				let c = firstOf((hasAttr(n, MARK_ATTR) && qsAttr(n, MARK_SLOT_ATTR)) || n);
				c;
				c = c.nextSibling
			)
				if (walk(c)) return true;
		}
	};
	return (walk(root), off);
};

/** Read the canonical text representation of a block's content element (atoms as '\uFFFC'). */
export const readDomText = (contentEl: HTMLElement): string => {
	let out = '';
	walkLeaves(
		contentEl,
		(leaf, _start, _len, txt) => {
			out +=
				txt == null
					? '\uFFFC'
					: leaf.parentElement?.classList.contains('Apple-converted-space')
						? txt.replace(/\u00A0/g, ' ')
						: txt;
		},
		true
	);
	return out;
};

/** Resolve a DOM `(node, offset)` inside `host` to a single canonical `Point = { block, offset }`. */
export const domToPoint = (host: HTMLElement, node: Node | null, offset: number): Point | null => {
	if (!contains(host, node)) return null;
	const el = elOf(node),
		contentEl = closestAttr(el, CONTENT_ATTR);

	if (!contentEl && isElementNode(node)) {
		const kids = kidsOf(node),
			isHost = node === host,
			atEdge = isHost && (offset <= 0 || offset >= kids.length),
			toEnd = atEdge && offset > 0,
			child = kids[offset],
			root = atEdge ? host : isElementNode(child) ? (child as HTMLElement) : null,
			pick = (a: string) => [...root!.querySelectorAll<HTMLElement>(attrSel(a))].at(toEnd ? -1 : 0),
			c = root && pick(CONTENT_ATTR),
			edge =
				root && (closestAttr(c, BLOCK_ATTR) ?? pick(BLOCK_ATTR) ?? closestAttr(root, BLOCK_ATTR)),
			id = ga(edge, BLOCK_ATTR);
		if (id && (isHost || edge !== node)) return point(id, toEnd && c ? readDomText(c).length : 0);
	}

	const blockEl = hostAttr(host, el, BLOCK_ATTR),
		block = ga(blockEl, BLOCK_ATTR);
	if (!block) return null;
	const content = contentEl ?? qsAttr(blockEl, CONTENT_ATTR);
	let off = 0;
	if (content) {
		const atomEl = hostAttr(content, el, ATOM_ATTR),
			anchorEl = !atomEl && hostAttr(content, el, CARET_ANCHOR_ATTR),
			isTxt = !atomEl && !anchorEl && isTextNode(node),
			direct = atomEl || isTxt,
			target = atomEl || anchorEl || (isTxt ? node : kidsOf(node)[offset]),
			o = isTxt ? min(offset, node.data.length) : 0;
		let matched = !direct;
		const walked = walkLeaves(content, (leaf) =>
			leaf === target
				? (matched = true)
				: !direct &&
					(target ? cmpPos(target, leaf) & 4 : node !== content && (cmpPos(node, leaf) & 20) === 4)
		);
		if (matched)
			off =
				walked +
				(atomEl
					? +(offset > 0)
					: isTxt
						? o + +isSurrSplit((node as Text).data, o)
						: anchorEl
							? stripFiller(prefixRange(anchorEl, node, offset).toString()).length
							: 0);
	}
	return point(block, off);
};

/** Resolve a canonical `Point = { block, offset }` to a concrete DOM `(node, offset)`. */
export const pointToDom = (
	contentOf: (id: BlockId) => HTMLElement | undefined,
	point: Point,
	preferOutside?: boolean
): { node: Node; offset: number } | null => {
	const { block, offset } = point,
		content = contentOf(block);
	if (!content) return null;
	if (preferOutside && !offset) return domPt(content, 0);
	let hit: { node: Node; offset: number } | undefined, lastText: Text | undefined;
	walkLeaves(content, (leaf, start, len) => {
		const end = start + len;
		let par = parentOf(leaf)!;
		if (isTextNode(leaf)) {
			lastText = leaf as Text;
			if (preferOutside && offset === start && par !== content) {
				while (parentOf(par) !== content) par = parentOf(par)!;
				return (hit = domPt(content, childIdx(content, par)));
			}
			if (offset < end + +!preferOutside) return (hit = domPt(leaf, max(0, offset - start)));
		} else if (offset <= end) return (hit = domPt(par, childIdx(par, leaf) + +(offset > start)));
	});
	return (
		hit ??
		domPt(
			preferOutside || !lastText ? content : lastText,
			preferOutside
				? max(0, kidsOf(content).length - +isBr(content.lastChild))
				: lastText?.data.length || 0
		)
	);
};

export const voidBlockIdOf = (
	host: HTMLElement,
	node: Node | null,
	offset?: number
): BlockId | null | false => {
	if (!contains(host, node) || isInEditableCaption(host, node)) return null;
	const ch = node === host && kidsOf(host)[offset!],
		b = isElementNode(ch as Node) ? (ch as Element) : closestAttr(elOf(node), BLOCK_ATTR);
	return isCe(b, 'false') && ga(b, BLOCK_ATTR);
};

const readEndpointPair = (
	host: HTMLElement,
	ep: [Node | null, number, Node | null, number] | null | undefined
): BlockId | { start: Point; end: Point } | null | false => {
	if (!ep) return null;
	const [n1, o1, n2, o2] = ep,
		v1 = voidBlockIdOf(host, n1, o1);
	if (v1 && v1 === voidBlockIdOf(host, n2, n2 === host && o2 > o1 ? o2 - 1 : o2)) return v1;
	const start = domToPoint(host, n1, o1),
		end = domToPoint(host, n2, o2);
	return start && end && { start, end };
};

export const rangeStart = (r: AbstractRange): [Node, number] => [r.startContainer, r.startOffset];
const rangeEps = (a: AbstractRange, b = a, rev?: boolean): [Node, number, Node, number] => {
	const s = rangeStart(a),
		e: [Node, number] = [b.endContainer, b.endOffset];
	return rev ? [...e, ...s] : [...s, ...e];
};
const selEps = (dom: globalThis.Selection): [Node | null, number, Node | null, number] => [
	dom.anchorNode,
	dom.anchorOffset,
	dom.focusNode,
	dom.focusOffset
];

export const domEndpoints = (
	host: HTMLElement,
	dom = getSelectionFor(host)
): [Node | null, number, Node | null, number] | null => {
	if (!dom) return null;
	const rc = dom.rangeCount,
		ep: [Node | null, number, Node | null, number] =
			rc > 1 ? rangeEps(dom.getRangeAt(0), dom.getRangeAt(rc - 1)) : selEps(dom);
	if (!contains(host, ep[0])) {
		const shadowRoots = shadowRootsOf(host);
		if (shadowRoots[0]) {
			// WebKit <18.2 (Safari 17.x) takes variadic (...shadowRoots) instead of an options dict
			for (const args of [[{ shadowRoots }], shadowRoots])
				try {
					const r = (
						dom as unknown as { getComposedRanges?: (...a: unknown[]) => StaticRange[] }
					).getComposedRanges?.apply(dom, args)?.[0];
					if (r) return rangeEps(r, r, (dom as { direction?: string }).direction === 'backward');
					break;
				} catch {
					/* unsupported */
				}
		}
	}
	return ep;
};

/** Read the browser's live DOM Selection inside `host` as a canonical `Selection`. */
export const readDomSelection = (host: HTMLElement): Selection => {
	const res = readEndpointPair(host, domEndpoints(host));
	return !res ? null : isString(res) ? blocksSelection([res]) : rangeSelection(res.start, res.end);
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
	const res = sr && readEndpointPair(host, rangeEps(sr));
	return res && !isString(res) ? res : null;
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
	let pts: [Node, number, Node, number];
	if (!isRange(sel)) {
		const empty = !sel && activeElOf(host) === host && qsAttr(host, EMPTY_ATTR);
		if (!empty) {
			if (dom.rangeCount && contains(host, domEndpoints(host, dom)?.[0])) dom.removeAllRanges();
			return;
		}
		pts = [empty, 0, empty, 0];
	} else {
		const { anchor, focus, marks } = sel,
			collapsed = isCollapsed(sel),
			withMarks = !!(marks && collapsed),
			a = pointToDom(contentOf, anchor, withMarks),
			f = collapsed ? a : pointToDom(contentOf, focus);
		if (!a || !f) return;
		pts = [a.node, a.offset, f.node, f.offset];
		if (collapsed && caretAnchor) {
			const content = contentOf(anchor.block)!,
				[an, ao] = pts,
				inContent = an === content,
				kids = kidsOf(content);
			if (
				inContent
					? kids[0] && (withMarks || !isBr(kids[0]))
					: withMarks && isTextNode(an) && !ao && an.data[0] === '\n'
			) {
				const t = caretAnchor.place(
					inContent ? content : parentOf(an)!,
					inContent ? (kids[ao] ?? null) : an
				);
				pts = [t, 1, t, 1];
			}
		}
	}
	const [an, ao, fn, fo] = pts;
	if (selEps(dom).every((v, i) => v === pts[i])) return;
	try {
		dom.setBaseAndExtent(...pts);
	} catch {
		try {
			setDomRange(
				dom,
				rangeAt(...((an === fn ? ao > fo : cmpPos(an, fn) & 2) ? ([fn, fo, an, ao] as const) : pts))
			);
		} catch {
			// Detached node or stale offset
		}
	}
};

const okRect = (r?: DOMRect | null): DOMRect | null =>
	r && (r.height > 0 || r.top || r.bottom) ? r : null;

/** Measure the collapsed DOMRect of the browser's live focus caret inside `host`. */
export const focusCaretRect = (host: HTMLElement): DOMRect | null => {
	const ep = domEndpoints(host),
		fNode = ep?.[2];
	if (!contains(host, fNode)) return null;
	try {
		const el = elOf(fNode);
		return okRect(rangeAt(fNode, ep![3]).getClientRects?.()[0]) ?? okRect(el && rectOf(el));
	} catch {
		return null;
	}
};

/** Gently scroll the caret into view only when its rect lies outside the visible viewport/scroller. */
export const scrollCaretIntoView = (host: HTMLElement): void => {
	const doc = docOf(host),
		win = doc.defaultView,
		rect = win && focusCaretRect(host);
	if (!rect) return;
	const edges = (r: DOMRect) => [r.top, r.bottom, r.left, r.right],
		pos = edges(rect),
		delta = (a: number, lo: number, hi: number, pad = a ? 16 : 24) =>
			lo >= hi
				? 0
				: pos[a]! < lo
					? pos[a]! - lo - pad
					: pos[a + 1]! > hi
						? pos[a + 1]! - hi + pad
						: 0;
	for (
		let sc: HTMLElement | null | undefined = host;
		!isDocRoot(doc, sc);
		sc = sc!.assignedSlot || sc!.parentElement || (rootOf(sc!)?.host as HTMLElement | undefined)
	) {
		const cs = styleOf(sc!),
			sr = edges(rectOf(sc!));
		for (const [k, a, ov, big] of [
			['scrollTop', 0, cs?.overflowY, sc!.scrollHeight > sc!.clientHeight],
			['scrollLeft', 2, cs?.overflowX, sc!.scrollWidth > sc!.clientWidth]
		] as const)
			if (big && /auto|scroll/.test(ov!)) {
				let ap = sc![k];
				sc![k] += delta(a, sr[a]!, sr[a + 1]!);
				ap = sc![k] - ap;
				((pos[a]! -= ap), (pos[a + 1]! -= ap));
			}
	}
	const { visualViewport: vv, scrollY: y } = win,
		root = doc.documentElement,
		cs = styleOf(root),
		inset = (k: string) => parseFloat(cs?.getPropertyValue(`--edytor-${k}`)!) || 0,
		top = max(0, vv ? vv.pageTop - y : 0),
		dy = delta(
			0,
			top + inset('inset-top'),
			min(vv ? top + vv.height : 1e9, (root.clientHeight || win.innerHeight) - inset('kb-inset'))
		);
	if (dy) win.scrollTo?.(0, y + dy);
};
