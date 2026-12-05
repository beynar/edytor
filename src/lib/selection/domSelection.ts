/**
 * The DOM selection of the document or shadow root holding a node, and a
 * snapshot of it: its endpoints as plain values and its ranges, a
 * multi-range selection (Firefox) read as its bounding range.
 */
import { elOf, rect, styleOf } from '$lib/utils/dom.js';

type Root = ShadowRoot & { getSelection?: () => Selection | null };

const ownerOf = (node?: Node | null): Document | null =>
	node?.ownerDocument ?? (typeof document === 'undefined' ? null : document);
/** The shadow root holding `node`, if any. */
const shadowOf = (node?: Node | null): Root | null => {
	const root = node?.getRootNode();
	return typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root : null;
};

export type DomSelectionSnapshot = Pick<
	Selection,
	'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset' | 'isCollapsed' | 'rangeCount'
> & { getRangeAt: (index: number) => Range };

export const getDomSelection = (node?: Node | null): Selection | null =>
	shadowOf(node)?.getSelection?.() ?? ownerOf(node)?.getSelection() ?? null;

export const getActiveElement = (node?: Node | null): Element | null =>
	shadowOf(node)?.activeElement ?? ownerOf(node)?.activeElement ?? null;

/** The focused element when it is `node` or inside it (the editor's own focus), else `null`. */
export const focusIn = (node?: Node | null): Element | null => {
	const active = getActiveElement(node);
	return active && node?.contains(active) ? active : null;
};

/** Focus sits on a specific element outside `node` (not body/documentElement, optionally ignoring shadow host). */
export const focusOutside = (node: Node, ignoreHost = false): boolean => {
	const active = getActiveElement(node);
	const d = node.ownerDocument!;
	return (
		!!active &&
		!node.contains(active) &&
		active !== d.body &&
		active !== d.documentElement &&
		(!ignoreHost || active !== (node.getRootNode() as ShadowRoot).host)
	);
};

/** Whether the DOM selection's anchor (or focus too, when `both`) lies inside `node`. */
export const selectionIn = (node?: Node | null, both = false): boolean => {
	const sel = node && getDomSelection(node);
	return Boolean(
		node &&
		sel?.anchorNode &&
		(node.contains(sel.anchorNode) || (both && sel.focusNode && node.contains(sel.focusNode)))
	);
};

export const clearDomSelection = (node?: Node | null) => {
	getDomSelection(node)?.removeAllRanges();
};

/**
 * The caret point under (`x`, `y`): `caretPositionFromPoint` (Firefox,
 * Chromium 128, Safari 26.2), else `caretRangeFromPoint` (the supported
 * Chromium and Safari before those).
 */
export const caretAtPoint = (doc: Document, x: number, y: number) => {
	const at = doc as Document & {
		caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
		caretRangeFromPoint?: (x: number, y: number) => Range | null;
	};
	const p = at.caretPositionFromPoint?.(x, y);
	if (p?.offsetNode) return { node: p.offsetNode, offset: p.offset };
	const r = at.caretRangeFromPoint?.(x, y);
	return r ? { node: r.startContainer, offset: r.startOffset } : null;
};

/** A range in `node`'s document (a node always has one). */
export const createDomRange = (node: Node): Range => ownerOf(node)!.createRange();

const snap = (
	anchorNode: Node | null,
	anchorOffset: number,
	focusNode: Node | null,
	focusOffset: number,
	isCollapsed: boolean,
	rangeCount: number,
	getRangeAt: (i: number) => Range
): DomSelectionSnapshot => ({
	anchorNode,
	anchorOffset,
	focusNode,
	focusOffset,
	isCollapsed,
	rangeCount,
	getRangeAt
});

export const createDomSelectionSnapshotFromRange = (range: Range): DomSelectionSnapshot =>
	snap(
		range.startContainer,
		range.startOffset,
		range.endContainer,
		range.endOffset,
		range.collapsed,
		1,
		() => range
	);

export const rangeOf = (a: Node, ao: number, b: Node = a, bo: number = ao): Range => {
	const r = createDomRange(a);
	r.setStart(a, ao);
	r.setEnd(b, bo);
	return r;
};

const staticRangeOf = (a: StaticRange, b: StaticRange = a) =>
	rangeOf(a.startContainer, a.startOffset, b.endContainer, b.endOffset);

const snapshotOf = (sel: Selection, container?: Node | null): DomSelectionSnapshot => {
	const ranges: Range[] = [];
	for (let i = 0; sel.rangeCount > 1 && i < sel.rangeCount; i++) {
		const r = sel.getRangeAt(i);
		if (!container || (container.contains(r.startContainer) && container.contains(r.endContainer)))
			ranges.push(r);
	}
	if (ranges.length === 1) return createDomSelectionSnapshotFromRange(ranges[0]!);
	if (ranges.length > 1) {
		let [first, last] = [ranges[0]!, ranges[0]!];
		for (const r of ranges) {
			if (r.compareBoundaryPoints(0, first) < 0) first = r;
			if (r.compareBoundaryPoints(2, last) > 0) last = r;
		}
		const b = staticRangeOf(first, last);
		sel.removeAllRanges();
		sel.addRange(b);
		return createDomSelectionSnapshotFromRange(b);
	}
	const { anchorNode, anchorOffset, focusNode, focusOffset, rangeCount } = sel;
	return snap(
		anchorNode,
		anchorOffset,
		focusNode,
		focusOffset,
		anchorNode === focusNode && anchorOffset === focusOffset,
		rangeCount,
		(i) => sel.getRangeAt(i)
	);
};

/**
 * Scroll the caret into view after a programmatic selection write.
 *
 * Browsers scroll on NATIVE input — but on the event-first path every
 * keystroke is `preventDefault`ed and the caret is re-written through
 * `selection.addRange`/`setBaseAndExtent`, which never scrolls. Without
 * this, typing past the bottom of the scrollport walks the caret
 * offscreen (PM `scrollRectIntoView` / Lexical `scrollIntoViewIfNeeded`
 * do this on every selection-affecting transaction).
 *
 * Gates:
 * - only when the editor root holds focus — a selection write from a
 *   non-issuing view (remote sync, programmatic API on an unfocused
 *   editor) must never move the page under the user;
 * - only when the caret rect is actually clipped — `scrollIntoView` with
 *   `block:'nearest'` otherwise still nudges scroll containers.
 */
export const scrollCaretIntoView = (root: Element | null | undefined) => {
	const sel = root && getDomSelection(root);
	const fn = sel?.focusNode;
	const el = elOf(fn);
	if (!el || !root || !sel!.rangeCount || !root.contains(fn!) || !focusIn(root)) return;
	const max = fn instanceof Element ? fn.childNodes.length : (fn!.nodeValue?.length ?? 0);
	const r = rangeOf(fn!, Math.min(sel!.focusOffset, max)).getBoundingClientRect?.();
	const box = r && (r.top || r.bottom) ? r : rect(el);
	const clips = (top: number, left: number, bottom: number, right: number) =>
		box.top < top || box.bottom > bottom || box.left < left || box.right > right;
	const doc = el.ownerDocument;
	const view = doc.defaultView;
	const { clientWidth, clientHeight } = doc.documentElement;
	let clipped = clips(0, 0, view?.innerHeight ?? clientHeight, view?.innerWidth ?? clientWidth);
	for (let a = el.parentElement; !clipped && a && a !== doc.documentElement; a = a.parentElement) {
		const s = styleOf(a);
		if (s && /(auto|scroll|hidden)/.test(s.overflow + s.overflowX + s.overflowY)) {
			const b = rect(a);
			clipped = clips(b.top, b.left, b.bottom, b.right);
		}
	}
	if (clipped) el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
};

export const getDomSelectionSnapshot = (node?: Node | null): DomSelectionSnapshot | null => {
	const root = shadowOf(node);
	const sel = ownerOf(node)?.getSelection() ?? null;
	if (root) {
		const own = root.getSelection?.();
		if (own?.anchorNode) return snapshotOf(own, node);
		const [c] = sel?.getComposedRanges?.({ shadowRoots: [root] }) ?? [];
		if (c && root.contains(c.startContainer) && root.contains(c.endContainer))
			return createDomSelectionSnapshotFromRange(staticRangeOf(c));
	}
	return sel && snapshotOf(sel, node);
};
