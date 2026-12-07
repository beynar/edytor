import { caret } from '../core/selection.js';
import { tocEnglish } from '../labels.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { BLOCK_ATTR } from '../view/domSelection.js';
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
	const root = scope ?? (typeof document !== 'undefined' ? document : null);
	if (!root) return;
	try {
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
		(root.querySelector(`[${BLOCK_ATTR}="${safeId}"]`) as HTMLElement | null)?.scrollIntoView?.({
			block: 'nearest'
		});
	} catch {
		// Ignore selector/scroll failures in non-browser environments
	}
};

const sameEntries = (a: readonly TocEntry[], b: readonly TocEntry[]): boolean =>
	a.length === b.length &&
	a.every((e, i) => e.id === b[i]!.id && e.level === b[i]!.level && e.text === b[i]!.text);

/** Derive Table of Contents entries from all `heading` blocks in document display order. */
export const tocEntries = (doc: DocView): TocEntry[] => {
	const out: TocEntry[] = [];
	for (const id of doc.order()) {
		const blk = doc.block(id);
		if (blk && blk.type === 'heading') {
			out.push({ id, level: clampLevel(blk.data?.level), text: doc.textOf(id) });
		}
	}
	return out;
};

/** Headless Table of Contents controller that updates heading entries incrementally in O(|dirty| + |headings|). */
export const createTocController = (editor: Editor): TocController => {
	const headingMap = new Map<BlockId, TocEntry>();
	for (const e of tocEntries(editor.doc)) headingMap.set(e.id, e);
	const orderedEntries = (): TocEntry[] =>
		[...headingMap.values()].sort((a, b) => editor.doc.indexOf(a.id) - editor.doc.indexOf(b.id));
	let current: TocEntry[] = orderedEntries();
	const listeners = new Set<(entries: readonly TocEntry[]) => void>();

	const offChange = editor.onChange((change) => {
		let touched = false;
		for (const id of change.removed) {
			if (headingMap.delete(id)) touched = true;
		}
		for (const id of change.dirty) {
			const blk = editor.doc.block(id);
			if (blk && blk.type === 'heading') {
				const next: TocEntry = {
					id,
					level: clampLevel(blk.data?.level),
					text: editor.doc.textOf(id)
				};
				const prev = headingMap.get(id);
				if (!prev || prev.level !== next.level || prev.text !== next.text) {
					headingMap.set(id, next);
					touched = true;
				}
			} else if (headingMap.delete(id)) {
				touched = true;
			}
		}
		if (!touched && !(change.orderChanged.size > 0 && headingMap.size > 1)) return;
		const next = orderedEntries();
		if (sameEntries(current, next)) return;
		current = next;
		for (const fn of listeners) fn(current);
	});

	const jumpTo = (id: BlockId): boolean => {
		if (!editor.doc.block(id)) return false;
		editor.setSelection(caret(id, 0));
		scrollBlockIntoView(id);
		return true;
	};

	return {
		entries: () => current,
		jumpTo: (id) => jumpTo(id),
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			offChange();
			headingMap.clear();
			listeners.clear();
		}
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
				host.contentEditable = 'false';

				const nav = domEl(doc, 'nav', { 'data-edytor-toc': '', 'aria-label': 'Table of contents' });
				const list = domEl(doc, 'ul', { 'data-edytor-toc-list': '' });
				nav.appendChild(list);
				host.appendChild(nav);

				const ctrl = createTocController(editor);
				const stop = (e: Event) => {
					e.preventDefault();
					e.stopPropagation();
				};

				const render = (items: readonly TocEntry[]) => {
					const frag = doc.createDocumentFragment();
					for (const item of items) {
						const lvl = String(item.level);
						const li = domEl(doc, 'li', { 'data-edytor-toc-item': '', 'data-level': lvl });
						const link = domEl(
							doc,
							'a',
							{
								href: `#${encodeURIComponent(item.id)}`,
								'data-edytor-toc-link': item.id,
								'data-level': lvl
							},
							item.text || tocEnglish.untitled
						);
						link.addEventListener('pointerdown', stop);
						link.addEventListener('mousedown', stop);
						link.addEventListener('click', (e) => {
							stop(e);
							editor.setSelection(caret(item.id, 0));
							scrollBlockIntoView(item.id, host.closest('[data-edytor]') ?? doc);
						});
						li.appendChild(link);
						frag.appendChild(li);
					}
					list.replaceChildren(frag);
				};

				const off = ctrl.subscribe(render);
				render(ctrl.entries());

				return {
					destroy() {
						off();
						ctrl.destroy();
						nav.remove();
					}
				};
			}
		}
	}
});
