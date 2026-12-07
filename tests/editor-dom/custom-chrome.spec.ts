/**
 * Custom Svelte 5 mark & block snippets + chrome on `/test/custom`
 * (`?doc=table`, `?doc=code`), driven by keyboard and mouse and audited with axe.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './editorTest';
import { modKey, setSelectionByTextIndex, trackPageIssues, waitForEditorReady } from './helpers';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const KNOWN_GAPS = ['target-size'];

const audit = async (page: Page) => {
	const { violations } = await new AxeBuilder({ page })
		.include('main')
		.withTags(TAGS)
		.disableRules(KNOWN_GAPS)
		.analyze();
	expect(violations.map(({ id, nodes }) => `${id}: ${nodes.length}`)).toEqual([]);
};

const open = async (page: Page, doc?: 'table' | 'code') => {
	await page.goto(`/test/custom${doc ? `?doc=${doc}` : ''}`);
	await waitForEditorReady(page, { requireRuntime: true });
};

const text = (page: Page, id: string) =>
	page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();

const blocks = (page: Page) =>
	page.evaluate(() => {
		const doc = (window as unknown as { __EDYTOR__: any }).__EDYTOR__.doc;
		return doc.children(null).map((id: string) => {
			const blk = doc.block(id);
			return { id, type: blk?.type, text: doc.textOf(id), runs: blk?.runs ?? [] };
		});
	});

test.describe('custom Svelte snippets and chrome on /test/custom', () => {
	test('custom bold mark snippet renders when formatting via toolbar and keyboard', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await setSelectionByTextIndex(page, 0, 0, 0, 5);
		const toolbar = page.getByTestId('selection-toolbar');
		await expect(toolbar).toBeVisible();
		await expect(toolbar).toHaveRole('toolbar');
		await audit(page);

		await page.getByTestId('toolbar-bold').click();
		const boldEl = page.locator('[data-edytor-block="one"] strong.custom-svelte-bold');
		await expect(boldEl).toHaveCount(1);
		await expect(boldEl).toHaveText('hello');
		await expect(boldEl).toHaveAttribute('data-weight', 'true');
		issues.assertClean();
	});

	test('custom callout block snippet renders when turning a paragraph into a callout via block menu', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await text(page, 'two').hover();
		const grip = page.locator('[data-testid="block-handle"][data-block-id="two"]');
		await expect(grip).toBeVisible();
		await grip.click();
		await expect(page.getByRole('menu', { name: 'Block actions' })).toBeVisible();
		await page.getByTestId('block-menu-turnInto').hover();
		await page
			.getByRole('menu', { name: 'Turn into' })
			.getByRole('menuitem', { name: 'Callout', exact: true })
			.click();
		await expect.poll(async () => (await blocks(page))[1]?.type).toBe('callout');
		const callout = page.locator('[data-edytor-block="two"] aside.custom-callout');
		await expect(callout).toHaveCount(1);
		await expect(callout).toHaveAttribute('data-tone', 'info');
		await expect(callout).toContainText('second line');
		issues.assertClean();
	});

	test('block menu filters and deletes a block; Escape closes without mutating', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await text(page, 'three').hover();
		await page.locator('[data-testid="block-handle"][data-block-id="three"]').click();
		await expect(page.getByRole('textbox', { name: 'Search actions' })).toBeFocused();
		await page.keyboard.press('Escape');
		await expect(page.getByRole('menu', { name: 'Block actions' })).toHaveCount(0);

		await text(page, 'three').hover();
		await page.locator('[data-testid="block-handle"][data-block-id="three"]').click();
		await page.keyboard.type('delete');
		await page.keyboard.press('Enter');
		await expect
			.poll(async () => (await blocks(page)).map((b: any) => b.id))
			.toEqual(['one', 'two']);
		issues.assertClean();
	});

	test('slash menu turns a block into Heading 2 and + menu inserts a Quote', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await setSelectionByTextIndex(page, 0, 11);
		await page.keyboard.type(' /head');
		const rows = page.getByTestId('slash-menu-item');
		await expect(rows.first()).toHaveText('Heading 1');
		await page.keyboard.press('ArrowDown');
		await expect(rows.nth(1)).toHaveText('Heading 2');
		await page.keyboard.press('Enter');
		await expect(page.getByTestId('slash-menu')).toHaveCount(0);
		await expect.poll(async () => (await blocks(page))[0]?.type).toBe('heading');
		await expect(page.locator('h2')).toHaveText('hello world ');

		await text(page, 'one').hover();
		await expect(page.locator('[data-testid="block-handle"][data-block-id="one"]')).toBeVisible();
		await page.locator('[data-edytor-block-handle-host] [data-testid="block-add"]').click();
		const field = page.getByTestId('slash-menu').locator('input');
		await expect(field).toBeFocused();
		await page.keyboard.type('quote');
		await expect(rows.first()).toHaveText('Quote');
		await page.keyboard.press('Enter');
		await expect(page.getByTestId('slash-menu')).toHaveCount(0);
		await expect
			.poll(async () => (await blocks(page)).map((b: any) => b.type))
			.toEqual(['heading', 'quote', 'paragraph', 'paragraph']);
		issues.assertClean();
	});

	test('table chrome inserts a row below via the row grip menu on ?doc=table', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, 'table');
		const cellC = (await page.locator('[data-edytor-block="c"]').first().boundingBox())!;
		await page.mouse.move(cellC.x + 10, cellC.y + cellC.height / 2);
		const rowGrip = page.locator('[data-edytor-table-grip="row"]');
		await expect(rowGrip).toBeVisible();
		await rowGrip.click();
		const menu = page.locator('.table-menu');
		await expect(menu).toBeVisible();
		await menu.getByRole('menuitem', { name: /Insert.*below/i }).click();
		await expect(menu).toHaveCount(0);
		await expect
			.poll(() =>
				page.evaluate(() => {
					const doc = (window as unknown as { __EDYTOR__: any }).__EDYTOR__.doc;
					return doc
						.children('T')
						.map((rId: string) => doc.children(rId).map((cId: string) => doc.textOf(cId)));
				})
			)
			.toEqual([
				['a', 'b'],
				['c', 'd'],
				['', ''],
				['e', 'f']
			]);
		issues.assertClean();
	});

	test('code language picker switches SQL to TypeScript on ?doc=code', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, 'code');
		const button = page.locator('button[data-edytor-code-language]');
		await expect(button).toHaveText('SQL');
		await button.click();
		const menu = page.locator('[data-edytor-code-language-menu]');
		const field = menu.locator('input');
		await expect(field).toBeFocused();
		await page.keyboard.type('script');
		await expect(menu.getByRole('option')).toHaveText(['JavaScript', 'TypeScript']);
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await expect(menu).toHaveCount(0);
		await expect(button).toHaveText('TypeScript');
		await expect
			.poll(() =>
				page.evaluate(
					() => (window as unknown as { __EDYTOR__: any }).__EDYTOR__.doc.block('code')?.data
				)
			)
			.toEqual({ language: 'typescript' });
		// Mod+Z restores SQL
		await page.locator('[data-edytor-block="code"] [data-edytor-content]').click();
		await page.keyboard.press(`${modKey}+z`);
		await expect(button).toHaveText('SQL');
		issues.assertClean();
	});
});
