import { isEditableDef } from '../core/editor.js';
import { runLen, runsText } from '../core/local.js';
import { blocksInRange, isCollapsed, orderedRange } from '../core/selection.js';
import type {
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
	ATOM_ATTR,
	BLOCK_ATTR,
	CARET_ANCHOR_ATTR,
	CONTENT_ATTR,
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
	textNode?: Text;
	textHost?: HTMLElement;
	isIsland?: boolean;
	atomUpdate?: (atom: Extract<ContentRun, { atom: true }>) => void;
	atomDataKey?: string;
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

const diffAttr = (
	prev: Set<HTMLElement>,
	next: Set<HTMLElement>,
	name: string
): Set<HTMLElement> => {
	for (const el of next) if (!prev.has(el)) el.setAttribute(name, 'true');
	for (const el of prev) if (!next.has(el)) el.removeAttribute(name);
	return next;
};

/**
 * Synchronous, incremental imperative DOM renderer (0 KB Svelte):
 * renders blocks, marks, atoms, and framework islands in place without breaking IME.
 */
export const createRenderer = (editor: Editor, host: HTMLElement) => {
	const { doc: d, blocks } = editor;
	const views = new Map<BlockId, BlockView>();
	let placeholderEl: HTMLElement | null = null;
	const doc = host.ownerDocument;

	const disposeSlot = (slot: RunSlot) => {
		for (const fn of slot.cleanups) fn();
		slot.cleanups.length = 0;
	};

	const mk = (tag: string, attrs?: Record<string, string | null | undefined>) =>
		domEl(doc, tag as keyof HTMLElementTagNameMap, attrs);

	const atomLabel = (r: Extract<ContentRun, { atom: true }>) => String(r.data?.label ?? r.type);

	const createRunSlot = (run: ContentRun, blockId: BlockId): RunSlot => {
		const key = runKey(run);
		const cleanups: (() => void)[] = [];
		if ('atom' in run) {
			const def = editor.atoms.get(run.type);
			const el = mk(def?.tag ?? 'span', {
				[ATOM_ATTR]: run.id,
				'data-edytor-atom-type': run.type,
				class: def?.class
			});
			el.contentEditable = 'false';
			let atomUpdate: RunSlot['atomUpdate'];
			if (def?.mount) {
				const res = def.mount(el, { atom: run, blockId, editor });
				if (typeof res === 'function') cleanups.push(res);
				else if (res) {
					if (res.destroy) cleanups.push(res.destroy);
					atomUpdate = res.update;
				}
			} else el.textContent = atomLabel(run);
			return { el, key, atomUpdate, atomDataKey: JSON.stringify(run.data ?? null), cleanups };
		}
		const textNode = doc.createTextNode(run.text);
		const active = markEntries(run.marks);
		let node: Node = textNode;
		let textHost: HTMLElement | undefined;
		let isIsland = false;
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			const def = editor.marks.get(name) ?? editor.marks.get(name.split(':')[0]!);
			let el: HTMLElement;
			let innerHost: HTMLElement;
			if (def?.mount) {
				el = mk('span', { 'data-edytor-mark': name, style: 'display:contents' });
				innerHost = mk('span', { 'data-edytor-mark-slot': '', style: 'display:contents' });
				innerHost.appendChild(node);
				const off = def.mount(el, { value, slot: innerHost });
				if (typeof off === 'function') cleanups.push(off);
				isIsland = true;
			} else {
				el = mk(def?.tag ?? 'span', { 'data-edytor-mark': name, class: def?.class });
				if (def?.attrs) applyAttrs(el, def.attrs(value));
				el.appendChild(node);
				innerHost = el;
			}
			textHost ??= innerHost;
			node = el;
		}
		return { el: node as HTMLElement | Text, key, textNode, textHost, isIsland, cleanups };
	};

	const repairSlot = (slot: RunSlot, run: ContentRun, blockId: BlockId): RunSlot => {
		const rebuild = () => (disposeSlot(slot), createRunSlot(run, blockId));
		if ('atom' in run) {
			const nextDataKey = JSON.stringify(run.data ?? null);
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
		if (slot.textNode.data !== run.text) slot.textNode.data = run.text;
		const th = slot.textHost;
		if (!th) return slot;
		if (!(slot.el instanceof HTMLElement) || !slot.el.contains(th)) return rebuild();
		if (th.childNodes.length !== 1 || th.firstChild !== slot.textNode)
			th.replaceChildren(slot.textNode);
		return !slot.isIsland && slot.el !== th && slot.el.textContent !== run.text ? rebuild() : slot;
	};

	const renderContent = (bv: BlockView, block: BlockRecord) => {
		const def = blocks.get(block.type);
		const runs = def?.decorateRuns ? def.decorateRuns(block) : block.runs;
		const contentEl = bv.contentEl;
		if (!runs.length) {
			for (const s of bv.runSlots) disposeSlot(s);
			bv.runSlots = [];
			bv.hasAtoms = false;
			if (contentEl.childNodes.length !== 1 || contentEl.firstChild?.nodeName !== 'BR')
				contentEl.replaceChildren(doc.createElement('br'));
			const pos = d.positionOf(block.id);
			const prevId = pos && pos.index > 0 ? d.children(pos.parent)[pos.index - 1] : null;
			attr(
				bv.el,
				'dir',
				prevId && views.get(prevId)?.el.getAttribute('dir') === 'rtl' ? 'rtl' : null
			);
			return;
		}

		const nextSlots: RunSlot[] = [];
		const used = new Set<number>();
		for (let i = 0; i < runs.length; i++) {
			const r = runs[i]!;
			const k = runKey(r);
			const reuseIdx =
				!used.has(i) && bv.runSlots[i]?.key === k
					? i
					: bv.runSlots.findIndex((s, j) => !used.has(j) && s.key === k);
			nextSlots.push(
				reuseIdx >= 0
					? (used.add(reuseIdx), repairSlot(bv.runSlots[reuseIdx]!, r, block.id))
					: createRunSlot(r, block.id)
			);
		}
		bv.runSlots.forEach((s, i) => !used.has(i) && disposeSlot(s));
		bv.runSlots = nextSlots;
		bv.hasAtoms = nextSlots.some((s) => s.key[0] === 'a');

		const lastRun = runs.at(-1);
		const needsBr = !!lastRun && !('atom' in lastRun) && lastRun.text.endsWith('\n');
		const kids = contentEl.childNodes;
		const last = contentEl.lastChild as HTMLElement | null;
		if (
			kids.length !== nextSlots.length + +needsBr ||
			!nextSlots.every((s, i) => kids[i] === s.el) ||
			(needsBr &&
				(last?.nodeName !== 'BR' || last.getAttribute('data-edytor-trailing-br') !== 'true'))
		) {
			const nodes: Node[] = nextSlots.map((s) => s.el);
			if (needsBr) nodes.push(mk('br', { 'data-edytor-trailing-br': 'true' }));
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

	const makeChildrenEl = () => mk('div', { 'data-edytor-children': '' });

	const buildBlockView = (block: BlockRecord): BlockView => {
		const def = blocks.get(block.type);
		const tag = resolveTag(def, block);
		const el = mk('div', {
			id: `block-${block.id}`,
			[BLOCK_ATTR]: block.id,
			'data-edytor-type': block.type
		});
		applyAttrs(el, def?.blockAttrs?.(block));

		const contentEl = mk(tag, { [CONTENT_ATTR]: '', class: def?.class });
		if (def?.role?.void) {
			el.contentEditable = 'false';
			if (def.hasCaption) contentEl.contentEditable = editor.readonly ? 'false' : 'true';
		}
		const editable = isEditableDef(def);
		if (editable) contentEl.style.whiteSpace = 'pre-wrap';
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
			island
		};
		if (editable) renderContent(bv, block);
		views.set(block.id, bv);
		return bv;
	};

	let prevSelected = new Set<HTMLElement>();
	let prevAtomEls = new Set<HTMLElement>();
	let prevPhBlock: BlockId | null = null;

	const destroyBlockView = (id: BlockId) => {
		const bv = views.get(id);
		if (!bv) return;
		for (const s of bv.runSlots) disposeSlot(s);
		bv.island?.destroy?.();
		bv.el.remove();
		views.delete(id);
		if (prevPhBlock === id) prevPhBlock = null;
	};

	const clearViews = () => {
		for (const id of [...views.keys()]) destroyBlockView(id);
	};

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
					'data-edytor-empty': '',
					'data-placeholder': editor.placeholder || null
				});
				placeholderEl.appendChild(doc.createElement('br'));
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
		const ce = ro ? 'false' : 'true';
		if (host.contentEditable !== ce) host.contentEditable = ce;
		attr(host, 'aria-readonly', ro ? 'true' : 'false');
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

	const syncSelectionDecorations = () => {
		const sel = editor.selection;
		const nextSel = new Set<HTMLElement>();
		if (sel?.kind === 'blocks')
			for (const id of sel.ids) {
				const bv = views.get(id);
				if (bv) nextSel.add(bv.el);
			}
		prevSelected = diffAttr(prevSelected, nextSel, 'data-edytor-selected');

		const cId = sel?.kind === 'range' && isCollapsed(sel) ? sel.anchor.block : null;
		const tBv = cId ? views.get(cId) : undefined;
		const tBlk = tBv ? d.block(cId!) : undefined;
		const tDef = tBlk ? blocks.get(tBlk.type) : undefined;
		const rawPh =
			tBlk && !editor.readonly && !tDef?.role?.void && !tDef?.role?.container && !d.lengthOf(cId!)
				? tBlk.type === editor.defaultBlockType && editor.placeholder
					? editor.placeholder
					: typeof tDef?.placeholder === 'function'
						? tDef.placeholder(tBlk)
						: (tDef?.placeholder ?? null)
				: null;

		if (prevPhBlock && (prevPhBlock !== cId || !rawPh)) {
			const pd = blocks.get(d.block(prevPhBlock)?.type ?? '');
			if (!pd?.role?.void && !pd?.role?.container)
				views.get(prevPhBlock)?.contentEl.removeAttribute('data-placeholder');
			prevPhBlock = null;
		}
		if (cId && tBv && rawPh) {
			attr(tBv.contentEl, 'data-placeholder', rawPh);
			prevPhBlock = cId;
		}

		const range = sel?.kind === 'range' && !isCollapsed(sel) ? orderedRange(d, sel) : null;
		const nextAtoms = new Set<HTMLElement>();
		if (range) {
			for (const id of blocksInRange(d, range.start, range.end)) {
				const bv = views.get(id);
				if (!bv?.hasAtoms) continue;
				const runs = d.block(id)?.runs ?? [];
				const from = range.start.block === id ? range.start.offset : 0;
				const to = range.end.block === id ? range.end.offset : 1e9;
				let off = 0;
				bv.runSlots.forEach((slot, i) => {
					const run = runs[i];
					if (slot.key[0] === 'a' && slot.el instanceof HTMLElement && off >= from && off + 1 <= to)
						nextAtoms.add(slot.el);
					off += run ? runLen(run) : 0;
				});
			}
		}
		prevAtomEls = diffAttr(prevAtomEls, nextAtoms, 'data-selected');
	};

	let caretAnchorEl: HTMLElement | null = null;
	const caretAnchor = {
		clear() {
			caretAnchorEl?.remove();
			caretAnchorEl = null;
		},
		place(parent: Node, before: Node | null): Text {
			caretAnchorEl?.remove();
			const span = mk('span', { [CARET_ANCHOR_ATTR]: 'true' });
			const zws = doc.createTextNode('\u200B');
			span.appendChild(zws);
			parent.insertBefore(span, before);
			caretAnchorEl = span;
			return zws;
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

	const syncParents = (ids: Iterable<BlockId>, base?: Iterable<BlockId | null>) => {
		const sync = new Set<BlockId | null>(base);
		for (const id of ids) {
			const block = d.block(id);
			if (!block) continue;
			const def = blocks.get(block.type);
			const existing = views.get(id);
			if (!existing || existing.type !== block.type || existing.tag !== resolveTag(def, block)) {
				if (existing) destroyBlockView(id);
				buildBlockView(block);
				sync.add(block.parent).add(id);
			} else {
				const editable = isEditableDef(def);
				if (editable && !existing.el.contains(existing.contentEl)) {
					for (const n of [...existing.el.childNodes]) if (n !== existing.childrenEl) n.remove();
					existing.el.insertBefore(existing.contentEl, existing.childrenEl);
				}
				applyAttrs(existing.el, def?.blockAttrs?.(block));
				applyAttrs(existing.contentEl, def?.attrs?.(block));
				existing.island?.update?.(block);
				if (editable) renderContent(existing, block);
			}
		}
		for (const p of sync) syncChildren(p);
	};

	const patch = (change: ChangeReport, skipBlock?: BlockId | null) => {
		syncReadonly();
		for (const id of change.removed) destroyBlockView(id);
		syncParents(
			skipBlock ? [...change.dirty].filter((id) => id !== skipBlock) : change.dirty,
			change.orderChanged
		);
		syncSelectionDecorations();
	};
	const destroy = () => {
		clearViews();
		placeholderEl?.remove();
		placeholderEl = null;
	};

	return {
		renderAll,
		patch,
		reconcileBlock: (id: BlockId) => syncParents([id]),
		syncSelectionDecorations,
		syncReadonly,
		caretAnchor,
		contentOf: (id: BlockId) => views.get(id)?.contentEl,
		blockOf: (id: BlockId) => views.get(id)?.el,
		destroy
	};
};
