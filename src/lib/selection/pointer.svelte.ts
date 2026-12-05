import { on } from 'svelte/events';
import type { Text } from '../text/text.svelte.js';
import type { Block } from '../block/block.svelte.js';
import { clamp, closest, hasMod, rect as boxOf } from '$lib/utils/dom.js';
import { blockSelection } from '$lib/session/selection.js';
import { toTrailingParagraph } from '$lib/session/navigation.js';
import {
	isNativeInteractiveControl,
	isNativeInteractiveEvent,
	ownsPress
} from '$lib/events/nativeInteractiveControl.js';
import { domPointOf } from '$lib/events/domTextOffset.js';
import { acrossColumns } from './replaceSelection.js';
import {
	caretAtPoint,
	getDomSelectionSnapshot,
	type DomSelectionSnapshot
} from './domSelection.js';
import type { EdytorSelection } from './selection.svelte.js';
import {
	domTextPoint,
	editableBoundary,
	isTextBoundSelectionPoint,
	SUGGESTION
} from './selection.utils.js';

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
	const { edytor } = selection;
	let dragStart = $state.raw<PointerTextPoint | null>(null);
	let clickDown: { x: number; y: number; text: Text } | null = null;
	let margin: MarginClaim | null = null;
	let claimed = false;
	let held = false;
	let across = false;
	let extending = false;

	const isTouch = (e: MouseEvent) => (e as PointerEvent).pointerType === 'touch';
	const targetNode = (e: Event) => (e.target instanceof Node ? e.target : null);
	const focusHost = () => edytor.expectInternalFocus(edytor.node);
	const below = (y: number) => {
		const n = edytor.root?.children.at(-1)?.node;
		return !!n && y > boxOf(n).bottom;
	};
	const trailing = () => {
		focusHost();
		toTrailingParagraph(edytor);
	};
	const pointAt = (clientX: number, clientY: number) => {
		const at = caretAtPoint(edytor.node?.ownerDocument ?? document, clientX, clientY);
		const pt = at && domTextPoint(selection, at.node, at.offset);
		return pt && { ...pt, clientX, clientY };
	};
	const offsetAt = (text: Text, clientX: number, clientY: number) => {
		const doc = text.node?.ownerDocument;
		if (!text.node || !doc) return 0;
		const hit = pointAt(clientX, clientY);
		if (hit?.text === text) return hit.offset;
		let best = 0;
		let bestDist = Infinity;
		const fb = boxOf(text.node);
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
	const ownPress = (event: Event) => ownsPress(edytor.node, event);
	const dragAcross = (dom: DomSelectionSnapshot | null) => {
		if (!dom?.anchorNode || !dom.focusNode || dom.isCollapsed) return false;
		const a = selection.getTextOfNode(dom.anchorNode, dom.anchorOffset)?.parent;
		const f = selection.getTextOfNode(dom.focusNode, dom.focusOffset)?.parent;
		const blocks = a && f && !a.isRoot && !f.isRoot ? acrossColumns(a, f) : null;
		if (!blocks?.length) return false;
		across = true;
		selection.commit(blockSelection(blocks.map((b) => b.id)), 'dom');
		edytor.projector.observe();
		return true;
	};
	const dropped = () => {
		const { node } = edytor;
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
	const release = () => {
		claimed = false;
		dragStart = null;
		dropped();
	};
	const chromeBlock = (node: Node | null) => {
		const b = editableBoundary(node, edytor.node);
		if (!b || b.editable) return null;
		const el = b.element;
		return isNativeInteractiveControl(el) ||
			el.closest(SUGGESTION) ||
			el.closest('[data-edytor-text],[data-edytor-inline-block]')
			? null
			: selection.getBlockOfNode(el);
	};
	const voidPress = (e: MouseEvent, block: Block) => {
		if (e.button !== 0) return;
		const { value } = selection;
		e.preventDefault();
		claimed = true;
		focusHost();
		const target = e.target instanceof Element && e.target !== block.node ? e.target : null;
		const line = target?.querySelector<HTMLElement>('[data-edytor-text]');
		const text = line && selection.getTextOfNode(line);
		const box = line && boxOf(line);
		if (text?.parent === block && box && e.clientY >= box.top && e.clientY <= box.bottom)
			return placeAt(text, e.clientX, e.clientY);
		const adding = (e.shiftKey || e.metaKey || e.ctrlKey) && value.kind === 'blocks';
		selection.select(blockSelection(adding ? [...new Set([...value.ids, block.id])] : [block.id]));
	};
	const placing = (e: MouseEvent) => {
		claimed = false;
		if (ownPress(e)) return;
		const host = edytor.node;
		const primary = e.button === 0;
		if (primary && host && e.target === host && !isTouch(e)) {
			if (margin?.(e)) {
				claimed = true;
				if (e.type === 'mousedown') e.preventDefault();
				return;
			}
			if (!hasMod(e, true) && edytor.dispatcher.permits() && below(e.clientY))
				return (e.preventDefault(), trailing());
		}
		const target = targetNode(e);
		const atomEl = closest(target, '[data-edytor-inline-block]');
		const atom = atomEl && edytor.surface.handleOf(atomEl, 'atom');
		if (atom && atomEl) {
			if (!primary) return;
			e.preventDefault();
			e.stopPropagation();
			claimed = true;
			edytor.expectInternalFocus();
			host?.focus();
			const r = boxOf(atomEl);
			const content = atom.parent.content;
			const i = content.indexOf(atom);
			const [before, after] = [
				content[i - 1] as Text | undefined,
				content[i + 1] as Text | undefined
			];
			if (before && e.clientX <= r.left + 4) return selection.selectText(before, before.length);
			if (after && e.clientX >= r.right - 4) return selection.selectText(after, 0);
			selection.selectInlineBlock(atom);
			edytor.ports.surface.clear();
			edytor.ports.surface.parked();
			return;
		}
		const block = chromeBlock(target);
		if (block && edytor.facade.isVoid(block.id)) return voidPress(e, block);
		const text = block?.firstText;
		if (!text || isNativeInteractiveEvent(e)) return;
		e.preventDefault();
		focusHost();
		selection.selectText(text, 0);
	};

	return {
		get dragging() {
			return dragStart !== null;
		},
		get across() {
			return across;
		},
		hold: () => (held = true),
		claimMargins(claim: MarginClaim) {
			margin = claim;
			return () => {
				if (margin === claim) margin = null;
			};
		},
		marginClick(at: MarginPoint) {
			const host = edytor.node;
			if (!host || hasMod(at, true)) return;
			if (below(at.clientY)) return void (edytor.dispatcher.permits() && trailing());
			const box = boxOf(host);
			const pt = pointAt(clamp(at.clientX, box.left + 1, box.right - 1), at.clientY);
			if (!pt) return;
			focusHost();
			selection.selectText(pt.text, pt.offset);
		},
		ownPress,
		release,
		dragAcross,
		attach(
			node: HTMLElement,
			isLone: (e: MouseEvent) => boolean,
			onNodePress: (fn: (e: MouseEvent) => void) => () => void,
			onDown: (timeStamp: number) => void
		) {
			const doc = node.ownerDocument;
			return [
				on(node, 'pointerdown', placing, { capture: true }),
				on(
					node,
					'mousedown',
					(e: MouseEvent) => {
						if (isLone(e)) placing(e);
						else if (claimed && e.button === 0) e.preventDefault();
					},
					{ capture: true }
				),
				on(node, 'mousedown', (e: MouseEvent) => {
					if (e.detail >= 3 && !ownPress(e)) e.preventDefault();
				}),
				on(node, 'click', (e: MouseEvent) => {
					if (e.detail >= 3) {
						clickDown = null;
						if (ownPress(e)) return;
						const t = targetNode(e);
						const block = selection.getBlockOfNode(t);
						if (block?.definition.void && !isTextBoundSelectionPoint(t)) {
							e.preventDefault();
							return selection.select(blockSelection([block.id]));
						}
						selection.selectLines(
							t
								? (selection.getTextOfNode(t)?.parent ?? block)
								: selection.textAt(selection.projection.start)?.text.parent
						);
						return;
					}
					const start = clickDown;
					clickDown = null;
					if (e.button || e.detail !== 1 || e.shiftKey || !start?.text.node) return;
					if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4)
						placeAt(start.text, e.clientX, e.clientY);
				}),
				onNodePress((e) => {
					edytor.composition.abandon();
					onDown(e.timeStamp);
					if (claimed || ownPress(e)) return;
					edytor.projector.pressed();
					if (e.button !== 0) {
						dragStart = clickDown = null;
					} else {
						const textEl = closest(targetNode(e), '[data-edytor-text]');
						const text = textEl && edytor.surface.handleOf(textEl, 'text');
						clickDown =
							!e.shiftKey && !isTouch(e) && text ? { x: e.clientX, y: e.clientY, text } : null;
						dragStart = pointAt(e.clientX, e.clientY);
						across = false;
						extending = e.shiftKey;
					}
					selection.clearInlineBlockSelection();
					if (e.button === 0 && selection.selectedBlocks.size) {
						selection.placedOver = selection.value;
						const pt = pointAt(e.clientX, e.clientY);
						if (pt) selection.selectText(pt.text, pt.offset);
					}
				}),
				on(node, 'pointerup', (e: PointerEvent) => {
					edytor.markUserGesture();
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
				}),
				on(doc, 'pointerup', () => (edytor.markUserGesture(), release())),
				on(doc, 'pointercancel', release),
				on(doc, 'pointermove', (e: PointerEvent) => {
					if (e.buttons === 0 && dragStart) release();
				})
			];
		},
		onSelectStart(e: Event) {
			if (isNativeInteractiveEvent(e) || ownPress(e)) return;
			if (editableBoundary(targetNode(e), edytor.node)?.editable === false) e.preventDefault();
		}
	};
};
export type SelectionPointer = ReturnType<typeof createSelectionPointer>;
