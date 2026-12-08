import { expect, test, type Page } from './editorTest';
import {
	gotoEditorRoute,
	readJsonByTestId,
	setSelectionByTextIndex,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

/**
 * Real-browser multi-client proof for the vendored v14 CRDT stack over
 * IndexedDB + BroadcastChannel (`?collab=<room>`).
 */

type JSONDocValue = {
	type?: string;
	children: Array<Record<string, unknown>>;
};

const roomName = () => `proof-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const openCollabPage = async (page: Page, room: string) => {
	await gotoEditorRoute(page, `/test/dom?scenario=collab&collab=${room}`, {
		requireRuntime: true
	});
};

const readValue = (page: Page) => readJsonByTestId<JSONDocValue>(page, 'value');

const readBlockTexts = async (page: Page) =>
	(await readValue(page)).children.map((block) =>
		((block.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? '').join('')
	);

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

test.describe('multi-client collaboration over the real provider stack', () => {
	test('converges concurrent edits in different blocks and in the same block', async ({
		context
	}) => {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		const issuesA = trackPageIssues(pageA);
		const issuesB = trackPageIssues(pageB);
		const room = roomName();

		await openCollabPage(pageA, room);
		await openCollabPage(pageB, room);

		const seed = await expectConverged(pageA, pageB);
		expect(seed.children).toHaveLength(3);
		expect(await readBlockTexts(pageA)).toEqual(['alpha', 'beta', 'gamma']);

		// Concurrent typing in DIFFERENT blocks
		await setSelectionByTextIndex(pageA, 0, 'alpha'.length);
		await setSelectionByTextIndex(pageB, 2, 'gamma'.length);
		await Promise.all([pageA.keyboard.type('-A'), pageB.keyboard.type('-B')]);

		await expectConverged(pageA, pageB);
		await expect.poll(() => readBlockTexts(pageA)).toEqual(['alpha-A', 'beta', 'gamma-B']);
		expect(await readBlockTexts(pageB)).toEqual(['alpha-A', 'beta', 'gamma-B']);

		// Concurrent edits in the SAME block
		await setSelectionByTextIndex(pageA, 1, 0);
		await setSelectionByTextIndex(pageB, 1, 'beta'.length);
		await Promise.all([pageA.keyboard.type('L>'), pageB.keyboard.type('<R')]);

		const converged = await expectConverged(pageA, pageB);
		const middleBlockText = ((converged.children[1].content ?? []) as Array<{ text?: string }>)
			.map((part) => part.text ?? '')
			.join('');
		expect(middleBlockText).toContain('L>');
		expect(middleBlockText).toContain('beta');
		expect(middleBlockText).toContain('<R');

		issuesA.assertClean();
		issuesB.assertClean();
	});

	test('renders the remote caret while the remote client edits', async ({ context }) => {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		const issuesA = trackPageIssues(pageA);
		const issuesB = trackPageIssues(pageB);
		const room = roomName();

		await openCollabPage(pageA, room);
		await openCollabPage(pageB, room);
		await expectConverged(pageA, pageB);

		const clientIdB = await getClientId(pageB);
		await setSelectionByTextIndex(pageB, 1, 3);

		const remoteCursor = pageA.locator(`[data-edytor-remote-caret="${clientIdB}"]`);
		await expect(remoteCursor.first()).toBeVisible({ timeout: 10000 });

		await pageB.keyboard.type('xy');
		await expect(remoteCursor.first()).toBeVisible();
		await expectConverged(pageA, pageB);

		issuesA.assertClean();
		issuesB.assertClean();
	});

	test('local undo removes only the local edit and preserves remote text', async ({ context }) => {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		const issuesA = trackPageIssues(pageA);
		const issuesB = trackPageIssues(pageB);
		const room = roomName();

		await openCollabPage(pageA, room);
		await openCollabPage(pageB, room);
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
	});

	test('restores document content from IndexedDB after a cold reload and re-syncs', async ({
		context
	}) => {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		const issuesA = trackPageIssues(pageA);
		const issuesB = trackPageIssues(pageB);
		const room = roomName();

		await openCollabPage(pageA, room);
		await openCollabPage(pageB, room);
		await expectConverged(pageA, pageB);

		await setSelectionByTextIndex(pageA, 0, 'alpha'.length);
		await pageA.keyboard.type('-persisted');
		await expectConverged(pageA, pageB);
		await pageA.waitForTimeout(300);

		await pageA.reload({ waitUntil: 'domcontentloaded' });
		await waitForEditorReady(pageA, { requireRuntime: true });

		await expect.poll(async () => (await readBlockTexts(pageA))[0]).toBe('alpha-persisted');
		await expectConverged(pageA, pageB);

		await insertViaEditor(pageA, { blockId: 'collab-b2', offset: 0, text: 'A>' });
		await insertViaEditor(pageB, { blockId: 'collab-b2', offset: 0, text: 'B>' });
		const after = await expectConverged(pageA, pageB);
		const middle = ((after.children[1].content ?? []) as Array<{ text?: string }>)
			.map((part) => part.text ?? '')
			.join('');
		expect(middle).toContain('A>');
		expect(middle).toContain('B>');

		issuesA.assertClean();
		issuesB.assertClean();
	});

	test('converges after interleaved stress edits across both clients', async ({ context }) => {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		const issuesA = trackPageIssues(pageA);
		const issuesB = trackPageIssues(pageB);
		const room = roomName();

		await openCollabPage(pageA, room);
		await openCollabPage(pageB, room);
		await expectConverged(pageA, pageB);

		const rounds = 30;
		await Promise.all([
			pageA.evaluate((count) => {
				const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
				const blocks = ['collab-b1', 'collab-b2', 'collab-b3'];
				for (let i = 0; i < count; i++) {
					edytor.transact((tx: any) => tx.splice(blocks[i % blocks.length], 0, 0, `a${i}`));
				}
			}, rounds),
			pageB.evaluate((count) => {
				const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
				const blocks = ['collab-b1', 'collab-b2', 'collab-b3'];
				for (let i = 0; i < count; i++) {
					if (i % 3 === 0) {
						edytor.transact((tx: any) => tx.move(['collab-b3'], null, i % 4));
					} else {
						edytor.transact((tx: any) =>
							tx.splice(blocks[(i * 2 + 1) % blocks.length], 0, 0, `b${i}`)
						);
					}
				}
			}, rounds)
		]);

		const converged = await expectConverged(pageA, pageB, 20000);
		expect(converged.children.length).toBeGreaterThanOrEqual(3);
		const serialized = JSON.stringify(converged);
		for (let i = 0; i < rounds; i++) {
			expect(serialized).toContain(`a${i}`);
		}

		issuesA.assertClean();
		issuesB.assertClean();
	});
});
