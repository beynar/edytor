/**
 * Bound inputs inside a custom Svelte void block (`DemoWidget.svelte` on `/`)
 * keep focus and receive every keystroke / clipboard operation while writing
 * to `block.data`; the editor's caret is never written back over the input.
 */
import { expect, test } from './editorTest';
import { skipUnlessBrowser } from './browserExpectations';
import { modKey, waitForEditorReady } from './helpers';

const widgetData = (page: import('@playwright/test').Page) =>
	page.evaluate(() => {
		const el = document.querySelector('[data-edytor-block="page-widget"]');
		const input = el?.querySelector<HTMLInputElement>('input');
		const btn = el?.querySelector<HTMLButtonElement>('button');
		return { note: input?.value ?? '', button: btn?.textContent?.trim() ?? '' };
	});

test.describe('bound inputs edit block properties', () => {
	test('typing into a bound field keeps its focus and writes each keystroke', async ({ page }) => {
		await page.goto(`/?doc=props-type-${Date.now()}`);
		await waitForEditorReady(page);
		const intro = page.locator('[data-edytor-block="page-section-intro"] [data-edytor-content]');
		await intro.click();
		const note = page.locator('[data-edytor-block="page-widget"] input[placeholder="Type a note"]');
		await note.scrollIntoViewIfNeeded();
		await note.click();
		await page.keyboard.type('Plan', { delay: 20 });
		await expect(note).toHaveValue('Plan');
		await expect(note).toBeFocused();
		const countBtn = page.locator('[data-edytor-block="page-widget"] button').first();
		await countBtn.click();
		await expect.poll(() => widgetData(page)).toEqual({ note: 'Plan', button: 'Clicked 1 times' });
		await expect(intro).toHaveText('Start with a thought. Give it structure when you need it.');
	});

	test('paste, copy and cut in a bound field are the field’s (DR-props-2)', async ({
		page,
		context,
		browserName
	}) => {
		skipUnlessBrowser(browserName, ['chromium'], {
			id: 'chromium-stable-native-clipboard-permissions',
			because: 'Playwright clipboard-read/write permissions are stable only in Chromium here'
		});
		await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		await page.goto(`/?doc=props-clip-${Date.now()}`);
		await waitForEditorReady(page);
		const intro = page.locator('[data-edytor-block="page-section-intro"] [data-edytor-content]');
		await intro.click();
		const note = page.locator('[data-edytor-block="page-widget"] input[placeholder="Type a note"]');
		await note.scrollIntoViewIfNeeded();
		await note.click();
		await page.evaluate(() => navigator.clipboard.writeText('Pasted'));
		await page.keyboard.press(`${modKey}+v`);
		await expect(note).toHaveValue('Pasted');
		await page.keyboard.press(`${modKey}+a`);
		await page.keyboard.press(`${modKey}+x`);
		await expect(note).toHaveValue('');
		await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Pasted');
		await expect(intro).toHaveText('Start with a thought. Give it structure when you need it.');
	});

	test('custom interactive control inside a void widget keeps keys without mutating editor blocks', async ({
		page
	}) => {
		await page.goto(`/?doc=props-ctrl-${Date.now()}`);
		await waitForEditorReady(page);
		const custom = page.locator('[data-edytor-block="page-widget"] .demo-widget-custom');
		await custom.scrollIntoViewIfNeeded();
		await custom.focus();
		await expect(custom).toBeFocused();
		await page.keyboard.press('Enter');
		await page.keyboard.press('Space');
		await expect(custom).toHaveText('Custom element: 2 taps');
		await expect(custom).toBeFocused();
		await expect(page.locator('[data-edytor-block="page-widget"]')).toHaveCount(1);
	});
});
