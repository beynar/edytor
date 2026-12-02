type Root = ShadowRoot & { getSelection?: () => Selection | null };

const ownerOf = (node?: Node | null): Document | null =>
	node?.ownerDocument ?? (typeof document === 'undefined' ? null : document);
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

export const focusIn = (node?: Node | null): Element | null => {
	const active = getActiveElement(node);
	return active && node?.contains(active) ? active : null;
};

export const clearDomSelection = (node?: Node | null) => {
	getDomSelection(node)?.removeAllRanges();
};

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

export const createDomRange = (node: Node): Range => ownerOf(node)!.createRange();

export const createDomSelectionSnapshotFromRange = (range: Range): DomSelectionSnapshot => ({
	anchorNode: range.startContainer,
	anchorOffset: range.startOffset,
	focusNode: range.endContainer,
	focusOffset: range.endOffset,
	isCollapsed: range.collapsed,
	rangeCount: 1,
	getRangeAt: () => range
});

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
		const b = createDomRange(first.startContainer);
		b.setStart(first.startContainer, first.startOffset);
		b.setEnd(last.endContainer, last.endOffset);
		sel.removeAllRanges();
		sel.addRange(b);
		return createDomSelectionSnapshotFromRange(b);
	}
	const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
	return {
		anchorNode,
		anchorOffset,
		focusNode,
		focusOffset,
		isCollapsed: anchorNode === focusNode && anchorOffset === focusOffset,
		rangeCount: sel.rangeCount,
		getRangeAt: (i) => sel.getRangeAt(i)
	};
};

export const scrollCaretIntoView = (root: Element | null | undefined) => {
	const sel = root && getDomSelection(root);
	const focusNode = sel?.focusNode;
	if (!sel || !focusNode || !sel.rangeCount || !root.contains(focusNode) || !focusIn(root)) return;
	const el = focusNode instanceof Element ? focusNode : focusNode.parentElement;
	if (!el) return;
	const caret = createDomRange(focusNode);
	const max =
		focusNode instanceof Element ? focusNode.childNodes.length : (focusNode.nodeValue?.length ?? 0);
	caret.setStart(focusNode, Math.min(sel.focusOffset, max));
	caret.collapse(true);
	const rect = caret.getBoundingClientRect?.();
	const box = rect && (rect.top || rect.bottom) ? rect : el.getBoundingClientRect();
	const clips = (r: { top: number; bottom: number; left: number; right: number }) =>
		box.top < r.top || box.bottom > r.bottom || box.left < r.left || box.right > r.right;
	const doc = el.ownerDocument;
	const view = doc.defaultView;
	const { clientWidth, clientHeight } = doc.documentElement;
	let clipped = clips({
		top: 0,
		left: 0,
		bottom: view?.innerHeight ?? clientHeight,
		right: view?.innerWidth ?? clientWidth
	});
	for (
		let a = el.parentElement;
		!clipped && view?.getComputedStyle && a && a !== doc.documentElement;
		a = a.parentElement
	) {
		const { overflow, overflowX, overflowY } = view.getComputedStyle(a);
		clipped = /(auto|scroll|hidden)/.test(`${overflow} ${overflowX} ${overflowY}`) && clips(a.getBoundingClientRect());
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
		if (c && root.contains(c.startContainer) && root.contains(c.endContainer)) {
			const r = createDomRange(c.startContainer);
			r.setStart(c.startContainer, c.startOffset);
			r.setEnd(c.endContainer, c.endOffset);
			return createDomSelectionSnapshotFromRange(r);
		}
	}
	return sel && snapshotOf(sel, node);
};
