import type {
	AtomRun,
	BlockDef,
	BlockId,
	BlockRecord,
	ChangeReport,
	ContentRun,
	Editor,
	MarkDef,
	Marks
} from '../core/types.js';
import { ATOM_ATTR, BLOCK_ATTR, CONTENT_ATTR } from './domSelection.js';

type RunSlot = {
	el: HTMLElement | Text;
	key: string;
	textNode?: Text;
	cleanups: (() => void)[];
};

type BlockView = {
	id: BlockId;
	type: string;
	el: HTMLElement;
	contentEl: HTMLElement;
	childrenEl: HTMLElement;
	runSlots: RunSlot[];
	island?: { update?: (block: BlockRecord) => void; destroy?: () => void };
};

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
	): HTMLElement => {
		const def: MarkDef | undefined = editor.marks.get(name);
		if (def?.mount) {
			const wrapper = doc.createElement('span');
			wrapper.setAttribute('data-v9-mark', name);
			wrapper.style.display = 'contents';
			const slot = doc.createElement('span');
			slot.setAttribute('data-v9-mark-slot', '');
			slot.style.display = 'contents';
			slot.appendChild(inner);
			const off = def.mount(wrapper, { value, slot });
			if (typeof off === 'function') cleanups.push(off);
			return wrapper;
		}
		const el = doc.createElement(def?.tag ?? 'span');
		el.setAttribute('data-v9-mark', name);
		if (def?.class) el.className = def.class;
		if (def?.attrs) applyAttrs(el, def.attrs(value));
		el.appendChild(inner);
		return el;
	};

	const createRunSlot = (run: ContentRun, blockId: BlockId): RunSlot => {
		const key = runKey(run);
		const cleanups: (() => void)[] = [];
		if ('atom' in run) {
			const def = editor.atoms.get(run.type);
			const el = doc.createElement(def?.tag ?? 'span');
			el.setAttribute(ATOM_ATTR, run.id);
			el.setAttribute('data-v9-atom-type', run.type);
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
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			node = buildMarkElement(name, value, node, cleanups);
		}
		return { el: node as HTMLElement | Text, key, textNode, cleanups };
	};

	const renderContent = (bv: BlockView, block: BlockRecord) => {
		const runs = block.runs;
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

		// Fast-path: identical mark structure -> patch textNode.data in place (preserves IME & mark islands!)
		if (
			bv.runSlots.length === runs.length &&
			bv.runSlots.every((slot, i) => slot.key === runKey(runs[i]!))
		) {
			for (let i = 0; i < runs.length; i++) {
				const r = runs[i]!;
				const slot = bv.runSlots[i]!;
				if (!('atom' in r) && slot.textNode && slot.textNode.data !== r.text) {
					slot.textNode.data = r.text;
				}
			}
			// Ensure DOM children still match slots (in case browser deleted/mangled a node)
			let aligned = contentEl.childNodes.length === bv.runSlots.length;
			for (let i = 0; aligned && i < bv.runSlots.length; i++) {
				if (contentEl.childNodes[i] !== bv.runSlots[i]!.el) aligned = false;
			}
			if (!aligned) contentEl.replaceChildren(...bv.runSlots.map((s) => s.el));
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
				const slot = bv.runSlots[reuseIdx]!;
				if (!('atom' in r) && slot.textNode && slot.textNode.data !== r.text) {
					slot.textNode.data = r.text;
				}
				nextSlots.push(slot);
			} else {
				nextSlots.push(createRunSlot(r, block.id));
			}
		}
		for (let i = 0; i < bv.runSlots.length; i++) {
			if (!used.has(i)) disposeRunSlot(bv.runSlots[i]!);
		}
		bv.runSlots = nextSlots;
		contentEl.replaceChildren(...nextSlots.map((s) => s.el));
	};

	const buildBlockView = (block: BlockRecord): BlockView => {
		const def: BlockDef | undefined = editor.blocks.get(block.type);
		const el = doc.createElement('div');
		el.setAttribute(BLOCK_ATTR, block.id);
		el.setAttribute('data-v9-type', block.type);

		const contentEl = doc.createElement(def?.tag ?? 'p');
		contentEl.setAttribute(CONTENT_ATTR, '');
		if (def?.class) contentEl.className = def.class;
		if (def?.attrs) applyAttrs(contentEl, def.attrs(block));

		const childrenEl = doc.createElement('div');
		childrenEl.setAttribute('data-v9-children', '');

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
		} else if (def?.role?.void) {
			el.contentEditable = 'false';
			el.appendChild(contentEl);
		} else {
			el.append(contentEl, childrenEl);
		}

		const bv: BlockView = {
			id: block.id,
			type: block.type,
			el,
			contentEl,
			childrenEl,
			runSlots: [],
			island
		};
		if (!def?.role?.void) renderContent(bv, block);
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
		const existing = views.get(id);
		if (existing && existing.type === block.type) return existing;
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
				placeholderEl.setAttribute('data-v9-empty', '');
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

	const renderAll = () => {
		const walk = (parent: BlockId | null) => {
			syncChildren(parent);
			for (const cid of editor.doc.children(parent)) walk(cid);
		};
		walk(null);
	};

	const patch = (change: ChangeReport) => {
		for (const id of change.removed) destroyBlockView(id);
		for (const id of change.dirty) {
			const block = editor.doc.block(id);
			if (!block) continue;
			const existing = views.get(id);
			if (!existing || existing.type !== block.type) {
				const bv = ensureBlockView(id);
				if (bv) {
					syncChildren(block.parent);
					syncChildren(id);
				}
			} else {
				const def = editor.blocks.get(block.type);
				if (def?.attrs) applyAttrs(existing.contentEl, def.attrs(block));
				existing.island?.update?.(block);
				if (!def?.role?.void) renderContent(existing, block);
			}
		}
		for (const p of change.orderChanged) syncChildren(p);
		// Sync block selection attributes
		const sel = editor.selection;
		const selSet = sel?.kind === 'blocks' ? new Set(sel.ids) : null;
		for (const [id, bv] of views) {
			if (selSet?.has(id)) bv.el.setAttribute('data-v9-selected', 'true');
			else bv.el.removeAttribute('data-v9-selected');
		}
	};

	const reconcileBlock = (id: BlockId) => {
		const block = editor.doc.block(id);
		const bv = views.get(id);
		if (block && bv && !editor.roleOf(block.type)?.void) renderContent(bv, block);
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
		contentOf: (id: BlockId) => views.get(id)?.contentEl,
		blockOf: (id: BlockId) => views.get(id)?.el,
		destroy
	};
};
