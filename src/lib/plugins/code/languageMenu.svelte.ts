import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Edytor } from '$lib/edytor.svelte.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { attribute, type MenuItemPayload } from '../chrome.js';
import { holdKeys, keysOf, listPopup, optionAttachment } from '../list.svelte.js';
import { createAnchored } from '../anchored.svelte.js';
import { languageOf, type CodeSettings } from './languages.js';
import { all, listen } from '$lib/utils/listen.js';

export type LanguageRow = { id: string; label: string };
export type LanguageMenuItem = MenuItemPayload<LanguageRow> & { current: boolean };

export const createLanguageMenu = (edytor: Edytor, settings: CodeSettings) => {
	let open = $state.raw<{ block: string; keys: boolean } | null>(null);
	let query = $state('');
	let index = $state(0);

	const listId = () => edytor.popups.idOf('code-languages');
	const rowId = (i: number) => edytor.popups.idOf(`code-languages-${i}`);
	const popup = listPopup(edytor, 'code-languages', 'listbox');
	const button = (block: string) =>
		edytor.idToBlock
			.get(block)
			?.node?.querySelector<HTMLElement>('[data-edytor-code-language-button]') ?? null;

	const current = (): string | null =>
		open ? languageOf(edytor.idToBlock.get(open.block)?.data, settings) : null;

	const rows = (): readonly LanguageRow[] => {
		const cur = current();
		const listed = settings.languages;
		const full =
			cur && !listed.some((r) => r.id === cur) ? [{ id: cur, label: cur }, ...listed] : listed;
		const q = query.trim().toLowerCase();
		return q
			? full.filter((r) => r.label.toLowerCase().includes(q) || r.id.toLowerCase().includes(q))
			: full;
	};

	const close = (keys: 'button' | 'editor' | null = null) => {
		const o = open;
		if (!o) return;
		open = null;
		query = '';
		edytor.overlay.invalidate();
		if (keys === 'button') button(o.block)?.focus({ preventScroll: true });
		else if (keys === 'editor') {
			takeKeys(edytor);
			edytor.selection.display();
		}
	};

	const pick = (row: LanguageRow | undefined = rows()[index]) => {
		const o = open;
		if (!o || !row) return;
		const b = edytor.idToBlock.get(o.block);
		if (b?.isInTree && row.id !== current())
			b.edytor.patchData(b.id, [{ path: ['language'], value: row.id }]);
		close(o.keys ? 'button' : 'editor');
	};

	const move = (step: number) => {
		const c = rows().length;
		if (c) index = (index + step + c) % c;
		return c > 0;
	};

	const panel = createAnchored(
		edytor,
		'edytor-code-language-host',
		() => (open ? button(open.block) : undefined),
		() => close()
	);

	const option = (i: number): Attachment<HTMLElement> =>
		optionAttachment(rowId(i), 'option', i === index);

	const keydown = keysOf(
		{
			ArrowDown: () => move(1),
			ArrowUp: () => move(-1),
			Enter: () => pick(),
			Escape: () => close(open?.keys ? 'button' : 'editor')
		},
		true
	);

	return {
		edytor,
		settings,
		panel,
		popup,
		rowId,
		option,
		move,
		pick,
		close,
		get open() {
			return open;
		},
		set open(v) {
			open = v;
		},
		get query() {
			return query;
		},
		set query(v) {
			query = v;
		},
		get index() {
			return index;
		},
		set index(v) {
			index = v;
		},
		get readonly() {
			return edytor.readonly;
		},
		get listId() {
			return listId();
		},
		get anchor() {
			return panel.anchor;
		},
		get current() {
			return current();
		},
		get rows() {
			return rows();
		},
		get items(): LanguageMenuItem[] {
			const cur = current();
			return rows().map((row, i) => ({
				item: row,
				id: rowId(i),
				selected: i === index,
				current: row.id === cur,
				run: () => pick(row),
				select: () => (index = i),
				option: option(i)
			}));
		},
		isOpenFor: (block: string) => open?.block === block,
		toggle: (block: string, keys: boolean) => {
			if (open?.block === block) return close(keys ? 'button' : 'editor');
			if (!edytor.dispatcher.permits() || !edytor.idToBlock.get(block)?.isInTree) return;
			query = '';
			open = { block, keys };
			index = Math.max(
				0,
				rows().findIndex((r) => r.id === current())
			);
			edytor.overlay.invalidate();
		},
		search: (q: string) => {
			query = q;
			index = 0;
		},
		keys: ((node) =>
			untrack(() => {
				if (!node.hasAttribute('role')) node.setAttribute('role', 'combobox');
				node.setAttribute('aria-expanded', 'true');
				node.setAttribute('aria-autocomplete', 'list');
				attribute(node, 'aria-controls', listId());
				return all(
					holdKeys(node, keydown, () => (rows().length ? rowId(index) : undefined)),
					listen(node, 'focusout', panel.blurred)
				);
			})) as Attachment<HTMLElement>,
		release: () => {
			close();
			takeKeys(edytor);
		},
		buttonAtCaret: (): HTMLElement | null => {
			const b = edytor.selection.textRange().startText?.parent;
			const code = b?.type === 'codeLine' ? b.parent : null;
			return edytor.selection.projection.isCollapsed && code && !edytor.readonly
				? button(code.id)
				: null;
		}
	};
};

export type LanguageMenu = ReturnType<typeof createLanguageMenu>;
export const languageMenus = new WeakMap<Edytor, LanguageMenu>();
