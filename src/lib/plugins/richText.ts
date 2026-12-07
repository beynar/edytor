import { duplicateBlocks, moveBlocksStep, nestBlock, unnestBlock } from '../commands/blocks.js';
import { CONTINUING_LIST_TYPES, RESET_BLOCK_DATA, toggleMark } from '../commands/text.js';
import { pruneMoveIds } from '../core/local.js';
import { blocksInRange, orderedRange } from '../core/selection.js';
import type { BlockDef, BlockId, BlockRecord, Editor, Plugin } from '../core/types.js';
import { richTextEnglish } from '../labels.js';
import { dispatchHost, domEl } from './dom.js';

const PH = richTextEnglish.placeholders;

/** Notion-style block palette names (`null` resets to default). */
export const BLOCK_COLORS = [
	'gray',
	'brown',
	'orange',
	'yellow',
	'green',
	'blue',
	'purple',
	'pink',
	'red'
] as const;

export type BlockColor = (typeof BLOCK_COLORS)[number];
export type BlockColorField = 'color' | 'background';
export type HeadingLevel = 1 | 2 | 3;

/** Built-in callout icon suggestions. */
export const CALLOUT_ICONS: readonly string[] =
	'💡 ⚠️ ❗ ❓ ℹ️ ✅ ❌ 📌 📝 📣 🔔 💬 🔥 ⭐ ✨ 🚀 🎯 🎉 ❤️ 👍 👀 ⏰ 📅 📚 🧪 🐛 🛠️ 🔒 🌱 🤔'.split(
		' '
	);

export const DEFAULT_CALLOUT_ICON = '💡';

const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/** Sanitize a link href: allow `http:`, `https:`, `mailto:`, `tel:`, and relative URLs only. */
export const safeLinkHref = (href: unknown): string | null => {
	if (typeof href !== 'string') return null;
	// eslint-disable-next-line no-control-regex
	const trimmed = href.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed, 'https://relative.invalid/');
		return SAFE_LINK_PROTOCOLS.has(url.protocol) ? trimmed : null;
	} catch {
		return null;
	}
};

/** Sanitize a CSS color value or palette token, blocking CSS injection payloads. */
export const safeCssColor = (value: unknown): string | null => {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 128) return null;
	if (/[;{}<>\\'"`]/.test(trimmed) || /url\s*\(|expression\s*\(|\/\*|\*\//i.test(trimmed)) {
		return null;
	}
	return trimmed;
};

const clampHeadingLevel = (value: unknown): HeadingLevel => {
	if (value === 2 || value === 'h2') return 2;
	if (value === 3 || value === 'h3') return 3;
	return 1;
};

const colorAttrs = (b: BlockRecord): Record<string, string | null> => ({
	'data-edytor-color': safeCssColor(b.data?.color),
	'data-edytor-background': safeCssColor(b.data?.background)
});

const selectedBlockIds = (editor: Editor): readonly BlockId[] => {
	const sel = editor.selection;
	if (!sel) return [];
	if (sel.kind === 'blocks') return sel.ids;
	const r = orderedRange(editor.doc, sel);
	return r ? blocksInRange(editor.doc, r.start, r.end) : [];
};

/** Set or clear (`null`) a block's `color` or `background` data field. */
export const setBlockColor = (
	editor: Editor,
	id: BlockId,
	field: BlockColorField,
	value: string | null
): boolean => {
	const next = value === null ? undefined : safeCssColor(value);
	if (value !== null && next === null) return false;
	return !!editor.transact((tx) => {
		const blk = tx.doc.block(id);
		if (!blk || editor.roleOf(blk.type)?.void) return false;
		tx.patch(id, { data: { [field]: next } });
		return true;
	});
};

const toggleField = (
	editor: Editor,
	id: BlockId,
	match: (type: string) => boolean,
	field: string
): boolean =>
	!!editor.transact((tx) => {
		const blk = tx.doc.block(id);
		if (!blk || !match(blk.type)) return false;
		tx.patch(id, { data: { [field]: !blk.data?.[field] } });
		return true;
	});

/** Toggle the `checked` state of a `todo` block. */
export const toggleTodo = (editor: Editor, id: BlockId): boolean =>
	toggleField(editor, id, (t) => t === 'todo' || t === 'todo-item', 'checked');

/** Toggle the `open` state of a `toggle` block. */
export const toggleOpen = (editor: Editor, id: BlockId): boolean =>
	toggleField(editor, id, (t) => t === 'toggle', 'open');

/** Turn a block into a `heading` with level `1 | 2 | 3` (or change its existing heading level). */
export const setHeadingLevel = (editor: Editor, id: BlockId, level: HeadingLevel): boolean => {
	if (level !== 1 && level !== 2 && level !== 3) return false;
	return !!editor.transact((tx) => {
		if (!tx.doc.block(id)) return false;
		tx.patch(id, { type: 'heading', data: { level } });
		return true;
	});
};

const PARAGRAPH_DEF: BlockDef = {
	tag: 'p',
	placeholder: PH.empty,
	blockAttrs: colorAttrs,
	attrs: colorAttrs
};

const todoAttrs = (b: BlockRecord) => ({
	'data-checked': b.data?.checked ? 'true' : 'false',
	...colorAttrs(b)
});

const TODO_DEF: BlockDef = {
	tag: 'div',
	class: 'v9-todo-text',
	placeholder: PH.todo,
	blockAttrs: todoAttrs,
	attrs: todoAttrs,
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const cb = domEl(host.ownerDocument, 'input', {
			type: 'checkbox',
			class: 'v9-todo-checkbox',
			'data-edytor-todo-checkbox': '',
			'aria-label': 'Toggle todo'
		});
		cb.contentEditable = 'false';

		const sync = (b: BlockRecord) => {
			const checked = Boolean(b.data?.checked);
			cb.checked = checked;
			cb.disabled = editor.readonly;
			host.setAttribute('data-checked', checked ? 'true' : 'false');
		};

		const onChange = () => {
			if (editor.readonly) {
				cb.checked = Boolean(editor.doc.block(block.id)?.data?.checked);
				return;
			}
			toggleTodo(editor, block.id);
		};
		cb.addEventListener('change', onChange);

		sync(block);
		host.append(cb, contentSlot, childrenSlot);

		return {
			update: sync,
			destroy: () => cb.removeEventListener('change', onChange)
		};
	}
};

const toggleAttrs = (b: BlockRecord) => ({
	'data-open': b.data?.open ? 'true' : 'false',
	...colorAttrs(b)
});

const TOGGLE_DEF: BlockDef = {
	tag: 'div',
	class: 'v9-toggle-summary',
	placeholder: PH.toggle,
	blockAttrs: toggleAttrs,
	attrs: toggleAttrs,
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const doc = host.ownerDocument;
		const btn = domEl(doc, 'button', {
			type: 'button',
			class: 'v9-toggle-btn',
			'data-edytor-toggle-btn': '',
			'aria-label': 'Toggle section'
		});
		btn.contentEditable = 'false';

		const emptyBody = domEl(
			doc,
			'div',
			{ 'data-edytor-empty-body': '' },
			richTextEnglish.emptyBody.toggle
		);
		emptyBody.contentEditable = 'false';

		const sync = (b: BlockRecord) => {
			const open = Boolean(b.data?.open);
			btn.setAttribute('aria-expanded', open ? 'true' : 'false');
			host.setAttribute('data-open', open ? 'true' : 'false');
			childrenSlot.hidden = !open;
			const hasChildren = editor.doc.children(b.id).length > 0;
			emptyBody.hidden = !open || hasChildren || editor.readonly;
		};

		const onClick = (e: MouseEvent) => {
			e.preventDefault();
			if (!editor.readonly) toggleOpen(editor, block.id);
		};
		btn.addEventListener('click', onClick);

		sync(block);
		host.append(btn, contentSlot, childrenSlot, emptyBody);

		const offChange = editor.onChange((c) => {
			if (!c.orderChanged.has(block.id)) return;
			const cur = editor.doc.block(block.id);
			if (cur) sync(cur);
		});

		return {
			update: sync,
			destroy: () => {
				offChange();
				btn.removeEventListener('click', onClick);
			}
		};
	}
};

const calloutAttrs = (b: BlockRecord) => ({
	'data-icon': typeof b.data?.icon === 'string' ? b.data.icon : DEFAULT_CALLOUT_ICON,
	'data-tone': typeof b.data?.tone === 'string' && b.data.tone ? b.data.tone : null,
	...colorAttrs(b)
});

const CALLOUT_DEF: BlockDef = {
	tag: 'div',
	class: 'v9-callout-content',
	placeholder: PH.callout,
	blockAttrs: calloutAttrs,
	attrs: calloutAttrs,
	menu: (_ed, id) => [
		{
			id: 'callout.icon',
			label: richTextEnglish.calloutIcon.change,
			icon: 'callout.icon',
			run: (_e, _id, h) => {
				const root = h ?? (typeof document !== 'undefined' ? document : null);
				const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
				const el = root?.querySelector(
					`[data-edytor-block="${esc}"] [data-edytor-callout-icon]`
				) as HTMLElement | null;
				el?.click();
				return !!el;
			}
		}
	],
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const iconEl = domEl(host.ownerDocument, 'button', {
			type: 'button',
			class: 'v9-callout-icon',
			'data-edytor-callout-icon': ''
		});
		iconEl.contentEditable = 'false';
		contentSlot.setAttribute('data-edytor-callout-title', '');

		const sync = (b: BlockRecord) => {
			const icon = typeof b.data?.icon === 'string' ? b.data.icon : DEFAULT_CALLOUT_ICON;
			iconEl.textContent = icon;
			iconEl.disabled = editor.readonly;
			if (icon === '') iconEl.setAttribute('data-empty', '');
			else iconEl.removeAttribute('data-empty');
			const tone = typeof b.data?.tone === 'string' && b.data.tone ? b.data.tone : null;
			if (tone) host.setAttribute('data-tone', tone);
			else host.removeAttribute('data-tone');
		};

		const onClick = (e: MouseEvent) => {
			e.preventDefault();
			e.stopPropagation();
			if (editor.readonly) return;
			host.dispatchEvent(
				new CustomEvent('edytor:callout-icon', {
					bubbles: true,
					detail: { blockId: block.id, anchor: iconEl }
				})
			);
		};
		iconEl.addEventListener('click', onClick);

		sync(block);
		host.append(iconEl, contentSlot, childrenSlot);
		return {
			update: sync,
			destroy: () => iconEl.removeEventListener('click', onClick)
		};
	}
};

const isConvertibleTextBlock = (editor: Editor, id: BlockId): boolean => {
	const b = editor.doc.block(id);
	if (!b) return false;
	const role = editor.roleOf(b.type);
	return !role?.void && !role?.container && b.type !== 'tableCell';
};

const patchSelectionBlocks = (
	editor: Editor,
	change: { type: string; data?: Record<string, unknown> }
): boolean => {
	const ids = selectedBlockIds(editor).filter((id) => isConvertibleTextBlock(editor, id));
	if (!ids.length) return false;
	return !!editor.transact((tx) => {
		for (const id of ids) {
			const reset =
				change.type === editor.defaultBlockType
					? RESET_BLOCK_DATA[tx.doc.block(id)?.type ?? '']
					: undefined;
			const data = reset ? { ...reset, ...change.data } : change.data;
			tx.patch(id, data ? { type: change.type, data } : { type: change.type });
		}
		return true;
	});
};

const indentSelection = (ed: Editor, indent: boolean): boolean => {
	const ids = pruneMoveIds(selectedBlockIds(ed), (id) => ed.doc.parentOf(id));
	if (
		!ids.length ||
		ids.some((id) => {
			const r = ed.roleOf(ed.doc.block(id)?.type ?? '');
			return r?.island || r?.void || r?.container;
		})
	)
		return false;
	let moved = false;
	if (indent) {
		for (const id of ids) {
			const pos = ed.doc.positionOf(id);
			if (!pos || pos.index <= 0) continue;
			const prev = ed.doc.children(pos.parent)[pos.index - 1];
			const prevBlk = prev ? ed.doc.block(prev) : undefined;
			const prevRole = prevBlk ? ed.roleOf(prevBlk.type) : undefined;
			if (!prevBlk || prevRole?.void || prevRole?.container || prevRole?.island) continue;
			if (prevBlk.type === 'toggle' && !prevBlk.data.open) continue;
			if (nestBlock(ed, id)) moved = true;
		}
	} else {
		for (let i = ids.length - 1; i >= 0; i--) {
			const id = ids[i]!;
			const parent = ed.doc.parentOf(id);
			if (!parent || ed.roleOf(ed.doc.block(parent)?.type ?? '')?.container) continue;
			if (unnestBlock(ed, id)) moved = true;
		}
	}
	return moved || ids.some((id) => CONTINUING_LIST_TYPES.has(ed.doc.block(id)?.type ?? ''));
};

const colorMark = (tag: string, prop: string) => ({
	tag,
	attrs: (v: unknown) => {
		const c = safeCssColor(v);
		return { style: c ? `${prop}:${c}` : null };
	}
});

/** Full v9 rich-text plugin: blocks, marks (with URL & CSS sanitization), colors, and keymap. */
export const richTextPlugin = (): Plugin => (editor) => {
	// Upgrade the core's bare default `paragraph` so it inherits block color attributes
	// without overwriting a user-provided custom `paragraph` definition.
	const existingParagraph = editor.blocks.get('paragraph');
	if (existingParagraph && !existingParagraph.attrs && !existingParagraph.mount) {
		editor.blocks.set('paragraph', PARAGRAPH_DEF);
	}

	const listDef = (kind: string): BlockDef => ({
		tag: 'div',
		placeholder: PH.list,
		blockAttrs: colorAttrs,
		attrs: (b) => ({ 'data-list': kind, ...colorAttrs(b) })
	});
	const bulletDef = listDef('bullet');
	const orderedDef = listDef('ordered');

	return {
		blocks: {
			paragraph: PARAGRAPH_DEF,
			heading: {
				tag: (b) => `h${clampHeadingLevel(b.data?.level)}`,
				placeholder: (b) => PH.heading(clampHeadingLevel(b.data?.level)),
				blockAttrs: colorAttrs,
				attrs: (b) => ({
					'data-level': String(clampHeadingLevel(b.data?.level)),
					...colorAttrs(b)
				})
			},
			quote: {
				tag: 'blockquote',
				placeholder: PH.quote,
				blockAttrs: colorAttrs,
				attrs: colorAttrs
			},
			bullet: bulletDef,
			'bulleted-list-item': bulletDef,
			ordered: orderedDef,
			'numbered-list-item': orderedDef,
			todo: TODO_DEF,
			'todo-item': TODO_DEF,
			toggle: TOGGLE_DEF,
			callout: CALLOUT_DEF,
			code: { tag: 'pre', role: { island: true } },
			divider: { tag: 'hr', role: { void: true } }
		},
		marks: {
			bold: { tag: 'strong' },
			italic: { tag: 'em' },
			underline: { tag: 'u' },
			strike: { tag: 's' },
			superscript: { tag: 'sup' },
			subscript: { tag: 'sub' },
			code: { tag: 'code' },
			link: {
				tag: 'a',
				attrs: (v) => {
					const raw =
						typeof v === 'string'
							? v
							: v && typeof v === 'object' && 'href' in v
								? (v as { href?: unknown }).href
								: null;
					const href = safeLinkHref(raw);
					return {
						href,
						rel: href ? 'noopener noreferrer' : null,
						target: href ? '_blank' : null
					};
				}
			},
			highlight: colorMark('mark', 'background'),
			textColor: colorMark('span', 'color'),
			backgroundColor: colorMark('span', 'background-color')
		},
		keymap: {
			'mod+b': (ed) => toggleMark(ed, 'bold'),
			'mod+i': (ed) => toggleMark(ed, 'italic'),
			'mod+u': (ed) => toggleMark(ed, 'underline'),
			'mod+e': (ed) => toggleMark(ed, 'code'),
			'mod+shift+s': (ed) => toggleMark(ed, 'strike'),
			'mod+k': (_ed, ev) => dispatchHost(ev, 'edytor:open-link'),
			'mod+/': (ed, ev) => {
				const id = selectedBlockIds(ed)[0];
				return !!id && dispatchHost(ev, 'edytor:open-block-menu', { blockId: id });
			},
			'mod+d': (ed) => duplicateBlocks(ed, selectedBlockIds(ed)).length > 0,
			'mod+shift+arrowup': (ed) => moveBlocksStep(ed, selectedBlockIds(ed), -1),
			'mod+shift+arrowdown': (ed) => moveBlocksStep(ed, selectedBlockIds(ed), 1),
			...Object.fromEntries(
				(
					[
						['0', 'paragraph'],
						['1', 'heading', { level: 1 }],
						['2', 'heading', { level: 2 }],
						['3', 'heading', { level: 3 }],
						['4', 'todo', { checked: false }],
						['5', 'bullet'],
						['6', 'ordered'],
						['7', 'toggle'],
						['8', 'code'],
						['9', 'quote']
					] as const
				).map(([k, type, data]) => [
					`mod+alt+${k}`,
					(ed: Editor) => patchSelectionBlocks(ed, data ? { type, data } : { type })
				])
			),
			tab: (ed) => indentSelection(ed, true),
			'shift+tab': (ed) => indentSelection(ed, false)
		}
	};
};
