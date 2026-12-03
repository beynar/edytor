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

export type Observation = 'echo' | 'drift' | 'composition' | 'foreign' | 'intent';
type Point = [node: Node, offset: number];
type Pts = { a: Point; f: Point };

export const domPointOf = (element: HTMLElement, offset: number): Point => {
	let at = 0;
	for (const leaf of textLeaves(element)) {
		const end = at + leaf.length;
		if (offset <= end) return [leaf, offset - at];
		at = end;
	}
	return [element, 0];
};

const samePt = (a: Point, n: Node | null, o: number) => a[0] === n && a[1] === o;
const shown = (t: Text, n: Node) => {
	const el = t.node;
	return Boolean(el?.contains(n)) && (n.nodeType === 3 || domPointOf(el!, 0)[0] === el);
};

export const createProjector = (edytor: Edytor) => {
	let disp: (Pts & { e: number }) | null = null;
	let done = '';
	let lastReq = -1;
	let pending = false;
	let noted: Element | null = null;
	let flushes = 0;
	let seen = -1;
	let minted: { v: SelectionValue; t: Transaction } | null = null;
	let opening = false;
	let serial = -1;
	let at: Pts | null = null;
	let delEv: { a: Attempt; s: number; t: number } | null = null;
	let comEv: { s: number; t: number } | null = null;
	let held = false;
	let parkedAt = -1;
	let pressAt = -1;
	let parking = false;

	const deps = () => (
		void edytor.valueRevision,
		`${edytor.selection.request}:${edytor.surface.epoch}`
	);
	const note = () => {
		serial = edytor.intentSerial;
		const dom = edytor.node && getDomSelection(edytor.node);
		at =
			dom?.anchorNode && dom.focusNode
				? { a: [dom.anchorNode, dom.anchorOffset], f: [dom.focusNode, dom.focusOffset] }
				: null;
	};
	const obs = (o: Observation) => ((seen = flushes), note(), o);
	const shows = (
		dom: DomSelectionSnapshot | Selection,
		{ startText, yStart, endText, yEnd }: RangeEndpoints,
		rev: boolean
	) => {
		if (!startText || !endText || !dom.anchorNode || !dom.focusNode || dom.rangeCount > 1)
			return false;
		const a: Point = [dom.anchorNode, dom.anchorOffset];
		const f: Point = [dom.focusNode, dom.focusOffset];
		const [p, q] = rev ? [f, a] : [a, f];
		return (
			dom.isCollapsed === (startText === endText && yStart === yEnd) &&
			shown(startText, p[0]) &&
			shown(endText, q[0]) &&
			getYIndex(startText, p[0], p[1]) === yStart &&
			getYIndex(endText, q[0], q[1]) === yEnd
		);
	};
	const echoes = (dom: DomSelectionSnapshot) => {
		const { selection } = edytor;
		if (
			disp?.e === selection.epoch &&
			samePt(disp.a, dom.anchorNode, dom.anchorOffset) &&
			samePt(disp.f, dom.focusNode, dom.focusOffset)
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
				samePt(at.a, dom.anchorNode, dom.anchorOffset) &&
				samePt(at.f, dom.focusNode, dom.focusOffset)
			)
		);
	};
	const write = (dom: Selection, { a, f }: Pts, collapsed: boolean) => {
		parking = false;
		if (!collapsed) {
			try {
				dom.setBaseAndExtent(a[0], a[1], f[0], f[1]);
				return;
			} catch {
				// fallback to Range
			}
		}
		const r = createDomRange(a[0]);
		const back =
			!collapsed && (a[0] === f[0] ? f[1] < a[1] : Boolean(a[0].compareDocumentPosition(f[0]) & 2));
		const [from, to] = back ? [f, a] : [a, collapsed ? a : f];
		r.setStart(from[0], from[1]);
		r.setEnd(to[0], to[1]);
		dom.removeAllRanges();
		dom.addRange(r);
	};
	const ours = (req: boolean) => {
		const node = edytor.node!;
		const inside = focusIn(node);
		if (inside) return !isKindControl(node, inside);
		const active = getActiveElement(node);
		const doc = node.ownerDocument;
		if (active && active !== doc.body && active !== doc.documentElement) return false;
		const anc = getDomSelection(node)?.anchorNode ?? null;
		if (
			(noted !== null && !noted.isConnected) ||
			(anc !== null && anc !== node && anc.contains(node))
		)
			return true;
		return anc && !node.contains(anc) ? false : req;
	};
	const display = (req: boolean): boolean => {
		const { selection, node, composition } = edytor;
		if (!node?.isConnected || edytor.destroyed) return true;
		if (composition.live) {
			if (!held) {
				held = true;
				composition.ended(() => ((held = false), edytor.surface.update()));
			}
			return false;
		}
		if (!req && (selection.dragging || edytor.isHandlingUserInput)) return false;
		const { value } = selection;
		if (value.kind !== 'none' && !selection.projection.start)
			return (selection.restoreDeadSelectionEndpoints(), false);
		const dom = getDomSelection(node);
		if (value.kind !== 'text') {
			if (req && value.kind !== 'blocks' && focusIn(node)) parking = true;
			const inside = !!dom?.anchorNode && node.contains(dom.anchorNode);
			if ((value.kind === 'none' ? req && inside : inside || dom?.rangeCount === 0) && ours(req)) {
				if (inside) clearDomSelection(node);
				disp = null;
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
		const pts: Pts = isReversed ? { a: e, f: s } : { a: s, f: e };
		if (!shows(dom, range, isReversed)) {
			if (!ours(req)) return true;
			if (!focusIn(node)) {
				const el = s[0] instanceof HTMLElement ? s[0] : s[0].parentElement;
				edytor.expectInternalFocus(el?.closest<HTMLElement>('[contenteditable="true"]') ?? node);
			}
			write(getDomSelection(node) ?? dom, pts, isCollapsed);
			if (selection.scrollOnDisplay) scrollCaretIntoView(node);
		}
		selection.scrollOnDisplay = false;
		disp = { ...pts, e: selection.epoch };
		seen = flushes;
		note();
		selection.observed({
			edge: isCollapsed ? getMarkEdgeSide(startText, s[0], yStart) : undefined
		});
		return true;
	};
	const snapBack = (dom: DomSelectionSnapshot) => {
		if (
			!delEv ||
			delEv.s !== edytor.intentSerial ||
			Date.now() - delEv.t > 250 ||
			!isAndroidChromeBrowser() ||
			!dom.isCollapsed
		)
			return false;
		const { a } = delEv;
		const { startText, yStart } = edytor.selection.textRange();
		return Boolean(
			a.isCollapsed &&
			a.yStart === 0 &&
			edytor.selection.projection.isCollapsed &&
			startText &&
			startText !== a.startText &&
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
				if (!pending) ((done = key), (lastReq = req));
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
			if (edytor.composition.live) return obs('composition');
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
					Boolean(comEv && comEv.s === edytor.intentSerial && Date.now() - comEv.t <= 100))
			)
				return 'drift';
			if (edytor.intentSerial !== serial || selection.dragging) return obs('intent');
			return seen !== flushes || edytor.surface.pending() ? 'drift' : obs('foreign');
		},
		parked: () => ((parkedAt = edytor.intentSerial), (parking = true)),
		pressed: () => ((parking = false), (pressAt = edytor.intentSerial)),
		unobserved: () => pressAt > serial || moved(),
		placed: () => {
			const node = edytor.node;
			const anc = node && getDomSelection(node)?.anchorNode;
			return Boolean(anc && node.contains(anc)) && !parking;
		},
		deleted: (a: Attempt) => (delEv = { a, s: edytor.intentSerial, t: Date.now() }),
		committed: () => (comEv = { s: edytor.intentSerial, t: Date.now() }),
		observe: () => ((parking = false), (seen = flushes), note(), (disp = null)),
		park(text: Text, offset: number) {
			const dom = edytor.node && getDomSelection(edytor.node);
			if (!dom || !text.node) return;
			const p = domPointOf(text.node, offset);
			write(dom, { a: p, f: p }, true);
			disp = { a: p, f: p, e: edytor.selection.epoch };
			obs('composition');
		},
		opening: () => (opening = true),
		before(t: Transaction) {
			const open = opening;
			opening = false;
			if (!open || t.origin === edytor.transaction || t.origin === edytor.undoManager || minted)
				return;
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
			const v = edytor.selection.mint(snap);
			if (v && !sameEnds(project(v, edytor.facade), edytor.selection.projection)) minted = { v, t };
		},
		after(t: Transaction) {
			if (minted?.t !== t) return;
			const { v } = minted;
			minted = null;
			edytor.selection.commit(v, 'dom');
		}
	};
};
export type Projector = ReturnType<typeof createProjector>;
