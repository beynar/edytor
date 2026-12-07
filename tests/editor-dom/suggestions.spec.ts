import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Suggestions (AI streaming + tracked-changes suggesting mode) in real browsers,
 * wired to v9's `suggestionsPlugin` + `createSuggestionsController`.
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
		const w = window as unknown as { __EDYTOR__: any; __V9_DST__: any; __SUGG__: any };
		w.__SUGG__ = w.__V9_DST__.createSuggestionsController(w.__EDYTOR__, {
			author: { id: 'ada', name: 'Ada' }
		});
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
	test('AI suggestion add, stream append/update, accept and reject', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const id = await page.evaluate(() => {
			const w = window as unknown as { __SUGG__: any };
			const s = w.__SUGG__.add({ block: 'a', offset: 5 }, ' First', { streaming: true });
			w.__SUGG__.append(s.id, ' draft');
			return s.id as string;
		});
		await expect
			.poll(() =>
				page.evaluate((sid) => (window as any).__SUGG__.get(sid)?.content, id)
			)
			.toBe(' First draft');
		// Not yet committed into the document before accept.
		expect(await texts(page)).toEqual(['Alpha', 'Beta', 'Gamma']);

		await page.evaluate((sid) => (window as any).__SUGG__.update(sid, ' Final'), id);
		await page.evaluate((sid) => (window as any).__SUGG__.accept(sid), id);
		await expect.poll(() => texts(page)).toEqual(['Alpha Final', 'Beta', 'Gamma']);

		// Add another suggestion and reject it: document stays unchanged.
		const id2 = await page.evaluate(() => {
			const s = (window as any).__SUGG__.add({ block: 'b', offset: 4 }, ' Nope');
			return s.id as string;
		});
		await page.evaluate((sid) => (window as any).__SUGG__.reject(sid), id2);
		expect(await texts(page)).toEqual(['Alpha Final', 'Beta', 'Gamma']);
		expect(await page.evaluate(() => (window as any).__SUGG__.list().length)).toBe(0);
		issues.assertClean();
	});

	test('typing elsewhere while a suggestion streams leaves the stream and caret intact', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await clickText(page, 'c');
		const sid = await page.evaluate(() => {
			const w = window as any;
			const s = w.__SUGG__.add({ block: 'a', offset: 5 }, '', { streaming: true });
			let n = 0;
			const timer = setInterval(() => {
				w.__SUGG__.append(s.id, `w${n} `);
				if (++n === 10) clearInterval(timer);
			}, 15);
			return s.id as string;
		});
		await page.keyboard.type('typing', { delay: 20 });
		const expectedStream = Array.from({ length: 10 }, (_, n) => `w${n} `).join('');
		await expect
			.poll(() => page.evaluate((id) => (window as any).__SUGG__.get(id)?.content, sid))
			.toBe(expectedStream);
		expect(await texts(page)).toEqual(['Alpha', 'Beta', 'Gammatyping']);
		await page.evaluate((id) => (window as any).__SUGG__.accept(id), sid);
		await expect.poll(() => texts(page)).toEqual([`Alpha${expectedStream}`, 'Beta', 'Gammatyping']);
		issues.assertClean();
	});

	test('suggesting mode marks typed insertions and Backspace deletions; acceptAll commits them', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await clickText(page, 'a');
		await page.evaluate(() => {
			(window as any).__SUGG__.suggesting = true;
		});
		await page.keyboard.type(' one');
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alpha one');
		const insText = await page
			.locator('[data-edytor-block="a"] ins')
			.evaluateAll((nodes) => nodes.map((n) => n.textContent ?? '').join(''));
		expect(insText).toBe(' one');

		// Backspace removes own inserted text, then marks existing 'a' as deleted.
		for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace');
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alpha');
		await expect(page.locator('[data-edytor-block="a"] del')).toHaveText('a');

		await page.keyboard.type('!');
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alph!a');

		// Accept all commits '!' and drops deleted 'a'.
		await page.evaluate(() => (window as any).__SUGG__.acceptAll());
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alph!');
		await expect(page.locator('[data-edytor-block="a"] ins')).toHaveCount(0);
		await expect(page.locator('[data-edytor-block="a"] del')).toHaveCount(0);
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
			(window as any).__SUGG__.suggesting = true;
		});
		await page.keyboard.press('Backspace');
		await page.keyboard.type('!');
		await expect(page.locator('[data-edytor-block="a"] del')).toHaveText('a');
		await expect(page.locator('[data-edytor-block="a"] ins')).toHaveText('!');

		await page.evaluate(() => (window as any).__SUGG__.rejectAll());
		await expect(page.locator('[data-edytor-block="a"]')).toHaveText('Alpha');
		await expect(page.locator('[data-edytor-block="a"] ins')).toHaveCount(0);
		await expect(page.locator('[data-edytor-block="a"] del')).toHaveCount(0);
		issues.assertClean();
	});
});
