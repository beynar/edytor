import { portsOf } from '../core/local.js';
import { caret, isCollapsed } from '../core/selection.js';
import { UNTITLED } from '../labels.js';
import type { AtomDef, BlockId, Editor, KeyHandler, Plugin } from '../core/types.js';
import { domEl, escapeRegex, on } from './dom.js';

export type TriggerRange = {
	readonly block: BlockId;
	readonly from: number;
	readonly to: number;
};

export type TriggerOptions<T> = {
	readonly trigger: string;
	readonly search: (query: string) => readonly T[] | Promise<readonly T[]>;
	readonly onSelect: (editor: Editor, item: T, range: TriggerRange) => void;
};

export type TriggerState<T> = {
	readonly open: boolean;
	readonly query: string;
	readonly items: readonly T[];
	readonly selectedIndex: number;
	readonly loading: boolean;
};

export type TriggerController<T> = TriggerState<T> & {
	readonly state: TriggerState<T>;
	move(delta: number): void;
	choose(): boolean;
	close(): void;
	subscribe(fn: (state: TriggerState<T>) => void): () => void;
	destroy(): void;
};

export type MentionItem = {
	readonly id: string;
	readonly label: string;
	readonly avatar?: string;
	readonly [key: string]: unknown;
};

export type MentionPluginOptions<T extends MentionItem = MentionItem> = {
	readonly search: (query: string) => readonly T[] | Promise<readonly T[]>;
	readonly trigger?: string;
	readonly onSelect?: (editor: Editor, item: T, range: TriggerRange) => void;
	readonly onController?: (controller: TriggerController<T>) => void;
};

export type PageLinkItem = {
	readonly id: string;
	readonly title: string;
	readonly icon?: string;
	readonly href?: string;
	readonly [key: string]: unknown;
};

export type PageLinkPluginOptions<T extends PageLinkItem = PageLinkItem> = {
	readonly search: (query: string) => readonly T[] | Promise<readonly T[]>;
	readonly trigger?: string;
	readonly onSelect?: (editor: Editor, item: T, range: TriggerRange) => void;
	readonly onOpen?: (item: { id: string; title: string; href?: string }) => void;
	readonly onController?: (controller: TriggerController<T>) => void;
};

const isPromiseLike = <T>(v: unknown): v is PromiseLike<T> =>
	typeof v === 'object' && v !== null && typeof (v as PromiseLike<T>).then === 'function';

type TriggerMap = Map<string, TriggerController<unknown>>;
const triggersOf = (ed: Editor) => portsOf(ed.keymap).triggers as TriggerMap | undefined;

const registerTrigger = <T>(
	editor: Editor,
	trigger: string,
	controller: TriggerController<T>
): (() => void) => {
	const map = triggersOf(editor) ?? ((portsOf(editor.keymap).triggers = new Map()) as TriggerMap);
	map.set(trigger, controller as TriggerController<unknown>);
	return () => {
		const m = triggersOf(editor);
		if (m?.get(trigger) === (controller as TriggerController<unknown>)) m.delete(trigger);
	};
};

/** Retrieve a trigger controller registered by a plugin (e.g. `'@'` or `'[['`) on `editor`. */
export const getTriggerController = <T = unknown>(
	editor: Editor,
	trigger: string
): TriggerController<T> | undefined =>
	triggersOf(editor)?.get(trigger) as TriggerController<T> | undefined;

/**
 * Headless inline trigger controller:
 * detects `trigger` at start-of-block or after whitespace, runs sync or async `search`,
 * tracks `{ open, query, items, selectedIndex, loading }`, and binds `ArrowDown`/`ArrowUp`/`Enter`/`Escape` while open.
 */
export const createTriggerController = <T>(
	editor: Editor,
	opts: TriggerOptions<T>
): TriggerController<T> => {
	const trigger = opts.trigger;
	const pattern = trigger
		? new RegExp(`(?:^|[\\s\\uFFFC])${escapeRegex(trigger)}([^\\s\\uFFFC]*)$`)
		: null;

	const CLOSED: TriggerState<T> = {
		open: false,
		query: '',
		items: [],
		selectedIndex: 0,
		loading: false
	};
	let st: TriggerState<T> = CLOSED;
	let triggerBlock: BlockId | null = null;
	let triggerOffset = 0;
	let dismissed: { block: BlockId; offset: number } | null = null;
	let requestId = 0;
	let destroyed = false;

	const listeners = new Set<(state: TriggerState<T>) => void>();
	const snapshot = (): TriggerState<T> => ({ ...st });
	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};
	const settle = (next: readonly T[]) => {
		st = { ...st, items: [...next], loading: false, selectedIndex: 0 };
		emit();
	};

	const resetClosed = (recordDismissed: boolean) => {
		dismissed =
			recordDismissed && triggerBlock !== null
				? { block: triggerBlock, offset: triggerOffset }
				: recordDismissed
					? dismissed
					: null;
		if (!st.open && !st.loading) return;
		requestId++;
		st = CLOSED;
		triggerOffset = 0;
		triggerBlock = null;
		emit();
	};

	const close = () => {
		if (st.open) resetClosed(true);
	};

	const move = (delta: number) => {
		if (!st.open || !st.items.length) return;
		const len = st.items.length;
		const next = (((st.selectedIndex + delta) % len) + len) % len;
		if (next !== st.selectedIndex) ((st = { ...st, selectedIndex: next }), emit());
	};

	const choose = (): boolean => {
		if (!st.open || st.loading || !st.items.length || triggerBlock === null) return false;
		const item = st.items[st.selectedIndex];
		if (item === undefined) return false;
		const [block, from, sel] = [triggerBlock, triggerOffset, editor.selection];
		const to =
			sel?.kind === 'range' && sel.anchor.block === block
				? sel.anchor.offset
				: from + trigger.length + st.query.length;
		resetClosed(false);
		opts.onSelect(editor, item, { block, from, to });
		return true;
	};

	const runSearch = (q: string) => {
		const req = ++requestId;
		let res: readonly T[] | Promise<readonly T[]>;
		try {
			res = opts.search(q);
		} catch {
			return settle([]);
		}
		if (isPromiseLike<readonly T[]>(res)) {
			st = { ...st, loading: true };
			emit();
			const finish = (next: readonly T[]) => {
				if (!destroyed && req === requestId && st.open) settle(next);
			};
			res.then(finish, () => finish([]));
		} else settle(res);
	};

	const syncFromEditor = () => {
		if (destroyed || !pattern) return;
		const sel = editor.selection;
		if (editor.readonly || sel?.kind !== 'range' || !isCollapsed(sel)) return resetClosed(false);
		const { block: blockId, offset } = sel.anchor;
		const blk = editor.doc.block(blockId);
		if (!blk || blk.type === 'code' || editor.roleOf(blk.type)?.void) return resetClosed(false);
		const match = pattern.exec(editor.doc.textOf(blockId).slice(0, offset));
		if (!match) return resetClosed(false);
		const q = match[1] ?? '';
		const from = offset - q.length - trigger.length;
		if (dismissed?.block === blockId && dismissed.offset === from) return;
		dismissed = null;
		const needsSearch =
			!st.open || st.query !== q || triggerBlock !== blockId || triggerOffset !== from;
		st = { ...st, open: true, query: q };
		triggerBlock = blockId;
		triggerOffset = from;
		if (needsSearch) runSearch(q);
	};

	const offEditor = editor.subscribe(syncFromEditor);
	const whenOpen =
		(fn: () => boolean | void): KeyHandler =>
		() =>
			st.open && (fn() ?? true);
	const bindings: [string, KeyHandler][] = [
		['arrowdown', whenOpen(() => void move(1))],
		['arrowup', whenOpen(() => void move(-1))],
		['enter', whenOpen(choose)],
		['escape', whenOpen(close)]
	];
	for (const [chord, handler] of bindings)
		(editor.keymap.get(chord) ?? editor.keymap.set(chord, []).get(chord)!).push(handler);
	syncFromEditor();

	return {
		get open() {
			return st.open;
		},
		get query() {
			return st.query;
		},
		get items() {
			return st.items;
		},
		get selectedIndex() {
			return st.selectedIndex;
		},
		get loading() {
			return st.loading;
		},
		get state() {
			return snapshot();
		},
		move,
		choose,
		close,
		subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			requestId++;
			offEditor();
			for (const [chord, handler] of bindings) {
				const list = editor.keymap.get(chord);
				const idx = list ? list.indexOf(handler) : -1;
				if (idx >= 0) list!.splice(idx, 1);
				if (list && !list.length) editor.keymap.delete(chord);
			}
			listeners.clear();
		}
	};
};

const atomTriggerPlugin =
	<T>(
		atomName: string,
		defaultTrigger: string,
		origin: string,
		toData: (item: T) => Record<string, unknown>,
		atomDef: (opts: { onOpen?: PageLinkPluginOptions['onOpen'] }) => AtomDef
	) =>
	(opts: {
		search: TriggerOptions<T>['search'];
		trigger?: string;
		onSelect?: TriggerOptions<T>['onSelect'];
		onController?: (c: TriggerController<T>) => void;
		onOpen?: PageLinkPluginOptions['onOpen'];
	}): Plugin => {
		const trigger = opts.trigger ?? defaultTrigger;
		return (editor) => {
			const controller = createTriggerController<T>(editor, {
				trigger,
				search: opts.search,
				onSelect:
					opts.onSelect ??
					((ed, item, r) => {
						ed.transact((tx) => {
							tx.splice(r.block, r.from, Math.max(0, r.to - r.from), {
								type: atomName,
								data: toData(item)
							});
							tx.select(caret(r.block, r.from + 1));
						}, origin);
					})
			});
			const unregister = registerTrigger(editor, trigger, controller);
			opts.onController?.(controller);
			return {
				atoms: { [atomName]: atomDef(opts) },
				onDestroy: () => (unregister(), controller.destroy())
			};
		};
	};

/** Mention plugin: registers the `mention` inline atom and the `@` trigger controller. */
export const mentionPlugin = <T extends MentionItem = MentionItem>(
	opts: MentionPluginOptions<T>
): Plugin =>
	atomTriggerPlugin<T>(
		'mention',
		'@',
		'mention',
		(item) => ({
			id: item.id,
			label: item.label,
			...(typeof item.avatar === 'string' && item.avatar ? { avatar: item.avatar } : {})
		}),
		() => ({
			tag: 'span',
			class: 'edytor-mention v9-mention',
			mount: (host, { atom }) => {
				const id = typeof atom.data?.id === 'string' ? atom.data.id : '';
				if (id) host.setAttribute('data-mention-id', id);
				host.textContent = `@${String(atom.data?.label ?? id)}`;
			}
		})
	)(opts);

/** Page-link plugin: registers the `pageLink` inline atom and the `[[` trigger controller. */
export const pageLinkPlugin = <T extends PageLinkItem = PageLinkItem>(
	opts: PageLinkPluginOptions<T>
): Plugin =>
	atomTriggerPlugin<T>(
		'pageLink',
		'[[',
		'page-link',
		(item) => ({
			id: item.id,
			title: item.title,
			...(typeof item.icon === 'string' ? { icon: item.icon } : {}),
			...(typeof item.href === 'string' && item.href ? { href: item.href } : {})
		}),
		(o) => ({
			tag: 'span',
			class: 'edytor-page-link v9-page-link',
			mount: (host, { atom }) => {
				const doc = host.ownerDocument;
				const d = atom.data;
				const s = (k: string) => (typeof d?.[k] === 'string' ? (d[k] as string) : undefined);
				const id = s('id') ?? '';
				const title = String(d?.title ?? d?.label ?? UNTITLED);
				const icon = s('icon') ?? '📄';
				const href = s('href');
				if (id) host.setAttribute('data-page-id', id);
				const isLink = !!href && /^(?:https?:|\/(?!\/)|#)/i.test(href);
				host.replaceChildren(
					...(icon ? [domEl(doc, 'span', { class: 'icon' }, icon), doc.createTextNode(' ')] : []),
					domEl(
						doc,
						isLink ? 'a' : 'span',
						{ class: 'title', ...(isLink ? { href: href!, rel: 'noopener noreferrer' } : {}) },
						title
					)
				);
				if (!o.onOpen) return;
				return on(
					host,
					'click',
					((e: MouseEvent) => (
						href && e.preventDefault(),
						o.onOpen?.({ id, title, ...(href ? { href } : {}) })
					)) as EventListener
				);
			}
		})
	)(opts);
