import { isEditableDef } from '../core/editor.js';
import { portsOf, runsText } from '../core/local.js';
import { blocksInRange, isBlocks, isCollapsed, isRange, orderedRange } from '../core/selection.js';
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
import { styleOf } from '../utils/dom.js';
import {
	applyInlineDecorations,
	BEFORE_ATTR,
	collectBlockDecos,
	type DecoAttrState,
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
	LTR_RE,
	RTL_RE
} from './domSelection.js';

export const attr = (el: Element, k: string, v?: string | null) =>
	v == null ? el.removeAttribute(k) : el.setAttribute(k, v);
export const applyAttrs = (el: Element, attrs?: Record<string, string | null | undefined>) => {
	for (const [k, v] of Object.entries(attrs ?? {})) attr(el, k, v);
};
export const domEl = <K extends keyof HTMLElementTagNameMap>(
	doc: Document,
	tag: K,
	attrs?: Record<string, string | null | undefined>,
	text?: string
): HTMLElementTagNameMap[K] => {
	const el = doc.createElement(tag);
	if (attrs) applyAttrs(el, attrs);
	if (text !== undefined) el.textContent = text;
	return el;
};

type RunSlot = {
	el: HTMLElement | Text;
	key: string;
	len: number;
	textNode?: Text;
	textHost?: HTMLElement;
	isIsland?: boolean;
	atomUpdate?: (atom: Extract<ContentRun, { atom: true }>) => void;
	atomDataKey?: string;
	decoState?: DecoAttrState;
	cleanups: (() => void)[];
};

type BlockView = {
	id: BlockId;
	type: string;
	tag: string;
	el: HTMLElement;
	contentEl: HTMLElement;
	childrenEl: HTMLElement | null;
	lazyChildren: boolean;
	runSlots: RunSlot[];
	hasAtoms: boolean;
	decorated: boolean;
	ghost: boolean;
	decoState?: DecoAttrState;
	island?: { update?: (block: BlockRecord) => void; destroy?: () => void };
};

const resolveTag = (def: BlockDef | undefined, block: BlockRecord): string =>
	typeof def?.tag === 'function' ? def.tag(block) : (def?.tag ?? 'p');

const markEntries = (marks?: Marks): [string, unknown][] =>
	marks
		? Object.entries(marks)
				.filter(([, v]) => v != null && v !== false)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

const runKey = (r: ContentRun): string =>
	'atom' in r ? `a:${r.id}:${r.type}` : `t:${JSON.stringify(markEntries(r.marks))}`;

const syncBlockDecoAttrs = (
	el: HTMLElement,
	prev: DecoAttrState | undefined,
	next: FlatAttrs | undefined
): DecoAttrState | undefined => {
	if (prev) (el.classList.remove(...prev[0]), prev[1].forEach((k) => attr(el, k)));
	if (!next) return undefined;
	const cls: string[] = [];
	const keys: string[] = [];
	for (const [k, v] of Object.entries(next)) {
		if (v == null) continue;
		if (k === 'class') {
			for (const t of v.split(/\s+/))
				if (t && !el.classList.contains(t)) (el.classList.add(t), cls.push(t));
		} else (attr(el, k, v), keys.push(k));
	}
	return cls.length || keys.length ? [cls, keys] : undefined;
};

const diffAttr = (
	prev: Set<HTMLElement>,
	next: Set<HTMLElement>,
	name: string
): Set<HTMLElement> => {
	for (const el of next) if (!prev.has(el)) attr(el, name, 'true');
	for (const el of prev) if (!next.has(el)) attr(el, name);
	return next;
};

/**
 * Synchronous, incremental imperative DOM renderer (0 KB Svelte):
 * renders blocks, marks, atoms, and framework islands in place without breaking IME.
 */
export const createRenderer = (editor: Editor, host: HTMLElement) => {
	const { doc: d, blocks } = editor;
	const views = new Map<BlockId, BlockView>();
	const decos = () => portsOf(editor).decos as ReadonlySet<BlockDecorator> | undefined;
	const IM = 'inputmode';
	let placeholderEl: HTMLElement | null = null;
	let hidIm = false;
	const doc = host.ownerDocument;

	const disposeSlot = (slot: RunSlot) => slot.cleanups.splice(0).forEach((fn) => fn());
	const disposeAll = (bv: BlockView) => bv.runSlots.forEach(disposeSlot);
	const dataKey = (v: unknown) => JSON.stringify(v ?? null);

	const mk = (tag: string, attrs?: Record<string, string | null | undefined>, text?: string) =>
		domEl(doc, tag as keyof HTMLElementTagNameMap, attrs, text);

	const atomLabel = (r: Extract<ContentRun, { atom: true }>) => String(r.data?.label ?? r.type);

	const createRunSlot = (run: ContentRun, blockId: BlockId): RunSlot => {
		const key = runKey(run);
		const cleanups: (() => void)[] = [];
		if ('atom' in run) {
			const def = editor.atoms.get(run.type);
			const el = mk(
				def?.tag ?? 'span',
				{
					[ATOM_ATTR]: run.id,
					[edAttr('atom-type')]: run.type,
					class: def?.class
				},
				def?.mount ? undefined : atomLabel(run)
			);
			el.contentEditable = 'false';
			let atomUpdate: RunSlot['atomUpdate'];
			if (def?.mount) {
				const res = def.mount(el, { atom: run, blockId, editor });
				if (typeof res === 'function') cleanups.push(res);
				else if (res) (res.destroy && cleanups.push(res.destroy), (atomUpdate = res.update));
			}
			return {
				el,
				key,
				len: 1,
				atomUpdate,
				atomDataKey: dataKey(run.data),
				cleanups
			};
		}
		const textNode = doc.createTextNode(run.text);
		const active = markEntries(run.marks);
		let node: Node = textNode;
		let textHost: HTMLElement | undefined;
		let isIsland = false;
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			const def =
				name === '~d' ? null : (editor.marks.get(name) ?? editor.marks.get(name.split(':')[0]!));
			let el: HTMLElement;
			let innerHost: HTMLElement;
			if (def?.mount) {
				el = mk('span', { [edAttr('mark')]: name, style: 'display:contents' });
				innerHost = mk('span', { [edAttr('mark-slot')]: '', style: 'display:contents' });
				innerHost.appendChild(node);
				const off = def.mount(el, { value, slot: innerHost });
				if (typeof off === 'function') cleanups.push(off);
				isIsland = true;
			} else {
				el =
					name === '~d'
						? mk('span', { [edAttr('deco')]: '', ...(value as FlatAttrs) })
						: mk(def?.tag ?? 'span', { [edAttr('mark')]: name, class: def?.class });
				if (def?.attrs) applyAttrs(el, def.attrs(value));
				el.appendChild(node);
				innerHost = el;
			}
			textHost ??= innerHost;
			node = el;
		}
		return {
			el: node as HTMLElement | Text,
			key,
			len: run.text.length,
			textNode,
			textHost,
			isIsland,
			cleanups
		};
	};

	const repairSlot = (slot: RunSlot, run: ContentRun, blockId: BlockId): RunSlot => {
		const rebuild = () => (disposeSlot(slot), createRunSlot(run, blockId));
		if ('atom' in run) {
			const nextDataKey = dataKey(run.data);
			if (slot.atomDataKey !== nextDataKey) {
				if (slot.atomUpdate) slot.atomUpdate(run);
				else if (!editor.atoms.get(run.type)?.mount && slot.el instanceof HTMLElement)
					slot.el.textContent = atomLabel(run);
				else return rebuild();
				slot.atomDataKey = nextDataKey;
			}
			return slot;
		}
		if (!slot.textNode) return slot;
		slot.len = run.text.length;
		if (slot.textNode.data !== run.text) slot.textNode.data = run.text;
		const th = slot.textHost;
		if (!th) return slot;
		if (!(slot.el instanceof HTMLElement) || !slot.el.contains(th)) return rebuild();
		if (th.childNodes.length !== 1 || th.firstChild !== slot.textNode)
			th.replaceChildren(slot.textNode);
		return !slot.isIsland && slot.el !== th && slot.el.textContent !== run.text ? rebuild() : slot;
	};

	const renderContent = (
		bv: BlockView,
		block: BlockRecord,
		dec?: ReturnType<typeof collectBlockDecos>
	) => {
		const def = blocks.get(block.type);
		const baseRuns = def?.decorateRuns ? def.decorateRuns(block) : block.runs;
		const merged = dec?.[0].length ? applyInlineDecorations(baseRuns, dec[0]) : null;
		const runs = merged ? merged[0] : baseRuns;
		const contentEl = bv.contentEl;
		bv.decorated = !!def?.decorateRuns || !!dec?.[0].length;
		bv.ghost = !!merged?.[2];
		attr(contentEl, BEFORE_ATTR, merged?.[2] ?? null);
		if (!runs.length) {
			disposeAll(bv);
			bv.runSlots = [];
			bv.hasAtoms = false;
			if (contentEl.childNodes.length !== 1 || contentEl.firstChild?.nodeName !== 'BR')
				contentEl.replaceChildren(mk('br'));
			const pos = d.positionOf(block.id);
			const prevId = pos && pos.index > 0 ? d.children(pos.parent)[pos.index - 1] : null;
			attr(bv.el, 'dir', prevId && ga(views.get(prevId)?.el, 'dir') === 'rtl' ? 'rtl' : null);
			return;
		}

		const pool = new Map<string, number[]>();
		for (let j = bv.runSlots.length - 1; j >= 0; j--) {
			const k = bv.runSlots[j]!.key;
			(pool.get(k) ?? pool.set(k, []).get(k)!).push(j);
		}
		const nextSlots: RunSlot[] = [];
		const used = new Set<number>();
		let hasAtoms = false;
		for (let i = 0; i < runs.length; i++) {
			const r = runs[i]!;
			const k = runKey(r);
			let idx = !used.has(i) && bv.runSlots[i]?.key === k ? i : -1;
			if (idx < 0)
				for (const q = pool.get(k); q?.length; ) {
					const j = q.pop()!;
					if (!used.has(j)) {
						idx = j;
						break;
					}
				}
			const slot =
				idx >= 0
					? (used.add(idx), repairSlot(bv.runSlots[idx]!, r, block.id))
					: createRunSlot(r, block.id);
			if (slot.key[0] === 'a') {
				hasAtoms = true;
				if (slot.el instanceof HTMLElement)
					slot.decoState = syncBlockDecoAttrs(slot.el, slot.decoState, merged?.[1]?.get(i));
			}
			nextSlots.push(slot);
		}
		bv.runSlots.forEach((s, i) => !used.has(i) && disposeSlot(s));
		bv.runSlots = nextSlots;
		bv.hasAtoms = hasAtoms;

		const lastRun = runs.at(-1);
		const needsBr = !!lastRun && !('atom' in lastRun) && lastRun.text.endsWith('\n');
		const kids = contentEl.childNodes;
		const last = contentEl.lastChild as HTMLElement | null;
		const trBr = edAttr('trailing-br');
		if (
			kids.length !== nextSlots.length + +needsBr ||
			!nextSlots.every((s, i) => kids[i] === s.el) ||
			(needsBr && (last?.nodeName !== 'BR' || ga(last, trBr) !== 'true'))
		) {
			const nodes: Node[] = nextSlots.map((s) => s.el);
			if (needsBr) nodes.push(mk('br', { [trBr]: 'true' }));
			contentEl.replaceChildren(...nodes);
		}

		const txt = runsText(runs);
		const rtl = RTL_RE.exec(txt);
		const ltr = LTR_RE.exec(txt);
		attr(
			bv.el,
			'dir',
			rtl && (!ltr || rtl.index < ltr.index)
				? 'rtl'
				: ltr && (!rtl || ltr.index < rtl.index) && styleOf(host)?.direction === 'rtl'
					? 'ltr'
					: null
		);
	};

	const makeChildrenEl = () => mk('div', { [CHILDREN_ATTR]: '' });

	const syncBlockBody = (
		bv: BlockView,
		block: BlockRecord,
		def: BlockDef | undefined,
		skipAttrs = false
	) => {
		if (!skipAttrs) {
			applyAttrs(bv.el, def?.blockAttrs?.(block));
			applyAttrs(bv.contentEl, def?.attrs?.(block));
		}
		const dec = collectBlockDecos(block, decos());
		bv.decoState = syncBlockDecoAttrs(bv.el, bv.decoState, dec?.[1]);
		if (isEditableDef(def)) renderContent(bv, block, dec);
	};

	const buildBlockView = (block: BlockRecord): BlockView => {
		const def = blocks.get(block.type);
		const tag = resolveTag(def, block);
		const el = mk('div', {
			id: `block-${block.id}`,
			[BLOCK_ATTR]: block.id,
			[edAttr('type')]: block.type
		});
		const contentEl = mk(tag, { [CONTENT_ATTR]: '', class: def?.class });
		if (def?.role?.void) {
			el.contentEditable = 'false';
			if (def.hasCaption) contentEl.contentEditable = String(!editor.readonly);
		}
		if (isEditableDef(def)) contentEl.style.whiteSpace = 'pre-wrap';
		applyAttrs(el, def?.blockAttrs?.(block));
		applyAttrs(contentEl, def?.attrs?.(block));

		const lazyChildren = !def?.mount && !def?.role?.container && !def?.role?.void;
		const childrenEl = def?.mount || def?.role?.container ? makeChildrenEl() : null;
		let island: BlockView['island'];
		if (def?.mount) {
			const res = def.mount(el, {
				block,
				editor,
				contentSlot: contentEl,
				childrenSlot: childrenEl!
			});
			island = typeof res === 'function' ? { destroy: res } : res || undefined;
		} else el.appendChild(def?.role?.container ? childrenEl! : contentEl);

		const bv: BlockView = {
			id: block.id,
			type: block.type,
			tag,
			el,
			contentEl,
			childrenEl,
			lazyChildren,
			runSlots: [],
			hasAtoms: false,
			decorated: false,
			ghost: false,
			island
		};
		syncBlockBody(bv, block, def, true);
		views.set(block.id, bv);
		return bv;
	};

	let prevSelected = new Set<HTMLElement>();
	let prevAtomEls = new Set<HTMLElement>();
	let prevPhBlock: BlockId | null = null;

	const destroyBlockView = (id: BlockId) => {
		const bv = views.get(id);
		if (!bv) return;
		disposeAll(bv);
		bv.island?.destroy?.();
		bv.el.remove();
		views.delete(id);
		if (prevPhBlock === id) prevPhBlock = null;
	};

	const clearViews = () => views.forEach((_, id) => destroyBlockView(id));

	const syncChildren = (parent: BlockId | null) => {
		const kids = d.children(parent);
		let container: HTMLElement | null;
		if (parent === null) {
			container = host;
		} else {
			const pbv = views.get(parent);
			if (!pbv) return;
			if (pbv.lazyChildren) {
				if (!kids.length) return (pbv.childrenEl?.remove(), void (pbv.childrenEl = null));
				pbv.childrenEl ??= pbv.el.appendChild(makeChildrenEl());
			}
			container = pbv.childrenEl;
			if (!container) return;
		}

		if (parent === null && !kids.length) {
			clearViews();
			if (!placeholderEl) {
				placeholderEl = mk('p', {
					[EMPTY_ATTR]: '',
					'data-placeholder': editor.placeholder || null
				});
				placeholderEl.appendChild(mk('br'));
			}
			return host.replaceChildren(placeholderEl);
		}
		if (parent === null && placeholderEl) (placeholderEl.remove(), (placeholderEl = null));

		let cur = container.firstChild;
		for (const cid of kids) {
			const bv = views.get(cid) ?? (d.block(cid) ? buildBlockView(d.block(cid)!) : undefined);
			if (!bv) continue;
			if (cur === bv.el) cur = cur.nextSibling;
			else container.insertBefore(bv.el, cur);
		}
		while (cur) {
			const next = cur.nextSibling;
			cur.remove();
			cur = next;
		}
	};

	let lastReadonly: boolean | null = null;
	const syncReadonly = () => {
		const ro = editor.readonly;
		const ce = String(!ro);
		if (host.contentEditable !== ce) host.contentEditable = ce;
		attr(host, 'aria-readonly', String(ro));
		if (lastReadonly !== null && lastReadonly !== ro) {
			for (const [id, bv] of views) {
				const block = d.block(id);
				if (!block) continue;
				const def = blocks.get(block.type);
				if (def?.role?.void && def.hasCaption) bv.contentEl.contentEditable = ce;
				bv.island?.update?.(block);
			}
			syncSelectionDecorations();
		}
		lastReadonly = ro;
	};

	const isNonTextRole = (def?: BlockDef) => !!def?.role?.void || !!def?.role?.container;
	const syncSelectionDecorations = () => {
		const sel = editor.selection;
		const nextSel = new Set<HTMLElement>();
		if (isBlocks(sel))
			for (const id of sel.ids) {
				const bv = views.get(id);
				if (bv) nextSel.add(bv.el);
			}
		prevSelected = diffAttr(prevSelected, nextSel, edAttr('selected'));
		if (isBlocks(sel) ? !hidIm && ga(host, IM) === null : hidIm)
			((hidIm = !hidIm), attr(host, IM, hidIm ? 'none' : null));

		const cId = isRange(sel) && isCollapsed(sel) ? sel.anchor.block : null;
		const tBv = cId ? views.get(cId) : undefined;
		const tBlk = tBv ? d.block(cId!) : undefined;
		const tDef = tBlk ? blocks.get(tBlk.type) : undefined;
		const rawPh =
			tBlk && !editor.readonly && !tBv?.ghost && !isNonTextRole(tDef) && !d.lengthOf(cId!)
				? tBlk.type === editor.defaultBlockType && editor.placeholder
					? editor.placeholder
					: typeof tDef?.placeholder === 'function'
						? tDef.placeholder(tBlk)
						: (tDef?.placeholder ?? null)
				: null;

		const PH = 'data-placeholder';
		if (prevPhBlock && (prevPhBlock !== cId || !rawPh)) {
			const pv = views.get(prevPhBlock);
			if (pv && !isNonTextRole(blocks.get(pv.type))) attr(pv.contentEl, PH);
			prevPhBlock = null;
		}
		if (cId && tBv && rawPh) (attr(tBv.contentEl, PH, rawPh), (prevPhBlock = cId));

		const range = isRange(sel) && !isCollapsed(sel) ? orderedRange(d, sel) : null;
		const nextAtoms = new Set<HTMLElement>();
		if (range) {
			for (const id of blocksInRange(d, range.start, range.end)) {
				const bv = views.get(id);
				if (!bv?.hasAtoms) continue;
				const from = range.start.block === id ? range.start.offset : 0;
				const to = range.end.block === id ? range.end.offset : 1e9;
				let off = 0;
				for (const slot of bv.runSlots) {
					if (slot.key[0] === 'a' && slot.el instanceof HTMLElement && off >= from && off + 1 <= to)
						nextAtoms.add(slot.el);
					off += slot.len;
				}
			}
		}
		prevAtomEls = diffAttr(prevAtomEls, nextAtoms, 'data-selected');
	};

	let caretAnchorEl: HTMLElement | null = null;
	const clearAnchor = (): void => {
		caretAnchorEl?.remove();
		caretAnchorEl = null;
	};
	const caretAnchor = {
		clear(): void {
			clearAnchor();
		},
		place(parent: Node, before: Node | null): Text {
			clearAnchor();
			return (caretAnchorEl = parent.insertBefore(
				mk('span', { [CARET_ANCHOR_ATTR]: 'true' }, '\u200B'),
				before
			)).firstChild as Text;
		}
	};

	const renderAll = () => {
		syncReadonly();
		const walk = (parent: BlockId | null) => {
			syncChildren(parent);
			for (const cid of d.children(parent)) walk(cid);
		};
		walk(null);
		syncSelectionDecorations();
	};

	const syncParents = (
		ids: Iterable<BlockId>,
		base?: Iterable<BlockId | null>,
		skip?: BlockId | null
	) => {
		const sync = new Set<BlockId | null>(base);
		for (const id of ids) {
			if (id === skip) continue;
			const block = d.block(id);
			if (!block) continue;
			const def = blocks.get(block.type);
			const existing = views.get(id);
			if (!existing || existing.type !== block.type || existing.tag !== resolveTag(def, block)) {
				destroyBlockView(id);
				buildBlockView(block);
				sync.add(block.parent).add(id);
			} else {
				if (isEditableDef(def) && !def?.mount && !existing.el.contains(existing.contentEl))
					existing.el.replaceChildren(
						existing.contentEl,
						...(existing.childrenEl ? [existing.childrenEl] : [])
					);
				syncBlockBody(existing, block, def);
				existing.island?.update?.(block);
			}
		}
		for (const p of sync) syncChildren(p);
	};

	const patch = (change: ChangeReport, skipBlock?: BlockId | null) => {
		syncReadonly();
		for (const id of change.removed) destroyBlockView(id);
		syncParents(change.dirty, change.orderChanged, skipBlock);
		syncSelectionDecorations();
	};
	const destroy = () => {
		clearViews();
		if (hidIm) (attr(host, IM), (hidIm = false));
		placeholderEl?.remove();
		placeholderEl = null;
	};

	return {
		renderAll,
		patch,
		reconcileBlock: (id: BlockId) => {
			const g = views.get(id)?.ghost;
			syncParents([id]);
			if (views.get(id)?.ghost !== g) syncSelectionDecorations();
		},
		isDecorated: (id: BlockId) => !!views.get(id)?.decorated,
		syncSelectionDecorations,
		syncReadonly,
		caretAnchor,
		contentOf: (id: BlockId) => views.get(id)?.contentEl,
		blockOf: (id: BlockId) => views.get(id)?.el,
		destroy
	};
};
