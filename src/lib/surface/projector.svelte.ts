import { untrack } from 'svelte';
import type { Edytor } from '../edytor.svelte.js';
import type { Text } from '../text/text.svelte.js';
import type { YTransaction as Transaction } from '../crdt/index.js';
import {
	clearDomSelection,
	createDomRange,
	focusIn,
	getActiveElement,
	getDomSelection,
	getDomSelectionSnapshot,
	scrollCaretIntoView,
	type DomSelectionSnapshot
} from '../selection/domSelection.js';
import {
	getMarkEdgeSide,
	getYIndex,
	isTextBoundSelectionPoint
} from '../selection/selection.utils.js';
import { project, sameEnds, type SelectionValue } from '../session/selection.js';
import type { Attempt } from '../session/attempt.js';
import type { RangeEndpoints } from '../selection/replaceSelection.js';
import { isAndroidChromeBrowser } from '../events/events.utils.js';
import { isKindControl, isOwnPoint } from '../events/nativeInteractiveControl.js';
import { textLeaves } from '../events/domTextOffset.js';

/** What a `selectionchange` is. Drift is displayed again; foreign writes and intent are adopted. */
export type Observation = 'echo' | 'drift' | 'composition' | 'foreign' | 'intent';
type Point = [node: Node, offset: number];
type Points = { anchor: Point; focus: Point };

/** The DOM point of a text-segment offset: its text leaf, else the element itself. */
export const domPointOf = (element: HTMLElement, offset: number): Point => {
	let at = 0;
	for (const leaf of textLeaves(element)) {
		const end = at + leaf.length;
		if (offset <= end) return [leaf, offset - at];
		at = end;
	}
	return [element, 0];
};

const samePoint = (a: Point, node: Node | null, offset: number) => a[0] === node && a[1] === offset;
/** `node` is a point a display of `text` writes: one of its leaves (its element when it has none). */
const shown = (text: Text, node: Node) => {
	const el = text.node;
	return Boolean(el?.contains(node)) && (node.nodeType === 3 || domPointOf(el!, 0)[0] === el);
};

export const createProjector = (edytor: Edytor) => {
	let displayed: (Points & { epoch: number }) | null = null;
	let done = '';
	let lastReq = -1;
	let pending = false;
	let noted: Element | null = null;
	let flushes = 0;
	let seen = -1;
	let minted: { value: SelectionValue; transaction: Transaction } | null = null;
	let isOpening = false;
	let serial = -1;
	let at: Points | null = null;
	let deletedEv: { attempt: Attempt; serial: number; at: number } | null = null;
	let committedEv: { serial: number; at: number } | null = null;
	let held = false;
	let parkedAt = -1;
	let pressAt = -1;
	let parking = false;

	const deps = () => {
		void edytor.valueRevision;
		return `${edytor.selection.request}:${edytor.surface.epoch}`;
	};
	const note = () => {
		serial = edytor.intentSerial;
		const dom = edytor.node && getDomSelection(edytor.node);
		at =
			dom?.anchorNode && dom.focusNode
				? { anchor: [dom.anchorNode, dom.anchorOffset], focus: [dom.focusNode, dom.focusOffset] }
				: null;
	};
	const observed = (obs: Observation) => {
		seen = flushes;
		note();
		return obs;
	};
	const shows = (
		dom: DomSelectionSnapshot | Selection,
		{ startText, yStart, endText, yEnd }: RangeEndpoints,
		isReversed: boolean
	) => {
		if (!startText || !endText || !dom.anchorNode || !dom.focusNode || dom.rangeCount > 1)
			return false;
		const a: Point = [dom.anchorNode, dom.anchorOffset];
		const f: Point = [dom.focusNode, dom.focusOffset];
		const [first, last] = isReversed ? [f, a] : [a, f];
		return (
			dom.isCollapsed === (startText === endText && yStart === yEnd) &&
			shown(startText, first[0]) &&
			shown(endText, last[0]) &&
			getYIndex(startText, first[0], first[1]) === yStart &&
			getYIndex(endText, last[0], last[1]) === yEnd
		);
	};
	const echoes = (dom: DomSelectionSnapshot) => {
		const { selection } = edytor;
		if (
			displayed?.epoch === selection.epoch &&
			samePoint(displayed.anchor, dom.anchorNode, dom.anchorOffset) &&
			samePoint(displayed.focus, dom.focusNode, dom.focusOffset)
		)
			return true;
		const { isReversed, isCollapsed } = selection.projection;
		return (
			!isCollapsed &&
			isTextBoundSelectionPoint(dom.anchorNode) &&
			isTextBoundSelectionPoint(dom.focusNode) &&
			shows(dom, selection.textRange(), isReversed)
		);
	};
	const moved = () => {
		const node = edytor.node;
		const dom = node && getDomSelection(node);
		return (
			!!at &&
			!!dom &&
			isOwnPoint(node, dom.anchorNode) &&
			!(
				samePoint(at.anchor, dom.anchorNode, dom.anchorOffset) &&
				samePoint(at.focus, dom.focusNode, dom.focusOffset)
			)
		);
	};
	const write = (dom: Selection, { anchor, focus }: Points, collapsed: boolean) => {
		parking = false;
		if (!collapsed) {
			try {
				dom.setBaseAndExtent(anchor[0], anchor[1], focus[0], focus[1]);
				return;
			} catch {
				// fallback to Range
			}
		}
		const range = createDomRange(anchor[0]);
		const backward =
			!collapsed &&
			(anchor[0] === focus[0]
				? focus[1] < anchor[1]
				: Boolean(anchor[0].compareDocumentPosition(focus[0]) & 2));
		const [from, to] = backward ? [focus, anchor] : [anchor, collapsed ? anchor : focus];
		range.setStart(from[0], from[1]);
		range.setEnd(to[0], to[1]);
		dom.removeAllRanges();
		dom.addRange(range);
	};
	const ours = (requested: boolean) => {
		const node = edytor.node!;
		const active = getActiveElement(node);
		const inside = focusIn(node);
		if (inside) return !isKindControl(node, inside);
		const doc = node.ownerDocument;
		if (active && active !== doc.body && active !== doc.documentElement) return false;
		const anchor = getDomSelection(node)?.anchorNode ?? null;
		if (
			(noted !== null && !noted.isConnected) ||
			(anchor !== null && anchor !== node && anchor.contains(node))
		)
			return true;
		return anchor && !node.contains(anchor) ? false : requested;
	};
	const display = (requested: boolean): boolean => {
		const { selection, node, composition } = edytor;
		if (!node?.isConnected || edytor.destroyed) return true;
		if (composition.live) {
			if (!held) {
				held = true;
				composition.ended(() => {
					held = false;
					edytor.surface.update();
				});
			}
			return false;
		}
		if (!requested && (selection.dragging || edytor.isHandlingUserInput)) return false;
		const { value } = selection;
		if (value.kind !== 'none' && !selection.projection.start) {
			selection.restoreDeadSelectionEndpoints();
			return false;
		}
		const dom = getDomSelection(node);
		if (value.kind !== 'text') {
			if (requested && value.kind !== 'blocks' && focusIn(node)) parking = true;
			const inside = !!dom?.anchorNode && node.contains(dom.anchorNode);
			if (
				(value.kind === 'none' ? requested && inside : inside || dom?.rangeCount === 0) &&
				ours(requested)
			) {
				if (inside) clearDomSelection(node);
				displayed = null;
				note();
			}
			return true;
		}
		if (!dom) return true;
		const range = selection.textRange();
		const { startText, yStart, endText, yEnd } = range;
		const { isCollapsed, isReversed } = selection.projection;
		if (!startText?.node?.isConnected || !endText?.node?.isConnected) return false;
		const s = domPointOf(startText.node, yStart);
		const e = isCollapsed ? s : domPointOf(endText.node, yEnd);
		const points: Points = isReversed ? { anchor: e, focus: s } : { anchor: s, focus: e };
		if (!shows(dom, range, isReversed)) {
			if (!ours(requested)) return true;
			if (!focusIn(node)) {
				const el = s[0] instanceof HTMLElement ? s[0] : s[0].parentElement;
				edytor.expectInternalFocus(el?.closest<HTMLElement>('[contenteditable="true"]') ?? node);
			}
			write(getDomSelection(node) ?? dom, points, isCollapsed);
			if (selection.scrollOnDisplay) scrollCaretIntoView(node);
		}
		selection.scrollOnDisplay = false;
		displayed = { ...points, epoch: selection.epoch };
		seen = flushes;
		note();
		selection.observed({
			edge: isCollapsed ? getMarkEdgeSide(startText, s[0], yStart) : undefined
		});
		return true;
	};
	const snapBack = (dom: DomSelectionSnapshot) => {
		if (
			!deletedEv ||
			deletedEv.serial !== edytor.intentSerial ||
			Date.now() - deletedEv.at > 250 ||
			!isAndroidChromeBrowser() ||
			!dom.isCollapsed
		)
			return false;
		const { attempt } = deletedEv;
		const { startText, yStart } = edytor.selection.textRange();
		return Boolean(
			attempt.isCollapsed &&
			attempt.yStart === 0 &&
			edytor.selection.projection.isCollapsed &&
			startText &&
			startText !== attempt.startText &&
			edytor.selection.getTextOfNode(dom.anchorNode) === startText &&
			getYIndex(startText, dom.anchorNode, dom.anchorOffset) === yStart + 1
		);
	};
	const inputHandled = () => {
		if (pending) edytor.surface.update();
	};

	return {
		pre() {
			void deps();
			untrack(() => (noted = focusIn(edytor.node)));
		},
		post() {
			const key = deps();
			untrack(() => {
				flushes++;
				const { selection } = edytor;
				if (key === done && (selection.value.kind === 'none' || selection.projection.start)) {
					const dom = edytor.node && getDomSelection(edytor.node);
					if (dom && shows(dom, selection.textRange(), selection.projection.isReversed))
						seen = flushes;
					return;
				}
				const req = selection.request;
				pending = !display(req !== lastReq);
				if (!pending) {
					done = key;
					lastReq = req;
				}
			});
		},
		mounted(text: Text) {
			const { selection } = edytor;
			const { startText, endText } = selection.textRange();
			if (
				pending ||
				(selection.value.kind !== 'none' && !selection.projection.start) ||
				text === startText ||
				text === endText
			)
				edytor.surface.update();
		},
		inputHandled,
		rendered() {
			const { selection } = edytor;
			if (
				selection.value.kind === 'text' &&
				edytor.intentSerial === serial &&
				selection.request === lastReq &&
				!selection.dragging &&
				!edytor.composition.live &&
				moved()
			)
				selection.display();
			else inputHandled();
		},
		classify(dom: DomSelectionSnapshot | null): Observation {
			const { selection, node } = edytor;
			if (!dom || !isOwnPoint(node, dom.anchorNode)) return 'foreign';
			if (echoes(dom)) return 'echo';
			if (edytor.composition.live) return observed('composition');
			if (selection.request !== lastReq && selection.requestSerial === edytor.intentSerial)
				return 'echo';
			if (
				parkedAt === edytor.intentSerial ||
				(parking && (selection.value.kind === 'none' || selection.value.kind === 'atom'))
			)
				return 'drift';
			if (
				edytor.intentSerial === serial &&
				(snapBack(dom) ||
					Boolean(
						committedEv &&
						committedEv.serial === edytor.intentSerial &&
						Date.now() - committedEv.at <= 100
					))
			)
				return 'drift';
			if (edytor.intentSerial !== serial || selection.dragging) return observed('intent');
			return seen !== flushes || edytor.surface.pending() ? 'drift' : observed('foreign');
		},
		parked() {
			parkedAt = edytor.intentSerial;
			parking = true;
		},
		pressed() {
			parking = false;
			pressAt = edytor.intentSerial;
		},
		unobserved: () => pressAt > serial || moved(),
		placed() {
			const node = edytor.node;
			const anchor = node && getDomSelection(node)?.anchorNode;
			return Boolean(anchor && node.contains(anchor)) && !parking;
		},
		deleted(attempt: Attempt) {
			deletedEv = { attempt, serial: edytor.intentSerial, at: Date.now() };
		},
		committed() {
			committedEv = { serial: edytor.intentSerial, at: Date.now() };
		},
		observe() {
			parking = false;
			seen = flushes;
			note();
			displayed = null;
		},
		park(text: Text, offset: number) {
			const dom = edytor.node && getDomSelection(edytor.node);
			if (!dom || !text.node) return;
			const p = domPointOf(text.node, offset);
			write(dom, { anchor: p, focus: p }, true);
			displayed = { anchor: p, focus: p, epoch: edytor.selection.epoch };
			observed('composition');
		},
		opening() {
			isOpening = true;
		},
		before(transaction: Transaction) {
			const open = isOpening;
			isOpening = false;
			const { origin } = transaction;
			if (!open || origin === edytor.transaction || origin === edytor.undoManager || minted) return;
			const { node } = edytor;
			if (
				!node ||
				edytor.composition.live ||
				edytor.isHandlingUserInput ||
				done !== `${edytor.selection.request}:${edytor.surface.epoch}`
			)
				return;
			const snap = getDomSelectionSnapshot(node);
			if (!snap?.anchorNode || echoes(snap)) return;
			const value = edytor.selection.mint(snap);
			if (value && !sameEnds(project(value, edytor.facade), edytor.selection.projection))
				minted = { value, transaction };
		},
		after(transaction: Transaction) {
			if (minted?.transaction !== transaction) return;
			const { value } = minted;
			minted = null;
			edytor.selection.commit(value, 'dom');
		}
	};
};
export type Projector = ReturnType<typeof createProjector>;
