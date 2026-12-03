import type { Snippet } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { BlockView } from '$lib/plugins.js';
import { labelsOf, richTextEnglish } from '$lib/labels.js';
import { attach, keepSelection } from '../chrome.js';
import { calloutPickers, iconOf } from './callouts.js';
import { openBody } from './body.js';

export type TodoCheckboxPayload = {
	readonly block: Block | undefined;
	readonly checked: boolean;
	readonly label: string;
	toggle: () => void;
	readonly control: Attachment<HTMLElement>;
};

export type CalloutIconPayload = {
	readonly block: Block | undefined;
	readonly icon: string;
	readonly editable: boolean;
	readonly expanded: boolean;
	readonly label: string;
	toggle: () => void;
	readonly control: Attachment<HTMLElement>;
};

export type EmptyBodyPayload = {
	readonly block: Block;
	readonly kind: 'toggle' | 'callout';
	readonly label: string;
	open: () => void;
	readonly control: Attachment<HTMLElement>;
};

export type RichTextControls = {
	checkbox?: Snippet<[TodoCheckboxPayload]>;
	calloutIcon?: Snippet<[CalloutIconPayload]>;
	emptyBody?: Snippet<[EmptyBodyPayload]>;
};

export const richTextControls = new WeakMap<object, RichTextControls>();

export const toggleTodo = (block: Block) =>
	block.edytor.patchData(block.id, [{ path: ['checked'], value: !block.data.checked }]);

const ce = { contenteditable: 'false' } as const;

export const todoCheckbox = (
	view: Edytor,
	block: () => BlockView<{ checked?: boolean }>
): TodoCheckboxPayload => {
	const label = labelsOf(view, 'richText', richTextEnglish).checkbox;
	const checked = () => Boolean(block().data.checked);
	const toggle = () => {
		const h = block().handle;
		if (h) toggleTodo(h);
	};
	return {
		get block() {
			return block().handle;
		},
		get checked() {
			return checked();
		},
		label,
		toggle,
		get control(): Attachment<HTMLElement> {
			const on = checked();
			return (node) => {
				const native = node instanceof HTMLInputElement && node.type === 'checkbox';
				return attach(
					{
						...ce,
						'aria-label': label,
						'data-edytor-todo-checkbox': '',
						...(native ? {} : { role: node.getAttribute('role') ?? 'checkbox', 'aria-checked': on })
					},
					{
						mousedown: keepSelection,
						click: () => {
							toggle();
							if (native) node.checked = checked();
						}
					}
				)(node);
			};
		}
	};
};

export const calloutIcon = (
	view: Edytor,
	block: () => BlockView<{ icon?: string }>
): CalloutIconPayload => {
	const labels = labelsOf(view, 'richText', richTextEnglish).calloutIcon;
	const picker = calloutPickers.get(view);
	const editable = () => Boolean(block().handle && picker && !view.readonly);
	const icon = () => iconOf(block().data, view);
	const expanded = () => picker?.target === block().id;
	const toggle = () => {
		const h = block().handle;
		if (h && editable()) picker?.toggle(h);
	};
	const label = () => (icon() ? labels.change : labels.add);
	return {
		get block() {
			return block().handle;
		},
		get icon() {
			return icon();
		},
		get editable() {
			return editable();
		},
		get expanded() {
			return expanded();
		},
		get label() {
			return label();
		},
		toggle,
		get control() {
			const can = editable();
			const exp = can ? expanded() : undefined;
			return attach(
				{
					...ce,
					'data-edytor-callout-icon': '',
					'data-empty': !icon(),
					'aria-label': can ? label() : undefined,
					'aria-haspopup': can ? 'menu' : undefined,
					'aria-expanded': exp,
					'aria-controls': exp ? picker?.listId : undefined,
					'aria-hidden': can ? undefined : 'true'
				},
				can ? { mousedown: keepSelection, click: toggle } : {}
			);
		}
	};
};

export const emptyBody = (
	view: Edytor,
	block: BlockView,
	kind: 'toggle' | 'callout'
): EmptyBodyPayload | null => {
	const handle = block.handle;
	if (!handle || view.readonly) return null;
	const open = () => void openBody(handle);
	return {
		block: handle,
		kind,
		label: labelsOf(view, 'richText', richTextEnglish).emptyBody[kind],
		open,
		control: attach(
			{ ...ce, 'data-edytor-empty-body': kind, 'aria-hidden': 'true' },
			{ click: open }
		)
	};
};
