import { isCollapsed, orderedRange } from '../core/selection.js';
import type {
	BlockDef,
	BlockId,
	BlockRecord,
	ChangeReport,
	ContentRun,
	Editor,
	MarkDef,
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
	if (!attrs) return;
	for (const [k, v] of Object.entries(attrs)) {
		if (v === null || v === undefined) el.removeAttribute(k);
		else el.setAttribute(k, v);
	}
};

const markEntries = (marks?: Marks): [string, unknown][] =>
	marks
		? Object.entries(marks)
				.filter(([, v]) => v !== undefined && v !== null && v !== false)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

const runKey = (r: ContentRun): string =>
	'atom' in r
		? `a:${r.id}:${r.type}:${JSON.stringify(r.data ?? null)}`
		: `t:${JSON.stringify(markEntries(r.marks))}`;

/**
 * Synchronous, incremental imperative DOM renderer (0 KB Svelte):
 * - Renders standard blocks and marks as native DOM elements directly.
 * - Option 2A: Any mark with `mount(host, { value, slot })` mounts a framework island
 *   around a live imperative text slot; text edits update `textNode.data` in place
 *   without unmounting the island (zero IME breakage).
 * - Any block or atom with `mount(...)` mounts a framework island for rich custom UI.
 */
export const createRenderer = (editor: Editor, host: HTMLElement) => {
	const views = new Map<BlockId, BlockView>();
	let placeholderEl: HTMLElement | null = null;
	const doc = host.ownerDocument;

	const disposeRunSlot = (slot: RunSlot) => {
		for (const fn of slot.cleanups) fn();
		slot.cleanups.length = 0;
	};

	const buildMarkElement = (
		name: string,
		value: unknown,
		inner: Node,
		cleanups: (() => void)[]
	): { el: HTMLElement; innerHost: HTMLElement; isIsland: boolean } => {
		const def: MarkDef | undefined = editor.marks.get(name);
		if (def?.mount) {
			const wrapper = doc.createElement('span');
			wrapper.setAttribute('data-edytor-mark', name);
			wrapper.style.display = 'contents';
			const slot = doc.createElement('span');
			slot.setAttribute('data-edytor-mark-slot', '');
			slot.style.display = 'contents';
			slot.appendChild(inner);
			const off = def.mount(wrapper, { value, slot });
			if (typeof off === 'function') cleanups.push(off);
			return { el: wrapper, innerHost: slot, isIsland: true };
		}
		const el = doc.createElement(def?.tag ?? 'span');
		el.setAttribute('data-edytor-mark', name);
		if (def?.class) el.className = def.class;
		if (def?.attrs) applyAttrs(el, def.attrs(value));
		el.appendChild(inner);
		return { el, innerHost: el, isIsland: false };
	};

	const createRunSlot = (run: ContentRun, blockId: BlockId): RunSlot => {
		const key = runKey(run);
		const cleanups: (() => void)[] = [];
		if ('atom' in run) {
			const def = editor.atoms.get(run.type);
			const el = doc.createElement(def?.tag ?? 'span');
			el.setAttribute(ATOM_ATTR, run.id);
			el.setAttribute('data-edytor-atom-type', run.type);
			el.contentEditable = 'false';
			if (def?.class) el.className = def.class;
			if (def?.mount) {
				const res = def.mount(el, { atom: run, blockId, editor });
				if (typeof res === 'function') cleanups.push(res);
				else if (res?.destroy) cleanups.push(res.destroy);
			} else {
				el.textContent = String(run.data?.label ?? run.type);
			}
			return { el, key, cleanups };
		}
		const textNode = doc.createTextNode(run.text);
		const active = markEntries(run.marks);
		let node: Node = textNode;
		let textHost: HTMLElement | undefined;
		let isIsland = false;
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			const built = buildMarkElement(name, value, node, cleanups);
			if (!textHost) textHost = built.innerHost;
			if (built.isIsland) isIsland = true;
			node = built.el;
		}
		return { el: node as HTMLElement | Text, key, textNode, textHost, isIsland, cleanups };
	};

	const repairSlot = (slot: RunSlot, run: ContentRun, blockId: BlockId): RunSlot => {
		if ('atom' in run || !slot.textNode) return slot;
		if (slot.textNode.data !== run.text) slot.textNode.data = run.text;
		const th = slot.textHost;
		if (!th) return slot;
		if (!(slot.el instanceof HTMLElement) || !slot.el.contains(th)) {
			disposeRunSlot(slot);
			return createRunSlot(run, blockId);
		}
		if (th.childNodes.length !== 1 || th.firstChild !== slot.textNode) {
			th.replaceChildren(slot.textNode);
		}
		if (!slot.isIsland && slot.el !== th && slot.el.textContent !== run.text) {
			disposeRunSlot(slot);
			return createRunSlot(run, blockId);
		}
		return slot;
	};

	const renderContent = (bv: BlockView, block: BlockRecord) => {
		const def = editor.blocks.get(block.type);
		const runs = def?.decorateRuns ? def.decorateRuns(block) : block.runs;
		const contentEl = bv.contentEl;

		// Empty block needs a single <br> so the browser places a visible caret inside
		if (!runs.length) {
			for (const s of bv.runSlots) disposeRunSlot(s);
			bv.runSlots = [];
			bv.hasAtoms = false;
			if (contentEl.childNodes.length !== 1 || contentEl.firstChild?.nodeName !== 'BR') {
				contentEl.replaceChildren(doc.createElement('br'));
			}
			return;
		}

		// Trailing '\n' at end of block needs a trailing <br> so browsers display the empty line & caret.
		const lastRun = runs[runs.length - 1];
		const needsTrailingBr = !!lastRun && !('atom' in lastRun) && lastRun.text.endsWith('\n');
		const syncTrailingBr = () => {
			const expectedCount = bv.runSlots.length + (needsTrailingBr ? 1 : 0);
			let aligned = contentEl.childNodes.length === expectedCount;
			for (let i = 0; aligned && i < bv.runSlots.length; i++) {
				if (contentEl.childNodes[i] !== bv.runSlots[i]!.el) aligned = false;
			}
			if (aligned && needsTrailingBr) {
				const last = contentEl.lastChild as HTMLElement | null;
				if (
					!last ||
					last.nodeName !== 'BR' ||
					last.getAttribute('data-edytor-trailing-br') !== 'true'
				) {
					aligned = false;
				}
			}
			if (!aligned) {
				const nodes: Node[] = bv.runSlots.map((s) => s.el);
				if (needsTrailingBr) {
					const br = doc.createElement('br');
					br.setAttribute('data-edytor-trailing-br', 'true');
					nodes.push(br);
				}
				contentEl.replaceChildren(...nodes);
			}
		};

		// Fast-path: identical mark structure -> patch & repair textNode in place (preserves IME & mark islands!)
		if (
			bv.runSlots.length === runs.length &&
			bv.runSlots.every((slot, i) => slot.key === runKey(runs[i]!))
		) {
			for (let i = 0; i < runs.length; i++) {
				bv.runSlots[i] = repairSlot(bv.runSlots[i]!, runs[i]!, block.id);
			}
			syncTrailingBr();
			return;
		}

		// Reconcile changed runs: reuse unchanged slots by key where possible
		const nextSlots: RunSlot[] = [];
		const used = new Set<number>();
		for (const r of runs) {
			const k = runKey(r);
			let reuseIdx = -1;
			for (let i = 0; i < bv.runSlots.length; i++) {
				if (!used.has(i) && bv.runSlots[i]!.key === k) {
					reuseIdx = i;
					break;
				}
			}
			if (reuseIdx >= 0) {
				used.add(reuseIdx);
				nextSlots.push(repairSlot(bv.runSlots[reuseIdx]!, r, block.id));
			} else {
				nextSlots.push(createRunSlot(r, block.id));
			}
		}
		for (let i = 0; i < bv.runSlots.length; i++) {
			if (!used.has(i)) disposeRunSlot(bv.runSlots[i]!);
		}
		bv.runSlots = nextSlots;
		bv.hasAtoms = nextSlots.some((s) => s.key.startsWith('a:'));
		syncTrailingBr();
	};

	const makeChildrenEl = () => {
		const d = doc.createElement('div');
		d.setAttribute('data-edytor-children', '');
		return d;
	};

	const buildBlockView = (block: BlockRecord): BlockView => {
		const def: BlockDef | undefined = editor.blocks.get(block.type);
		const tag = resolveTag(def, block);
		const el = doc.createElement('div');
		el.id = `block-${block.id}`;
		el.setAttribute(BLOCK_ATTR, block.id);
		el.setAttribute('data-edytor-type', block.type);
		if (def?.blockAttrs) applyAttrs(el, def.blockAttrs(block));

		const contentEl = doc.createElement(tag);
		contentEl.setAttribute(CONTENT_ATTR, '');
		if (def?.role?.void && def.hasCaption) {
			el.contentEditable = 'false';
			contentEl.contentEditable = editor.readonly ? 'false' : 'true';
		}
		if (shouldRenderContent(def)) contentEl.style.whiteSpace = 'pre-wrap';
		if (def?.class) contentEl.className = def.class;
		if (def?.attrs) applyAttrs(contentEl, def.attrs(block));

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

	let prevSelectedBlocks = new Set<BlockId>();
	let prevPlaceholderBlock: BlockId | null = null;
	let prevPlaceholderText: string | null = null;
	let prevAtomSelectedBlocks = new Set<BlockId>();

	const destroyBlockView = (id: BlockId) => {
		const bv = views.get(id);
		if (!bv) return;
		for (const s of bv.runSlots) disposeRunSlot(s);
		bv.island?.destroy?.();
		bv.el.remove();
		views.delete(id);
		prevSelectedBlocks.delete(id);
		prevAtomSelectedBlocks.delete(id);
		if (prevPlaceholderBlock === id) {
			prevPlaceholderBlock = null;
			prevPlaceholderText = null;
		}
	};

	const ensureBlockView = (id: BlockId): BlockView | null => {
		const block = editor.doc.block(id);
		if (!block) return null;
		const def = editor.blocks.get(block.type);
		const nextTag = resolveTag(def, block);
		const existing = views.get(id);
		if (existing && existing.type === block.type && existing.tag === nextTag) return existing;
		if (existing) destroyBlockView(id);
		return buildBlockView(block);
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
				if (!kids.length) {
					pbv.childrenEl?.remove();
					pbv.childrenEl = null;
					return;
				}
				pbv.childrenEl ??= pbv.el.appendChild(makeChildrenEl());
			}
			container = pbv.childrenEl;
			if (!container) return;
		}

		if (parent === null && kids.length === 0) {
			for (const id of [...views.keys()]) destroyBlockView(id);
			if (!placeholderEl) {
				placeholderEl = doc.createElement('p');
				placeholderEl.setAttribute('data-edytor-empty', '');
				if (editor.placeholder) placeholderEl.setAttribute('data-placeholder', editor.placeholder);
				placeholderEl.appendChild(doc.createElement('br'));
			}
			host.replaceChildren(placeholderEl);
			return;
		}
		if (parent === null && placeholderEl) {
			placeholderEl.remove();
			placeholderEl = null;
		}

		const desired: HTMLElement[] = [];
		for (const cid of kids) {
			const bv = views.get(cid) ?? ensureBlockView(cid);
			if (bv) desired.push(bv.el);
		}

		// Minimal DOM reorder: walk sibling pointers so untouched nodes stay in place without NodeList indexing
		let cur = container.firstChild;
		for (let i = 0; i < desired.length; i++) {
			const want = desired[i]!;
			if (cur === want) {
				cur = cur.nextSibling;
			} else {
				container.insertBefore(want, cur);
			}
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
				if (def?.role?.void && def.hasCaption) {
					bv.contentEl.contentEditable = ce;
				}
				bv.island?.update?.(block);
			}
			syncSelectionDecorations();
		}
		lastReadonly = ro;
	};

	const placeholderForBlock = (block: BlockRecord, def: BlockDef | undefined): string | null => {
		if (editor.readonly) return null;
		if (block.type === editor.defaultBlockType && editor.placeholder) return editor.placeholder;
		const p = def?.placeholder;
		return typeof p === 'function' ? p(block) : (p ?? null);
	};

	const setBlockSelected = (id: BlockId, on: boolean) => {
		const el = views.get(id)?.el;
		if (!el) return;
		for (const a of ['data-edytor-selected', 'aria-selected']) {
			if (on) el.setAttribute(a, 'true');
			else el.removeAttribute(a);
		}
	};

	const clearAtomSelection = (id: BlockId) => {
		const bv = views.get(id);
		if (!bv) return;
		for (const slot of bv.runSlots) {
			if (slot.key.startsWith('a:') && slot.el instanceof HTMLElement) {
				slot.el.removeAttribute('data-selected');
			}
		}
	};

	const syncSelectionDecorations = () => {
		const sel = editor.selection;

		// 1. Block selection highlights — O(|prev| + |next|), zero work during normal typing
		if (sel?.kind === 'blocks') {
			const next = new Set<BlockId>();
			for (const id of sel.ids) {
				if (!views.has(id)) continue;
				next.add(id);
				if (!prevSelectedBlocks.has(id)) setBlockSelected(id, true);
			}
			for (const id of prevSelectedBlocks) if (!next.has(id)) setBlockSelected(id, false);
			prevSelectedBlocks = next;
		} else if (prevSelectedBlocks.size) {
			for (const id of prevSelectedBlocks) setBlockSelected(id, false);
			prevSelectedBlocks.clear();
		}

		// 2. Focused empty-block placeholder — O(1)
		const collapsedBlock = sel?.kind === 'range' && isCollapsed(sel) ? sel.anchor.block : null;
		const targetBv = collapsedBlock ? views.get(collapsedBlock) : undefined;
		const targetBlock = targetBv ? editor.doc.block(collapsedBlock!) : undefined;
		const targetDef = targetBlock ? editor.blocks.get(targetBlock.type) : undefined;
		const nextPh =
			targetBlock &&
			!targetDef?.role?.void &&
			!targetDef?.role?.container &&
			editor.doc.lengthOf(collapsedBlock!) === 0
				? placeholderForBlock(targetBlock, targetDef)
				: null;

		if (prevPlaceholderBlock && (prevPlaceholderBlock !== collapsedBlock || !nextPh)) {
			const pb = editor.doc.block(prevPlaceholderBlock);
			const pd = pb ? editor.blocks.get(pb.type) : undefined;
			if (!pd?.role?.void && !pd?.role?.container) {
				views.get(prevPlaceholderBlock)?.contentEl.removeAttribute('data-placeholder');
			}
			prevPlaceholderBlock = prevPlaceholderText = null;
		}
		if (
			collapsedBlock &&
			targetBv &&
			nextPh &&
			(prevPlaceholderBlock !== collapsedBlock || prevPlaceholderText !== nextPh)
		) {
			targetBv.contentEl.setAttribute('data-placeholder', nextPh);
			prevPlaceholderBlock = collapsedBlock;
			prevPlaceholderText = nextPh;
		}

		// 3. Inline atoms covered by an active non-collapsed range — O(|range| + |prevAtoms|)
		const range = sel?.kind === 'range' && !isCollapsed(sel) ? orderedRange(editor.doc, sel) : null;
		if (!range) {
			if (prevAtomSelectedBlocks.size) {
				for (const id of prevAtomSelectedBlocks) clearAtomSelection(id);
				prevAtomSelectedBlocks.clear();
			}
			return;
		}

		const nextAtoms = new Set<BlockId>();
		const markBlockAtoms = (id: BlockId) => {
			const bv = views.get(id);
			if (!bv?.hasAtoms) return;
			const runs = editor.doc.block(id)?.runs ?? [];
			const from = range.start.block === id ? range.start.offset : 0;
			const to = range.end.block === id ? range.end.offset : 1e9;
			let off = 0;
			let hit = false;
			for (let i = 0; i < bv.runSlots.length; i++) {
				const slot = bv.runSlots[i]!;
				const run = runs[i];
				if (slot.key.startsWith('a:') && slot.el instanceof HTMLElement) {
					if (off >= from && off + 1 <= to) {
						slot.el.setAttribute('data-selected', 'true');
						hit = true;
					} else {
						slot.el.removeAttribute('data-selected');
					}
				}
				off += run ? ('atom' in run ? 1 : run.text.length) : 0;
			}
			if (hit) nextAtoms.add(id);
		};

		if (range.start.block === range.end.block) {
			markBlockAtoms(range.start.block);
		} else {
			const ord = editor.doc.order();
			const s = editor.doc.indexOf(range.start.block);
			const e = editor.doc.indexOf(range.end.block);
			if (s >= 0 && e >= s) for (let i = s; i <= e; i++) markBlockAtoms(ord[i]!);
		}
		for (const id of prevAtomSelectedBlocks) if (!nextAtoms.has(id)) clearAtomSelection(id);
		prevAtomSelectedBlocks = nextAtoms;
	};

	let caretAnchorEl: HTMLElement | null = null;
	const caretAnchor = {
		clear() {
			caretAnchorEl?.remove();
			caretAnchorEl = null;
		},
		place(parent: Node, before: Node | null): Text {
			caretAnchorEl?.remove();
			const span = doc.createElement('span');
			span.setAttribute(CARET_ANCHOR_ATTR, 'true');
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

	const patch = (change: ChangeReport, skipBlock?: BlockId | null) => {
		syncReadonly();
		for (const id of change.removed) destroyBlockView(id);
		const parentsToSync = new Set<BlockId | null>(change.orderChanged);
		for (const id of change.dirty) {
			if (id === skipBlock) continue;
			const block = editor.doc.block(id);
			if (!block) continue;
			const def = editor.blocks.get(block.type);
			const nextTag = resolveTag(def, block);
			const existing = views.get(id);
			if (!existing || existing.type !== block.type || existing.tag !== nextTag) {
				const bv = ensureBlockView(id);
				if (bv) {
					parentsToSync.add(block.parent);
					parentsToSync.add(id);
				}
			} else {
				if (def?.blockAttrs) applyAttrs(existing.el, def.blockAttrs(block));
				if (def?.attrs) applyAttrs(existing.contentEl, def.attrs(block));
				existing.island?.update?.(block);
				if (shouldRenderContent(def)) renderContent(existing, block);
			}
		}
		for (const p of parentsToSync) syncChildren(p);
		syncSelectionDecorations();
	};

	const reconcileBlock = (id: BlockId) => {
		const block = editor.doc.block(id);
		const bv = views.get(id);
		const def = block ? editor.blocks.get(block.type) : undefined;
		if (block && bv && shouldRenderContent(def)) renderContent(bv, block);
	};

	const destroy = () => {
		for (const id of [...views.keys()]) destroyBlockView(id);
		prevSelectedBlocks.clear();
		prevAtomSelectedBlocks.clear();
		prevPlaceholderBlock = null;
		prevPlaceholderText = null;
		placeholderEl?.remove();
		placeholderEl = null;
	};

	return {
		renderAll,
		patch,
		reconcileBlock,
		syncSelectionDecorations,
		syncReadonly,
		caretAnchor,
		contentOf: (id: BlockId) => views.get(id)?.contentEl,
		blockOf: (id: BlockId) => views.get(id)?.el,
		destroy
	};
};
