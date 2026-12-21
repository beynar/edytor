import { isString } from '../utils/collections.js';
import { nextId, portsOf, runLen, str } from '../core/local.js';
import { blocksInRange, isCollapsed, orderedRange } from '../core/selection.js';
import type { Anchor, BlockId, Editor, Plugin, Selection, Tx } from '../core/types.js';
import type {
	CommentChange,
	CommentRequest,
	CommentSnapshot,
	CommentThread,
	ThreadComment
} from '../crdt/protocols/comments.js';
import type {
	CommentDocument,
	CommentFeed,
	CommentResult,
	CommentsClient
} from '../collaboration/comments/client.js';

export type { CommentThread, ThreadComment };

export type CommentsAccessLevel = 'write' | 'suggest' | 'comment' | 'read';

export const COMMENT_MARK = 'comment';

export type CommentAuthor = {
	readonly id: string;
	readonly name: string;
	readonly color?: string;
};

export type CommentsState = {
	readonly threads: readonly CommentThread[];
	readonly activeThreadId: string | null;
};

export type CommentsControllerOptions = {
	user?: CommentAuthor;
	initialThreads?: readonly CommentThread[];
	onCreate?: (thread: CommentThread) => void;
	onReply?: (thread: CommentThread, comment: ThreadComment) => void;
	onResolve?: (thread: CommentThread, resolved: boolean) => void;
	onDelete?: (threadId: string, thread: CommentThread) => void;
	client?: CommentsClient;
	/** Remove marks on acknowledged thread deletion for stores that do not edit the document. */
	clearRemovedMarks?: boolean;
	me?: CommentAuthor;
	displayName?: (userId: string) => string;
	access?: CommentsAccessLevel;
};

export type CommentsController = {
	readonly activeThreadId: string | null;
	readonly state: CommentsState;
	readonly canComment: boolean;
	setAccess(access: CommentsAccessLevel): void;
	authorOf(userId: string): CommentAuthor;
	addThread(
		body: string,
		opts?: { id?: string; author?: CommentAuthor; selection?: Selection }
	): CommentThread | null;
	reply(threadId: string, body: string, author?: CommentAuthor): ThreadComment | null;
	resolve(threadId: string, resolved?: boolean): boolean;
	removeThread(threadId: string): boolean;
	selectThread(threadId: string | null): void;
	threads(): readonly CommentThread[];
	getThread(threadId: string): CommentThread | undefined;
	subscribe(fn: (state: CommentsState) => void): () => void;
	destroy(): void;
};

const COMMENT_PREFIX = `${COMMENT_MARK}:`;

/** Parse a `comment` mark value (string id list, `{ id }` object) or a `Marks` record (`comment:<id>` keys) into unique thread IDs. */
export const parseCommentIds = (value: unknown): string[] => {
	const out = new Set<string>(),
		push = (v: unknown) => {
			for (const p of str(isString(v) ? v : (v as { id?: string })?.id).split(',')) {
				const id = p.trim();
				if (id) out.add(id);
			}
		};
	push(value);
	if (value && typeof value === 'object')
		for (const [k, v] of Object.entries(value))
			if (v)
				k === COMMENT_MARK ? push(v) : k.startsWith(COMMENT_PREFIX) && push(str(v) || k.slice(8));
	return [...out];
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

/** Headless comments controller (0 KB Svelte) with pluggable persistence callbacks and optional live CRDT client. */
export const createCommentsController = (
	editor: Editor,
	opts: CommentsControllerOptions = {}
): CommentsController => {
	const client = opts.client;
	const defaultUser = opts.me ?? opts.user ?? { id: 'anonymous', name: '' };
	const authorsById = new Map<string, CommentAuthor>();
	const rememberAuthor = (author?: CommentAuthor) => {
		if (author) authorsById.set(author.id, author);
	};
	rememberAuthor(opts.user);
	rememberAuthor(opts.me);
	const finite = (n: unknown, fallback = 0) => (Number.isFinite(n) ? (n as number) : fallback);
	const normalizeThread = (raw: unknown): CommentThread => {
		const t = (raw ?? {}) as Record<string, unknown>;
		const legacyAuthor =
			t.author && typeof t.author === 'object' ? (t.author as CommentAuthor) : undefined;
		if (legacyAuthor && isString(legacyAuthor.id)) rememberAuthor(legacyAuthor);
		const createdBy = isString(t.createdBy)
			? t.createdBy
			: isString(legacyAuthor?.id)
				? legacyAuthor.id
				: defaultUser.id;
		const createdAt = finite(t.createdAt);
		const resolved =
			t.resolved && typeof t.resolved === 'object'
				? { ...(t.resolved as { by: string; at: number }) }
				: t.resolved === true
					? { by: createdBy, at: createdAt }
					: null;
		const comments: ThreadComment[] = Array.isArray(t.comments)
			? t.comments.map((rawMsg) => {
					const m = (rawMsg ?? {}) as Record<string, unknown>;
					let author: string;
					if (m.author && typeof m.author === 'object') {
						const obj = m.author as CommentAuthor;
						if (isString(obj.id)) rememberAuthor(obj);
						author = String(obj.id ?? createdBy);
					} else {
						author = String(m.author ?? createdBy);
					}
					return {
						id: isString(m.id) ? m.id : nextId('cm'),
						author,
						body: str(m.body),
						createdAt: finite(m.createdAt, createdAt)
					};
				})
			: [];
		return {
			id: isString(t.id) ? t.id : nextId('c'),
			block:
				isString(t.block) || t.block === null ? t.block : isString(t.blockId) ? t.blockId : null,
			quote: str(t.quote),
			createdBy,
			createdAt,
			resolved,
			comments,
			rev: finite(t.rev)
		};
	};
	const initial = opts.initialThreads?.map(normalizeThread) ?? [];
	const store = new Map<string, CommentThread>(initial.map((t) => [t.id, t]));
	let localRev = initial.reduce((max, t) => Math.max(max, t.rev), 0);
	let activeThreadId: string | null = null;
	let access: CommentsAccessLevel =
		opts.access ?? (portsOf(editor).roomAccess as CommentsAccessLevel | undefined) ?? 'write';
	let destroyed = false;
	const listeners = new Set<(state: CommentsState) => void>();

	const canComment = (): boolean =>
		client ? access !== 'read' : !editor.readonly && access !== 'read';
	const listThreads = (): readonly CommentThread[] => [...store.values()];
	const snapshot = (): CommentsState => ({ threads: listThreads(), activeThreadId });
	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};
	const mkComment = (
		author: CommentAuthor,
		body: string,
		createdAt = Date.now()
	): ThreadComment => ({
		id: nextId('cm'),
		author: author.id,
		body,
		createdAt
	});

	// ── Live client state & protocol mapping ──────────────────────────────
	const revById = new Map<string, number>();
	const pending = new Map<string, number>();
	const removedIds = new Set<string>();
	let lastSeq = 0;
	let snapshotSeq = -1;

	const incPending = (id: string) => pending.set(id, (pending.get(id) ?? 0) + 1);
	const decPending = (id: string) => {
		const n = (pending.get(id) ?? 0) - 1;
		if (n > 0) pending.set(id, n);
		else pending.delete(id);
	};

	const authorOf = (userId: string): CommentAuthor => {
		const known = authorsById.get(userId);
		if (known) return known;
		if (opts.displayName) {
			const name = opts.displayName(userId);
			if (isString(name)) return { id: userId, name };
		}
		if (userId === defaultUser.id) return defaultUser;
		return { id: userId, name: userId };
	};

	const findAnchorInfo = (threadId: string): { blockId: BlockId; quote: string } | null => {
		const markKey = `${COMMENT_PREFIX}${threadId}`;
		let firstBlock: BlockId | null = null;
		const parts: string[] = [];
		for (const blockId of editor.doc.order()) {
			const blk = editor.doc.block(blockId);
			if (!blk) continue;
			let buf = '';
			for (const run of blk.runs) {
				if ('atom' in run) continue;
				if (run.marks?.[markKey] || parseCommentIds(run.marks?.[COMMENT_MARK]).includes(threadId)) {
					firstBlock ??= blockId;
					buf += run.text;
				}
			}
			if (buf) parts.push(buf);
		}
		return firstBlock ? { blockId: firstBlock, quote: parts.join('\n') } : null;
	};

	const mapThread = (pt: CommentThread): CommentThread => {
		const prev = store.get(pt.id);
		const anchor = findAnchorInfo(pt.id);
		return {
			id: pt.id,
			block: anchor?.blockId ?? pt.block ?? prev?.block ?? null,
			quote: anchor?.quote || pt.quote || prev?.quote || '',
			createdBy: pt.createdBy,
			createdAt: pt.createdAt,
			resolved: pt.resolved ? { ...pt.resolved } : null,
			comments: pt.comments.map((c) => ({ ...c })),
			rev: pt.rev
		};
	};

	const clearMarks = (threadId: string) => {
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

		return clearedMark;
	};
	const removeRemote = (id: string) => {
		removedIds.add(id);
		store.delete(id);
		if (activeThreadId === id) activeThreadId = null;
		if (opts.clearRemovedMarks && access === 'write') clearMarks(id);
	};

	const applyProtocolChange = (change: CommentChange): boolean => {
		const known = Math.max(revById.get(change.thread.id) ?? -1, snapshotSeq);
		if (change.seq <= known) return false;
		revById.set(change.thread.id, change.seq);
		lastSeq = Math.max(lastSeq, change.seq);
		if (change.type === 'removed') {
			removeRemote(change.thread.id);
		} else {
			removedIds.delete(change.thread.id);
			store.set(change.thread.id, mapThread(change.thread));
		}
		return true;
	};

	const applyProtocolSnapshot = (snap: CommentSnapshot): boolean => {
		if (snap.seq < snapshotSeq) return false;
		let changed = false;
		const seen = new Set<string>();
		for (const pt of snap.threads) {
			seen.add(pt.id);
			if (removedIds.has(pt.id) && pending.has(pt.id)) continue;
			if (pt.rev > (revById.get(pt.id) ?? -1)) {
				removedIds.delete(pt.id);
				revById.set(pt.id, pt.rev);
				store.set(pt.id, mapThread(pt));
				changed = true;
			}
		}
		for (const id of [...store.keys()]) {
			if (seen.has(id) || pending.has(id)) continue;
			const known = revById.get(id) ?? 0;
			if (known <= snap.seq) {
				removeRemote(id);
				revById.set(id, snap.seq);
				changed = true;
			}
		}
		for (const id of removedIds) {
			if (!seen.has(id) && (revById.get(id) ?? 0) <= snap.seq) revById.set(id, snap.seq);
		}
		lastSeq = Math.max(lastSeq, snap.seq);
		snapshotSeq = Math.max(snapshotSeq, snap.seq);
		return changed;
	};

	const applyResult = (res: CommentResult): boolean => {
		if (res.status === 'applied') return applyProtocolChange(res.change);
		const pt = res.thread;
		const floor = Math.max(revById.get(pt.id) ?? -1, snapshotSeq);
		if (pt.rev > floor) {
			revById.set(pt.id, pt.rev);
			lastSeq = Math.max(lastSeq, pt.rev);
			store.set(pt.id, mapThread(pt));
			return true;
		}
		return false;
	};

	const addThread = (
		body: string,
		threadOpts?: { id?: string; author?: CommentAuthor; selection?: Selection }
	): CommentThread | null => {
		if (!canComment()) return null;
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
		if (threadOpts?.author) rememberAuthor(threadOpts.author);
		const markKey = `${COMMENT_PREFIX}${threadId}`;
		const now = Date.now();
		const firstMsg = mkComment(author, body, now);
		const thread: CommentThread = {
			id: threadId,
			block: r.start.block,
			quote,
			createdBy: author.id,
			createdAt: now,
			resolved: null,
			comments: [firstMsg],
			rev: ++localRev
		};

		if (!client) {
			const applied = editor.transact((tx) => {
				for (const [id, from, len] of slices) tx.format(id, from, len, { [markKey]: threadId });
				return true;
			}, 'comments');
			if (!applied) return null;
			store.set(threadId, thread);
			activeThreadId = threadId;
			opts.onCreate?.(thread);
			emit();
			return thread;
		}

		// Store-first ordering: send to client first; room writes anchors in comment/suggest mode,
		// local view writes mark on commit in write mode.
		const prevActive = activeThreadId;
		const capturedAnchors: {
			block: BlockId;
			from: number;
			len: number;
			start: Anchor | null;
			end: Anchor | null;
		}[] = slices.map(([block, from, len]) => ({
			block,
			from,
			len,
			start: editor.backend.anchorAt({ block, offset: from }),
			end: editor.backend.anchorAt({ block, offset: from + len })
		}));
		const sendAnchors = access === 'comment' || access === 'suggest';
		const reqAnchors: { start: unknown; end: unknown }[] = [];
		if (sendAnchors) {
			for (const s of capturedAnchors) {
				if (reqAnchors.length >= 64) break;
				if (s.start && s.end && typeof s.start === 'object' && typeof s.end === 'object') {
					reqAnchors.push({ start: s.start, end: s.end });
				}
			}
		}

		removedIds.delete(threadId);
		store.set(threadId, thread);
		activeThreadId = threadId;
		incPending(threadId);
		opts.onCreate?.(thread);
		emit();

		const req: CommentRequest = {
			op: 'add',
			thread: threadId,
			body,
			quote,
			block: r.start.block,
			comment: firstMsg.id,
			...(reqAnchors.length ? { anchors: reqAnchors } : {})
		};
		const done = () => {
			decPending(threadId);
			const anchors = portsOf(editor.backend).anchors as Set<Anchor | null> | undefined;
			if (anchors)
				for (const { start, end } of capturedAnchors) {
					anchors.delete(start);
					anchors.delete(end);
				}
		};
		void client.send(req).then(
			(res) => {
				done();
				if (destroyed) return;
				if (
					!sendAnchors &&
					access === 'write' &&
					!editor.readonly &&
					!removedIds.has(threadId) &&
					res.status === 'applied'
				) {
					editor.transact((tx) => {
						for (const s of capturedAnchors) {
							const a = s.start ? editor.backend.resolveAnchor(s.start) : null;
							const b = s.end ? editor.backend.resolveAnchor(s.end) : null;
							if (a && b && a.block === b.block && b.offset > a.offset) {
								tx.format(a.block, a.offset, b.offset - a.offset, { [markKey]: threadId });
							} else if (!s.start && !s.end && tx.doc.block(s.block)) {
								tx.format(s.block, s.from, s.len, { [markKey]: threadId });
							}
						}
					}, 'comments');
				}
				if (applyResult(res)) emit();
			},
			() => {
				done();
				if (destroyed) return;
				if (!revById.has(threadId)) {
					store.delete(threadId);
					if (activeThreadId === threadId) activeThreadId = prevActive;
				}
				emit();
			}
		);
		return thread;
	};

	const reply = (threadId: string, body: string, author?: CommentAuthor): ThreadComment | null => {
		if (client && !canComment()) return null;
		const existing = store.get(threadId);
		if (!existing) return null;
		const resolvedAuthor = author ?? defaultUser;
		if (author) rememberAuthor(author);
		const message = mkComment(resolvedAuthor, body);
		const updated: CommentThread = {
			...existing,
			comments: [...existing.comments, message],
			rev: client ? existing.rev : ++localRev
		};
		store.set(threadId, updated);
		opts.onReply?.(updated, message);
		emit();

		if (client) {
			incPending(threadId);
			void client.send({ op: 'reply', thread: threadId, body, comment: message.id }).then(
				(res) => {
					decPending(threadId);
					if (destroyed) return;
					if (applyResult(res)) emit();
				},
				() => {
					decPending(threadId);
					if (destroyed) return;
					const cur = store.get(threadId);
					if (cur) {
						store.set(threadId, {
							...cur,
							comments: cur.comments.filter((m) => m.id !== message.id)
						});
					}
					emit();
				}
			);
		}
		return message;
	};

	const resolve = (threadId: string, resolved = true): boolean => {
		if (client && !canComment()) return false;
		const existing = store.get(threadId);
		if (!existing) return false;
		if (Boolean(existing.resolved) === resolved) return true;
		const nextResolved = resolved ? { by: defaultUser.id, at: Date.now() } : null;
		const updated: CommentThread = {
			...existing,
			resolved: nextResolved,
			rev: client ? existing.rev : ++localRev
		};
		store.set(threadId, updated);
		opts.onResolve?.(updated, resolved);
		emit();

		if (client) {
			incPending(threadId);
			void client.send({ op: resolved ? 'resolve' : 'reopen', thread: threadId }).then(
				(res) => {
					decPending(threadId);
					if (destroyed) return;
					if (applyResult(res)) emit();
				},
				() => {
					decPending(threadId);
					if (destroyed) return;
					const cur = store.get(threadId);
					if (cur && Boolean(cur.resolved) === resolved)
						store.set(threadId, { ...cur, resolved: existing.resolved });
					emit();
				}
			);
		}
		return true;
	};

	const removeThread = (threadId: string): boolean => {
		const existing = store.get(threadId);
		if (client) {
			if (!canComment() || !existing) return false;
			const prevActive = activeThreadId;
			const revBefore = revById.get(threadId) ?? -1;
			removedIds.add(threadId);
			store.delete(threadId);
			if (activeThreadId === threadId) activeThreadId = null;
			opts.onDelete?.(threadId, existing);
			emit();

			incPending(threadId);
			void client.send({ op: 'delete', thread: threadId }).then(
				(res) => {
					decPending(threadId);
					if (destroyed) return;
					if (applyResult(res)) emit();
				},
				() => {
					decPending(threadId);
					if (destroyed) return;
					if ((revById.get(threadId) ?? -1) > revBefore && removedIds.has(threadId)) {
						emit();
						return;
					}
					removedIds.delete(threadId);
					if (!store.has(threadId)) {
						store.set(threadId, existing);
						if (prevActive === threadId && activeThreadId === null) activeThreadId = threadId;
					}
					emit();
				}
			);
			return true;
		}

		const clearedMark = clearMarks(threadId);
		if (!existing && !clearedMark) return false;
		if (existing) store.delete(threadId);
		if (activeThreadId === threadId) activeThreadId = null;
		if (existing) opts.onDelete?.(threadId, existing);
		emit();
		return true;
	};

	let offSub: (() => void) | undefined;
	let detachDoc: (() => void) | void;
	if (client) {
		let activeTx: Tx | null = null;
		const commentDoc: CommentDocument = {
			order: () => editor.doc.order(),
			contentItems: (id) =>
				(editor.doc.block(id)?.runs ?? []).map((r) =>
					'atom' in r
						? { kind: 'inline' as const }
						: { kind: 'text' as const, text: r.text, ...(r.marks ? { marks: r.marks } : {}) }
				),
			formatRange: (block, offset, length, marks) => {
				if (activeTx) {
					activeTx.format(block, offset, length, marks);
					return true;
				}
				if (editor.readonly) return false;
				return editor.transact((tx) => {
					tx.format(block, offset, length, marks);
					return true;
				}, 'comments');
			},
			transact: <T>(fn: () => T): T => {
				if (editor.readonly) return fn();
				let result!: T;
				editor.transact((tx) => {
					const prev = activeTx;
					activeTx = tx;
					try {
						result = fn();
					} finally {
						activeTx = prev;
					}
				}, 'comments');
				return result;
			}
		};
		detachDoc = client.attach?.(commentDoc);
		offSub = client.subscribe?.((msg: CommentFeed) => {
			if (destroyed) return;
			const changed =
				msg.type === 'snapshot' ? applyProtocolSnapshot(msg) : applyProtocolChange(msg.change);
			if (changed) emit();
		});
		void client.list().then(
			(snap) => {
				if (destroyed) return;
				let changed = false;
				if (snap.seq >= lastSeq) {
					changed = applyProtocolSnapshot(snap);
				} else if (snap.seq > snapshotSeq) {
					for (const pt of snap.threads) {
						if (store.has(pt.id) || removedIds.has(pt.id)) continue;
						if (pt.rev > (revById.get(pt.id) ?? -1)) {
							revById.set(pt.id, pt.rev);
							store.set(pt.id, mapThread(pt));
							changed = true;
						}
					}
					lastSeq = Math.max(lastSeq, snap.seq);
					snapshotSeq = Math.max(snapshotSeq, snap.seq);
				}
				if (changed) emit();
			},
			() => {}
		);
	}

	const controller: CommentsController = {
		get activeThreadId() {
			return activeThreadId;
		},
		get state() {
			return snapshot();
		},
		get canComment() {
			return canComment();
		},
		setAccess: (next) => {
			if (access === next) return;
			access = next;
			emit();
		},
		authorOf,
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
		destroy: () => {
			destroyed = true;
			offSub?.();
			if (typeof detachDoc === 'function') detachDoc();
			if (portsOf(editor).comments === controller) delete portsOf(editor).comments;
			listeners.clear();
		}
	};

	portsOf(editor).comments = controller;

	return controller;
};
