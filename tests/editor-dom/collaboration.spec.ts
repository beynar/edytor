import { expect, test } from './editorTest';
import {
	gotoEditorRoute,
	readJsonByTestId,
	setSelectionByTextIndex,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

type JSONDocValue = {
	children: Array<{ content?: Array<{ text?: string }> }>;
};

const readBlockTexts = async (page: import('@playwright/test').Page) =>
	(await readJsonByTestId<JSONDocValue>(page, 'value')).children.map((block) =>
		(block.content ?? []).map((part) => part.text ?? '').join('')
	);

test.describe('collaboration presence and persistence', () => {
	test('renders remote cursor state from awareness in the browser', async ({ page }) => {
		const issues = trackPageIssues(page);
		const room = `collab-presence-${Date.now()}`;

		await gotoEditorRoute(page, `/test/dom?scenario=selection&collab=${room}&wspersist=off`, {
			requireRuntime: true
		});
		await setSelectionByTextIndex(page, 0, 5);
		await expect
			.poll(() =>
				page.evaluate(() => {
					const awareness = (window as Window & { __EDYTOR_AWARENESS__?: any })
						.__EDYTOR_AWARENESS__;
					return Boolean(awareness?.getLocalState()?.selection?.a);
				})
			)
			.toBe(true);

		await page.evaluate(() => {
			const awareness = (window as Window & { __EDYTOR_AWARENESS__?: any }).__EDYTOR_AWARENESS__;
			if (!awareness) throw new Error('Missing awareness runtime');
			const selection = awareness.getLocalState()?.selection;
			if (!selection) throw new Error('Missing local awareness selection');

			awareness.states.set(9001, {
				user: { name: 'Ada', color: '#dc2626' },
				selection
			});
			awareness.emit('change', [{ added: [9001], updated: [], removed: [] }, 'test']);
		});

		const cursor = page.locator('[data-edytor-remote-caret="9001"]');
		await expect(cursor).toBeVisible();
		await expect(cursor.locator('[data-edytor-remote-label]')).toHaveText('Ada');

		issues.assertClean();
	});

	test('reloads document content from IndexedDB persistence while offline', async ({ page }) => {
		const issues = trackPageIssues(page);
		const room = `collab-idb-reload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

		await gotoEditorRoute(page, `/test/dom?scenario=collab&collab=${room}`, {
			requireRuntime: true
		});
		await expect.poll(() => readBlockTexts(page)).toEqual(['alpha', 'beta', 'gamma']);

		await setSelectionByTextIndex(page, 0, 'alpha'.length);
		await page.keyboard.type(' offline');
		await expect.poll(() => readBlockTexts(page)).toEqual(['alpha offline', 'beta', 'gamma']);
		// Allow IndexedDB transaction to flush.
		await page.waitForTimeout(300);

		await page.reload({ waitUntil: 'domcontentloaded' });
		await waitForEditorReady(page, { requireRuntime: true });
		await expect.poll(() => readBlockTexts(page)).toEqual(['alpha offline', 'beta', 'gamma']);

		issues.assertClean();
	});

	test('cleans up IndexedDB provider awareness when a peer tab closes', async ({ context }) => {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		const issuesA = trackPageIssues(pageA);
		const room = `collab-idb-cleanup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

		await gotoEditorRoute(pageA, `/test/dom?scenario=collab&collab=${room}`, {
			requireRuntime: true
		});
		await gotoEditorRoute(pageB, `/test/dom?scenario=collab&collab=${room}`, {
			requireRuntime: true
		});

		const clientIdB = await pageB.evaluate(
			() => (window as Window & { __EDYTOR_AWARENESS__?: any }).__EDYTOR_AWARENESS__.clientID
		);
		await setSelectionByTextIndex(pageB, 1, 2);

		const remoteCaret = pageA.locator(`[data-edytor-remote-caret="${clientIdB}"]`);
		await expect(remoteCaret).toBeVisible({ timeout: 10000 });

		await pageB.close({ runBeforeUnload: true });
		await expect(remoteCaret).toHaveCount(0, { timeout: 5000 });

		issuesA.assertClean();
	});
});
