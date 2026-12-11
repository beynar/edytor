import { duplicateBlocks, moveBlocksStep, prepareCodeInTx } from '../commands/blocks.js';
import { registerHtmlCodec } from '../commands/clipboard.js';
import {
	MARK_TAGS,
	parseHtmlToBlocks,
	safeCssColor,
	sliceRichToHtmlPlain,
	wrapRichHtml
} from '../commands/html.js';
export { safeCssColor };
import {
	insertDefaultInTx,
	outdentInTx,
	registerTextRules,
	roleOfBlock,
	toggleMark,
	unhangEditorRange
} from '../commands/text.js';
import { pruneMoveIds, str } from '../core/local.js';
import { blocksInRange, caret, isBlocks, isRange, orderedRange } from '../core/selection.js';
import type { BlockDef, BlockId, BlockRecord, Editor, Plugin } from '../core/types.js';
import { CALLOUT_CHANGE_ICON, richTextPlaceholders as PH, TOGGLE_EMPTY_BODY } from '../labels.js';
import { blockElOf } from '../view/domSelection.js';
import { attr } from '../view/render.js';
import { registerInputOps } from '../view/view.js';
import { cleanHref, dispatchHost, domEl, insertVoidAfterSelection, on, stopEv } from './dom.js';

const isListType = (t?: string) =>
	!!t && /^(?:bullet|ordered|todo|(?:bullet|number)ed-list-item|todo-item)$/.test(t);
const RESET_TODO = { checked: undefined };
const RESET_BLOCK_DATA: Record<string, Record<string, undefined>> = {
	todo: RESET_TODO,
	'todo-item': RESET_TODO,
	heading: { level: undefined },
	toggle: { open: undefined },
	callout: { icon: undefined, tone: undefined },
	code: { language: undefined }
};
const isTodoType = (t?: string) => t === 'todo' || t === 'todo-item';

const toggleList = (ed: Editor, target: string) => {
	const sel = ed.selection;
	const id = isRange(sel) ? sel.anchor.block : sel?.ids[0];
	if (id && ed.blocks.has(target))
		ed.transact((tx) =>
			tx.patch(id, { type: tx.doc.block(id)?.type === target ? ed.defaultBlockType : target })
		);
};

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
	/* @__PURE__ */ '💡 ⚠️ ❗ ❓ ℹ️ ✅ ❌ 📌 📝 📣 🔔 💬 🔥 ⭐ ✨ 🚀 🎯 🎉 ❤️ 👍 👀 ⏰ 📅 📚 🧪 🐛 🛠️ 🔒 🌱 🤔'.split(
		' '
	);

export const DEFAULT_CALLOUT_ICON = '💡';

/** Sanitize a link href: allow `http:`, `https:`, `mailto:`, `tel:`, and relative URLs only. */
export const safeLinkHref = (href: unknown): string | null => {
	const t = cleanHref(href);
	if (t)
		try {
			if (/^(?:https?|mailto|tel):$/.test(new URL(t, 'https://r.invalid/').protocol)) return t;
		} catch {
			// invalid URL
		}
	return null;
};

const headingLevel = (b: BlockRecord): HeadingLevel => {
	const v = b.data?.level;
	return v === 2 || v === 'h2' ? 2 : v === 3 || v === 'h3' ? 3 : 1;
};

const colorAttrs = (b: BlockRecord): Record<string, string | null> => ({
	'data-edytor-color': safeCssColor(b.data?.color),
	'data-edytor-background': safeCssColor(b.data?.background)
});

const selectedBlockIds = (editor: Editor): readonly BlockId[] => {
	const sel = editor.selection;
	if (!sel) return [];
	if (isBlocks(sel)) return sel.ids;
	const raw = orderedRange(editor.doc, sel);
	if (!raw) return [];
	const r = unhangEditorRange(editor, raw);
	return blocksInRange(editor.doc, r.start, r.end);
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
		return (
			!!blk && !editor.roleOf(blk.type)?.void && (tx.patch(id, { data: { [field]: next } }), true)
		);
	});
};

const toggleField = (
	editor: Editor,
	id: BlockId,
	match: (type?: string) => boolean,
	field: string
): boolean =>
	!!editor.transact((tx) => {
		const blk = tx.doc.block(id);
		return match(blk?.type) && (tx.patch(id, { data: { [field]: !blk!.data?.[field] } }), true);
	});

/** Toggle the `checked` state of a `todo` block. */
export const toggleTodo = (editor: Editor, id: BlockId): boolean =>
	toggleField(editor, id, isTodoType, 'checked');

/** Toggle the `open` state of a `toggle` block. */
export const toggleOpen = (editor: Editor, id: BlockId): boolean =>
	toggleField(editor, id, (t) => t === 'toggle', 'open');

/** Turn a block into a `heading` with level `1 | 2 | 3` (or change its existing heading level). */
export const setHeadingLevel = (editor: Editor, id: BlockId, level: HeadingLevel): boolean =>
	(level === 1 || level === 2 || level === 3) &&
	!!editor.transact(
		(tx) => !!tx.doc.block(id) && (tx.patch(id, { type: 'heading', data: { level } }), true)
	);

const colorBlock = (
	tag: BlockDef['tag'],
	placeholder: BlockDef['placeholder'],
	extraAttrs?: BlockDef['attrs'],
	extra?: Partial<BlockDef>,
	onlyContentAttrs?: boolean
): BlockDef => {
	const merged: BlockDef['attrs'] = extraAttrs
		? (b) => ({ ...extraAttrs(b), ...colorAttrs(b) })
		: colorAttrs;
	return {
		tag,
		placeholder,
		blockAttrs: onlyContentAttrs ? colorAttrs : merged,
		attrs: merged,
		...extra
	};
};

const boolAttr =
	(key: string): BlockDef['attrs'] =>
	(b) => ({ [`data-${key}`]: `${!!b.data?.[key]}` });

const PARAGRAPH_DEF = /* @__PURE__ */ colorBlock('p', PH.empty);

const ctrlBlock = <K extends 'input' | 'button'>(
	placeholder: BlockDef['placeholder'],
	extraAttrs: BlockDef['attrs'],
	cls: string,
	tag: K,
	ctrlKey: string,
	setup: (
		ctrl: HTMLElementTagNameMap[K],
		block: BlockRecord,
		editor: Editor,
		contentSlot: HTMLElement,
		childrenSlot: HTMLElement,
		doc: Document
	) => [
		update: (b: BlockRecord) => void,
		onEvent: (e: Event) => void,
		extra?: HTMLElement,
		onDestroy?: () => void
	],
	ariaLabel?: string,
	extraDef?: Partial<BlockDef>
): BlockDef =>
	colorBlock('div', placeholder, extraAttrs, {
		class: cls,
		...extraDef,
		mount: (host, { block, editor, contentSlot, childrenSlot }) => {
			const doc = host.ownerDocument;
			const isIn = tag === 'input';
			const ctrlAttrs: Record<string, string> = {
				type: isIn ? 'checkbox' : 'button',
				class: `v9-${ctrlKey}`,
				[`data-edytor-${ctrlKey}`]: ''
			};
			if (ariaLabel) ctrlAttrs['aria-label'] = ariaLabel;
			const ctrl = domEl(doc, tag, ctrlAttrs);
			ctrl.contentEditable = 'false';
			const [update, onEvent, extra, onDestroy] = setup(
				ctrl,
				block,
				editor,
				contentSlot,
				childrenSlot,
				doc
			);
			const offEv = on(ctrl, isIn ? 'change' : 'click', onEvent);
			update(block);
			host.append(ctrl, contentSlot, childrenSlot);
			if (extra) host.appendChild(extra);
			return { update, destroy: () => (onDestroy?.(), offEv()) };
		}
	});

const TODO_DEF = /* @__PURE__ */ ctrlBlock(
	PH.todo,
	boolAttr('checked'),
	'v9-todo-text',
	'input',
	'todo-checkbox',
	(cb, block, editor) => [
		(b) => {
			cb.checked = !!b.data?.checked;
			cb.disabled = editor.readonly;
		},
		() => {
			if (editor.readonly) cb.checked = !!editor.doc.block(block.id)?.data?.checked;
			else toggleTodo(editor, block.id);
		}
	],
	'Toggle todo'
);

const TOGGLE_DEF = /* @__PURE__ */ ctrlBlock(
	PH.toggle,
	boolAttr('open'),
	'v9-toggle-summary',
	'button',
	'toggle-btn',
	(btn, block, editor, _contentSlot, childrenSlot, doc) => {
		const emptyBody = domEl(
			doc,
			'div',
			{ 'data-edytor-empty-body': '', contenteditable: 'false' },
			TOGGLE_EMPTY_BODY
		);
		const update = (b: BlockRecord) => {
			const open = !!b.data?.open;
			attr(btn, 'aria-expanded', `${open}`);
			childrenSlot.hidden = !open;
			emptyBody.hidden = !open || !!editor.doc.children(b.id).length || editor.readonly;
		};
		return [
			update,
			(e) => {
				e.preventDefault();
				if (!editor.readonly) toggleOpen(editor, block.id);
			},
			emptyBody,
			editor.onChange((c) => {
				const cur = c.orderChanged.has(block.id) && editor.doc.block(block.id);
				if (cur) update(cur);
			})
		];
	},
	'Toggle section'
);

const calloutIcon = (b: BlockRecord) =>
	typeof b.data?.icon === 'string' ? b.data.icon : DEFAULT_CALLOUT_ICON;

const CALLOUT_DEF = /* @__PURE__ */ ctrlBlock(
	PH.callout,
	(b) => ({ 'data-icon': calloutIcon(b), 'data-tone': str(b.data?.tone) || null }),
	'v9-callout-content',
	'button',
	'callout-icon',
	(iconEl, block, editor, contentSlot) => {
		attr(contentSlot, 'data-edytor-callout-title', '');
		return [
			(b) => {
				const icon = calloutIcon(b);
				iconEl.textContent = icon;
				iconEl.disabled = editor.readonly;
				attr(iconEl, 'data-empty', icon ? null : '');
			},
			(e) => {
				stopEv(e);
				if (!editor.readonly)
					dispatchHost(e, 'edytor:callout-icon', { blockId: block.id, anchor: iconEl });
			}
		];
	},
	undefined,
	{
		menu: (_ed, id) => [
			{
				id: 'callout.icon',
				label: CALLOUT_CHANGE_ICON,
				icon: 'callout.icon',
				run: (_e, _id, h) => {
					const el = blockElOf(
						(h ?? globalThis.document) as HTMLElement,
						id
					)?.querySelector<HTMLElement>('[data-edytor-callout-icon]');
					return !!el && (el.click(), true);
				}
			}
		]
	}
);

const nonContainerParent = (ed: Editor, d: Editor['doc'], id: BlockId): BlockId | null => {
	const p = d.parentOf(id);
	return p && !roleOfBlock(ed, p, d)?.container ? p : null;
};

const patchSelectionBlocks = (
	editor: Editor,
	type: string,
	data?: Record<string, unknown>
): boolean => {
	const ids = selectedBlockIds(editor).filter((id) => {
		const b = editor.doc.block(id);
		const r = b && editor.roleOf(b.type);
		return !!b && !r?.void && !r?.container && b.type !== 'tableCell';
	});
	return (
		!!ids.length &&
		!!editor.transact((tx) => {
			for (const id of ids) {
				const blk = tx.doc.block(id);
				if (!blk) continue;
				const reset = blk.type !== type ? RESET_BLOCK_DATA[blk.type] : undefined;
				const nextData = reset ? { ...reset, ...data } : data;
				if (type === 'code') prepareCodeInTx(editor, tx, id, true);
				tx.patch(id, { type, data: nextData });
			}
			return true;
		})
	);
};

const indentSelection = (ed: Editor, indent: boolean): boolean => {
	const ids = pruneMoveIds(selectedBlockIds(ed), (id) => ed.doc.parentOf(id));
	const isFlat = (id: BlockId) => {
		const r = roleOfBlock(ed, id);
		return !r?.island && !r?.void && !r?.container;
	};
	if (!ids.length || !ids.every(isFlat)) return false;
	const idSet = new Set(ids);
	const moved = !!ed.transact((tx) => {
		const d = tx.doc;
		const groups = new Map<BlockId, BlockId[]>();
		const add = (k: BlockId, id: BlockId) => (groups.get(k) ?? groups.set(k, []).get(k)!).push(id);
		for (const id of ids) {
			if (indent) {
				const pos = d.positionOf(id);
				if (!pos || pos.index <= 0) continue;
				const prev = d
					.children(pos.parent)
					.slice(0, pos.index)
					.findLast((s) => !idSet.has(s));
				const prevBlk = prev && d.block(prev);
				if (
					prevBlk &&
					isFlat(prev) &&
					(prevBlk.type !== 'toggle' || prevBlk.data.open) &&
					ed.canPlace([id], prev)
				)
					add(prev, id);
			} else {
				const parent = nonContainerParent(ed, d, id);
				const parentPos = parent && d.positionOf(parent);
				if (parentPos && ed.canPlace([id], parentPos.parent)) add(parent, id);
			}
		}
		const entries = [...groups];
		if (!indent) entries.reverse();
		for (const [k, group] of entries) {
			const p = indent ? null : d.positionOf(k)!;
			tx.move(group, p ? p.parent : k, p ? p.index + 1 : d.children(k).length);
		}
		return entries.length > 0;
	});
	return moved || ids.some((id) => isListType(ed.doc.block(id)?.type));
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
	registerHtmlCodec(editor, {
		parse: (html, def) => parseHtmlToBlocks(html, def, editor.blocks),
		wrap: (b, inner) => wrapRichHtml(b, inner, editor.blocks),
		slice: sliceRichToHtmlPlain
	});
	registerInputOps(editor, {
		insertOrderedList: (ed) => toggleList(ed, 'ordered'),
		insertUnorderedList: (ed) => toggleList(ed, 'bullet'),
		insertHorizontalRule: (ed) =>
			void (ed.blocks.has('divider') && insertVoidAfterSelection(ed, { type: 'divider' }))
	});
	registerTextRules(editor, {
		resetData: RESET_BLOCK_DATA,
		split(ed, tx, at, blk, len, nextType, keepMarks) {
			const d = tx.doc;
			const def = ed.defaultBlockType;
			const { block: id, offset } = at;
			const bt = blk.type;
			const isList = isListType(bt);
			const todoData = (t: string) => (isTodoType(t) ? { checked: false } : undefined);
			if (!nextType) {
				if (!len && (isList || bt === 'quote' || bt === 'callout')) {
					if (!(nonContainerParent(ed, d, id) && outdentInTx(ed, tx, id)))
						tx.patch(id, { type: def, data: RESET_BLOCK_DATA[bt] });
					return (tx.select(caret(id, 0)), true);
				}
				const kids = d.children(id);
				if (
					offset === len &&
					((bt === 'toggle' && blk.data?.open) || bt === 'callout') &&
					(len || kids.length)
				) {
					const k0 = kids[0];
					if (k0 && !d.lengthOf(k0)) tx.select(caret(k0, 0));
					else insertDefaultInTx(ed, tx, id, 0, def);
					return true;
				}
				if (
					!offset &&
					len > 0 &&
					(bt === 'heading' || (isTodoType(bt) && blk.data.checked) || (isList && kids.length > 0))
				) {
					const pos = d.positionOf(id);
					if (pos) {
						const above = isList ? bt : def;
						tx.insert(pos.parent, pos.index, [{ type: above, data: todoData(above) }]);
						return (tx.select(caret(id, 0, keepMarks)), true);
					}
				}
			}
			const type = nextType ?? (isList ? bt : undefined);
			return type ? { type, data: todoData(type) } : false;
		},
		backIsland: (ed, tx, p, blk) =>
			blk.type === 'code' &&
			!tx.doc.lengthOf(p.block) &&
			(tx.patch(p.block, { type: ed.defaultBlockType, data: RESET_BLOCK_DATA.code }),
			tx.select(caret(p.block, 0)),
			true),
		canMergeForward: (tx, p, blk) =>
			!(blk.type === 'toggle' && !blk.data.open && tx.doc.children(p.block).length)
	});
	// Upgrade the core's bare default `paragraph` so it inherits block color attributes
	// without overwriting a user-provided custom `paragraph` definition.
	const existing = editor.blocks.get('paragraph');
	if (existing && !existing.attrs && !existing.mount) editor.blocks.set('paragraph', PARAGRAPH_DEF);

	const listDef = (kind: string): BlockDef =>
		colorBlock('div', PH.list, () => ({ 'data-list': kind }), undefined, true);
	const bulletDef = listDef('bullet');
	const orderedDef = listDef('ordered');

	const marks: Record<
		string,
		{ tag: string; attrs?: (v: unknown) => Record<string, string | null> }
	> = {
		link: {
			tag: 'a',
			attrs: (v) => {
				const href = safeLinkHref(typeof v === 'string' ? v : (v as { href?: unknown })?.href);
				return { href, rel: href ? 'noopener noreferrer' : null, target: href ? '_blank' : null };
			}
		},
		highlight: colorMark('mark', 'background'),
		textColor: colorMark('span', 'color'),
		backgroundColor: colorMark('span', 'background-color')
	};
	for (const [k, tag] of MARK_TAGS) marks[k] = { tag };

	const keymap: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean | void> = {
		'mod+k': (_ed, ev) => dispatchHost(ev, 'edytor:open-link'),
		'mod+/': (ed, ev) => {
			const id = selectedBlockIds(ed)[0];
			return !!id && dispatchHost(ev, 'edytor:open-block-menu', { blockId: id });
		},
		'mod+d': (ed) => duplicateBlocks(ed, selectedBlockIds(ed)).length > 0,
		'mod+shift+arrowup': (ed) => moveBlocksStep(ed, selectedBlockIds(ed), -1),
		'mod+shift+arrowdown': (ed) => moveBlocksStep(ed, selectedBlockIds(ed), 1),
		tab: (ed) => indentSelection(ed, true),
		'shift+tab': (ed) => indentSelection(ed, false)
	};
	for (const x of 'b:bold i:italic u:underline e:code shift+s:strike'.split(' ')) {
		const [k, m] = x.split(':');
		keymap[`mod+${k}`] = (ed) => toggleMark(ed, m!);
	}
	'paragraph heading:1 heading:2 heading:3 todo bullet ordered toggle code quote'
		.split(' ')
		.forEach((x, i) => {
			const [type, lvl] = x.split(':');
			const data = lvl ? { level: +lvl } : type === 'todo' ? { checked: false } : undefined;
			keymap[`mod+alt+${i}`] = (ed) => patchSelectionBlocks(ed, type!, data);
		});

	return {
		blocks: {
			paragraph: PARAGRAPH_DEF,
			heading: colorBlock(
				(b) => `h${headingLevel(b)}`,
				(b) => PH.heading(headingLevel(b)),
				(b) => ({ 'data-level': `${headingLevel(b)}` }),
				undefined,
				true
			),
			quote: colorBlock('blockquote', PH.quote),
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
		marks,
		keymap
	};
};
