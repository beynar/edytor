import { expect, test, type Page } from './editorTest';
import {
	dispatchBeforeInput,
	getPlaceholderLocators,
	modKey,
	setSelectionByTextIndex,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

const textInBlock = (page: Page, id: string) =>
	page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();

const readTextValues = (page: Page) =>
	page.evaluate(() =>
		Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]')).map(
			(text) => text.textContent?.replaceAll('\u200B', '') ?? ''
		)
	);

const selectTextInBlock = async (
	page: Page,
	id: string,
	startOffset: number,
	endOffset = startOffset
) => {
	const index = await page
		.locator('[data-edytor-content]')
		.evaluateAll(
			(texts, blockId) =>
				texts.findIndex((text) => Boolean(text.closest(`[data-edytor-block="${blockId}"]`))),
			id
		);
	expect(index).toBeGreaterThanOrEqual(0);
	await setSelectionByTextIndex(page, index, startOffset, index, endOffset);
};

const createTextInEndBlock = async (page: Page, value: string) => {
	const end = page.locator('[data-edytor-block="page-end"] [data-edytor-content]');
	await end.scrollIntoViewIfNeeded();
	await end.click();
	await page.keyboard.type(value);
	await expect(textInBlock(page, 'page-end')).toHaveText(value);
};

const openDemo = async (page: Page, name: string) => {
	await page.goto(`/?doc=demo-route-${name}-${Date.now()}`);
	await waitForEditorReady(page);
	await page
		.locator('.katex')
		.first()
		.waitFor({ timeout: 5000 })
		.catch(() => {});
};

const openPlusOnEnd = async (page: Page) => {
	const end = page.locator('[data-edytor-block="page-end"]');
	await end.scrollIntoViewIfNeeded();
	await end.hover();
	await expect(
		page.locator('[data-testid="block-handle"][data-block-id="page-end"]')
	).toBeVisible();
	await page.locator('[data-edytor-block-handle-host] [data-testid="block-add"]').click();
};

test.describe('demo route editing regressions', () => {
	test('accepts typing in the seeded empty paragraph and hides its placeholder', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'placeholder');
		const end = textInBlock(page, 'page-end');
		await end.scrollIntoViewIfNeeded();
		await end.click();
		await expect(end).toHaveAttribute('data-placeholder', /.+/);
		await page.keyboard.type('A new thought');
		await expect(end).toHaveText('A new thought');
		await expect(end).not.toHaveAttribute('data-placeholder', /.+/);
		issues.assertClean();
	});

	test('routes real clicks to non-first text without changing other blocks', async ({ page }) => {
		const issues = trackPageIssues(page);
		for (const [id, original, inserted] of [
			['page-section-intro', 'Start with a thought. Give it structure when you need it.', 'X'],
			['page-task-one', 'Unchecked parent todo (click checkbox or Mod+Enter)', 'Y'],
			['page-quote', 'The best ideas rarely arrive in order.', 'Z']
		]) {
			await openDemo(page, `click-${id}`);
			const before = await readTextValues(page);
			const targetIndex = before.indexOf(original);
			expect(targetIndex).toBeGreaterThan(0);
			await textInBlock(page, id).scrollIntoViewIfNeeded();
			await textInBlock(page, id).click();
			await page.keyboard.type(inserted);
			await expect
				.poll(async () => {
					const after = await readTextValues(page);
					return (
						after.length === before.length &&
						after.every((text, index) =>
							index === targetIndex
								? text.includes(inserted) && text.replace(inserted, '') === original
								: text === before[index]
						)
					);
				})
				.toBe(true);
		}
		issues.assertClean();
	});

	test('edits a nested toggle child without duplicating the parent DOM', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'toggle-edit');
		const childText = 'Turn a block into a heading, list, quote, callout, or code.';
		await textInBlock(page, 'page-toggle-child').scrollIntoViewIfNeeded();
		await textInBlock(page, 'page-toggle-child').click();
		await page.keyboard.type('X');
		await expect
			.poll(async () => {
				const changed = await textInBlock(page, 'page-toggle-child').textContent();
				return changed?.includes('X') && changed.replace('X', '') === childText;
			})
			.toBe(true);
		await expect(textInBlock(page, 'page-toggle')).toHaveText(
			'Open toggle containing nested toggle, callout, table & columns'
		);
		await expect(page.locator('[data-edytor-block="page-toggle-child"]')).toHaveCount(1);
		issues.assertClean();
	});

	test('routes Enter after a nested child click to that child', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'toggle-enter');
		const childText = 'Turn a block into a heading, list, quote, callout, or code.';
		await textInBlock(page, 'page-toggle-child').scrollIntoViewIfNeeded();
		await selectTextInBlock(page, 'page-toggle-child', childText.length);
		const children = page.locator(
			'[data-edytor-block="page-toggle"] > [data-edytor-children] > [data-edytor-block]'
		);
		const before = await children.count();
		await page.keyboard.press('Enter');
		await expect(children).toHaveCount(before + 1);
		await expect(textInBlock(page, 'page-toggle-child')).toHaveText(childText);
		await expect(textInBlock(page, 'page-toggle')).toHaveText(
			'Open toggle containing nested toggle, callout, table & columns'
		);
		issues.assertClean();
	});

	test('inserts a paragraph after marked text on Enter', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'enter-marked');
		const intro = await textInBlock(page, 'page-intro').textContent();
		if (!intro) throw new Error('Missing demo introduction text');
		await selectTextInBlock(page, 'page-intro', intro.length);
		const blocks = page.locator('[data-edytor] > [data-edytor-block]');
		const before = await blocks.count();
		await page.keyboard.press('Enter');
		await expect(blocks).toHaveCount(before + 1);
		await expect(textInBlock(page, 'page-intro')).toHaveText(intro);
		await expect(page.locator('[data-edytor-block="page-intro"] strong')).toHaveText('Select text');
		issues.assertClean();
	});

	test('undoes and redoes insertion without losing adjacent marked text', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'undo-marked');
		const intro = await textInBlock(page, 'page-intro').textContent();
		if (!intro) throw new Error('Missing demo introduction text');
		await selectTextInBlock(page, 'page-intro', 1);
		await page.keyboard.type('U');
		await expect(textInBlock(page, 'page-intro')).toHaveText(`EU${intro.slice(1)}`);
		await page.keyboard.press(`${modKey}+z`);
		await expect(textInBlock(page, 'page-intro')).toHaveText(intro);
		await page.keyboard.press(`${modKey}+Shift+z`);
		await expect(textInBlock(page, 'page-intro')).toHaveText(`EU${intro.slice(1)}`);
		await expect(page.locator('[data-edytor-block="page-intro"] strong')).toHaveText('Select text');
		issues.assertClean();
	});

	test('does not clone text when toggling a mark', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'toggle-mark');
		const value = 'Start with a thought. Give it structure when you need it.';
		await selectTextInBlock(page, 'page-section-intro', 0, 5);
		await page.keyboard.press(`${modKey}+b`);
		await expect(textInBlock(page, 'page-section-intro')).toHaveText(value);
		await expect(page.locator('[data-edytor-block="page-section-intro"] strong')).toHaveText(
			'Start'
		);
		issues.assertClean();
	});

	test('keeps existing text for an auto-dot beforeinput payload', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'auto-dot');
		await createTextInEndBlock(page, 'lead');
		await selectTextInBlock(page, 'page-end', 4);
		const prevented = await dispatchBeforeInput(page, { inputType: 'insertText', data: '. ' });
		expect(prevented).toBe(true);
		await expect(textInBlock(page, 'page-end')).toHaveText('lead. ');
		issues.assertClean();
	});

	test('does not resurrect marked text at a backspace boundary', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'backspace-mark');
		await createTextInEndBlock(page, 'One');
		await page.keyboard.press(`${modKey}+b`);
		await page.keyboard.type('Two');
		await page.keyboard.press(`${modKey}+b`);
		await page.keyboard.press('Space');
		await page.keyboard.press('Space');
		await page.keyboard.press('Backspace');
		await expect(textInBlock(page, 'page-end')).toHaveText('OneTwo ');
		await expect(page.locator('[data-edytor-block="page-end"] strong')).toHaveText('Two');
		issues.assertClean();
	});

	test('keeps marked text after undoing a deletion', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'undo-del-mark');
		await createTextInEndBlock(page, 'One');
		await page.keyboard.press(`${modKey}+b`);
		await page.keyboard.type('Two');
		await page.keyboard.press(`${modKey}+b`);
		await page.keyboard.type('  ');
		await page.keyboard.press('Backspace');
		await page.keyboard.press(`${modKey}+z`);
		await page.keyboard.press('Tab');
		await expect(textInBlock(page, 'page-end')).toHaveText('OneTwo  ');
		await expect(page.locator('[data-edytor-block="page-end"] strong')).toHaveText('Two');
		issues.assertClean();
	});

	test('splits the empty-end paragraph and restores it with undo', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'split-undo');
		await createTextInEndBlock(page, 'One');
		const blocks = page.locator('[data-edytor] > [data-edytor-block]');
		const before = await blocks.count();
		await page.keyboard.press('Enter');
		await expect(blocks).toHaveCount(before + 1);
		await expect(textInBlock(page, 'page-end')).toHaveText('One');
		await expect(blocks.last().locator('[data-edytor-content]')).toHaveText('');
		await page.keyboard.press(`${modKey}+z`);
		await expect(blocks).toHaveCount(before);
		await expect(textInBlock(page, 'page-end')).toHaveText('One');
		issues.assertClean();
	});

	test('undoes post-split typing separately from the split', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'post-split-undo');
		await createTextInEndBlock(page, 'Alpha');
		await page.keyboard.press('Enter');
		await page.keyboard.type('Beta');
		await expect
			.poll(async () => (await readTextValues(page)).slice(-2))
			.toEqual(['Alpha', 'Beta']);
		await page.keyboard.press(`${modKey}+z`);
		await expect.poll(async () => (await readTextValues(page)).slice(-2)).toEqual(['Alpha', '']);
		await page.keyboard.press(`${modKey}+z`);
		await expect.poll(async () => (await readTextValues(page)).slice(-1)).toEqual(['Alpha']);
		issues.assertClean();
	});

	test('unnests a split soft-break paragraph on Shift+Tab', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'soft-break-unnest');
		await createTextInEndBlock(page, 'One');
		await page.keyboard.press('Enter');
		await page.keyboard.type('Two');
		await page.keyboard.press('Shift+Enter');
		await page.keyboard.type('Br');
		await page.keyboard.press('Tab');
		const nested = page.locator('[data-edytor-block="page-end"] [data-edytor-block]');
		await expect(nested).toHaveCount(1);
		await page.keyboard.press('Shift+Tab');
		await expect(nested).toHaveCount(0);
		await expect
			.poll(async () => (await readTextValues(page)).slice(-2))
			.toEqual(['One', 'Two\nBr']);
		issues.assertClean();
	});

	test('focuses an added empty block after edit history', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'plus-after-history');
		await createTextInEndBlock(page, 'One');
		await page.keyboard.press('Enter');
		await page.keyboard.press(`${modKey}+z`);
		await openPlusOnEnd(page);
		await expect(page.getByTestId('slash-menu')).toBeVisible();
		await expect(page.locator('[data-edytor] > [data-edytor-block]').last()).toHaveAttribute(
			'data-edytor-block',
			'page-end'
		);
		await page.keyboard.press('Enter');
		await expect
			.poll(() =>
				page.evaluate(() => {
					const blocks = document.querySelectorAll('[data-edytor] > [data-edytor-block]');
					const lastBlock = blocks.item(blocks.length - 1);
					return Boolean(lastBlock?.contains(window.getSelection()?.anchorNode ?? null));
				})
			)
			.toBe(true);
		await page.keyboard.type('After history');
		await expect(textInBlock(page, 'page-end')).toHaveText('One');
		await expect(
			page.locator('[data-edytor] > [data-edytor-block]').last().locator('[data-edytor-content]')
		).toHaveText('After history');
		issues.assertClean();
	});

	test('the + menu closed with Escape adds nothing and keeps the caret', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page, 'plus-escape');
		await createTextInEndBlock(page, 'One');
		const count = await page.locator('[data-edytor] > [data-edytor-block]').count();
		await openPlusOnEnd(page);
		await expect(page.getByTestId('slash-menu').locator('input')).toBeFocused();
		await page.keyboard.type('head');
		await page.keyboard.press('Escape');
		await expect(page.getByTestId('slash-menu')).toHaveCount(0);
		await expect(page.locator('[data-edytor] > [data-edytor-block]')).toHaveCount(count);
		await page.keyboard.type(' two');
		await expect(textInBlock(page, 'page-end')).toHaveText('One two');
		issues.assertClean();
	});
});
