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
import { diverges, heal, ownText, ownedOf, type Kind, type Owned } from './attributes.js';
import { getTextContentOffsetAtPoint, textLeaves } from '../events/domTextOffset.js';
import { FILLER, rendersMark, type Cell, type Patched, type Replaced } from './cells.js';
import { getOr } from '../utils.js';

/**
 * What a text divergence asks for: adopted (`attempt`: claimed by the
 * browser-owned attempt on its host), the cell restored, or compared again
 * once a model-owned attempt's window closed.
 */
type Verdict = 'adopt' | 'attempt' | 'invert' | 'defer';
/** Where an adopted edit lands: the block and offset its anchor resolves to now. */
type Place = { block: string; at: number; remove: number; insert: string };
/**
 * A registered element; `owned`: the attributes its render owns (a block's,
 * `Block.svelte`); `handle`: the text or atom it renders (the one node → handle map).
 */
type Entry = {
	kind: Kind;
	block: string;
	name?: string;
	owned?: () => Owned;
	handle?: Text | InlineBlock;
};
/** A content's last rendered text, and the browser edit seen on it while the model equalled it. */
type Base = { text: string; edit: { dom: string; anchor: DocAnchor | null } | null };
/**
 * A record that removed registered elements or the render's anchors: what it
 * removed and added, and where; `foreign`: the editor did not write it (taken
 * outside its own writes, `#own`).
 */
type Removal = {
	parent: Node;
	nodes: Node[];
	added: Node[];
	next: Node | null;
	prev: Node | null;
	foreign: boolean;
};
type Replacement = { nodes: Node[]; value: string; caret: number | undefined };

/** The empty filler (and the trailing newline's marker). */
const ZWSP = '\u200B';
const ATOM = '\uFFFC';
const IDENTITY_ATTRS = [
	'data-edytor-id',
	'data-edytor-text',
	'data-edytor-block',
	'data-edytor-inline-block',
	'data-edytor-mark'
];
const IDENTITY = IDENTITY_ATTRS.map((n) => `[${n}]`).join(',');
/** View-only content the core renders in the host: an `end` ghost text, a block suggestion's preview. */
const SUGGESTION = '[data-edytor-text-suggestion],[data-edytor-suggestion]';
/** The rest a live composition merged into its host, rendered after it (`pin.rest`). */
const REST = '[data-edytor-composition-rest]';

/** The text a cell renders: characters, an atom one unit, fillers stripped. */
const textOf = (cell: Cell) => ownText(cell.runs, ATOM).replaceAll(ZWSP, '');
/** Svelte's anchors: comments and empty text nodes are never input and never removed. */
const isAnchor = (node: Node) => node.nodeType === 8 || (node.nodeType === 3 && !node.nodeValue);

/**
 * What the browser shows for `text`: its element's text nodes in order (WebKit's
 * converted-space wrappers read as plain spaces), the empty filler and the
 * trailing-newline marker stripped.
 */
export const readDomText = (text: Text) => {
	let value = '';
	for (const leaf of text.node ? textLeaves(text.node) : [])
		value += leaf.parentElement?.closest('span.Apple-converted-space')
			? leaf.data.replaceAll('\u00A0', ' ')
			: leaf.data;
	return text.isEmpty
		? value.replaceAll(ZWSP, '')
		: text.endsWithNewline && value.endsWith(ZWSP)
			? value.slice(0, -1)
			: value;
};

export const getCollapsedDomTextSelection = (edytor: Edytor) => {
	const sel = getDomSelectionSnapshot(edytor.node);
	const node = sel?.isCollapsed ? sel.anchorNode : null;
	const text = node && edytor.node?.contains(node) ? edytor.selection.getTextOfNode(node) : null;
	return text?.node ? { text, offset: domOffsetIn(text, node!, sel!.anchorOffset) } : null;
};

/** A native line break (a diff inserting only newlines at `at`) runs as the key's occurrence. */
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

/** The collapsed DOM caret's text offset inside `nodes` (a replacement's), if it is there. */
const caretIn = (nodes: Node[]) => {
	const sel = nodes[0]!.ownerDocument?.getSelection();
	let offset = 0;
	if (sel?.isCollapsed)
		for (const n of nodes) {
			if (n.contains(sel.anchorNode))
				return offset + getTextContentOffsetAtPoint(n, sel.anchorNode!, sel.anchorOffset);
			offset += n.textContent!.length;
		}
};

export const createSurfaceObserver = (edytor: Edytor) => {
	let epoch = $state(0);
	let records = $state(0);
	let mo: MutationObserver | null = null;
	const registry = new Map<Node, Entry>();
	const contents = new Map<string, Set<Element>>();
	const blocks = new Map<string, Element>();
	const dirty = new Set<string | null>();
	const attributes = new Set<MutationRecord>();
	const added = new Set<Node>();
	const rooted = new Set<Node>();
	const removed: Removal[] = [];
	const replaced = new Map<Node, Replacement>();
	const replacements = new Map<Node, Replacement>();
	const patched = new Set<string>();
	const rerendered = new Map<string, Node[]>();
	const bases = new Map<string, Base>();
	const snapshots = new Map<string, Place | Verdict>();
	const waiting = new Set<string>();
	const readonlySet = new Set<string | null>();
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
			const entry = registry.get(at);
			if (entry) return entry;
		}
	};
	const owner = (node: Node): string | null | undefined => {
		const e = near(node);
		return e && (e.kind === 'preview' ? undefined : e.kind === 'anchor' ? null : e.block);
	};
	const handleOf = <K extends 'text' | 'atom'>(el: Node | null | undefined, kind: K) => {
		const e = el && registry.get(el);
		return (e?.kind === kind ? e.handle : null) as (K extends 'text' ? Text : InlineBlock) | null;
	};
	const holds = (node: Node) =>
		registry.has(node) ||
		(node instanceof Element && [...node.querySelectorAll('*')].some((c) => registry.has(c)));
	const elements = (id: string) => [...(contents.get(id) ?? [])];
	const leavesOf = (id: string): Node[] => elements(id).flatMap(textLeaves);
	const texts = (id: string): Text[] => elements(id).flatMap((el) => handleOf(el, 'text') ?? []);

	const read = (id: string): { text: string; broken: boolean } | null => {
		const els = elements(id);
		if (!els.length) return null;
		els.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
		const h = blocks.get(id);
		let text = '';
		let broken = !!h && !h.isConnected;
		for (const el of els) {
			const e = registry.get(el);
			if (e?.kind === 'mark') continue;
			broken ||= !el.isConnected || (!!h && !h.contains(el));
			if (e?.kind === 'atom') text += ATOM;
			else if (e?.kind === 'text') text += readDomText(e.handle as Text).replaceAll(ZWSP, '');
		}
		return { text, broken };
	};

	const seen = (id: string) => {
		const cell = edytor.cells?.get(id);
		if (!cell || patched.has(id)) return;
		const text = textOf(cell);
		let base = bases.get(id);
		if (base?.text !== text) bases.set(id, (base = { text, edit: null }));
		const dom = read(id)?.text;
		if (dom === undefined || dom === text || base.edit?.dom === dom) return;
		const at = diffText(text, dom)!.at;
		base.edit = {
			dom,
			anchor: edytor.facade.anchorAt(id, at, at < text.length ? 'right' : 'left')
		};
	};

	const intake = (record: MutationRecord, own: boolean) => {
		fresh = true;
		const id = owner(record.target);
		if (id === undefined) return;
		dirty.add(id);
		if (id) seen(id);
		const { type, target: parent, nextSibling: next, previousSibling: prev } = record;
		if (type === 'attributes') attributes.add(record);
		if (type !== 'childList') return;
		const add = [...record.addedNodes];
		for (const n of add) {
			added.add(n);
			if (parent === edytor.node) rooted.add(n);
		}
		const nodes = [...record.removedNodes];
		if (!nodes.some((n) => isAnchor(n) || holds(n))) return;
		removed.push({ parent, nodes, added: add, next, prev, foreign: !own });
		const value = add.map((n) => n.textContent).join('');
		if (
			nodes.length === 1 &&
			registry.get(nodes[0]!)?.kind === 'text' &&
			value &&
			!add.some((n) => holds(n) || n.nodeName === 'BR')
		)
			replaced.set(nodes[0]!, { nodes: add, value, caret: caretIn(add) });
	};

	const take = (recs = mo?.takeRecords() ?? []) => {
		const own = rendering || passes > 0;
		for (const r of recs) intake(r, own);
		return recs.length > 0;
	};

	const restore = () => {
		const root = edytor.node;
		const list = removed.splice(0).reverse();
		const held = ({ parent, nodes }: Removal) =>
			nodes.some((n) => n.parentNode !== parent && holds(n));
		const lost = ({ parent, nodes, next, prev, foreign }: Removal) =>
			foreign &&
			nodes.every((n) => isAnchor(n) && !n.isConnected) &&
			(next?.parentNode === parent || prev?.parentNode === parent);
		const parents = new Set(list.filter(held).map((r) => r.parent));
		const crossed = list.some(
			(r) =>
				lost(r) &&
				(r.parent === root ||
					[...r.parent.childNodes].some((c) => registry.get(c)?.kind === 'block'))
		);
		for (const r of list) {
			const { parent, nodes, added: add, next, prev } = r;
			if (!root?.contains(parent)) continue;
			if (!held(r) && !(parents.has(parent) && nodes.every(isAnchor)) && !(crossed && lost(r)))
				continue;
			const n = near(parent);
			if (n?.kind === 'text' && edytor.attempts.on(n.handle as Text)) continue;
			for (const a of add) if (a.parentNode === parent && !holds(a)) parent.removeChild(a);
			const before =
				next?.parentNode === parent ? next : prev?.parentNode === parent ? prev.nextSibling : null;
			for (const node of nodes) {
				if (node.parentNode !== parent) parent.insertBefore(node, before);
				const rep = replaced.get(node);
				if (rep) replacements.set(node, rep);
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
			if (!rd || !cell || rd.text === base.text || rd.text === textOf(cell)) continue;
			const dom = rd.text;
			const v = divergence(id);
			if (v !== 'adopt') {
				snapshots.set(id, v === 'defer' ? 'invert' : v);
				continue;
			}
			const change = diffText(base.text, dom)!;
			const to =
				base.edit?.dom === dom && base.edit.anchor && edytor.facade.resolveAnchor(base.edit.anchor);
			const model = !to && diffText(base.text, textOf(cell));
			const at = to
				? to.offset
				: change.at +
					(model && model.at + model.remove <= change.at ? model.insert.length - model.remove : 0);
			snapshots.set(id, { ...change, block: to ? to.blockId : id, at });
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
			for (const [i, delta] of shown.entries()) {
				const node = nodes[i] as Element;
				let leaf = node as unknown as CharacterData;
				const chain = delta.marks.map(([n]) => n).filter((n) => rendersMark(edytor.marks, n));
				if (chain.length) {
					if (!registry.has(node)) return true;
					const mks = [node, ...node.querySelectorAll('[data-edytor-mark]')]
						.map((e) => registry.get(e)?.name)
						.filter(Boolean);
					const leaves = textLeaves(node).filter((l) => l.data);
					if (mks.join() !== chain.join() || leaves.length !== 1) return true;
					leaf = leaves[0]!;
				} else if (node.nodeName === 'BR' && shown === FILLER) continue;
				else if (node.nodeType !== 3) return true;
				if (leaf.data !== delta.text) writes.push([leaf, delta.text]);
			}
		}
		if (write) for (const [leaf, val] of writes) leaf.data = val;
		return false;
	};

	const invert = (id: string) => {
		if (id === liveId()) return;
		if (shape(id, true)) edytor.cells?.remount(id);
		else update();
	};

	const divergesId = (id: string, dom = id !== host && read(id)) => {
		const cell = edytor.cells?.get(id);
		return !!(cell && dom && (dom.broken || dom.text !== textOf(cell) || shape(id)));
	};

	const counted = () => {
		wrote = true;
		if (++heals === 1)
			winTimer = setTimeout(() => {
				heals = 0;
				if (attributes.size) signal();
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
		for (const rec of attributes) {
			const el = rec.target;
			if (!(el instanceof HTMLElement) || !el.isConnected) {
				attributes.delete(rec);
				continue;
			}
			const entry = registry.get(el);
			const own = owner(el);
			if (own && own === host) continue;
			if (heals > 100) break;
			attributes.delete(rec);
			const name = rec.attributeName!;
			const table = ownedOf(edytor, el, entry);
			if (entry?.kind === 'mark') {
				if (table && own && diverges(el, table)) edytor.cells?.remount(own);
			} else if (table) {
				if (heal(el, table)) {
					counted();
					if (el === edytor.node) refocus();
				}
			} else if (
				IDENTITY_ATTRS.includes(name) &&
				el.hasAttribute(name) &&
				!el.closest(SUGGESTION)
			) {
				el.removeAttribute(name);
				counted();
			}
		}
	};

	const inRun = (node: Node) => {
		const side = (step: 'previousSibling' | 'nextSibling') => {
			for (let at = node[step]; at; at = at[step]) {
				const e = registry.get(at);
				if (e) return e.kind === 'text' || e.kind === 'atom' ? e.block : null;
			}
			return null;
		};
		const before = side('previousSibling');
		return before !== null && before === side('nextSibling');
	};

	const clones = () => {
		const root = edytor.node!;
		for (const node of added) {
			if (!root.contains(node) || isAnchor(node) || holds(node)) continue;
			if (node instanceof Element && node.matches(REST)) continue;
			const clone =
				node instanceof Element &&
				[node, ...node.querySelectorAll(IDENTITY)].some(
					(el) =>
						el.matches(IDENTITY) &&
						!registry.has(el) &&
						!el.closest(SUGGESTION) &&
						(el.hasAttribute('data-edytor') ||
							IDENTITY_ATTRS.some(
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
		let broken = shape(id);
		const caret = getCollapsedDomTextSelection(edytor);
		const work: Promise<unknown>[] = [];
		for (const t of texts(id)) {
			const rep = replacements.get(t.node!);
			replacements.delete(t.node!);
			const dom = rep ? rep.value : readDomText(t);
			if (dom === t.stringContent) continue;
			broken ||= !!rep;
			const line = diffText(t.stringContent, dom);
			work.push(
				line && !line.remove && /^[\r\n]+$/.test(line.insert)
					? lineBreak(edytor, t, dom, line.at)
					: adopt(edytor, t, dom, rep ? rep.caret : caret?.text === t ? caret.offset : undefined)
			);
		}
		if (broken) invert(id);
		return work;
	};

	const resolve = (id: string, cell: Cell | undefined): Promise<unknown>[] => {
		const snap = snapshots.get(id);
		snapshots.delete(id);
		if (!cell) bases.delete(id);
		const dom = cell && id !== host && read(id);
		if (!dom) return [];
		bases.set(id, { text: dom.text, edit: null });
		if (snap) {
			dirty.add(id);
			if (typeof snap === 'object') {
				const t = texts(snap.block).find(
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
		const hasRep = texts(id).some((t) => replacements.has(t.node!));
		if (dom.broken || readonlySet.has(id) || (dom.text === textOf(cell) && !hasRep)) {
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
				for (const id of dirty) if (id === null || divergesId(id)) readonlySet.add(id);
				dirty.clear();
			} else {
				for (const id of readonlySet) dirty.add(id);
				if (!edytor.attempts.busy) {
					for (const id of waiting) dirty.add(id);
					waiting.clear();
				}
				restore();
				clones();
				const list = [...dirty].filter((id) => flushed || id === null || !patched.has(id));
				for (const id of list) dirty.delete(id);
				if (flushed) {
					patched.clear();
					rerendered.clear();
				}
				for (const id of list) {
					if (id === null) {
						const root = edytor.node!;
						for (const child of rooted)
							if (child.parentNode === root && !isAnchor(child) && !registry.has(child)) {
								root.removeChild(child);
								wrote = true;
							}
						rooted.clear();
					} else if (!patched.has(id)) work.push(...resolve(id, cells.get(id)));
				}
				readonlySet.clear();
				if (fresh) {
					fresh = false;
					void settle(work).then(edytor.projector.rendered);
				}
			}
			if (wrote) {
				wrote = false;
				update();
			}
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
		kind: Kind,
		block: string,
		name?: string,
		owned?: () => Owned,
		handle?: Text | InlineBlock
	) => {
		const entry = { kind, block, name, owned, handle };
		registry.set(node, entry);
		if (kind === 'text') heal(node as HTMLElement, ownedOf(edytor, node, entry)!);
		if (kind === 'block') blocks.set(block, node);
		else if (kind !== 'anchor' && kind !== 'preview')
			getOr(contents, block, () => new Set()).add(node);
		return () => {
			if (registry.get(node)?.block !== block) return;
			registry.delete(node);
			if (blocks.get(block) === node) blocks.delete(block);
			contents.get(block)?.delete(node);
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
			mo = new MutationObserver((recs) => {
				take(recs);
				signal();
			});
			for (const child of root.childNodes) rooted.add(child);
			rendering = false;
			mo.observe(root, { attributes: true, characterData: true, childList: true, subtree: true });
			return () => {
				mo?.disconnect();
				clearTimeout(winTimer);
			};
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
				if (!bases.has(id)) bases.set(id, { text: textOf(cell), edit: null });
			}
			runPre();
			epoch++;
		},
		signal,
		pending() {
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

/** The rendered marks (a tag or a snippet) the browser shows at `at` of `text`: the element chain of its node there. */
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

/** The rendered marks the model gives the character at `at` of `text`. */
const modelMarks = (edytor: Edytor, text: Text, at: number) =>
	Object.keys(activeMarks(text.getMarksAtRange(at, at + 1)[0]?.marks))
		.filter((n) => rendersMark(edytor.marks, n))
		.sort()
		.join();

/**
 * Adopt what the browser made of `text` — the only adopter: one
 * user command through the dispatcher (hooks, undo policy — a change no input
 * occurrence owns is its own undo step —, marks for insertion), placed by the
 * prefix/suffix diff that prefers the owning attempt's target (else `prefer`,
 * else the DOM caret). A browser-owned attempt expecting this host owns the
 * change: its anchored target is the command's selection (history's
 * `before`), and its expected text wins over a model-owned attempt's drift on
 * the host. A vetoed or replaced change re-renders the text from the model.
 * The caret lands where the browser put it (`domCaret`), else, for an
 * attempt, where the change ends — unless a gesture came since.
 */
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
	const change = diffText(
		text.stringContent,
		value,
		attempt && startText === text ? yStart + (back ? grow : Math.max(0, grow)) : (prefer ?? caret)
	);
	if (!change) return;
	const { at, remove, insert } = change;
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
	if (same && Object.keys(marks).length > 0 && selection.textRange().startText === text)
		selection.stage(marks);
};
