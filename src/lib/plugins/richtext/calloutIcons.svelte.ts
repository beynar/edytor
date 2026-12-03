import { untrack, type Snippet } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { SelectionValue } from '$lib/session/selection.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { holdKeys, listPopup, menuKey, optionAttachment } from '../list.svelte.js';
import { createAnchored } from '../anchored.svelte.js';
import type { Plugin } from '$lib/plugins.js';
import { calloutPickers, iconOf } from './callouts.js';
import { BLOCK_SEL } from '$lib/utils/dom.js';
import { all, listen } from '$lib/utils/listen.js';

export const CALLOUT_ICONS: readonly string[] = [
	'💡',
	'⚠️',
	'❗',
	'❓',
	'ℹ️',
	'✅',
	'❌',
	'📌',
	'📝',
	'📣',
	'🔔',
	'💬',
	'🔥',
	'⭐',
	'✨',
	'🚀',
	'🎯',
	'🎉',
	'❤️',
	'👍',
	'👀',
	'⏰',
	'📅',
	'📚',
	'🧪',
	'🐛',
	'🛠️',
	'🔒',
	'🌱',
	'🤔'
];

export const ICON_COLUMNS = 8;

const createCalloutIconPicker = (edytor: Edytor, icons: readonly string[] = CALLOUT_ICONS) => {
	let target = $state<string | null>(null);
	let index = $state(0);
	let before: SelectionValue | null = null;

	const rowId = (i: number) => edytor.popups.idOf(`callout-icons-${i}`);
	const popup = listPopup(edytor, 'callout-icons', 'menu');
	const blockOf = (): Block | undefined => {
		const b = target ? edytor.idToBlock.get(target) : undefined;
		return b?.isInTree ? b : undefined;
	};
	const current = () => {
		const b = blockOf();
		return b ? iconOf(b.data, edytor) : undefined;
	};
	const close = (keys = true) => {
		if (target === null) return;
		const prev = before;
		target = null;
		before = null;
		edytor.overlay.invalidate();
		if (!keys) return;
		if (prev && prev.kind !== 'none') edytor.selection.select(prev);
		takeKeys(edytor);
	};
	const open = (block: Block) => {
		if (!edytor.dispatcher.permits() || !block.isInTree) return;
		const at = icons.indexOf(iconOf(block.data, edytor));
		index = at === -1 ? 0 : at;
		before = null;
		target = block.id;
		edytor.overlay.invalidate();
	};
	const set = (icon: string) => {
		const b = blockOf();
		if (b && b.data.icon !== icon) b.edytor.patchData(b.id, [{ path: ['icon'], value: icon }]);
		close();
	};
	const pick = (i: number) => set(icons[i] ?? '');

	const panel = createAnchored(
		edytor,
		'edytor-callout-icons-host',
		() => {
			if (target === null) return undefined;
			const node = blockOf()?.node;
			const icon = [...(node?.querySelectorAll('[data-edytor-callout-icon]') ?? [])].find(
				(el) => el.closest(BLOCK_SEL) === node
			);
			return icon ?? node ?? null;
		},
		() => close(false)
	);

	return {
		edytor,
		icons,
		columns: ICON_COLUMNS,
		panel,
		popup,
		rowId,
		open,
		close,
		set,
		remove: () => set(''),
		pick,
		toggle: (b: Block) => (target === b.id ? close() : open(b)),
		get readonly() {
			return edytor.readonly;
		},
		get listId() {
			return edytor.popups.idOf('callout-icons');
		},
		get anchor() {
			return panel.anchor;
		},
		get target() {
			return target;
		},
		set target(v) {
			target = v;
		},
		get index() {
			return index;
		},
		set index(v) {
			index = v;
		},
		get isOpen() {
			return target !== null;
		},
		get block() {
			return blockOf();
		},
		get current() {
			return current();
		},
		move: (step: number) => {
			const c = icons.length + 1;
			index = (index + step + c) % c;
			return true;
		},
		option: (i: number): Attachment<HTMLElement> => {
			const icon = icons[i];
			return optionAttachment(
				rowId(i),
				icon === undefined ? 'menuitem' : 'menuitemradio',
				i === index,
				icon === undefined ? {} : { 'aria-checked': icon === current() },
				false
			);
		},
		keys: ((node) =>
			untrack(() => {
				node.tabIndex = -1;
				before ??= edytor.selection.value;
				return all(
					holdKeys(
						node,
						(e) => {
							e.stopPropagation();
							const at = index;
							menuKey(
								e,
								{
									at,
									count: icons.length + 1,
									to: (i) => (index = i),
									pick: () => pick(at),
									close
								},
								{ columns: ICON_COLUMNS }
							);
						},
						() => rowId(index)
					),
					listen(node, 'focusout', panel.blurred)
				);
			})) as Attachment<HTMLElement>
	};
};

export type CalloutIconPicker = ReturnType<typeof createCalloutIconPicker>;

export type CalloutIconsOptions = {
	picker?: Snippet<[CalloutIconPicker]>;
	icons?: readonly string[];
};

export const createCalloutIconsPlugin =
	({ picker: menu, icons }: CalloutIconsOptions = {}): Plugin =>
	(edytor) => {
		const picker = edytor && !calloutPickers.has(edytor) && createCalloutIconPicker(edytor, icons);
		if (!picker) return {};
		calloutPickers.set(edytor, picker);
		return {
			onEdytorAttached: ({ node }) =>
				menu && picker.panel.mount(node, menu, picker, () => picker.isOpen, 70)
		};
	};
