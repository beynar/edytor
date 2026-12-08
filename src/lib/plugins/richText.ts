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
import { pruneMoveIds } from '../core/local.js';
import { blocksInRange, caret, orderedRange } from '../core/selection.js';
import type { BlockDef, BlockId, BlockRecord, Editor, Plugin } from '../core/types.js';
import { CALLOUT_CHANGE_ICON, richTextPlaceholders as PH, TOGGLE_EMPTY_BODY } from '../labels.js';
import { blockElOf } from '../view/domSelection.js';
import { attr } from '../view/render.js';
import { registerInputOps } from '../view/view.js';
import { cleanHref, dispatchHost, domEl, insertVoidAfterSelection, on } from './dom.js';

const CONTINUING_LIST_TYPES = new Set(
	'bullet ordered todo bulleted-list-item numbered-list-item todo-item'.split(' ')
);
const RESET_TODO = { checked: undefined };
const RESET_BLOCK_DATA: Record<string, Record<string, undefined>> = {
	todo: RESET_TODO,
	'todo-item': RESET_TODO,
	heading: { level: undefined },
	toggle: { open: undefined },
	callout: { icon: undefined, tone: undefined },
	code: { language: undefined }
};
const isTodoType = (t: string) => t === 'todo' || t === 'todo-item';

const toggleList = (ed: Editor, target: string) => {
	const id = ed.selection?.kind === 'range' ? ed.selection.anchor.block : ed.selection?.ids[0];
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
	'💡 ⚠️ ❗ ❓ ℹ️ ✅ ❌ 📌 📝 📣 🔔 💬 🔥 ⭐ ✨ 🚀 🎯 🎉 ❤️ 👍 👀 ⏰ 📅 📚 🧪 🐛 🛠️ 🔒 🌱 🤔'.split(
		' '
	);

export const DEFAULT_CALLOUT_ICON = '💡';

const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/** Sanitize a link href: allow `http:`, `https:`, `mailto:`, `tel:`, and relative URLs only. */
export const safeLinkHref = (href: unknown): string | null => {
	const trimmed = cleanHref(href);
	if (!trimmed) return null;
	try {
		return SAFE_LINK_PROTOCOLS.has(new URL(trimmed, 'https://relative.invalid/').protocol)
			? trimmed
			: null;
	} catch {
		return null;
	}
};

const clampHeadingLevel = (value: unknown): HeadingLevel =>
	value === 2 || value === 'h2' ? 2 : value === 3 || value === 'h3' ? 3 : 1;

const colorAttrs = (b: BlockRecord): Record<string, string | null> => ({
	'data-edytor-color': safeCssColor(b.data?.color),
	'data-edytor-background': safeCssColor(b.data?.background)
});

const selectedBlockIds = (editor: Editor): readonly BlockId[] => {
	const sel = editor.selection;
	if (!sel) return [];
	if (sel.kind === 'blocks') return sel.ids;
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
	toggleField(editor, id, isTodoType, 'checked');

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

const colorBlock = (
	tag: BlockDef['tag'],
	placeholder: BlockDef['placeholder'],
	extraAttrs?: BlockDef['attrs'],
	extra?: Partial<BlockDef>,
	onlyContentAttrs = false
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

const PARAGRAPH_DEF = colorBlock('p', PH.empty);

const mountWithCtrl =
	<K extends keyof HTMLElementTagNameMap>(
		tag: K,
		attrs: Record<string, string>,
		event: 'change' | 'click',
		setup: (
			ctrl: HTMLElementTagNameMap[K],
			ctx: {
				host: HTMLElement;
				doc: Document;
				block: BlockRecord;
				editor: Editor;
				contentSlot: HTMLElement;
				childrenSlot: HTMLElement;
			}
		) => {
			update: (b: BlockRecord) => void;
			onEvent: (e: Event) => void;
			extra?: HTMLElement;
			onDestroy?: () => void;
		}
	): BlockDef['mount'] =>
	(host, ctx) => {
		const doc = host.ownerDocument;
		const ctrl = domEl(doc, tag, attrs);
		ctrl.contentEditable = 'false';
		const { update, onEvent, extra, onDestroy } = setup(ctrl, { host, doc, ...ctx });
		const offEv = on(ctrl, event, onEvent);
		update(ctx.block);
		host.append(ctrl, ctx.contentSlot, ctx.childrenSlot, ...(extra ? [extra] : []));
		return { update, destroy: () => (onDestroy?.(), offEv()) };
	};

const TODO_DEF = colorBlock(
	'div',
	PH.todo,
	(b) => ({ 'data-checked': String(!!b.data?.checked) }),
	{
		class: 'v9-todo-text',
		mount: mountWithCtrl(
			'input',
			{
				type: 'checkbox',
				class: 'v9-todo-checkbox',
				'data-edytor-todo-checkbox': '',
				'aria-label': 'Toggle todo'
			},
			'change',
			(cb, { block, editor }) => ({
				update: (b) => {
					cb.checked = Boolean(b.data?.checked);
					cb.disabled = editor.readonly;
				},
				onEvent: () => {
					if (editor.readonly) cb.checked = Boolean(editor.doc.block(block.id)?.data?.checked);
					else toggleTodo(editor, block.id);
				}
			})
		)
	}
);

const TOGGLE_DEF = colorBlock('div', PH.toggle, (b) => ({ 'data-open': String(!!b.data?.open) }), {
	class: 'v9-toggle-summary',
	mount: mountWithCtrl(
		'button',
		{
			type: 'button',
			class: 'v9-toggle-btn',
			'data-edytor-toggle-btn': '',
			'aria-label': 'Toggle section'
		},
		'click',
		(btn, { doc, block, editor, childrenSlot }) => {
			const emptyBody = domEl(
				doc,
				'div',
				{ 'data-edytor-empty-body': '', contenteditable: 'false' },
				TOGGLE_EMPTY_BODY
			);
			const update = (b: BlockRecord) => {
				const open = Boolean(b.data?.open);
				btn.setAttribute('aria-expanded', String(open));
				childrenSlot.hidden = !open;
				emptyBody.hidden = !open || editor.doc.children(b.id).length > 0 || editor.readonly;
			};
			const onDestroy = editor.onChange((c) => {
				const cur = c.orderChanged.has(block.id) ? editor.doc.block(block.id) : undefined;
				if (cur) update(cur);
			});
			return {
				update,
				extra: emptyBody,
				onDestroy,
				onEvent: (e) => {
					e.preventDefault();
					if (!editor.readonly) toggleOpen(editor, block.id);
				}
			};
		}
	)
});

const calloutIcon = (b: BlockRecord) =>
	typeof b.data?.icon === 'string' ? b.data.icon : DEFAULT_CALLOUT_ICON;

const CALLOUT_DEF = colorBlock(
	'div',
	PH.callout,
	(b) => ({
		'data-icon': calloutIcon(b),
		'data-tone': typeof b.data?.tone === 'string' && b.data.tone ? b.data.tone : null
	}),
	{
		class: 'v9-callout-content',
		menu: (_ed, id) => [
			{
				id: 'callout.icon',
				label: CALLOUT_CHANGE_ICON,
				icon: 'callout.icon',
				run: (_e, _id, h) => {
					const root = h ?? (typeof document !== 'undefined' ? document : null);
					const el = root
						? blockElOf(root as HTMLElement, id)?.querySelector<HTMLElement>(
								'[data-edytor-callout-icon]'
							)
						: null;
					return !!el && (el.click(), true);
				}
			}
		],
		mount: mountWithCtrl(
			'button',
			{ type: 'button', class: 'v9-callout-icon', 'data-edytor-callout-icon': '' },
			'click',
			(iconEl, { host, block, editor, contentSlot }) => {
				contentSlot.setAttribute('data-edytor-callout-title', '');
				return {
					update: (b) => {
						const icon = calloutIcon(b);
						iconEl.textContent = icon;
						iconEl.disabled = editor.readonly;
						attr(iconEl, 'data-empty', icon === '' ? '' : null);
					},
					onEvent: (e) => {
						e.preventDefault();
						e.stopPropagation();
						if (!editor.readonly)
							host.dispatchEvent(
								new CustomEvent('edytor:callout-icon', {
									bubbles: true,
									detail: { blockId: block.id, anchor: iconEl }
								})
							);
					}
				};
			}
		)
	}
);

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
	return (
		!!ids.length &&
		!!editor.transact((tx) => {
			for (const id of ids) {
				const blk = tx.doc.block(id);
				if (!blk) continue;
				const reset = blk.type !== change.type ? RESET_BLOCK_DATA[blk.type] : undefined;
				const data = reset ? { ...reset, ...change.data } : change.data;
				if (change.type === 'code') prepareCodeInTx(editor, tx, id, true);
				tx.patch(id, data ? { type: change.type, data } : { type: change.type });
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
				const sibs = d.children(pos.parent);
				let pi = pos.index - 1;
				while (pi >= 0 && idSet.has(sibs[pi]!)) pi--;
				const prev = pi >= 0 ? sibs[pi] : undefined;
				const prevBlk = prev ? d.block(prev) : undefined;
				if (
					prevBlk &&
					isFlat(prev!) &&
					(prevBlk.type !== 'toggle' || prevBlk.data.open) &&
					ed.canPlace([id], prev!)
				)
					add(prev!, id);
			} else {
				const parent = d.parentOf(id);
				const parentPos =
					parent && !roleOfBlock(ed, parent, d)?.container ? d.positionOf(parent) : null;
				if (parentPos && ed.canPlace([id], parentPos.parent)) add(parent!, id);
			}
		}
		const entries = [...groups.entries()];
		if (!indent) entries.reverse();
		for (const [k, group] of entries) {
			if (indent) tx.move(group, k, d.children(k).length);
			else {
				const pPos = d.positionOf(k)!;
				tx.move(group, pPos.parent, pPos.index + 1);
			}
		}
		return entries.length > 0;
	});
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
	registerHtmlCodec(editor, {
		parse: parseHtmlToBlocks,
		wrap: wrapRichHtml,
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
			const isList = CONTINUING_LIST_TYPES.has(blk.type);
			const todoData = (t: string) => (isTodoType(t) ? { checked: false } : undefined);
			if (!nextType && !len && (isList || blk.type === 'quote' || blk.type === 'callout')) {
				const parent = d.parentOf(id);
				if (parent && !roleOfBlock(ed, parent, d)?.container && outdentInTx(ed, tx, id))
					return (tx.select(caret(id, 0)), true);
				return (
					tx.patch(id, { type: def, data: RESET_BLOCK_DATA[blk.type] }),
					tx.select(caret(id, 0)),
					true
				);
			}
			const kids = d.children(id);
			if (
				!nextType &&
				offset === len &&
				((blk.type === 'toggle' && blk.data?.open) || blk.type === 'callout') &&
				(len || kids.length)
			) {
				const k0 = kids[0];
				if (k0 && !d.lengthOf(k0)) tx.select(caret(k0, 0));
				else insertDefaultInTx(ed, tx, id, 0, def);
				return true;
			}
			if (
				!nextType &&
				!offset &&
				len > 0 &&
				(blk.type === 'heading' ||
					(isTodoType(blk.type) && !!blk.data.checked) ||
					(isList && kids.length > 0))
			) {
				const pos = d.positionOf(id);
				if (pos) {
					const above = isList ? blk.type : def;
					const data = todoData(above);
					tx.insert(pos.parent, pos.index, [{ type: above, ...(data ? { data } : {}) }]);
					return (tx.select(caret(id, 0, keepMarks)), true);
				}
			}
			const type = nextType ?? (isList ? blk.type : undefined);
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
	const existingParagraph = editor.blocks.get('paragraph');
	if (existingParagraph && !existingParagraph.attrs && !existingParagraph.mount) {
		editor.blocks.set('paragraph', PARAGRAPH_DEF);
	}

	const listDef = (kind: string): BlockDef =>
		colorBlock('div', PH.list, () => ({ 'data-list': kind }), undefined, true);
	const bulletDef = listDef('bullet');
	const orderedDef = listDef('ordered');

	return {
		blocks: {
			paragraph: PARAGRAPH_DEF,
			heading: colorBlock(
				(b) => `h${clampHeadingLevel(b.data?.level)}`,
				(b) => PH.heading(clampHeadingLevel(b.data?.level)),
				(b) => ({ 'data-level': String(clampHeadingLevel(b.data?.level)) }),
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
		marks: {
			...Object.fromEntries(MARK_TAGS.map(([k, tag]) => [k, { tag }])),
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
		},
		keymap: {
			...Object.fromEntries(
				'b:bold i:italic u:underline e:code shift+s:strike'
					.split(' ')
					.map((s) => s.split(':'))
					.map(([k, m]) => [`mod+${k}`, (ed: Editor) => toggleMark(ed, m!)])
			),
			'mod+k': (_ed, ev) => dispatchHost(ev, 'edytor:open-link'),
			'mod+/': (ed, ev) => {
				const id = selectedBlockIds(ed)[0];
				return !!id && dispatchHost(ev, 'edytor:open-block-menu', { blockId: id });
			},
			'mod+d': (ed) => duplicateBlocks(ed, selectedBlockIds(ed)).length > 0,
			'mod+shift+arrowup': (ed) => moveBlocksStep(ed, selectedBlockIds(ed), -1),
			'mod+shift+arrowdown': (ed) => moveBlocksStep(ed, selectedBlockIds(ed), 1),
			...Object.fromEntries(
				'paragraph heading:1 heading:2 heading:3 todo bullet ordered toggle code quote'
					.split(' ')
					.map((s, i) => {
						const [type, lvl] = s.split(':');
						const data = lvl ? { level: +lvl } : type === 'todo' ? { checked: false } : undefined;
						return [
							`mod+alt+${i}`,
							(ed: Editor) =>
								patchSelectionBlocks(ed, data ? { type: type!, data } : { type: type! })
						];
					})
			),
			tab: (ed) => indentSelection(ed, true),
			'shift+tab': (ed) => indentSelection(ed, false)
		}
	};
};
