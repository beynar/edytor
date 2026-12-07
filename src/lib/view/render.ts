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
import { ATOM_ATTR, BLOCK_ATTR, CARET_ANCHOR_ATTR, CONTENT_ATTR } from './domSelection.js';

type RunSlot = {
	el: HTMLElement | Text;
	key: string;
	textNode?: Text;
	textHost?: HTMLElement;
	isIsland?: boolean;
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

const shouldRenderContent = (def: BlockDef | undefined): boolean =>
	!def?.role?.container && (!def?.role?.void || Boolean(def.hasCaption));

const applyAttrs = (el: HTMLElement, attrs?: Record<string, string | null | undefined>) => {
	for (const [k, v] of Object.entries(attrs ?? {})) {
		if (v == null) el.removeAttribute(k);
		else el.setAttribute(k, v);
	}
};

const markEntries = (marks?: Marks): [string, unknown][] =>
	marks
		? Object.entries(marks)
				.filter(([, v]) => v != null && v !== false)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

const runKey = (r: ContentRun): string =>
	'atom' in r
		? `a:${r.id}:${r.type}:${JSON.stringify(r.data ?? null)}`
		: `t:${JSON.stringify(markEntries(r.marks))}`;

const RTL_RE = /[\u0591-\u07FF\u200F\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const LTR_RE = /[A-Za-z\u00C0-\u02B8\u0370-\u0590\u0800-\u1FFF\u2C00-\uFB1C]/;

/**
 * Synchronous, incremental imperative DOM renderer (0 KB Svelte):
 * renders blocks, marks, atoms, and framework islands in place without breaking IME.
 */
export const createRenderer = (editor: Editor, host: HTMLElement) => {
	const views = new Map<BlockId, BlockView>();
	let placeholderEl: HTMLElement | null = null;
	const doc = host.ownerDocument;

	const disposeSlot = (slot: RunSlot) => {
		for (const fn of slot.cleanups) fn();
		slot.cleanups.length = 0;
	};

	const mk = <K extends keyof HTMLElementTagNameMap>(
		tag: K,
		attrs?: Record<string, string | null | undefined>
	) => {
		const node = doc.createElement(tag);
		applyAttrs(node, attrs);
		return node;
	};

	const createRunSlot = (run: ContentRun, blockId: BlockId): RunSlot => {
		const key = runKey(run);
		const cleanups: (() => void)[] = [];
		if ('atom' in run) {
			const def = editor.atoms.get(run.type);
			const el = mk((def?.tag ?? 'span') as keyof HTMLElementTagNameMap, {
				[ATOM_ATTR]: run.id,
				'data-edytor-atom-type': run.type,
				class: def?.class
			});
			el.contentEditable = 'false';
			if (def?.mount) {
				const res = def.mount(el, { atom: run, blockId, editor });
				const off = typeof res === 'function' ? res : res?.destroy;
				if (off) cleanups.push(off);
			} else el.textContent = String(run.data?.label ?? run.type);
			return { el, key, cleanups };
		}
		const textNode = doc.createTextNode(run.text);
		const active = markEntries(run.marks);
		let node: Node = textNode;
		let textHost: HTMLElement | undefined;
		let isIsland = false;
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			const colon = name.indexOf(':');
			const def =
				editor.marks.get(name) ?? (colon > 0 ? editor.marks.get(name.slice(0, colon)) : undefined);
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
				el = mk((def?.tag ?? 'span') as keyof HTMLElementTagNameMap, {
					'data-edytor-mark': name,
					class: def?.class
				});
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
		if ('atom' in run || !slot.textNode) return slot;
		if (slot.textNode.data !== run.text) slot.textNode.data = run.text;
		const th = slot.textHost;
		if (!th) return slot;
		if (!(slot.el instanceof HTMLElement) || !slot.el.contains(th)) {
			disposeSlot(slot);
			return createRunSlot(run, blockId);
		}
		if (th.childNodes.length !== 1 || th.firstChild !== slot.textNode)
			th.replaceChildren(slot.textNode);
		if (!slot.isIsland && slot.el !== th && slot.el.textContent !== run.text) {
			disposeSlot(slot);
			return createRunSlot(run, blockId);
		}
		return slot;
	};

	const renderContent = (bv: BlockView, block: BlockRecord) => {
		const def = editor.blocks.get(block.type);
		const runs = def?.decorateRuns ? def.decorateRuns(block) : block.runs;
		const contentEl = bv.contentEl;
		if (!runs.length) {
			for (const s of bv.runSlots) disposeSlot(s);
			bv.runSlots = [];
			bv.hasAtoms = false;
			if (contentEl.childNodes.length !== 1 || contentEl.firstChild?.nodeName !== 'BR') {
				contentEl.replaceChildren(doc.createElement('br'));
			}
			bv.el.removeAttribute('dir');
			return;
		}

		// Reconcile slots: O(n) in-place fast path when keys match at index i, else reuse by key
		const nextSlots: RunSlot[] = [];
		const used = new Set<number>();
		for (let i = 0; i < runs.length; i++) {
			const r = runs[i]!;
			const k = runKey(r);
			const reuseIdx =
				!used.has(i) && bv.runSlots[i]?.key === k
					? i
					: bv.runSlots.findIndex((s, j) => !used.has(j) && s.key === k);
			if (reuseIdx >= 0) {
				used.add(reuseIdx);
				nextSlots.push(repairSlot(bv.runSlots[reuseIdx]!, r, block.id));
			} else {
				nextSlots.push(createRunSlot(r, block.id));
			}
		}
		for (let i = 0; i < bv.runSlots.length; i++) if (!used.has(i)) disposeSlot(bv.runSlots[i]!);
		bv.runSlots = nextSlots;
		bv.hasAtoms = nextSlots.some((s) => s.key.startsWith('a:'));

		const lastRun = runs.at(-1);
		const needsBr = !!lastRun && !('atom' in lastRun) && lastRun.text.endsWith('\n');
		const kids = contentEl.childNodes;
		const last = contentEl.lastChild as HTMLElement | null;
		if (
			kids.length !== nextSlots.length + (needsBr ? 1 : 0) ||
			!nextSlots.every((s, i) => kids[i] === s.el) ||
			(needsBr &&
				(last?.nodeName !== 'BR' || last.getAttribute('data-edytor-trailing-br') !== 'true'))
		) {
			const nodes: Node[] = nextSlots.map((s) => s.el);
			if (needsBr) nodes.push(mk('br', { 'data-edytor-trailing-br': 'true' }));
			contentEl.replaceChildren(...nodes);
		}

		const txt = runs.map((r) => ('atom' in r ? '' : r.text)).join('');
		const rtl = RTL_RE.exec(txt);
		const ltr = LTR_RE.exec(txt);
		const dir =
			rtl && (!ltr || rtl.index < ltr.index)
				? 'rtl'
				: ltr &&
					  (!rtl || ltr.index < rtl.index) &&
					  doc.defaultView?.getComputedStyle?.(host)?.direction === 'rtl'
					? 'ltr'
					: null;
		applyAttrs(bv.el, { dir });
	};

	const makeChildrenEl = () => mk('div', { 'data-edytor-children': '' });

	const buildBlockView = (block: BlockRecord): BlockView => {
		const def = editor.blocks.get(block.type);
		const tag = resolveTag(def, block);
		const el = mk('div', {
			id: `block-${block.id}`,
			[BLOCK_ATTR]: block.id,
			'data-edytor-type': block.type
		});
		applyAttrs(el, def?.blockAttrs?.(block));

		const contentEl = mk(tag as keyof HTMLElementTagNameMap, {
			[CONTENT_ATTR]: '',
			class: def?.class
		});
		if (def?.role?.void && def.hasCaption) {
			el.contentEditable = 'false';
			contentEl.contentEditable = editor.readonly ? 'false' : 'true';
		}
		if (shouldRenderContent(def)) contentEl.style.whiteSpace = 'pre-wrap';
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
		} else if (def?.role?.container) {
			el.appendChild(childrenEl!);
		} else {
			if (def?.role?.void) el.contentEditable = 'false';
			el.appendChild(contentEl);
		}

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
		if (shouldRenderContent(def)) renderContent(bv, block);
		views.set(block.id, bv);
		return bv;
	};

	let prevSelected = new Set<BlockId>();
	let prevPhBlock: BlockId | null = null;
	let prevPhText: string | null = null;
	let prevAtomBlocks = new Set<BlockId>();

	const destroyBlockView = (id: BlockId) => {
		const bv = views.get(id);
		if (!bv) return;
		for (const s of bv.runSlots) disposeSlot(s);
		bv.island?.destroy?.();
		bv.el.remove();
		views.delete(id);
		prevSelected.delete(id);
		prevAtomBlocks.delete(id);
		if (prevPhBlock === id) prevPhBlock = prevPhText = null;
	};

	const syncChildren = (parent: BlockId | null) => {
		const kids = editor.doc.children(parent);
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
			for (const id of [...views.keys()]) destroyBlockView(id);
			if (!placeholderEl) {
				placeholderEl = mk('p', {
					'data-edytor-empty': '',
					'data-placeholder': editor.placeholder || null
				});
				placeholderEl.appendChild(doc.createElement('br'));
			}
			host.replaceChildren(placeholderEl);
			return;
		}
		if (parent === null && placeholderEl) (placeholderEl.remove(), (placeholderEl = null));

		const desired: HTMLElement[] = [];
		for (const cid of kids) {
			const bv =
				views.get(cid) ??
				(editor.doc.block(cid) ? buildBlockView(editor.doc.block(cid)!) : undefined);
			if (bv) desired.push(bv.el);
		}
		let cur = container.firstChild;
		for (const want of desired) {
			if (cur === want) cur = cur.nextSibling;
			else container.insertBefore(want, cur);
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
		const aria = ro ? 'true' : 'false';
		if (host.contentEditable !== ce) host.contentEditable = ce;
		if (host.getAttribute('aria-readonly') !== aria) host.setAttribute('aria-readonly', aria);
		if (lastReadonly !== null && lastReadonly !== ro) {
			for (const [id, bv] of views) {
				const block = editor.doc.block(id);
				if (!block) continue;
				const def = editor.blocks.get(block.type);
				if (def?.role?.void && def.hasCaption) bv.contentEl.contentEditable = ce;
				bv.island?.update?.(block);
			}
			syncSelectionDecorations();
		}
		lastReadonly = ro;
	};

	const syncSelectionDecorations = () => {
		const sel = editor.selection;

		// 1. Block selection highlights
		const nextSel = new Set<BlockId>(
			sel?.kind === 'blocks' ? sel.ids.filter((id) => views.has(id)) : []
		);
		for (const id of nextSel)
			if (!prevSelected.has(id)) applyAttrs(views.get(id)!.el, { 'data-edytor-selected': 'true' });
		for (const id of prevSelected)
			if (!nextSel.has(id)) views.get(id)?.el.removeAttribute('data-edytor-selected');
		prevSelected = nextSel;

		// 2. Focused empty-block placeholder
		const cId = sel?.kind === 'range' && isCollapsed(sel) ? sel.anchor.block : null;
		const tBv = cId ? views.get(cId) : undefined;
		const tBlk = tBv ? editor.doc.block(cId!) : undefined;
		const tDef = tBlk ? editor.blocks.get(tBlk.type) : undefined;
		const rawPh =
			tBlk &&
			!editor.readonly &&
			!tDef?.role?.void &&
			!tDef?.role?.container &&
			!editor.doc.lengthOf(cId!)
				? tBlk.type === editor.defaultBlockType && editor.placeholder
					? editor.placeholder
					: typeof tDef?.placeholder === 'function'
						? tDef.placeholder(tBlk)
						: (tDef?.placeholder ?? null)
				: null;

		if (prevPhBlock && (prevPhBlock !== cId || !rawPh)) {
			const pd = editor.blocks.get(editor.doc.block(prevPhBlock)?.type ?? '');
			if (!pd?.role?.void && !pd?.role?.container)
				views.get(prevPhBlock)?.contentEl.removeAttribute('data-placeholder');
			prevPhBlock = prevPhText = null;
		}
		if (cId && tBv && rawPh && (prevPhBlock !== cId || prevPhText !== rawPh)) {
			tBv.contentEl.setAttribute('data-placeholder', rawPh);
			prevPhBlock = cId;
			prevPhText = rawPh;
		}

		// 3. Inline atoms covered by an active non-collapsed range
		const range = sel?.kind === 'range' && !isCollapsed(sel) ? orderedRange(editor.doc, sel) : null;
		const nextAtoms = new Set<BlockId>();
		if (range) {
			for (const id of blocksInRange(editor.doc, range.start, range.end)) {
				const bv = views.get(id);
				if (!bv?.hasAtoms) continue;
				const runs = editor.doc.block(id)?.runs ?? [];
				const from = range.start.block === id ? range.start.offset : 0;
				const to = range.end.block === id ? range.end.offset : 1e9;
				let off = 0;
				let hit = false;
				bv.runSlots.forEach((slot, i) => {
					const run = runs[i];
					if (slot.key.startsWith('a:') && slot.el instanceof HTMLElement) {
						const on = off >= from && off + 1 <= to;
						applyAttrs(slot.el, { 'data-selected': on ? 'true' : null });
						if (on) hit = true;
					}
					off += run ? ('atom' in run ? 1 : run.text.length) : 0;
				});
				if (hit) nextAtoms.add(id);
			}
		}
		for (const id of prevAtomBlocks) {
			if (!nextAtoms.has(id)) {
				for (const s of views.get(id)?.runSlots ?? []) {
					if (s.key.startsWith('a:') && s.el instanceof HTMLElement)
						s.el.removeAttribute('data-selected');
				}
			}
		}
		prevAtomBlocks = nextAtoms;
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
			for (const cid of editor.doc.children(parent)) walk(cid);
		};
		walk(null);
		syncSelectionDecorations();
	};

	const syncParents = (ids: Iterable<BlockId>, base?: Iterable<BlockId | null>) => {
		const sync = new Set<BlockId | null>(base);
		for (const id of ids) {
			const block = editor.doc.block(id);
			if (!block) continue;
			const def = editor.blocks.get(block.type);
			const existing = views.get(id);
			if (!existing || existing.type !== block.type || existing.tag !== resolveTag(def, block)) {
				if (existing) destroyBlockView(id);
				buildBlockView(block);
				sync.add(block.parent).add(id);
			} else {
				if (shouldRenderContent(def) && !existing.el.contains(existing.contentEl)) {
					for (const n of [...existing.el.childNodes]) if (n !== existing.childrenEl) n.remove();
					existing.el.insertBefore(existing.contentEl, existing.childrenEl);
				}
				applyAttrs(existing.el, def?.blockAttrs?.(block));
				applyAttrs(existing.contentEl, def?.attrs?.(block));
				existing.island?.update?.(block);
				if (shouldRenderContent(def)) renderContent(existing, block);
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
		for (const id of [...views.keys()]) destroyBlockView(id);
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
