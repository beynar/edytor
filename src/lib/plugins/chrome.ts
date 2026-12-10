import {
	deleteBlocks,
	duplicateBlock,
	duplicateBlocks,
	moveBlocksStep
} from '../commands/blocks.js';
import { toggleMark as toggleMarkCmd } from '../commands/text.js';
import { blockMenuEnglish, codeEnglish, richTextEnglish } from '../labels.js';
import { findControllerOf } from './find.js';
import { BLOCK_COLORS, DEFAULT_CALLOUT_ICON } from './richText.js';
import { pruneMoveIds, sameMarks } from '../core/local.js';
import {
	blocksInRange,
	caret,
	isCollapsed,
	orderedRange,
	sameSelection
} from '../core/selection.js';
import { getSelectionFor } from '../view/domSelection.js';
import type { BlockId, Editor, KeyHandler, Marks, Selection } from '../core/types.js';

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

const isNonEmptyRect = (r?: DOMRect | null): r is DOMRect =>
	!!r && Number.isFinite(r.top) && Number.isFinite(r.left) && (r.width > 0 || r.height > 0);

const toAnchorRect = (r: DOMRect): AnchorRect => ({
	top: r.top,
	left: r.left,
	right: r.right,
	bottom: r.bottom,
	width: r.width,
	height: r.height
});

const readToolbarState = (
	editor: Editor,
	dismissed: boolean,
	activeIndex: number
): ToolbarState => {
	const sel = editor.selection;
	if (!sel) {
		return { visible: false, marks: {}, blockType: null, collapsed: true, activeIndex };
	}
	if (sel.kind === 'blocks') {
		const first = sel.ids[0];
		return {
			visible: false,
			marks: {},
			blockType: first ? (editor.doc.block(first)?.type ?? null) : null,
			collapsed: true,
			activeIndex
		};
	}
	const collapsed = isCollapsed(sel);
	const r = orderedRange(editor.doc, sel);
	if (!r) return { visible: false, marks: {}, blockType: null, collapsed: true, activeIndex };

	let marks: Marks;
	if (collapsed) {
		marks = { ...(sel.marks ?? editor.doc.marksAt(r.start)) };
	} else {
		const startLen = editor.doc.lengthOf(r.start.block);
		if (r.start.offset < startLen) {
			marks = editor.doc.marksAt({ block: r.start.block, offset: r.start.offset + 1 });
		} else {
			const spanned = blocksInRange(editor.doc, r.start, r.end);
			const nonEmpty = spanned.find((id, i) => i > 0 && editor.doc.lengthOf(id) > 0);
			marks = nonEmpty
				? editor.doc.marksAt({ block: nonEmpty, offset: 1 })
				: editor.doc.marksAt(r.start);
		}
	}

	return {
		visible:
			!editor.readonly && !collapsed && !dismissed && !findControllerOf(editor)?.state().open,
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
				? (e.target.closest('[role="toolbar"]') as HTMLElement | null)
				: null;
	if (!container) return [];
	return Array.from(container.querySelectorAll<HTMLElement>(TOOLBAR_CONTROL_SELECTOR));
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
	const listeners = new Set<(state: ToolbarState) => void>();

	const emitIfChanged = () => {
		const next = readToolbarState(editor, dismissed, activeIndex);
		if (
			next.visible === current.visible &&
			next.collapsed === current.collapsed &&
			next.blockType === current.blockType &&
			next.activeIndex === current.activeIndex &&
			sameMarks(next.marks, current.marks)
		) {
			return;
		}
		current = next;
		for (const fn of listeners) fn(current);
	};

	const off = editor.subscribe(() => {
		const sel = editor.selection;
		if (!sameSelection(sel, lastSelection)) {
			lastSelection = sel;
			dismissed = false;
			if (!sel || sel.kind !== 'range' || isCollapsed(sel)) {
				cachedRect = null;
			}
		}
		emitIfChanged();
	});

	const getItemCount = (override?: number, domCount = 0): number => {
		if (override !== undefined) return Math.max(0, override);
		if (explicitItemCount !== undefined) return Math.max(0, explicitItemCount);
		if (opts.itemCount !== undefined) {
			return Math.max(0, typeof opts.itemCount === 'function' ? opts.itemCount() : opts.itemCount);
		}
		return domCount;
	};

	const handleKeyDown = (e: KeyboardEvent, dir?: TextDirection, itemCount?: number): boolean => {
		const direction = dir ?? opts.dir ?? 'ltr';
		if (e.key === 'Escape') {
			e.preventDefault();
			dismissed = true;
			opts.onEscape?.();
			emitIfChanged();
			return true;
		}

		if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') {
			return false;
		}

		const controls = resolveToolbarControls(e);
		const count = getItemCount(itemCount, controls.length);
		if (controls.length && e.target instanceof HTMLElement) {
			const idx = controls.indexOf(e.target);
			if (idx >= 0) activeIndex = idx;
		}

		let nextIndex: number;
		if (e.key === 'Home') {
			nextIndex = 0;
		} else if (e.key === 'End') {
			nextIndex = count > 0 ? count - 1 : activeIndex;
		} else {
			// In RTL, ArrowLeft advances logically forward (+1) and ArrowRight moves backward (-1).
			const forward =
				(direction === 'ltr' && e.key === 'ArrowRight') ||
				(direction === 'rtl' && e.key === 'ArrowLeft');
			const delta = forward ? 1 : -1;
			if (count > 0) {
				nextIndex = (((activeIndex + delta) % count) + count) % count;
			} else {
				nextIndex = Math.max(0, activeIndex + delta);
			}
		}

		e.preventDefault();
		activeIndex = nextIndex;
		if (controls[nextIndex]) {
			controls[nextIndex]!.focus();
		}
		emitIfChanged();
		return true;
	};

	const anchorRect = (host: HTMLElement): AnchorRect | null => {
		const sel = editor.selection;
		if (!sel || sel.kind !== 'range' || isCollapsed(sel)) {
			cachedRect = null;
			return null;
		}

		const dom = getSelectionFor(host);
		if (dom && dom.rangeCount > 0 && dom.anchorNode && host.contains(dom.anchorNode)) {
			try {
				const range = dom.getRangeAt(0);
				const br = range.getBoundingClientRect?.();
				if (isNonEmptyRect(br)) {
					cachedRect = toAnchorRect(br);
					return cachedRect;
				}
				const first = range.getClientRects?.()[0];
				if (isNonEmptyRect(first)) {
					cachedRect = toAnchorRect(first);
					return cachedRect;
				}
			} catch {
				// Fall through to cached rect across transient blur/DOM churn.
			}
		}

		return cachedRect;
	};

	return {
		get visible() {
			return current.visible;
		},
		get marks() {
			return current.marks;
		},
		get blockType() {
			return current.blockType;
		},
		get collapsed() {
			return current.collapsed;
		},
		get activeIndex() {
			return current.activeIndex;
		},
		get state() {
			return current;
		},
		toggleMark: (name, value = true) => toggleMarkCmd(editor, name, value),
		setBlockType: (type, data) => {
			const sel = editor.selection;
			if (!sel) return false;
			return !!editor.transact((tx) => {
				const ids =
					sel.kind === 'blocks'
						? sel.ids
						: (() => {
								const r = orderedRange(tx.doc, sel);
								return r ? blocksInRange(tx.doc, r.start, r.end) : [];
							})();
				if (!ids.length) return false;
				for (const id of ids) {
					const b = tx.doc.block(id);
					const role = b ? editor.roleOf(b.type) : undefined;
					if (!b || role?.void || role?.container || b.type === 'tableCell') continue;
					tx.patch(id, data ? { type, data } : { type });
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
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			off();
			cachedRect = null;
			listeners.clear();
		}
	};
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
		if (item.keywords?.some((kw) => kw.toLowerCase().startsWith(needle))) return 2;
		if (
			label.includes(needle) ||
			id.includes(needle) ||
			item.keywords?.some((kw) => kw.toLowerCase().includes(needle))
		)
			return 1;
		return 0;
	};
	return all
		.map((item, idx) => ({ item, idx, s: score(item) }))
		.filter((e) => e.s > 0)
		.sort((a, b) => b.s - a.s || a.idx - b.idx)
		.map((e) => e.item);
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
	let open = false;
	let query = '';
	let filtered: SlashItem[] = [...allItems];
	let selectedIndex = 0;
	let triggerBlock: BlockId | null = null;
	let triggerOffset = 0;
	let insertMode: { blockId: BlockId; place: 'before' | 'after' } | null = null;
	let dismissed: { block: BlockId; offset: number } | null = null;
	const listeners = new Set<(state: SlashMenuState) => void>();

	const snapshot = (): SlashMenuState => ({
		open,
		query,
		items: filtered,
		selectedIndex
	});

	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const resetSlash = (clearDismiss = false) => {
		if (clearDismiss) dismissed = null;
		if (!open) return;
		open = false;
		insertMode = null;
		query = '';
		filtered = [...allItems];
		selectedIndex = 0;
		triggerBlock = null;
		triggerOffset = 0;
		emit();
	};

	const close = () => {
		if (!open) return;
		if (triggerBlock !== null && !insertMode) {
			dismissed = { block: triggerBlock, offset: triggerOffset };
		}
		resetSlash();
	};

	const openInsert = (blockId: BlockId, place: 'before' | 'after' = 'after') => {
		if (editor.readonly || !editor.doc.block(blockId)) return;
		insertMode = { blockId, place };
		open = true;
		query = '';
		filtered = [...allItems];
		selectedIndex = 0;
		triggerBlock = blockId;
		triggerOffset = 0;
		dismissed = null;
		emit();
	};

	const setQuery = (nextQuery: string) => {
		if (!open) return;
		query = nextQuery;
		filtered = filterSlashItems(allItems, query);
		selectedIndex = 0;
		emit();
	};

	const move = (delta: number) => {
		if (!open || !filtered.length) return;
		const len = filtered.length;
		const next = (((selectedIndex + delta) % len) + len) % len;
		if (next === selectedIndex) return;
		selectedIndex = next;
		emit();
	};

	const choose = (): boolean => {
		if (!open || !filtered.length || triggerBlock === null) return false;
		const item = filtered[selectedIndex];
		if (!item) return false;
		const blockId = triggerBlock;
		const from = triggerOffset;
		const pendingInsert = insertMode;
		const sel = editor.selection;
		const to =
			sel?.kind === 'range' && sel.anchor.block === blockId
				? sel.anchor.offset
				: from + 1 + query.length;

		resetSlash(true);

		editor.backend.stopCapturing();
		let targetId = blockId;
		if (pendingInsert) {
			const pos = editor.doc.positionOf(pendingInsert.blockId);
			if (!pos) return false;
			const at = pendingInsert.place === 'before' ? pos.index : pos.index + 1;
			const created = editor.transact((tx) => {
				const [id] = tx.insert(pos.parent, at, [{ type: editor.defaultBlockType }]);
				if (id) tx.select(caret(id, 0));
				return id;
			});
			if (!created) return false;
			targetId = created;
		} else {
			editor.transact((tx) => {
				const del = Math.max(0, to - from);
				if (del > 0) tx.splice(blockId, from, del);
				tx.select(caret(blockId, from));
			});
		}

		item.run(editor, targetId);
		editor.backend.stopCapturing();
		return true;
	};

	const syncFromEditor = () => {
		if (insertMode) return;
		const sel = editor.selection;
		if (editor.readonly || sel?.kind !== 'range' || !isCollapsed(sel)) {
			resetSlash(true);
			return;
		}

		const blockId = sel.anchor.block;
		const offset = sel.anchor.offset;
		const blk = editor.doc.block(blockId);
		const blkRole = blk ? editor.roleOf(blk.type) : undefined;
		if (!blk || blkRole?.island || blkRole?.void || blkRole?.container) {
			resetSlash(true);
			return;
		}

		const before = editor.doc.textOf(blockId).slice(0, offset);
		const match = before.match(/(?:^|\s)\/([^\s]*)$/);
		if (!match || match.index === undefined) {
			resetSlash(true);
			return;
		}

		const q = match[1] ?? '';
		const slashOffset = offset - q.length - 1;
		if (dismissed && dismissed.block === blockId && dismissed.offset === slashOffset) {
			return;
		}
		dismissed = null;

		const nextFiltered = filterSlashItems(allItems, q);
		const queryChanged = q !== query || !open || triggerBlock !== blockId;
		const nextSelected = queryChanged
			? 0
			: Math.min(selectedIndex, Math.max(0, nextFiltered.length - 1));

		const changed =
			!open ||
			query !== q ||
			triggerBlock !== blockId ||
			triggerOffset !== slashOffset ||
			selectedIndex !== nextSelected ||
			filtered.length !== nextFiltered.length;

		open = true;
		query = q;
		filtered = nextFiltered;
		selectedIndex = nextSelected;
		triggerBlock = blockId;
		triggerOffset = slashOffset;
		if (changed) emit();
	};

	const offEditor = editor.subscribe(syncFromEditor);

	const bindings: [string, KeyHandler][] = [
		[
			'arrowdown',
			() => {
				if (!open) return false;
				move(1);
				return true;
			}
		],
		[
			'arrowup',
			() => {
				if (!open) return false;
				move(-1);
				return true;
			}
		],
		[
			'enter',
			() => {
				if (!open) return false;
				return choose();
			}
		],
		[
			'escape',
			() => {
				if (!open) return false;
				close();
				return true;
			}
		]
	];

	for (const [chord, handler] of bindings) {
		const list = editor.keymap.get(chord) ?? [];
		list.push(handler);
		editor.keymap.set(chord, list);
	}

	syncFromEditor();

	return {
		get open() {
			return open;
		},
		get query() {
			return query;
		},
		get items() {
			return filtered;
		},
		get selectedIndex() {
			return selectedIndex;
		},
		get state() {
			return snapshot();
		},
		move,
		choose,
		close,
		openInsert,
		setQuery,
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			offEditor();
			for (const [chord, handler] of bindings) {
				const list = editor.keymap.get(chord);
				if (!list) continue;
				const idx = list.indexOf(handler);
				if (idx >= 0) list.splice(idx, 1);
				if (!list.length) editor.keymap.delete(chord);
			}
			listeners.clear();
		}
	};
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

const moveBlockUp = (editor: Editor, id: BlockId): boolean => moveBlocksStep(editor, [id], -1);
const moveBlockDown = (editor: Editor, id: BlockId): boolean => moveBlocksStep(editor, [id], 1);

/** Headless block-handle controller tracking the hovered (or active) block and block actions. */
export const createBlockHandlesController = (editor: Editor): BlockHandlesController => {
	let hoveredId: BlockId | null = null;
	const listeners = new Set<(state: BlockHandlesState) => void>();

	const resolveBlockId = (): BlockId | null => {
		if (hoveredId && editor.doc.block(hoveredId)) return hoveredId;
		if (hoveredId) hoveredId = null;
		const sel = editor.selection;
		if (!sel) return null;
		const id = sel.kind === 'range' ? sel.anchor.block : (sel.ids[0] ?? null);
		return id && editor.doc.block(id) ? id : null;
	};

	const readState = (): BlockHandlesState => {
		const blockId = resolveBlockId();
		if (!blockId) {
			return { blockId: null, blockType: null, canMoveUp: false, canMoveDown: false };
		}
		const blk = editor.doc.block(blockId);
		const pos = editor.doc.positionOf(blockId);
		const sibLen = pos ? editor.doc.children(pos.parent).length : 0;
		return {
			blockId,
			blockType: blk?.type ?? null,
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
		) {
			return;
		}
		current = next;
		for (const fn of listeners) fn(current);
	};

	const off = editor.subscribe(sync);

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
		moveUp: () => {
			const id = resolveBlockId();
			return id ? moveBlockUp(editor, id) : false;
		},
		moveDown: () => {
			const id = resolveBlockId();
			return id ? moveBlockDown(editor, id) : false;
		},
		duplicate: () => {
			const id = resolveBlockId();
			if (!id) return undefined;
			return duplicateBlock(editor, id);
		},
		remove: () => {
			const id = resolveBlockId();
			if (!id) return false;
			if (hoveredId === id) hoveredId = null;
			return deleteBlocks(editor, [id], false);
		},
		turnInto: (type, data) => {
			const id = resolveBlockId();
			if (!id) return false;
			return !!editor.transact((tx) => {
				tx.patch(id, data ? { type, data } : { type });
				return true;
			});
		},
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			off();
			listeners.clear();
		}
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
	if (sel?.kind === 'blocks' && sel.ids.length > 1 && sel.ids.includes(id)) {
		const live = sel.ids.filter((x) => editor.doc.block(x) !== undefined);
		if (live.length) return live;
	}
	return [id];
};

const isConvertibleBlock = (editor: Editor, id: BlockId): boolean => {
	const blk = editor.doc.block(id);
	const role = blk ? editor.roleOf(blk.type) : undefined;
	return !!blk && !role?.container && !role?.void && blk.type !== 'tableCell';
};

const isColorableBlock = (editor: Editor, id: BlockId): boolean => {
	const blk = editor.doc.block(id);
	const role = blk ? editor.roleOf(blk.type) : undefined;
	return !!blk && !role?.container && !role?.void && !role?.island;
};

const patchBlocks = (
	editor: Editor,
	blockId: BlockId,
	change: { type?: string; data?: Record<string, unknown> },
	allow: (ed: Editor, id: BlockId) => boolean
): boolean => {
	const ids = targetIdsFor(editor, blockId).filter((id) => allow(editor, id));
	if (!ids.length) return false;
	return !!editor.transact((tx) => {
		for (const id of ids) tx.patch(id, change);
		return true;
	});
};

const rk = richTextEnglish.kinds;
const TURN_INTO_ITEMS: readonly BlockMenuItem[] = (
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
const COLOR_ITEMS: readonly BlockMenuItem[] = [
	{
		id: 'color:default',
		label: bm.colorText(bm.colors.default ?? ''),
		run: (ed, id) => patchBlocks(ed, id, { data: { color: undefined } }, isColorableBlock)
	},
	...BLOCK_COLORS.map((name) => ({
		id: `color:${name}`,
		label: bm.colorText(bm.colors[name] ?? name),
		run: (ed: Editor, id: BlockId) =>
			patchBlocks(ed, id, { data: { color: name } }, isColorableBlock)
	})),
	{
		id: 'bg:default',
		label: bm.colorBackground(bm.colors.default ?? ''),
		run: (ed, id) => patchBlocks(ed, id, { data: { background: undefined } }, isColorableBlock)
	},
	...BLOCK_COLORS.map((name) => ({
		id: `bg:${name}`,
		label: bm.colorBackground(bm.colors[name] ?? name),
		run: (ed: Editor, id: BlockId) =>
			patchBlocks(ed, id, { data: { background: name } }, isColorableBlock)
	}))
];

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
			if (typeof location !== 'undefined' && typeof navigator !== 'undefined') {
				const url = `${location.origin}${location.pathname}${location.search}#block-${id}`;
				void navigator.clipboard?.writeText?.(url).catch(() => {});
			}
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

const firstEnabledIndex = (list: readonly BlockMenuItem[]): number => {
	const idx = list.findIndex((i) => !i.disabled);
	return idx >= 0 ? idx : 0;
};

const lastEnabledIndex = (list: readonly BlockMenuItem[]): number => {
	for (let i = list.length - 1; i >= 0; i--) {
		if (!list[i]!.disabled) return i;
	}
	return 0;
};

const stepEnabledIndex = (list: readonly BlockMenuItem[], cur: number, delta: 1 | -1): number => {
	const len = list.length;
	if (!len) return 0;
	for (let step = 1; step <= len; step++) {
		const idx = (((cur + delta * step) % len) + len) % len;
		if (!list[idx]!.disabled) return idx;
	}
	return cur;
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
	let isOpen = false;
	let blockId: BlockId | null = null;
	let triggerEl: HTMLElement | null = null;
	let selectedIndex = 0;
	let submenu: BlockMenuSubmenuId | null = null;
	let submenuIndex = 0;
	const listeners = new Set<(state: BlockMenuState) => void>();

	const getRootItems = (): readonly BlockMenuItem[] => {
		if (opts.items) return opts.items;
		if (!blockId) return buildDefaultBlockMenuItems(false, false, false, false);
		const ids = targetIdsFor(editor, blockId);
		const moveIds = pruneMoveIds(ids, (id) => editor.doc.parentOf(id));
		const parent = moveIds.length ? editor.doc.parentOf(moveIds[0]!) : null;
		const sameParent =
			moveIds.length > 0 && moveIds.every((id) => editor.doc.parentOf(id) === parent);
		const sibs = sameParent ? editor.doc.children(parent) : [];
		const indices = sameParent ? moveIds.map((id) => sibs.indexOf(id)).sort((a, b) => a - b) : [];
		const canMoveUp = sameParent && indices.length > 0 && indices[0]! > 0;
		const canMoveDown = sameParent && indices.length > 0 && indices.at(-1)! < sibs.length - 1;
		const canTurnInto = ids.some((id) => isConvertibleBlock(editor, id));
		const canColor = ids.some((id) => isColorableBlock(editor, id));
		const blk = ids.length === 1 ? editor.doc.block(blockId) : undefined;
		const extra = blk ? (editor.blocks.get(blk.type)?.menu?.(editor, blockId) ?? []) : [];
		return buildDefaultBlockMenuItems(canMoveUp, canMoveDown, canTurnInto, canColor, extra);
	};

	const getSubmenuItems = (sub: BlockMenuSubmenuId | null = submenu): readonly BlockMenuItem[] => {
		if (!sub) return [];
		const parent = getRootItems().find((i) => i.submenu === sub || i.id === sub);
		return parent?.children ?? [];
	};

	const snapshot = (): BlockMenuState => ({
		isOpen,
		blockId,
		items: getRootItems(),
		selectedIndex,
		submenu,
		submenuItems: getSubmenuItems(),
		submenuIndex,
		focusReturn
	});

	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const focusDocument = (docRef?: Document | null) => {
		if (opts.focusEditor) {
			opts.focusEditor();
			return;
		}
		const explicit = typeof opts.editorHost === 'function' ? opts.editorHost() : opts.editorHost;
		const doc =
			explicit?.ownerDocument ?? docRef ?? (typeof document !== 'undefined' ? document : null);
		const host = explicit ?? (doc?.querySelector('[data-edytor]') as HTMLElement | null);
		if (host) {
			if (host.tabIndex < 0 && !host.hasAttribute('tabindex')) {
				host.setAttribute('tabindex', '-1');
			}
			host.focus({ preventScroll: true });
		}
	};

	const close = (reason: BlockMenuCloseReason = 'escape') => {
		if (!isOpen) return;
		const savedTrigger = triggerEl;
		const savedBlockId = blockId;
		isOpen = false;
		blockId = null;
		triggerEl = null;
		submenu = null;
		selectedIndex = 0;
		submenuIndex = 0;
		emit();

		if (reason === 'blur') return;
		if (
			(reason === 'action' || reason === 'escape') &&
			focusReturn === 'document' &&
			savedBlockId &&
			editor.doc.block(savedBlockId)
		) {
			const b = editor.doc.block(savedBlockId);
			const role = b ? editor.roleOf(b.type) : undefined;
			if (b && !role?.void && !role?.container) {
				editor.setSelection(caret(savedBlockId, editor.doc.lengthOf(savedBlockId)));
			}
		}
		if (focusReturn === 'trigger') {
			if (savedTrigger && savedTrigger.isConnected !== false) {
				savedTrigger.focus();
			} else {
				focusDocument(savedTrigger?.ownerDocument);
			}
		} else {
			focusDocument(savedTrigger?.ownerDocument);
		}
	};

	const open = (id: BlockId, trigger?: HTMLElement | null): boolean => {
		if (editor.readonly) return false;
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
		isOpen = true;
		blockId = targetId;
		triggerEl = trigger ?? null;
		submenu = null;
		submenuIndex = 0;
		selectedIndex = firstEnabledIndex(getRootItems());
		if (focusReturn === 'document') {
			const sel = editor.selection;
			if (!(sel?.kind === 'blocks' && sel.ids.includes(targetId))) {
				editor.setSelection({ kind: 'blocks', ids: [targetId] });
			}
		}
		emit();
		return true;
	};

	const openSubmenu = (id: BlockMenuSubmenuId): boolean => {
		if (!isOpen) return false;
		const root = getRootItems();
		const idx = root.findIndex((i) => i.submenu === id || i.id === id);
		if (idx < 0) return false;
		const parent = root[idx]!;
		if (parent.disabled || !parent.children?.length) return false;
		selectedIndex = idx;
		submenu = parent.submenu ?? id;
		submenuIndex = firstEnabledIndex(parent.children);
		emit();
		return true;
	};

	const closeSubmenu = (): boolean => {
		if (!isOpen || !submenu) return false;
		submenu = null;
		submenuIndex = 0;
		emit();
		return true;
	};

	const findItemById = (actionId: string): BlockMenuItem | undefined => {
		const root = getRootItems();
		for (const item of root) {
			if (item.id === actionId) return item;
			if (item.children) {
				for (const child of item.children) {
					if (child.id === actionId) return child;
				}
			}
		}
		return undefined;
	};

	const activate = (actionId: string): boolean => {
		if (!isOpen || !blockId || editor.readonly) return false;
		const item = findItemById(actionId);
		if (!item || item.disabled) return false;
		if (item.submenu && !item.run) {
			return openSubmenu(item.submenu);
		}
		if (!item.run) return false;
		const targetBlock = blockId;
		const host =
			(typeof opts.editorHost === 'function' ? opts.editorHost() : opts.editorHost) ??
			triggerEl?.closest?.('[data-edytor]') ??
			null;
		const res = item.run(editor, targetBlock, host as HTMLElement | null);
		if (res === false) return false;
		if (item.checked === undefined) close('action');
		else emit();
		return true;
	};

	const handleKeyDown = (e: KeyboardEvent, dir?: TextDirection): boolean => {
		if (!isOpen) return false;
		const inTextInput =
			e.target instanceof HTMLElement &&
			(e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
		const direction = dir ?? opts.dir ?? 'ltr';
		const openSubKey = direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
		const closeSubKey = direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft';

		if (e.key === 'Tab') {
			close('blur');
			return false;
		}
		if (inTextInput && (e.key === ' ' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
			return false;
		}

		if (submenu !== null) {
			const subItems = getSubmenuItems(submenu);
			switch (e.key) {
				case 'ArrowDown':
					e.preventDefault();
					submenuIndex = stepEnabledIndex(subItems, submenuIndex, 1);
					emit();
					return true;
				case 'ArrowUp':
					e.preventDefault();
					submenuIndex = stepEnabledIndex(subItems, submenuIndex, -1);
					emit();
					return true;
				case 'Home':
					e.preventDefault();
					submenuIndex = firstEnabledIndex(subItems);
					emit();
					return true;
				case 'End':
					e.preventDefault();
					submenuIndex = lastEnabledIndex(subItems);
					emit();
					return true;
				case closeSubKey:
				case 'Escape':
					e.preventDefault();
					closeSubmenu();
					return true;
				case 'Enter':
				case ' ': {
					e.preventDefault();
					const active = subItems[submenuIndex];
					return active ? activate(active.id) : false;
				}
				default:
					return false;
			}
		}

		const root = getRootItems();
		switch (e.key) {
			case 'ArrowDown':
				e.preventDefault();
				selectedIndex = stepEnabledIndex(root, selectedIndex, 1);
				emit();
				return true;
			case 'ArrowUp':
				e.preventDefault();
				selectedIndex = stepEnabledIndex(root, selectedIndex, -1);
				emit();
				return true;
			case 'Home':
				e.preventDefault();
				selectedIndex = firstEnabledIndex(root);
				emit();
				return true;
			case 'End':
				e.preventDefault();
				selectedIndex = lastEnabledIndex(root);
				emit();
				return true;
			case openSubKey: {
				const active = root[selectedIndex];
				if (active?.submenu && !active.disabled) {
					e.preventDefault();
					return openSubmenu(active.submenu);
				}
				return false;
			}
			case 'Enter':
			case ' ': {
				e.preventDefault();
				const active = root[selectedIndex];
				if (!active || active.disabled) return false;
				if (active.submenu) return openSubmenu(active.submenu);
				return activate(active.id);
			}
			case 'Escape':
				e.preventDefault();
				close('escape');
				return true;
			default:
				return false;
		}
	};

	const offChange = editor.onChange(() => {
		if (!isOpen || !blockId) return;
		if (!editor.doc.block(blockId)) {
			close('blur');
			return;
		}
		emit();
	});

	return {
		get isOpen() {
			return isOpen;
		},
		get blockId() {
			return blockId;
		},
		get selectedIndex() {
			return selectedIndex;
		},
		get submenu() {
			return submenu;
		},
		get submenuIndex() {
			return submenuIndex;
		},
		get focusReturn() {
			return focusReturn;
		},
		get state() {
			return snapshot();
		},
		open,
		close,
		items: getRootItems,
		submenuItems: () => getSubmenuItems(),
		openSubmenu,
		closeSubmenu,
		handleKeyDown,
		activate,
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			offChange();
			isOpen = false;
			blockId = null;
			triggerEl = null;
			submenu = null;
			listeners.clear();
		}
	};
};
