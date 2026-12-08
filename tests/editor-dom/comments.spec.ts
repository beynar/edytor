import { expect, test, type Page } from './editorTest';
import { trackPageIssues } from './helpers';

/**
 * Comments (v9 `commentsPlugin` + `createCommentsController` + `EdytorChrome`)
 * in real browsers (`/test/comments`, signed in as Ada Lovelace).
 */

const open = async (page: Page, query = '') => {
	await page.goto(`/test/comments${query ? `?${query}` : ''}`);
	await expect(page.locator('[data-edytor-block="a"]')).toBeVisible();
};

/** The box of `word` in block `id`'s text (viewport coordinates). */
const wordBox = (page: Page, id: string, word: string) =>
	page.evaluate(
		({ id, word }) => {
			const block = document.querySelector(`[data-edytor-block="${id}"]`)!;
			const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const at = node.textContent!.indexOf(word);
				if (at < 0) continue;
				const range = document.createRange();
				range.setStart(node, at);
				range.setEnd(node, at + word.length);
				const { x, y, width, height } = range.getBoundingClientRect();
				return { x, y, width, height };
			}
			throw new Error(`no ${word} in ${id}`);
		},
		{ id, word }
	);

/** Double-click `word` (a selection of it), then press the toolbar's Comment button. */
const startOn = async (page: Page, id: string, word: string) => {
	const box = await wordBox(page, id, word);
	await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
	await page.getByTestId('toolbar-comment').click();
	const field = page.locator('[data-edytor-comment-new] textarea');
	await expect(field).toBeFocused();
	return field;
};

const post = async (page: Page, id: string, word: string, body: string) => {
	const field = await startOn(page, id, word);
	await page.keyboard.type(body);
	await page.keyboard.press('Enter');
	await expect(page.locator('[data-edytor-comment-new]')).toHaveCount(0);
	const mark = page.locator('mark[data-comment-id]', { hasText: word });
	await expect(mark).toHaveCount(1);
	const thread = (await mark.getAttribute('data-comment-id'))!;
	const card = page.locator('[data-edytor-comment-card]:not([data-edytor-comment-new])', {
		hasText: body
	});
	return { field, thread, mark, card };
};

test.describe('comments', () => {
	test('Comment on a selected word: opens composer, posts thread, highlights word', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		const field = await startOn(page, 'a', 'quick');
		await field.pressSequentially('Is this the right word?');
		await page.keyboard.press('Enter');
		const mark = page.locator('mark[data-comment-id]');
		await expect(mark).toHaveText('quick');
		const card = page.locator('[data-edytor-comment-card]:not([data-edytor-comment-new])');
		await expect(card).toBeVisible();
		await expect(card.locator('[data-edytor-comment-quote]')).toHaveText('quick');
		await expect(card.locator('[data-edytor-comment-body]')).toHaveText('Is this the right word?');
		await expect(card.locator('[data-edytor-comment-author]')).toHaveText('Ada Lovelace');
		issues.assertClean();
	});

	test('a click in the highlighted text makes its thread active; reply, then Resolve', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		const { mark, card } = await post(page, 'a', 'brown', 'First');
		await page.evaluate(() => {
			(window as unknown as { __COMMENTS__: any }).__COMMENTS__.selectThread(null);
		});
		await expect(card).not.toHaveAttribute('data-active');
		const word = await wordBox(page, 'a', 'brown');
		await page.mouse.click(word.x + word.width / 2, word.y + word.height / 2);
		await expect(card).toHaveAttribute('data-active', '');
		const reply = card.locator('[data-edytor-comment-reply]');
		await reply.click();
		await page.keyboard.type('A reply');
		await page.keyboard.press('Enter');
		await expect(card.locator('[data-edytor-comment-body]')).toHaveText(['First', 'A reply']);
		await card.locator('[data-edytor-comment-resolve]').click();
		await expect(card).toHaveCount(0);
		await expect(mark).toHaveAttribute('data-resolved', 'true');
		await expect(page.locator('[data-edytor-comments-toggle]')).toHaveText('Resolved (1)');
		issues.assertClean();
	});

	test('another user’s reply arrives live through the comments controller', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const { thread, card } = await post(page, 'a', 'fox', 'Mine');
		await page.evaluate((threadId) => {
			(window as unknown as { __COMMENTS__: any }).__COMMENTS__.reply(threadId, 'From Bob', {
				id: 'bob',
				name: 'Bob'
			});
		}, thread);
		await expect(card.locator('[data-edytor-comment-author]')).toHaveText(['Ada Lovelace', 'Bob']);
		await expect(card.locator('[data-edytor-comment-body]')).toHaveText(['Mine', 'From Bob']);
		issues.assertClean();
	});

	test('on a narrow screen the draft card fits the viewport and Escape cancels it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 480, height: 800 });
		await open(page);
		const field = await startOn(page, 'b', 'second');
		const [word, box] = [
			await wordBox(page, 'b', 'second'),
			(await page.locator('[data-edytor-comment-new]').boundingBox())!
		];
		expect(box.y).toBeGreaterThan(word.y + word.height - 1);
		expect(box.x + box.width).toBeLessThanOrEqual(480);
		await page.keyboard.press('Escape');
		await expect(page.locator('[data-edytor-comment-new]')).toHaveCount(0);
		await expect(field).toHaveCount(0);
		issues.assertClean();
	});
});
