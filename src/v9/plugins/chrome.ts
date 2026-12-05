import { deleteBlocks, duplicateBlock, moveBlocks } from '../commands/blocks.js';
import { toggleMark as toggleMarkCmd } from '../commands/text.js';
import { sameMarks } from '../core/local.js';
import { blocksInRange, caret, isCollapsed, orderedRange } from '../core/selection.js';
import type { BlockId, Editor, KeyHandler, Marks } from '../core/types.js';

export type ToolbarState = {
	readonly visible: boolean;
	readonly marks: Marks;
	readonly blockType: string | null;
	readonly collapsed: boolean;
};

export type ToolbarController = ToolbarState & {
	readonly state: ToolbarState;
	toggleMark(name: string, value?: unknown): boolean;
	setBlockType(type: string, data?: Record<string, unknown>): boolean;
	subscribe(fn: (state: ToolbarState) => void): () => void;
	destroy(): void;
};

const readToolbarState = (editor: Editor): ToolbarState => {
	const sel = editor.selection;
	if (!sel) {
		return { visible: false, marks: {}, blockType: null, collapsed: true };
	}
	if (sel.kind === 'blocks') {
		const first = sel.ids[0];
		return {
			visible: false,
			marks: {},
			blockType: first ? (editor.doc.block(first)?.type ?? null) : null,
			collapsed: true
		};
	}
	const collapsed = isCollapsed(sel);
	const r = orderedRange(editor.doc, sel);
	if (!r) return { visible: false, marks: {}, blockType: null, collapsed: true };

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
		visible: !editor.readonly && !collapsed,
		marks,
		blockType: editor.doc.block(r.start.block)?.type ?? null,
		collapsed
	};
};

/** Headless selection toolbar controller (framework-agnostic). */
export const createToolbarController = (editor: Editor): ToolbarController => {
	let current = readToolbarState(editor);
	const listeners = new Set<(state: ToolbarState) => void>();

	const off = editor.subscribe(() => {
		const next = readToolbarState(editor);
		if (
			next.visible === current.visible &&
			next.collapsed === current.collapsed &&
			next.blockType === current.blockType &&
			sameMarks(next.marks, current.marks)
		) {
			return;
		}
		current = next;
		for (const fn of listeners) fn(current);
	});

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
					tx.patch(id, data ? { type, data } : { type });
				}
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

export type SlashItem = {
	readonly id: string;
	readonly label: string;
	readonly keywords?: readonly string[];
	readonly group?: string;
	readonly description?: string;
	readonly run: (editor: Editor, blockId: BlockId) => void;
};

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
	subscribe(fn: (state: SlashMenuState) => void): () => void;
	destroy(): void;
};

const filterSlashItems = (all: readonly SlashItem[], query: string): SlashItem[] => {
	const needle = query.trim().toLowerCase();
	if (!needle) return [...all];
	return all.filter(
		(item) =>
			item.label.toLowerCase().includes(needle) ||
			item.id.toLowerCase().includes(needle) ||
			(item.keywords?.some((kw) => kw.toLowerCase().includes(needle)) ?? false)
	);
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

	const close = () => {
		if (!open) return;
		if (triggerBlock !== null) dismissed = { block: triggerBlock, offset: triggerOffset };
		open = false;
		query = '';
		filtered = [...allItems];
		selectedIndex = 0;
		triggerBlock = null;
		triggerOffset = 0;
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
		const sel = editor.selection;
		const to =
			sel?.kind === 'range' && sel.anchor.block === blockId
				? sel.anchor.offset
				: from + 1 + query.length;

		open = false;
		query = '';
		filtered = [...allItems];
		selectedIndex = 0;
		triggerBlock = null;
		triggerOffset = 0;
		dismissed = null;
		emit();

		editor.transact((tx) => {
			const del = Math.max(0, to - from);
			if (del > 0) tx.splice(blockId, from, del);
			tx.select(caret(blockId, from));
		}, 'slash-menu');

		item.run(editor, blockId);
		return true;
	};

	const syncFromEditor = () => {
		const sel = editor.selection;
		if (editor.readonly || sel?.kind !== 'range' || !isCollapsed(sel)) {
			dismissed = null;
			if (open) {
				open = false;
				query = '';
				filtered = [...allItems];
				selectedIndex = 0;
				triggerBlock = null;
				triggerOffset = 0;
				emit();
			}
			return;
		}

		const blockId = sel.anchor.block;
		const offset = sel.anchor.offset;
		const blk = editor.doc.block(blockId);
		if (!blk || blk.type === 'code') {
			dismissed = null;
			if (open) {
				open = false;
				query = '';
				filtered = [...allItems];
				selectedIndex = 0;
				triggerBlock = null;
				triggerOffset = 0;
				emit();
			}
			return;
		}

		const before = editor.doc.textOf(blockId).slice(0, offset);
		const match = before.match(/(?:^|\s)\/([^\s]*)$/);
		if (!match || match.index === undefined) {
			dismissed = null;
			if (open) {
				open = false;
				query = '';
				filtered = [...allItems];
				selectedIndex = 0;
				triggerBlock = null;
				triggerOffset = 0;
				emit();
			}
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

	// Sync once immediately in case selection is already on a `/` trigger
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
			if (!id) return false;
			const pos = editor.doc.positionOf(id);
			if (!pos || pos.index <= 0) return false;
			return moveBlocks(editor, [id], pos.parent, pos.index - 1);
		},
		moveDown: () => {
			const id = resolveBlockId();
			if (!id) return false;
			const pos = editor.doc.positionOf(id);
			if (!pos) return false;
			const siblings = editor.doc.children(pos.parent);
			if (pos.index >= siblings.length - 1) return false;
			// Moving the next sibling up to `pos.index` swaps identically across local & CRDT backends.
			const nextSibling = siblings[pos.index + 1]!;
			return moveBlocks(editor, [nextSibling], pos.parent, pos.index);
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
