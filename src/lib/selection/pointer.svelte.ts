import type { Text } from '../text/text.svelte.js';
import type { Block } from '../block/block.svelte.js';
import { blockSelection } from '$lib/session/selection.js';
import { toTrailingParagraph } from '$lib/session/navigation.js';
import {
	isNativeInteractiveControl,
	isNativeInteractiveEvent,
	ownsPress
} from '$lib/events/nativeInteractiveControl.js';
import { acrossColumns } from './replaceSelection.js';
import {
	caretAtPoint,
	getDomSelectionSnapshot,
	type DomSelectionSnapshot
} from './domSelection.js';
import { domPointOf } from '$lib/surface/projector.svelte.js';
import {
	editableBoundary,
	isTextBoundSelectionPoint,
	offsetIn,
	SUGGESTION
} from './selection.utils.js';
import type { EdytorSelection } from './selection.svelte.js';

/** A text point under the pointer, with where the pointer was. */
export type PointerTextPoint = { text: Text; offset: number; clientX: number; clientY: number };
/** Where a press was, and its modifiers: what a margin click reads at its release. */
export type MarginPoint = Pick<
	MouseEvent,
	'clientX' | 'clientY' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey'
>;
/** A gesture a press in the host's own area starts: answers whether it takes the press. */
export type MarginClaim = (event: MouseEvent) => boolean;

export const createSelectionPointer = (selection: EdytorSelection) => {
	let dragStart = $state.raw<PointerTextPoint | null>(null);
	let clickDown: { x: number; y: number; text: Text } | null = null;
	let margin: MarginClaim | null = null;
	let claimed = false;
	let held = false;
	let across = false;
	let extending = false;

	const below = (y: number) => {
		const bottom = selection.edytor.root?.children.at(-1)?.node?.getBoundingClientRect().bottom;
		return bottom !== undefined && y > bottom;
	};
	const trailing = () => {
		const { edytor } = selection;
		edytor.expectInternalFocus(edytor.node);
		toTrailingParagraph(edytor);
	};
	const pointAt = (clientX: number, clientY: number) => {
		const at = caretAtPoint(selection.edytor.node?.ownerDocument ?? document, clientX, clientY);
		const text = at && selection.getTextOfNode(at.node, at.offset);
		return text ? { text, offset: offsetIn(text, at.node, at.offset), clientX, clientY } : null;
	};
	const offsetAt = (text: Text, clientX: number, clientY: number) => {
		const doc = text.node?.ownerDocument;
		if (!text.node || !doc) return 0;
		const hit = pointAt(clientX, clientY);
		if (hit?.text === text) return hit.offset;
		let best = 0;
		let bestDist = Infinity;
		const fb = text.node.getBoundingClientRect();
		const range = doc.createRange();
		for (let offset = 0; offset <= text.length; offset++) {
			const [n, o] = domPointOf(text.node, offset);
			range.setStart(n, o);
			range.collapse(true);
			const r = range.getBoundingClientRect();
			const d = Math.hypot(
				clientX - (r.width || r.height ? r.left : fb.left),
				clientY - (r.width || r.height ? r.top + r.height / 2 : fb.top)
			);
			if (d < bestDist) {
				bestDist = d;
				best = offset;
			}
		}
		return best;
	};
	const placeAt = (text: Text, x: number, y: number) =>
		selection.selectText(text, offsetAt(text, x, y));
	const ownPress = (event: Event) => ownsPress(selection.edytor.node, event);
	const dragAcross = (dom: DomSelectionSnapshot | null) => {
		if (!dom?.anchorNode || !dom.focusNode || dom.isCollapsed) return false;
		const a = selection.getTextOfNode(dom.anchorNode, dom.anchorOffset)?.parent;
		const f = selection.getTextOfNode(dom.focusNode, dom.focusOffset)?.parent;
		const blocks = a && f && !a.isRoot && !f.isRoot ? acrossColumns(a, f) : null;
		if (!blocks?.length) return false;
		across = true;
		selection.commit(blockSelection(blocks.map((b) => b.id)), 'dom');
		selection.edytor.projector.observe();
		return true;
	};
	const dropped = () => {
		const { node } = selection.edytor;
		if (extending && !across) dragAcross(getDomSelectionSnapshot(node));
		extending = false;
		const wasAcross = across;
		across = false;
		if (wasAcross && selection.value.kind === 'blocks') {
			held = false;
			return selection.display();
		}
		if (!held) return;
		held = false;
		selection.applySelectionSnapshot(getDomSelectionSnapshot(node));
	};
	const chromeBlock = (node: Node | null) => {
		const b = editableBoundary(node, selection.edytor.node);
		if (!b || b.editable) return null;
		const el = b.element;
		if (
			isNativeInteractiveControl(el) ||
			el.closest(SUGGESTION) ||
			el.closest('[data-edytor-text],[data-edytor-inline-block]')
		)
			return null;
		return selection.getBlockOfNode(el);
	};
	const voidPress = (e: MouseEvent, block: Block) => {
		if (e.button !== 0) return;
		const { edytor, value } = selection;
		e.preventDefault();
		claimed = true;
		edytor.expectInternalFocus(edytor.node);
		const target = e.target instanceof Element && e.target !== block.node ? e.target : null;
		const line = target?.querySelector<HTMLElement>('[data-edytor-text]');
		const text = line && selection.getTextOfNode(line);
		const box = line?.getBoundingClientRect();
		if (text?.parent === block && box && e.clientY >= box.top && e.clientY <= box.bottom)
			return placeAt(text, e.clientX, e.clientY);
		const adding = (e.shiftKey || e.metaKey || e.ctrlKey) && value.kind === 'blocks';
		selection.select(blockSelection(adding ? [...new Set([...value.ids, block.id])] : [block.id]));
	};

	return {
		get dragStart() {
			return dragStart;
		},
		set dragStart(v: PointerTextPoint | null) {
			dragStart = v;
		},
		get dragging() {
			return dragStart !== null;
		},
		get across() {
			return across;
		},
		get claimed() {
			return claimed;
		},
		set claimed(v: boolean) {
			claimed = v;
		},
		hold: () => (held = true),
		belowPress(e: MouseEvent): boolean {
			const { edytor } = selection;
			if (
				!edytor.node ||
				e.target !== edytor.node ||
				e.button !== 0 ||
				e.shiftKey ||
				e.altKey ||
				e.metaKey ||
				e.ctrlKey ||
				(e as PointerEvent).pointerType === 'touch' ||
				!edytor.dispatcher.permits() ||
				!below(e.clientY)
			)
				return false;
			e.preventDefault();
			trailing();
			return true;
		},
		claimMargins(claim: MarginClaim) {
			margin = claim;
			return () => {
				if (margin === claim) margin = null;
			};
		},
		marginPress(e: MouseEvent): boolean {
			claimed = false;
			const host = selection.edytor.node;
			if (
				!margin ||
				!host ||
				e.target !== host ||
				e.button !== 0 ||
				(e as PointerEvent).pointerType === 'touch' ||
				!margin(e)
			)
				return false;
			claimed = true;
			if (e.type === 'mousedown') e.preventDefault();
			return true;
		},
		marginMouse(e: MouseEvent) {
			if (claimed && e.button === 0) e.preventDefault();
		},
		marginClick(at: MarginPoint) {
			const { edytor } = selection;
			const host = edytor.node;
			if (!host || at.shiftKey || at.altKey || at.metaKey || at.ctrlKey) return;
			if (below(at.clientY)) return void (edytor.dispatcher.permits() && trailing());
			const box = host.getBoundingClientRect();
			const pt = pointAt(Math.min(Math.max(at.clientX, box.left + 1), box.right - 1), at.clientY);
			if (!pt) return;
			edytor.expectInternalFocus(host);
			selection.selectText(pt.text, pt.offset);
		},
		chromePress(e: MouseEvent) {
			const target = e.target instanceof Node ? e.target : null;
			const atomEl =
				target instanceof Element
					? target.closest<HTMLElement>('[data-edytor-inline-block]')
					: target?.parentElement?.closest<HTMLElement>('[data-edytor-inline-block]');
			const atom = atomEl && selection.edytor.surface.handleOf(atomEl, 'atom');
			if (atom && atomEl) {
				if (e.button !== 0) return;
				e.preventDefault();
				e.stopPropagation();
				claimed = true;
				const { edytor } = selection;
				edytor.expectInternalFocus();
				edytor.node?.focus();
				const r = atomEl.getBoundingClientRect();
				const content = atom.parent.content;
				const i = content.indexOf(atom);
				const [before, after] = [content[i - 1], content[i + 1]];
				if (e.clientX <= r.left + 4 && before && 'segStart' in before)
					return selection.selectText(before as Text, (before as Text).length);
				if (e.clientX >= r.right - 4 && after && 'segStart' in after)
					return selection.selectText(after as Text, 0);
				selection.selectInlineBlock(atom);
				edytor.ports.surface.clear();
				edytor.ports.surface.parked();
				return;
			}
			const block = chromeBlock(target);
			if (block && selection.edytor.facade.isVoid(block.id)) return voidPress(e, block);
			const text = block?.firstText;
			if (!text || isNativeInteractiveEvent(e)) return;
			e.preventDefault();
			selection.edytor.expectInternalFocus(selection.edytor.node);
			selection.selectText(text, 0);
		},
		ownPress,
		click(e: MouseEvent) {
			if (e.detail >= 3) {
				clickDown = null;
				if (ownPress(e)) return;
				const node = e.target instanceof Node ? e.target : null;
				const block = selection.getBlockOfNode(node);
				if (block?.definition.void && !isTextBoundSelectionPoint(node)) {
					e.preventDefault();
					return selection.select(blockSelection([block.id]));
				}
				selection.selectLines(
					node
						? (selection.getTextOfNode(node)?.parent ?? block)
						: selection.textAt(selection.projection.start)?.text.parent
				);
				return;
			}
			const start = clickDown;
			clickDown = null;
			if (e.button || e.detail !== 1 || e.shiftKey || !start || !start.text.node) return;
			if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4) placeAt(start.text, e.clientX, e.clientY);
		},
		preventTripleClick(e: MouseEvent) {
			if (e.detail >= 3 && !ownPress(e)) e.preventDefault();
		},
		placeAt,
		capture(e: MouseEvent) {
			if (e.button !== 0) return ((dragStart = null), (clickDown = null));
			const target = e.target instanceof Node ? e.target : null;
			const textEl =
				target instanceof Element
					? target.closest('[data-edytor-text]')
					: target?.parentElement?.closest('[data-edytor-text]');
			const text = textEl && selection.edytor.surface.handleOf(textEl, 'text');
			clickDown = !e.shiftKey && (e as PointerEvent).pointerType !== 'touch' && text ? { x: e.clientX, y: e.clientY, text } : null;
			dragStart = pointAt(e.clientX, e.clientY);
			across = false;
			extending = e.shiftKey;
		},
		release() {
			claimed = false;
			dragStart = null;
			dropped();
		},
		dragAcross,
		collapseBlocksAt(e: MouseEvent) {
			if (e.button !== 0 || !selection.selectedBlocks.size) return;
			selection.placedOver = selection.value;
			const pt = pointAt(e.clientX, e.clientY);
			if (pt) selection.selectText(pt.text, pt.offset);
		},
		restoreAtomRange(e: PointerEvent) {
			const start = dragStart;
			dragStart = null;
			dropped();
			if (!start || e.button !== 0) return;
			const end = pointAt(e.clientX, e.clientY);
			if (!end || Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < 4) return;
			window.setTimeout(() => {
				const content = start.text.parent.content;
				const [from, to] = [content.indexOf(start.text), content.indexOf(end.text)];
				if (start.text.parent !== end.text.parent || from < 0 || to < 0 || from === to) return;
				const [a, b] = from < to ? [start, end] : [end, start];
				selection.selectText(a.text, a.offset, b.text, b.offset, from > to);
			});
		},
		onSelectStart(e: Event) {
			if (isNativeInteractiveEvent(e) || ownPress(e)) return;
			if (
				editableBoundary(e.target instanceof Node ? e.target : null, selection.edytor.node)
					?.editable === false
			)
				e.preventDefault();
		}
	};
};
export type SelectionPointer = ReturnType<typeof createSelectionPointer>;
