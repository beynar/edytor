import { blockEdits, canReplaceEmptyBlock, type InsertAnchor } from './edits.js';
import { connectComments, createCommentAnchorIndex, type CommentConnection } from './comments.js';
import type { NativeActions } from './native.js';
/**
 * Wires Edytor's headless controllers to one editor and serializes their state.
 *
 * Every rule stays in its controller: which items a slash query keeps, which
 * marks a selection holds, whether cells can merge. This file only mounts them
 * and copies their state into plain JSON slices (`SurfaceStateSnapshot`) the
 * native chrome draws.
 */
import type { SurfaceExtension, MenuContext } from './runtime.js';
import { translateBlocks, localizedControls, translateSlash } from './locale.js';
import {
	canMergeTableCells,
	canSplitTableCell,
	cellRect,
	codePlugin,
	columnsPlugin,
	commentsPlugin,
	createBlockMenuController,
	createCommentsController,
	createSlashMenuController,
	createToolbarController,
	dndPlugin,
	equationPlugin,
	findControllerOf,
	findPlugin,
	getTriggerController,
	insertBlocks,
	markdownShortcutsPlugin,
	mediaPlugin,
	createMediaResolver,
	EMBED_PROVIDERS,
	mentionPlugin,
	pageLinkPlugin,
	richTextPlugin,
	tableColumns,
	tablePlugin,
	tocPlugin,
	type BlockMenuItem,
	type CommentsController,
	type Editor,
	type FindController,
	type Plugin,
	type SlashItem,
	type TriggerController,
	type ViewHandle
} from 'edytor/core';
import { INITIAL_STATE } from '@edytor/react-native/protocol';
import { defaultSlashItems } from './slashItems.js';
import type {
	BridgeRect,
	CollabUser,
	CustomSlashItemConfig,
	MenuItemSnapshot,
	PluginPresetConfig,
	SliceDiffer,
	StateSlice,
	SurfaceLayoutSnapshot,
	SurfaceStateSnapshot,
	SurfaceToHostMessage,
	TriggerItemSnapshot
} from '@edytor/react-native/protocol';

/** The review controller's surface, as far as the bridge reads it (`edytor/review`). */
export type ReviewPort = {
	readonly state: {
		readonly mode: 'edit' | 'suggest';
		readonly access: SurfaceStateSnapshot['review']['access'];
		readonly items: readonly {
			readonly id: string;
			readonly kind: string;
			readonly blockId: string;
			readonly offset: number;
			readonly changes: SurfaceStateSnapshot['review']['items'][number]['changes'];
			readonly content: string;
			readonly deletedText?: string;
			readonly author?: { readonly id: string; readonly name?: string; readonly color?: string };
			readonly canAccept?: boolean;
			readonly canReject?: boolean;
		}[];
	};
	setMode(mode: 'edit' | 'suggest'): void;
	accept(id: string): boolean;
	reject(id: string): boolean;
	acceptAll(): boolean;
	rejectAll(): boolean;
	subscribe(fn: (state: unknown) => void): () => void;
};

/** What a collab session tells the state (`surface/collab.ts`). */
export type CollabPort = {
	state(): SurfaceStateSnapshot['collab'];
	subscribe(fn: () => void): () => void;
};

type Post = (message: SurfaceToHostMessage) => void;

type HostItem = TriggerItemSnapshot & { readonly [key: string]: unknown };

const SEARCH_TIMEOUT_MS = 10_000;

/**
 * The host's answer to a trigger's query. The controller that asks
 * (`createTriggerController`, through the mention and page link plugins) only
 * sees a promise: it already drops an answer that is no longer the latest.
 */
export const createTriggerSearch = (post: Post) => {
	let seq = 0;
	const pending = new Map<
		number,
		{ resolve: (items: readonly HostItem[]) => void; timer: ReturnType<typeof setTimeout> }
	>();
	const settle = (searchId: number, items: readonly HostItem[]) => {
		const entry = pending.get(searchId);
		if (!entry) return;
		pending.delete(searchId);
		clearTimeout(entry.timer);
		entry.resolve(items);
	};
	return {
		search: (trigger: string, query: string): Promise<readonly HostItem[]> =>
			new Promise((resolve) => {
				const searchId = ++seq;
				// A host that never answers leaves an empty menu, not a spinner forever.
				const timer = setTimeout(() => settle(searchId, []), SEARCH_TIMEOUT_MS);
				pending.set(searchId, { resolve, timer });
				post({ type: 'intent.triggerSearch', searchId, trigger, query });
			}),
		resolve: (searchId: number, items: readonly TriggerItemSnapshot[]) =>
			settle(searchId, Array.isArray(items) ? (items as readonly HostItem[]) : []),
		destroy: () => {
			for (const id of [...pending.keys()]) settle(id, []);
		}
	};
};

export type TriggerSearch = ReturnType<typeof createTriggerSearch>;

const enabled = (flag: unknown, fallback: boolean): boolean =>
	flag === undefined || flag === null ? fallback : !!flag;

const triggerOf = (flag: unknown, fallback: string): string => {
	const custom = typeof flag === 'object' && flag ? (flag as { trigger?: unknown }).trigger : null;
	return typeof custom === 'string' && custom ? custom : fallback;
};

/** The triggers a preset mounts, in the order the state reads them. */
export const presetTriggers = (config: PluginPresetConfig = {}): string[] => [
	...(enabled(config.mention, false) ? [triggerOf(config.mention, '@')] : []),
	...(enabled(config.pageLink, false) ? [triggerOf(config.pageLink, '[[')] : [])
];

/** The bundled plugins a preset mounts. `extra` (the review plugin) comes last. */
export const buildPlugins = (
	config: PluginPresetConfig = {},
	search: TriggerSearch,
	post: Post,
	extra: readonly Plugin[] = [],
	ext?: SurfaceExtension,
	labels: Readonly<Record<string, string>> = {}
): Plugin[] => {
	const list: Plugin[] = [];
	// The first block definition wins. Install the code renderer before rich text's bare fallback.
	if (enabled(config.code, true)) list.push(codePlugin());
	if (enabled(config.richText, true)) list.push(richTextPlugin());
	if (enabled(config.markdownShortcuts, true)) list.push(markdownShortcutsPlugin());
	if (enabled(config.table, true)) list.push(tablePlugin());
	if (enabled(config.columns, true)) list.push(columnsPlugin());
	if (enabled(config.media, true))
		list.push(
			mediaPlugin({
				providers:
					config.embeds === false || ext?.embeds === false
						? []
						: (ext?.embeds ?? EMBED_PROVIDERS).filter(
								(p) => !config.embeds || config.embeds.includes(p.name)
							),
				...(ext?.mediaResolver || ext?.onOpenMedia
					? {
							mediaResolver: createMediaResolver({
								...(ext.mediaResolver ? { resolve: ext.mediaResolver } : {}),
								...(ext.onOpenMedia ? { onOpen: ext.onOpenMedia } : {}),
								retryLabel: labels.retry ?? 'Retry'
							})
						}
					: {}),
				onOpen: (blockId, data) => post({ type: 'intent.openPage', blockId, data })
			})
		);
	// KaTeX is not bundled and the page loads nothing: an equation shows its source.
	if (enabled(config.equation, true)) list.push(equationPlugin({ katex: false, ...ext?.equation }));
	if (enabled(config.toc, true)) list.push(tocPlugin());
	if (enabled(config.find, true)) list.push(findPlugin());
	if (enabled(config.dnd, true)) list.push(dndPlugin());
	if (enabled(config.comments, false)) list.push(commentsPlugin());
	if (enabled(config.mention, false)) {
		const trigger = triggerOf(config.mention, '@');
		list.push(
			mentionPlugin({
				trigger,
				search: (query) => search.search(trigger, query),
				...ext?.mention
			})
		);
	}
	if (enabled(config.pageLink, false)) {
		const trigger = triggerOf(config.pageLink, '[[');
		list.push(
			pageLinkPlugin({
				trigger,
				search: async (query) =>
					(await search.search(trigger, query)).map((item) => ({
						...item,
						title: item.label
					})),
				onOpen: (page) => post({ type: 'intent.openPageLink', page }),
				...ext?.pageLink
			})
		);
	}
	return [...list, ...extra, ...(Object.keys(labels).length ? [localizedControls(labels)] : [])];
};

const text = (value: unknown): string | undefined =>
	typeof value === 'string' && value ? value : undefined;

const menuItem = (item: BlockMenuItem | SlashItem): MenuItemSnapshot => {
	const src = item as BlockMenuItem & SlashItem;
	return {
		id: src.id,
		label: src.label,
		...(text(src.group) ? { group: src.group } : {}),
		...(text(src.description) ? { description: src.description } : {}),
		...(text(src.icon) ? { icon: src.icon } : {}),
		...(src.disabled ? { disabled: true } : {}),
		...(src.checked !== undefined ? { checked: !!src.checked } : {}),
		...(src.danger ? { danger: true } : {}),
		...(text(src.submenu) ? { submenu: src.submenu } : {})
	};
};

const triggerItem = (raw: unknown, index: number): TriggerItemSnapshot => {
	const item = (typeof raw === 'object' && raw ? raw : {}) as Record<string, unknown>;
	const label = text(item.label) ?? text(item.title) ?? text(item.id) ?? '';
	return {
		id: text(item.id) ?? String(index),
		label,
		...(text(item.description) ? { description: item.description as string } : {}),
		...(text(item.icon) ? { icon: item.icon as string } : {}),
		...(text(item.avatar) ? { avatar: item.avatar as string } : {}),
		...(text(item.href) ? { href: item.href as string } : {})
	};
};

const rectOf = (r: DOMRect | undefined | null): BridgeRect | null =>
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

const round = (value: number): number => Math.round(value * 2) / 2;

const roundRect = (r: BridgeRect | null): BridgeRect | null =>
	r && {
		top: round(r.top),
		left: round(r.left),
		right: round(r.right),
		bottom: round(r.bottom),
		width: round(r.width),
		height: round(r.height)
	};

/**
 * The caret's rectangle, viewport-relative. A collapsed range has no box in
 * some engines when it sits at a line's start or in an empty block: the block's
 * own content box stands in for it then.
 */
const caretRectOf = (editor: Editor, view: ViewHandle): BridgeRect | null => {
	const sel = editor.selection;
	if (!sel || sel.kind !== 'range') return null;
	const dom = document.getSelection();
	if (dom && dom.rangeCount && dom.focusNode && view.host.contains(dom.focusNode)) {
		const range = document.createRange();
		try {
			range.setStart(dom.focusNode, dom.focusOffset);
			range.collapse(true);
			const hit = rectOf(range.getClientRects()[0]) ?? rectOf(range.getBoundingClientRect());
			if (hit) return hit;
		} catch {
			// A stale DOM point: fall through to the block.
		}
	}
	const content = view.renderer.contentOf(sel.focus.block);
	const box = content?.getBoundingClientRect();
	if (!box) return null;
	const lineHeight = parseFloat(getComputedStyle(content!).lineHeight) || box.height;
	return rectOf(new DOMRect(box.left, box.top, 1, Math.min(box.height || lineHeight, lineHeight)));
};

export type SessionControllers = {
	documentData(): SurfaceStateSnapshot['documentData'];
	readonly toolbar: ReturnType<typeof createToolbarController>;
	readonly slash: ReturnType<typeof createSlashMenuController>;
	readonly blockMenu: ReturnType<typeof createBlockMenuController>;
	readonly find: FindController | null;
	readonly comments: CommentsController | null;
	readonly store: CommentConnection | null;
	readonly edits: ReturnType<typeof blockEdits> | null;
	readonly pendingInsert: InsertAnchor | null;
	setPendingInsert(anchor: InsertAnchor | null): void;
	commentRange(
		id: string,
		hint: string | null
	): { blockId: string | null; offset: number; length: number };
	permissions(id: string): { canReply: boolean; canResolve: boolean; canDelete: boolean };
	readonly review: ReviewPort | null;
	/** The open trigger menu's controller, if any. */
	activeTrigger(): TriggerController<unknown> | null;
	snapshot(): SurfaceStateSnapshot;
	/** Compute and diff only the slices whose owners changed since the last call. */
	dirtyPatch(differ: SliceDiffer<SurfaceStateSnapshot>): Partial<SurfaceStateSnapshot> | null;
	readonly focused: boolean;
	layout(): SurfaceLayoutSnapshot;
	/** Called whenever a controller's state may have changed. */
	subscribe(fn: () => void): () => void;
	setFocused(focused: boolean): void;
	/** Mark core document/selection slices dirty (e.g. after DOM selection change). */
	markSelectionDirty(): void;
	markAccessDirty(): void;
	destroy(): void;
};

export type ControllerOptions = {
	readonly editor: Editor;
	readonly view: ViewHandle;
	readonly wrapper: HTMLElement;
	readonly plugins: PluginPresetConfig;
	readonly post: Post;
	readonly native: NativeActions;
	readonly extend: SurfaceExtension;
	readonly context: MenuContext;
	readonly user?: CollabUser;
	readonly review?: ReviewPort | null;
	readonly collab?: CollabPort | null;
};

const toSlashItem = (item: CustomSlashItemConfig, post: Post): SlashItem => ({
	id: item.id,
	label: item.label,
	...(item.group ? { group: item.group } : {}),
	...(item.description ? { description: item.description } : {}),
	...(item.icon ? { icon: item.icon } : {}),
	...(item.keywords ? { keywords: [...item.keywords] } : {}),
	run: (editor) => {
		if (item.blockType) {
			const sel = editor.selection;
			const anchor = sel ? (sel.kind === 'range' ? sel.anchor.block : sel.ids[0]) : undefined;
			const current = anchor ? editor.doc.block(anchor) : undefined;
			if (current && canReplaceEmptyBlock(editor, current.id)) {
				editor.transact((tx) => {
					tx.patch(current.id, {
						type: item.blockType!,
						...(item.data ? { data: item.data } : {})
					});
				});
			} else {
				const pos = anchor ? editor.doc.positionOf(anchor) : undefined;
				insertBlocks(
					editor,
					pos ? pos.parent : null,
					pos ? pos.index + 1 : editor.doc.children(null).length,
					[{ type: item.blockType, ...(item.data ? { data: item.data } : {}) }]
				);
			}
		}
		if (item.customEvent) {
			post({
				type: 'intent.custom',
				event: item.customEvent,
				...(item.payload !== undefined ? { payload: item.payload } : {})
			});
		}
	}
});

export const createControllers = (options: ControllerOptions): SessionControllers => {
	const {
		editor,
		view,
		wrapper,
		plugins,
		post,
		extend,
		context,
		review = null,
		collab = null
	} = options;
	const { doc } = editor;
	const listeners = new Set<() => void>();
	const offs: (() => void)[] = [];
	const dirty = new Set<StateSlice>([
		'documentData',
		'doc',
		'selection',
		'toolbar',
		'slash',
		'trigger',
		'blockMenu',
		'find',
		'table',
		'link',
		'review',
		'comments',
		'collab'
	]);
	const notify = (...slices: StateSlice[]) => {
		for (const slice of slices) dirty.add(slice);
		for (const fn of [...listeners]) fn();
	};
	let focused = false;
	let data = doc.docData();
	let metadata: SurfaceStateSnapshot['documentData'] = {
		data,
		changedKeys: [],
		revision: doc.version,
		origin: null,
		access: 'pending'
	};
	offs.push(
		editor.onChange((change) => {
			if (anchors?.update(change)) notify('comments');
			if (!change.dataChanged) return;
			const next = doc.docData();
			const keys = new Set([...Object.keys(data), ...Object.keys(next)]);
			metadata = {
				data: next,
				changedKeys: [...keys].filter((k) => JSON.stringify(data[k]) !== JSON.stringify(next[k])),
				origin: typeof change.origin === 'string' ? change.origin : change.local ? null : 'remote',
				revision: doc.version,
				access: metadata.access
			};
			data = next;
			notify('documentData');
		})
	);

	const toolbar = createToolbarController(editor);
	const bookmarkPath =
		extend.mediaResolver || context.init.native?.media
			? createMediaResolver({ resolve: () => '' }).path
			: undefined;
	const edits = context.init.native?.edit
		? blockEdits(
				editor,
				view.host,
				options.native,
				context.signal,
				(result) => post({ type: 'intent.edited', result }),
				bookmarkPath
			)
		: null;
	const items = defaultSlashItems(context.labels.untitled);
	const defaults = translateSlash(edits ? items.map(edits.decorate) : items, context.labels);
	const catalogue = extend.slashItems;
	const slash = createSlashMenuController(editor, [
		...(typeof catalogue === 'function'
			? catalogue(defaults, context)
			: [...defaults, ...(catalogue ?? [])]),
		...(plugins.slashItems ?? []).map((item) => toSlashItem(item, post))
	]);
	const blockMenu = createBlockMenuController(editor, {
		transformItems: (items, blockId) => {
			const defaults = translateBlocks(items, context.labels, (id) =>
				post({ type: 'intent.copyBlockLink', blockId: id })
			);
			return extend.blockMenu?.(defaults, { ...context, blockId }) ?? defaults;
		},
		focusReturn: 'document',
		editorHost: view.host,
		focusEditor: () => view.focus()
	});
	// The find plugin owns its controller (and destroys it with the editor).
	const find = findControllerOf(editor) ?? null;
	const offHighlights = find?.mountHighlights(view.host, view.renderer.contentOf);
	const effectiveAccess = () => {
		const state = collab?.state();
		if (state?.accessConfirmed === 'pending') return 'pending';
		if (editor.readonly && state?.access !== 'comment') return 'read';
		return state?.access ?? 'write';
	};
	const commentAccess = () => {
		const next = effectiveAccess();
		return next === 'pending' ? 'read' : next;
	};
	const store =
		plugins.comments && context.init.native?.comments
			? connectComments(options.native, () => notify('comments'))
			: null;
	const comments = enabled(plugins.comments, false)
		? createCommentsController(editor, {
				...store?.options,
				clearRemovedMarks: !!store && context.init.collab?.mode !== 'webview',
				access: commentAccess(),
				me: { id: options.user?.id ?? options.user?.name ?? 'me', name: options.user?.name ?? '' }
			})
		: null;
	const anchors = comments ? createCommentAnchorIndex(editor) : null;
	const permissions = (id: string) => {
		const enabled = !!comments?.canComment;
		const grant = store?.grants(id);
		return {
			canReply: enabled && grant?.canReply !== false,
			canResolve: enabled && grant?.canResolve !== false,
			canDelete: enabled && grant?.canDelete !== false
		};
	};
	let lastAccess = effectiveAccess();
	const triggers = presetTriggers(plugins)
		.map((trigger) => [trigger, getTriggerController(editor, trigger)] as const)
		.filter((entry): entry is readonly [string, TriggerController<unknown>] => !!entry[1]);

	let pendingInsert: InsertAnchor | null = null;
	offs.push(
		editor.subscribe(() => notify('doc', 'selection', 'table', 'link')),
		toolbar.subscribe(() => notify('toolbar', 'link')),
		slash.subscribe(() => {
			if (!slash.state.open) pendingInsert = null;
			notify('slash');
		}),
		blockMenu.subscribe(() => notify('blockMenu')),
		...(find ? [find.subscribe(() => notify('find'))] : []),
		...(comments ? [comments.subscribe(() => notify('comments'))] : []),
		...(review ? [review.subscribe(() => notify('review'))] : []),
		...(collab
			? [
					collab.subscribe(() => {
						const next = effectiveAccess();
						if (next === lastAccess) return notify('collab');
						lastAccess = next;
						comments?.setAccess(commentAccess());
						notify('collab', 'documentData', 'doc', 'review', 'comments');
					})
				]
			: []),
		...triggers.map(([, controller]) => controller.subscribe(() => notify('trigger')))
	);

	const activeTriggerEntry = () => triggers.find(([, controller]) => controller.state.open) ?? null;

	const tableSlice = (): SurfaceStateSnapshot['table'] => {
		const sel = editor.selection;
		const start = sel ? (sel.kind === 'range' ? sel.anchor.block : sel.ids[0]) : undefined;
		let cell: string | null = null;
		for (let cur = start ?? null; cur; cur = doc.parentOf(cur)) {
			if (doc.block(cur)?.type === 'tableCell') {
				cell = cur;
				break;
			}
		}
		const row = cell && doc.parentOf(cell);
		const tableId = row && doc.parentOf(row);
		if (!cell || !row || !tableId || doc.block(tableId)?.type !== 'table') {
			return {
				active: false,
				tableId: null,
				rowIndex: -1,
				colIndex: -1,
				rows: 0,
				cols: 0,
				canMerge: false,
				canSplit: false
			};
		}
		// A multi-cell selection is its rectangle's first cell; a caret is its own cell.
		const rect = cellRect(editor);
		const rows = doc.children(tableId);
		return {
			active: true,
			tableId,
			rowIndex: rect ? rect.r0 : rows.indexOf(row),
			colIndex: rect ? rect.c0 : doc.children(row).indexOf(cell),
			rows: rows.length,
			cols: tableColumns(doc, tableId).length,
			canMerge: canMergeTableCells(editor),
			canSplit: canSplitTableCell(editor)
		};
	};

	const linkSlice = (): SurfaceStateSnapshot['link'] => {
		const value = toolbar.state.marks.link;
		const href =
			typeof value === 'string'
				? value
				: typeof (value as { href?: unknown } | null)?.href === 'string'
					? (value as { href: string }).href
					: null;
		const sel = editor.selection;
		return {
			active: href !== null,
			href,
			canLink: !editor.readonly && !!sel && sel.kind === 'range'
		};
	};

	const sliceReaders: { [K in StateSlice]: () => SurfaceStateSnapshot[K] } = {
		documentData: () => ({ ...metadata, access: effectiveAccess() }),
		doc: () => {
			const order = doc.order();
			const first = order[0];
			return {
				version: doc.version,
				blocks: order.length,
				empty: order.length === 0 || (order.length === 1 && doc.lengthOf(first!) === 0),
				readonly: editor.readonly,
				focused,
				canUndo: editor.backend.canUndo(),
				canRedo: editor.backend.canRedo()
			};
		},
		selection: () => {
			const sel = editor.selection;
			const anchorId = sel
				? sel.kind === 'range'
					? sel.anchor.block
					: (sel.ids[0] ?? null)
				: null;
			return {
				kind: !sel
					? 'none'
					: sel.kind === 'blocks'
						? 'blocks'
						: sel.anchor.block === sel.focus.block && sel.anchor.offset === sel.focus.offset
							? 'caret'
							: 'range',
				blockId: anchorId,
				blockType: anchorId ? (doc.block(anchorId)?.type ?? null) : null,
				blockIds: sel?.kind === 'blocks' ? [...sel.ids] : []
			};
		},
		toolbar: () => {
			const tb = toolbar.state;
			return {
				visible: tb.visible,
				marks: tb.marks,
				blockType: tb.blockType,
				collapsed: tb.collapsed
			};
		},
		slash: () => {
			const sl = slash.state;
			return {
				open: sl.open,
				query: sl.query,
				items: sl.open ? sl.items.map(menuItem) : [],
				selectedIndex: sl.selectedIndex
			};
		},
		trigger: () => {
			const trig = activeTriggerEntry();
			const ts = trig?.[1].state;
			return {
				open: !!ts?.open,
				trigger: trig?.[0] ?? null,
				query: ts?.query ?? '',
				items: ts?.open ? ts.items.map(triggerItem) : [],
				selectedIndex: ts?.selectedIndex ?? 0,
				loading: !!ts?.loading
			};
		},
		blockMenu: () => {
			const bm = blockMenu.state;
			return {
				open: bm.isOpen,
				blockId: bm.blockId,
				items: bm.isOpen ? bm.items.map(menuItem) : [],
				selectedIndex: bm.selectedIndex,
				submenu: bm.submenu,
				submenuItems: bm.isOpen ? bm.submenuItems.map(menuItem) : [],
				submenuIndex: bm.submenuIndex
			};
		},
		find: () => {
			const fs = find?.state();
			return {
				available: !!find,
				open: !!fs?.open,
				query: fs?.query ?? '',
				caseSensitive: !!fs?.options.caseSensitive,
				wholeWord: !!fs?.options.wholeWord,
				regex: !!fs?.options.regex,
				count: fs?.matches.length ?? 0,
				activeIndex: fs?.activeIndex ?? -1,
				error: fs?.error ?? null
			};
		},
		table: tableSlice,
		link: linkSlice,
		review: () => {
			const rs = review?.state;
			return {
				available: !!review,
				mode: rs?.mode ?? 'edit',
				access: rs?.access ?? 'write',
				items: (rs?.items ?? []).map((item) => ({
					id: item.id,
					kind: item.kind,
					blockId: item.blockId,
					offset: item.offset,
					changes: item.changes,
					content: item.content,
					...(item.deletedText ? { deletedText: item.deletedText } : {}),
					...(item.author ? { author: item.author } : {}),
					canAccept: !editor.readonly && item.canAccept === true,
					canReject: !editor.readonly && item.canReject === true
				}))
			};
		},
		comments: () => ({
			available: !!comments,
			...(store?.status ?? { loading: false, pendingWrites: 0 }),
			canComment: !!comments?.canComment,
			activeThreadId: comments?.activeThreadId ?? null,
			threads: (comments?.threads() ?? []).map((thread) => ({
				id: thread.id,
				...permissions(thread.id),
				...(anchors
					? anchors.rangeOf(thread.id, thread.block)
					: { blockId: thread.block, offset: 0, length: 0 }),
				quote: thread.quote,
				rev: thread.rev,
				resolved: !!thread.resolved,
				comments: thread.comments.map((comment) => ({
					id: comment.id,
					authorId: comment.author,
					author: comments!.authorOf(comment.author).name || comment.author,
					body: comment.body,
					at: comment.createdAt
				}))
			}))
		}),
		collab: () => collab?.state() ?? INITIAL_STATE.collab
	};

	const snapshot = (): SurfaceStateSnapshot => ({
		documentData: sliceReaders.documentData(),
		doc: sliceReaders.doc(),
		selection: sliceReaders.selection(),
		toolbar: sliceReaders.toolbar(),
		slash: sliceReaders.slash(),
		trigger: sliceReaders.trigger(),
		blockMenu: sliceReaders.blockMenu(),
		find: sliceReaders.find(),
		table: sliceReaders.table(),
		link: sliceReaders.link(),
		review: sliceReaders.review(),
		comments: sliceReaders.comments(),
		collab: sliceReaders.collab()
	});

	const dirtyPatch = (
		differ: SliceDiffer<SurfaceStateSnapshot>
	): Partial<SurfaceStateSnapshot> | null => {
		if (!dirty.size) return null;
		const partial: Partial<SurfaceStateSnapshot> = {};
		for (const slice of dirty) {
			(partial as Record<string, unknown>)[slice] = sliceReaders[slice]();
		}
		dirty.clear();
		return differ.diff(partial as SurfaceStateSnapshot);
	};

	const layout = (): SurfaceLayoutSnapshot => {
		const caret = roundRect(caretRectOf(editor, view));
		const scrollY = round(window.scrollY);
		return {
			contentHeight: Math.ceil(wrapper.getBoundingClientRect().height),
			viewportHeight: Math.round(window.innerHeight),
			scrollY,
			caretRect: caret,
			caretDocY: caret ? round(caret.top + scrollY) : null
		};
	};

	return {
		toolbar,
		slash,
		blockMenu,
		find,
		comments,
		store,
		permissions,
		commentRange: (id: string, hint: string | null) =>
			anchors ? anchors.rangeOf(id, hint) : { blockId: hint, offset: 0, length: 0 },
		edits,
		get pendingInsert() {
			return pendingInsert;
		},
		setPendingInsert: (next: InsertAnchor | null) => {
			pendingInsert = next;
		},
		review,
		activeTrigger: () => activeTriggerEntry()?.[1] ?? null,
		snapshot,
		documentData: sliceReaders.documentData,
		dirtyPatch,
		get focused() {
			return focused;
		},
		layout,
		subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
		setFocused: (next) => {
			if (focused === next) return;
			focused = next;
			notify('doc');
		},
		markAccessDirty: () => {
			lastAccess = effectiveAccess();
			comments?.setAccess(commentAccess());
			notify('doc', 'documentData', 'comments', 'review');
		},
		markSelectionDirty: () => notify('selection', 'table', 'link'),
		destroy: () => {
			for (const off of offs.splice(0)) off();
			listeners.clear();
			dirty.clear();
			offHighlights?.();
			comments?.destroy();
			blockMenu.destroy();
			slash.destroy();
			toolbar.destroy();
		}
	};
};
