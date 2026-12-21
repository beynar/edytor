import { isString } from '../utils/collections.js';
import { blockLength, childrenOf, blockOf, selectionOf, roleFor } from '../core/access.js';
import { prevent } from '../utils/dom.js';
import { isReadonly } from '../core/editor.js';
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
import {
	TOGGLE_TODO,
	TOGGLE_SECTION,
	CALLOUT_CHANGE_ICON,
	richTextPlaceholders as PH,
	TOGGLE_EMPTY_BODY
} from '../labels.js';
import { blockElOf, edAttr } from '../view/domSelection.js';
import { attr } from '../view/render.js';
import { registerInputOps } from '../view/view.js';
import {
	controlText,
	addEl,
	cleanHref,
	dispatchHost,
	EXT_REL,
	insertVoidAfterSelection,
	on,
	stopEv
} from './dom.js';

const isListType = (t?: string) =>
	!!t && /^(ordered|todo(-item)?|(bullet|number)ed-list-item|bullet)$/.test(t);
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
const isToggle = (t?: string) => t === 'toggle';

const toggleList = (ed: Editor, target: string) => {
	const sel = ed.selection;
	const id = isRange(sel) ? sel.anchor.block : sel?.ids[0];
	if (id && ed.blocks.has(target))
		ed.transact((tx) =>
			tx.patch(id, { type: blockOf(tx.doc, id)?.type === target ? ed.defaultBlockType : target })
		);
};

/** Notion-style block palette names (`null` resets to default). */
export const BLOCK_COLORS =
	/* @__PURE__ */ 'gray brown orange yellow green blue purple pink red'.split(
		' '
	) as unknown as readonly [
		'gray',
		'brown',
		'orange',
		'yellow',
		'green',
		'blue',
		'purple',
		'pink',
		'red'
	];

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
			if (/^(https?|mailto|tel):$/.test(new URL(t, 'https://r.invalid/').protocol)) return t;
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
	[edAttr('color')]: safeCssColor(b.data?.color),
	[edAttr('background')]: safeCssColor(b.data?.background)
});

const selectedBlockIds = (editor: Editor): readonly BlockId[] => {
	const sel = selectionOf(editor),
		d = editor.doc;
	if (!sel) return [];
	if (isBlocks(sel)) return sel.ids;
	const raw = orderedRange(d, sel),
		r = raw && unhangEditorRange(editor, raw);
	return r ? blocksInRange(d, r.start, r.end) : [];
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
		const blk = blockOf(tx.doc, id);
		return (
			!!blk && !roleFor(editor, blk.type)?.void && (tx.patch(id, { data: { [field]: next } }), true)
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
		const blk = blockOf(tx.doc, id);
		return match(blk?.type) && (tx.patch(id, { data: { [field]: !blk!.data?.[field] } }), true);
	});

/** Toggle the `checked` state of a `todo` block. */
export const toggleTodo = (editor: Editor, id: BlockId): boolean =>
	toggleField(editor, id, isTodoType, 'checked');

/** Toggle the `open` state of a `toggle` block. */
export const toggleOpen = (editor: Editor, id: BlockId): boolean =>
	toggleField(editor, id, isToggle, 'open');

/** Turn a block into a `heading` with level `1 | 2 | 3` (or change its existing heading level). */
export const setHeadingLevel = (editor: Editor, id: BlockId, level: HeadingLevel): boolean =>
	(level === 1 || level === 2 || level === 3) &&
	!!editor.transact(
		(tx) => !!blockOf(tx.doc, id) && (tx.patch(id, { type: 'heading', data: { level } }), true)
	);

const colorBlock = (
	tag: BlockDef['tag'],
	placeholder: BlockDef['placeholder'],
	extraAttrs?: BlockDef['attrs'],
	extra?: Partial<BlockDef> | 1
): BlockDef => {
	const merged: BlockDef['attrs'] = extraAttrs
		? (b) => ({ ...extraAttrs(b), ...colorAttrs(b) })
		: colorAttrs;
	return {
		tag,
		placeholder,
		blockAttrs: extra === 1 ? colorAttrs : merged,
		attrs: merged,
		...(extra !== 1 && extra)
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
	ctrlKey: 'todo-checkbox' | 'toggle-btn' | 'callout-icon',
	setup: (
		ctrl: HTMLElementTagNameMap[K],
		block: BlockRecord,
		editor: Editor,
		contentSlot: HTMLElement,
		childrenSlot: HTMLElement,
		host: HTMLElement
	) => [update: (b: BlockRecord) => void, onEvent: (e: Event) => void, onDestroy?: () => void],
	ariaLabel: string,
	extraDef?: Partial<BlockDef>
): BlockDef =>
	colorBlock('div', placeholder, extraAttrs, {
		class: cls,
		...extraDef,
		mount: (host, { block, editor, contentSlot, childrenSlot }) => {
			const isIn = tag === 'input',
				ctrl = addEl(host, tag, {
					type: isIn ? 'checkbox' : 'button',
					class: `v9-${ctrlKey}`,
					[edAttr(ctrlKey)]: '',
					'aria-label': controlText(editor, ariaLabel),
					contenteditable: 'false'
				});
			host.append(contentSlot, childrenSlot);
			const [update, onEvent, onDestroy] = setup(
				ctrl,
				block,
				editor,
				contentSlot,
				childrenSlot,
				host
			);
			const offEv = on(ctrl, isIn ? 'change' : 'click', onEvent);
			update(block);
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
			cb.disabled = isReadonly(editor);
		},
		() => {
			if (isReadonly(editor)) cb.checked = !!blockOf(editor.doc, block.id)?.data?.checked;
			else toggleField(editor, block.id, isTodoType, 'checked');
		}
	],
	TOGGLE_TODO
);

const TOGGLE_DEF = /* @__PURE__ */ ctrlBlock(
	PH.toggle,
	boolAttr('open'),
	'v9-toggle-summary',
	'button',
	'toggle-btn',
	(btn, block, editor, _contentSlot, childrenSlot, host) => {
		const emptyBody = addEl(
			host,
			'div',
			{ [edAttr('empty-body')]: '', contenteditable: 'false' },
			controlText(editor, TOGGLE_EMPTY_BODY)
		);
		const update = (b: BlockRecord) => {
			const open = !!b.data?.open;
			attr(btn, 'aria-expanded', `${open}`);
			childrenSlot.hidden = !open;
			emptyBody.hidden = !open || !!childrenOf(editor.doc, b.id).length || isReadonly(editor);
		};
		return [
			update,
			(e) => {
				prevent(e);
				if (!isReadonly(editor)) toggleField(editor, block.id, isToggle, 'open');
			},
			editor.onChange((c) => {
				const cur = c.orderChanged.has(block.id) && blockOf(editor.doc, block.id);
				if (cur) update(cur);
			})
		];
	},
	TOGGLE_SECTION
);

const calloutIcon = (b: BlockRecord) =>
	isString(b.data?.icon) ? b.data.icon : DEFAULT_CALLOUT_ICON;

const CALLOUT_DEF = /* @__PURE__ */ ctrlBlock(
	PH.callout,
	(b) => ({ 'data-icon': calloutIcon(b), 'data-tone': str(b.data?.tone) || null }),
	'v9-callout-content',
	'button',
	'callout-icon',
	(iconEl, block, editor, contentSlot) => {
		attr(contentSlot, edAttr('callout-title'), '');
		return [
			(b) => {
				const icon = calloutIcon(b);
				iconEl.textContent = icon;
				iconEl.disabled = isReadonly(editor);
				attr(iconEl, 'data-empty', icon ? null : '');
			},
			(e) => {
				stopEv(e);
				if (!isReadonly(editor))
					dispatchHost(e, 'edytor:callout-icon', { blockId: block.id, anchor: iconEl });
			}
		];
	},
	CALLOUT_CHANGE_ICON,
	{
		menu: (_ed, id) => {
			const act = 'callout.icon';
			return [
				{
					id: act,
					label: CALLOUT_CHANGE_ICON,
					icon: act,
					run: (_e, _id, h) => {
						const el = blockElOf(
							(h ?? globalThis.document) as HTMLElement,
							id
						)?.querySelector<HTMLElement>(`[${edAttr('callout-icon')}]`);
						return !!el && (el.click(), true);
					}
				}
			];
		}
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
		const b = blockOf(editor.doc, id);
		const r = b && roleFor(editor, b.type);
		return !!b && !r?.void && !r?.container && b.type !== 'tableCell';
	});
	return (
		!!ids.length &&
		!!editor.transact((tx) => {
			for (const id of ids) {
				const blk = blockOf(tx.doc, id)!,
					reset = blk.type !== type ? RESET_BLOCK_DATA[blk.type] : undefined;
				if (type === 'code') prepareCodeInTx(editor, tx, id, true);
				tx.patch(id, { type, data: reset ? { ...reset, ...data } : data });
			}
			return true;
		})
	);
};

const indentSelection = (ed: Editor, indent: boolean): boolean => {
	const d0 = ed.doc,
		ids = pruneMoveIds(selectedBlockIds(ed), (id) => d0.parentOf(id)),
		isFlat = (id: BlockId) => {
			const r = roleOfBlock(ed, id);
			return !r?.island && !r?.void && !r?.container;
		};
	if (!ids.length || !ids.every(isFlat)) return false;
	const idSet = new Set(ids);
	const moved = !!ed.transact((tx) => {
		const d = tx.doc,
			groups = new Map<BlockId, BlockId[]>();
		for (const id of ids) {
			let k: BlockId | null = null,
				dest: BlockId | null = null;
			if (indent) {
				const pos = d.positionOf(id),
					prev =
						pos &&
						d
							.children(pos.parent)
							.slice(0, pos.index)
							.findLast((s) => !idSet.has(s)),
					pb = prev && d.block(prev);
				if (pb && isFlat(prev) && (!isToggle(pb.type) || pb.data.open)) k = dest = prev;
			} else {
				const parent = nonContainerParent(ed, d, id),
					pp = parent && d.positionOf(parent);
				if (pp) ((k = parent), (dest = pp.parent));
			}
			if (k && ed.canPlace([id], dest)) (groups.get(k) ?? groups.set(k, []).get(k)!).push(id);
		}
		for (const [k, group] of indent ? groups : [...groups].reverse()) {
			const p = indent ? null : d.positionOf(k)!;
			tx.move(group, p ? p.parent : k, p ? p.index + 1 : d.children(k).length);
		}
		return groups.size > 0;
	});
	return moved || ids.some((id) => isListType(d0.block(id)?.type));
};

const colorMark = (prop: string, tag = 'span') => ({
	tag,
	attrs: (v: unknown) => {
		const c = safeCssColor(v);
		return { style: c ? `${prop}:${c}` : null };
	}
});

/** Full v9 rich-text plugin: blocks, marks (with URL & CSS sanitization), colors, and keymap. */
export const richTextPlugin = (): Plugin => (editor) => {
	const { blocks } = editor;
	registerHtmlCodec(editor, {
		parse: (html, def) => parseHtmlToBlocks(html, def, blocks),
		wrap: (b, inner) => wrapRichHtml(b, inner, blocks),
		slice: sliceRichToHtmlPlain
	});
	registerInputOps(editor, {
		insertOrderedList: (ed) => toggleList(ed, 'ordered'),
		insertUnorderedList: (ed) => toggleList(ed, 'bullet'),
		insertHorizontalRule: (ed) =>
			void (blocks.has('divider') && insertVoidAfterSelection(ed, { type: 'divider' }))
	});
	const sel0 = (
		tx: Parameters<Parameters<Editor['transact']>[0]>[0],
		id: BlockId,
		marks?: Record<string, unknown>
	) => tx.select(caret(id, 0, marks));
	registerTextRules(editor, {
		resetData: RESET_BLOCK_DATA,
		split(ed, tx, { block: id, offset }, blk, len, nextType, keepMarks) {
			const d = tx.doc,
				def = ed.defaultBlockType,
				bt = blk.type,
				isList = isListType(bt),
				todoData = (t: string) => (isTodoType(t) ? { checked: false } : undefined);
			if (!nextType) {
				if (
					(!len || (isList && !/\S/.test(d.textOf(id)))) &&
					(isList || bt === 'quote' || bt === 'callout')
				) {
					if (len) tx.splice(id, 0, len);
					if (!(nonContainerParent(ed, d, id) && outdentInTx(ed, tx, id)))
						tx.patch(id, { type: def, data: RESET_BLOCK_DATA[bt] });
					return (sel0(tx, id), true);
				}
				const kids = d.children(id);
				if (
					offset === len &&
					((isToggle(bt) && blk.data.open) || bt === 'callout') &&
					(len || kids.length)
				) {
					const k0 = kids[0];
					k0 && !d.lengthOf(k0) ? sel0(tx, k0) : insertDefaultInTx(ed, tx, id, 0, def);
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
						return (
							tx.insert(pos.parent, pos.index, [{ type: above, data: todoData(above) }]),
							sel0(tx, id, keepMarks),
							true
						);
					}
				}
			}
			const type = nextType ?? (isList && bt);
			return type ? { type, data: todoData(type) } : false;
		},
		backIsland: (ed, tx, { block: id }, blk) =>
			blk.type === 'code' &&
			!blockLength(tx.doc, id) &&
			(tx.patch(id, { type: ed.defaultBlockType, data: RESET_BLOCK_DATA.code }),
			sel0(tx, id),
			true),
		canMergeForward: (tx, p, blk) =>
			!(isToggle(blk.type) && !blk.data.open && childrenOf(tx.doc, p.block).length)
	});
	// Upgrade the core's bare default `paragraph` so it inherits block color attributes
	// without overwriting a user-provided custom `paragraph` definition.
	const existing = blocks.get('paragraph');
	if (existing && !existing.attrs && !existing.mount) blocks.set('paragraph', PARAGRAPH_DEF);

	const listDef = (kind: string): BlockDef =>
		colorBlock('div', PH.list, () => ({ 'data-list': kind }), 1);
	const bulletDef = listDef('bullet');
	const orderedDef = listDef('ordered');

	const marks: Record<
		string,
		{ tag: string; attrs?: (v: unknown) => Record<string, string | null> }
	> = {
		link: {
			tag: 'a',
			attrs: (v) => {
				const href = safeLinkHref(isString(v) ? v : (v as { href?: unknown })?.href);
				return { href, rel: href ? EXT_REL : null, target: href ? '_blank' : null };
			}
		},
		highlight: colorMark('background', 'mark'),
		textColor: colorMark('color'),
		backgroundColor: colorMark('background-color')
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
				1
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
