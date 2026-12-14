import { suggestionsOf } from '../../src/lib/crdt/doc/suggest.js';
import { defaultSemantics, loadDocument } from '../../src/lib/crdt/index.js';
import { env } from 'cloudflare:workers';
import { SELF, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRoom as Room } from '../../src/lib/cloudflare/index.js';
import { createCommentsClient } from '../../src/lib/collaboration/comments/client.js';
import { deleteBlocks } from '../../src/lib/commands/blocks.js';
import { deleteBackward, insertText, splitBlock, toggleMark } from '../../src/lib/commands/text.js';
import { createEditor } from '../../src/lib/core/editor.js';
import { blocksSelection, caret, point, rangeSelection } from '../../src/lib/core/selection.js';
import type { JsonDoc } from '../../src/lib/core/types.js';
import { CLIENT_PREFIX } from '../../src/lib/crdt/attribution/attribution.js';
import type { EngineDoc, EngineNode } from '../../src/lib/crdt/engine-api.js';
import {
	ATTRIBUTION_ROOT,
	CONTENT,
	DEL_PREFIX,
	NONCE,
	REGISTRY_KEY,
	SUGGEST_ROOT,
	TYPE
} from '../../src/lib/crdt/schema.js';
import * as bin from '../../src/lib/crdt/bin.js';
import { Y } from '../../src/lib/crdt/engine.js';
import { suggestOnly } from '../../src/lib/cloudflare/room/suggest.js';
import { deletesUpdate } from '../../src/lib/cloudflare/room/updates.js';
import { createCrdtBackend } from '../../src/lib/crdt/v9/backend.js';
import { applyRoomAccess, connectSync, type RoomAccess } from '../../src/lib/crdt/v9/sync.js';
import {
	commentsPlugin,
	createCommentsController,
	parseCommentIds
} from '../../src/lib/plugins/comments.js';
import { getReviewController, reviewPlugin } from '../../src/lib/review/index.js';
import { ORIGIN, RawClient, SelfWebSocket, crdt, E } from './client';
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
			const doc = await inRoom(roomName, (r) => r.read());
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
			const roomDoc = await inRoom(roomName, (r) => r.read());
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
			const doc = await inRoom(roomName, (r) => r.read());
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
			expect(calComments.getThread('t_cal')?.resolved).toMatchObject({ by: 'ada' });
		});

		// 5. Cal (the creator) deletes t_cal -> both controllers drop it and comment:t_cal leaves the doc
		expect(calComments.removeThread('t_cal')).toBe(true);
		await vi.waitFor(() => {
			expect(calComments.threads()).toHaveLength(0);
			expect(adaComments.threads()).toHaveLength(0);
			expect(parseCommentIds(adaEditor.doc.marksAt(point('p1', 6)))).toEqual([]);
			expect(parseCommentIds(calEditor.doc.marksAt(point('p1', 6)))).toEqual([]);
		});
		const afterCalDelete = await inRoom(roomName, (r) => r.read());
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
			expect(calComments.getThread('t_ada')?.resolved).toMatchObject({ by: 'ada' });
		});

		expect(adaComments.removeThread('t_ada')).toBe(true);
		await vi.waitFor(() => {
			expect(adaComments.threads()).toHaveLength(0);
			expect(calComments.threads()).toHaveLength(0);
			expect(parseCommentIds(adaEditor.doc.marksAt(point('p1', 37)))).toEqual([]);
			expect(parseCommentIds(calEditor.doc.marksAt(point('p1', 37)))).toEqual([]);
		});
		const afterAdaDelete = await inRoom(roomName, (r) => r.read());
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
			const doc = await inRoom(roomName, (r) => r.read());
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
		const baseRoomDoc = await inRoom(roomName, (r) => r.read());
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
			const roomDoc = await inRoom(roomName, (r) => r.read());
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
			const roomDoc = await inRoom(roomName, (r) => r.read());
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
			const roomDoc = await inRoom(roomName, (r) => r.read());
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

describe('v9.4 Opus Round-2 regressions through DocumentRoom(access: "suggest")', () => {
	const THREE_BLOCKS: JsonDoc = {
		children: [
			{ id: 'p0', type: 'paragraph', runs: [{ text: 'before' }] },
			{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] },
			{ id: 'p2', type: 'paragraph', runs: [{ text: 'after' }] }
		]
	};

	const textsOf = (doc: JsonDoc): string[] =>
		doc.children.map((c) => (c.runs ?? []).map((r) => ('text' in r ? r.text : '')).join(''));

	const suggestRefusals = (roomName: string, user?: string) =>
		inRoom(roomName, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason === 'suggest-only' &&
					(user === undefined || (x.detail as { user?: string } | undefined)?.user === user)
			)
		);

	const setupAdaAndSuggestPeer = async (
		roomName: string,
		tag: string,
		initial: JsonDoc,
		peerId = 'sam'
	) => {
		const adaBackend = createCrdtBackend({ initial });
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
			url: peerWsUrl(`ada-${tag}`),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		const offAda = applyRoomAccess(adaEditor, adaSync);
		const expectedTexts = textsOf(initial);

		await vi.waitFor(() => expect(adaSynced).toBe(true));
		await vi.waitFor(async () => {
			const roomDoc = await inRoom(roomName, (r) => r.read());
			expect(textsOf(roomDoc)).toEqual(expectedTexts);
		});

		const peerBackend = createCrdtBackend();
		const peerEditor = createEditor({
			backend: peerBackend,
			plugins: [
				reviewPlugin({
					backend: peerBackend,
					user: { id: peerId, name: peerId[0]!.toUpperCase() + peerId.slice(1), color: '#16a34a' },
					mode: 'edit'
				})
			]
		});
		const peerReview = getReviewController(peerEditor)!;
		let peerSynced = false;
		const peerSync = connectSync(peerBackend, {
			room: roomName,
			url: peerWsUrl(`${peerId}-${tag}`),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: peerId, access: 'suggest', replica: String(peerBackend.ydoc.clientID) },
			onSynced: () => {
				peerSynced = true;
			}
		});
		const offPeer = applyRoomAccess(peerEditor, peerSync);

		await vi.waitFor(() => {
			expect(peerSynced).toBe(true);
			expect(peerSync.access).toBe('suggest');
			expect(textsOf(peerEditor.doc.toJSON())).toEqual(expectedTexts);
		});
		expect(peerReview.mode).toBe('suggest');

		const cleanup = () => {
			offPeer();
			offAda();
			peerEditor.destroy();
			adaEditor.destroy();
			peerSync.destroy();
			adaSync.destroy();
			peerBackend.destroy();
			adaBackend.destroy();
		};

		return { adaBackend, adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup };
	};

	it('P0 Row 1: split Hello| World then delete split block preserves " World" as pending delete (rejectAll & acceptAll) with 0 refusals', async () => {
		// Part A: blocksSelection + deleteBackward -> rejectAll restores before / Hello World / after
		{
			const roomName = 'v9-review-r2-p0-row1-reject';
			const { adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
				await setupAdaAndSuggestPeer(roomName, 'r2-p0-r1-rej', THREE_BLOCKS);
			try {
				peerEditor.setSelection(caret('p1', 5));
				expect(splitBlock(peerEditor)).toBe(true);
				peerBackend.stopCapturing();

				const splitId = peerEditor.doc.order()[2]!;
				expect(peerEditor.doc.textOf(splitId)).toBe(' World');

				peerEditor.setSelection(blocksSelection([splitId]));
				expect(deleteBackward(peerEditor)).toBe(true);
				peerBackend.stopCapturing();

				await vi.waitFor(() => {
					expect(adaReview.changes().some((c) => c.kind === 'delete' && c.text === ' World')).toBe(
						true
					);
				});
				expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);

				expect(adaReview.rejectAll()).toBe(true);
				await vi.waitFor(async () => {
					expect(adaReview.changes()).toEqual([]);
					expect(peerReview.changes()).toEqual([]);
					expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
					expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
					expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
						'before',
						'Hello World',
						'after'
					]);
				});
				expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
			} finally {
				cleanup();
			}
		}

		// Part B: deleteBlocks([splitId]) -> acceptAll yields before / Hello / after
		{
			const roomName = 'v9-review-r2-p0-row1-accept';
			const { adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
				await setupAdaAndSuggestPeer(roomName, 'r2-p0-r1-acc', THREE_BLOCKS);
			try {
				peerEditor.setSelection(caret('p1', 5));
				expect(splitBlock(peerEditor)).toBe(true);
				peerBackend.stopCapturing();

				const splitId = peerEditor.doc.order()[2]!;
				expect(peerEditor.doc.textOf(splitId)).toBe(' World');

				expect(deleteBlocks(peerEditor, [splitId])).toBe(true);
				peerBackend.stopCapturing();

				await vi.waitFor(() => {
					expect(adaReview.changes().some((c) => c.kind === 'delete' && c.text === ' World')).toBe(
						true
					);
				});
				expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

				expect(adaReview.acceptAll()).toBe(true);
				await vi.waitFor(async () => {
					expect(adaReview.changes()).toEqual([]);
					expect(peerReview.changes()).toEqual([]);
					expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello', 'after']);
					expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello', 'after']);
					expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
						'before',
						'Hello',
						'after'
					]);
				});
				expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
			} finally {
				cleanup();
			}
		}
	});

	it('P0 Row 2: split Hello| World then drag He|llo -> aft|er + Backspace preserves " World" as pending delete with 0 refusals', async () => {
		const roomName = 'v9-review-r2-p0-row2';
		const { adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
			await setupAdaAndSuggestPeer(roomName, 'r2-p0-r2', THREE_BLOCKS);
		try {
			peerEditor.setSelection(caret('p1', 5));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			peerEditor.setSelection(rangeSelection(point('p1', 2), point('p2', 3)));
			expect(deleteBackward(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			await vi.waitFor(() => {
				const deletedTexts = adaReview
					.changes()
					.filter((c) => c.kind === 'delete')
					.map((c) => c.text)
					.join('');
				expect(deletedTexts).toContain(' World');
				expect(deletedTexts).toContain('llo');
				expect(deletedTexts).toContain('aft');
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
			expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
				'before',
				'Hello World',
				'after'
			]);

			expect(adaReview.rejectAll()).toBe(true);
			await vi.waitFor(async () => {
				expect(adaReview.changes()).toEqual([]);
				expect(peerReview.changes()).toEqual([]);
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it('P0 Row 3: split Hello| World then drag be|fore ->  Wo|rld + Backspace does NOT move " World" into before, with 0 refusals', async () => {
		const roomName = 'v9-review-r2-p0-row3';
		const { adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
			await setupAdaAndSuggestPeer(roomName, 'r2-p0-r3', THREE_BLOCKS);
		try {
			peerEditor.setSelection(caret('p1', 5));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			const splitId = peerEditor.doc.order()[2]!;
			expect(peerEditor.doc.textOf(splitId)).toBe(' World');

			peerEditor.setSelection(rangeSelection(point('p0', 2), point(splitId, 3)));
			expect(deleteBackward(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			await vi.waitFor(() => {
				expect(adaReview.changes().some((c) => c.kind === 'delete')).toBe(true);
				expect(adaEditor.doc.textOf('p0')).toBe('before');
			});
			expect(adaEditor.doc.textOf('p0')).not.toContain('World');
			expect(adaEditor.doc.textOf('p0')).not.toContain('rld');
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
			expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
				'before',
				'Hello World',
				'after'
			]);

			expect(adaReview.rejectAll()).toBe(true);
			await vi.waitFor(async () => {
				expect(adaReview.changes()).toEqual([]);
				expect(peerReview.changes()).toEqual([]);
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it('P0 Malicious client: DocumentRoom strips unauthorized del.<writer> on splitId and forged merge claim into before', async () => {
		const findMintedWriter = (doc: EngineDoc, userId: string): number => {
			const attr = doc.get(ATTRIBUTION_ROOT);
			for (const k of attr.attrKeys()) {
				if (!k.startsWith(CLIENT_PREFIX)) continue;
				if (attr.getAttr(k) !== userId) continue;
				const cid = Number(k.slice(CLIENT_PREFIX.length));
				if (Number.isFinite(cid) && cid !== doc.clientID) return cid;
			}
			throw new Error(`No minted suggestion writer found for ${userId}`);
		};

		// Attack (a): directly write del.<writer> = true on splitId's BLOCK_NODE without merge-back claim or boundary delete
		{
			const roomName = 'v9-review-r2-p0-malicious-del';
			const { adaEditor, adaReview, peerBackend, peerEditor, cleanup } =
				await setupAdaAndSuggestPeer(roomName, 'r2-p0-mal-del', THREE_BLOCKS, 'mallory');
			try {
				peerEditor.setSelection(caret('p1', 5));
				expect(splitBlock(peerEditor)).toBe(true);
				peerBackend.stopCapturing();

				const splitId = peerEditor.doc.order()[2]!;
				await vi.waitFor(() => {
					expect(adaEditor.doc.block(splitId)).toBeTruthy();
					expect(adaEditor.doc.textOf(splitId)).toBe(' World');
				});
				expect(await suggestRefusals(roomName, 'mallory')).toEqual([]);

				const malDoc = peerBackend.ydoc as unknown as EngineDoc;
				const writer = findMintedWriter(malDoc, 'mallory');
				const prevClient = malDoc.clientID;
				malDoc.clientID = writer;
				try {
					malDoc.transact(() => {
						const splitNode = malDoc.get(REGISTRY_KEY).getAttr(splitId) as EngineNode;
						splitNode.setAttr(DEL_PREFIX + writer, true);
					});
				} finally {
					malDoc.clientID = prevClient;
				}

				await vi.waitFor(async () => {
					const refs = await suggestRefusals(roomName, 'mallory');
					expect(refs.length).toBeGreaterThanOrEqual(1);
				});
				expect(adaEditor.doc.block(splitId)).toBeTruthy();
				expect(adaEditor.doc.textOf(splitId)).toBe(' World');
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);

				expect(adaReview.rejectAll()).toBe(true);
				await vi.waitFor(async () => {
					expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
					expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
						'before',
						'Hello World',
						'after'
					]);
				});
			} finally {
				cleanup();
			}
		}

		// Attack (b): directly write merge claim { m: splitId } into before's CONTENT_NODE
		{
			const roomName = 'v9-review-r2-p0-malicious-claim';
			const { adaEditor, adaReview, peerBackend, peerEditor, cleanup } =
				await setupAdaAndSuggestPeer(roomName, 'r2-p0-mal-claim', THREE_BLOCKS, 'mallory');
			try {
				peerEditor.setSelection(caret('p1', 5));
				expect(splitBlock(peerEditor)).toBe(true);
				peerBackend.stopCapturing();

				const splitId = peerEditor.doc.order()[2]!;
				await vi.waitFor(() => {
					expect(adaEditor.doc.block(splitId)).toBeTruthy();
					expect(adaEditor.doc.textOf(splitId)).toBe(' World');
				});
				expect(await suggestRefusals(roomName, 'mallory')).toEqual([]);

				const malDoc = peerBackend.ydoc as unknown as EngineDoc;
				const writer = findMintedWriter(malDoc, 'mallory');
				const prevClient = malDoc.clientID;
				malDoc.clientID = writer;
				try {
					malDoc.transact(() => {
						const beforeNode = malDoc.get(REGISTRY_KEY).getAttr('p0') as EngineNode;
						const beforeContent = beforeNode.getAttr(CONTENT) as EngineNode;
						beforeContent.insert(beforeContent.length, [{ m: splitId }]);
					});
				} finally {
					malDoc.clientID = prevClient;
				}

				await vi.waitFor(async () => {
					const refs = await suggestRefusals(roomName, 'mallory');
					expect(refs.length).toBeGreaterThanOrEqual(1);
				});
				expect(adaEditor.doc.textOf('p0')).toBe('before');
				expect(adaEditor.doc.textOf(splitId)).toBe(' World');
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);

				expect(adaReview.rejectAll()).toBe(true);
				await vi.waitFor(async () => {
					expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
					expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
						'before',
						'Hello World',
						'after'
					]);
				});
			} finally {
				cleanup();
			}
		}
	});

	it('P1: toggleMark(bold) on tail of own split emits pending format suggestion with 0 refusals and rejectAll clears cleanly', async () => {
		const roomName = 'v9-review-r2-p1-split-bold';
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] }]
		};
		const { adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
			await setupAdaAndSuggestPeer(roomName, 'r2-p1-bold', initial);
		try {
			peerEditor.setSelection(caret('p1', 5));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			const splitId = peerEditor.doc.order()[1]!;
			expect(peerEditor.doc.textOf(splitId)).toBe(' World');

			peerEditor.setSelection(rangeSelection(point(splitId, 1), point(splitId, 6)));
			expect(toggleMark(peerEditor, 'bold')).toBe(true);
			peerBackend.stopCapturing();

			// Format is proposed via fmt/, NOT directly mutated on the split block's runs
			expect(peerEditor.doc.marksAt(point(splitId, 2)).bold).toBeFalsy();

			await vi.waitFor(() => {
				expect(
					adaReview
						.changes()
						.some((c) => c.kind === 'format' && c.text === 'World' && c.marks?.bold === true)
				).toBe(true);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

			expect(adaReview.rejectAll()).toBe(true);
			await vi.waitFor(async () => {
				expect(adaReview.changes()).toEqual([]);
				expect(peerReview.changes()).toEqual([]);
				expect(adaEditor.doc.toJSON().children).toEqual([
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] }
				]);
				expect(peerEditor.doc.toJSON().children).toEqual(adaEditor.doc.toJSON().children);
				expect((await inRoom(roomName, (r) => r.read())).children).toEqual(
					adaEditor.doc.toJSON().children
				);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it('P2-1: setMode("edit") and mode = "edit" are blocked under access: "suggest" with 0 refusals and zero divergence', async () => {
		const roomName = 'v9-review-r2-p2-1-mode-guard';
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }]
		};
		const { adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
			await setupAdaAndSuggestPeer(roomName, 'r2-p2-1', initial);
		try {
			expect(peerReview.mode).toBe('suggest');

			peerReview.setMode('edit');
			expect(peerReview.mode).toBe('suggest');
			expect(peerReview.suggesting).toBe(true);

			peerReview.mode = 'edit';
			expect(peerReview.mode).toBe('suggest');
			expect(peerReview.suggesting).toBe(true);

			peerReview.suggesting = false;
			expect(peerReview.mode).toBe('suggest');
			expect(peerReview.suggesting).toBe(true);

			peerEditor.setSelection(caret('p1', 5));
			expect(insertText(peerEditor, ' RAW')).toBe(true);
			peerBackend.stopCapturing();

			await vi.waitFor(() => {
				expect(adaReview.changes().some((c) => c.kind === 'insert' && c.text === ' RAW')).toBe(
					true
				);
				expect(peerEditor.doc.toJSON()).toEqual(adaEditor.doc.toJSON());
			});
			expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual(['Hello']);
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});
});

describe('v9.4 Opus Round-3 room-guard regressions through DocumentRoom(access: "suggest")', () => {
	const suggestRefusals = async (roomName: string, user?: string) =>
		inRoom(roomName, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason === 'suggest-only' &&
					(user === undefined || (x.detail as { user?: string } | undefined)?.user === user)
			)
		);

	const textsOf = (doc: JsonDoc): string[] =>
		doc.children.map((b) => (b.runs ?? []).map((r) => ('text' in r ? r.text : '')).join(''));

	const findMintedWriter = (ydoc: EngineDoc, userId: string): number => {
		const attr = ydoc.get(ATTRIBUTION_ROOT);
		for (const key of attr.attrKeys()) {
			if (!key.startsWith(CLIENT_PREFIX)) continue;
			if (attr.getAttr(key) !== userId) continue;
			const w = Number(key.slice(CLIENT_PREFIX.length));
			if (w !== ydoc.clientID) return w;
		}
		throw new Error(`No minted writer found for ${userId}`);
	};

	const setupRoom = async (roomName: string, tag: string, initial: JsonDoc, peerId = 'sam') => {
		const adaBackend = createCrdtBackend({ initial });
		const adaEditor = createEditor({
			backend: adaBackend,
			plugins: [reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'edit' })]
		});
		const adaReview = getReviewController(adaEditor)!;
		let adaSynced = false;
		const adaSync = connectSync(adaBackend, {
			room: roomName,
			url: peerWsUrl(`ada-${tag}`),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: 'ada', access: 'write', replica: String(adaBackend.ydoc.clientID) },
			onSynced: () => {
				adaSynced = true;
			}
		});
		const offAda = applyRoomAccess(adaEditor, adaSync);
		const expectedTexts = textsOf(initial);
		await vi.waitFor(() => expect(adaSynced).toBe(true));
		await vi.waitFor(async () => {
			expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual(expectedTexts);
		});

		const peerBackend = createCrdtBackend();
		const peerEditor = createEditor({
			backend: peerBackend,
			plugins: [reviewPlugin({ user: { id: peerId, name: peerId }, mode: 'edit' })]
		});
		const peerReview = getReviewController(peerEditor)!;
		let peerSynced = false;
		const peerSync = connectSync(peerBackend, {
			room: roomName,
			url: peerWsUrl(`${peerId}-${tag}`),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: { user: peerId, access: 'suggest', replica: String(peerBackend.ydoc.clientID) },
			onSynced: () => {
				peerSynced = true;
			}
		});
		const offPeer = applyRoomAccess(peerEditor, peerSync);
		await vi.waitFor(() => {
			expect(peerSynced).toBe(true);
			expect(peerSync.access).toBe('suggest');
			expect(peerReview.mode).toBe('suggest');
			expect(textsOf(peerEditor.doc.toJSON())).toEqual(expectedTexts);
		});

		const cleanup = () => {
			offPeer();
			offAda();
			peerEditor.destroy();
			adaEditor.destroy();
			peerSync.destroy();
			adaSync.destroy();
			peerBackend.destroy();
			adaBackend.destroy();
		};
		return { adaBackend, adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup };
	};

	const baseInitial = (): JsonDoc => ({
		children: [
			{ id: 'p0', type: 'paragraph', runs: [{ text: 'before' }] },
			{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] },
			{ id: 'p2', type: 'paragraph', runs: [{ text: 'after' }] }
		]
	});

	it('P0 bypasses 1-4: malicious suggest-only frames (registry delete, origin-before-boundary self-claim+del, nonce tamper, foreign split boundary) are all stripped and Ada keeps all text', async () => {
		const attacks: Array<{
			name: string;
			needsSplit: boolean;
			useRawClient?: boolean;
			attack: (malDoc: EngineDoc, splitId: string | null, writer: number) => void;
		}> = [
			{
				name: 'registry-delete',
				needsSplit: true,
				attack: (malDoc, splitId) => {
					malDoc.transact(() => {
						malDoc.get(REGISTRY_KEY).deleteAttr(splitId!);
					});
				}
			},
			{
				name: 'self-claim-plus-del',
				needsSplit: true,
				attack: (malDoc, splitId, writer) => {
					malDoc.transact(() => {
						const p1Node = malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode;
						const p1Content = p1Node.getAttr(CONTENT) as EngineNode;
						const splitNode = malDoc.get(REGISTRY_KEY).getAttr(splitId!) as EngineNode;
						p1Content.insert(5, [{ m: splitId! }]);
						splitNode.setAttr(`${DEL_PREFIX}${writer}`, true);
					});
				}
			},
			{
				name: 'nonce-tamper',
				needsSplit: true,
				attack: (malDoc, splitId, writer) => {
					malDoc.transact(() => {
						const splitNode = malDoc.get(REGISTRY_KEY).getAttr(splitId!) as EngineNode;
						splitNode.setAttr(NONCE, 999);
						splitNode.setAttr(`${DEL_PREFIX}${writer}`, true);
					});
				}
			},
			{
				name: 'nonce-delete',
				needsSplit: true,
				attack: (malDoc, splitId) => {
					malDoc.transact(() => {
						const splitNode = malDoc.get(REGISTRY_KEY).getAttr(splitId!) as EngineNode;
						splitNode.deleteAttr(NONCE);
					});
				}
			},
			{
				name: 'foreign-boundary',
				needsSplit: false,
				attack: (malDoc) => {
					malDoc.transact(() => {
						const p1Node = malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode;
						const p2Node = malDoc.get(REGISTRY_KEY).getAttr('p2') as EngineNode;
						const p1Content = p1Node.getAttr(CONTENT) as EngineNode;
						const p2Nonce = p2Node.getAttr(NONCE);
						p1Content.insert(0, [{ s: 'p2', n: p2Nonce }]);
					});
				}
			},
			{
				name: 'root-suggest-hold',
				needsSplit: false,
				attack: (malDoc) => {
					const p1Node = malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode;
					const p1Content = p1Node.getAttr(CONTENT) as EngineNode & {
						_start?: { id: { client: number; clock: number }; length: number } | null;
					};
					const first = p1Content._start!;
					malDoc.transact(() => {
						malDoc.get(SUGGEST_ROOT).hold([first.id.client, first.id.clock, first.length]);
					});
				}
			},
			{
				name: 'root-attribution-hold',
				needsSplit: false,
				attack: (malDoc) => {
					const p1Node = malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode;
					const p1Content = p1Node.getAttr(CONTENT) as EngineNode & {
						_start?: { id: { client: number; clock: number }; length: number } | null;
					};
					const first = p1Content._start!;
					malDoc.transact(() => {
						malDoc.get(ATTRIBUTION_ROOT).hold([first.id.client, first.id.clock, first.length]);
					});
				}
			},
			{
				name: 'retype-split-to-columns',
				needsSplit: true,
				attack: (malDoc, splitId) => {
					malDoc.transact(() => {
						const splitNode = malDoc.get(REGISTRY_KEY).getAttr(splitId!) as EngineNode;
						splitNode.setAttr(TYPE, 'columns');
					});
				}
			},
			{
				name: 'brick-content-payload',
				needsSplit: false,
				useRawClient: true,
				attack: (malDoc) => {
					malDoc.transact(() => {
						const p1Node = malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode;
						const p1Content = p1Node.getAttr(CONTENT) as EngineNode;
						p1Content.insert(2, [7]);
					});
				}
			},
			{
				name: 'multi-elem-foreign-boundary',
				needsSplit: true,
				attack: (malDoc, splitId) => {
					malDoc.transact(() => {
						const p1Node = malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode;
						const p2Node = malDoc.get(REGISTRY_KEY).getAttr('p2') as EngineNode;
						const p1Content = p1Node.getAttr(CONTENT) as EngineNode;
						const p2Nonce = p2Node.getAttr(NONCE);
						p1Content.insert(0, [
							{ s: splitId!, n: -1 },
							{ s: 'p2', n: p2Nonce }
						]);
					});
				}
			},
			{
				name: 'multi-elem-hidden-merge',
				needsSplit: true,
				attack: (malDoc, splitId) => {
					malDoc.transact(() => {
						const p0Node = malDoc.get(REGISTRY_KEY).getAttr('p0') as EngineNode;
						const p0Content = p0Node.getAttr(CONTENT) as EngineNode;
						p0Content.insert(0, [{ s: splitId!, n: -1 }, { m: 'p1' }]);
					});
				}
			}
		];

		for (const { name, needsSplit, useRawClient, attack } of attacks) {
			const roomName = `v9-review-r3-p0-${name}`;
			const { adaEditor, adaReview, peerBackend, peerEditor, cleanup } = await setupRoom(
				roomName,
				`r3-${name}`,
				baseInitial(),
				'mallory'
			);
			let rawClient: RawClient | null = null;
			try {
				let splitId: string | null = null;
				if (needsSplit) {
					peerEditor.setSelection(caret('p1', 5));
					expect(splitBlock(peerEditor)).toBe(true);
					peerBackend.stopCapturing();
					splitId = peerEditor.doc.order()[2]!;
					await vi.waitFor(() => {
						expect(adaEditor.doc.block(splitId!)).toBeTruthy();
						expect(adaEditor.doc.textOf(splitId!)).toBe(' World');
					});
				} else {
					// Mint a writer via an innocuous typing suggestion first so Mallory has a bound writer.
					peerEditor.setSelection(caret('p0', 6));
					expect(insertText(peerEditor, '!')).toBe(true);
					peerBackend.stopCapturing();
					await vi.waitFor(() => expect(adaEditor.doc.textOf('p0')).toBe('before!'));
				}
				expect(await suggestRefusals(roomName, 'mallory')).toEqual([]);

				const baseMalDoc = peerBackend.ydoc as unknown as EngineDoc;
				const writer = findMintedWriter(baseMalDoc, 'mallory');
				let targetDoc = baseMalDoc;
				if (useRawClient) {
					rawClient = await RawClient.connect(roomName, undefined, {
						user: 'mallory',
						access: 'suggest'
					});
					await vi.waitFor(() => expect(rawClient!.synced).toBe(true));
					targetDoc = rawClient.doc as unknown as EngineDoc;
				}
				const prevClient = targetDoc.clientID;
				targetDoc.clientID = writer;
				try {
					attack(targetDoc, splitId, writer);
				} finally {
					targetDoc.clientID = prevClient;
				}

				await vi.waitFor(async () => {
					const refs = await suggestRefusals(roomName, 'mallory');
					expect(refs.length).toBeGreaterThanOrEqual(1);
				});

				// Canonical room and Ada keep EVERY character of Ada's text.
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);
				expect(adaReview.rejectAll()).toBe(true);
				await vi.waitFor(async () => {
					expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
					expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
						'before',
						'Hello World',
						'after'
					]);
				});
			} finally {
				rawClient?.close();
				cleanup();
			}
		}
	});

	it('P1-A: legitimate merge-back, split-delete, and self-reject succeed with 0 refusals after Ada previously merged p1 into p0', async () => {
		const roomName = 'v9-review-r3-p1a-merged-source';
		const { adaBackend, adaEditor, peerBackend, peerEditor, peerReview, cleanup } = await setupRoom(
			roomName,
			'r3-p1a',
			baseInitial(),
			'sam'
		);
		try {
			// Ada Backspace-merges p1 into p0 -> "beforeHello World" / "after"
			adaEditor.setSelection(caret('p1', 0));
			expect(deleteBackward(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			await vi.waitFor(() => {
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['beforeHello World', 'after']);
			});

			// 1) Sam splits inside p1's stream (displayed in p0) at "beforeHel|lo World" then presses Backspace
			peerEditor.setSelection(caret('p0', 9));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();
			const split1 = peerEditor.doc.order()[1]!;
			await vi.waitFor(() => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHel', 'lo World', 'after']);
			});
			peerEditor.setSelection(caret(split1, 0));
			expect(deleteBackward(peerEditor)).toBe(true);
			peerBackend.stopCapturing();
			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['beforeHello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'beforeHello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

			// 2) Sam splits again and calls self rejectAll()
			peerEditor.setSelection(caret('p0', 9));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();
			await vi.waitFor(() => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHel', 'lo World', 'after']);
			});
			expect(peerReview.rejectAll()).toBe(true);
			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['beforeHello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'beforeHello World',
					'after'
				]);
			});
			// 3) Sam splits again and deletes the split block (must propose delete of "lo World" and merge back into p0 with 0 refusals)
			peerEditor.setSelection(caret('p0', 9));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();
			const split3 = peerEditor.doc.order()[1]!;
			await vi.waitFor(() => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHel', 'lo World', 'after']);
			});
			expect(deleteBlocks(peerEditor, [split3])).toBe(true);
			peerBackend.stopCapturing();
			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHello World', 'after']);
				expect(peerReview.changes().some((c) => c.kind === 'delete' && c.text === 'lo World')).toBe(
					true
				);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'beforeHello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it('P1-B: splitting above an earlier merge by Ada (plus reject and undo) succeeds with 0 refusals and zero divergence', async () => {
		const roomName = 'v9-review-r3-p1b-split-above-merge';
		const { adaBackend, adaEditor, peerBackend, peerEditor, peerReview, cleanup } = await setupRoom(
			roomName,
			'r3-p1b',
			baseInitial(),
			'sam'
		);
		try {
			// Ada presses Enter at "Hello| World", then Backspace (p1 now holds a live { m } claim)
			adaEditor.setSelection(caret('p1', 5));
			expect(splitBlock(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			const adaSplit = adaEditor.doc.order()[2]!;
			adaEditor.setSelection(caret(adaSplit, 0));
			expect(deleteBackward(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			await vi.waitFor(() => {
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			});

			// 1) Sam splits p1 ABOVE Ada's { m } claim at "He|llo World" -> splitAt relocates Ada's { m }
			peerEditor.setSelection(caret('p1', 2));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();
			await vi.waitFor(() => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'He', 'llo World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'He', 'llo World', 'after']);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

			// 2) Sam undoes the split -> restores Ada's { m } claim back onto p1 cleanly with 0 refusals
			expect(peerEditor.undo()).toBe(true);
			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

			// 3) Sam splits above Ada's { m } claim again, then self-rejects via rejectAll()
			peerEditor.setSelection(caret('p1', 2));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();
			await vi.waitFor(() => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'He', 'llo World', 'after']);
			});
			expect(peerReview.rejectAll()).toBe(true);
			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it('Round-4 Blocker #1: splitting above TWO or more earlier merges by Ada (multi-claim item) never scrambles or refuses', async () => {
		const roomName = 'v9-review-r4-multi-claim-split';
		const { adaBackend, adaEditor, adaReview, peerBackend, peerEditor, peerReview, cleanup } =
			await setupRoom(roomName, 'r4-b1', baseInitial(), 'sam');
		try {
			// Exact Opus repro: Ada presses Enter+Backspace at p1@2, then at p1@7 -> p1 holds 2 claims
			adaEditor.setSelection(caret('p1', 2));
			expect(splitBlock(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			const sA = adaEditor.doc.order()[2]!;
			adaEditor.setSelection(caret(sA, 0));
			expect(deleteBackward(adaEditor)).toBe(true);
			adaBackend.stopCapturing();

			adaEditor.setSelection(caret('p1', 7));
			expect(splitBlock(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			const sB = adaEditor.doc.order()[2]!;
			adaEditor.setSelection(caret(sB, 0));
			expect(deleteBackward(adaEditor)).toBe(true);
			adaBackend.stopCapturing();

			await vi.waitFor(() => {
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			});

			// Sam presses Enter at p1@1 -> splitAt moves BOTH claims in one ContentAny item [{m:sA},{m:sB}]
			peerEditor.setSelection(caret('p1', 1));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'H', 'ello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'H', 'ello World', 'after']);
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before',
					'Hello World',
					'after'
				]);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

			// Undo restores exact text with 0 refusals
			expect(peerEditor.undo()).toBe(true);
			await vi.waitFor(async () => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);

			// Merge p1 into p0 AND p2 into p0 -> split at multiple offsets -> rejectAll cleanly restores exact text
			adaEditor.setSelection(caret('p1', 0));
			expect(deleteBackward(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			adaEditor.setSelection(caret('p2', 0));
			expect(deleteBackward(adaEditor)).toBe(true);
			adaBackend.stopCapturing();
			await vi.waitFor(() => {
				expect(textsOf(peerEditor.doc.toJSON())).toEqual(['beforeHello Worldafter']);
			});

			for (const off of [2, 6, 8, 12, 18]) {
				peerEditor.setSelection(caret('p0', off));
				expect(splitBlock(peerEditor)).toBe(true);
				peerBackend.stopCapturing();
				await vi.waitFor(() => {
					expect(textsOf(adaEditor.doc.toJSON())).toEqual([
						'beforeHello Worldafter'.slice(0, off),
						'beforeHello Worldafter'.slice(off)
					]);
				});
				expect(adaReview.rejectAll()).toBe(true);
				await vi.waitFor(async () => {
					expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforeHello Worldafter']);
					expect(textsOf(peerEditor.doc.toJSON())).toEqual(['beforeHello Worldafter']);
					expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
						'beforeHello Worldafter'
					]);
				});
			}
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it('Round-4 Blocker #6: huge delete range on an owned client runs in O(actual structs) without stalling', () => {
		const doc = new Y.Doc();
		const ds = Y.createIdSet();
		ds.add(42, 0, 1e12);
		const res = suggestOnly(doc, { structs: [], ds }, new Set(), (c) => c === 42, 1);
		expect(res.strip.size).toBe(0);
		expect(res.deletes.isEmpty()).toBe(true);
	});

	it('Round-5 #1: offline type+undo+type AND offline split+undo+redo reconnect with 0 refusals', async () => {
		const roomName = 'v9-review-r5-offline-undo-redo';
		const { adaEditor, peerBackend, cleanup } = await setupRoom(
			roomName,
			'r5-offline',
			baseInitial(),
			'sam'
		);
		const offBackend = createCrdtBackend();
		Y.applyUpdate(offBackend.ydoc, Y.encodeStateAsUpdate(peerBackend.ydoc), 'remote');
		const offEditor = createEditor({
			backend: offBackend,
			plugins: [reviewPlugin({ user: { id: 'sam', name: 'Sam' }, mode: 'suggest' })]
		});
		getReviewController(offEditor)!.setAccess('suggest');
		try {
			// Offline 1: type 'abc', undo, type 'xyz'
			offEditor.setSelection(caret('p0', 6));
			expect(insertText(offEditor, 'abc')).toBe(true);
			offBackend.stopCapturing();
			expect(offEditor.undo()).toBe(true);
			offEditor.setSelection(caret('p0', 6));
			expect(insertText(offEditor, 'xyz')).toBe(true);
			offBackend.stopCapturing();

			// Offline 2: split 'Hello| World', undo, redo
			offEditor.setSelection(caret('p1', 5));
			expect(splitBlock(offEditor)).toBe(true);
			offBackend.stopCapturing();
			expect(offEditor.undo()).toBe(true);
			expect(offEditor.redo()).toBe(true);

			let synced = false;
			const offSync = connectSync(offBackend, {
				room: roomName,
				url: peerWsUrl('sam-r5-offline-reconn'),
				offline: false,
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
				params: { user: 'sam', access: 'suggest', replica: String(offBackend.ydoc.clientID) },
				onSynced: () => {
					synced = true;
				}
			});
			try {
				await vi.waitFor(() => {
					expect(synced).toBe(true);
					expect(textsOf(adaEditor.doc.toJSON())).toEqual([
						'beforexyz',
						'Hello',
						' World',
						'after'
					]);
				});
				expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
			} finally {
				offSync.destroy();
			}
		} finally {
			offEditor.destroy();
			offBackend.destroy();
			cleanup();
		}
	});

	it('Round-5 #2 (P0): future foreign delete range past held clock is dropped and never deletes Ada next typing', async () => {
		const roomName = 'v9-review-r5-future-foreign-del';
		const { adaBackend, adaEditor, cleanup } = await setupRoom(
			roomName,
			'r5-future-del',
			baseInitial(),
			'mallory'
		);
		const raw = await RawClient.connect(roomName, undefined, {
			user: 'mallory',
			access: 'suggest'
		});
		try {
			await vi.waitFor(() => expect(raw.synced).toBe(true));
			const adaClient = adaBackend.ydoc.clientID;
			const adaClock =
				Y.decodeStateVector(Y.encodeStateVector(adaBackend.ydoc)).get(adaClient) ?? 0;
			const ds = Y.createIdSet();
			ds.add(adaClient, adaClock, 100_000);
			raw.send(E.frame(E.messageSync, (e) => crdt.sync.writeUpdate(e, deletesUpdate(ds))));

			await vi.waitFor(async () => {
				expect((await suggestRefusals(roomName, 'mallory')).length).toBeGreaterThanOrEqual(1);
			});

			adaEditor.setSelection(caret('p0', 6));
			expect(insertText(adaEditor, ' FUTURE')).toBe(true);
			adaBackend.stopCapturing();
			await vi.waitFor(async () => {
				expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
					'before FUTURE',
					'Hello World',
					'after'
				]);
			});
			expect(adaEditor.doc.textOf('p0')).toBe('before FUTURE');
		} finally {
			raw.close();
			cleanup();
		}
	});

	it('Round-5 #3: waiting pendingStructs from another editor do NOT block suggest-only typing or splits', async () => {
		const roomName = 'v9-review-r5-editor-pending';
		const { adaBackend, adaEditor, peerBackend, peerEditor, cleanup } = await setupRoom(
			roomName,
			'r5-pending',
			baseInitial(),
			'sam'
		);
		const adaRaw = await RawClient.connect(roomName, undefined, {
			user: 'ada',
			access: 'write'
		});
		try {
			await vi.waitFor(() => expect(adaRaw.synced).toBe(true));
			const offlineAda = crdt.createDoc();
			Y.applyUpdate(offlineAda, Y.encodeStateAsUpdate(adaBackend.ydoc));
			offlineAda.transact(() => {
				const p2Content = (offlineAda.get(REGISTRY_KEY).getAttr('p2') as EngineNode).getAttr(
					CONTENT
				) as EngineNode;
				p2Content.insert(5, '1');
			});
			const sv1 = Y.encodeStateVector(offlineAda);
			offlineAda.transact(() => {
				const p2Content = (offlineAda.get(REGISTRY_KEY).getAttr('p2') as EngineNode).getAttr(
					CONTENT
				) as EngineNode;
				p2Content.insert(6, '2');
			});
			const u2 = Y.encodeStateAsUpdate(offlineAda, sv1);
			adaRaw.send(E.frame(E.messageSync, (e) => crdt.sync.writeUpdate(e, u2)));
			await vi.waitFor(async () => {
				expect(await inRoom(roomName, (r) => r.doc?.store.pendingStructs !== null)).toBe(true);
			});

			peerEditor.setSelection(caret('p0', 6));
			expect(insertText(peerEditor, ' OK')).toBe(true);
			peerBackend.stopCapturing();
			peerEditor.setSelection(caret('p1', 5));
			expect(splitBlock(peerEditor)).toBe(true);
			peerBackend.stopCapturing();

			await vi.waitFor(() => {
				expect(textsOf(adaEditor.doc.toJSON())).toEqual(['before OK', 'Hello', ' World', 'after']);
			});
			expect(await suggestRefusals(roomName, 'sam')).toEqual([]);
		} finally {
			adaRaw.close();
			cleanup();
		}
	});

	it('Round-6 (P0): overlapping struct tail bypass (["x", 7] / ["x", {m:"p1"}]) is stripped while honest overlapping text passes', async () => {
		const roomName = 'v9-review-r6-overlap-tail';
		const { adaEditor, peerBackend, peerEditor, cleanup } = await setupRoom(
			roomName,
			'r6-overlap',
			baseInitial(),
			'mallory'
		);
		const raw = await RawClient.connect(roomName, undefined, {
			user: 'mallory',
			access: 'suggest'
		});
		try {
			await vi.waitFor(() => expect(raw.synced).toBe(true));
			// Mallory types one character 'x' so the room holds (writer, clock)
			peerEditor.setSelection(caret('p0', 6));
			expect(insertText(peerEditor, 'x')).toBe(true);
			peerBackend.stopCapturing();
			await vi.waitFor(() => expect(adaEditor.doc.textOf('p0')).toBe('beforex'));
			expect(await suggestRefusals(roomName, 'mallory')).toEqual([]);

			const malDoc = peerBackend.ydoc as unknown as EngineDoc;
			const writer = findMintedWriter(malDoc, 'mallory');
			// Find the clock of Mallory's 'x' in p0's content
			const p0Content = (malDoc.get(REGISTRY_KEY).getAttr('p0') as EngineNode).getAttr(
				CONTENT
			) as EngineNode & {
				_start?: {
					id: { client: number; clock: number };
					right?: unknown;
					content?: { str?: string };
				} | null;
			};
			let xClock: number | null = null;
			for (let it: typeof p0Content._start = p0Content._start; it; it = it.right as typeof it) {
				if (it.id.client === writer && it.content?.str === 'x') {
					xClock = it.id.clock;
					break;
				}
			}
			expect(xClock).not.toBeNull();

			const buildPreXDoc = () => {
				const preDoc = crdt.createDoc();
				const dec = Y.decodeUpdate(Y.encodeStateAsUpdate(raw.doc));
				const kept = dec.structs.filter((s) => !(s.id.client === writer && s.id.clock >= xClock!));
				const encBase = new Y.UpdateEncoder();
				const byClient = new Map<number, typeof kept>();
				for (const s of kept) {
					const list = byClient.get(s.id.client) ?? [];
					list.push(s);
					byClient.set(s.id.client, list);
				}
				bin.writeVarUint(encBase.restEncoder, byClient.size);
				for (const [c, run] of byClient) {
					bin.writeVarUint(encBase.restEncoder, run.length);
					encBase.writeClient(c);
					bin.writeVarUint(encBase.restEncoder, run[0]!.id.clock);
					for (const s of run) s.write(encBase, 0, 0);
				}
				Y.writeIdSet(encBase, Y.createIdSet());
				Y.applyUpdate(preDoc, encBase.toUint8Array());
				return preDoc;
			};

			// Craft two malicious overlapping ContentAny items starting at xClock (same clock as 'x'!):
			// (1) ['x', 7] (brick payload) and (2) ['x', { m: 'p1' }] (hidden merge)
			for (const tail of [7, { m: 'p1' }] as const) {
				const preDoc = buildPreXDoc();
				const svPre = Y.encodeStateVector(preDoc);
				const prevC = preDoc.clientID;
				preDoc.clientID = writer;
				try {
					preDoc.transact(() => {
						const cNode = (preDoc.get(REGISTRY_KEY).getAttr('p0') as EngineNode).getAttr(
							CONTENT
						) as EngineNode;
						cNode.insert(6, ['x', tail]);
					});
				} finally {
					preDoc.clientID = prevC;
				}
				const evilUpdate = Y.encodeStateAsUpdate(preDoc, svPre);
				raw.send(E.frame(E.messageSync, (e) => crdt.sync.writeUpdate(e, evilUpdate)));
			}

			await vi.waitFor(async () => {
				expect((await suggestRefusals(roomName, 'mallory')).length).toBeGreaterThanOrEqual(2);
			});

			// Canonical room and Ada remain completely intact and readable (no throw, no merge)
			expect(textsOf(await inRoom(roomName, (r) => r.read()))).toEqual([
				'before',
				'Hello World',
				'after'
			]);
			expect(textsOf(adaEditor.doc.toJSON())).toEqual(['beforex', 'Hello World', 'after']);

			// Honest overlapping plain-text frame ('xy' at xClock) STILL passes with 0 new refusals!
			const beforeRefs = (await suggestRefusals(roomName, 'mallory')).length;
			const preDoc = buildPreXDoc();
			const svPre = Y.encodeStateVector(preDoc);
			const prevC = preDoc.clientID;
			preDoc.clientID = writer;
			try {
				preDoc.transact(() => {
					const cNode = (preDoc.get(REGISTRY_KEY).getAttr('p0') as EngineNode).getAttr(
						CONTENT
					) as EngineNode;
					cNode.insert(6, 'xy');
				});
			} finally {
				preDoc.clientID = prevC;
			}
			raw.send(
				E.frame(E.messageSync, (e) =>
					crdt.sync.writeUpdate(e, Y.encodeStateAsUpdate(preDoc, svPre))
				)
			);
			await vi.waitFor(() => expect(adaEditor.doc.textOf('p0')).toBe('beforexy'));
			expect((await suggestRefusals(roomName, 'mallory')).length).toBe(beforeRefs);
		} finally {
			raw.close();
			cleanup();
		}
	});
});

it('suggest-only accepts a marked append to the end of a merged cell', () => {
	const a = createCrdtBackend({
		initial: {
			children: [
				{
					id: 't',
					type: 'table',
					data: { columns: [{ id: 'x' }, { id: 'y' }] },
					children: [
						{
							id: 'r',
							type: 'tableRow',
							children: ['x', 'y'].map((id) => ({
								id,
								type: 'tableCell',
								data: { column: id },
								runs: [{ text: id }]
							}))
						}
					]
				}
			]
		}
	});
	a.commit([{ op: 'merge', from: 'y', into: 'x' }]);
	const room = loadDocument(a.encodeState(), {
		actor: { id: 'writer' },
		semantics: defaultSemantics
	});
	try {
		expect(room.facade.blockText('x')).toBe('xy');
		const s = suggestionsOf(room.facade);
		const id = s.open({ label: 'review' });
		s.apply(id, room.facade.prepare.insertText('x', 2, 'Y', { bold: true }));
		const frame = Y.decodeUpdate(Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(a.ydoc)));
		const writer = s.records().find((r) => r.id === id)!.writer;
		const checked = suggestOnly(
			a.ydoc,
			frame,
			new Set(),
			(client) => client === writer,
			room.doc.clientID
		);
		expect(frame.structs.some((item) => item.id.client === writer)).toBe(true);
		expect(checked.strip.has(writer)).toBe(false);

		expect(room.facade.blockText('x')).toBe('xyY');
	} finally {
		room.destroy();
		a.destroy();
	}
});
