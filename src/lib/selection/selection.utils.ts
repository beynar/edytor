import type { EdytorSelection } from './selection.svelte.js';
import type { Text } from '../text/text.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { DomSelectionSnapshot } from './domSelection.js';
import type { EdgeSide } from '$lib/session/editing/text.js';
import { getTextContentOffsetAtPoint, textLeaves } from '$lib/events/domTextOffset.js';

export const SYNTHETIC_TEXT_OVERLAY_SELECTOR = '[data-edytor-text-suggestion]';
export const SUGGESTION = '[data-edytor-suggestion]';
const TEXT = '[data-edytor-text]';
const INLINE = '[data-edytor-inline-block]';
const BLOCK = '[data-edytor-block]';

export const getElementFromNode = (node: Node | null) =>
	!node || typeof Element === 'undefined'
		? null
		: node instanceof Element
			? node
			: node.nodeType === 3
				? node.parentElement
				: null;

export const editableBoundary = (node: Node | null, host: Element | null | undefined) => {
	if (!host) return null;
	for (let at = getElementFromNode(node); at && at !== host; at = at.parentElement) {
		if (!host.contains(at)) return null;
		const s = at.getAttribute('contenteditable')?.toLowerCase() ?? (at as HTMLElement).contentEditable;
		if (s === 'false') return { element: at, editable: false };
		if (s === 'true' || s === 'plaintext-only' || s === '') return { element: at, editable: true };
	}
	return null;
};

const closestTo = (node: Node | null, sel: string) =>
	getElementFromNode(node)?.closest<HTMLElement>(sel) ?? null;
const holds = (node: Node | null, sel: string) =>
	node instanceof Element && (node.matches(sel) || !!node.querySelector(sel));

export const isInsideTrailingNewlineMarker = (node: Node) =>
	!!closestTo(node, '[data-edytor-trailing-newline]');
export const isTextBoundSelectionPoint = (node: Node | null) => !!closestTo(node, TEXT);

const isIgnored = (node: Node) =>
	node.nodeType === 8 ||
	(node instanceof Element
		? node.matches(SUGGESTION) || !holds(node, `${TEXT},${INLINE},${BLOCK}`)
		: node.nodeType === 3 && !(node.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim());

const boundaryChild = (el: Element, offset: number, step: -1 | 1) => {
	for (let i = step < 0 ? offset - 1 : offset; i >= 0 && i < el.childNodes.length; i += step)
		if (!isIgnored(el.childNodes[i]!)) return el.childNodes[i]!;
	return null;
};

const edgeText = (edge: 'first' | 'last', node: Node | null): HTMLElement | null => {
	const el = getElementFromNode(node);
	if (!(el instanceof HTMLElement)) return null;
	if (el.hasAttribute('data-edytor-text')) return el;
	const list = el.querySelectorAll<HTMLElement>(TEXT);
	return list[edge === 'first' ? 0 : list.length - 1] ?? null;
};

const boundaryOf = (node: Node, offset: number) => {
	if (!(node instanceof Element)) return null;
	const [previous, next] = [boundaryChild(node, offset, -1), boundaryChild(node, offset, 1)];
	return { previous, next, before: edgeText('last', previous), after: edgeText('first', next) };
};

const textAtBoundary = (node: Node, offset: number) => {
	const at = boundaryOf(node, offset);
	if (!at) return null;
	const { previous, next, before, after } = at;
	return holds(previous, INLINE) && after
		? after
		: holds(next, INLINE) && before
			? before
			: holds(next, BLOCK) && after
				? after
				: holds(previous, BLOCK) && before
					? before
					: (before ?? after);
};

const strayText = (node: Node, container?: HTMLElement | null) => {
	const sib = (parent: Element, idx: number, step: -1 | 1) => {
		for (let i = idx + step; i >= 0 && i < parent.childNodes.length; i += step) {
			const c = parent.childNodes[i]!;
			if (!isIgnored(c)) return c instanceof Element ? c : null;
		}
		return null;
	};
	for (let cur = node, p = node.parentNode; p instanceof Element; cur = p, p = cur.parentNode) {
		const idx = Array.prototype.indexOf.call(p.childNodes, cur);
		const el =
			idx !== -1 && (edgeText('last', sib(p, idx, -1)) ?? edgeText('first', sib(p, idx, 1)));
		if (el) return el;
		if (p === container) break;
	}
	return null;
};

export function getTextOfNode(this: EdytorSelection, node: Node | null, offset?: number) {
	if (!node) return null;
	const { edytor } = this;
	const textOf = (el: Node | null) => edytor.surface.handleOf(el, 'text');
	const preview = closestTo(node, SUGGESTION);
	if (preview) return textOf(strayText(preview, edytor.node));
	const isEl = node.nodeType !== 3;
	const overlay = isEl && !textOf(node) && closestTo(node, SYNTHETIC_TEXT_OVERLAY_SELECTOR);
	if (overlay) return this.getBlockOfNode(overlay)?.lastText ?? null;
	return (
		textOf(closestTo(node, TEXT)) ??
		(isEl && typeof offset === 'number' ? textOf(textAtBoundary(node, offset)) : null) ??
		textOf(strayText(node, edytor.node))
	);
}

export const getInlineBlockOfNode = (edytor: Edytor, node: Node | null) => {
	const el = getElementFromNode(node);
	const around = el?.closest(INLINE);
	return edytor.surface.handleOf(
		around && edytor.node?.contains(around) ? around : el?.querySelector(INLINE),
		'atom'
	);
};

export const getInlineBlockInSelectedRange = (edytor: Edytor, range: Range | undefined) => {
	const root = range && !range.collapsed ? getElementFromNode(range.commonAncestorContainer) : null;
	if (!root) return null;
	const inside = (sel: string) =>
		[...(root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)].filter((el) =>
			range!.intersectsNode(el)
		);
	const atoms = new Set(inside(INLINE).flatMap((el) => edytor.surface.handleOf(el, 'atom') ?? []));
	return atoms.size === 1 && !inside(TEXT).length ? [...atoms][0] : null;
};

export const getMarkEdgeSide = (text: Text, node: Node | null, offset: number) => {
	let start = 0;
	const leaf =
		node && offset > 0 && text.node
			? textLeaves(text.node).find((l) => offset <= (start += l.length))
			: undefined;
	let side: EdgeSide | undefined;
	for (let el = leaf?.parentElement; el && el !== text.node; el = el.parentElement)
		if (el.hasAttribute('data-edytor-mark')) side = el.contains(node) ? (side ?? 'inside') : 'outside';
	return side;
};

export const domOffsetIn = (text: Text, node: Node, offset: number) =>
	text.endsWithNewline && isInsideTrailingNewlineMarker(node)
		? text.length
		: getTextContentOffsetAtPoint(text.node!, node, offset);

export const getYIndex = (text: Text | null, node: Node | null, offset: number) => {
	if (!text || !node) return offset;
	const el = text.node!;
	if (!el.contains(node)) {
		const b = boundaryOf(node, offset);
		if (b?.before === el) return text.length;
		if (b?.after === el) return 0;
	}
	const at = domOffsetIn(text, node, offset);
	return (at === 0 || at === 1) && text.isEmpty ? 0 : at;
};

export const offsetIn = (text: Text, node: Node | null, offset: number) =>
	Math.min(Math.max(getYIndex(text, node, offset), 0), text.length);

export function textPointAt(this: EdytorSelection, node: Node, offset: number) {
	const text = getTextOfNode.call(this, node);
	return text?.node ? { text, offset: getYIndex(text, node, offset) } : null;
}

export const ordered = (
	sel: Pick<DomSelectionSnapshot, 'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset'>,
	reversed: boolean
) =>
	reversed
		? { startNode: sel.focusNode, start: sel.focusOffset, endNode: sel.anchorNode, end: sel.anchorOffset }
		: { startNode: sel.anchorNode, start: sel.anchorOffset, endNode: sel.focusNode, end: sel.focusOffset };

export const normalizeUtf16Boundary = (
	value: string,
	offset: number,
	direction: 'backward' | 'forward'
) => {
	const c = Math.min(Math.max(offset, 0), value.length);
	const hi = c > 0 ? value.charCodeAt(c - 1) : 0;
	const lo = c < value.length ? value.charCodeAt(c) : 0;
	return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff
		? direction === 'backward'
			? c - 1
			: c + 1
		: c;
};
