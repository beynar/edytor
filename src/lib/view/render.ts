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
	childrenEl: HTMLElement;
	runSlots: RunSlot[];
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
		syncTrailingBr();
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

		const childrenEl = doc.createElement('div');
		childrenEl.setAttribute('data-edytor-children', '');

		let island: BlockView['island'];
		if (def?.mount) {
			const res = def.mount(el, {
				block,
				editor,
				contentSlot: contentEl,
				childrenSlot: childrenEl
			});
			if (typeof res === 'function') island = { destroy: res };
			else if (res) island = res;
		} else if (def?.role?.container) {
			el.appendChild(childrenEl);
		} else if (def?.role?.void) {
			el.contentEditable = 'false';
			el.appendChild(contentEl);
		} else {
			el.append(contentEl, childrenEl);
		}

		const bv: BlockView = {
			id: block.id,
			type: block.type,
			tag,
			el,
			contentEl,
			childrenEl,
			runSlots: [],
			island
		};
		if (shouldRenderContent(def)) renderContent(bv, block);
		views.set(block.id, bv);
		return bv;
	};

	const destroyBlockView = (id: BlockId) => {
		const bv = views.get(id);
		if (!bv) return;
		for (const s of bv.runSlots) disposeRunSlot(s);
		bv.island?.destroy?.();
		bv.el.remove();
		views.delete(id);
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
		const container = parent === null ? host : views.get(parent)?.childrenEl;
		if (!container) return;
		const kids = editor.doc.children(parent);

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
			const bv = ensureBlockView(cid);
			if (bv) desired.push(bv.el);
		}

		// Minimal DOM reorder: only touch children that are actually out of place
		for (let i = 0; i < desired.length; i++) {
			const want = desired[i]!;
			if (container.childNodes[i] !== want) {
				container.insertBefore(want, container.childNodes[i] ?? null);
			}
		}
		while (container.childNodes.length > desired.length) {
			container.lastChild?.remove();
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

	const placeholderForBlock = (block: BlockRecord): string | null => {
		if (editor.readonly) return null;
		switch (block.type) {
			case 'paragraph':
				return editor.placeholder || "Type '/' for commands…";
			case 'heading':
				return `Heading ${block.data?.level ?? 1}`;
			case 'quote':
				return 'Empty quote';
			case 'todo':
				return 'To-do';
			case 'toggle':
				return 'Toggle';
			case 'callout':
				return 'Type something…';
			case 'bullet':
			case 'ordered':
				return 'List';
			default:
				return null;
		}
	};

	const syncSelectionDecorations = () => {
		const sel = editor.selection;
		const selSet = sel?.kind === 'blocks' ? new Set(sel.ids) : null;
		const range = sel?.kind === 'range' ? orderedRange(editor.doc, sel) : null;
		const collapsedBlock = sel?.kind === 'range' && isCollapsed(sel) ? sel.anchor.block : null;

		for (const [id, bv] of views) {
			if (selSet?.has(id)) {
				bv.el.setAttribute('data-edytor-selected', 'true');
				bv.el.setAttribute('aria-selected', 'true');
			} else {
				bv.el.removeAttribute('data-edytor-selected');
				bv.el.removeAttribute('aria-selected');
			}

			// Focused empty-block placeholder (unless block has its own managed placeholder, e.g. image caption)
			const block = editor.doc.block(id);
			const def = block ? editor.blocks.get(block.type) : undefined;
			if (block && !def?.role?.void && !def?.role?.container) {
				const ph =
					collapsedBlock === id && editor.doc.lengthOf(id) === 0
						? placeholderForBlock(block)
						: null;
				if (ph) bv.contentEl.setAttribute('data-placeholder', ph);
				else bv.contentEl.removeAttribute('data-placeholder');
			}

			// Mark inline atoms covered by an active range selection with `data-selected="true"`
			if (bv.runSlots.some((s) => s.key.startsWith('a:'))) {
				let off = 0;
				const runs = block?.runs ?? [];
				const inBlock =
					range &&
					(range.start.block === id ||
						range.end.block === id ||
						(editor.doc.indexOf(id) > editor.doc.indexOf(range.start.block) &&
							editor.doc.indexOf(id) < editor.doc.indexOf(range.end.block)));
				const from = !inBlock ? -1 : range!.start.block === id ? range!.start.offset : 0;
				const to = !inBlock
					? -1
					: range!.end.block === id
						? range!.end.offset
						: Number.POSITIVE_INFINITY;
				for (let i = 0; i < bv.runSlots.length; i++) {
					const slot = bv.runSlots[i]!;
					const run = runs[i];
					const len = run ? ('atom' in run ? 1 : run.text.length) : 0;
					if (slot.key.startsWith('a:') && slot.el instanceof HTMLElement) {
						if (inBlock && off >= from && off + 1 <= to) {
							slot.el.setAttribute('data-selected', 'true');
						} else {
							slot.el.removeAttribute('data-selected');
						}
					}
					off += len;
				}
			}
		}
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

	const patch = (change: ChangeReport) => {
		syncReadonly();
		for (const id of change.removed) destroyBlockView(id);
		for (const id of change.dirty) {
			const block = editor.doc.block(id);
			if (!block) continue;
			const def = editor.blocks.get(block.type);
			const nextTag = resolveTag(def, block);
			const existing = views.get(id);
			if (!existing || existing.type !== block.type || existing.tag !== nextTag) {
				const bv = ensureBlockView(id);
				if (bv) {
					syncChildren(block.parent);
					syncChildren(id);
				}
			} else {
				if (def?.blockAttrs) applyAttrs(existing.el, def.blockAttrs(block));
				if (def?.attrs) applyAttrs(existing.contentEl, def.attrs(block));
				existing.island?.update?.(block);
				if (shouldRenderContent(def)) renderContent(existing, block);
			}
		}
		for (const p of change.orderChanged) syncChildren(p);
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
