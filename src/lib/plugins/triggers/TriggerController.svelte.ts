import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { TextAnchor } from '$lib/selection/selection.svelte.js';
import type { Trigger, TriggerContext } from '$lib/plugins.js';
import type { Popup } from '$lib/surface/popups.svelte.js';
import type { SelectionValue } from '$lib/session/selection.js';
import { inCodeLines } from '$lib/session/inputRules.js';
import { inPage, listPopup, optionAttachment } from '../list.svelte.js';
import { virtualAnchor } from '../chrome.js';
import { caretRect } from './place.js';

export type TriggerRange = { text: Text; triggerStart: number; queryEnd: number };

const startsTrigger = (text: Text, offset: number, boundary: RegExp = /\s/) =>
	offset === 0 || boundary.test(text.stringContent[offset - 1] ?? '');

const contextOf = (
	edytor: Edytor,
	text: Text,
	start: number,
	end: number,
	query: string
): TriggerContext => {
	const block = text.parent;
	return {
		edytor,
		block,
		from: text.segStart + start,
		to: text.segStart + end,
		query,
		caret: (offset) => void edytor.dispatcher.caret({ block, offset })
	};
};

export type TextTriggerController = {
	readonly isOpen: boolean;
	handleTextInsertion(text: Text, block: Block, start: number, value: string): void;
	reconcileSelection(): void;
};

export const createTextTrigger = (
	edytor: Edytor,
	char: string,
	owner: string,
	hooks: {
		count: () => number;
		admits: (block: Block) => boolean;
		queried: (query: string) => void;
		anchorRect?: () => DOMRect | undefined;
		popupOf?: (active: string | undefined) => Popup;
		onClose?: () => void;
		boundary?: RegExp;
	}
) => {
	let isOpen = $state(false);
	let query = $state('');
	let index = $state(0);
	let activeRange: { trigger: TextAnchor; end: TextAnchor } | null = null;
	let picking = false;

	const boundary = hooks.boundary
		? new RegExp(hooks.boundary.source, hooks.boundary.flags.replace(/[gy]/g, ''))
		: /\s/;

	const listId = () => edytor.popups.idOf(owner);
	const rowId = (i: number) => edytor.popups.idOf(`${owner}-${i}`);
	const popup = listPopup(edytor, owner, 'listbox', (node) => {
		if (!isOpen) return false;
		const active = inPage(node, rowId(index));
		return hooks.popupOf ? hooks.popupOf(active) : { id: listId(), haspopup: 'listbox', active };
	});

	const getRange = (): TriggerRange | null => {
		const { selection } = edytor;
		const trigger = activeRange && selection.resolveTextAnchor(activeRange.trigger);
		const end = activeRange && selection.resolveTextAnchor(activeRange.end);
		if (!trigger || !end || trigger.text !== end.text || end.offset < trigger.offset + char.length)
			return null;
		return { text: trigger.text, triggerStart: trigger.offset, queryEnd: end.offset };
	};

	const close = () => {
		isOpen = false;
		query = '';
		index = 0;
		activeRange = null;
		hooks.onClose?.();
	};

	const syncQuery = (opened = false) => {
		const r = getRange();
		if (!r) return;
		const q = r.text.stringContent.slice(r.triggerStart + char.length, r.queryEnd);
		if (q !== query) index = 0;
		const changed = opened || q !== query;
		query = q;
		if (changed) hooks.queried(q);
		else index = Math.max(0, Math.min(index, hooks.count() - 1));
	};

	const setEnd = (text: Text, queryEnd: number) => {
		const end = edytor.selection.createTextAnchor(text, queryEnd, 'left');
		if (activeRange && end) activeRange.end = end;
		syncQuery();
	};

	const open = (text: Text, triggerStart: number, queryEnd: number) => {
		const { selection } = edytor;
		const trigger = selection.createTextAnchor(text, triggerStart, 'right');
		const end = selection.createTextAnchor(text, queryEnd, 'left');
		if (!trigger || !end) return;
		activeRange = { trigger, end };
		isOpen = true;
		query = '';
		index = 0;
		syncQuery(true);
	};

	const triggerAt = (text: Text, start: number, value: string) => {
		const content = text.stringContent;
		for (let at = Math.max(0, start - char.length + 1); at <= start; at++) {
			if (at + char.length > start + value.length) break;
			if (content.startsWith(char, at) && startsTrigger(text, at, boundary)) return at;
		}
		return -1;
	};

	const replaceTrigger = async <R>(
		body: (ctx: TriggerContext) => R,
		owns: (text: Text, held: SelectionValue) => boolean = (_, held) =>
			edytor.selection.value === held
	): Promise<Awaited<R> | undefined> => {
		const r = getRange();
		if (!r) return undefined;
		picking = true;
		try {
			const { selection, dispatcher } = edytor;
			const { text, triggerStart, queryEnd } = r;
			const end = Math.min(queryEnd, text.length);
			const ctx = contextOf(edytor, text, triggerStart, end, query);
			const { block, from, to } = ctx;
			close();
			selection.selectText(text, triggerStart);
			const held = selection.value;
			const removal = edytor.facade.prepare.deleteText(block.id, from, to - from);
			const run = dispatcher.lead(removal, () => body(ctx));
			if (!run.taken && run.out !== false && text.index !== -1)
				edytor.deleteText(block.id, from, to - from);
			const kept = run.out === false || (run.taken && dispatcher.last?.status === 'refused');
			const out = await run.out;
			if (owns(text, held)) dispatcher.caretIn(text, kept ? end : triggerStart);
			return out;
		} finally {
			picking = false;
		}
	};

	return {
		edytor,
		char,
		popup,
		rowId,
		anchor: virtualAnchor(
			() => (hooks.anchorRect ? hooks.anchorRect() : caretRect(edytor)),
			() => edytor.node
		),
		get isOpen() {
			return isOpen;
		},
		set isOpen(v: boolean) {
			isOpen = v;
		},
		get query() {
			return query;
		},
		set query(v: string) {
			query = v;
		},
		get index() {
			return index;
		},
		set index(v: number) {
			index = v;
		},
		get readonly() {
			return edytor.readonly;
		},
		get listId() {
			return listId();
		},
		getRange,
		replaceTrigger,
		close,
		option: (i: number): Attachment<HTMLElement> =>
			optionAttachment(rowId(i), 'option', i === index),
		move: (step: number) => {
			const c = hooks.count();
			if (c) index = (index + step + c) % c;
			return c > 0;
		},
		handleTextInsertion: (text: Text, block: Block, start: number, value: string) => {
			if (edytor.readonly) return close();
			const at = hooks.admits(block) ? triggerAt(text, start, value) : -1;
			if (at !== -1) open(text, at, start + value.length);
			else if (activeRange) {
				const r = getRange();
				if (text === r?.text && start === r.queryEnd) setEnd(text, start + value.length);
				else close();
			}
		},
		reconcileSelection: () => {
			if (!activeRange || picking) return;
			const r = getRange();
			const { startText, yStart } = edytor.selection.textRange();
			if (
				r &&
				edytor.selection.projection.isCollapsed &&
				startText === r.text &&
				yStart >= r.triggerStart + char.length &&
				r.text.stringContent.startsWith(char, r.triggerStart)
			)
				setEnd(r.text, yStart);
			else close();
		}
	};
};

const defaultLabel = (item: unknown): string => {
	if (typeof item === 'string' || typeof item === 'number') return String(item);
	const rec = (item ?? {}) as Record<string, unknown>;
	const l = rec.label ?? rec.title ?? rec.name ?? rec.id;
	return typeof l === 'string' || typeof l === 'number' ? String(l) : '';
};

export const createTriggerMenuController = <T = unknown>(
	edytor: Edytor,
	trigger: Trigger<T>,
	owner: string
) => {
	let items = $state.raw<readonly T[]>([]);
	let loading = $state(false);
	let req = 0;
	let pickOnAnswer = false;

	const pick = (item: T) => base.replaceTrigger((ctx) => trigger.onPick(item, ctx));
	const pickSelected = () => {
		if (loading) {
			pickOnAnswer = true;
			return Promise.resolve(undefined);
		}
		const item = items[base.index];
		return item === undefined ? Promise.resolve(undefined) : pick(item);
	};

	const answered = (rows: readonly T[]) => {
		if (!base.isOpen) return;
		loading = false;
		const doPick = pickOnAnswer;
		pickOnAnswer = false;
		items = Array.isArray(rows) ? rows : [];
		if (!items.length && /\s$/.test(base.query)) return base.close();
		base.index = Math.max(0, Math.min(base.index, items.length - 1));
		if (doPick) void pickSelected();
	};

	const base = createTextTrigger(edytor, trigger.char, owner, {
		boundary: trigger.boundary,
		count: () => (base.isOpen ? items.length : 0),
		admits: (b) => (trigger.enabled ? trigger.enabled(b) : !inCodeLines(edytor, b)),
		onClose: () => {
			req++;
			pickOnAnswer = false;
			items = [];
			loading = false;
		},
		queried: (q) => {
			if (/^\s/.test(q)) return base.close();
			const r = base.getRange();
			if (!r) return;
			const ctx = contextOf(edytor, r.text, r.triggerStart, r.queryEnd, q);
			pickOnAnswer = false;
			const id = ++req;
			let rows: readonly T[] | Promise<readonly T[]>;
			try {
				rows = trigger.items(q, ctx);
			} catch (e) {
				console.error('[edytor] a trigger’s items threw', e);
				rows = [];
			}
			if (typeof (rows as Promise<unknown>)?.then !== 'function')
				return answered(rows as readonly T[]);
			loading = true;
			(rows as Promise<readonly T[]>).then(
				(ans) => id === req && answered(ans),
				(e) => {
					console.error('[edytor] a trigger’s items rejected', e);
					if (id === req) answered([]);
				}
			);
		}
	});

	const labelOf = (item: T) => (trigger.label ? trigger.label(item) : defaultLabel(item));
	const keyOf = (item: T): string => {
		if (trigger.key) return trigger.key(item);
		const id = (item as { id?: unknown } | null)?.id;
		return typeof id === 'string' || typeof id === 'number' ? String(id) : labelOf(item);
	};

	return Object.defineProperties(base, {
		trigger: { value: trigger },
		items: {
			get: () => items,
			set: (v) => {
				items = v;
			}
		},
		loading: {
			get: () => loading,
			set: (v) => {
				loading = v;
			}
		},
		labelOf: { value: labelOf },
		keyOf: { value: keyOf },
		pickSelected: { value: pickSelected },
		pick: { value: pick }
	}) as typeof base & {
		readonly trigger: Trigger<T>;
		items: readonly T[];
		loading: boolean;
		labelOf: (item: T) => string;
		keyOf: (item: T) => string;
		pickSelected: () => Promise<unknown>;
		pick: (item: T) => Promise<unknown>;
	};
};

export type TriggerMenuController<T = unknown> = ReturnType<typeof createTriggerMenuController<T>>;
