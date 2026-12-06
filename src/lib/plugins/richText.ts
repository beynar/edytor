import { nestBlock, unnestBlock } from '../commands/blocks.js';
import { toggleMark } from '../commands/text.js';
import { blocksInRange, orderedRange } from '../core/selection.js';
import type { BlockDef, BlockId, BlockRecord, Editor, Plugin } from '../core/types.js';
import { richTextEnglish } from '../labels.js';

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

/** Toggle the `checked` state of a `todo` block. */
export const toggleTodo = (editor: Editor, id: BlockId): boolean =>
	!!editor.transact((tx) => {
		const blk = tx.doc.block(id);
		if (!blk || blk.type !== 'todo') return false;
		tx.patch(id, { data: { checked: !blk.data?.checked } });
		return true;
	});

/** Toggle the `open` state of a `toggle` block. */
export const toggleOpen = (editor: Editor, id: BlockId): boolean =>
	!!editor.transact((tx) => {
		const blk = tx.doc.block(id);
		if (!blk || blk.type !== 'toggle') return false;
		tx.patch(id, { data: { open: !blk.data?.open } });
		return true;
	});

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

const TODO_DEF: BlockDef = {
	tag: 'div',
	class: 'v9-todo-text',
	placeholder: PH.todo,
	blockAttrs: (b) => ({
		'data-checked': b.data?.checked ? 'true' : 'false',
		...colorAttrs(b)
	}),
	attrs: (b) => ({
		'data-checked': b.data?.checked ? 'true' : 'false',
		...colorAttrs(b)
	}),
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const doc = host.ownerDocument;
		const cb = doc.createElement('input');
		cb.type = 'checkbox';
		cb.className = 'v9-todo-checkbox';
		cb.setAttribute('data-edytor-todo-checkbox', '');
		cb.contentEditable = 'false';
		cb.setAttribute('aria-label', 'Toggle todo');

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

const TOGGLE_DEF: BlockDef = {
	tag: 'div',
	class: 'v9-toggle-summary',
	placeholder: PH.toggle,
	blockAttrs: (b) => ({
		'data-open': b.data?.open ? 'true' : 'false',
		...colorAttrs(b)
	}),
	attrs: (b) => ({
		'data-open': b.data?.open ? 'true' : 'false',
		...colorAttrs(b)
	}),
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const doc = host.ownerDocument;
		const btn = doc.createElement('button');
		btn.type = 'button';
		btn.className = 'v9-toggle-btn';
		btn.setAttribute('data-edytor-toggle-btn', '');
		btn.contentEditable = 'false';
		btn.setAttribute('aria-label', 'Toggle section');

		const emptyBody = doc.createElement('div');
		emptyBody.setAttribute('data-edytor-empty-body', '');
		emptyBody.contentEditable = 'false';
		emptyBody.textContent = 'Empty toggle. Click or drop blocks inside.';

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

const CALLOUT_DEF: BlockDef = {
	tag: 'div',
	class: 'v9-callout-content',
	placeholder: PH.callout,
	blockAttrs: (b) => ({
		'data-icon': typeof b.data?.icon === 'string' ? b.data.icon : DEFAULT_CALLOUT_ICON,
		'data-tone': typeof b.data?.tone === 'string' && b.data.tone ? b.data.tone : null,
		...colorAttrs(b)
	}),
	attrs: (b) => ({
		'data-icon': typeof b.data?.icon === 'string' ? b.data.icon : DEFAULT_CALLOUT_ICON,
		'data-tone': typeof b.data?.tone === 'string' && b.data.tone ? b.data.tone : null,
		...colorAttrs(b)
	}),
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const doc = host.ownerDocument;
		const iconEl = doc.createElement('button');
		iconEl.type = 'button';
		iconEl.className = 'v9-callout-icon';
		iconEl.setAttribute('data-edytor-callout-icon', '');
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

const setSelectionHeading = (editor: Editor, level: HeadingLevel): boolean => {
	const ids = selectedBlockIds(editor).filter((id) => isConvertibleTextBlock(editor, id));
	if (!ids.length) return false;
	return !!editor.transact((tx) => {
		for (const id of ids) {
			tx.patch(id, { type: 'heading', data: { level } });
		}
		return true;
	});
};

const setSelectionParagraph = (editor: Editor): boolean => {
	const ids = selectedBlockIds(editor).filter((id) => isConvertibleTextBlock(editor, id));
	if (!ids.length) return false;
	return !!editor.transact((tx) => {
		for (const id of ids) {
			tx.patch(id, { type: 'paragraph', data: { level: undefined } });
		}
		return true;
	});
};

/** Full v9 rich-text plugin: blocks, marks (with URL & CSS sanitization), colors, and keymap. */
export const richTextPlugin = (): Plugin => (editor) => {
	// Upgrade the core's bare default `paragraph` so it inherits block color attributes
	// without overwriting a user-provided custom `paragraph` definition.
	const existingParagraph = editor.blocks.get('paragraph');
	if (existingParagraph && !existingParagraph.attrs && !existingParagraph.mount) {
		editor.blocks.set('paragraph', PARAGRAPH_DEF);
	}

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
			bullet: {
				tag: 'div',
				placeholder: PH.list,
				blockAttrs: colorAttrs,
				attrs: (b) => ({ 'data-list': 'bullet', ...colorAttrs(b) })
			},
			ordered: {
				tag: 'div',
				placeholder: PH.list,
				blockAttrs: colorAttrs,
				attrs: (b) => ({ 'data-list': 'ordered', ...colorAttrs(b) })
			},
			todo: TODO_DEF,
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
			highlight: {
				tag: 'mark',
				attrs: (v) => {
					const c = safeCssColor(v);
					return { style: c ? `background:${c}` : null };
				}
			},
			textColor: {
				tag: 'span',
				attrs: (v) => {
					const c = safeCssColor(v);
					return { style: c ? `color:${c}` : null };
				}
			},
			backgroundColor: {
				tag: 'span',
				attrs: (v) => {
					const c = safeCssColor(v);
					return { style: c ? `background-color:${c}` : null };
				}
			}
		},
		keymap: {
			'mod+b': (ed) => toggleMark(ed, 'bold'),
			'mod+i': (ed) => toggleMark(ed, 'italic'),
			'mod+u': (ed) => toggleMark(ed, 'underline'),
			'mod+e': (ed) => toggleMark(ed, 'code'),
			'mod+shift+s': (ed) => toggleMark(ed, 'strike'),
			'mod+k': (_ed, ev) => {
				const target = ev?.target instanceof HTMLElement ? ev.target : null;
				const host = target?.closest?.('[data-edytor]') as HTMLElement | null;
				if (!host) return false;
				host.dispatchEvent(new CustomEvent('edytor:open-link', { bubbles: true }));
				return true;
			},
			'mod+alt+1': (ed) => setSelectionHeading(ed, 1),
			'mod+alt+2': (ed) => setSelectionHeading(ed, 2),
			'mod+alt+3': (ed) => setSelectionHeading(ed, 3),
			'mod+alt+0': (ed) => setSelectionParagraph(ed),
			tab: (ed) => {
				const sel = ed.selection;
				if (!sel) return false;
				const rawIds =
					sel.kind === 'blocks'
						? sel.ids
						: (() => {
								const r = orderedRange(ed.doc, sel);
								return r ? blocksInRange(ed.doc, r.start, r.end) : [];
							})();
				const idSet = new Set(rawIds);
				const ids = rawIds.filter((id) => {
					let cur = ed.doc.parentOf(id);
					while (cur !== null) {
						if (idSet.has(cur)) return false;
						cur = ed.doc.parentOf(cur);
					}
					return true;
				});
				if (!ids.length) return false;
				if (
					ids.some((id) => {
						const role = ed.roleOf(ed.doc.block(id)?.type ?? '');
						return role?.island || role?.void || role?.container;
					})
				) {
					return false;
				}
				let moved = false;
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
				return (
					moved ||
					ids.some((id) => {
						const t = ed.doc.block(id)?.type;
						return t === 'bullet' || t === 'ordered' || t === 'todo';
					})
				);
			},
			'shift+tab': (ed) => {
				const sel = ed.selection;
				if (!sel) return false;
				const rawIds =
					sel.kind === 'blocks'
						? sel.ids
						: (() => {
								const r = orderedRange(ed.doc, sel);
								return r ? blocksInRange(ed.doc, r.start, r.end) : [];
							})();
				const idSet = new Set(rawIds);
				const ids = rawIds.filter((id) => {
					let cur = ed.doc.parentOf(id);
					while (cur !== null) {
						if (idSet.has(cur)) return false;
						cur = ed.doc.parentOf(cur);
					}
					return true;
				});
				if (!ids.length) return false;
				if (
					ids.some((id) => {
						const role = ed.roleOf(ed.doc.block(id)?.type ?? '');
						return role?.island || role?.void || role?.container;
					})
				) {
					return false;
				}
				let moved = false;
				for (let i = ids.length - 1; i >= 0; i--) {
					const id = ids[i]!;
					const parent = ed.doc.parentOf(id);
					if (!parent) continue;
					if (ed.roleOf(ed.doc.block(parent)?.type ?? '')?.container) continue;
					if (unnestBlock(ed, id)) moved = true;
				}
				return (
					moved ||
					ids.some((id) => {
						const t = ed.doc.block(id)?.type;
						return t === 'bullet' || t === 'ordered' || t === 'todo';
					})
				);
			}
		}
	};
};
