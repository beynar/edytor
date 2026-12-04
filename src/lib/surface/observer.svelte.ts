import { tick, untrack } from 'svelte';
import type { DocAnchor } from '../crdt/index.js';
import type { Edytor } from '../edytor.svelte.js';
import type { Text } from '../text/text.svelte.js';
import type { InlineBlock } from '../block/inlineBlock.svelte.js';
import { diffText } from '../utils/diffText.js';
import { jsonEquals, sameItems } from '../utils/json.js';
import { activeMarks, marksForInsertion } from '../session/editing/text.js';
import { INTENTS } from '../session/attempt.js';
import { runOccurrence } from '../events/onBeforeInput.js';
import { getDomSelectionSnapshot } from '../selection/domSelection.js';
import { domOffsetIn } from '../selection/selection.utils.js';
import {
	diverges,
	heal,
	ownText,
	ownedOf,
	type Kind,
	type Owned,
	type RegistryEntry
} from './attributes.js';
import { getTextContentOffsetAtPoint, textLeaves } from '../events/domTextOffset.js';
import { FILLER, rendersMark, type Cell, type Patched, type Replaced } from './cells.js';
import { getOr } from '../utils.js';

type Verdict = 'adopt' | 'attempt' | 'invert' | 'defer';
type Place = { b: string; at: number; remove: number; insert: string };
type Entry = RegistryEntry & { h?: Text | InlineBlock };
type Base = { t: string; e: { d: string; a: DocAnchor | null } | null };
type Removal = { p: Node; n: Node[]; a: Node[]; nx: Node | null; pv: Node | null; f: boolean };
type Rep = { n: Node[]; v: string; c: number | undefined };

const ZWSP = '\u200B';
const ATOM = '\uFFFC';
const ID_ATTRS = [
	'data-edytor-id',
	'data-edytor-text',
	'data-edytor-block',
	'data-edytor-inline-block',
	'data-edytor-mark'
];
const ID_SEL = ID_ATTRS.map((n) => `[${n}]`).join(',');
const SUGG = '[data-edytor-text-suggestion],[data-edytor-suggestion]';
const REST = '[data-edytor-composition-rest]';

const textOf = (cell: Cell) => ownText(cell.runs, ATOM).replaceAll(ZWSP, '');
const isAnchor = (node: Node) => node.nodeType === 8 || (node.nodeType === 3 && !node.nodeValue);

export const readDomText = (text: Text) => {
	let v = '';
	for (const l of text.node ? textLeaves(text.node) : [])
		v += l.parentElement?.closest('span.Apple-converted-space')
			? l.data.replaceAll('\u00A0', ' ')
			: l.data;
	return text.isEmpty
		? v.replaceAll(ZWSP, '')
		: text.endsWithNewline && v.endsWith(ZWSP)
			? v.slice(0, -1)
			: v;
};

export const getCollapsedDomTextSelection = (edytor: Edytor) => {
	const sel = getDomSelectionSnapshot(edytor.node);
	const node = sel?.isCollapsed ? sel.anchorNode : null;
	const text = node && edytor.node?.contains(node) ? edytor.selection.getTextOfNode(node) : null;
	return text?.node ? { text, offset: domOffsetIn(text, node!, sel!.anchorOffset) } : null;
};

export const lineBreak = async (edytor: Edytor, text: Text, value: string, at: number) => {
	if (!text.isInDocument) return;
	const inputType =
		edytor.attempts.confirm()?.inputType === 'insertLineBreak' || value.includes('\n')
			? 'insertLineBreak'
			: 'insertParagraph';
	text.refreshFromModel();
	edytor.selection.selectText(text, at);
	await runOccurrence(edytor, { inputType, cancelable: false });
};

const settle = (p: Promise<unknown>[]) => Promise.all(p).then(() => undefined);

const caretIn = (nodes: Node[]) => {
	const sel = nodes[0]!.ownerDocument?.getSelection();
	let off = 0;
	if (sel?.isCollapsed)
		for (const n of nodes) {
			if (n.contains(sel.anchorNode))
				return off + getTextContentOffsetAtPoint(n, sel.anchorNode!, sel.anchorOffset);
			off += n.textContent!.length;
		}
};

export const createSurfaceObserver = (edytor: Edytor) => {
	let epoch = $state(0);
	let records = $state(0);
	let mo: MutationObserver | null = null;
	const reg = new Map<Node, Entry>();
	const contents = new Map<string, Set<Element>>();
	const blocks = new Map<string, Element>();
	const dirty = new Set<string | null>();
	const attrs = new Set<MutationRecord>();
	const added = new Set<Node>();
	const rooted = new Set<Node>();
	const removed: Removal[] = [];
	const replaced = new Map<Node, Rep>();
	const reps = new Map<Node, Rep>();
	const patched = new Set<string>();
	const rerendered = new Map<string, Node[]>();
	const bases = new Map<string, Base>();
	const snaps = new Map<string, Place | Verdict>();
	const waiting = new Set<string>();
	const roSet = new Set<string | null>();
	let host: string | null = null;
	let heals = 0;
	let wrote = false;
	let fresh = false;
	let rendering = false;
	let passes = 0;
	let winTimer: ReturnType<typeof setTimeout> | undefined;

	const update = () => void epoch++;
	const signal = () => void records++;
	const liveId = () =>
		edytor.composition.live ? (edytor.composition.host?.parent.id ?? null) : null;

	const near = (node: Node | null): Entry | null | undefined => {
		for (let at = node; at; at = at.parentNode) {
			if (at === edytor.node) return null;
			const e = reg.get(at);
			if (e) return e;
		}
	};
	const owner = (node: Node): string | null | undefined => {
		const e = near(node);
		return e && (e.k === 'preview' ? undefined : e.k === 'anchor' ? null : e.b);
	};
	const handleOf = <K extends 'text' | 'atom'>(el: Node | null | undefined, k: K) => {
		const e = el && reg.get(el);
		return (e?.k === k ? e.h : null) as (K extends 'text' ? Text : InlineBlock) | null;
	};
	const holds = (node: Node) =>
		reg.has(node) ||
		(node instanceof Element && [...node.querySelectorAll('*')].some((c) => reg.has(c)));
	const elsOf = (id: string) => [...(contents.get(id) ?? [])];
	const leavesOf = (id: string): Node[] => elsOf(id).flatMap(textLeaves);
	const texts = (id: string): Text[] => elsOf(id).flatMap((el) => handleOf(el, 'text') ?? []);

	const read = (id: string): { t: string; br: boolean } | null => {
		const els = elsOf(id);
		if (!els.length) return null;
		els.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
		const h = blocks.get(id);
		let t = '';
		let br = !!h && !h.isConnected;
		for (const el of els) {
			const e = reg.get(el);
			if (e?.k === 'mark') continue;
			br ||= !el.isConnected || (!!h && !h.contains(el));
			if (e?.k === 'atom') t += ATOM;
			else if (e?.k === 'text') t += readDomText(e.h as Text).replaceAll(ZWSP, '');
		}
		return { t, br };
	};

	const seen = (id: string) => {
		const cell = edytor.cells?.get(id);
		if (!cell || patched.has(id)) return;
		const t = textOf(cell);
		let base = bases.get(id);
		if (base?.t !== t) bases.set(id, (base = { t, e: null }));
		const d = read(id)?.t;
		if (d === undefined || d === t || base.e?.d === d) return;
		const at = diffText(t, d)!.at;
		base.e = { d, a: edytor.facade.anchorAt(id, at, at < t.length ? 'right' : 'left') };
	};

	const intake = (r: MutationRecord, own: boolean) => {
		fresh = true;
		const id = owner(r.target);
		if (id === undefined) return;
		dirty.add(id);
		if (id) seen(id);
		if (r.type === 'attributes') attrs.add(r);
		if (r.type !== 'childList') return;
		const a = [...r.addedNodes];
		for (const n of a) {
			added.add(n);
			if (r.target === edytor.node) rooted.add(n);
		}
		const n = [...r.removedNodes];
		if (!n.some((x) => isAnchor(x) || holds(x))) return;
		removed.push({ p: r.target, n, a, nx: r.nextSibling, pv: r.previousSibling, f: !own });
		const v = a.map((x) => x.textContent).join('');
		if (
			n.length === 1 &&
			reg.get(n[0]!)?.k === 'text' &&
			v &&
			!a.some((x) => holds(x) || x.nodeName === 'BR')
		)
			replaced.set(n[0]!, { n: a, v, c: caretIn(a) });
	};

	const take = (recs = mo?.takeRecords() ?? []) => {
		const own = rendering || passes > 0;
		for (const r of recs) intake(r, own);
		return recs.length > 0;
	};

	const restore = () => {
		const root = edytor.node;
		const list = removed.splice(0).reverse();
		const held = (r: Removal) => r.n.some((x) => x.parentNode !== r.p && holds(x));
		const lost = (r: Removal) =>
			r.f &&
			r.n.every((x) => isAnchor(x) && !x.isConnected) &&
			(r.nx?.parentNode === r.p || r.pv?.parentNode === r.p);
		const parents = new Set(list.filter(held).map((r) => r.p));
		const crossed = list.some(
			(r) => lost(r) && (r.p === root || [...r.p.childNodes].some((c) => reg.get(c)?.k === 'block'))
		);
		for (const r of list) {
			if (!root?.contains(r.p)) continue;
			if (!held(r) && !(parents.has(r.p) && r.n.every(isAnchor)) && !(crossed && lost(r))) continue;
			const nr = near(r.p);
			if (nr?.k === 'text' && edytor.attempts.on(nr.h as Text)) continue;
			for (const a of r.a) if (a.parentNode === r.p && !holds(a)) r.p.removeChild(a);
			const before =
				r.nx?.parentNode === r.p ? r.nx : r.pv?.parentNode === r.p ? r.pv.nextSibling : null;
			for (const x of r.n) {
				if (x.parentNode !== r.p) r.p.insertBefore(x, before);
				const rep = replaced.get(x);
				if (rep) reps.set(x, rep);
			}
			wrote = true;
		}
		replaced.clear();
	};

	const divergence = (id: string): Verdict => {
		const { attempts, composition } = edytor;
		if (composition.tail()?.parent.id === id || composition.targetless || attempts.key)
			return 'invert';
		for (const t of texts(id)) {
			if (attempts.on(t)) return 'attempt';
			if (attempts.drifting(t)) return 'invert';
		}
		return attempts.busy ? 'defer' : 'adopt';
	};

	const snapshot = (unwritten?: boolean) => {
		for (const [id, then] of rerendered) {
			if (unwritten && !sameItems(leavesOf(id), then)) continue;
			const base = bases.get(id);
			const rd = base && id !== host && read(id);
			const cell = edytor.cells?.get(id);
			if (!rd || !cell || rd.t === base.t || rd.t === textOf(cell)) continue;
			const v = divergence(id);
			if (v !== 'adopt') {
				snaps.set(id, v === 'defer' ? 'invert' : v);
				continue;
			}
			const ch = diffText(base.t, rd.t)!;
			const to = base.e?.d === rd.t && base.e.a && edytor.facade.resolveAnchor(base.e.a);
			const m = !to && diffText(base.t, textOf(cell));
			const at = to
				? to.offset
				: ch.at + (m && m.at + m.remove <= ch.at ? m.insert.length - m.remove : 0);
			snaps.set(id, { ...ch, b: to ? to.blockId : id, at });
		}
	};

	const shape = (id: string, write?: boolean): boolean => {
		const writes: [CharacterData, string][] = [];
		for (const t of texts(id)) {
			const el = t.node;
			if (!el) continue;
			const deltas = edytor.deltasOf(t);
			const shown = deltas.length ? deltas : FILLER;
			const nodes = [...el.childNodes].filter(
				(n) =>
					!isAnchor(n) && !(n instanceof Element && n.hasAttribute('data-edytor-trailing-newline'))
			);
			if (nodes.length !== shown.length) return true;
			for (let i = 0; i < shown.length; i++) {
				const d = shown[i]!;
				const node = nodes[i] as Element;
				let leaf = node as unknown as CharacterData;
				const chain = d.marks.map(([n]) => n).filter((n) => rendersMark(edytor.marks, n));
				if (chain.length) {
					if (!reg.has(node)) return true;
					const mks = [node, ...node.querySelectorAll('[data-edytor-mark]')]
						.map((e) => reg.get(e)?.n)
						.filter(Boolean);
					const leaves = textLeaves(node).filter((l) => l.data);
					if (mks.join() !== chain.join() || leaves.length !== 1) return true;
					leaf = leaves[0]!;
				} else if (node.nodeName === 'BR' && shown === FILLER) continue;
				else if (node.nodeType !== 3) return true;
				if (leaf.data !== d.text) writes.push([leaf, d.text]);
			}
		}
		if (write) for (const [l, v] of writes) l.data = v;
		return false;
	};

	const invert = (id: string) => {
		if (id === liveId()) return;
		if (shape(id, true)) edytor.cells?.remount(id);
		else update();
	};

	const divergesId = (id: string, dom = id !== host && read(id)) => {
		const cell = edytor.cells?.get(id);
		return !!(cell && dom && (dom.br || dom.t !== textOf(cell) || shape(id)));
	};

	const counted = () => {
		wrote = true;
		if (++heals === 1)
			winTimer = setTimeout(() => {
				heals = 0;
				if (attrs.size) signal();
			}, 250);
	};

	const refocus = () => {
		const serial = edytor.intentSerial;
		const again = () => {
			if (edytor.lastUserGestureOutsideEditor || edytor.destroyed) return false;
			edytor.selection.display();
			return true;
		};
		if (again())
			setTimeout(() => {
				if (
					edytor.intentSerial === serial &&
					!edytor.node?.ownerDocument.getSelection()?.rangeCount
				)
					again();
			});
	};

	const healAttrs = () => {
		for (const rec of attrs) {
			const el = rec.target;
			if (!(el instanceof HTMLElement) || !el.isConnected) {
				attrs.delete(rec);
				continue;
			}
			const e = reg.get(el);
			const own = owner(el);
			if (own && own === host) continue;
			if (heals > 100) break;
			attrs.delete(rec);
			const name = rec.attributeName!;
			const t = ownedOf(edytor, el, e);
			if (e?.k === 'mark') {
				if (t && own && diverges(el, t)) edytor.cells?.remount(own);
			} else if (t) {
				if (heal(el, t)) {
					counted();
					if (el === edytor.node) refocus();
				}
			} else if (ID_ATTRS.includes(name) && el.hasAttribute(name) && !el.closest(SUGG)) {
				el.removeAttribute(name);
				counted();
			}
		}
	};

	const inRun = (node: Node) => {
		const side = (step: 'previousSibling' | 'nextSibling') => {
			for (let at = node[step]; at; at = at[step]) {
				const e = reg.get(at);
				if (e) return e.k === 'text' || e.k === 'atom' ? e.b : null;
			}
			return null;
		};
		const b = side('previousSibling');
		return b !== null && b === side('nextSibling');
	};

	const clones = () => {
		const root = edytor.node!;
		for (const node of added) {
			if (!root.contains(node) || isAnchor(node) || holds(node)) continue;
			if (node instanceof Element && node.matches(REST)) continue;
			const clone =
				node instanceof Element &&
				[...(node.matches(ID_SEL) ? [node] : []), ...node.querySelectorAll(ID_SEL)].some(
					(el) =>
						!reg.has(el) &&
						!el.closest(SUGG) &&
						(el.hasAttribute('data-edytor') ||
							ID_ATTRS.some(
								(n) =>
									el.hasAttribute(n) &&
									(n !== 'data-edytor-mark' || edytor.marks.has(el.getAttribute(n)!))
							))
				);
			if (!clone && !inRun(node)) continue;
			(node as ChildNode).remove();
			wrote = true;
		}
		added.clear();
	};

	const adoptContent = (id: string): Promise<unknown>[] => {
		let br = shape(id);
		const caret = getCollapsedDomTextSelection(edytor);
		const work: Promise<unknown>[] = [];
		for (const t of texts(id)) {
			const rep = reps.get(t.node!);
			reps.delete(t.node!);
			const dom = rep ? rep.v : readDomText(t);
			if (dom === t.stringContent) continue;
			br ||= !!rep;
			const line = diffText(t.stringContent, dom);
			work.push(
				line && !line.remove && /^[\r\n]+$/.test(line.insert)
					? lineBreak(edytor, t, dom, line.at)
					: adopt(edytor, t, dom, rep ? rep.c : caret?.text === t ? caret.offset : undefined)
			);
		}
		if (br) invert(id);
		return work;
	};

	const resolve = (id: string, cell: Cell | undefined): Promise<unknown>[] => {
		const snap = snaps.get(id);
		snaps.delete(id);
		if (!cell) bases.delete(id);
		const dom = cell && id !== host && read(id);
		if (!dom) return [];
		bases.set(id, { t: dom.t, e: null });
		if (snap) {
			dirty.add(id);
			if (typeof snap === 'object') {
				const t = texts(snap.b).find(
					(x) => x.segStart <= snap.at && snap.at + snap.remove <= x.segStart + x.length
				);
				if (!t) return [Promise.resolve()];
				const local = snap.at - t.segStart;
				const now = t.stringContent;
				return [
					adopt(
						edytor,
						t,
						now.slice(0, local) + snap.insert + now.slice(local + snap.remove),
						undefined,
						local + snap.insert.length
					)
				];
			}
			if (snap === 'invert') invert(id);
			return [];
		}
		const hasRep = texts(id).some((t) => reps.has(t.node!));
		if (dom.br || roSet.has(id) || (dom.t === textOf(cell) && !hasRep)) {
			if (divergesId(id, dom)) invert(id);
			return [];
		}
		const v = divergence(id);
		if (v === 'defer') waiting.add(id);
		else if (v === 'invert') invert(id);
		else return adoptContent(id);
		return [];
	};

	const pass = (flushed: boolean): Promise<unknown>[] => {
		passes++;
		try {
			const cells = edytor.cells;
			const work: Promise<unknown>[] = [];
			if (!cells || !edytor.node?.isConnected || edytor.destroyed) return work;
			const live = liveId();
			if (host !== live) {
				if (host) dirty.add(host);
				host = live;
			}
			healAttrs();
			if (edytor.readonly) {
				for (const id of dirty) if (id === null || divergesId(id)) roSet.add(id);
				dirty.clear();
			} else {
				for (const id of roSet) dirty.add(id);
				if (!edytor.attempts.busy) {
					for (const id of waiting) dirty.add(id);
					waiting.clear();
				}
				restore();
				clones();
				const list = [...dirty].filter((id) => flushed || id === null || !patched.has(id));
				for (const id of list) dirty.delete(id);
				if (flushed) (patched.clear(), rerendered.clear());
				for (const id of list) {
					if (id === null) {
						const hostNode: HTMLElement = edytor.node!;
						for (const c of rooted)
							if (c.parentNode === hostNode && !isAnchor(c) && !reg.has(c))
								(hostNode.removeChild(c), (wrote = true));
						rooted.clear();
					} else if (!patched.has(id)) work.push(...resolve(id, cells.get(id)));
				}
				roSet.clear();
				if (fresh) {
					fresh = false;
					void settle(work).then(edytor.projector.rendered);
				}
			}
			if (wrote) ((wrote = false), update());
			return work;
		} finally {
			if (take()) queueMicrotask(signal);
			passes--;
		}
	};

	const runPre = (unwritten?: boolean) =>
		untrack(() => {
			take();
			if (!edytor.readonly) (restore(), snapshot(unwritten));
			rendering = true;
		});

	const deps = () =>
		void [
			epoch,
			records,
			edytor.readonly,
			edytor.composition.phase,
			edytor.selection.value,
			edytor.suggestions.revision
		];

	const register = (
		node: Element,
		k: Kind,
		b: string,
		n?: string,
		o?: () => Owned,
		h?: Text | InlineBlock
	) => {
		const e: Entry = { k, b, n, o, h };
		reg.set(node, e);
		if (k === 'text') heal(node as HTMLElement, ownedOf(edytor, node, e)!);
		if (k === 'block') blocks.set(b, node);
		else if (k !== 'anchor' && k !== 'preview') getOr(contents, b, () => new Set()).add(node);
		return () => {
			if (reg.get(node)?.b !== b) return;
			reg.delete(node);
			if (blocks.get(b) === node) blocks.delete(b);
			contents.get(b)?.delete(node);
		};
	};

	return {
		get epoch() {
			return epoch;
		},
		get records() {
			return records;
		},
		attach(root: HTMLElement) {
			mo = new MutationObserver((recs) => (take(recs), signal()));
			for (const c of root.childNodes) rooted.add(c);
			rendering = false;
			mo.observe(root, { attributes: true, characterData: true, childList: true, subtree: true });
			return () => (mo?.disconnect(), clearTimeout(winTimer));
		},
		register,
		own: (node: HTMLElement, id?: string) => ({
			destroy: register(node, id ? 'preview' : 'anchor', id ?? '')
		}),
		update,
		patched(ids: Patched, before: Replaced) {
			for (const id of ids) {
				dirty.add(id);
				if (id !== null) patched.add(id);
			}
			for (const [id, cell] of before) {
				if (!rerendered.has(id)) rerendered.set(id, leavesOf(id));
				if (!bases.has(id)) bases.set(id, { t: textOf(cell), e: null });
			}
			runPre();
			epoch++;
		},
		signal,
		pending(): boolean {
			if (take()) signal();
			return dirty.size > 0 || removed.length > 0;
		},
		flush(): Promise<void> {
			take();
			return settle(pass(false));
		},
		pre() {
			deps();
			runPre(true);
		},
		post() {
			deps();
			untrack(() => {
				void pass(true);
				rendering = false;
			});
		},
		handleOf,
		blockOf(node: Node | null) {
			const id = node && owner(node);
			return id ? (edytor.idToBlock.get(id) ?? null) : null;
		}
	};
};
export type SurfaceObserver = ReturnType<typeof createSurfaceObserver>;

const shownMarks = (text: Text, at: number) => {
	const el = text.node;
	let off = 0;
	const node = el && textLeaves(el).find((l) => (off += l.data.replaceAll(ZWSP, '').length) > at);
	if (!node) return null;
	const names: string[] = [];
	for (let p = node.parentElement; p && p !== el; p = p.parentElement) {
		const n = p.getAttribute('data-edytor-mark');
		if (n) names.push(n);
	}
	return names.sort().join();
};

const modelMarks = (edytor: Edytor, text: Text, at: number) =>
	Object.keys(activeMarks(text.getMarksAtRange(at, at + 1)[0]?.marks))
		.filter((n) => rendersMark(edytor.marks, n))
		.sort()
		.join();

export const adopt = async (
	edytor: Edytor,
	text: Text,
	dom: string,
	domCaret?: number,
	prefer?: number
) => {
	if (!text.isInDocument) return;
	const { attempts, selection } = edytor;
	const serial = edytor.intentSerial;
	const attempt = attempts.on(text);
	const after = attempt?.expect?.kind === 'change' ? attempt.expect.after : null;
	const drifted = after !== null && dom !== after && attempts.drifting(text);
	const value = drifted ? after : dom;
	const caret = drifted ? undefined : domCaret;
	if (attempt) selection.select(attempt.target);
	const { startText, yStart } = selection.textRange();
	const grow = value.length - text.length;
	const back = attempt?.isCollapsed && INTENTS[attempt.inputType]?.dir === 'back';
	const ch = diffText(
		text.stringContent,
		value,
		attempt && startText === text ? yStart + (back ? grow : Math.max(0, grow)) : (prefer ?? caret)
	);
	if (!ch) return;
	const { at, remove, insert } = ch;
	if (startText !== text && (attempt || caret !== undefined))
		selection.select(selection.textValue(text, at));
	const replaced = remove ? text.getMarksAtRange(at, at + remove) : undefined;
	const removed = insert ? [] : replaced!;
	const marks = activeMarks(removed[0]?.marks);
	const same = removed.every((p) => jsonEquals(activeMarks(p.marks), marks));
	const shown = insert && shownMarks(text, at);
	edytor.dispatcher.run(
		attempt ? attempt.inputType || (insert ? 'insertText' : 'deleteContent') : 'foreignChange',
		() => {
			const [id, from] = [text.parent.id, text.segStart + at];
			const insMarks = replaced && marksForInsertion(text, at, { replaced });
			if (remove) edytor.deleteText(id, from, remove);
			if (insert) edytor.insertText(id, from, insert, insMarks);
		}
	);
	const adopted = text.isInDocument && text.stringContent === value;
	if (attempt) attempt.phase = adopted ? 'applied' : 'failed';
	if (!text.isInDocument) return;
	if (
		grow === value.length ||
		!adopted ||
		drifted ||
		(insert && shown !== modelMarks(edytor, text, at))
	)
		text.refreshFromModel();
	await tick();
	if (!adopted || edytor.intentSerial !== serial) return;
	const end = caret ?? (attempt ? at + insert.length : undefined);
	if (end !== undefined) selection.selectText(text, Math.min(end, text.length));
	if (same && Object.keys(marks).length && selection.textRange().startText === text)
		selection.stage(marks);
};
