import { env } from 'cloudflare:workers';
import { SELF, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRoom as Room } from '../../src/lib/cloudflare/index.js';
import { createCommentsClient } from '../../src/lib/collaboration/comments/client.js';
import { deleteBackward, insertText, splitBlock, toggleMark } from '../../src/lib/commands/text.js';
import { createEditor } from '../../src/lib/core/editor.js';
import { caret, point, rangeSelection } from '../../src/lib/core/selection.js';
import { createCrdtBackend } from '../../src/lib/crdt/v9/backend.js';
import { applyRoomAccess, connectSync, type RoomAccess } from '../../src/lib/crdt/v9/sync.js';
import {
	commentsPlugin,
	createCommentsController,
	parseCommentIds
} from '../../src/lib/plugins/comments.js';
import { getReviewController, reviewPlugin } from '../../src/lib/review/index.js';
import { ORIGIN, SelfWebSocket } from './client';
import type { CommentRoom } from './worker';

declare global {
	namespace Cloudflare {
		interface Env {
			ROOM: DurableObjectNamespace<Room>;
			COMMENTS: DurableObjectNamespace<CommentRoom>;
		}
	}
}

const peerWsUrl = (peer: string) => `wss://${peer}.test/rooms`;
const COMMENTS_HTTP_URL = `${ORIGIN}/comments`;

const inRoom = <T>(name: string, fn: (r: Room) => T) =>
	runInDurableObject(
		(name.startsWith('comments-')
			? env.COMMENTS.getByName(name)
			: env.ROOM.getByName(name)) as DurableObjectStub<Room>,
		(r: Room) => fn(r)
	);

const selfFetch: typeof fetch = (input, init) => SELF.fetch(input as string, init);

describe('v9.4 review & comments end-to-end with DocumentRoom (workerd)', () => {
	it('connectSync + applyRoomAccess + reviewPlugin end-to-end with DocumentRoom(access: "suggest")', async () => {
		const roomName = 'v9-review-e2e-suggest';

		// 1. Ada (write) seeds the room
		const adaBackend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
			}
		});
		const adaEditor = createEditor({
			backend: adaBackend,
			plugins: [
				reviewPlugin({
					backend: adaBackend,
					user: { id: 'ada', name: 'Ada', color: '#2563eb' },
					mode: 'edit'
				})
			]
		});
		const adaReview = getReviewController(adaEditor)!;
		let adaSynced = false;
		const adaSync = connectSync(adaBackend, {
			room: roomName,
			url: peerWsUrl('ada-e2e'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		const offAdaAccess = applyRoomAccess(adaEditor, adaSync);

		await vi.waitFor(() => expect(adaSynced).toBe(true));
		await vi.waitFor(async () => {
			const doc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(doc.children[0]?.runs).toEqual([{ text: 'The quick brown fox' }]);
		});

		// 2. Sam (suggest) connects with reviewPlugin starting in 'edit' — applyRoomAccess switches Sam to 'suggest'
		const samBackend = createCrdtBackend();
		const samEditor = createEditor({
			backend: samBackend,
			plugins: [
				reviewPlugin({
					backend: samBackend,
					user: { id: 'sam', name: 'Sam', color: '#16a34a' },
					mode: 'edit'
				})
			]
		});
		const samReview = getReviewController(samEditor)!;
		let samSynced = false;
		const samSync = connectSync(samBackend, {
			room: roomName,
			url: peerWsUrl('sam-e2e'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'sam', access: 'suggest', replica: String(samBackend.ydoc.clientID) },
			onSynced: () => {
				samSynced = true;
			}
		});
		const offSamAccess = applyRoomAccess(samEditor, samSync);

		await vi.waitFor(() => {
			expect(samSynced).toBe(true);
			expect(samSync.access).toBe('suggest');
			expect(samEditor.doc.textOf('p1')).toBe('The quick brown fox');
		});
		expect(samEditor.readonly).toBe(false);
		expect(samReview.mode).toBe('suggest');
		expect(samReview.suggesting).toBe(true);

		// 3. Sam proposes insertion, deletion, toggleMark format, proposeFormat, undo/redo, replacement + self-reject, and block split
		// 3.0. Single-suggestion self-reject (when no other suggestion exists yet, exercising fresh self-reject writer registration)
		const soloId = samReview.newSuggestion({ label: 'solo-draft' });
		samEditor.setSelection(caret('p1', 0));
		expect(insertText(samEditor, 'Draft: ')).toBe(true);
		samBackend.stopCapturing();
		await vi.waitFor(() => expect(adaReview.list().some((item) => item.id === soloId)).toBe(true));
		expect(samReview.reject(soloId)).toBe(true);
		expect(samReview.list()).toHaveLength(0);
		await vi.waitFor(() => expect(adaReview.list()).toHaveLength(0));
		expect(samEditor.doc.textOf('p1')).toBe('The quick brown fox');

		// 3a. Insertion ("very ")
		samEditor.setSelection(caret('p1', 4));
		expect(insertText(samEditor, 'very ')).toBe(true);
		samBackend.stopCapturing();
		expect(samEditor.doc.textOf('p1')).toBe('The very quick brown fox');

		// 3b. Deletion ("brown ")
		samEditor.setSelection(rangeSelection(point('p1', 15), point('p1', 21)));
		expect(deleteBackward(samEditor)).toBe(true);
		samBackend.stopCapturing();

		// 3c. Format proposal via toggleMark ("The" -> bold) + proposeFormat ("quick" -> italic)
		samEditor.setSelection(rangeSelection(point('p1', 0), point('p1', 3)));
		expect(toggleMark(samEditor, 'bold')).toBe(true);
		const italicFmtId = samReview.proposeFormat('p1', 9, 5, { italic: true });
		expect(italicFmtId).toBeTruthy();

		// Verify all 4 changes exist on Sam before undo/redo
		expect(samReview.changes().map((c) => c.kind)).toEqual([
			'format',
			'insert',
			'format',
			'delete'
		]);

		// 3d. Undo & redo across format, deletion, and insertion under minted writer
		expect(samEditor.undo()).toBe(true); // undoes italic proposeFormat
		expect(samReview.changes().some((c) => c.formatId === italicFmtId)).toBe(false);
		expect(samEditor.undo()).toBe(true); // undoes bold toggleMark
		expect(samReview.changes().filter((c) => c.kind === 'format')).toHaveLength(0);
		expect(samEditor.undo()).toBe(true); // undoes deletion
		expect(samReview.changes().filter((c) => c.kind === 'delete')).toHaveLength(0);

		expect(samEditor.redo()).toBe(true); // redoes deletion
		expect(samEditor.redo()).toBe(true); // redoes bold toggleMark
		expect(samEditor.redo()).toBe(true); // redoes italic proposeFormat
		expect(samReview.changes().map((c) => c.kind)).toEqual([
			'format',
			'insert',
			'format',
			'delete'
		]);

		// 3e. Replacement ("fox" -> "hound") in a new suggestion, then Sam self-rejects it
		const replaceSugId = samReview.newSuggestion({ label: 'replace-fox' });
		const foxOffset = samEditor.doc.textOf('p1').indexOf('fox');
		samEditor.setSelection(rangeSelection(point('p1', foxOffset), point('p1', foxOffset + 3)));
		expect(insertText(samEditor, 'hound')).toBe(true);
		samBackend.stopCapturing();

		const replaceItem = samReview.list().find((item) => item.id === replaceSugId);
		expect(replaceItem?.kind).toBe('replace');
		expect(replaceItem?.deletedText).toBe('fox');
		expect(replaceItem?.content).toBe('hound');

		// Wait for Ada to observe the replacement, then Sam self-rejects it
		await vi.waitFor(() => {
			expect(adaReview.list().some((item) => item.id === replaceSugId)).toBe(true);
		});
		expect(samReview.reject(replaceSugId)).toBe(true);
		expect(samReview.list().some((item) => item.id === replaceSugId)).toBe(false);
		await vi.waitFor(() => {
			expect(adaReview.list().some((item) => item.id === replaceSugId)).toBe(false);
		});

		// 3f. Split block before "fox" in its own suggestion
		const splitSugId = samReview.newSuggestion({ label: 'split-fox' });
		const splitAt = samEditor.doc.textOf('p1').indexOf('fox');
		samEditor.setSelection(caret('p1', splitAt));
		expect(splitBlock(samEditor)).toBe(true);
		samBackend.stopCapturing();
		expect(samEditor.doc.order()).toHaveLength(2);

		// 4. Verify Ada sees every pending change (insert, delete, both formats, split)
		await vi.waitFor(() => {
			const kinds = adaReview
				.changes()
				.map((c) => c.kind)
				.sort();
			expect(kinds).toEqual(['delete', 'format', 'format', 'insert', 'split']);
		});
		expect(adaReview.changes().some((c) => c.kind === 'format' && c.marks?.bold === true)).toBe(
			true
		);
		expect(adaReview.changes().some((c) => c.kind === 'format' && c.marks?.italic === true)).toBe(
			true
		);
		expect(adaReview.changes().some((c) => c.kind === 'split' && c.suggestion === splitSugId)).toBe(
			true
		);

		// Verify baseJSON() omits ALL pending suggestions (insert, delete, formats, split)!
		const base = adaReview.baseJSON();
		expect(base.children).toHaveLength(1);
		expect(base.children[0]?.id).toBe('p1');
		expect(base.children[0]?.runs).toEqual([{ text: 'The quick brown fox' }]);

		// Verify DocumentRoom recorded 0 'suggest-only' refusals for Sam!
		const samRefusals = await inRoom(roomName, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason === 'suggest-only' && (x.detail as { user?: string } | undefined)?.user === 'sam'
			)
		);
		expect(samRefusals).toEqual([]);

		// 5. Ada decides changes: accept insert, delete, bold format, split; reject italic format
		const italicChange = adaReview
			.changes()
			.find((c) => c.kind === 'format' && c.marks?.italic === true)!;
		expect(adaReview.rejectChange(italicChange)).toBe(true);
		expect(adaReview.acceptAll()).toBe(true);
		expect(adaReview.changes()).toEqual([]);

		// Both peers and room.read({ schema: 9 }) must converge identically!
		await vi.waitFor(() => {
			expect(samReview.changes()).toEqual([]);
			expect(samEditor.doc.toJSON().children).toEqual(adaEditor.doc.toJSON().children);
		});
		await vi.waitFor(async () => {
			const roomDoc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(roomDoc.children).toEqual(adaEditor.doc.toJSON().children);
		});

		const finalDoc = adaEditor.doc.toJSON();
		expect(finalDoc.children).toHaveLength(2);
		expect(finalDoc.children[0]?.runs).toEqual([
			{ text: 'The', marks: { bold: true } },
			{ text: ' very quick ' }
		]);
		expect(finalDoc.children[1]?.runs).toEqual([{ text: 'fox' }]);

		// Still 0 suggest-only refusals for Sam across the entire session
		const finalRefusals = await inRoom(roomName, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason === 'suggest-only' && (x.detail as { user?: string } | undefined)?.user === 'sam'
			)
		);
		expect(finalRefusals).toEqual([]);

		offSamAccess();
		offAdaAccess();
		samEditor.destroy();
		adaEditor.destroy();
		samSync.destroy();
		adaSync.destroy();
		samBackend.destroy();
		adaBackend.destroy();
	});

	it('applyRoomAccess fails closed on "suggest" without reviewPlugin and tracks read, comment, and live setAccess transitions', async () => {
		const roomName = 'comments-v9-review-access';

		// Seed the room with Ada (write)
		const adaBackend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Access test doc' }] }]
			}
		});
		let adaSynced = false;
		const adaSync = connectSync(adaBackend, {
			room: roomName,
			url: peerWsUrl('ada-access'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		await vi.waitFor(() => expect(adaSynced).toBe(true));

		// 1. Suggest peer WITHOUT reviewPlugin -> fails closed to readonly + console.warn in dev
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const noRevBackend = createCrdtBackend();
		const noRevEditor = createEditor({
			backend: noRevBackend,
			plugins: []
		});
		const noRevSync = connectSync(noRevBackend, {
			room: roomName,
			url: peerWsUrl('noreview-access'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'noreview', access: 'suggest', replica: String(noRevBackend.ydoc.clientID) }
		});
		const offNoRev = applyRoomAccess(noRevEditor, noRevSync);

		await vi.waitFor(() => expect(noRevSync.access).toBe('suggest'));
		expect(noRevEditor.readonly).toBe(true);
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(String(warnSpy.mock.calls[0]?.[0])).toMatch(/suggest.*reviewPlugin/i);
		warnSpy.mockRestore();

		// 2. Peer with access: 'read' -> editor.readonly === true, comments.canComment === false
		const readerBackend = createCrdtBackend();
		const readerEditor = createEditor({
			backend: readerBackend,
			plugins: [commentsPlugin()]
		});
		const readerSync = connectSync(readerBackend, {
			room: roomName,
			url: peerWsUrl('reader-access'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'reader', access: 'read', replica: String(readerBackend.ydoc.clientID) }
		});
		const readerClient = createCommentsClient({
			server: COMMENTS_HTTP_URL,
			room: roomName,
			socket: peerWsUrl('reader-access'),
			params: { user: 'reader', access: 'read' },
			fetch: selfFetch
		});
		const readerComments = createCommentsController(readerEditor, {
			client: readerClient,
			me: { id: 'reader', name: 'Reader' }
		});
		const offReader = applyRoomAccess(readerEditor, readerSync);

		await vi.waitFor(() => expect(readerSync.access).toBe('read'));
		expect(readerEditor.readonly).toBe(true);
		expect(readerComments.canComment).toBe(false);

		// 3. Peer with access: 'comment' -> editor.readonly === true, comments.canComment === true
		const commenterBackend = createCrdtBackend();
		const commenterEditor = createEditor({
			backend: commenterBackend,
			plugins: [commentsPlugin()]
		});
		const commenterSync = connectSync(commenterBackend, {
			room: roomName,
			url: peerWsUrl('commenter-access'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: {
				user: 'commenter',
				access: 'comment',
				replica: String(commenterBackend.ydoc.clientID)
			}
		});
		const commenterClient = createCommentsClient({
			server: COMMENTS_HTTP_URL,
			room: roomName,
			socket: peerWsUrl('commenter-access'),
			params: { user: 'commenter', access: 'comment' },
			fetch: selfFetch
		});
		const commenterComments = createCommentsController(commenterEditor, {
			client: commenterClient,
			me: { id: 'commenter', name: 'Commenter' }
		});
		const offCommenter = applyRoomAccess(commenterEditor, commenterSync);

		await vi.waitFor(() => expect(commenterSync.access).toBe('comment'));
		expect(commenterEditor.readonly).toBe(true);
		expect(commenterComments.canComment).toBe(true);

		// 4. Live DocumentRoom.setAccess transitions: write -> read (in-place) and write -> suggest -> comment -> write (1012 redial)
		let grantedAccess: RoomAccess = 'write';
		class DynamicAccessSocket extends SelfWebSocket {
			static override fetcher = (rawUrl: string, init: RequestInit) => {
				const u = new URL(rawUrl);
				if (u.searchParams.get('user') === 'dyn') u.searchParams.set('access', grantedAccess);
				return SELF.fetch(u.toString(), init);
			};
		}

		const dynBackend = createCrdtBackend();
		const dynEditor = createEditor({
			backend: dynBackend,
			plugins: [
				reviewPlugin({
					backend: dynBackend,
					user: { id: 'dyn', name: 'Dyn' },
					mode: 'edit'
				}),
				commentsPlugin()
			]
		});
		const dynReview = getReviewController(dynEditor)!;
		const dynClient = createCommentsClient({
			server: COMMENTS_HTTP_URL,
			room: roomName,
			socket: peerWsUrl('dyn-access'),
			params: () => ({ user: 'dyn', access: grantedAccess }),
			fetch: selfFetch
		});
		const dynComments = createCommentsController(dynEditor, {
			client: dynClient,
			me: { id: 'dyn', name: 'Dyn' }
		});
		let dynSynced = false;
		const dynSync = connectSync(dynBackend, {
			room: roomName,
			url: peerWsUrl('dyn-access'),
			offline: false,
			WebSocketPolyfill: DynamicAccessSocket as unknown as typeof WebSocket,
			params: { user: 'dyn', replica: String(dynBackend.ydoc.clientID) },
			onSynced: () => {
				dynSynced = true;
			}
		});
		const offDyn = applyRoomAccess(dynEditor, dynSync);

		await vi.waitFor(() => expect(dynSynced).toBe(true));
		expect(dynSync.access).toBe('write');
		expect(dynEditor.readonly).toBe(false);
		expect(dynReview.mode).toBe('edit');
		expect(dynComments.canComment).toBe(true);

		// Live in-place downgrade: write -> read
		grantedAccess = 'read';
		expect(await inRoom(roomName, (r) => r.setAccess('dyn', 'read'))).toEqual({ sockets: 1 });
		await vi.waitFor(() => expect(dynSync.access).toBe('read'));
		expect(dynEditor.readonly).toBe(true);
		expect(dynComments.canComment).toBe(false);

		// Live 1012 redial transition: read -> suggest
		grantedAccess = 'suggest';
		expect(await inRoom(roomName, (r) => r.setAccess('dyn', 'suggest'))).toEqual({ sockets: 1 });
		await vi.waitFor(() => expect(dynSync.access).toBe('suggest'));
		expect(dynEditor.readonly).toBe(false);
		expect(dynReview.mode).toBe('suggest');
		expect(dynComments.canComment).toBe(true);

		// Live 1012 redial transition: suggest -> comment
		grantedAccess = 'comment';
		expect(await inRoom(roomName, (r) => r.setAccess('dyn', 'comment'))).toEqual({ sockets: 1 });
		await vi.waitFor(() => expect(dynSync.access).toBe('comment'));
		expect(dynEditor.readonly).toBe(true);
		expect(dynComments.canComment).toBe(true);

		// Live 1012 redial transition: comment -> write
		grantedAccess = 'write';
		expect(await inRoom(roomName, (r) => r.setAccess('dyn', 'write'))).toEqual({ sockets: 1 });
		await vi.waitFor(() => expect(dynSync.access).toBe('write'));
		expect(dynEditor.readonly).toBe(false);
		expect(dynReview.mode).toBe('edit');
		expect(dynComments.canComment).toBe(true);

		offDyn();
		offCommenter();
		offReader();
		offNoRev();
		dynComments.destroy();
		commenterComments.destroy();
		readerComments.destroy();
		dynEditor.destroy();
		commenterEditor.destroy();
		readerEditor.destroy();
		noRevEditor.destroy();
		dynSync.destroy();
		commenterSync.destroy();
		readerSync.destroy();
		noRevSync.destroy();
		adaSync.destroy();
		dynBackend.destroy();
		commenterBackend.destroy();
		readerBackend.destroy();
		noRevBackend.destroy();
		adaBackend.destroy();
	});

	it('live CRDT comments end-to-end with DocumentRoom (access: "comment" and access: "write")', async () => {
		const roomName = 'comments-v9-review-live';

		// 1. Ada (write) connects with connectSync + createCommentsClient + createCommentsController
		const adaBackend = createCrdtBackend({
			initial: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						runs: [{ text: 'The quick brown fox jumps over the lazy dog' }]
					}
				]
			}
		});
		const adaEditor = createEditor({
			backend: adaBackend,
			plugins: [commentsPlugin()]
		});
		let adaSynced = false;
		const adaSync = connectSync(adaBackend, {
			room: roomName,
			url: peerWsUrl('ada-comments'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		const adaClient = createCommentsClient({
			server: COMMENTS_HTTP_URL,
			room: roomName,
			socket: peerWsUrl('ada-comments'),
			params: { user: 'ada', access: 'write' },
			fetch: selfFetch
		});
		const adaComments = createCommentsController(adaEditor, {
			client: adaClient,
			me: { id: 'ada', name: 'Ada', color: '#2563eb' }
		});
		const offAda = applyRoomAccess(adaEditor, adaSync);

		await vi.waitFor(() => expect(adaSynced).toBe(true));
		await vi.waitFor(async () => {
			const doc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(doc.children[0]?.runs).toEqual([
				{ text: 'The quick brown fox jumps over the lazy dog' }
			]);
		});

		// 2. Cal (comment) connects with connectSync + createCommentsClient + createCommentsController
		const calBackend = createCrdtBackend();
		const calEditor = createEditor({
			backend: calBackend,
			plugins: [commentsPlugin()]
		});
		let calSynced = false;
		const calSync = connectSync(calBackend, {
			room: roomName,
			url: peerWsUrl('cal-comments'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'cal', access: 'comment', replica: String(calBackend.ydoc.clientID) },
			onSynced: () => {
				calSynced = true;
			}
		});
		const calClient = createCommentsClient({
			server: COMMENTS_HTTP_URL,
			room: roomName,
			socket: peerWsUrl('cal-comments'),
			params: { user: 'cal', access: 'comment' },
			fetch: selfFetch
		});
		const calComments = createCommentsController(calEditor, {
			client: calClient,
			me: { id: 'cal', name: 'Cal', color: '#16a34a' }
		});
		const offCal = applyRoomAccess(calEditor, calSync);

		await vi.waitFor(() => {
			expect(calSynced).toBe(true);
			expect(calSync.access).toBe('comment');
			expect(calEditor.doc.textOf('p1')).toBe('The quick brown fox jumps over the lazy dog');
		});
		expect(calEditor.readonly).toBe(true);
		expect(calComments.canComment).toBe(true);

		// 3. Cal (comment-only) adds a thread on "quick" (4..9)
		calEditor.setSelection(rangeSelection(point('p1', 4), point('p1', 9)));
		const calThread = calComments.addThread('Why quick?', { id: 't_cal' });
		expect(calThread).toBeTruthy();
		expect(calThread?.quote).toBe('quick');

		// DocumentRoom.#writeAnchors writes { id: 't_cal' } onto the doc; parseCommentIds parses it cleanly
		await vi.waitFor(() => {
			expect(adaEditor.doc.marksAt(point('p1', 6))['comment:t_cal']).toEqual({ id: 't_cal' });
			expect(calEditor.doc.marksAt(point('p1', 6))['comment:t_cal']).toEqual({ id: 't_cal' });
		});
		expect(parseCommentIds(adaEditor.doc.marksAt(point('p1', 6)))).toEqual(['t_cal']);
		expect(parseCommentIds(calEditor.doc.marksAt(point('p1', 6)))).toEqual(['t_cal']);

		// Ada receives the thread live via watchComments
		await vi.waitFor(() => {
			const t = adaComments.getThread('t_cal');
			expect(t?.comments).toHaveLength(1);
			expect(t?.comments[0]?.body).toBe('Why quick?');
			expect(t?.quote).toBe('quick');
		});

		// 4. Ada replies and resolves Cal's thread; Cal receives both live
		expect(adaComments.reply('t_cal', 'Because it jumps fast!')).toBeTruthy();
		await vi.waitFor(() => {
			expect(calComments.getThread('t_cal')?.comments.map((m) => m.body)).toEqual([
				'Why quick?',
				'Because it jumps fast!'
			]);
		});

		expect(adaComments.resolve('t_cal', true)).toBe(true);
		await vi.waitFor(() => {
			expect(calComments.getThread('t_cal')?.resolved).toBe(true);
		});

		// 5. Cal (the creator) deletes t_cal -> both controllers drop it and comment:t_cal leaves the doc
		expect(calComments.removeThread('t_cal')).toBe(true);
		await vi.waitFor(() => {
			expect(calComments.threads()).toHaveLength(0);
			expect(adaComments.threads()).toHaveLength(0);
			expect(parseCommentIds(adaEditor.doc.marksAt(point('p1', 6)))).toEqual([]);
			expect(parseCommentIds(calEditor.doc.marksAt(point('p1', 6)))).toEqual([]);
		});
		const afterCalDelete = await inRoom(roomName, (r) => r.read({ schema: 9 }));
		expect(afterCalDelete.children[0]?.runs).toEqual([
			{ text: 'The quick brown fox jumps over the lazy dog' }
		]);

		// 6. Ada (write) adds a thread on "lazy dog" (35..43), replies, resolves, and deletes it
		adaEditor.setSelection(rangeSelection(point('p1', 35), point('p1', 43)));
		const adaThread = adaComments.addThread('Review ending', { id: 't_ada' });
		expect(adaThread).toBeTruthy();

		await vi.waitFor(() => {
			expect(parseCommentIds(adaEditor.doc.marksAt(point('p1', 37)))).toEqual(['t_ada']);
			expect(parseCommentIds(calEditor.doc.marksAt(point('p1', 37)))).toEqual(['t_ada']);
			expect(calComments.getThread('t_ada')?.comments[0]?.body).toBe('Review ending');
		});

		expect(adaComments.reply('t_ada', 'Looks good to me')).toBeTruthy();
		await vi.waitFor(() => {
			expect(calComments.getThread('t_ada')?.comments).toHaveLength(2);
		});

		expect(adaComments.resolve('t_ada', true)).toBe(true);
		await vi.waitFor(() => {
			expect(calComments.getThread('t_ada')?.resolved).toBe(true);
		});

		expect(adaComments.removeThread('t_ada')).toBe(true);
		await vi.waitFor(() => {
			expect(adaComments.threads()).toHaveLength(0);
			expect(calComments.threads()).toHaveLength(0);
			expect(parseCommentIds(adaEditor.doc.marksAt(point('p1', 37)))).toEqual([]);
			expect(parseCommentIds(calEditor.doc.marksAt(point('p1', 37)))).toEqual([]);
		});
		const afterAdaDelete = await inRoom(roomName, (r) => r.read({ schema: 9 }));
		expect(afterAdaDelete.children[0]?.runs).toEqual([
			{ text: 'The quick brown fox jumps over the lazy dog' }
		]);

		offCal();
		offAda();
		calComments.destroy();
		adaComments.destroy();
		calEditor.destroy();
		adaEditor.destroy();
		calSync.destroy();
		adaSync.destroy();
		calBackend.destroy();
		adaBackend.destroy();
	});

	it('P0-1 through DocumentRoom: same author in two live tabs converges with 0 refusals after concurrent reject + typing', async () => {
		const roomName = 'v9-review-do-p0-1';

		// Owner seeds the document (with reviewPlugin so owner can settle after tabs converge)
		const ownerBackend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
			}
		});
		const ownerEditor = createEditor({
			backend: ownerBackend,
			plugins: [reviewPlugin({ user: { id: 'owner', name: 'Owner' }, mode: 'edit' })]
		});
		const ownerReview = getReviewController(ownerEditor)!;
		let ownerSynced = false;
		const ownerSync = connectSync(ownerBackend, {
			room: roomName,
			url: peerWsUrl('owner-p01'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'owner', access: 'write', replica: String(ownerBackend.ydoc.clientID) },
			onSynced: () => {
				ownerSynced = true;
			}
		});
		await vi.waitFor(() => expect(ownerSynced).toBe(true));
		await vi.waitFor(async () => {
			const doc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(doc.children[0]?.runs).toEqual([{ text: 'hello world' }]);
		});

		// Ada tab 1 & Ada tab 2 connect with distinct hostnames (isolating BroadcastChannel) under access: 'suggest'
		const adaUser = { id: 'ada', name: 'Ada', color: '#2563eb' };
		const b1 = createCrdtBackend();
		const ed1 = createEditor({
			backend: b1,
			plugins: [reviewPlugin({ user: adaUser, mode: 'edit' })]
		});
		const rev1 = getReviewController(ed1)!;
		let s1Ready = false;
		const s1 = connectSync(b1, {
			room: roomName,
			url: peerWsUrl('ada-tab-1'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'suggest', replica: String(b1.ydoc.clientID) },
			onSynced: () => {
				s1Ready = true;
			}
		});
		const off1 = applyRoomAccess(ed1, s1);

		const b2 = createCrdtBackend();
		const ed2 = createEditor({
			backend: b2,
			plugins: [reviewPlugin({ user: adaUser, mode: 'edit' })]
		});
		const rev2 = getReviewController(ed2)!;
		let s2Ready = false;
		const s2 = connectSync(b2, {
			room: roomName,
			url: peerWsUrl('ada-tab-2'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'suggest', replica: String(b2.ydoc.clientID) },
			onSynced: () => {
				s2Ready = true;
			}
		});
		const off2 = applyRoomAccess(ed2, s2);

		await vi.waitFor(() => {
			expect(s1Ready).toBe(true);
			expect(s2Ready).toBe(true);
			expect(s1.access).toBe('suggest');
			expect(s2.access).toBe('suggest');
			expect(ed1.doc.textOf('p1')).toBe('hello world');
			expect(ed2.doc.textOf('p1')).toBe('hello world');
		});

		// Tab 1 suggests 'AAA', Tab 2 suggests 'BBB'; sync through DocumentRoom
		ed1.setSelection(caret('p1', 11));
		expect(insertText(ed1, 'AAA')).toBe(true);
		b1.stopCapturing();

		ed2.setSelection(caret('p1', 11));
		expect(insertText(ed2, 'BBB')).toBe(true);
		b2.stopCapturing();

		await vi.waitFor(() => {
			expect(rev1.list()).toHaveLength(2);
			expect(rev2.list()).toHaveLength(2);
			expect(ed1.doc.toJSON()).toEqual(ed2.doc.toJSON());
		});

		// Tab 1 rejects 'AAA' while Tab 2 concurrently types 'CCC'
		const aaaItem = rev1.list().find((it) => it.content === 'AAA');
		expect(aaaItem).toBeTruthy();
		expect(rev1.reject(aaaItem!.id)).toBe(true);

		ed2.setSelection(caret('p1', ed2.doc.lengthOf('p1')));
		expect(insertText(ed2, 'CCC')).toBe(true);
		b2.stopCapturing();

		// Both tabs converge identically to 'hello worldBBBCCC' while room.read({ schema: 9 }) holds the base doc
		await vi.waitFor(() => {
			expect(ed1.doc.textOf('p1')).toBe('hello worldBBBCCC');
			expect(ed2.doc.textOf('p1')).toBe('hello worldBBBCCC');
			expect(ownerEditor.doc.textOf('p1')).toBe('hello worldBBBCCC');
			expect(ed1.doc.toJSON()).toEqual(ed2.doc.toJSON());
			expect(rev1.changes().some((c) => c.text.includes('AAA'))).toBe(false);
			expect(rev2.changes().some((c) => c.text.includes('AAA'))).toBe(false);
		});
		const baseRoomDoc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
		expect(baseRoomDoc.children).toEqual(rev1.baseJSON().children);

		// Owner accepts remaining suggestions -> both tabs AND room.read({ schema: 9 }) converge identically to 'hello worldBBBCCC'
		expect(ownerReview.acceptAll()).toBe(true);
		await vi.waitFor(() => {
			expect(rev1.changes()).toEqual([]);
			expect(rev2.changes()).toEqual([]);
			expect(ed1.doc.textOf('p1')).toBe('hello worldBBBCCC');
			expect(ed2.doc.textOf('p1')).toBe('hello worldBBBCCC');
		});
		await vi.waitFor(async () => {
			const roomDoc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(roomDoc.children).toEqual(ed1.doc.toJSON().children);
		});

		const refusals = await inRoom(roomName, (r) =>
			r.refusals.filter((x) => x.reason === 'suggest-only')
		);
		expect(refusals).toEqual([]);

		off1();
		off2();
		ed1.destroy();
		ed2.destroy();
		ownerEditor.destroy();
		s1.destroy();
		s2.destroy();
		ownerSync.destroy();
		b1.destroy();
		b2.destroy();
		ownerBackend.destroy();
	});

	it('P1-2 through DocumentRoom(access: "suggest"): split + rejectAll and rejecting 1 of 2 prior-session suggestions succeed with 0 refusals', async () => {
		const roomName = 'v9-review-do-p1-2';

		// Ada (write) seeds the room
		const adaBackend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
			}
		});
		const adaEditor = createEditor({
			backend: adaBackend,
			plugins: [reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'edit' })]
		});
		const adaReview = getReviewController(adaEditor)!;
		let adaSynced = false;
		const adaSync = connectSync(adaBackend, {
			room: roomName,
			url: peerWsUrl('ada-p12'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		const offAda = applyRoomAccess(adaEditor, adaSync);
		await vi.waitFor(() => expect(adaSynced).toBe(true));

		// Sam session 1 (suggest) connects
		const sam1Backend = createCrdtBackend();
		const sam1Editor = createEditor({
			backend: sam1Backend,
			plugins: [reviewPlugin({ user: { id: 'sam', name: 'Sam' }, mode: 'edit' })]
		});
		const sam1Review = getReviewController(sam1Editor)!;
		let sam1Synced = false;
		const sam1Sync = connectSync(sam1Backend, {
			room: roomName,
			url: peerWsUrl('sam-p12-s1'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'sam', access: 'suggest', replica: String(sam1Backend.ydoc.clientID) },
			onSynced: () => {
				sam1Synced = true;
			}
		});
		const offSam1 = applyRoomAccess(sam1Editor, sam1Sync);

		await vi.waitFor(() => {
			expect(sam1Synced).toBe(true);
			expect(sam1Sync.access).toBe('suggest');
			expect(sam1Editor.doc.textOf('p1')).toBe('The quick brown fox');
		});

		// Part A: Sam splits Ada's paragraph, Ada sees the split, then Sam calls rejectAll()
		sam1Editor.setSelection(caret('p1', 10));
		expect(splitBlock(sam1Editor)).toBe(true);
		sam1Backend.stopCapturing();

		await vi.waitFor(() => {
			expect(adaEditor.doc.order()).toHaveLength(2);
			expect(adaReview.changes().some((c) => c.kind === 'split')).toBe(true);
		});

		expect(sam1Review.rejectAll()).toBe(true);
		await vi.waitFor(() => {
			expect(adaReview.changes()).toEqual([]);
			expect(adaEditor.doc.order()).toHaveLength(1);
			expect(adaEditor.doc.textOf('p1')).toBe('The quick brown fox');
		});

		// Part B: Sam session 1 creates 2 suggestions, then disconnects; Sam session 2 rejects 1 of the 2
		const sug1 = sam1Review.newSuggestion({ label: 's1' });
		sam1Editor.setSelection(caret('p1', 4));
		expect(insertText(sam1Editor, 'very ')).toBe(true);
		sam1Backend.stopCapturing();

		const sug2 = sam1Review.newSuggestion({ label: 's2' });
		sam1Editor.setSelection(caret('p1', sam1Editor.doc.lengthOf('p1')));
		expect(insertText(sam1Editor, '!')).toBe(true);
		sam1Backend.stopCapturing();

		await vi.waitFor(() => {
			const ids = adaReview.list().map((i) => i.id);
			expect(ids).toContain(sug1);
			expect(ids).toContain(sug2);
		});

		// End Sam session 1 and start a brand-new Sam session 2 (fresh clientID)
		offSam1();
		sam1Editor.destroy();
		sam1Sync.destroy();
		sam1Backend.destroy();

		const sam2Backend = createCrdtBackend();
		const sam2Editor = createEditor({
			backend: sam2Backend,
			plugins: [reviewPlugin({ user: { id: 'sam', name: 'Sam' }, mode: 'edit' })]
		});
		const sam2Review = getReviewController(sam2Editor)!;
		let sam2Synced = false;
		const sam2Sync = connectSync(sam2Backend, {
			room: roomName,
			url: peerWsUrl('sam-p12-s2'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'sam', access: 'suggest', replica: String(sam2Backend.ydoc.clientID) },
			onSynced: () => {
				sam2Synced = true;
			}
		});
		const offSam2 = applyRoomAccess(sam2Editor, sam2Sync);

		await vi.waitFor(() => {
			expect(sam2Synced).toBe(true);
			expect(sam2Sync.access).toBe('suggest');
			expect(sam2Review.list()).toHaveLength(2);
		});

		// Sam session 2 rejects only sug1; sug2 remains and Ada + Sam converge cleanly
		expect(sam2Review.reject(sug1)).toBe(true);
		await vi.waitFor(() => {
			expect(adaReview.list().map((i) => i.id)).toEqual([sug2]);
			expect(sam2Review.list().map((i) => i.id)).toEqual([sug2]);
			expect(adaEditor.doc.textOf('p1')).toBe('The quick brown fox!');
			expect(sam2Editor.doc.toJSON()).toEqual(adaEditor.doc.toJSON());
		});
		// Ada accepts sug2 -> room.read({ schema: 9 }) converges to 'The quick brown fox!'
		expect(adaReview.acceptAll()).toBe(true);
		await vi.waitFor(async () => {
			const roomDoc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(roomDoc.children).toEqual(adaEditor.doc.toJSON().children);
			expect(sam2Editor.doc.toJSON()).toEqual(adaEditor.doc.toJSON());
		});

		const refusals = await inRoom(roomName, (r) =>
			r.refusals.filter((x) => x.reason === 'suggest-only')
		);
		expect(refusals).toEqual([]);

		offSam2();
		offAda();
		sam2Editor.destroy();
		adaEditor.destroy();
		sam2Sync.destroy();
		adaSync.destroy();
		sam2Backend.destroy();
		adaBackend.destroy();
	});

	it('P1-3 through DocumentRoom(access: "suggest"): acceptAll returns false with zero divergence across Sam, Ada, and DocumentRoom', async () => {
		const roomName = 'v9-review-do-p1-3';

		// Ada (write) seeds and adds a suggestion
		const adaBackend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared contract' }] }]
			}
		});
		const adaEditor = createEditor({
			backend: adaBackend,
			plugins: [reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })]
		});
		const adaReview = getReviewController(adaEditor)!;
		let adaSynced = false;
		const adaSync = connectSync(adaBackend, {
			room: roomName,
			url: peerWsUrl('ada-p13'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		const offAda = applyRoomAccess(adaEditor, adaSync);
		await vi.waitFor(() => expect(adaSynced).toBe(true));

		const adaSugId = adaReview.newSuggestion({ label: 'ada-sug' });
		adaEditor.setSelection(caret('p1', 0));
		expect(insertText(adaEditor, 'Ada: ')).toBe(true);
		adaBackend.stopCapturing();

		// Sam (suggest) connects and adds a suggestion
		const samBackend = createCrdtBackend();
		const samEditor = createEditor({
			backend: samBackend,
			plugins: [reviewPlugin({ user: { id: 'sam', name: 'Sam' }, mode: 'edit' })]
		});
		const samReview = getReviewController(samEditor)!;
		let samSynced = false;
		const samSync = connectSync(samBackend, {
			room: roomName,
			url: peerWsUrl('sam-p13'),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'sam', access: 'suggest', replica: String(samBackend.ydoc.clientID) },
			onSynced: () => {
				samSynced = true;
			}
		});
		const offSam = applyRoomAccess(samEditor, samSync);

		await vi.waitFor(() => {
			expect(samSynced).toBe(true);
			expect(samSync.access).toBe('suggest');
			expect(samReview.list().some((i) => i.id === adaSugId)).toBe(true);
		});

		const samSugId = samReview.newSuggestion({ label: 'sam-sug' });
		samEditor.setSelection(caret('p1', samEditor.doc.lengthOf('p1')));
		expect(insertText(samEditor, ' (Sam)')).toBe(true);
		samBackend.stopCapturing();

		await vi.waitFor(() => {
			expect(adaReview.list()).toHaveLength(2);
			expect(samReview.list()).toHaveLength(2);
			expect(samEditor.doc.toJSON()).toEqual(adaEditor.doc.toJSON());
		});

		// Sam attempts acceptAll(), accept(), and reject(adaSugId) -> all return false with zero mutation
		expect(samReview.canAccept()).toBe(false);
		expect(samReview.acceptAll()).toBe(false);
		expect(samReview.accept(adaSugId)).toBe(false);
		expect(samReview.accept(samSugId)).toBe(false);
		expect(samReview.reject(adaSugId)).toBe(false);

		// Zero divergence between Sam, Ada, and DocumentRoom (base doc unchanged; both suggestions still pending)
		await vi.waitFor(async () => {
			const roomDoc = await inRoom(roomName, (r) => r.read({ schema: 9 }));
			expect(roomDoc.children).toEqual(adaReview.baseJSON().children);
			expect(samEditor.doc.toJSON()).toEqual(adaEditor.doc.toJSON());
		});
		expect(samReview.list()).toHaveLength(2);
		expect(adaReview.list()).toHaveLength(2);

		const refusals = await inRoom(roomName, (r) =>
			r.refusals.filter((x) => x.reason === 'suggest-only')
		);
		expect(refusals).toEqual([]);

		offSam();
		offAda();
		samEditor.destroy();
		adaEditor.destroy();
		samSync.destroy();
		adaSync.destroy();
		samBackend.destroy();
		adaBackend.destroy();
	});
});
