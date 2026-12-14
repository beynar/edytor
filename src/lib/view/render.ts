import { entries, newMap, newSet } from '../utils/collections.js';
import {
	defaultTypeOf,
	edDoc,
	selectionOf,
	blockOf,
	blockPosition,
	childrenOf
} from '../core/access.js';
import { isAtomRun, isSpecialRole, spanBounds } from '../commands/text.js';
import { isEditableDef, isReadonly } from '../core/editor.js';
import { cleanMarks, eq, stringify, portsOf, runsText } from '../core/local.js';
import { blocksInRange, isBlocks, isCaret, orderedRange } from '../core/selection.js';
import type {
	BlockDecorator,
	BlockDef,
	BlockId,
	BlockRecord,
	ChangeReport,
	ContentRun,
	Editor,
	Marks
} from '../core/types.js';
import {
	isTextNode,
	contains,
	docOf,
	firstOf,
	parentOf,
	styleOf,
	textOfNode
} from '../utils/dom.js';
import {
	applyInlineDecorations,
	BEFORE_ATTR,
	collectBlockDecos,
	type FlatAttrs
} from './decorations.js';
import {
	ATOM_ATTR,
	BLOCK_ATTR,
	CARET_ANCHOR_ATTR,
	CHILDREN_ATTR,
	CONTENT_ATTR,
	edAttr,
	EMPTY_ATTR,
	ga,
	hasAttr,
	isBr,
	LTR_RE,
	MARK_ATTR,
	MARK_SLOT_ATTR,
	RTL_RE
} from './domSelection.js';

export const attr = (el: Element, k: string, v?: string | null) =>
	v == null ? el.removeAttribute(k) : el.setAttribute(k, v);
const reconcileKids = (parent: Node, nodes: Node[]) => {
	let cur = firstOf(parent);
	for (const el of nodes) {
		if (cur === el) cur = cur.nextSibling;
		else parent.insertBefore(el, cur);
	}
	for (let next; cur; cur = next) ((next = cur.nextSibling), cur.remove());
};
export const runAll = (fns?: (() => void)[]) => fns?.forEach((fn) => fn());
const dispose = (x?: { cleanups: (() => void)[] }) => runAll(x?.cleanups);
const rm = (el?: HTMLElement | null | false) => (el && el.remove(), null);
const setCe = (el: HTMLElement, on?: boolean) => {
	const v = `${!!on}`;
	if (el.contentEditable !== v) el.contentEditable = v;
};
const valOf = <T, A>(v: T | ((a: A) => T) | undefined, a: A, self?: unknown): T | undefined =>
	typeof v === 'function' ? (v as (a: A) => T).call(self, a) : v;
const onMount = <C, U>(
	def: {
		mount?: (
			el: HTMLElement,
			ctx: C
		) => (() => void) | { update?: (a: U) => void; destroy?: () => void } | void;
	},
	el: HTMLElement,
	ctx: C,
	cleanups: (() => void)[]
): ((a: U) => void) | undefined => {
	const res = def.mount!(el, ctx);
	if (typeof res === 'function') cleanups.push(res);
	else if (res) {
		if (res.destroy) cleanups.push(() => res.destroy!());
		return res.update && ((a: U) => res.update!(a));
	}
};
const PH = 'data-placeholder';
const SPAN = 'span';

export const applyAttrs = (el: Element, attrs?: Record<string, string | null | undefined>) => {
	for (const k in attrs) attr(el, k, attrs[k]);
};
export const domEl = <K extends keyof HTMLElementTagNameMap>(
	doc: Document,
	tag: K,
	attrs?: Record<string, string | null | undefined>,
	text?: string
): HTMLElementTagNameMap[K] => {
	const el = doc.createElement(tag);
	applyAttrs(el, attrs);
	if (text != null) el.textContent = text;
	return el;
};

type AtomRun = Extract<ContentRun, { atom: true }>;
type TextRun = Extract<ContentRun, { text: string }>;

type RunSlot = {
	el: HTMLElement | Text;
	key: string;
	len: number;
	repair: (run: ContentRun) => unknown;
	deco?: (() => void)[];
	cleanups: (() => void)[];
};

type BlockView = {
	el: HTMLElement;
	contentEl: HTMLElement;
	runSlots: RunSlot[];
	decorated?: boolean;
	deco?: (() => void)[];
	cleanups: (() => void)[];
	kids: (hasKids: boolean) => HTMLElement | null | false | undefined;
	sync: (block: BlockRecord, roOnly?: boolean) => boolean;
};

const resolveTag = (def: BlockDef | undefined, block: BlockRecord): string =>
	valOf(def?.tag, block, def) ?? 'p';

const markEntries = (marks?: Marks): [string, unknown][] =>
	entries(cleanMarks(marks) ?? {}).sort(([a], [b]) => (a < b ? 1 : -1));

const syncDecoAttrs = (
	target: { el: HTMLElement | Text; deco?: (() => void)[] },
	next: FlatAttrs | undefined
): void => {
	const el = target.el as HTMLElement,
		cl = el.classList,
		undo: (() => void)[] = (runAll(target.deco), (target.deco = []));
	for (const k in next) {
		const v = next[k];
		if (v == null) continue;
		if (k === 'class') {
			for (const t of v.split(/\s+/))
				if (t && !cl.contains(t)) (cl.add(t), undo.push(() => cl.remove(t)));
		} else (attr(el, k, v), undo.push(() => attr(el, k)));
	}
};

const diffAttr = (
	prev: Set<HTMLElement>,
	items: Iterable<HTMLElement>,
	name: string
): Set<HTMLElement> => {
	const next = newSet(items);
	for (const el of next) prev.delete(el) || attr(el, name, 'true');
	for (const el of prev) attr(el, name);
	return next;
};

/**
 * Synchronous, incremental imperative DOM renderer (0 KB Svelte):
 * renders blocks, marks, atoms, and framework islands in place without breaking IME.
 */
export const createRenderer = (editor: Editor, host: HTMLElement) => {
	const d = edDoc(editor),
		{ blocks, marks, atoms } = editor,
		views = newMap<BlockId, BlockView>(),
		viewOf = (id: BlockId) => views.get(id),
		IM = 'inputmode',
		doc = docOf(host);
	let placeholderEl: HTMLElement | null | undefined, hidIm: boolean | undefined;

	const mk = (tag: string, attrs?: Record<string, string | null | undefined>, text?: string) =>
		domEl(doc, tag as keyof HTMLElementTagNameMap, attrs, text);

	const createRunSlot = (
		run: ContentRun,
		blockId: BlockId,
		key: string,
		contentEl: HTMLElement
	): RunSlot => {
		const cleanups: (() => void)[] = [];
		let el: HTMLElement | Text,
			len = 1,
			repair: (r: ContentRun) => unknown;
		if (isAtomRun(run)) {
			const { id, type } = run,
				def = atoms.get(type),
				atomEl = (el = mk(def?.tag ?? SPAN, {
					[ATOM_ATTR]: id,
					[edAttr('atom-type')]: type,
					class: def?.class
				})),
				setLabel = (r: AtomRun) => (atomEl.textContent = `${r.data?.label ?? type}`),
				upd = def?.mount
					? onMount(def, atomEl, { atom: run, blockId, editor }, cleanups)
					: (setLabel(run), setLabel);
			let prevData = run.data;
			setCe(atomEl);
			repair = (r) => {
				const next = (r as AtomRun).data;
				return eq(prevData, next) || (upd && (upd(r as AtomRun), (prevData = next), true));
			};
		} else {
			const pinned = parentOf(caretAnchorEl) === contentEl && firstOf(caretAnchorEl),
				txt = run.text,
				textNode = isTextNode(pinned as Node) ? (pinned as Text) : doc.createTextNode(txt);
			if (pinned) (clearAnchor(), (textNode.data = txt));
			const dc = { style: 'display:contents' };
			let textHost: HTMLElement | undefined, isIsland: boolean | undefined;
			el = textNode;
			for (const [name, value] of markEntries(run.marks)) {
				const isDeco = name === '~d',
					def = isDeco ? null : (marks.get(name) ?? marks.get(name.split(':')[0]!)),
					hasMount = def?.mount,
					mEl = mk(
						(!hasMount && def?.tag) || SPAN,
						isDeco
							? { [edAttr('deco')]: '', ...(value as FlatAttrs) }
							: {
									[MARK_ATTR]: name,
									...(hasMount ? dc : { class: def?.class, ...def?.attrs?.(value) })
								}
					),
					innerHost = hasMount ? mk(SPAN, { [MARK_SLOT_ATTR]: '', ...dc }) : mEl;
				innerHost.append(el);
				if (hasMount) (onMount(def, mEl, { value, slot: innerHost }, cleanups), (isIsland = true));
				textHost ??= innerHost;
				el = mEl;
			}
			len = txt.length;
			repair = (r) => {
				const t = (r as TextRun).text;
				slot.len = t.length;
				if (textNode.data !== t) textNode.data = t;
				return (
					!textHost ||
					(contains(el, textHost) &&
						(reconcileKids(textHost, [textNode]),
						isIsland || el === textHost || textOfNode(el) === t))
				);
			};
		}
		const slot: RunSlot = { el, key, len, cleanups, repair };
		return slot;
	};

	const makeChildrenEl = () => mk('div', { [CHILDREN_ATTR]: '' }),
		hasGhost = (bv?: BlockView) => !!bv && hasAttr(bv.contentEl, BEFORE_ATTR);

	const buildBlockView = (block: BlockRecord): BlockView => {
		const { id, type } = block,
			def = blocks.get(type),
			role = def?.role,
			tag = resolveTag(def, block),
			editable = isEditableDef(def),
			el = mk('div', { id: `block-${id}`, [BLOCK_ATTR]: id, [edAttr('type')]: type }),
			contentEl = mk(tag, { [CONTENT_ATTR]: '', class: def?.class }),
			syncCap = () => role?.void && def!.hasCaption && setCe(contentEl, !isReadonly(editor)),
			syncAttrs = (b: BlockRecord) => (
				applyAttrs(el, def?.blockAttrs?.(b)),
				applyAttrs(contentEl, def?.attrs?.(b))
			);
		if (role?.void) (setCe(el), syncCap());
		if (editable) contentEl.style.whiteSpace = 'pre-wrap';
		syncAttrs(block);

		const hasMount = def?.mount,
			isCont = role?.container,
			lazy = !hasMount && !isSpecialRole(role),
			cleanups: (() => void)[] = [];
		let childrenEl: HTMLElement | null | false | undefined =
			(hasMount || isCont) && makeChildrenEl();

		const syncBody = (b: BlockRecord) => {
			const dec = collectBlockDecos(
				b,
				portsOf(editor).decos as ReadonlySet<BlockDecorator> | undefined
			);
			syncDecoAttrs(bv, dec?.[1]);
			if (!editable) return;
			const decRuns = def?.decorateRuns?.(b),
				baseRuns = decRuns ?? b.runs,
				merged = (dec?.[0]?.[0] && applyInlineDecorations(baseRuns, dec[0])) as
					| ReturnType<typeof applyInlineDecorations>
					| undefined,
				runs = merged ? merged[0] : baseRuns;
			bv.decorated = !!(decRuns || merged);
			attr(contentEl, BEFORE_ATTR, merged?.[2]);

			const pool = newMap<string, RunSlot[]>();
			for (const s of bv.runSlots.reverse()) pool.get(s.key)?.push(s) ?? pool.set(s.key, [s]);
			const nextSlots = (bv.runSlots = runs.map((r, i) => {
				const k = isAtomRun(r) ? `a:${r.id}:${r.type}` : `t:${stringify(markEntries(r.marks))}`,
					prev = pool.get(k)?.pop(),
					slot = prev?.repair(r) ? prev : (dispose(prev), createRunSlot(r, id, k, contentEl));
				if (isAtomRun(r)) syncDecoAttrs(slot, merged?.[1]?.get(i));
				return slot;
			}));
			pool.forEach((q) => q.forEach(dispose));

			const empty = !(nextSlots[0] as RunSlot | undefined),
				txt = runsText(runs),
				els: Node[] = nextSlots.map((s) => s.el);
			if (empty || txt.endsWith('\n')) {
				const trBr = edAttr('trailing-br'),
					last = contentEl.lastChild as HTMLElement | null;
				els.push(
					isBr(last) && last!.attributes.length === +!empty && (empty || ga(last, trBr) === 'true')
						? last!
						: mk('br', empty ? undefined : { [trBr]: 'true' })
				);
			}
			reconcileKids(contentEl, els);

			const RTL = 'rtl',
				pos = empty && blockPosition(d, id),
				at = (re: RegExp) => txt.search(re) + 1 || Infinity,
				ri = at(RTL_RE),
				li = at(LTR_RE);
			attr(
				el,
				'dir',
				(
					empty
						? ga(
								viewOf(
									(pos &&
										pos.index &&
										childrenOf(d, pos.parent)[pos.index - 1]) as unknown as BlockId
								)?.el,
								'dir'
							) === RTL
						: ri < li
				)
					? RTL
					: li < ri && styleOf(host)?.direction === RTL
						? 'ltr'
						: null
			);
		};

		const upd = hasMount
				? onMount(
						def!,
						el,
						{
							block,
							editor,
							contentSlot: contentEl,
							childrenSlot: childrenEl as HTMLElement
						},
						cleanups
					)
				: el.append(isCont ? (childrenEl as HTMLElement) : contentEl),
			bv: BlockView = {
				el,
				contentEl,
				runSlots: [],
				cleanups,
				kids: (hasKids) =>
					lazy
						? (childrenEl = hasKids
								? childrenEl || el.appendChild(makeChildrenEl())
								: rm(childrenEl))
						: childrenEl,
				sync: (b, roOnly) => {
					if (!roOnly) {
						if (b.type !== type || resolveTag(def, b) !== tag) return false;
						if (editable && !hasMount && !contains(el, contentEl))
							reconcileKids(el, childrenEl ? [contentEl, childrenEl] : [contentEl]);
						syncAttrs(b);
						syncBody(b);
					}
					syncCap();
					upd?.(b);
					return true;
				}
			};
		syncBody(block);
		views.set(id, bv);
		return bv;
	};

	let prevSelected = newSet<HTMLElement>(),
		prevAtomEls = newSet<HTMLElement>(),
		prevPh: HTMLElement | null | false | undefined;

	const destroyBlockView = (id: BlockId) => {
		const bv = viewOf(id);
		if (!bv) return;
		bv.runSlots.forEach(dispose);
		dispose(bv);
		rm(bv.el);
		views.delete(id);
	};

	const clearViews = () => (views.forEach((_, id) => destroyBlockView(id)), (prevPh = null));

	const syncChildren = (parent: BlockId | null, deep?: boolean) => {
		const kids = childrenOf(d, parent);
		if (!parent && !kids[0]) {
			clearViews();
			if (!placeholderEl)
				(placeholderEl = mk('p', { [EMPTY_ATTR]: '', [PH]: editor.placeholder || null })).append(
					mk('br')
				);
			return reconcileKids(host, [placeholderEl]);
		}
		const container = parent
			? viewOf(parent)?.kids(!!kids[0])
			: ((placeholderEl = rm(placeholderEl)), host);
		if (!container) return;
		reconcileKids(
			container,
			kids.flatMap((cid) => {
				const b = blockOf(d, cid);
				return (viewOf(cid) ?? (b && buildBlockView(b)))?.el ?? [];
			})
		);
		if (deep) for (const cid of kids) syncChildren(cid, true);
	};

	let lastReadonly: boolean | undefined;
	const syncReadonly = () => {
		const cur = isReadonly(editor);
		setCe(host, !cur);
		attr(host, 'aria-readonly', `${cur}`);
		if (lastReadonly === !cur) {
			for (const [id, bv] of views) {
				const block = blockOf(d, id);
				if (block) bv.sync(block, true);
			}
			syncSelectionDecorations();
		}
		lastReadonly = cur;
	};

	const syncSelectionDecorations = () => {
		const sel = selectionOf(editor),
			blkSel = isBlocks(sel);
		prevSelected = diffAttr(
			prevSelected,
			blkSel ? sel.ids.flatMap((id) => viewOf(id)?.el ?? []) : [],
			edAttr('selected')
		);
		if (blkSel ? !hidIm && !hasAttr(host, IM) : hidIm)
			((hidIm = !hidIm), attr(host, IM, hidIm ? 'none' : null));

		const cId = isCaret(sel) && sel.anchor.block,
			tBv = cId && viewOf(cId),
			tBlk = tBv && !hasGhost(tBv) && !isReadonly(editor) && blockOf(d, cId),
			tDef = (tBlk && blocks.get(tBlk.type)) as BlockDef | undefined,
			rawPh =
				tBlk &&
				!isSpecialRole(tDef?.role) &&
				!tBlk.runs[0] &&
				((tBlk.type === defaultTypeOf(editor) && editor.placeholder) ||
					valOf(tDef?.placeholder, tBlk, tDef)),
			nextPh = (rawPh && tBv!.contentEl) as HTMLElement | false | undefined;
		if (prevPh && prevPh !== nextPh) attr(prevPh, PH);
		if (nextPh) attr(nextPh, PH, rawPh as string);
		prevPh = nextPh;

		const range = !cId && orderedRange(d, sel),
			nextAtoms: HTMLElement[] = [];
		if (range)
			for (const id of blocksInRange(d, range.start, range.end)) {
				const [from, to] = spanBounds(range, id, 1e9);
				let off = 0;
				for (const slot of viewOf(id)?.runSlots ?? []) {
					if (slot.key[0] === 'a' && off >= from && off < to)
						nextAtoms.push(slot.el as HTMLElement);
					off += slot.len;
				}
			}
		prevAtomEls = diffAttr(prevAtomEls, nextAtoms, 'data-selected');
	};

	let caretAnchorEl: HTMLElement | null | undefined;
	const clearAnchor = (): void => {
		caretAnchorEl = rm(caretAnchorEl);
	};

	const syncParents = (
		ids: Iterable<BlockId>,
		base?: Iterable<BlockId | null>,
		skip?: BlockId | null
	) => {
		const sync = newSet<BlockId | null>(base);
		for (const id of ids) {
			const block = id !== skip && blockOf(d, id);
			if (block && !viewOf(id)?.sync(block)) {
				destroyBlockView(id);
				buildBlockView(block);
				sync.add(block.parent).add(id);
			}
		}
		for (const p of sync) syncChildren(p);
	};

	return {
		renderAll: () => (syncReadonly(), syncChildren(null, true), syncSelectionDecorations()),
		patch: (change: ChangeReport, skipBlock?: BlockId | null) => {
			syncReadonly();
			change.removed.forEach(destroyBlockView);
			syncParents(change.dirty, change.orderChanged, skipBlock);
			syncSelectionDecorations();
		},
		reconcileBlock: (id: BlockId) => {
			const g = hasGhost(viewOf(id));
			syncParents([id]);
			if (hasGhost(viewOf(id)) !== g) syncSelectionDecorations();
		},
		isDecorated: (id: BlockId) => !!viewOf(id)?.decorated,
		syncSelectionDecorations,
		syncReadonly,
		caretAnchor: {
			clear: clearAnchor,
			place: (parent: Node, before: Node | null) =>
				firstOf(
					(caretAnchorEl =
						(clearAnchor(),
						parent.insertBefore(mk(SPAN, { [CARET_ANCHOR_ATTR]: 'true' }, '\u200B'), before)))
				) as Text
		} as { clear(): void; place(parent: Node, before: Node | null): Text },
		contentOf: (id: BlockId) => viewOf(id)?.contentEl,
		blockOf: (id: BlockId) => viewOf(id)?.el,
		destroy: () => {
			clearViews();
			if (hidIm) (attr(host, IM), (hidIm = false));
			placeholderEl = rm(placeholderEl);
		}
	};
};
