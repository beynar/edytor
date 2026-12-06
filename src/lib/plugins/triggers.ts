import { caret, isCollapsed } from '../core/selection.js';
import { englishLabels } from '../labels.js';
import type { AtomDef, BlockId, Editor, KeyHandler, Plugin } from '../core/types.js';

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

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isPromiseLike = <T>(v: unknown): v is PromiseLike<T> =>
	typeof v === 'object' && v !== null && typeof (v as PromiseLike<T>).then === 'function';

const editorTriggers = new WeakMap<Editor['keymap'], Map<string, TriggerController<unknown>>>();

const registerTrigger = <T>(
	editor: Editor,
	trigger: string,
	controller: TriggerController<T>
): (() => void) => {
	let map = editorTriggers.get(editor.keymap);
	if (!map) {
		map = new Map();
		editorTriggers.set(editor.keymap, map);
	}
	map.set(trigger, controller as TriggerController<unknown>);
	return () => {
		const m = editorTriggers.get(editor.keymap);
		if (m?.get(trigger) === (controller as TriggerController<unknown>)) {
			m.delete(trigger);
		}
	};
};

/** Retrieve a trigger controller registered by a plugin (e.g. `'@'` or `'[['`) on `editor`. */
export const getTriggerController = <T = unknown>(
	editor: Editor,
	trigger: string
): TriggerController<T> | undefined =>
	editorTriggers.get(editor.keymap)?.get(trigger) as TriggerController<T> | undefined;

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
	const pattern = trigger ? new RegExp(`(?:^|\\s)${escapeRegex(trigger)}([^\\s]*)$`) : null;

	let open = false;
	let query = '';
	let items: readonly T[] = [];
	let selectedIndex = 0;
	let loading = false;
	let triggerBlock: BlockId | null = null;
	let triggerOffset = 0;
	let dismissed: { block: BlockId; offset: number } | null = null;
	let requestId = 0;
	let destroyed = false;

	const listeners = new Set<(state: TriggerState<T>) => void>();

	const snapshot = (): TriggerState<T> => ({
		open,
		query,
		items,
		selectedIndex,
		loading
	});

	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const resetClosed = (recordDismissed: boolean) => {
		if (recordDismissed && triggerBlock !== null) {
			dismissed = { block: triggerBlock, offset: triggerOffset };
		} else if (!recordDismissed) {
			dismissed = null;
		}
		if (!open && !loading) return;
		requestId++;
		open = false;
		query = '';
		items = [];
		selectedIndex = 0;
		loading = false;
		triggerBlock = null;
		triggerOffset = 0;
		emit();
	};

	const close = () => {
		if (!open) return;
		resetClosed(true);
	};

	const move = (delta: number) => {
		if (!open || !items.length) return;
		const len = items.length;
		const next = (((selectedIndex + delta) % len) + len) % len;
		if (next === selectedIndex) return;
		selectedIndex = next;
		emit();
	};

	const choose = (): boolean => {
		if (!open || loading || !items.length || triggerBlock === null) return false;
		const item = items[selectedIndex];
		if (item === undefined) return false;
		const block = triggerBlock;
		const from = triggerOffset;
		const sel = editor.selection;
		const to =
			sel?.kind === 'range' && sel.anchor.block === block
				? sel.anchor.offset
				: from + trigger.length + query.length;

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
			items = [];
			loading = false;
			selectedIndex = 0;
			emit();
			return;
		}
		if (isPromiseLike<readonly T[]>(res)) {
			loading = true;
			emit();
			res.then(
				(next) => {
					if (destroyed || req !== requestId || !open) return;
					items = [...next];
					loading = false;
					selectedIndex = 0;
					emit();
				},
				() => {
					if (destroyed || req !== requestId || !open) return;
					items = [];
					loading = false;
					selectedIndex = 0;
					emit();
				}
			);
		} else {
			items = [...res];
			loading = false;
			selectedIndex = 0;
			emit();
		}
	};

	const syncFromEditor = () => {
		if (destroyed || !pattern) return;
		const sel = editor.selection;
		if (editor.readonly || sel?.kind !== 'range' || !isCollapsed(sel)) {
			resetClosed(false);
			return;
		}

		const blockId = sel.anchor.block;
		const offset = sel.anchor.offset;
		const blk = editor.doc.block(blockId);
		if (!blk || blk.type === 'code' || editor.roleOf(blk.type)?.void) {
			resetClosed(false);
			return;
		}

		const before = editor.doc.textOf(blockId).slice(0, offset);
		const match = pattern.exec(before);
		if (!match) {
			resetClosed(false);
			return;
		}

		const q = match[1] ?? '';
		const from = offset - q.length - trigger.length;
		if (dismissed && dismissed.block === blockId && dismissed.offset === from) {
			return;
		}
		dismissed = null;

		const needsSearch = !open || query !== q || triggerBlock !== blockId || triggerOffset !== from;
		open = true;
		query = q;
		triggerBlock = blockId;
		triggerOffset = from;

		if (needsSearch) runSearch(q);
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
			return items;
		},
		get selectedIndex() {
			return selectedIndex;
		},
		get loading() {
			return loading;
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
			if (destroyed) return;
			destroyed = true;
			requestId++;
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

/** Mention plugin: registers the `mention` inline atom and the `@` trigger controller. */
export const mentionPlugin = <T extends MentionItem = MentionItem>(
	opts: MentionPluginOptions<T>
): Plugin => {
	const trigger = opts.trigger ?? '@';
	return (editor) => {
		const controller = createTriggerController<T>(editor, {
			trigger,
			search: opts.search,
			onSelect:
				opts.onSelect ??
				((ed, item, range) => {
					ed.transact((tx) => {
						const data: Record<string, unknown> = { id: item.id, label: item.label };
						if (typeof item.avatar === 'string' && item.avatar) data.avatar = item.avatar;
						tx.splice(range.block, range.from, Math.max(0, range.to - range.from), {
							type: 'mention',
							data
						});
						tx.select(caret(range.block, range.from + 1));
					}, 'mention');
				})
		});
		const unregister = registerTrigger(editor, trigger, controller);
		opts.onController?.(controller);

		const atomDef: AtomDef = {
			tag: 'span',
			class: 'edytor-mention v9-mention',
			mount: (host, { atom }) => {
				const id = typeof atom.data?.id === 'string' ? atom.data.id : '';
				const label = String(atom.data?.label ?? id);
				if (id) host.setAttribute('data-mention-id', id);
				host.textContent = `@${label}`;
			}
		};

		return {
			atoms: { mention: atomDef },
			onDestroy: () => {
				unregister();
				controller.destroy();
			}
		};
	};
};

/** Page-link plugin: registers the `pageLink` inline atom and the `[[` trigger controller. */
export const pageLinkPlugin = <T extends PageLinkItem = PageLinkItem>(
	opts: PageLinkPluginOptions<T>
): Plugin => {
	const trigger = opts.trigger ?? '[[';
	return (editor) => {
		const controller = createTriggerController<T>(editor, {
			trigger,
			search: opts.search,
			onSelect:
				opts.onSelect ??
				((ed, item, range) => {
					ed.transact((tx) => {
						const data: Record<string, unknown> = { id: item.id, title: item.title };
						if (typeof item.icon === 'string') data.icon = item.icon;
						if (typeof item.href === 'string' && item.href) data.href = item.href;
						tx.splice(range.block, range.from, Math.max(0, range.to - range.from), {
							type: 'pageLink',
							data
						});
						tx.select(caret(range.block, range.from + 1));
					}, 'page-link');
				})
		});
		const unregister = registerTrigger(editor, trigger, controller);
		opts.onController?.(controller);

		const atomDef: AtomDef = {
			tag: 'span',
			class: 'edytor-page-link v9-page-link',
			mount: (host, { atom }) => {
				const doc = host.ownerDocument;
				const id = typeof atom.data?.id === 'string' ? atom.data.id : '';
				const title = String(
					atom.data?.title ?? atom.data?.label ?? englishLabels.pageLink.untitled
				);
				const icon = typeof atom.data?.icon === 'string' ? atom.data.icon : '📄';
				const href = typeof atom.data?.href === 'string' ? atom.data.href : undefined;
				if (id) host.setAttribute('data-page-id', id);
				host.replaceChildren();
				if (icon) {
					const iconEl = doc.createElement('span');
					iconEl.className = 'icon';
					iconEl.textContent = icon;
					host.append(iconEl, doc.createTextNode(' '));
				}
				const titleEl =
					href && /^(?:https?:|\/(?!\/)|#)/i.test(href)
						? doc.createElement('a')
						: doc.createElement('span');
				titleEl.className = 'title';
				titleEl.textContent = title;
				if (titleEl instanceof HTMLAnchorElement && href) {
					titleEl.href = href;
					titleEl.rel = 'noopener noreferrer';
				}
				host.appendChild(titleEl);
				if (!opts.onOpen) return;
				const onClick = (e: MouseEvent) => {
					if (href) e.preventDefault();
					opts.onOpen?.({ id, title, ...(href ? { href } : {}) });
				};
				host.addEventListener('click', onClick);
				return () => host.removeEventListener('click', onClick);
			}
		};

		return {
			atoms: { pageLink: atomDef },
			onDestroy: () => {
				unregister();
				controller.destroy();
			}
		};
	};
};
