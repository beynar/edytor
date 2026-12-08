import { caret } from '../core/selection.js';
import { UNTITLED } from '../labels.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { bindEvents, blockElOf, elOf } from '../view/domSelection.js';
import { domEl } from './dom.js';

export type TocEntry = {
	readonly id: BlockId;
	readonly level: number;
	readonly text: string;
};

export type TocController = {
	entries(): readonly TocEntry[];
	jumpTo(id: BlockId): boolean;
	subscribe(fn: (entries: readonly TocEntry[]) => void): () => void;
	destroy(): void;
};

const clampLevel = (raw: unknown): number => {
	const n = Number(raw ?? 1);
	return Number.isFinite(n) ? Math.min(6, Math.max(1, Math.floor(n))) : 1;
};

const scrollBlockIntoView = (id: BlockId, scope?: ParentNode | null): void => {
	const root = scope ?? globalThis.document;
	if (root) blockElOf(root as HTMLElement, id)?.scrollIntoView?.({ block: 'nearest' });
};

const sameEntries = (a: readonly TocEntry[], b: readonly TocEntry[]): boolean =>
	a.length === b.length &&
	a.every((e, i) => e.id === b[i]!.id && e.level === b[i]!.level && e.text === b[i]!.text);

const entryOf = (doc: DocView, id: BlockId): TocEntry | null => {
	const blk = doc.block(id);
	return blk?.type === 'heading'
		? { id, level: clampLevel(blk.data?.level), text: doc.textOf(id) }
		: null;
};

/** Derive Table of Contents entries from all `heading` blocks in document display order. */
export const tocEntries = (doc: DocView): TocEntry[] =>
	doc
		.order()
		.map((id) => entryOf(doc, id))
		.filter(Boolean) as TocEntry[];

/** Headless Table of Contents controller that updates heading entries incrementally in O(|dirty| + |headings|). */
export const createTocController = (editor: Editor): TocController => {
	const headingMap = new Map(tocEntries(editor.doc).map((e) => [e.id, e]));
	const ordered = () =>
		[...headingMap.values()].sort((a, b) => editor.doc.indexOf(a.id) - editor.doc.indexOf(b.id));
	let current = ordered();
	const listeners = new Set<(entries: readonly TocEntry[]) => void>();

	const offChange = editor.onChange((change) => {
		let touched = false;
		for (const id of change.removed) if (headingMap.delete(id)) touched = true;
		for (const id of change.dirty) {
			const next = entryOf(editor.doc, id);
			const prev = headingMap.get(id);
			if (next) {
				if (!prev || prev.level !== next.level || prev.text !== next.text)
					(headingMap.set(id, next), (touched = true));
			} else if (headingMap.delete(id)) touched = true;
		}
		if (!touched && !(change.orderChanged.size && headingMap.size > 1)) return;
		const next = ordered();
		if (sameEntries(current, next)) return;
		current = next;
		for (const fn of listeners) fn(current);
	});

	return {
		entries: () => current,
		jumpTo: (id) =>
			!!editor.doc.block(id) && (editor.setSelection(caret(id, 0)), scrollBlockIntoView(id), true),
		subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
		destroy: () => (offChange(), headingMap.clear(), listeners.clear())
	};
};

/** Plugin registering a live `toc` void block that renders heading links and updates on heading changes. */
export const tocPlugin = (): Plugin => () => ({
	blocks: {
		toc: {
			tag: 'nav',
			role: { void: true },
			mount(host, { editor }) {
				const doc = host.ownerDocument;
				const nav = domEl(doc, 'nav', { 'data-edytor-toc': '', 'aria-label': 'Table of contents' });
				const list = nav.appendChild(domEl(doc, 'ul', { 'data-edytor-toc-list': '' }));
				host.appendChild(nav);

				const ctrl = createTocController(editor);
				const linkOf = (t: EventTarget | null) => elOf(t)?.closest('[data-edytor-toc-link]');
				const stop = (e: Event) => {
					if (!linkOf(e.target)) return;
					e.preventDefault();
					e.stopPropagation();
				};
				const offEv = bindEvents(list, [
					['pointerdown', stop],
					['mousedown', stop],
					[
						'click',
						(e) => {
							const id = linkOf(e.target)?.getAttribute('data-edytor-toc-link');
							if (!id) return;
							stop(e);
							editor.setSelection(caret(id, 0));
							scrollBlockIntoView(id, host.closest('[data-edytor]') ?? doc);
						}
					]
				]);

				const render = (items: readonly TocEntry[]) => {
					const frag = doc.createDocumentFragment();
					for (const item of items) {
						const lvl = String(item.level);
						const li = domEl(doc, 'li', { 'data-edytor-toc-item': '', 'data-level': lvl });
						li.appendChild(
							domEl(
								doc,
								'a',
								{
									href: `#${encodeURIComponent(item.id)}`,
									'data-edytor-toc-link': item.id,
									'data-level': lvl
								},
								item.text || UNTITLED
							)
						);
						frag.appendChild(li);
					}
					list.replaceChildren(frag);
				};

				const off = ctrl.subscribe(render);
				render(ctrl.entries());

				return {
					destroy: () => (offEv(), off(), ctrl.destroy(), nav.remove())
				};
			}
		}
	}
});
