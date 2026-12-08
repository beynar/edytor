import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './editorTest';
import {
	gotoEditorRoute,
	readJsonByTestId,
	setSelectionByTextIndex,
	trackPageIssues,
	waitForEditorReady
} from './helpers';
import { startOpaqueRelay, type OpaqueRelay } from './ws-relay';
import * as decoding from 'lib0-v14/decoding';
import { GENERATION } from '../../src/lib/crdt/protocols/envelope.js';

/**
 * Real-browser multi-client proof over an ACTUAL websocket transport
 * (`?scenario=collab&collabws=<room>&wsserver=<relay>`).
 */

type JSONDocValue = {
	type?: string;
	children: Array<Record<string, unknown>>;
};

const roomName = () => `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const openSocketPage = async (page: Page, room: string, relay: OpaqueRelay, extra = '') => {
	await gotoEditorRoute(
		page,
		`/test/dom?scenario=collab&collabws=${room}&wsserver=${encodeURIComponent(relay.url)}&wsbackoff=400${extra}`,
		{ requireRuntime: true }
	);
};

const readValue = (page: Page) => readJsonByTestId<JSONDocValue>(page, 'value');

const blockText = (block: Record<string, unknown>) =>
	((block.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? '').join('');

const readBlockTexts = async (page: Page) => (await readValue(page)).children.map(blockText);

const readBlockIds = async (page: Page) =>
	(await readValue(page)).children.map((block) => block.id);

/** Poll until both pages serialize the identical JSON document. */
const expectConverged = async (pageA: Page, pageB: Page, timeout = 15000) => {
	await expect
		.poll(
			async () => {
				const [a, b] = await Promise.all([readValue(pageA), readValue(pageB)]);
				return JSON.stringify(a) === JSON.stringify(b);
			},
			{ timeout }
		)
		.toBe(true);
	const [a, b] = await Promise.all([readValue(pageA), readValue(pageB)]);
	expect(a).toEqual(b);
	return a;
};

const getClientId = (page: Page) =>
	page.evaluate(() => {
		const awareness = (window as Window & { __EDYTOR_AWARENESS__?: any }).__EDYTOR_AWARENESS__;
		if (!awareness) throw new Error('Missing awareness runtime');
		return awareness.clientID as number;
	});

const insertViaEditor = (page: Page, payload: { blockId: string; offset: number; text: string }) =>
	page.evaluate(({ blockId, offset, text }) => {
		const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		if (!edytor) throw new Error('Missing editor runtime');
		return edytor.transact((tx: any) => {
			tx.splice(blockId, offset, 0, text);
		});
	}, payload);

type SocketClients = {
	contextA: BrowserContext;
	contextB: BrowserContext;
	pageA: Page;
	pageB: Page;
};

const openClients = async (
	browser: Browser,
	relay: OpaqueRelay,
	room: string,
	testInfo: { project: { use: { baseURL?: string } } },
	extra = ''
): Promise<SocketClients> => {
	const baseURL = testInfo.project.use.baseURL;
	const contextA = await browser.newContext({ baseURL });
	const contextB = await browser.newContext({ baseURL });
	const pageA = await contextA.newPage();
	const pageB = await contextB.newPage();
	await Promise.all([
		openSocketPage(pageA, room, relay, extra),
		openSocketPage(pageB, room, relay, extra)
	]);
	await expect.poll(() => relay.socketCount(room), { timeout: 10000 }).toBe(2);
	return { contextA, contextB, pageA, pageB };
};

const WS_RECONNECT_NOISE = [/ws:\/\/127\.0\.0\.1:\d+\//];

test.describe('multi-client collaboration over a real websocket relay', () => {
	test('the first client of a new room seeds deterministically; a joiner converges (F-T6)', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		const baseURL = testInfo.project.use.baseURL;
		const contextA = await browser.newContext({ baseURL });
		const contextB = await browser.newContext({ baseURL });
		try {
			const pageA = await contextA.newPage();
			await openSocketPage(pageA, room, relay);
			await expect.poll(() => relay.socketCount(room)).toBe(1);
			expect(await readBlockIds(pageA)).toEqual(['collab-b1', 'collab-b2', 'collab-b3']);

			const pageB = await contextB.newPage();
			await openSocketPage(pageB, room, relay);
			await expect.poll(() => relay.socketCount(room)).toBe(2);
			const converged = await expectConverged(pageA, pageB);
			expect(converged.children.map((block) => block.id)).toEqual([
				'collab-b1',
				'collab-b2',
				'collab-b3'
			]);
		} finally {
			await contextA.close();
			await contextB.close();
			await relay.close();
		}
	});

	test('converges two independent browser contexts over the socket transport', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);

			const seed = await expectConverged(pageA, pageB);
			expect(seed.children.map((block) => block.id)).toEqual([
				'collab-b1',
				'collab-b2',
				'collab-b3'
			]);
			expect(await readBlockTexts(pageA)).toEqual(['alpha', 'beta', 'gamma']);

			// Concurrent real-keyboard typing in DIFFERENT blocks.
			await setSelectionByTextIndex(pageA, 0, 'alpha'.length);
			await setSelectionByTextIndex(pageB, 2, 'gamma'.length);
			await Promise.all([pageA.keyboard.type('-A'), pageB.keyboard.type('-B')]);
			await expectConverged(pageA, pageB);
			expect(await readBlockTexts(pageA)).toEqual(['alpha-A', 'beta', 'gamma-B']);
			expect(await readBlockTexts(pageB)).toEqual(['alpha-A', 'beta', 'gamma-B']);

			// Concurrent edits in the SAME block — both contributions survive.
			await setSelectionByTextIndex(pageA, 1, 0);
			await setSelectionByTextIndex(pageB, 1, 'beta'.length);
			await Promise.all([pageA.keyboard.type('L>'), pageB.keyboard.type('<R')]);
			const converged = await expectConverged(pageA, pageB);
			const middle = blockText(converged.children[1]);
			expect(middle).toContain('L>');
			expect(middle).toContain('beta');
			expect(middle).toContain('<R');

			// Every frame the relay forwarded carries this generation's envelope.
			expect(relay.forwarded.length).toBeGreaterThan(0);
			expect(
				relay.forwarded.every(
					(frame) =>
						decoding.readVarUint(decoding.createDecoder(new Uint8Array(frame))) === GENERATION
				)
			).toBe(true);

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('propagates awareness and renders the remote caret over the socket', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			await expectConverged(pageA, pageB);

			const clientIdB = await getClientId(pageB);
			await setSelectionByTextIndex(pageB, 1, 3);

			const remoteCursor = pageA.locator(`[data-edytor-remote-caret="${clientIdB}"]`);
			await expect(remoteCursor.first()).toBeVisible({ timeout: 10000 });

			await pageB.keyboard.type('xy');
			await expect(remoteCursor.first()).toBeVisible();
			await expectConverged(pageA, pageB);
			expect((await readBlockTexts(pageA))[1]).toContain('xy');

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('a websocket-only peer that closes its tab drops its caret on the others (F-T9)', async ({
		browser,
		browserName
	}, testInfo) => {
		test.skip(
			browserName === 'webkit',
			"room.depart.unload: WebKit drops a closing page's frames; the room's close is its departure"
		);
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA);
			await expectConverged(pageA, pageB);

			const clientIdB = await getClientId(pageB);
			await setSelectionByTextIndex(pageB, 1, 3);
			const remoteCursor = pageA.locator(`[data-edytor-remote-caret="${clientIdB}"]`);
			await expect(remoteCursor.first()).toBeVisible({ timeout: 10000 });

			await pageB.close({ runBeforeUnload: true });
			await expect(remoteCursor).toHaveCount(0, { timeout: 5000 });

			issuesA.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('converges divergent edits after a socket kill and a relay restart', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA, {
				ignoreConsoleErrors: WS_RECONNECT_NOISE,
				ignorePageErrors: WS_RECONNECT_NOISE
			});
			const issuesB = trackPageIssues(pageB, {
				ignoreConsoleErrors: WS_RECONNECT_NOISE,
				ignorePageErrors: WS_RECONNECT_NOISE
			});
			await expectConverged(pageA, pageB);

			// Partition flavour 1: sever sockets, relay stays alive
			relay.killRoom(room);
			expect(relay.socketCount(room)).toBe(0);
			await expect.poll(() => relay.socketCount(room), { timeout: 10000 }).toBe(2);
			await expectConverged(pageA, pageB);

			// Partition flavour 2: kill the whole relay, edit offline
			await relay.stop();
			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 0, text: 'PA>' });
			await insertViaEditor(pageB, { blockId: 'collab-b3', offset: 0, text: 'PB>' });

			await pageA.waitForTimeout(400);
			expect((await readBlockTexts(pageA))[0]).toBe('PA>alpha');
			expect((await readBlockTexts(pageB))[0]).toBe('alpha');
			expect((await readBlockTexts(pageB))[2]).toBe('PB>gamma');

			// Relay restart on the same port -> reconnect -> both partition edits merge
			await relay.start();
			await expect.poll(() => relay.socketCount(room), { timeout: 10000 }).toBe(2);

			const converged = await expectConverged(pageA, pageB);
			const texts = converged.children.map(blockText);
			expect(texts[0]).toBe('PA>alpha');
			expect(texts[2]).toBe('PB>gamma');
			expect(converged.children.map((block) => block.id)).toEqual([
				'collab-b1',
				'collab-b2',
				'collab-b3'
			]);

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('keeps offline edits in IndexedDB: a reload while offline shows them, a fresh client gets them once back online', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		const baseURL = testInfo.project.use.baseURL;
		const contextA = await browser.newContext({ baseURL });
		const contextB = await browser.newContext({ baseURL });
		try {
			const pageA = await contextA.newPage();
			const issuesA = trackPageIssues(pageA, {
				ignoreConsoleErrors: WS_RECONNECT_NOISE,
				ignorePageErrors: WS_RECONNECT_NOISE
			});
			await openSocketPage(pageA, room, relay);
			expect(await readBlockTexts(pageA)).toEqual(['alpha', 'beta', 'gamma']);
			await expect.poll(() => relay.socketCount(room)).toBe(1);

			await relay.stop();
			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 0, text: 'OFF>' });
			await pageA.waitForTimeout(300);
			await pageA.reload({ waitUntil: 'domcontentloaded' });
			await waitForEditorReady(pageA, { requireRuntime: true });
			await expect.poll(() => readBlockTexts(pageA)).toEqual(['OFF>alpha', 'beta', 'gamma']);
			expect(relay.socketCount(room)).toBe(0);

			await relay.start();
			await expect.poll(() => relay.socketCount(room), { timeout: 10000 }).toBe(1);
			const pageB = await contextB.newPage();
			const issuesB = trackPageIssues(pageB);
			await openSocketPage(pageB, room, relay);
			const converged = await expectConverged(pageA, pageB);
			expect(converged.children.map(blockText)).toEqual(['OFF>alpha', 'beta', 'gamma']);
			expect(converged.children.map((block) => block.id)).toEqual([
				'collab-b1',
				'collab-b2',
				'collab-b3'
			]);
			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await contextA.close();
			await contextB.close();
			await relay.close();
		}
	});

	test('converges under held, permuted, duplicated and delayed delivery', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			await expectConverged(pageA, pageB);

			relay.hold(room);
			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 0, text: 'PA>' });
			await insertViaEditor(pageB, { blockId: 'collab-b3', offset: 0, text: 'PB>' });
			await pageA.waitForTimeout(300);
			expect(relay.pendingCount(room)).toBeGreaterThanOrEqual(2);
			expect((await readBlockTexts(pageA))[2]).toBe('gamma');
			expect((await readBlockTexts(pageB))[0]).toBe('alpha');

			relay.release(room, { permute: true, duplicates: 2 });
			const converged = await expectConverged(pageA, pageB);
			const texts = converged.children.map(blockText);
			expect(texts[0]).toBe('PA>alpha');
			expect(texts[2]).toBe('PB>gamma');

			relay.setLatency(room, 150);
			await insertViaEditor(pageA, { blockId: 'collab-b2', offset: 0, text: 'DA>' });
			await insertViaEditor(pageB, { blockId: 'collab-b2', offset: 'beta'.length, text: '<DB' });
			const delayed = await expectConverged(pageA, pageB);
			const middle = blockText(delayed.children[1]);
			expect(middle).toContain('DA>');
			expect(middle).toContain('beta');
			expect(middle).toContain('<DB');
			relay.setLatency(room, 0);

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('local undo removes only the local edit after remote edits over the socket', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			await expectConverged(pageA, pageB);

			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 'alpha'.length, text: '-A' });
			await expectConverged(pageA, pageB);
			await insertViaEditor(pageB, { blockId: 'collab-b1', offset: 'alpha-A'.length, text: '-B' });
			await expectConverged(pageA, pageB);
			expect((await readBlockTexts(pageA))[0]).toBe('alpha-A-B');

			await pageA.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.undo();
			});
			await expectConverged(pageA, pageB);
			expect((await readBlockTexts(pageA))[0]).toBe('alpha-B');
			expect((await readBlockTexts(pageB))[0]).toBe('alpha-B');

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('preserves ownership through concurrent splits and a concurrent move over the socket', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients | undefined;
		try {
			clients = await openClients(browser, relay, room, testInfo);
			const { pageA, pageB } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			await expectConverged(pageA, pageB);

			await insertViaEditor(pageA, { blockId: 'collab-b2', offset: 0, text: 'abcdefghij' });
			await expectConverged(pageA, pageB);
			expect((await readBlockTexts(pageA))[1]).toBe('abcdefghijbeta');

			relay.hold(room);
			await pageA.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.split('collab-b2', 3, undefined, 'early')
				);
			});
			await pageB.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.split('collab-b2', 8, undefined, 'late')
				);
			});
			relay.release(room);

			const split = await expectConverged(pageA, pageB);
			const byId = new Map(split.children.map((block) => [block.id, blockText(block)]));
			expect(byId.get('collab-b2')).toBe('abc');
			expect(byId.get('early')).toBe('defgh');
			expect(byId.get('late')).toBe('ijbeta');

			await insertViaEditor(pageA, { blockId: 'early', offset: 0, text: 'X' });
			const owned = await expectConverged(pageA, pageB);
			const ownedById = new Map(owned.children.map((block) => [block.id, blockText(block)]));
			expect(ownedById.get('collab-b2')).toBe('abc');
			expect(ownedById.get('early')).toBe('Xdefgh');
			expect(ownedById.get('late')).toBe('ijbeta');
			expect(await readBlockIds(pageB)).toEqual(owned.children.map((block) => block.id));

			// Split at 0 leaves an empty head; typing into it fills the head, not the tail.
			await pageA.evaluate(() => {
				const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
				ed.transact((tx: any) => {
					tx.insert(null, tx.doc.children(null).length, [
						{ id: 'wb', type: 'paragraph', runs: [{ text: 'abcdefghij' }] }
					]);
				});
			});
			await expectConverged(pageA, pageB);
			await pageB.evaluate(() => {
				const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
				ed.transact((tx: any) => {
					tx.split('wb', 0, undefined, 'wbtail');
					tx.splice('wb', 0, 0, 'Z');
				});
			});
			const headTail = await expectConverged(pageA, pageB);
			const headTailById = new Map(headTail.children.map((block) => [block.id, blockText(block)]));
			expect(headTailById.get('wb')).toBe('Z');
			expect(headTailById.get('wbtail')).toBe('abcdefghij');

			// Structural move concurrent with remote typing
			relay.hold(room);
			await pageA.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.move(['collab-b3'], null, 0)
				);
			});
			await pageB.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.splice('collab-b3', 0, 0, 'M>')
				);
			});
			relay.release(room);

			const moved = await expectConverged(pageA, pageB);
			expect(moved.children[0].id).toBe('collab-b3');
			expect(blockText(moved.children[0])).toBe('M>gamma');

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await clients?.contextA.close();
			await clients?.contextB.close();
			await relay.close();
		}
	});

	test('a remote merge of the caret block re-anchors the caret onto live content', async ({
		browser
	}, testInfo) => {
		test.setTimeout(60_000);
		const relay = await startOpaqueRelay();
		const room = roomName();
		const { contextA, contextB, pageA, pageB } = await openClients(browser, relay, room, testInfo);
		const issuesA = trackPageIssues(pageA);
		const issuesB = trackPageIssues(pageB);
		try {
			await expectConverged(pageA, pageB);

			const probeCaret = () =>
				pageA.evaluate(() => {
					const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
					const sel = ed?.selection;
					const blockId = sel?.kind === 'range' ? sel.focus.block : null;
					return {
						blockId,
						live: blockId ? Boolean(ed.doc.block(blockId)) : false,
						offset: sel?.kind === 'range' ? sel.focus.offset : null
					};
				});

			await setSelectionByTextIndex(pageA, 1, 2);
			await expect.poll(async () => (await probeCaret()).blockId).toBe('collab-b2');

			// B merges b2 into b1 — A's caret block dies remotely.
			await setSelectionByTextIndex(pageB, 1, 0);
			await pageB.keyboard.press('Backspace');
			await expectConverged(pageA, pageB);

			await expect.poll(() => probeCaret()).toMatchObject({ blockId: 'collab-b1', live: true });

			// Typing on A lands on live content and converges.
			await pageA.keyboard.type('X');
			await expectConverged(pageA, pageB);
			expect((await readBlockTexts(pageA))[0]).toContain('X');

			issuesA.assertClean();
			issuesB.assertClean();
		} finally {
			await contextA.close();
			await contextB.close();
			await relay.close();
		}
	});
});
