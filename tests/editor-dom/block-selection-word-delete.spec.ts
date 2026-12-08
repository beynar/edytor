/**
 * DR-rest-1 (rescore-9 follow-up): a word or line delete chord over a block
 * selection deletes the blocks as Backspace does in every engine — the
 * `onDeleteSelectedBlocks` hook runs first (a plugin may keep them), and a
 * selected parent alone goes with its children promoted. Chromium sends a
 * `beforeinput` over the range; Firefox and WebKit send none, so the chord is
 * claimed at its keydown. Expected values are hand-written.
 */
import { expect, test, type Page } from './editorTest';
import { b, model, open } from './probe-helpers';

const shape = async (page: Page) =>
	(await model(page)).map((row) => `${'  '.repeat(row.depth)}${row.id}:${row.text}`);

const caretIn = (page: Page, id: string) =>
	page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first().click();

const marked = (page: Page) =>
	page
		.locator('[data-edytor-selected="true"]')
		.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-edytor-block')));

const CHORDS = ['Alt+Backspace', 'ControlOrMeta+Backspace', 'Alt+Delete'];

test.describe('word and line deletes over a block selection', () => {
	for (const chord of CHORDS) {
		test(`${chord} over a selected parent alone promotes its child`, async ({ page }) => {
			await open(page, [b('P', 'parent', { children: [b('K', 'kid')] }), b('Z', 'after')]);
			await caretIn(page, 'P');
			await page.keyboard.press('ControlOrMeta+a');
			await page.keyboard.press('ControlOrMeta+a');
			await expect.poll(() => marked(page)).toEqual(['P']);
			await page.keyboard.press(chord);
			await expect.poll(() => shape(page)).toEqual(['K:kid', 'Z:after']);
		});
	}
});
