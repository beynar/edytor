import { prevent } from '../utils/dom.js';
import { isReadonly } from '../core/editor.js';
import {
	deleteBlocks,
	duplicateBlock,
	duplicateBlocks,
	moveBlocksStep
} from '../commands/blocks.js';
import { stopCap, toggleMark as toggleMarkCmd } from '../commands/text.js';
import { pruneMoveIds, sameMarks } from '../core/local.js';
import {
	blocksInRange,
	caret,
	isBlocks,
	isCollapsed,
	isExpanded,
	isCaret,
	isRange,
	orderedRange,
	sameSelection,
	point
} from '../core/selection.js';
import type { BlockId, BlockRole, Editor, KeyHandler, Marks, Selection } from '../core/types.js';
import { blockMenuEnglish, codeEnglish, richTextEnglish } from '../labels.js';
import { getSelectionFor } from '../view/domSelection.js';
import { findControllerOf } from './find.js';
import { BLOCK_COLORS, DEFAULT_CALLOUT_ICON } from './richText.js';

export type TextDirection = 'ltr' | 'rtl';

export type AnchorRect = {
	readonly top: number;
	readonly left: number;
	readonly right: number;
	readonly bottom: number;
	readonly width: number;
	readonly height: number;
};

export type ToolbarState = {
	readonly visible: boolean;
	readonly marks: Marks;
	readonly blockType: string | null;
	readonly collapsed: boolean;
	readonly activeIndex: number;
};

export type ToolbarControllerOptions = {
	itemCount?: number | (() => number);
	dir?: TextDirection;
	onEscape?: () => void;
};

export type ToolbarController = ToolbarState & {
	readonly state: ToolbarState;
	toggleMark(name: string, value?: unknown): boolean;
	setBlockType(type: string, data?: Record<string, unknown>): boolean;
	setItemCount(count: number): void;
	handleKeyDown(e: KeyboardEvent, dir?: TextDirection, itemCount?: number): boolean;
	anchorRect(host: HTMLElement): AnchorRect | null;
	subscribe(fn: (state: ToolbarState) => void): () => void;
	destroy(): void;
};

const wrap = (i: number, n: number) => ((i % n) + n) % n;

const subSet = <T>() => {
	const set = new Set<(v: T) => void>();
	return {
		emit: (v: T) => {
			for (const fn of set) fn(v);
		},
		subscribe: (fn: (v: T) => void) => (set.add(fn), () => void set.delete(fn)),
		clear: () => set.clear()
	};
};

const expose = <T extends object, S extends object>(
	obj: T,
	getState: () => S,
	src: () => Record<string, unknown>,
	keys: string
) => {
	Object.defineProperty(obj, 'state', { get: getState, enumerable: true });
	for (const k of keys.split(' '))
		Object.defineProperty(obj, k, { get: () => src()[k], enumerable: true });
	return obj;
};

const blockAllows = (
	editor: Editor,
	id: BlockId,
	ok: (type: string, role?: BlockRole) => boolean = () => true
): boolean => {
	const b = editor.doc.block(id);
	const role = b ? editor.roleOf(b.type) : undefined;
	return !!b && !role?.container && !role?.void && ok(b.type, role);
};

const isConvertibleBlock = (editor: Editor, id: BlockId): boolean =>
	blockAllows(editor, id, (t) => t !== 'tableCell');

const isColorableBlock = (editor: Editor, id: BlockId): boolean =>
	blockAllows(editor, id, (_t, role) => !role?.island);

const toAnchorRect = (r?: DOMRect | null): AnchorRect | null =>
	r && Number.isFinite(r.top) && Number.isFinite(r.left) && (r.width > 0 || r.height > 0)
		? {
				top: r.top,
				left: r.left,
				right: r.right,
				bottom: r.bottom,
				width: r.width,
				height: r.height
			}
		: null;

const readToolbarState = (
	editor: Editor,
	dismissed: boolean,
	activeIndex: number
): ToolbarState => {
	const empty = (blockType: string | null = null): ToolbarState => ({
		visible: false,
		marks: {},
		blockType,
		collapsed: true,
		activeIndex
	});
	const sel = editor.selection;
	if (!sel) return empty();
	if (isBlocks(sel)) {
		const first = sel.ids[0];
		return empty(first ? (editor.doc.block(first)?.type ?? null) : null);
	}
	const collapsed = isCollapsed(sel);
	const r = orderedRange(editor.doc, sel);
	if (!r) return empty();

	let marks: Marks;
	if (collapsed) {
		marks = { ...(sel.marks ?? editor.doc.marksAt(r.start)) };
	} else if (r.start.offset < editor.doc.lengthOf(r.start.block)) {
		marks = editor.doc.marksAt(point(r.start.block, r.start.offset + 1));
	} else {
		const nonEmpty = blocksInRange(editor.doc, r.start, r.end).find(
			(id, i) => i > 0 && editor.doc.lengthOf(id) > 0
		);
		marks = nonEmpty ? editor.doc.marksAt(point(nonEmpty, 1)) : editor.doc.marksAt(r.start);
	}

	return {
		visible:
			!isReadonly(editor) && !collapsed && !dismissed && !findControllerOf(editor)?.state().open,
		marks,
		blockType: editor.doc.block(r.start.block)?.type ?? null,
		collapsed,
		activeIndex
	};
};

const TOOLBAR_CONTROL_SELECTOR =
	'button:not([disabled]), [role="button"]:not([aria-disabled="true"]), [tabindex]:not([tabindex="-1"])';

const resolveToolbarControls = (e: KeyboardEvent): HTMLElement[] => {
	const cur = e.currentTarget;
	const container =
		cur instanceof HTMLElement
			? cur
			: e.target instanceof HTMLElement
				? e.target.closest<HTMLElement>('[role="toolbar"]')
				: null;
	return container ? [...container.querySelectorAll<HTMLElement>(TOOLBAR_CONTROL_SELECTOR)] : [];
};

/**
 * Headless selection toolbar controller (framework-agnostic, APG toolbar + RTL mirroring
 * + blur-resilient anchor rect cache).
 */
export const createToolbarController = (
	editor: Editor,
	opts: ToolbarControllerOptions = {}
): ToolbarController => {
	let dismissed = false;
	let activeIndex = 0;
	let explicitItemCount: number | undefined;
	let lastSelection: Selection = editor.selection;
	let cachedRect: AnchorRect | null = null;
	let current = readToolbarState(editor, dismissed, activeIndex);
	const subs = subSet<ToolbarState>();

	const emitIfChanged = () => {
		const next = readToolbarState(editor, dismissed, activeIndex);
		if (
			next.visible === current.visible &&
			next.collapsed === current.collapsed &&
			next.blockType === current.blockType &&
			next.activeIndex === current.activeIndex &&
			sameMarks(next.marks, current.marks)
		)
			return;
		subs.emit((current = next));
	};

	const off = editor.subscribe(() => {
		const sel = editor.selection;
		if (!sameSelection(sel, lastSelection)) {
			lastSelection = sel;
			dismissed = false;
			if (!isExpanded(sel)) cachedRect = null;
		}
		emitIfChanged();
	});

	const getItemCount = (override?: number, domCount = 0): number => {
		const raw =
			override ??
			explicitItemCount ??
			(typeof opts.itemCount === 'function' ? opts.itemCount() : opts.itemCount);
		return raw !== undefined ? Math.max(0, raw) : domCount;
	};

	const handleKeyDown = (e: KeyboardEvent, dir?: TextDirection, itemCount?: number): boolean => {
		const direction = dir ?? opts.dir ?? 'ltr';
		if (e.key === 'Escape') {
			prevent(e);
			dismissed = true;
			opts.onEscape?.();
			emitIfChanged();
			return true;
		}

		if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End')
			return false;

		const controls = resolveToolbarControls(e);
		const count = getItemCount(itemCount, controls.length);
		if (controls.length && e.target instanceof HTMLElement) {
			const idx = controls.indexOf(e.target);
			if (idx >= 0) activeIndex = idx;
		}

		const forward =
			(direction === 'ltr' && e.key === 'ArrowRight') ||
			(direction === 'rtl' && e.key === 'ArrowLeft');
		const delta = forward ? 1 : -1;
		const nextIndex =
			e.key === 'Home'
				? 0
				: e.key === 'End'
					? count > 0
						? count - 1
						: activeIndex
					: count > 0
						? wrap(activeIndex + delta, count)
						: Math.max(0, activeIndex + delta);

		prevent(e);
		activeIndex = nextIndex;
		controls[nextIndex]?.focus();
		emitIfChanged();
		return true;
	};

	const anchorRect = (host: HTMLElement): AnchorRect | null => {
		const sel = editor.selection;
		if (!isExpanded(sel)) return (cachedRect = null);

		const dom = getSelectionFor(host);
		if (dom && dom.rangeCount > 0 && dom.anchorNode && host.contains(dom.anchorNode)) {
			try {
				const range = dom.getRangeAt(0);
				const hit =
					toAnchorRect(range.getBoundingClientRect?.()) ??
					toAnchorRect(range.getClientRects?.()[0]);
				if (hit) return (cachedRect = hit);
			} catch {
				// Fall through to cached rect across transient blur/DOM churn.
			}
		}

		return cachedRect;
	};

	return expose(
		{
			toggleMark: (name: string, value: unknown = true) => toggleMarkCmd(editor, name, value),
			setBlockType: (type: string, data?: Record<string, unknown>) => {
				const sel = editor.selection;
				if (!sel) return false;
				return !!editor.transact((tx) => {
					const r = isBlocks(sel) ? null : orderedRange(tx.doc, sel);
					const ids = isBlocks(sel) ? sel.ids : r ? blocksInRange(tx.doc, r.start, r.end) : [];
					if (!ids.length) return false;
					for (const id of ids) {
						if (isConvertibleBlock(editor, id)) tx.patch(id, data ? { type, data } : { type });
					}
					return true;
				});
			},
			setItemCount: (count: number) => {
				explicitItemCount = Math.max(0, count);
				if (explicitItemCount > 0 && activeIndex >= explicitItemCount) {
					activeIndex = explicitItemCount - 1;
					emitIfChanged();
				}
			},
			handleKeyDown,
			anchorRect,
			subscribe: subs.subscribe,
			destroy: () => {
				off();
				cachedRect = null;
				subs.clear();
			}
		},
		() => current,
		() => current,
		'visible marks blockType collapsed activeIndex'
	) as ToolbarController;
};

export type SlashItem = {
	readonly id: string;
	readonly label: string;
	readonly keywords?: readonly string[];
	readonly group?: string;
	readonly description?: string;
	readonly run: (editor: Editor, blockId: BlockId) => void;
};

export type SlashMenuItem = SlashItem;

export type SlashMenuState = {
	readonly open: boolean;
	readonly query: string;
	readonly items: readonly SlashItem[];
	readonly selectedIndex: number;
};

export type SlashMenuController = SlashMenuState & {
	readonly state: SlashMenuState;
	move(delta: number): void;
	choose(): boolean;
	close(): void;
	/** Open in searchable insert mode relative to `blockId` (no doc mutation until an item is chosen). */
	openInsert?(blockId: BlockId, place?: 'before' | 'after'): void;
	/** Update the filter query when opened in searchable insert mode. */
	setQuery?(query: string): void;
	subscribe(fn: (state: SlashMenuState) => void): () => void;
	destroy(): void;
};

const filterSlashItems = (all: readonly SlashItem[], query: string): SlashItem[] => {
	const needle = query.trim().toLowerCase();
	if (!needle) return [...all];
	const score = (item: SlashItem): number => {
		const label = item.label.toLowerCase();
		const id = item.id.toLowerCase();
		if (label.startsWith(needle) || id.startsWith(needle)) return 3;
		const kws = item.keywords?.map((kw) => kw.toLowerCase());
		if (kws?.some((kw) => kw.startsWith(needle))) return 2;
		return label.includes(needle) || id.includes(needle) || kws?.some((kw) => kw.includes(needle))
			? 1
			: 0;
	};
	return all
		.flatMap((item, idx) => {
			const s = score(item);
			return s ? [[s, idx, item] as const] : [];
		})
		.sort((a, b) => b[0] - a[0] || a[1] - b[1])
		.map((e) => e[2]);
};

/**
 * Headless slash command menu controller:
 * watches `/` at block start or after whitespace, filters items, and binds
 * `ArrowDown`, `ArrowUp`, `Enter`, and `Escape` on `editor.keymap` while open.
 */
export const createSlashMenuController = (
	editor: Editor,
	allItems: readonly SlashItem[]
): SlashMenuController => {
	const st = {
		open: false,
		query: '',
		items: [...allItems] as SlashItem[],
		selectedIndex: 0
	};
	let triggerBlock: BlockId | null = null;
	let triggerOffset = 0;
	let insertMode: { blockId: BlockId; place: 'before' | 'after' } | null = null;
	let dismissed: { block: BlockId; offset: number } | null = null;
	const subs = subSet<SlashMenuState>();

	const snapshot = (): SlashMenuState => ({ ...st });
	const emit = () => subs.emit(snapshot());

	const resetSlash = (clearDismiss = false) => {
		if (clearDismiss) dismissed = null;
		if (!st.open) return;
		st.open = false;
		insertMode = null;
		st.query = '';
		st.items = [...allItems];
		st.selectedIndex = 0;
		triggerBlock = null;
		triggerOffset = 0;
		emit();
	};

	const close = () => {
		if (!st.open) return;
		if (triggerBlock !== null && !insertMode) dismissed = point(triggerBlock, triggerOffset);
		resetSlash();
	};

	const openInsert = (blockId: BlockId, place: 'before' | 'after' = 'after') => {
		if (isReadonly(editor) || !editor.doc.block(blockId)) return;
		insertMode = { blockId, place };
		st.open = true;
		st.query = '';
		st.items = [...allItems];
		st.selectedIndex = 0;
		triggerBlock = blockId;
		triggerOffset = 0;
		dismissed = null;
		emit();
	};

	const setQuery = (nextQuery: string) => {
		if (!st.open) return;
		st.query = nextQuery;
		st.items = filterSlashItems(allItems, nextQuery);
		st.selectedIndex = 0;
		emit();
	};

	const move = (delta: number) => {
		if (!st.open || !st.items.length) return;
		const next = wrap(st.selectedIndex + delta, st.items.length);
		if (next === st.selectedIndex) return;
		st.selectedIndex = next;
		emit();
	};

	const choose = (): boolean => {
		const item = st.open && triggerBlock !== null ? st.items[st.selectedIndex] : undefined;
		if (!item || triggerBlock === null) return false;
		const blockId = triggerBlock;
		const from = triggerOffset;
		const pendingInsert = insertMode;
		const sel = editor.selection;
		const to =
			isRange(sel) && sel.anchor.block === blockId ? sel.anchor.offset : from + 1 + st.query.length;

		resetSlash(true);

		stopCap(editor);
		let targetId = blockId;
		if (pendingInsert) {
			let anchorId: BlockId | null = pendingInsert.blockId;
			while (anchorId) {
				const b = editor.doc.block(anchorId);
				if (!b) return false;
				if (b.type === 'tableCell' || b.type === 'tableRow' || b.type === 'column') {
					anchorId = editor.doc.parentOf(anchorId);
					continue;
				}
				break;
			}
			const pos = anchorId ? editor.doc.positionOf(anchorId) : null;
			if (!pos) return false;
			const created = editor.transact((tx) => {
				const [id] = tx.insert(pos.parent, pos.index + (pendingInsert.place === 'before' ? 0 : 1), [
					{ type: editor.defaultBlockType }
				]);
				if (id) tx.select(caret(id, 0));
				return id;
			});
			if (!created) return false;
			targetId = created;
		} else {
			editor.transact((tx) => {
				if (to > from) tx.splice(blockId, from, to - from);
				tx.select(caret(blockId, from));
			});
		}

		item.run(editor, targetId);
		stopCap(editor);
		return true;
	};

	const syncFromEditor = () => {
		if (insertMode) return;
		const sel = editor.selection;
		if (isReadonly(editor) || !isCaret(sel)) return resetSlash(true);

		const { block: blockId, offset } = sel.anchor;
		if (!isColorableBlock(editor, blockId)) return resetSlash(true);

		const match = editor.doc
			.textOf(blockId)
			.slice(0, offset)
			.match(/(?:^|\s)\/([^\s]*)$/);
		if (!match || match.index === undefined) return resetSlash(true);

		const q = match[1] ?? '';
		const slashOffset = offset - q.length - 1;
		if (dismissed && dismissed.block === blockId && dismissed.offset === slashOffset) return;
		dismissed = null;

		const nextFiltered = filterSlashItems(allItems, q);
		const nextSelected =
			q !== st.query || !st.open || triggerBlock !== blockId
				? 0
				: Math.min(st.selectedIndex, Math.max(0, nextFiltered.length - 1));

		const changed =
			!st.open ||
			st.query !== q ||
			triggerBlock !== blockId ||
			triggerOffset !== slashOffset ||
			st.selectedIndex !== nextSelected ||
			st.items.length !== nextFiltered.length;

		st.open = true;
		st.query = q;
		st.items = nextFiltered;
		st.selectedIndex = nextSelected;
		triggerBlock = blockId;
		triggerOffset = slashOffset;
		if (changed) emit();
	};

	const offEditor = editor.subscribe(syncFromEditor);

	const whenOpen =
		(fn: () => boolean | void): KeyHandler =>
		() =>
			st.open ? (fn() ?? true) : false;
	const bindings: [string, KeyHandler][] = [
		['arrowdown', whenOpen(() => move(1))],
		['arrowup', whenOpen(() => move(-1))],
		['enter', whenOpen(choose)],
		['escape', whenOpen(close)]
	];

	for (const [chord, handler] of bindings) {
		const list = editor.keymap.get(chord) ?? [];
		list.push(handler);
		editor.keymap.set(chord, list);
	}

	syncFromEditor();

	return expose(
		{
			move,
			choose,
			close,
			openInsert,
			setQuery,
			subscribe: subs.subscribe,
			destroy: () => {
				offEditor();
				for (const [chord, handler] of bindings) {
					const list = editor.keymap.get(chord);
					if (!list) continue;
					const idx = list.indexOf(handler);
					if (idx >= 0) list.splice(idx, 1);
					if (!list.length) editor.keymap.delete(chord);
				}
				subs.clear();
			}
		},
		snapshot,
		() => st,
		'open query items selectedIndex'
	) as SlashMenuController;
};

export type BlockHandlesState = {
	readonly blockId: BlockId | null;
	readonly blockType: string | null;
	readonly canMoveUp: boolean;
	readonly canMoveDown: boolean;
};

export type BlockHandlesController = {
	readonly blockId: BlockId | null;
	readonly state: BlockHandlesState;
	hover(id: BlockId | null): void;
	moveUp(): boolean;
	moveDown(): boolean;
	duplicate(): BlockId | undefined;
	remove(): boolean;
	turnInto(type: string, data?: Record<string, unknown>): boolean;
	subscribe(fn: (state: BlockHandlesState) => void): () => void;
	destroy(): void;
};

/** Headless block-handle controller tracking the hovered (or active) block and block actions. */
export const createBlockHandlesController = (editor: Editor): BlockHandlesController => {
	let hoveredId: BlockId | null = null;
	const subs = subSet<BlockHandlesState>();

	const resolveBlockId = (): BlockId | null => {
		if (hoveredId && editor.doc.block(hoveredId)) return hoveredId;
		hoveredId = null;
		const sel = editor.selection;
		const id = !sel ? null : isRange(sel) ? sel.anchor.block : (sel.ids[0] ?? null);
		return id && editor.doc.block(id) ? id : null;
	};

	const readState = (): BlockHandlesState => {
		const blockId = resolveBlockId();
		if (!blockId) return { blockId: null, blockType: null, canMoveUp: false, canMoveDown: false };
		const pos = editor.doc.positionOf(blockId);
		const sibLen = pos ? editor.doc.children(pos.parent).length : 0;
		return {
			blockId,
			blockType: editor.doc.block(blockId)?.type ?? null,
			canMoveUp: !!pos && pos.index > 0,
			canMoveDown: !!pos && pos.index < sibLen - 1
		};
	};

	let current = readState();
	const sync = () => {
		const next = readState();
		if (
			next.blockId === current.blockId &&
			next.blockType === current.blockType &&
			next.canMoveUp === current.canMoveUp &&
			next.canMoveDown === current.canMoveDown
		)
			return;
		subs.emit((current = next));
	};

	const off = editor.subscribe(sync);
	const withId = <R>(fallback: R, fn: (id: BlockId) => R): R => {
		const id = resolveBlockId();
		return id ? fn(id) : fallback;
	};

	return {
		get blockId() {
			return resolveBlockId();
		},
		get state() {
			return current;
		},
		hover: (id) => {
			hoveredId = id && editor.doc.block(id) ? id : null;
			sync();
		},
		moveUp: () => withId(false, (id) => moveBlocksStep(editor, [id], -1)),
		moveDown: () => withId(false, (id) => moveBlocksStep(editor, [id], 1)),
		duplicate: () => withId(undefined, (id) => duplicateBlock(editor, id)),
		remove: () =>
			withId(false, (id) => {
				if (hoveredId === id) hoveredId = null;
				return deleteBlocks(editor, [id], false);
			}),
		turnInto: (type, data) =>
			withId(
				false,
				(id) => !!editor.transact((tx) => (tx.patch(id, data ? { type, data } : { type }), true))
			),
		subscribe: subs.subscribe,
		destroy: () => (off(), subs.clear())
	};
};

export type BlockMenuFocusReturn = 'trigger' | 'document';
export type BlockMenuCloseReason = 'escape' | 'action' | 'blur';
export type BlockMenuSubmenuId = 'turnInto' | 'color';

export type BlockMenuItem = {
	readonly id: string;
	readonly label: string;
	readonly icon?: string;
	readonly disabled?: boolean;
	readonly checked?: boolean;
	readonly submenu?: BlockMenuSubmenuId;
	readonly children?: readonly BlockMenuItem[];
	readonly danger?: boolean;
	readonly run?: (editor: Editor, blockId: BlockId, host?: HTMLElement | null) => boolean | void;
};

export type BlockMenuOptions = {
	focusReturn?: BlockMenuFocusReturn;
	focusEditor?: () => void;
	editorHost?: HTMLElement | (() => HTMLElement | null);
	items?: readonly BlockMenuItem[];
	dir?: TextDirection;
};

export type BlockMenuState = {
	readonly isOpen: boolean;
	readonly blockId: BlockId | null;
	readonly items: readonly BlockMenuItem[];
	readonly selectedIndex: number;
	readonly submenu: BlockMenuSubmenuId | null;
	readonly submenuItems: readonly BlockMenuItem[];
	readonly submenuIndex: number;
	readonly focusReturn: BlockMenuFocusReturn;
};

export type BlockMenuController = {
	readonly isOpen: boolean;
	readonly blockId: BlockId | null;
	readonly selectedIndex: number;
	readonly submenu: BlockMenuSubmenuId | null;
	readonly submenuIndex: number;
	readonly focusReturn: BlockMenuFocusReturn;
	readonly state: BlockMenuState;
	open(blockId: BlockId, triggerEl?: HTMLElement | null): boolean;
	close(reason?: BlockMenuCloseReason): void;
	items(): readonly BlockMenuItem[];
	submenuItems(): readonly BlockMenuItem[];
	openSubmenu(id: BlockMenuSubmenuId): boolean;
	closeSubmenu(): boolean;
	handleKeyDown(e: KeyboardEvent, dir?: TextDirection): boolean;
	activate(actionId: string): boolean;
	subscribe(fn: (state: BlockMenuState) => void): () => void;
	destroy(): void;
};

const targetIdsFor = (editor: Editor, id: BlockId): readonly BlockId[] => {
	const sel = editor.selection;
	if (isBlocks(sel) && sel.ids.length > 1 && sel.ids.includes(id)) {
		const live = sel.ids.filter((x) => editor.doc.block(x) !== undefined);
		if (live.length) return live;
	}
	return [id];
};

const patchBlocks = (
	editor: Editor,
	blockId: BlockId,
	change: { type?: string; data?: Record<string, unknown> },
	allow: (ed: Editor, id: BlockId) => boolean
): boolean => {
	const ids = targetIdsFor(editor, blockId).filter((id) => allow(editor, id));
	return (
		ids.length > 0 &&
		!!editor.transact((tx) => {
			for (const id of ids) tx.patch(id, change);
			return true;
		})
	);
};

const rk = richTextEnglish.kinds;
const TURN_INTO_ITEMS: readonly BlockMenuItem[] = /* @__PURE__ */ (
	[
		['paragraph', rk.paragraph, 'paragraph'],
		['heading1', rk.heading1, 'heading', { level: 1 }],
		['heading2', rk.heading2, 'heading', { level: 2 }],
		['heading3', rk.heading3, 'heading', { level: 3 }],
		['quote', rk.quote, 'quote'],
		['bullet', rk.bulletedList, 'bullet'],
		['ordered', rk.numberedList, 'ordered'],
		['todo', rk.todoList, 'todo', { checked: false }],
		['toggle', rk.toggleList, 'toggle', { open: true }],
		['callout', rk.callout, 'callout', { icon: DEFAULT_CALLOUT_ICON }],
		['code', codeEnglish.code, 'code', { language: '' }]
	] as readonly [string, string, string, Record<string, unknown>?][]
).map(([slug, label, type, data]) => ({
	id: `turnInto:${slug}`,
	label,
	run: (ed, id) => patchBlocks(ed, id, data ? { type, data } : { type }, isConvertibleBlock)
}));

const bm = blockMenuEnglish;
const COLOR_ITEMS: readonly BlockMenuItem[] = /* @__PURE__ */ (
	[
		['color', 'color', bm.colorText],
		['bg', 'background', bm.colorBackground]
	] as const
).flatMap(([prefix, key, labelOf]) =>
	[undefined, ...BLOCK_COLORS].map((name) => ({
		id: `${prefix}:${name ?? 'default'}`,
		label: labelOf(bm.colors[name ?? 'default'] ?? name ?? ''),
		run: (ed: Editor, id: BlockId) =>
			patchBlocks(ed, id, { data: { [key]: name } }, isColorableBlock)
	}))
);

const buildDefaultBlockMenuItems = (
	canMoveUp: boolean,
	canMoveDown: boolean,
	canTurnInto = true,
	canColor = true,
	extra: readonly BlockMenuItem[] = []
): readonly BlockMenuItem[] => [
	{
		id: 'turnInto',
		label: bm.turnInto,
		disabled: !canTurnInto,
		submenu: 'turnInto',
		children: TURN_INTO_ITEMS
	},
	{
		id: 'color',
		label: bm.color,
		disabled: !canColor,
		submenu: 'color',
		children: COLOR_ITEMS
	},
	...extra,
	{
		id: 'duplicate',
		label: bm.duplicate,
		run: (ed, id) => duplicateBlocks(ed, targetIdsFor(ed, id)).length > 0
	},
	{
		id: 'copyLink',
		label: bm.copyLink,
		run: (_ed, id) => {
			if (typeof location !== 'undefined' && typeof navigator !== 'undefined')
				void navigator.clipboard
					?.writeText?.(`${location.origin}${location.pathname}${location.search}#block-${id}`)
					.catch(() => {});
			return true;
		}
	},
	{
		id: 'moveUp',
		label: bm.moveUp,
		disabled: !canMoveUp,
		run: (ed, id) => moveBlocksStep(ed, targetIdsFor(ed, id), -1)
	},
	{
		id: 'moveDown',
		label: bm.moveDown,
		disabled: !canMoveDown,
		run: (ed, id) => moveBlocksStep(ed, targetIdsFor(ed, id), 1)
	},
	{
		id: 'delete',
		label: bm.delete,
		danger: true,
		run: (ed, id) => deleteBlocks(ed, targetIdsFor(ed, id), false)
	}
];

const firstEnabledIndex = (list: readonly BlockMenuItem[]): number =>
	Math.max(
		0,
		list.findIndex((i) => !i.disabled)
	);

const lastEnabledIndex = (list: readonly BlockMenuItem[]): number => {
	for (let i = list.length; i--; ) if (!list[i]!.disabled) return i;
	return 0;
};

const stepEnabledIndex = (list: readonly BlockMenuItem[], cur: number, delta: 1 | -1): number => {
	const len = list.length;
	for (let step = 1; step <= len; step++) {
		const idx = wrap(cur + delta * step, len);
		if (!list[idx]!.disabled) return idx;
	}
	return len ? cur : 0;
};

/**
 * Full W3C APG headless block menu controller with `turnInto` & `color` submenus,
 * RTL submenu arrow mirroring (`ArrowLeft` opens / `ArrowRight` closes in RTL),
 * and explicit `focusReturn` policy (`'trigger'` vs `'document'`).
 */
export const createBlockMenuController = (
	editor: Editor,
	opts: BlockMenuOptions = {}
): BlockMenuController => {
	const focusReturn: BlockMenuFocusReturn = opts.focusReturn ?? 'trigger';
	const st = {
		isOpen: false,
		blockId: null as BlockId | null,
		selectedIndex: 0,
		submenu: null as BlockMenuSubmenuId | null,
		submenuIndex: 0,
		focusReturn
	};
	let triggerEl: HTMLElement | null = null;
	const subs = subSet<BlockMenuState>();

	const resolveHost = () =>
		typeof opts.editorHost === 'function' ? opts.editorHost() : opts.editorHost;

	const getRootItems = (): readonly BlockMenuItem[] => {
		if (opts.items) return opts.items;
		if (!st.blockId) return buildDefaultBlockMenuItems(false, false, false, false);
		const ids = targetIdsFor(editor, st.blockId);
		const moveIds = pruneMoveIds(ids, (id) => editor.doc.parentOf(id));
		const parent = moveIds.length ? editor.doc.parentOf(moveIds[0]!) : null;
		const sameParent =
			moveIds.length > 0 && moveIds.every((id) => editor.doc.parentOf(id) === parent);
		const sibs = sameParent ? editor.doc.children(parent) : [];
		const indices = sameParent ? moveIds.map((id) => sibs.indexOf(id)).sort((a, b) => a - b) : [];
		const blk = ids.length === 1 ? editor.doc.block(st.blockId) : undefined;
		return buildDefaultBlockMenuItems(
			sameParent && indices.length > 0 && indices[0]! > 0,
			sameParent && indices.length > 0 && indices.at(-1)! < sibs.length - 1,
			ids.some((id) => isConvertibleBlock(editor, id)),
			ids.some((id) => isColorableBlock(editor, id)),
			blk ? (editor.blocks.get(blk.type)?.menu?.(editor, st.blockId) ?? []) : []
		);
	};

	const getSubmenuItems = (
		sub: BlockMenuSubmenuId | null = st.submenu
	): readonly BlockMenuItem[] =>
		sub ? (getRootItems().find((i) => i.submenu === sub || i.id === sub)?.children ?? []) : [];

	const snapshot = (): BlockMenuState => ({
		...st,
		items: getRootItems(),
		submenuItems: getSubmenuItems()
	});
	const emit = () => subs.emit(snapshot());

	const focusDocument = (docRef?: Document | null) => {
		if (opts.focusEditor) return opts.focusEditor();
		const explicit = resolveHost();
		const doc =
			explicit?.ownerDocument ?? docRef ?? (typeof document !== 'undefined' ? document : null);
		const host = explicit ?? doc?.querySelector<HTMLElement>('[data-edytor]');
		if (host) {
			if (host.tabIndex < 0 && !host.hasAttribute('tabindex')) host.setAttribute('tabindex', '-1');
			host.focus({ preventScroll: true });
		}
	};

	const close = (reason: BlockMenuCloseReason = 'escape') => {
		if (!st.isOpen) return;
		const savedTrigger = triggerEl;
		const savedBlockId = st.blockId;
		st.isOpen = false;
		st.blockId = triggerEl = st.submenu = null;
		st.selectedIndex = st.submenuIndex = 0;
		emit();

		if (reason === 'blur') return;
		if (
			(reason === 'action' || reason === 'escape') &&
			focusReturn === 'document' &&
			savedBlockId &&
			blockAllows(editor, savedBlockId)
		) {
			editor.setSelection(caret(savedBlockId, editor.doc.lengthOf(savedBlockId)));
		}
		if (focusReturn === 'trigger' && savedTrigger && savedTrigger.isConnected !== false)
			savedTrigger.focus({ preventScroll: true });
		else focusDocument(savedTrigger?.ownerDocument);
	};

	const open = (id: BlockId, trigger?: HTMLElement | null): boolean => {
		if (isReadonly(editor)) return false;
		let targetId: BlockId | null = id;
		while (targetId) {
			const b = editor.doc.block(targetId);
			if (!b) return false;
			if (b.type === 'tableCell' || b.type === 'tableRow') {
				targetId = editor.doc.parentOf(targetId);
				continue;
			}
			break;
		}
		if (!targetId || !editor.doc.block(targetId)) return false;
		st.isOpen = true;
		st.blockId = targetId;
		triggerEl = trigger ?? null;
		st.submenu = null;
		st.submenuIndex = 0;
		st.selectedIndex = firstEnabledIndex(getRootItems());
		if (focusReturn === 'document') {
			const sel = editor.selection;
			if (!(isBlocks(sel) && sel.ids.includes(targetId)))
				editor.setSelection({ kind: 'blocks', ids: [targetId] });
		}
		emit();
		return true;
	};

	const openSubmenu = (id: BlockMenuSubmenuId): boolean => {
		if (!st.isOpen) return false;
		const root = getRootItems();
		const idx = root.findIndex((i) => i.submenu === id || i.id === id);
		const parent = idx >= 0 ? root[idx]! : undefined;
		if (!parent || parent.disabled || !parent.children?.length) return false;
		st.selectedIndex = idx;
		st.submenu = parent.submenu ?? id;
		st.submenuIndex = firstEnabledIndex(parent.children);
		emit();
		return true;
	};

	const closeSubmenu = (): boolean => {
		if (!st.isOpen || !st.submenu) return false;
		st.submenu = null;
		st.submenuIndex = 0;
		emit();
		return true;
	};

	const findItemById = (actionId: string): BlockMenuItem | undefined => {
		for (const item of getRootItems()) {
			if (item.id === actionId) return item;
			const child = item.children?.find((c) => c.id === actionId);
			if (child) return child;
		}
	};

	const activate = (actionId: string): boolean => {
		if (!st.isOpen || !st.blockId || isReadonly(editor)) return false;
		const item = findItemById(actionId);
		if (!item || item.disabled) return false;
		if (item.submenu && !item.run) return openSubmenu(item.submenu);
		if (!item.run) return false;
		const host = resolveHost() ?? triggerEl?.closest?.<HTMLElement>('[data-edytor]') ?? null;
		if (item.run(editor, st.blockId, host) === false) return false;
		if (item.checked === undefined) close('action');
		else emit();
		return true;
	};

	const handleKeyDown = (e: KeyboardEvent, dir?: TextDirection): boolean => {
		if (!st.isOpen) return false;
		const inTextInput =
			e.target instanceof HTMLElement &&
			(e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
		const rtl = (dir ?? opts.dir ?? 'ltr') === 'rtl';
		const openSubKey = rtl ? 'ArrowLeft' : 'ArrowRight';
		const closeSubKey = rtl ? 'ArrowRight' : 'ArrowLeft';
		const k = e.key;

		if (k === 'Tab') return (close('blur'), false);
		if (inTextInput && (k === ' ' || k === 'ArrowLeft' || k === 'ArrowRight')) return false;

		const inSub = st.submenu !== null;
		const list = inSub ? getSubmenuItems(st.submenu) : getRootItems();
		const cur = inSub ? st.submenuIndex : st.selectedIndex;

		if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Home' || k === 'End') {
			prevent(e);
			const next =
				k === 'Home'
					? firstEnabledIndex(list)
					: k === 'End'
						? lastEnabledIndex(list)
						: stepEnabledIndex(list, cur, k === 'ArrowDown' ? 1 : -1);
			if (inSub) st.submenuIndex = next;
			else st.selectedIndex = next;
			emit();
			return true;
		}
		if (k === 'Escape' || (inSub && k === closeSubKey)) {
			prevent(e);
			if (inSub) closeSubmenu();
			else close('escape');
			return true;
		}
		if (!inSub && k === openSubKey) {
			const active = list[cur];
			return active?.submenu && !active.disabled
				? (prevent(e), openSubmenu(active.submenu))
				: false;
		}
		if (k === 'Enter' || k === ' ') {
			prevent(e);
			const active = list[cur];
			if (!active || active.disabled) return false;
			return !inSub && active.submenu ? openSubmenu(active.submenu) : activate(active.id);
		}
		return false;
	};

	const offChange = editor.onChange(() => {
		if (!st.isOpen || !st.blockId) return;
		if (!editor.doc.block(st.blockId)) close('blur');
		else emit();
	});

	return expose(
		{
			open,
			close,
			items: getRootItems,
			submenuItems: () => getSubmenuItems(),
			openSubmenu,
			closeSubmenu,
			handleKeyDown,
			activate,
			subscribe: subs.subscribe,
			destroy: () => {
				offChange();
				st.isOpen = false;
				st.blockId = triggerEl = st.submenu = null;
				subs.clear();
			}
		},
		snapshot,
		() => st,
		'isOpen blockId selectedIndex submenu submenuIndex focusReturn'
	) as BlockMenuController;
};
