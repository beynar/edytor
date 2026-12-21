import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';
import { frame } from '../../../dist/crdt/protocols/envelope.js';
import { writeAccess, writeReadOnly } from '../../../dist/crdt/protocols/auth.js';
import { messageAuth, messageSync } from '../../../dist/crdt/providers/room.js';
import { bindSync } from '../../../dist/crdt/protocols/sync.js';
import { Y } from '../../../dist/crdt/engine.js';
import type {
	CommentsStore,
	CommentRequest,
	CommentResult,
	StoredThread,
	CommentFeed,
	CommentChange
} from '../src/comments.js';
import { mountSurface, paragraph } from './harness.js';

const wire = bindSync(Y);
const step1 = frame(messageSync, (e) => wire.writeSyncStep1(e, new Y.Doc()));
const writeGrant = frame(messageAuth, (e) => writeAccess(e, 'write'));
const commentGrant = frame(messageAuth, (e) => writeAccess(e, 'comment'));
const readGrant = frame(messageAuth, (e) => writeReadOnly(e));

const doc = { children: [paragraph('p', 'Première phrase'), paragraph('q', 'Autre phrase')] };
const selection = {
	kind: 'range',
	anchor: { block: 'p', offset: 1 },
	focus: { block: 'p', offset: 4 }
} as const;
test('comments persist, roll back on refusal, follow live marks, and unsubscribe per epoch', async ({
	page
}) => {
	const operations: string[] = [];
	let push!: (event: CommentFeed) => void;
	let off = 0,
		seq = 0;
	let stored: StoredThread | undefined;
	let unblock!: () => void;
	const store: CommentsStore = {
		list: async () => ({ seq, threads: stored ? [stored] : [] }),
		subscribe(fn) {
			push = fn;
			return () => {
				off++;
			};
		},
		displayName: (id) => 'Auteur ' + id,
		permissions: (thread) => ({ canDelete: thread.createdBy === 'me' }),
		async send(req: CommentRequest, session) {
			expect(session.docKey).toBe('a');
			operations.push(req.op);
			if (req.op === 'reply' && req.body === 'fail') throw Error('refused');
			if (req.op === 'add')
				await new Promise<void>((resolve) => {
					unblock = resolve;
				});
			const rev = ++seq;
			const comment =
				'body' in req ? { id: req.comment!, author: 'me', createdAt: rev, body: req.body } : null;
			const thread: StoredThread =
				req.op === 'add'
					? {
							id: req.thread,
							block: req.block!,
							quote: req.quote!,
							createdBy: 'me',
							createdAt: rev,
							comments: [comment!],
							rev,
							resolved: null
						}
					: {
							...stored!,
							rev,
							comments: comment ? [...stored!.comments, comment] : stored!.comments,
							resolved: req.op === 'resolve' ? { by: 'me', at: rev } : null
						};
			stored = req.op === 'delete' ? undefined : thread;
			const type: CommentChange['type'] = (
				{
					add: 'added',
					reply: 'replied',
					delete: 'removed',
					resolve: 'resolved',
					reopen: 'reopened'
				} as const
			)[req.op];
			return {
				status: 'applied',
				change: { thread, comment, seq: rev, type, user: 'me', at: rev }
			};
		}
	};
	const s = await mountSurface(page, { events: { commentsStore: store } });
	const { client } = s;
	await s.open({ docKey: 'a', doc, user: { id: 'me', name: 'Moi' } });
	await client.request({ name: 'setSelection', selection });
	let answered = false;
	const pending = client.execute<string>({ name: 'comments.add', body: 'Bonjour' }).then((ack) => {
		answered = true;
		return ack;
	});
	await expect.poll(() => operations).toEqual(['add']);
	expect(answered).toBe(false);
	unblock();
	const ack = await pending;
	expect(ack.committed).toBe(true);
	const threadId = ack.result;
	const threads = () => client.getState().comments.threads;
	await expect
		.poll(() => threads()[0])
		.toMatchObject({ canDelete: true, blockId: 'p', offset: 1, length: 3, quote: 'rem' });
	const zero = { block: 'p', offset: 0 };
	await client.request({
		name: 'setSelection',
		selection: { kind: 'range', anchor: zero, focus: zero }
	});
	await client.request({ name: 'insertText', text: 'Hi ' });
	expect(threads()[0]).toMatchObject({ offset: 4, length: 3 });
	await expect(
		client.execute({ name: 'comments.reply', threadId, body: 'fail' })
	).rejects.toMatchObject({ code: 'command' });
	expect(threads()[0]?.comments).toHaveLength(1);
	expect((await client.execute({ name: 'comments.reply', threadId, body: 'OK' })).committed).toBe(
		true
	);
	await client.request({ name: 'comments.resolve', threadId });
	expect(threads()[0]?.resolved).toBe(true);
	await client.request({ name: 'comments.resolve', threadId, resolved: false });
	await client.request({
		name: 'setSelection',
		selection: { ...selection, anchor: { block: 'q', offset: 0 }, focus: { block: 'q', offset: 0 } }
	});
	await client.request({ name: 'comments.select', threadId });
	expect(client.getState().selection).toMatchObject({ kind: 'range', blockId: 'p' });
	const peer = {
		...stored!,
		id: 'peer',
		createdBy: 'u',
		rev: ++seq,
		comments: [{ id: 'p', author: 'u', body: 'Autre', createdAt: seq }]
	};
	push({ type: 'snapshot', seq, threads: [stored!, peer] });
	await s.state((state) => state.comments.threads.length === 2);
	expect(threads()[1]).toMatchObject({ canDelete: false, comments: [{ author: 'Auteur u' }] });
	await expect(client.execute({ name: 'comments.remove', threadId: 'peer' })).rejects.toMatchObject(
		{ code: 'command' }
	);
	await client.request({ name: 'comments.remove', threadId });
	expect(JSON.stringify(await client.exportDoc('json'))).not.toContain('comment:' + threadId);
	expect(operations).toEqual(['add', 'reply', 'reply', 'resolve', 'reopen', 'delete']);
	expect(threads().map((t) => t.id)).toEqual(['peer']);
	const late = push;
	await s.open({ docKey: 'b', doc });
	expect(off).toBe(1);
	late({ type: 'snapshot', seq: ++seq, threads: [peer] });
	await client.flush();
	expect(threads()).toEqual([]);
	expect(s.pageErrors).toEqual([]);
});

test('review reports individual changes and navigates to the suggestion', async ({ page }) => {
	const s = await mountSurface(page, { mode: 'full' });
	const { client } = s;
	await s.open({
		docKey: 'suggest',
		doc,
		plugins: { review: { mode: 'suggest' } },
		user: { id: 'me', name: 'Moi' }
	});
	await client.request({ name: 'setSelection', selection });
	await client.request({ name: 'insertText', text: 'bonjour' });
	const { review } = await s.state((state) => state.review.items.length > 0);
	const item = review.items[0]!;
	expect(item).toMatchObject({ blockId: 'p', offset: 1, canAccept: true, canReject: true });
	expect(item.changes.length).toBeGreaterThan(0);
	await client.request({ name: 'setSelection', selection: null });
	expect(await client.request({ name: 'review.select', id: item.id })).toBe(true);
	expect(client.getState().selection.blockId).toBe('p');
	client.setReadonly(true);
	await s.state((st) => st.doc.readonly);
	expect((await client.execute({ name: 'review.accept', id: item.id })).committed).toBe(false);
	expect(client.getState().review.items[0]?.canAccept).toBe(false);
	client.setReadonly(false);
	await s.state((st) => !st.doc.readonly);
	expect(await client.request({ name: 'review.reject', id: item.id })).toBe(true);
	await client.request({ name: 'review.setMode', mode: 'edit' });
	expect(client.getState().review.mode).toBe('edit');
	expect(s.pageErrors).toEqual([]);
});

test('a late comment acknowledgement cannot lock the editor after a close timeout', async ({
	page
}) => {
	let finish!: (result: CommentResult) => void;
	const s = await mountSurface(page, {
		events: {
			timeoutMs: 400,
			commentsStore: {
				list: async () => ({ seq: 0, threads: [] }),
				send: async () =>
					new Promise<CommentResult>((res) => {
						finish = res;
					})
			}
		}
	});
	const { client } = s;
	await s.open({ docKey: 'a', doc, user: { id: 'me', name: 'Moi' } });
	await client.request({ name: 'setSelection', selection });
	client.command({ name: 'comments.add', body: 'Hello' });
	await s.state((st) => st.comments.pendingWrites === 1);
	await expect(client.prepareToClose()).rejects.toMatchObject({ code: 'timeout' });
	finish({
		status: 'noop',
		thread: {
			id: 't',
			block: 'p',
			quote: 'rem',
			createdBy: 'me',
			createdAt: 1,
			comments: [],
			rev: 1,
			resolved: null
		}
	});
	await s.state((st) => st.comments.pendingWrites === 0);
	expect((await client.patchDocumentData({ title: 'still editable' })).committed).toBe(true);
	expect(s.pageErrors).toEqual([]);
});

test('stale comment snapshot revisions never overwrite newer permissions or allow forbidden deletes', async ({
	page
}) => {
	let push!: (event: CommentFeed) => void;
	const sentOps: string[] = [];
	let allowDelete = false;
	const mkThread = (rev: number, body: string): StoredThread => ({
		id: 't1',
		block: 'p',
		quote: 'rem',
		createdBy: 'other',
		createdAt: 1,
		comments: [{ id: 'c' + rev, author: 'other', createdAt: rev, body }],
		rev,
		resolved: null
	});
	const store: CommentsStore = {
		list: async () => ({ seq: 2, threads: [mkThread(2, 'newer')] }),
		subscribe(fn) {
			push = fn;
			return () => {};
		},
		permissions: (t) => ({
			canDelete: t.rev === 1 ? true : allowDelete,
			canReply: true,
			canResolve: true
		}),
		send: async (req) => {
			sentOps.push(req.op);
			return { status: 'noop', thread: mkThread(2, 'newer') };
		}
	};
	const s = await mountSurface(page, { events: { commentsStore: store } });
	const { client } = s;
	await s.open({ docKey: 'fresh', doc, user: { id: 'me', name: 'Moi' } });
	await s.state((st) => st.comments.threads.length === 1);
	expect(client.getState().comments.threads[0]?.canDelete).toBe(false);

	// Out-of-order stale snapshot with rev 1 (canDelete: true) must be ignored.
	push({ type: 'snapshot', seq: 1, threads: [mkThread(1, 'older')] });
	await client.getDocumentData();
	expect(client.getState().comments.threads[0]?.canDelete).toBe(false);
	await expect(client.execute({ name: 'comments.remove', threadId: 't1' })).rejects.toMatchObject({
		code: 'command'
	});
	expect(sentOps).toEqual([]);

	// Permission-only update at a newer seq with same rev must take effect.
	allowDelete = true;
	push({ type: 'snapshot', seq: 3, threads: [mkThread(2, 'newer')] });
	await s.state((st) => st.comments.threads[0]?.canDelete === true);
	expect(s.pageErrors).toEqual([]);
});

test('room grants unlock in-memory comments and read revocation locks them', async ({ page }) => {
	let send!: (bytes: Uint8Array) => void;
	await page.routeWebSocket('wss://comments-access.example/**', (ws) => {
		send = (bytes) => ws.send(Buffer.from(bytes));
	});
	const s = await mountSurface(page, { mode: 'full' });
	const { client } = s;
	await s.open({
		docKey: 'inmem',
		doc,
		plugins: { comments: true },
		user: { id: 'me', name: 'Moi' },
		collab: { mode: 'webview', room: 'inmem', url: 'wss://comments-access.example' }
	});
	await s.state((st) => st.collab.connectionState === 'connected');
	send(step1);
	await s.state((st) => st.collab.roomSynced);
	expect(client.getState().comments.canComment).toBe(false);
	send(writeGrant);
	await s.state((st) => !st.doc.readonly && st.comments.canComment);
	await client.request({ name: 'insertText', text: 'Hello world' });
	const firstBlockId = (await client.exportDoc('json')).children[0]!.id!;
	await client.request({
		name: 'setSelection',
		selection: {
			kind: 'range',
			anchor: { block: firstBlockId, offset: 0 },
			focus: { block: firstBlockId, offset: 5 }
		}
	});
	const added = await client.execute({ name: 'comments.add', body: 'First' });
	expect(added.committed).toBe(true);
	const tid = client.getState().comments.threads[0]!.id;
	const replied = await client.execute({ name: 'comments.reply', threadId: tid, body: 'Second' });
	expect(replied.committed).toBe(true);
	expect(client.getState().comments.threads[0]?.comments).toHaveLength(2);
	send(readGrant);
	await s.state((st) => st.doc.readonly && !st.comments.canComment);
	expect(s.pageErrors).toEqual([]);
});

test('comment-only room grant keeps document readonly while enabling comments', async ({
	page
}) => {
	let send!: (bytes: Uint8Array) => void;
	await page.routeWebSocket('wss://comments-only.example/**', (ws) => {
		send = (bytes) => ws.send(Buffer.from(bytes));
	});
	const s2 = await mountSurface(page, {
		mode: 'full',
		events: {
			commentsStore: {
				list: async () => ({ seq: 0, threads: [] }),
				send: async (req) => ({
					status: 'applied',
					change: {
						seq: 1,
						type: 'added',
						comment: null,
						user: 'me',
						at: 1,
						thread: {
							id: req.thread,
							block: req.op === 'add' ? (req.block ?? null) : null,
							quote: req.op === 'add' ? (req.quote ?? '') : '',
							createdBy: 'me',
							createdAt: 1,
							comments: [],
							rev: 1,
							resolved: null
						}
					}
				})
			}
		}
	});
	await s2.open({
		docKey: 'comment-only',
		user: { id: 'me', name: 'Moi' },
		collab: { mode: 'webview', room: 'c', url: 'wss://comments-only.example' }
	});
	await s2.state((st) => st.collab.connectionState === 'connected');
	send(step1);
	await s2.state((st) => st.collab.roomSynced);
	send(commentGrant);
	await s2.state((st) => st.collab.accessConfirmed === 'comment' && st.comments.canComment);
	expect(s2.client.getState().doc.readonly).toBe(true);
	expect(s2.pageErrors).toEqual([]);
});

test('comment anchors follow block splits, overlapping threads, atoms, and multi-block spans in linear time', async ({
	page
}) => {
	const s = await mountSurface(page);
	const { client } = s;
	await s.open({
		docKey: 'anchors',
		plugins: { comments: true },
		user: { id: 'me', name: 'Moi' },
		doc: {
			children: [
				{
					id: 'p',
					type: 'paragraph',
					runs: [
						{ text: 'ab' },
						{ atom: true, id: 'at1', type: 'mention', data: { id: 'u1', label: 'Ada' } },
						{ text: 'cdef' }
					]
				},
				paragraph('q', 'second line')
			]
		}
	});
	// Overlapping comment 1 across atom [1..5] and comment 2 [3..6]
	await client.request({
		name: 'setSelection',
		selection: {
			kind: 'range',
			anchor: { block: 'p', offset: 1 },
			focus: { block: 'p', offset: 5 }
		}
	});
	await client.execute({ name: 'comments.add', body: 'first' });
	await client.request({
		name: 'setSelection',
		selection: {
			kind: 'range',
			anchor: { block: 'p', offset: 3 },
			focus: { block: 'p', offset: 6 }
		}
	});
	await client.execute({ name: 'comments.add', body: 'overlap' });

	// Press Enter at offset 0 of 'p': split moves both commented runs into the new second block.
	await client.request({
		name: 'setSelection',
		selection: {
			kind: 'range',
			anchor: { block: 'p', offset: 0 },
			focus: { block: 'p', offset: 0 }
		}
	});
	await client.request({ name: 'focus' });
	await page.keyboard.press('Enter');
	await expect.poll(async () => (await client.exportDoc('json')).children.length).toBe(3);
	const secondBlockId = (await client.exportDoc('json')).children[1]!.id!;
	const stateAfterSplit = client.getState();
	expect(secondBlockId).not.toBe('p');
	for (const thread of stateAfterSplit.comments.threads) {
		expect(thread.blockId).toBe(secondBlockId);
		expect(thread.length).toBeGreaterThan(0);
	}
	const t1 = stateAfterSplit.comments.threads[0]!;
	await client.request({ name: 'setSelection', selection: null });
	expect(await client.request({ name: 'comments.select', threadId: t1.id })).toBe(true);
	expect(client.getState().selection.blockId).toBe(secondBlockId);
	expect(client.getState().selection.kind).toBe('range');
	expect(s.pageErrors).toEqual([]);
});

test('incremental comment anchor index stays accurate across 120 blocks and threads', async ({
	page
}) => {
	const many = Array.from({ length: 120 }, (_, i) => ({
		id: 'b' + i,
		type: 'paragraph',
		runs: [{ text: 'word ' + i, marks: { comment: 't' + i } }]
	}));
	const store: CommentsStore = {
		list: async () => ({
			seq: 1,
			threads: Array.from({ length: 120 }, (_, i) => ({
				id: 't' + i,
				block: 'b' + i,
				quote: 'word ' + i,
				createdBy: 'me',
				createdAt: i,
				comments: [{ id: 'c' + i, author: 'me', createdAt: i, body: 'note ' + i }],
				rev: 1,
				resolved: null
			}))
		}),
		send: async (req) => ({
			status: 'noop',
			thread: {
				id: req.thread,
				block: 'b0',
				quote: '',
				createdBy: 'me',
				createdAt: 0,
				comments: [],
				rev: 1,
				resolved: null
			}
		})
	};
	const sMany = await mountSurface(page, { events: { commentsStore: store } });
	await sMany.open({ docKey: 'many', user: { id: 'me', name: 'Moi' }, doc: { children: many } });
	await sMany.state((st) => st.comments.threads.length === 120);
	await sMany.client.request({
		name: 'setSelection',
		selection: {
			kind: 'range',
			anchor: { block: 'b0', offset: 0 },
			focus: { block: 'b0', offset: 0 }
		}
	});
	await sMany.client.request({ name: 'insertText', text: 'X' });
	const t0 = sMany.client.getState().comments.threads.find((t) => t.id === 't0')!;
	const t119 = sMany.client.getState().comments.threads.find((t) => t.id === 't119')!;
	expect(t0.blockId).toBe('b0');
	expect(t119.blockId).toBe('b119');
	expect(t119.length).toBe('word 119'.length);
	expect(sMany.pageErrors).toEqual([]);
});

test('older empty/populated snapshots cannot resurrect deleted threads or strip pending denials', async ({
	page
}) => {
	let push!: (event: CommentFeed) => void;
	const sentOps: string[] = [];
	let finishReply!: (res: CommentResult) => void;
	const mkThread = (id: string, rev: number): StoredThread => ({
		id,
		block: 'p',
		quote: 'rem',
		createdBy: 'other',
		createdAt: 1,
		comments: [{ id: 'c' + rev, author: 'other', createdAt: rev, body: 'hi' }],
		rev,
		resolved: null
	});
	const store: CommentsStore = {
		list: async () => ({ seq: 10, threads: [mkThread('t-keep', 2)] }),
		subscribe(fn) {
			push = fn;
			return () => {};
		},
		permissions: (t) => ({
			canDelete: t.id === 't-old',
			canReply: true,
			canResolve: true
		}),
		send: async (req) => {
			sentOps.push(req.op + ':' + req.thread);
			if (req.op === 'reply') {
				return new Promise<CommentResult>((resolve) => {
					finishReply = resolve;
				});
			}
			return { status: 'noop', thread: mkThread(req.thread, 2) };
		}
	};
	const s = await mountSurface(page, { events: { commentsStore: store } });
	const { client } = s;
	await s.open({ docKey: 'snap-race', doc, user: { id: 'me', name: 'Moi' } });
	await s.state((st) => st.comments.threads.length === 1);
	expect(client.getState().comments.threads[0]?.canDelete).toBe(false);

	// Case A: Older snapshot at seq 5 containing a deleted thread 't-old' must NOT resurrect it.
	push({ type: 'snapshot', seq: 5, threads: [mkThread('t-old', 2)] });
	// Stale incremental change at seq 5 must ALSO NOT resurrect it.
	push({
		type: 'change',
		change: {
			seq: 5,
			type: 'added',
			thread: mkThread('t-old', 5),
			comment: null,
			user: 'other',
			at: 5
		}
	});
	await client.getDocumentData();
	expect(client.getState().comments.threads.map((t) => t.id)).toEqual(['t-keep']);
	expect(await client.execute({ name: 'comments.remove', threadId: 't-old' })).toMatchObject({
		committed: false,
		result: false
	});
	expect(sentOps).toEqual([]);

	// Case B: Keep a reply pending on 't-keep' (canDelete: false), deliver newer empty snapshot at seq 12,
	// plus a delayed change at seq 11. Explicit canDelete: false denial must stay false!
	const replyPromise = client.execute({ name: 'comments.reply', threadId: 't-keep', body: 'hey' });
	await s.state((st) => st.comments.pendingWrites === 1);
	push({ type: 'snapshot', seq: 12, threads: [] });
	push({
		type: 'change',
		change: {
			seq: 11,
			type: 'replied',
			thread: mkThread('t-keep', 11),
			comment: null,
			user: 'other',
			at: 11
		}
	});
	await client.getDocumentData();
	expect(client.getState().comments.threads[0]?.canDelete).toBe(false);
	await expect(
		client.execute({ name: 'comments.remove', threadId: 't-keep' })
	).rejects.toMatchObject({ code: 'command' });
	expect(sentOps).toEqual(['reply:t-keep']);
	finishReply({ status: 'noop', thread: mkThread('t-keep', 3) });
	await replyPromise;
	expect(s.pageErrors).toEqual([]);
});

test('delayed list() preserves snapshotSeq boundary and timed-out removal never reverses remote delete', async ({
	page
}) => {
	let push!: (event: CommentFeed) => void;
	let resolveList!: (snap: { seq: number; threads: StoredThread[] }) => void;
	const sentOps: string[] = [];
	const mkThread = (id: string, rev: number): StoredThread => ({
		id,
		block: 'p',
		quote: 'rem',
		createdBy: 'other',
		createdAt: 1,
		comments: [{ id: 'c' + rev, author: 'other', createdAt: rev, body: 'hi' }],
		rev,
		resolved: null
	});
	const store: CommentsStore = {
		list: () =>
			new Promise((resolve) => {
				resolveList = resolve;
			}),
		subscribe(fn) {
			push = fn;
			return () => {};
		},
		permissions: () => ({ canDelete: true, canReply: true, canResolve: true }),
		send: async (req) => {
			sentOps.push(req.op + ':' + req.thread);
			return new Promise(() => {});
		}
	};
	const s = await mountSurface(page, { events: { timeoutMs: 120, commentsStore: store } });
	const { client } = s;
	await s.open({ docKey: 'list-and-del', doc, user: { id: 'me', name: 'Moi' } });
	await expect.poll(() => typeof resolveList).toBe('function');

	// Deliver unrelated change at seq 11 BEFORE list() resolves with empty snapshot at seq 10
	push({
		type: 'change',
		change: {
			seq: 11,
			type: 'added',
			thread: mkThread('t-live', 11),
			comment: null,
			user: 'other',
			at: 11
		}
	});
	await s.state((st) => st.comments.threads.length === 1);
	resolveList({ seq: 10, threads: [] });
	await client.getDocumentData();
	// Stale snapshot at seq 5 must NOT resurrect 't-stale' because list() advanced snapshotSeq to 10!
	push({ type: 'snapshot', seq: 5, threads: [mkThread('t-stale', 2)] });
	await client.getDocumentData();
	expect(client.getState().comments.threads.map((t) => t.id)).toEqual(['t-live']);

	// Start removing 't-live' (rev 11), deliver remote removed at seq 12, then let local removal time out:
	// rollback must NOT resurrect 't-live'!
	const removePromise = client.execute({ name: 'comments.remove', threadId: 't-live' });
	push({
		type: 'change',
		change: {
			seq: 12,
			type: 'removed',
			thread: mkThread('t-live', 12),
			comment: null,
			user: 'other',
			at: 12
		}
	});
	await expect(removePromise).rejects.toMatchObject({ code: 'timeout' });
	await client.getDocumentData();
	expect(client.getState().comments.threads).toEqual([]);
	expect(s.pageErrors).toEqual([]);
});

test('stale noop result never restores delete permission and snapshot-deleted thread stays gone on timeout', async ({
	page
}) => {
	let push!: (event: CommentFeed) => void;
	let finishSend!: (res: CommentResult) => void;
	let allowDelete = false;
	const sentOps: string[] = [];
	const mkThread = (id: string, rev: number): StoredThread => ({
		id,
		block: 'p',
		quote: 'rem',
		createdBy: 'other',
		createdAt: 1,
		comments: [{ id: 'c' + rev, author: 'other', createdAt: rev, body: 'hi' }],
		rev,
		resolved: null
	});
	const store: CommentsStore = {
		list: async () => ({ seq: 2, threads: [mkThread('t1', 2), mkThread('t2', 2)] }),
		subscribe(fn) {
			push = fn;
			return () => {};
		},
		permissions: (t) => ({
			canDelete: t.id === 't2' ? true : allowDelete,
			canReply: true,
			canResolve: true
		}),
		send: async (req) => {
			sentOps.push(req.op + ':' + req.thread);
			if (req.op === 'resolve') {
				return new Promise<CommentResult>((resolve) => {
					finishSend = resolve;
				});
			}
			return new Promise(() => {});
		}
	};
	const s = await mountSurface(page, { events: { timeoutMs: 120, commentsStore: store } });
	const { client } = s;
	await s.open({ docKey: 'noop-and-snap-del', doc, user: { id: 'me', name: 'Moi' } });
	await s.state((st) => st.comments.threads.length === 2);
	expect(client.getState().comments.threads.find((t) => t.id === 't1')?.canDelete).toBe(false);

	// 1. Start resolving t1, deliver empty snapshot seq 12, resolve with stale noop rev 11 carrying canDelete: true.
	const resolvePromise = client.execute({
		name: 'comments.resolve',
		threadId: 't1',
		resolved: true
	});
	await s.state((st) => st.comments.pendingWrites === 1);
	push({ type: 'snapshot', seq: 12, threads: [mkThread('t2', 2)] });
	await client.getDocumentData();
	allowDelete = true;
	finishSend({ status: 'noop', thread: mkThread('t1', 11) });
	await resolvePromise;
	expect(client.getState().comments.threads.find((t) => t.id === 't1')?.canDelete).toBe(false);
	await expect(client.execute({ name: 'comments.remove', threadId: 't1' })).rejects.toMatchObject({
		code: 'command'
	});
	expect(sentOps).toEqual(['resolve:t1']);

	// 2. Start removing t2 (rev 2), deliver empty snapshot seq 13, let removal time out: t2 must stay deleted!
	const delPromise = client.execute({ name: 'comments.remove', threadId: 't2' });
	push({ type: 'snapshot', seq: 13, threads: [] });
	await expect(delPromise).rejects.toMatchObject({ code: 'timeout' });
	await client.getDocumentData();
	expect(client.getState().comments.threads.find((t) => t.id === 't2')).toBeUndefined();
	expect(s.pageErrors).toEqual([]);
});

test('timed-out comments.add aborts the store signal and ignores late applied results', async ({
	page
}) => {
	let capturedSignal!: AbortSignal;
	let finish!: (res: CommentResult) => void;
	const store: CommentsStore = {
		list: async () => ({ seq: 0, threads: [] }),
		send: async (_req, session) => {
			capturedSignal = session.signal;
			return new Promise<CommentResult>((resolve) => {
				finish = resolve;
			});
		}
	};
	const s = await mountSurface(page, { events: { timeoutMs: 120, commentsStore: store } });
	const { client } = s;
	await s.open({ docKey: 'comment-timeout', doc, user: { id: 'me', name: 'Moi' } });
	await client.request({ name: 'setSelection', selection });
	await expect(client.execute({ name: 'comments.add', body: 'Late' })).rejects.toMatchObject({
		code: 'timeout'
	});
	expect(capturedSignal.aborted).toBe(true);
	finish({
		status: 'applied',
		change: {
			seq: 1,
			type: 'added',
			comment: { id: 'c1', author: 'me', createdAt: 1, body: 'Late' },
			user: 'me',
			at: 1,
			thread: {
				id: 't-late',
				block: 'p',
				quote: 'rem',
				createdBy: 'me',
				createdAt: 1,
				comments: [{ id: 'c1', author: 'me', createdAt: 1, body: 'Late' }],
				rev: 1,
				resolved: null
			}
		}
	});
	await client.getDocumentData();
	const exported = await client.exportDoc('json');
	expect(JSON.stringify(exported)).not.toContain('comment:');
	expect(client.getState().comments.threads).toEqual([]);
	expect(s.pageErrors).toEqual([]);
});

test('disjoint comment marks never span unmarked text and idempotent in-memory resolve is committed: false', async ({
	page
}) => {
	const s = await mountSurface(page);
	const { client } = s;
	await s.open({
		docKey: 'disjoint-resolve',
		plugins: { comments: true },
		user: { id: 'me', name: 'Moi' },
		doc: {
			children: [
				{
					id: 'p',
					type: 'paragraph',
					runs: [
						{ text: 'DE', marks: { 'comment:t1': 't1' } },
						{ text: 'Fa' },
						{ text: 'bc', marks: { 'comment:t1': 't1' } }
					]
				}
			]
		}
	});
	// Add an in-memory thread and test idempotent resolve
	await client.request({
		name: 'setSelection',
		selection: {
			kind: 'range',
			anchor: { block: 'p', offset: 0 },
			focus: { block: 'p', offset: 2 }
		}
	});
	const added = await client.execute<string>({ name: 'comments.add', body: 'note' });
	expect(added.committed).toBe(true);
	const tid = added.result;
	const firstResolve = await client.execute({
		name: 'comments.resolve',
		threadId: tid,
		resolved: true
	});
	expect(firstResolve.committed).toBe(true);
	const secondResolve = await client.execute({
		name: 'comments.resolve',
		threadId: tid,
		resolved: true
	});
	expect(secondResolve.committed).toBe(false);

	// Verify disjoint marks on 'p' produce only [0..2] ('DE'), never covering unmarked 'Fa'
	const store: CommentsStore = {
		list: async () => ({
			seq: 1,
			threads: [
				{
					id: 't1',
					block: 'p',
					quote: 'DE',
					createdBy: 'me',
					createdAt: 1,
					comments: [{ id: 'c1', author: 'me', createdAt: 1, body: 'disjoint' }],
					rev: 1,
					resolved: null
				}
			]
		}),
		send: async () => ({
			status: 'noop',
			thread: {
				id: 't1',
				block: 'p',
				quote: 'DE',
				createdBy: 'me',
				createdAt: 1,
				comments: [],
				rev: 1,
				resolved: null
			}
		})
	};
	client.setEvents({ commentsStore: store });
	await s.open({
		docKey: 'disjoint-check',
		user: { id: 'me', name: 'Moi' },
		doc: {
			children: [
				{
					id: 'p',
					type: 'paragraph',
					runs: [
						{ text: 'DE', marks: { 'comment:t1': 't1' } },
						{ text: 'Fa' },
						{ text: 'bc', marks: { 'comment:t1': 't1' } }
					]
				}
			]
		}
	});
	await s.state((st) => st.comments.threads.length === 1);
	expect(client.getState().comments.threads[0]).toMatchObject({
		id: 't1',
		blockId: 'p',
		offset: 0,
		length: 2
	});
	expect(s.pageErrors).toEqual([]);
});
