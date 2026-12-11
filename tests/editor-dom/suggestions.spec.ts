import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Shared CRDT review suggestions & SuggestionBar in real browsers,
 * wired to `edytor/review` (`reviewPlugin` + `getReviewController`) + `EdytorChrome`.
 */

const children = [
	{ id: 'a', type: 'paragraph', content: [{ text: 'Alpha' }] },
	{ id: 'b', type: 'paragraph', content: [{ text: 'Beta' }] },
	{ id: 'c', type: 'paragraph', content: [{ text: 'Gamma' }] }
];

const open = async (page: Page, blocks: unknown[] = children) => {
	await page.goto(
		`/test/dom?scenario=dst&shared=1&dst=${encodeURIComponent(JSON.stringify({ children: blocks }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
	await page.evaluate(() => {
		const w = window as unknown as { __EDYTOR__: any; __V9_DST__: any; __REV__: any };
		w.__REV__ = w.__V9_DST__.getReviewController(w.__EDYTOR__);
		if (!w.__REV__) throw new Error('missing ReviewController on /test/dom?shared=1');
	});
};

const texts = (page: Page) =>
	page.evaluate(() => {
		const doc = (window as unknown as { __EDYTOR__: any }).__EDYTOR__.doc;
		return doc.children(null).map((id: string) => doc.textOf(id));
	});

const clickText = async (page: Page, id: string, at: 'end' | 'start' = 'end') => {
	const text = page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`);
	const box = (await text.boundingBox())!;
	await page.mouse.click(at === 'end' ? box.x + box.width - 1 : box.x + 1, box.y + box.height / 2);
};

test.describe('suggestions', () => {
	test('CRDT review suggestion decorations and SuggestionBar accept/reject settle cleanly in DOM', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await clickText(page, 'a');
		await page.evaluate(() => {
			(window as any).__REV__.suggesting = true;
		});
		await page.keyboard.type(' Final');
		await expect(page.locator('[data-edytor-block="a"] .v9-review-insert')).toHaveText(' Final');
		const bar = page.locator('[data-suggestion-bar]').first();
		await expect(bar).toBeVisible();
		await bar.locator('[data-edytor-suggestion-accept]').click();
		await expect(page.locator('[data-edytor-block="a"] .v9-review-insert')).toHaveCount(0);
		await expect(page.locator('[data-suggestion-bar]')).toHaveCount(0);
		expect(await texts(page)).toEqual(['Alpha Final', 'Beta', 'Gamma']);

		// Add a second suggestion on block b and reject it via SuggestionBar: document stays unchanged.
		await clickText(page, 'b');
		await page.keyboard.type(' Nope');
		await expect(page.locator('[data-edytor-block="b"] .v9-review-insert')).toHaveText(' Nope');
		const bar2 = page.locator('[data-suggestion-bar]').first();
		await expect(bar2).toBeVisible();
		await bar2.locator('[data-edytor-suggestion-reject]').click();
		await expect(page.locator('[data-suggestion-bar]')).toHaveCount(0);
		expect(await texts(page)).toEqual(['Alpha Final', 'Beta', 'Gamma']);
		expect(await page.evaluate(() => (window as any).__REV__.list().length)).toBe(0);
		issues.assertClean();
	});

	test('multiple grouped suggestions accept and reject independently without disturbing other blocks', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.evaluate(() => {
			(window as any).__REV__.suggesting = true;
			(window as any).__REV__.newSuggestion({ label: 'edit-a' });
		});
		await clickText(page, 'a');
		await page.keyboard.type(' one');

		await page.evaluate(() => {
			(window as any).__REV__.newSuggestion({ label: 'edit-c' });
		});
		await clickText(page, 'c');
		await page.keyboard.type(' two');

		await expect(page.locator('[data-suggestion-bar]')).toHaveCount(2);
		// Accept first suggestion (a), reject second suggestion (c).
		await page
			.locator('[data-suggestion-bar]')
			.first()
			.locator('[data-edytor-suggestion-accept]')
			.click();
		await expect(page.locator('[data-suggestion-bar]')).toHaveCount(1);
		await page
			.locator('[data-suggestion-bar]')
			.first()
			.locator('[data-edytor-suggestion-reject]')
			.click();
		await expect(page.locator('[data-suggestion-bar]')).toHaveCount(0);
		expect(await texts(page)).toEqual(['Alpha one', 'Beta', 'Gamma']);
		issues.assertClean();
	});

	test('suggesting mode marks typed insertions and Backspace deletions; acceptAll commits them', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await clickText(page, 'a');
		await page.evaluate(() => {
			(window as any).__REV__.suggesting = true;
		});
		await page.keyboard.type(' one');
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alpha one');
		const insText = await page
			.locator('[data-edytor-block="a"] .v9-review-insert')
			.evaluateAll((nodes) => nodes.map((n) => n.textContent ?? '').join(''));
		expect(insText).toBe(' one');

		// Backspace removes own inserted text, then marks existing 'a' as deleted.
		for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace');
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alpha');
		await expect(page.locator('[data-edytor-block="a"] .v9-review-delete')).toHaveText('a');

		await page.keyboard.type('!');
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alph!a');

		// Accept all commits '!' and drops deleted 'a'.
		await page.evaluate(() => (window as any).__REV__.acceptAll());
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alph!');
		await expect(page.locator('[data-edytor-block="a"] .v9-review-insert')).toHaveCount(0);
		await expect(page.locator('[data-edytor-block="a"] .v9-review-delete')).toHaveCount(0);
		expect(await texts(page)).toEqual(['Alph!', 'Beta', 'Gamma']);
		issues.assertClean();
	});

	test('suggesting mode rejectAll reverts tracked insertions and restores tracked deletions', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await clickText(page, 'a');
		await page.evaluate(() => {
			(window as any).__REV__.suggesting = true;
		});
		await page.keyboard.press('Backspace');
		await page.keyboard.type('!');
		await expect(page.locator('[data-edytor-block="a"] .v9-review-delete')).toHaveText('a');
		await expect(page.locator('[data-edytor-block="a"] .v9-review-insert')).toHaveText('!');

		await page.evaluate(() => (window as any).__REV__.rejectAll());
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alpha');
		await expect(page.locator('[data-edytor-block="a"] .v9-review-insert')).toHaveCount(0);
		await expect(page.locator('[data-edytor-block="a"] .v9-review-delete')).toHaveCount(0);
		issues.assertClean();
	});
});
