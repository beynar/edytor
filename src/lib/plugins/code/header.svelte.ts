import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import type { BlockView } from '$lib/plugins.js';
import { Text } from '$lib/text/text.svelte.js';
import { attribute } from '../chrome.js';
import { languageOf, type CodeSettings } from './languages.js';
import type { LanguageMenu } from './languageMenu.svelte.js';
import { all, listen } from '$lib/utils/listen.js';
import { keysOf } from '../list.svelte.js';

const COPIED_FOR = 1200;

const codeText = (code: Block) =>
	code.children
		.map((l) => l.content.map((p) => (p instanceof Text ? p.stringContent : '')).join(''))
		.join('\n');

export const createCodeHeader = (
	view: () => BlockView<{ language?: string }>,
	settings: CodeSettings,
	menu: LanguageMenu | undefined
) => {
	let copied = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;

	const language = () => languageOf(view().data, settings);
	const readonly = () => view().handle?.edytor.readonly ?? true;
	const editable = () => Boolean(menu && view().handle && !readonly());
	const expanded = () => {
		const b = view().handle;
		return Boolean(b && menu?.isOpenFor(b.id));
	};
	const toggle = (keys = false) => {
		const b = view().handle;
		if (b && editable()) menu?.toggle(b.id, keys);
	};

	return {
		view,
		settings,
		menu,
		get copied() {
			return copied;
		},
		set copied(v) {
			copied = v;
		},
		get block() {
			return view().handle;
		},
		get language() {
			return language();
		},
		get label() {
			const lang = language();
			return settings.languages.find((r) => r.id === lang)?.label ?? lang;
		},
		get readonly() {
			return readonly();
		},
		get editable() {
			return editable();
		},
		get expanded() {
			return expanded();
		},
		toggle,
		copy: async () => {
			const b = view().handle;
			if (!b) return;
			await navigator.clipboard.writeText(codeText(b));
			copied = true;
			clearTimeout(timer);
			timer = setTimeout(() => (copied = false), COPIED_FOR);
		},
		button: ((node) =>
			untrack(() => {
				node.setAttribute('data-edytor-code-language-button', '');
				node.setAttribute('aria-haspopup', 'listbox');
				const open = () => expanded() || toggle(true);
				$effect(() => {
					const exp = expanded();
					attribute(node, 'aria-expanded', String(exp));
					attribute(node, 'aria-controls', exp ? menu?.listId : undefined);
				});
				return all(
					listen(node, 'mousedown', (e: MouseEvent) => e.preventDefault()),
					listen(node, 'click', (e: MouseEvent) => toggle(e.detail === 0)),
					listen(
						node,
						'keydown',
						keysOf({ ArrowDown: open, ArrowUp: open, Escape: () => menu?.release() })
					)
				);
			})) as Attachment<HTMLElement>,
		dispose: () => clearTimeout(timer)
	};
};

export type CodeHeader = ReturnType<typeof createCodeHeader>;
