import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';
import { frame } from '../../../dist/crdt/protocols/envelope.js';
import { writeAccess, writeReadOnly } from '../../../dist/crdt/protocols/auth.js';
import { messageAuth, messageSync, messageSaved } from '../../../dist/crdt/providers/room.js';
import { bindSync } from '../../../dist/crdt/protocols/sync.js';
import { Y } from '../../../dist/crdt/engine.js';
import { mountSurface, paragraph } from './harness.js';
import type { RoomCredentials } from '../src/protocol.js';

// The room's actual wire format, with delivery order under test control.
const wire = bindSync(Y);
const write = frame(messageAuth, (e) => writeAccess(e, 'write'));
const read = frame(messageAuth, (e) => writeReadOnly(e));
const step1 = frame(messageSync, (e) => wire.writeSyncStep1(e, new Y.Doc()));

test('room handshake and grant are independent, and only the server ack satisfies a server flush', async ({
	page
}) => {
	let send!: (bytes: Uint8Array) => void;
	await page.routeWebSocket('wss://room.example/**', (ws) => {
		send = (bytes) => ws.send(Buffer.from(bytes));
	});
	const surface = await mountSurface(page, { mode: 'full' });
	const { client } = surface;
	await surface.open({
		docKey: 'a',
		doc: { children: [paragraph('p', 'init')] },
		collab: {
			mode: 'webview',
			room: 'published',
			url: 'wss://room.example',
			initialAccess: 'write'
		}
	});
	await surface.state((s) => s.collab.connectionState === 'connected');
	send(step1);
	await surface.state((s) => s.collab.roomSynced);
	expect(client.getState().collab.accessConfirmed).toBe('pending');
	expect((await client.patchDocumentData({ title: 'bad' })).committed).toBe(false);
	expect((await client.exportDoc('json')).children).toEqual([]);
	send(write);
	await surface.state((s) => !s.doc.readonly);
	expect((await client.patchDocumentData({ title: 'ok' })).committed).toBe(true);
	const dirty = await surface.state((s) => s.collab.pendingWrites > 0);
	expect(dirty.collab.saved).toBe(false);
	const server = new Y.Doc();
	Y.applyUpdate(server, await client.exportDoc('yjs'));
	let delivered = false;
	const pending = client.prepareToClose({ barrier: 'server' }).then((result) => {
		delivered = true;
		return result;
	});
	await surface.state((s) => s.doc.readonly);
	send(frame(messageSaved, (e) => wire.writeSaved(e, new Y.Doc())));
	await client.getDocumentData();
	expect(delivered).toBe(false);
	send(frame(messageSaved, (e) => wire.writeSaved(e, server, server.store.ds)));
	expect((await pending).doc.data?.title).toBe('ok');
	expect(client.getState().collab.saved).toBe(true);
	client.resumeEditing();
	await surface.state((s) => !s.doc.readonly);
	send(read);
	await surface.state((s) => s.doc.readonly && s.collab.accessConfirmed === 'read');
	expect((await client.patchDocumentData({ title: 'bad' })).committed).toBe(false);
	expect(surface.pageErrors).toEqual([]);
});

test('scoped IndexedDB commits, cold reload, explicit document and namespace deletion', async ({
	page
}) => {
	const surface = await mountSurface(page, { mode: 'full' });
	const { client } = surface;
	const open = async (storageNamespace: string, room = 'r') => {
		await surface.open({
			docKey: storageNamespace + room,
			collab: { mode: 'webview', room, storageNamespace }
		});
		await surface.state((s) => s.collab.localReady && !s.doc.readonly);
		return (await client.getDocumentData()).data.title;
	};
	const write = async (title: string) => {
		expect((await client.patchDocumentData({ title })).committed).toBe(true);
		expect((await client.flush({ barrier: 'local' })).doc.data?.title).toBe(title);
	};
	expect(await open('org:a')).toBeUndefined();
	await write('one');
	expect(await open('org:a:b')).toBeUndefined();
	await write('two');
	expect(await open('org:a')).toBe('one');
	await open('org:a', 'other');
	await write('three');
	client.close();
	await client.clearDocument({ storageNamespace: 'org:a', room: 'r' });
	expect(await open('org:a')).toBeUndefined();
	expect(await open('org:a', 'other')).toBe('three');
	client.close();
	await client.clearNamespace('org:a');
	expect(await open('org:a', 'other')).toBeUndefined();
	expect(await open('org:a:b')).toBe('two');
	expect(surface.pageErrors).toEqual([]);
});

test('a ticket refresh suspends redials, replaces the URL atomically and survives a reseed', async ({
	page
}) => {
	const urls: string[] = [];
	let refuse!: (code: number) => void;
	await page.routeWebSocket(/^wss:\/\/room\.example\//, (ws) => {
		urls.push(ws.url());
		refuse = (code) => void ws.close({ code, reason: 'renew' });
	});
	let refresh!: (value: RoomCredentials) => void;
	const surface = await mountSurface(page, {
		mode: 'full',
		events: {
			onTokenRequest: () =>
				new Promise<RoomCredentials>((resolve) => {
					refresh = resolve;
				})
		}
	});
	const { client } = surface;
	await surface.open({
		docKey: 'a',
		collab: { mode: 'webview', room: 'room', url: 'wss://room.example/old', token: 'old' }
	});
	await surface.state((s) => s.collab.connectionState === 'connected');
	refuse(4401);
	await surface.state((s) => s.collab.connectionState === 'refreshing');
	expect(client.getState().doc.readonly).toBe(true);
	expect(urls).toHaveLength(1);
	refresh({ url: 'wss://room.example/new', token: 'new' });
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(urls).toHaveLength(2);
	expect(urls[1]).toContain('/new/room?');
	expect(urls[1]).toContain('token=new');
	const old = client.session!;
	refuse(4410);
	await surface.state(
		(s) => client.current?.epoch === 2 && s.collab.connectionState === 'connected'
	);
	expect(old.signal.aborted).toBe(true);
	expect(urls.at(-1)).toContain('token=new');
	expect(urls.at(-1)).toContain('/new/room?');
	refuse(4413);
	await surface.state((s) => s.collab.refusal?.code === 4413);
	expect(client.getState().doc.readonly).toBe(true);
	client.retrySync();
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(client.getState().collab.accessConfirmed).toBe('pending');
	expect(surface.pageErrors).toEqual([]);
});

test('a read-only grant updates metadata access even if the effective access stays read-only', async ({
	page
}) => {
	let send!: (data: Uint8Array) => void;
	await page.routeWebSocket('wss://read.example/**', (ws) => {
		send = (data) => ws.send(Buffer.from(data));
	});
	const s = await mountSurface(page, { mode: 'full' });
	await s.open({
		docKey: 'r',
		collab: { mode: 'webview', room: 'reader', url: 'wss://read.example' }
	});
	await s.state((state) => state.collab.connectionState === 'connected');
	expect(s.client.getState().documentData.access).toBe('pending');
	send(read);
	const state = await s.state((state) => state.collab.accessConfirmed === 'read');
	expect(state.documentData.access).toBe('read');
	expect(state.doc.readonly).toBe(true);
	expect(state.collab.saved).toBe(false);
	expect((await s.client.patchDocumentData({ title: 'no' })).committed).toBe(false);
	await expect(s.client.flush({ barrier: 'server' })).rejects.toMatchObject({ code: 'command' });
});

test('setCredentials during a 4413 refusal waits for retrySync and dials the latest credentials', async ({
	page
}) => {
	const urls: string[] = [];
	let closeWs!: (code: number) => void;
	await page.routeWebSocket(/^wss:\/\/room\.example\//, (ws) => {
		urls.push(ws.url());
		closeWs = (code) => void ws.close({ code, reason: 'quota' });
	});
	const surface = await mountSurface(page, { mode: 'full' });
	const { client } = surface;
	await surface.open({
		docKey: 'quota',
		collab: { mode: 'webview', room: 'test', url: 'wss://room.example/previous', token: 'old' }
	});
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(urls).toHaveLength(1);
	expect(urls[0]).toContain('/previous/test');

	closeWs(4413);
	await surface.state((s) => s.collab.refusal?.code === 4413);
	// Rotating credentials during a refusal must store them without unsolicited dialing.
	client.setCredentials({ url: 'wss://room.example/next', token: 'fresh' });
	await client.getDocumentData();
	expect(urls).toHaveLength(1);

	// retrySync must dial the updated credentials, never /previous/test.
	client.retrySync();
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(urls).toHaveLength(2);
	expect(urls[1]).toContain('/next/test');
	expect(urls[1]).toContain('token=fresh');
	expect(surface.pageErrors).toEqual([]);
});

test('unavailable indexedDB with storageNamespace retains CRDT state across crash and reload', async ({
	page
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'indexedDB', {
			value: undefined,
			configurable: true
		});
	});
	await page.routeWebSocket('wss://offline-fallback.example/**', () => {});
	const surface = await mountSurface(page, { mode: 'full' });
	const { client } = surface;
	await surface.open({
		docKey: 'no-idb',
		collab: {
			mode: 'webview',
			room: 'fallback',
			storageNamespace: 'acct:1'
		}
	});
	await surface.state((s) => s.collab.localReady && !s.doc.readonly);
	expect(client.getState().collab.persistenceState).toBe('disabled');
	expect((await client.patchDocumentData({ title: 'Kept without IDB' })).committed).toBe(true);
	await client.flush();
	// Simulate crash and reload — retained CRDT state must restore the unpersisted edit.
	client.handleCrash();
	await page.reload();
	await surface.state((s) => s.collab.localReady && !s.doc.readonly);
	expect((await client.getDocumentData()).data.title).toBe('Kept without IDB');
	expect(surface.pageErrors).toEqual([]);
});

test('4413 retry never dials already-expired replacement credentials', async ({ page }) => {
	const urls: string[] = [];
	let closeWs!: (code: number) => void;
	await page.routeWebSocket(/^wss:\/\/room-exp\.example\//, (ws) => {
		urls.push(ws.url());
		closeWs = (code) => void ws.close({ code, reason: 'quota' });
	});
	let tokenRequests = 0;
	let resolveToken!: (creds: RoomCredentials) => void;
	const surface = await mountSurface(page, {
		mode: 'full',
		events: {
			onTokenRequest: () => {
				tokenRequests++;
				return new Promise<RoomCredentials>((resolve) => {
					resolveToken = resolve;
				});
			}
		}
	});
	const { client } = surface;
	await surface.open({
		docKey: 'exp-4413',
		collab: {
			mode: 'webview',
			room: 'test',
			url: 'wss://room-exp.example/v1',
			token: 't1',
			quota: 'manual'
		}
	});
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(urls).toHaveLength(1);

	closeWs(4413);
	await surface.state((s) => s.collab.refusal?.code === 4413);
	// Store expired credentials during refusal, then retrySync().
	client.setCredentials({
		url: 'wss://room-exp.example/v2',
		token: 'expired-stored',
		expiresAt: Date.now() - 10_000
	});
	client.retrySync();
	await expect.poll(() => tokenRequests).toBe(1);
	expect(urls).toHaveLength(1);

	// Answer the token request with STILL-EXPIRED credentials — must NOT dial.
	resolveToken({
		url: 'wss://room-exp.example/v3-expired',
		token: 'still-expired',
		expiresAt: Date.now() - 5_000
	});
	await expect.poll(() => tokenRequests).toBe(2);
	await client.getDocumentData();
	expect(urls).toHaveLength(1);

	// Now return valid credentials — connects once to /v4-valid.
	resolveToken({
		url: 'wss://room-exp.example/v4-valid',
		token: 'good',
		expiresAt: Date.now() + 60_000
	});
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(urls).toHaveLength(2);
	expect(urls[1]).toContain('/v4-valid/test');
	expect(surface.pageErrors).toEqual([]);
});
