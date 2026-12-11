import { nextId, runLen } from '../core/local.js';
import { blocksInRange, isCollapsed, orderedRange } from '../core/selection.js';
import type { BlockId, Editor, Plugin, Selection } from '../core/types.js';

export const COMMENT_MARK = 'comment';

export type CommentAuthor = {
	readonly id: string;
	readonly name: string;
	readonly color?: string;
};

export type CommentMessage = {
	readonly id: string;
	readonly author: CommentAuthor;
	readonly body: string;
	readonly createdAt: number;
};

export type CommentThread = {
	readonly id: string;
	readonly blockId: BlockId;
	readonly quote: string;
	readonly author: CommentAuthor;
	readonly resolved: boolean;
	readonly createdAt: number;
	readonly comments: readonly CommentMessage[];
};

export type CommentsState = {
	readonly threads: readonly CommentThread[];
	readonly activeThreadId: string | null;
};

export type CommentsControllerOptions = {
	user?: CommentAuthor;
	initialThreads?: readonly CommentThread[];
	onCreate?: (thread: CommentThread) => void;
	onReply?: (thread: CommentThread, message: CommentMessage) => void;
	onResolve?: (thread: CommentThread, resolved: boolean) => void;
	onDelete?: (threadId: string, thread: CommentThread) => void;
};

export type CommentsController = {
	readonly activeThreadId: string | null;
	readonly state: CommentsState;
	addThread(
		body: string,
		opts?: { id?: string; author?: CommentAuthor; selection?: Selection }
	): CommentThread | null;
	reply(threadId: string, body: string, author?: CommentAuthor): CommentMessage | null;
	resolve(threadId: string, resolved?: boolean): boolean;
	removeThread(threadId: string): boolean;
	selectThread(threadId: string | null): void;
	threads(): readonly CommentThread[];
	getThread(threadId: string): CommentThread | undefined;
	subscribe(fn: (state: CommentsState) => void): () => void;
	destroy(): void;
};

const COMMENT_PREFIX = `${COMMENT_MARK}:`;

/** Parse a `comment` mark value (string id list) or a `Marks` record (`comment:<id>` keys) into unique thread IDs. */
export const parseCommentIds = (value: unknown): string[] => {
	const out = new Set<string>();
	const push = (raw: string) => {
		for (const part of raw.split(',')) {
			const id = part.trim();
			if (id) out.add(id);
		}
	};
	if (typeof value === 'string') push(value);
	else if (value && typeof value === 'object') {
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (!v) continue;
			if (k === COMMENT_MARK && typeof v === 'string') push(v);
			else if (k.startsWith(COMMENT_PREFIX))
				out.add(typeof v === 'string' ? v : k.slice(COMMENT_PREFIX.length));
		}
	}
	return [...out].filter(Boolean);
};

/**
 * Comments plugin: registers the `comment` mark rendering
 * `<mark class="v9-comment" data-comment-id="...">`, storing each thread under its own
 * CRDT-safe mark key `comment:<id>` so concurrent overlapping comments never overwrite each other.
 */
export const commentsPlugin = (): Plugin => () => ({
	marks: {
		[COMMENT_MARK]: {
			tag: 'mark',
			class: 'v9-comment',
			attrs: (value) => {
				const ids = parseCommentIds(value);
				return ids.length ? { 'data-comment-id': ids.join(',') } : {};
			}
		}
	}
});

/** Headless comments controller (0 KB Svelte) with pluggable persistence callbacks. */
export const createCommentsController = (
	editor: Editor,
	opts: CommentsControllerOptions = {}
): CommentsController => {
	const defaultUser = opts.user ?? { id: 'anonymous', name: '' };
	const store = new Map<string, CommentThread>(opts.initialThreads?.map((t) => [t.id, t]));
	let activeThreadId: string | null = null;
	const listeners = new Set<(state: CommentsState) => void>();

	const listThreads = (): readonly CommentThread[] => [...store.values()];
	const snapshot = (): CommentsState => ({ threads: listThreads(), activeThreadId });
	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};
	const mkMsg = (author: CommentAuthor, body: string, createdAt = Date.now()): CommentMessage => ({
		id: nextId('cm'),
		author,
		body,
		createdAt
	});

	const addThread = (
		body: string,
		threadOpts?: { id?: string; author?: CommentAuthor; selection?: Selection }
	): CommentThread | null => {
		if (editor.readonly) return null;
		const sel = threadOpts?.selection ?? editor.selection;
		if (sel?.kind !== 'range' || isCollapsed(sel)) return null;
		const r = orderedRange(editor.doc, sel);
		const spanned = r ? blocksInRange(editor.doc, r.start, r.end) : [];
		if (!r || !spanned.length) return null;

		const slices: [BlockId, number, number][] = [];
		const quoteParts: string[] = [];
		for (const id of spanned) {
			const text = editor.doc.textOf(id);
			const from = id === r.start.block ? r.start.offset : 0;
			const to = id === r.end.block ? r.end.offset : text.length;
			if (to > from) (slices.push([id, from, to - from]), quoteParts.push(text.slice(from, to)));
		}
		const quote = quoteParts.join('\n');
		if (!quote) return null;

		const threadId = threadOpts?.id ?? nextId('c');
		const author = threadOpts?.author ?? defaultUser;
		const markKey = `${COMMENT_PREFIX}${threadId}`;
		const applied = editor.transact((tx) => {
			for (const [id, from, len] of slices) tx.format(id, from, len, { [markKey]: threadId });
			return true;
		}, 'comments');
		if (!applied) return null;

		const now = Date.now();
		const thread: CommentThread = {
			id: threadId,
			blockId: r.start.block,
			quote,
			author,
			resolved: false,
			createdAt: now,
			comments: [mkMsg(author, body, now)]
		};
		store.set(threadId, thread);
		activeThreadId = threadId;
		opts.onCreate?.(thread);
		emit();
		return thread;
	};

	const reply = (
		threadId: string,
		body: string,
		author: CommentAuthor = defaultUser
	): CommentMessage | null => {
		const existing = store.get(threadId);
		if (!existing) return null;
		const message = mkMsg(author, body);
		const updated: CommentThread = { ...existing, comments: [...existing.comments, message] };
		store.set(threadId, updated);
		opts.onReply?.(updated, message);
		emit();
		return message;
	};

	const resolve = (threadId: string, resolved = true): boolean => {
		const existing = store.get(threadId);
		if (!existing) return false;
		if (existing.resolved === resolved) return true;
		const updated: CommentThread = { ...existing, resolved };
		store.set(threadId, updated);
		opts.onResolve?.(updated, resolved);
		emit();
		return true;
	};

	const removeThread = (threadId: string): boolean => {
		const existing = store.get(threadId);
		let clearedMark = false;
		const markKey = `${COMMENT_PREFIX}${threadId}`;
		if (!editor.readonly) {
			editor.transact((tx) => {
				for (const blockId of tx.doc.order()) {
					const blk = tx.doc.block(blockId);
					if (!blk) continue;
					let pos = 0;
					for (const run of blk.runs) {
						const len = runLen(run);
						if (!('atom' in run)) {
							if (run.marks?.[markKey]) {
								tx.format(blockId, pos, len, { [markKey]: null });
								clearedMark = true;
							}
							const legacy = parseCommentIds(run.marks?.[COMMENT_MARK]);
							if (legacy.includes(threadId)) {
								const kept = legacy.filter((id) => id !== threadId);
								tx.format(blockId, pos, len, {
									[COMMENT_MARK]: kept.length ? kept.join(',') : null
								});
								clearedMark = true;
							}
						}
						pos += len;
					}
				}
			}, 'comments');
		}

		if (!existing && !clearedMark) return false;
		if (existing) store.delete(threadId);
		if (activeThreadId === threadId) activeThreadId = null;
		if (existing) opts.onDelete?.(threadId, existing);
		emit();
		return true;
	};

	return {
		get activeThreadId() {
			return activeThreadId;
		},
		get state() {
			return snapshot();
		},
		addThread,
		reply,
		resolve,
		removeThread,
		selectThread: (threadId) => {
			if (activeThreadId === threadId) return;
			activeThreadId = threadId;
			emit();
		},
		threads: listThreads,
		getThread: (threadId) => store.get(threadId),
		subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
		destroy: () => listeners.clear()
	};
};
