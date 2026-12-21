import { isString } from '../utils/collections.js';
import { prevent } from '../utils/dom.js';
import { portsOf, str } from '../core/local.js';
import { caret, isCaret, isRange, samePoint, point } from '../core/selection.js';
import type { AtomDef, BlockId, Editor, KeyHandler, Plugin } from '../core/types.js';
import { UNTITLED } from '../labels.js';
import { attr } from '../view/render.js';
import {
	controlText,
	addEl,
	createEmitter,
	escapeRegex,
	EXT_REL,
	flushFns,
	on,
	setKids
} from './dom.js';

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
	readonly atomName?: string;
	readonly render?: AtomDef['mount'];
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
	readonly atomName?: string;
	readonly render?: AtomDef['mount'];
	readonly onSelect?: (editor: Editor, item: T, range: TriggerRange) => void;
	readonly onOpen?: (item: { id: string; title: string; href?: string }) => void;
	readonly onController?: (controller: TriggerController<T>) => void;
};

type TriggerMap = Map<string, TriggerController<unknown>>;

/** Retrieve a trigger controller registered by a plugin (e.g. `'@'` or `'[['`) on `editor`. */
export const getTriggerController = <T = unknown>(
	editor: Editor,
	trigger: string
): TriggerController<T> | undefined =>
	(portsOf(editor.keymap).triggers as TriggerMap | undefined)?.get(trigger) as
		| TriggerController<T>
		| undefined;

/**
 * Headless inline trigger controller:
 * detects `trigger` at start-of-block or after whitespace, runs sync or async `search`,
 * tracks `{ open, query, items, selectedIndex, loading }`, and binds `ArrowDown`/`ArrowUp`/`Enter`/`Escape` while open.
 */
export const createTriggerController = <T>(
	editor: Editor,
	opts: TriggerOptions<T>
): TriggerController<T> => {
	const { trigger } = opts;
	const pattern = trigger
		? RegExp(`(?:^|[\\s\\uFFFC])${escapeRegex(trigger)}([^\\s\\uFFFC]*)$`)
		: null;

	const CLOSED: TriggerState<T> = {
		open: false,
		query: '',
		items: [],
		selectedIndex: 0,
		loading: false
	};
	let st: TriggerState<T> = CLOSED;
	let at: { block: BlockId; offset: number } | null = null;
	let dismissed: { block: BlockId; offset: number } | null = null;
	let requestId = 0;
	let destroyed = false;

	const snapshot = (): TriggerState<T> => ({ ...st }),
		[emit, subscribe, clearListeners] = createEmitter(snapshot);
	const patch = (p: Partial<TriggerState<T>>) => ((st = { ...st, ...p }), emit());
	const settle = (next: readonly T[]) =>
		patch({ items: [...next], loading: false, selectedIndex: 0 });

	const resetClosed = (recordDismissed?: boolean | number) => {
		dismissed = recordDismissed ? (at ?? dismissed) : null;
		if (!st.open && !st.loading) return;
		requestId++;
		st = CLOSED;
		at = null;
		emit();
	};

	const close = () => {
		if (st.open) resetClosed(1);
	};

	const move = (delta: number) => {
		const len = st.items.length;
		if (!st.open || !len) return;
		const next = (((st.selectedIndex + delta) % len) + len) % len;
		if (next !== st.selectedIndex) patch({ selectedIndex: next });
	};

	const choose = (): boolean => {
		const item = st.open && !st.loading && at ? st.items[st.selectedIndex] : undefined;
		if (item === undefined) return false;
		const { block, offset: from } = at!;
		const sel = editor.selection;
		const to =
			isRange(sel) && sel.anchor.block === block
				? sel.anchor.offset
				: from + trigger.length + st.query.length;
		resetClosed();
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
		if (typeof (res as PromiseLike<readonly T[]> | null)?.then === 'function') {
			patch({ loading: true });
			const finish = (next: readonly T[]) => {
				if (!destroyed && req === requestId && st.open) settle(next);
			};
			(res as PromiseLike<readonly T[]>).then(finish, () => finish([]));
		} else settle(res as readonly T[]);
	};

	const syncFromEditor = () => {
		if (destroyed || !pattern) return;
		const { doc, selection: sel } = editor,
			anc = !editor.readonly && isCaret(sel) ? sel.anchor : null,
			blkId = anc?.block,
			blk = blkId && doc.block(blkId),
			match =
				blk && blk.type !== 'code' && !editor.roleOf(blk.type)?.void
					? pattern.exec(doc.textOf(blkId!).slice(0, anc!.offset))
					: null;
		if (!match) return resetClosed();
		const q = match[1] ?? '',
			nextAt = point(blkId!, anc!.offset - q.length - trigger.length);
		if (dismissed && samePoint(dismissed, nextAt)) return;
		dismissed = null;
		const needsSearch = !st.open || st.query !== q || !at || !samePoint(at, nextAt);
		st = { ...st, open: true, query: q };
		at = nextAt;
		if (needsSearch) runSearch(q);
	};

	const offs: (() => void)[] = [editor.subscribe(syncFromEditor)],
		km = editor.keymap;
	for (const [chord, fn] of [
		['arrowdown', () => move(1)],
		['arrowup', () => move(-1)],
		['enter', choose],
		['escape', close]
	] as [string, () => boolean | void][]) {
		const h: KeyHandler = () => st.open && (fn() ?? true),
			list = km.get(chord) ?? km.set(chord, []).get(chord)!;
		list.push(h);
		offs.push(() => {
			const i = list.indexOf(h);
			if (i >= 0 && (list.splice(i, 1), !list.length)) km.delete(chord);
		});
	}
	syncFromEditor();

	const ctrl = {
		get state() {
			return snapshot();
		},
		move,
		choose,
		close,
		subscribe,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			requestId++;
			flushFns(offs);
			clearListeners();
		}
	} as unknown as TriggerController<T>;
	for (const k of Object.keys(CLOSED))
		Object.defineProperty(ctrl, k, {
			enumerable: true,
			configurable: true,
			get: () => st[k as keyof TriggerState<T>]
		});
	return ctrl;
};

const atomTriggerPlugin = <T>(
	atomName: string,
	defaultTrigger: string,
	origin: string,
	opts: {
		search: TriggerOptions<T>['search'];
		trigger?: string;
		atomName?: string;
		render?: AtomDef['mount'];
		onSelect?: TriggerOptions<T>['onSelect'];
		onController?: (c: TriggerController<T>) => void;
	},
	toData: (item: T) => Record<string, unknown>,
	mount: AtomDef['mount']
): Plugin => {
	const trigger = opts.trigger ?? defaultTrigger;
	atomName = opts.atomName ?? atomName;
	mount = opts.render ?? mount;
	return (editor) => {
		const controller = createTriggerController<T>(editor, {
			trigger,
			search: opts.search,
			onSelect:
				opts.onSelect ??
				((ed, item, { block, from, to }) =>
					ed.transact((tx) => {
						tx.splice(block, from, Math.max(0, to - from), {
							type: atomName,
							data: toData(item)
						});
						tx.select(caret(block, from + 1));
					}, origin))
		});
		const map = (portsOf(editor.keymap).triggers ??= new Map()) as TriggerMap;
		map.set(trigger, controller as TriggerController<unknown>);
		opts.onController?.(controller);
		return {
			atoms: { [atomName]: { tag: 'span', class: `edytor-${origin} v9-${origin}`, mount } },
			onDestroy: () => {
				if (map.get(trigger) === (controller as TriggerController<unknown>)) map.delete(trigger);
				controller.destroy();
			}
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
		opts,
		({ id, label, avatar }) => ({
			id,
			label,
			...(str(avatar) ? { avatar } : {})
		}),
		(host, { atom }) => {
			const id = str(atom.data?.id);
			if (id) attr(host, 'data-mention-id', id);
			host.textContent = `@${atom.data?.label ?? id}`;
		}
	);

/** Page-link plugin: registers the `pageLink` inline atom and the `[[` trigger controller. */
export const pageLinkPlugin = <T extends PageLinkItem = PageLinkItem>(
	opts: PageLinkPluginOptions<T>
): Plugin =>
	atomTriggerPlugin<T>(
		'pageLink',
		'[[',
		'page-link',
		opts,
		({ id, title, icon, href }) => ({
			id,
			title,
			...(isString(icon) ? { icon } : {}),
			...(str(href) ? { href } : {})
		}),
		(host, { atom, editor }) => {
			const d = atom.data,
				id = str(d?.id),
				title = `${d?.title ?? d?.label ?? controlText(editor, UNTITLED)}`,
				icon = isString(d?.icon) ? d.icon : '📄',
				href = str(d?.href),
				isLink = /^(https?:|\/(?!\/)|#)/i.test(href);
			if (id) attr(host, 'data-page-id', id);
			setKids(host);
			if (icon) (addEl(host, 'span', { class: 'icon' }, icon), host.append(' '));
			addEl(
				host,
				isLink ? 'a' : 'span',
				{ class: 'title', href: isLink ? href : null, rel: isLink ? EXT_REL : null },
				title
			);
			if (opts.onOpen)
				return on(
					host,
					'click',
					((e: MouseEvent) => (
						href && prevent(e),
						opts.onOpen!({ id, title, ...(href ? { href } : {}) })
					)) as EventListener
				);
		}
	);
