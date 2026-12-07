import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './editorTest';
import { gotoEditorRoute, readJsonByTestId, trackPageIssues, waitForEditorReady } from './helpers';
import { startOpaqueRelay, type OpaqueRelay } from './ws-relay';

/**
 * THREE-client real-browser proof over the actual websocket transport.
 */

type JSONDocValue = {
	type?: string;
	children: Array<Record<string, unknown>>;
};

type ContentPart = { text?: string; marks?: Record<string, unknown>; type?: string };

const roomName = () => `ws3-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const openSocketPage = async (page: Page, room: string, relay: OpaqueRelay, extra = '') => {
	await gotoEditorRoute(
		page,
		`/test/dom?scenario=collab&collabws=${room}&wsserver=${encodeURIComponent(relay.url)}&wsbackoff=400${extra}`,
		{ requireRuntime: true }
	);
};

const readValue = (page: Page) => readJsonByTestId<JSONDocValue>(page, 'value');

const contentParts = (block: Record<string, unknown>) =>
	((block.content ?? []) as ContentPart[]).filter((part) => part.text !== undefined);

const blockText = (block: Record<string, unknown>) =>
	contentParts(block)
		.map((part) => part.text ?? '')
		.join('');

const textRuns = (block: Record<string, unknown>) =>
	contentParts(block).map((part) => ({ text: part.text ?? '', marks: part.marks ?? null }));

const readBlockTexts = async (page: Page) => (await readValue(page)).children.map(blockText);

const readBlockIds = async (page: Page) =>
	(await readValue(page)).children.map((block) => block.id);

const expectConverged3 = async (pageA: Page, pageB: Page, pageC: Page, timeout = 15000) => {
	await expect
		.poll(
			async () => {
				const [a, b, c] = await Promise.all([readValue(pageA), readValue(pageB), readValue(pageC)]);
				const sa = JSON.stringify(a);
				return sa === JSON.stringify(b) && sa === JSON.stringify(c);
			},
			{ timeout }
		)
		.toBe(true);
	const [a, b, c] = await Promise.all([readValue(pageA), readValue(pageB), readValue(pageC)]);
	expect(b).toEqual(a);
	expect(c).toEqual(a);
	return a;
};

const insertViaEditor = (
	page: Page,
	payload: { blockId: string; offset: number; text: string; marks?: Record<string, unknown> }
) =>
	page.evaluate(({ blockId, offset, text, marks }) => {
		const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		if (!edytor) throw new Error('Missing editor runtime');
		return edytor.transact((tx: any) => {
			tx.splice(blockId, offset, 0, text, marks);
		});
	}, payload);

type SocketClients3 = {
	contextA?: BrowserContext;
	contextB?: BrowserContext;
	contextC?: BrowserContext;
	pageA?: Page;
	pageB?: Page;
	pageC?: Page;
};

const openClients3 = async (
	browser: Browser,
	relay: OpaqueRelay,
	room: string,
	testInfo: { project: { use: { baseURL?: string } } },
	extra = ''
): Promise<Required<SocketClients3>> => {
	const baseURL = testInfo.project.use.baseURL;
	const contextA = await browser.newContext({ baseURL });
	const contextB = await browser.newContext({ baseURL });
	const contextC = await browser.newContext({ baseURL });
	const pageA = await contextA.newPage();
	const pageB = await contextB.newPage();
	const pageC = await contextC.newPage();
	await Promise.all([
		openSocketPage(pageA, room, relay, extra),
		openSocketPage(pageB, room, relay, extra),
		openSocketPage(pageC, room, relay, extra)
	]);
	await expect.poll(() => relay.socketCount(room), { timeout: 10000 }).toBe(3);
	return { contextA, contextB, contextC, pageA, pageB, pageC };
};

const closeClients3 = async (clients: SocketClients3 | undefined) => {
	await clients?.contextA?.close();
	await clients?.contextB?.close();
	await clients?.contextC?.close();
};

test.describe('three-client collaboration over a real websocket relay', () => {
	test('converges a concurrent split, marked edit, and move across three contexts', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients3 | undefined;
		try {
			clients = await openClients3(browser, relay, room, testInfo);
			const { pageA, pageB, pageC } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			const issuesC = trackPageIssues(pageC);

			expect(relay.socketCount(room)).toBe(3);

			const seed = await expectConverged3(pageA, pageB, pageC);
			expect(seed.children.map((block) => block.id)).toEqual([
				'collab-b1',
				'collab-b2',
				'collab-b3'
			]);

			relay.hold(room);
			await pageA.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.split('collab-b2', 2, undefined, 'splitA')
				);
			});
			await pageB.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.splice('collab-b3', 'gamma'.length, 0, '-B', { bold: true })
				);
			});
			await pageC.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.move(['collab-b1'], null, tx.doc.children(null).length)
				);
			});
			await pageA.waitForTimeout(300);
			expect(relay.pendingCount(room)).toBeGreaterThanOrEqual(3);

			expect(await readBlockIds(pageA)).toEqual(['collab-b1', 'collab-b2', 'splitA', 'collab-b3']);
			expect((await readBlockTexts(pageB))[2]).toBe('gamma-B');
			expect(await readBlockIds(pageB)).toEqual(['collab-b1', 'collab-b2', 'collab-b3']);
			expect((await readBlockIds(pageC)).at(-1)).toBe('collab-b1');
			expect((await readBlockTexts(pageC))[0]).toBe('beta');

			relay.release(room);
			const converged = await expectConverged3(pageA, pageB, pageC);

			expect(converged.children.map((block) => block.id)).toEqual([
				'collab-b2',
				'splitA',
				'collab-b3',
				'collab-b1'
			]);
			const byId = new Map(converged.children.map((block) => [block.id, block]));
			expect(blockText(byId.get('collab-b2')!)).toBe('be');
			expect(blockText(byId.get('splitA')!)).toBe('ta');
			expect(textRuns(byId.get('collab-b3')!)).toEqual([
				{ text: 'gamma', marks: null },
				{ text: '-B', marks: { bold: true } }
			]);
			expect(blockText(byId.get('collab-b1')!)).toBe('alpha');

			for (const page of [pageA, pageB, pageC]) {
				expect(await readBlockTexts(page)).toEqual(['be', 'ta', 'gamma-B', 'alpha']);
				expect(await readBlockIds(page)).toEqual(['collab-b2', 'splitA', 'collab-b3', 'collab-b1']);
			}

			issuesA.assertClean();
			issuesB.assertClean();
			issuesC.assertClean();
		} finally {
			await closeClients3(clients);
			await relay.close();
		}
	});

	test('converges formatted edits across three clients and heals a reloaded client over the socket', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients3 | undefined;
		try {
			clients = await openClients3(browser, relay, room, testInfo, '&wspersist=off');
			const { pageA, pageB, pageC } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			const issuesC = trackPageIssues(pageC);
			await expectConverged3(pageA, pageB, pageC);

			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 'alpha'.length, text: '-A' });
			await pageB.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.transact((tx: any) =>
					tx.format('collab-b2', 0, 'beta'.length, { italic: true })
				);
			});
			await insertViaEditor(pageC, { blockId: 'collab-b3', offset: 0, text: 'C>' });

			const converged = await expectConverged3(pageA, pageB, pageC);
			expect(converged.children.map(blockText)).toEqual(['alpha-A', 'beta', 'C>gamma']);
			expect(textRuns(converged.children[1])).toEqual([{ text: 'beta', marks: { italic: true } }]);

			// Reload C with persistence off: heals full room state over socket alone.
			await pageC.reload({ waitUntil: 'domcontentloaded' });
			await waitForEditorReady(pageC, { requireRuntime: true });
			const reloaded = await expectConverged3(pageA, pageB, pageC);
			expect(reloaded.children.map(blockText)).toEqual(['alpha-A', 'beta', 'C>gamma']);
			expect(textRuns(reloaded.children[1])).toEqual([{ text: 'beta', marks: { italic: true } }]);

			issuesA.assertClean();
			issuesB.assertClean();
			issuesC.assertClean();
		} finally {
			await closeClients3(clients);
			await relay.close();
		}
	});

	test('converges under permuted, duplicated and delayed delivery to three clients', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients3 | undefined;
		try {
			clients = await openClients3(browser, relay, room, testInfo);
			const { pageA, pageB, pageC } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			const issuesC = trackPageIssues(pageC);
			await expectConverged3(pageA, pageB, pageC);

			relay.hold(room);
			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 0, text: 'A>' });
			await insertViaEditor(pageB, {
				blockId: 'collab-b2',
				offset: 'beta'.length,
				text: '<B',
				marks: { italic: true }
			});
			await insertViaEditor(pageC, {
				blockId: 'collab-b3',
				offset: 0,
				text: 'C>',
				marks: { code: true }
			});
			await pageA.waitForTimeout(300);
			expect(relay.pendingCount(room)).toBeGreaterThanOrEqual(3);
			expect((await readBlockTexts(pageA)).slice(1)).toEqual(['beta', 'gamma']);
			expect((await readBlockTexts(pageB))[0]).toBe('alpha');
			expect((await readBlockTexts(pageC))[0]).toBe('alpha');

			relay.release(room, { permute: true, duplicates: 3 });
			const converged = await expectConverged3(pageA, pageB, pageC);
			expect(converged.children.map(blockText)).toEqual(['A>alpha', 'beta<B', 'C>gamma']);
			expect(textRuns(converged.children[1])).toEqual([
				{ text: 'beta', marks: null },
				{ text: '<B', marks: { italic: true } }
			]);
			expect(textRuns(converged.children[2])).toEqual([
				{ text: 'C>', marks: { code: true } },
				{ text: 'gamma', marks: null }
			]);

			relay.setLatency(room, 60);
			await insertViaEditor(pageB, { blockId: 'collab-b3', offset: 'C>gamma'.length, text: '!' });
			const delayed = await expectConverged3(pageA, pageB, pageC, 20000);
			expect(blockText(delayed.children[2])).toBe('C>gamma!');
			relay.setLatency(room, 0);

			issuesA.assertClean();
			issuesB.assertClean();
			issuesC.assertClean();
		} finally {
			await closeClients3(clients);
			await relay.close();
		}
	});

	test('selective undo removes only the undoing client’s edits across three clients', async ({
		browser
	}, testInfo) => {
		const relay = await startOpaqueRelay();
		const room = roomName();
		let clients: SocketClients3 | undefined;
		try {
			clients = await openClients3(browser, relay, room, testInfo);
			const { pageA, pageB, pageC } = clients;
			const issuesA = trackPageIssues(pageA);
			const issuesB = trackPageIssues(pageB);
			const issuesC = trackPageIssues(pageC);
			await expectConverged3(pageA, pageB, pageC);

			await insertViaEditor(pageA, { blockId: 'collab-b1', offset: 'alpha'.length, text: '-A' });
			await expectConverged3(pageA, pageB, pageC);
			await insertViaEditor(pageB, {
				blockId: 'collab-b3',
				offset: 'gamma'.length,
				text: '-B',
				marks: { bold: true }
			});
			await expectConverged3(pageA, pageB, pageC);
			await insertViaEditor(pageC, { blockId: 'collab-b2', offset: 'beta'.length, text: '-C' });
			const seeded = await expectConverged3(pageA, pageB, pageC);
			expect(seeded.children.map(blockText)).toEqual(['alpha-A', 'beta-C', 'gamma-B']);

			await pageA.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.undo();
			});
			const afterUndoA = await expectConverged3(pageA, pageB, pageC);
			expect(afterUndoA.children.map(blockText)).toEqual(['alpha', 'beta-C', 'gamma-B']);
			expect(textRuns(afterUndoA.children[2])).toEqual([
				{ text: 'gamma', marks: null },
				{ text: '-B', marks: { bold: true } }
			]);

			await pageB.evaluate(() => {
				(window as Window & { __EDYTOR__?: any }).__EDYTOR__.undo();
			});
			const afterUndoB = await expectConverged3(pageA, pageB, pageC);
			expect(afterUndoB.children.map(blockText)).toEqual(['alpha', 'beta-C', 'gamma']);
			expect(textRuns(afterUndoB.children[2])).toEqual([{ text: 'gamma', marks: null }]);
			expect(textRuns(afterUndoB.children[1])).toEqual([{ text: 'beta-C', marks: null }]);

			issuesA.assertClean();
			issuesB.assertClean();
			issuesC.assertClean();
		} finally {
			await closeClients3(clients);
			await relay.close();
		}
	});
});
