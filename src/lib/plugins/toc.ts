import { caret } from '../core/selection.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { UNTITLED } from '../labels.js';
import { clamp, closest } from '../utils/dom.js';
import { bindEvents, blockElOf, edAttr, ga } from '../view/domSelection.js';
import { domEl, stopEv } from './dom.js';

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

const TOC = edAttr('toc');
const LINK = `${TOC}-link`;
const sameEntry = (a: TocEntry | undefined, b: TocEntry) =>
	!!a && a.id === b.id && a.level === b.level && a.text === b.text;

const scrollTo = (id: BlockId, scope: ParentNode | null = globalThis.document) => (
	scope && blockElOf(scope as HTMLElement, id)?.scrollIntoView?.({ block: 'nearest' }),
	true
);

const entryOf = (doc: DocView, id: BlockId): TocEntry | null => {
	const blk = doc.block(id);
	if (blk?.type !== 'heading') return null;
	const n = Number(blk.data?.level ?? 1);
	return {
		id,
		level: Number.isFinite(n) ? clamp(Math.floor(n), 1, 6) : 1,
		text: doc.textOf(id)
	};
};

/** Derive Table of Contents entries from all `heading` blocks in document display order. */
export const tocEntries = (doc: DocView): TocEntry[] =>
	doc.order().flatMap((id) => {
		const e = entryOf(doc, id);
		return e ? [e] : [];
	});

/** Headless Table of Contents controller that updates heading entries incrementally in O(|dirty| + |headings|). */
export const createTocController = (editor: Editor): TocController => {
	const { doc } = editor;
	const headingMap = new Map(tocEntries(doc).map((e) => [e.id, e]));
	const ordered = () =>
		[...headingMap.values()].sort((a, b) => doc.indexOf(a.id) - doc.indexOf(b.id));
	let current = ordered();
	const listeners = new Set<(entries: readonly TocEntry[]) => void>();

	const offChange = editor.onChange((change) => {
		let touched = false;
		for (const id of change.removed) if (headingMap.delete(id)) touched = true;
		for (const id of change.dirty) {
			const next = entryOf(doc, id);
			if (
				next
					? !sameEntry(headingMap.get(id), next) && headingMap.set(id, next)
					: headingMap.delete(id)
			)
				touched = true;
		}
		if (!touched && !(change.orderChanged.size && headingMap.size > 1)) return;
		const next = ordered();
		if (current.length === next.length && current.every((e, i) => sameEntry(e, next[i]!))) return;
		current = next;
		for (const fn of listeners) fn(current);
	});

	return {
		entries: () => current,
		jumpTo: (id) => !!doc.block(id) && (editor.setSelection(caret(id, 0)), scrollTo(id)),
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
				const nav = domEl(doc, 'nav', { [TOC]: '', 'aria-label': 'Table of contents' });
				const list = nav.appendChild(domEl(doc, 'ul', { [`${TOC}-list`]: '' }));
				host.appendChild(nav);

				const ctrl = createTocController(editor);
				const linkOf = (t: EventTarget | null) => closest(t, `[${LINK}]`);
				const stop = (e: Event) => void (linkOf(e.target) && stopEv(e));
				const offEv = bindEvents(list, [
					['pointerdown', stop],
					['mousedown', stop],
					[
						'click',
						(e) => {
							const id = ga(linkOf(e.target), LINK);
							if (id)
								(stopEv(e),
									editor.setSelection(caret(id, 0)),
									scrollTo(id, host.closest('[data-edytor]') ?? doc));
						}
					]
				]);

				const render = (items: readonly TocEntry[]) =>
					list.replaceChildren(
						...items.map((item) => {
							const lvl = String(item.level);
							const li = domEl(doc, 'li', { [`${TOC}-item`]: '', 'data-level': lvl });
							li.appendChild(
								domEl(
									doc,
									'a',
									{ href: `#${encodeURIComponent(item.id)}`, [LINK]: item.id, 'data-level': lvl },
									item.text || UNTITLED
								)
							);
							return li;
						})
					);

				const off = ctrl.subscribe(render);
				render(ctrl.entries());

				return {
					destroy: () => (offEv(), off(), ctrl.destroy(), nav.remove())
				};
			}
		}
	}
});
