/**
 * WCAG 2.0 / 2.1 A & AA accessibility audit (`@axe-core/playwright`) across
 * real browser states of Edytor and its chrome:
 *   1. Core rich-text editor (paragraphs, headings H1-H3, lists, quote, code, links, marks)
 *   2. Tables & Columns layouts (seeded table + 2-column layout)
 *   3. Find bar open (`Mod+f` with active match highlighted)
 *   4. Slash menu open (typing `/` to open the slash command popover)
 *   5. Formatting toolbar visible (selecting text to display the floating toolbar)
 *   6. Block menu / handle (opening the block menu on a block)
 *   7. Review / Comments chrome (suggestion bar + comment composer & thread card)
 */
import AxeBuilder from '@axe-core/playwright';
import type { Result } from 'axe-core';
import { expect, test, type Page } from './editorTest';
import { modKey, setSelectionByTextIndex, trackPageIssues, waitForEditorReady } from './helpers';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const formatViolations = (violations: Result[]): string[] =>
	violations.map((v) => {
		const nodes = v.nodes
			.map(
				(n) =>
					`${n.target.join(' ')}${n.failureSummary ? ` (${n.failureSummary.replace(/\s+/g, ' ').trim()})` : ''}`
			)
			.join('; ');
		return `[${v.impact ?? 'unknown'}] ${v.id}: ${v.help} -> ${nodes}`;
	});

const expectNoA11yViolations = async (page: Page, include?: string) => {
	// Wait for any CSS enter transitions so color-contrast reads settled styles.
	await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
	let builder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
	if (include) builder = builder.include(include);
	const results = await builder.analyze();
	expect(results.passes.length).toBeGreaterThan(0);
	expect(formatViolations(results.violations), 'Expected zero WCAG 2 A/AA violations').toEqual([]);
};

const openDomFixture = async (
	page: Page,
	children: unknown[],
	params: Record<string, string> = {}
) => {
	const search = new URLSearchParams({
		scenario: 'dst',
		dst: JSON.stringify({ children }),
		...params
	});
	await page.goto(`/test/dom?${search.toString()}`);
	await waitForEditorReady(page);
};

const openStarter = async (page: Page, query = '') => {
	await page.goto(`/test/starter${query}`);
	await page.waitForFunction(() => {
		const view = (window as unknown as { __edytor?: { synced: boolean } }).__edytor;
		return view?.synced === true;
	});
	await expect(page.locator('[data-edytor] [data-edytor-block]').first()).toBeVisible();
};

const contentIndexOf = (page: Page, blockId: string) =>
	page
		.locator(`[data-edytor-block="${blockId}"] [data-edytor-content]`)
		.evaluate((node) => [...document.querySelectorAll('[data-edytor-content]')].indexOf(node));

test.describe('WCAG 2 A/AA axe-core audit', () => {
	test('1. Core rich-text editor (headings, lists, quote, code, links, inline marks)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDomFixture(page, [
			{ id: 'h1', type: 'heading', data: { level: 1 }, content: [{ text: 'Document Title' }] },
			{
				id: 'p1',
				type: 'paragraph',
				content: [
					{ text: 'Regular text with ' },
					{ text: 'bold', marks: { bold: true } },
					{ text: ', ' },
					{ text: 'italic', marks: { italic: true } },
					{ text: ', and a ' },
					{ text: 'documentation link', marks: { link: 'https://edytor.dev' } },
					{ text: '.' }
				]
			},
			{ id: 'h2', type: 'heading', data: { level: 2 }, content: [{ text: 'Lists & Tasks' }] },
			{ id: 'b1', type: 'bullet', content: [{ text: 'First bullet item' }] },
			{ id: 'b2', type: 'bullet', content: [{ text: 'Second bullet item' }] },
			{ id: 'o1', type: 'ordered', content: [{ text: 'First numbered item' }] },
			{ id: 'o2', type: 'ordered', content: [{ text: 'Second numbered item' }] },
			{ id: 't1', type: 'todo', data: { checked: false }, content: [{ text: 'Unchecked task' }] },
			{ id: 't2', type: 'todo', data: { checked: true }, content: [{ text: 'Completed task' }] },
			{ id: 'h3', type: 'heading', data: { level: 3 }, content: [{ text: 'Quote & Code' }] },
			{
				id: 'q1',
				type: 'quote',
				content: [{ text: 'Simplicity is prerequisite for reliability.' }]
			},
			{
				id: 'c1',
				type: 'code',
				data: { language: 'typescript' },
				children: [
					{ type: 'codeLine', content: [{ text: 'const greeting = "hello";' }] },
					{ type: 'codeLine', content: [{ text: 'console.log(greeting);' }] }
				]
			}
		]);

		await expect(page.locator('[data-edytor-block="c1"]')).toBeVisible();
		await expectNoA11yViolations(page, '[data-testid="editor-shell"]');
		issues.assertClean();
	});

	test('2. Tables & Columns layouts (header/rows/cells + 2-column layout)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDomFixture(page, [
			{ id: 'intro', type: 'paragraph', content: [{ text: 'Structured layout content' }] },
			{
				id: 'tbl',
				type: 'table',
				data: { headerRow: true, columns: [{ id: 'c1' }, { id: 'c2' }] },
				children: [
					{
						id: 'r1',
						type: 'tableRow',
						children: [
							{
								id: 'cell-11',
								type: 'tableCell',
								data: { column: 'c1' },
								content: [{ text: 'Name' }]
							},
							{
								id: 'cell-12',
								type: 'tableCell',
								data: { column: 'c2' },
								content: [{ text: 'Role' }]
							}
						]
					},
					{
						id: 'r2',
						type: 'tableRow',
						children: [
							{
								id: 'cell-21',
								type: 'tableCell',
								data: { column: 'c1' },
								content: [{ text: 'Ada' }]
							},
							{
								id: 'cell-22',
								type: 'tableCell',
								data: { column: 'c2' },
								content: [{ text: 'Engineer' }]
							}
						]
					}
				]
			},
			{
				id: 'cols',
				type: 'columns',
				children: [
					{
						id: 'col1',
						type: 'column',
						children: [{ id: 'col1-p', type: 'paragraph', content: [{ text: 'Left column text' }] }]
					},
					{
						id: 'col2',
						type: 'column',
						children: [
							{ id: 'col2-p', type: 'paragraph', content: [{ text: 'Right column text' }] }
						]
					}
				]
			}
		]);

		await expect(page.locator('[data-edytor-block="tbl"]')).toBeVisible();
		await expect(page.locator('[data-edytor-block="cols"]')).toBeVisible();
		// Hover a table cell so table row/column grips & add controls mount as well.
		await page.locator('[data-edytor-block="cell-11"] [data-edytor-content]').hover();
		await expect(page.locator('[data-edytor-table-chrome]').first()).toBeVisible();
		// Click inside the column so the resize separator renders as well.
		await page.locator('[data-edytor-block="col1-p"] [data-edytor-content]').click();
		await expect(
			page.locator('[data-edytor-block="cols"]').getByRole('separator', { name: 'Resize columns' })
		).toBeVisible();

		await expectNoA11yViolations(page, '[data-testid="editor-shell"]');
		issues.assertClean();
	});

	test('3. Find bar open (Mod+f with active match highlighted)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDomFixture(
			page,
			[
				{ id: 'p1', type: 'paragraph', content: [{ text: 'Hello world, hello Edytor' }] },
				{ id: 'p2', type: 'paragraph', content: [{ text: 'Another hello line' }] }
			],
			{ find: 'true' }
		);

		const firstContent = page.locator('[data-edytor-block="p1"] [data-edytor-content]').first();
		await firstContent.click();
		await page.keyboard.press(`${modKey}+f`);

		const findBar = page.locator('[data-edytor-find]');
		const query = page.locator('[data-edytor-find-query]');
		await expect(findBar).toBeVisible();
		await expect(query).toBeFocused();
		await page.keyboard.type('hello');

		await expect(page.locator('[data-edytor-find-count]')).toHaveText('1/3');
		await expect(page.locator('[data-edytor-find-match][data-edytor-find-active]')).toBeVisible();

		await expectNoA11yViolations(page, '[data-testid="editor-shell"]');
		issues.assertClean();
	});

	test('4. Slash menu open (typing / to open the slash command popover)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDomFixture(page, [
			{ id: 'p1', type: 'paragraph', content: [{ text: 'Start typing' }] },
			{ id: 'p2', type: 'paragraph', content: [{ text: '' }] }
		]);

		await page.locator('[data-edytor-block="p2"] [data-edytor-content]').click();
		await page.keyboard.type('/');

		await expect(page.getByTestId('slash-menu')).toBeVisible();
		await expect(page.getByRole('listbox', { name: 'Block commands' })).toBeVisible();

		await expectNoA11yViolations(page, '[data-testid="editor-shell"]');
		issues.assertClean();
	});

	test('5. Formatting toolbar visible (selecting text displays floating toolbar)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDomFixture(page, [
			{ id: 'p1', type: 'paragraph', content: [{ text: 'Select this phrase for formatting' }] }
		]);

		const index = await page
			.locator('[data-edytor-block="p1"] [data-edytor-content]')
			.evaluate((node) => [...document.querySelectorAll('[data-edytor-content]')].indexOf(node));
		await setSelectionByTextIndex(page, index, 0, index, 11);

		const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
		await expect(toolbar).toBeVisible();

		await expectNoA11yViolations(page, '[data-testid="editor-shell"]');
		issues.assertClean();
	});

	test('6. Block menu / handle (opening the block menu on a block)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDomFixture(
			page,
			[
				{ id: 'p1', type: 'paragraph', content: [{ text: 'First paragraph block' }] },
				{ id: 'p2', type: 'paragraph', content: [{ text: 'Second paragraph block' }] }
			],
			{ handles: 'true' }
		);

		const target = page.locator('[data-edytor-block="p1"] [data-edytor-content]').first();
		await target.hover();
		const grip = page.locator('[data-testid="block-handle"][data-block-id="p1"]');
		await expect(grip).toBeVisible();
		await grip.click();

		const menu = page.getByRole('menu', { name: 'Block actions' });
		await expect(menu).toBeVisible();

		await expectNoA11yViolations(page, '[data-testid="editor-shell"]');
		issues.assertClean();
	});

	test('7. Review / Comments chrome (suggestion bar + comment composer & thread)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openStarter(page, '?comments=1');

		const p1Index = await contentIndexOf(page, 'p1');
		const p2Index = await contentIndexOf(page, 'p2');
		const p1Content = page.locator('[data-edytor-block="p1"] [data-edytor-content]');
		const p2Content = page.locator('[data-edytor-block="p2"] [data-edytor-content]');
		const commentMark = page.locator('[data-edytor-block="p1"] mark.v9-comment');

		// 7a. Open comment composer from formatting toolbar and audit draft composer state.
		await setSelectionByTextIndex(page, p1Index, 6, p1Index, 11);
		await expect(page.getByTestId('toolbar-comment')).toBeVisible();
		await page.getByTestId('toolbar-comment').click();

		const composerField = page.locator('[data-edytor-comment-new] textarea');
		await expect(composerField).toBeVisible();
		await expect(composerField).toBeFocused();
		await expectNoA11yViolations(page, '[data-edytor-starter]');

		// Post the comment so a live comment thread card is visible.
		await page.keyboard.type('Please clarify this sentence.');
		await page.keyboard.press('Enter');
		const threadCard = page
			.locator('[data-edytor-comment-card]:not([data-edytor-comment-new])')
			.first();
		await expect(threadCard).toBeVisible();
		await expect(threadCard).toContainText('Please clarify this sentence.');
		await expect(commentMark).toBeVisible();
		await expect(commentMark).toHaveText('block');

		// 7b. Enable suggesting mode and type a tracked suggestion into p2 so SuggestionBar renders.
		const suggestToggle = page.locator('[data-edytor-starter-suggesting]');
		await expect(suggestToggle).toBeVisible();
		await suggestToggle.click();
		await expect(suggestToggle).toHaveAttribute('aria-pressed', 'true');

		await setSelectionByTextIndex(page, p2Index, 'Second block'.length);
		await page.keyboard.type(' proposed edit');

		const suggestionBar = page.locator('[data-suggestion-bar]').first();
		await expect(suggestionBar).toBeVisible();
		await expect(page.locator('[data-edytor-starter-accept-all]')).toBeVisible();

		// Ensure the commented <mark> in p1 stayed intact and p2 received the review suggestion.
		await expect(commentMark).toBeVisible();
		await expect(commentMark).toHaveText('block');
		await expect(p1Content).toHaveText('First block');
		await expect(p2Content).toHaveText('Second block proposed edit');

		await expectNoA11yViolations(page, '[data-edytor-starter]');
		issues.assertClean();
	});

	test('8. Review / Comments chrome in dark theme (contrast & controls)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openStarter(page, '?comments=1&theme=dark');

		const p1Index = await contentIndexOf(page, 'p1');
		const p2Index = await contentIndexOf(page, 'p2');
		const p1Content = page.locator('[data-edytor-block="p1"] [data-edytor-content]');
		const p2Content = page.locator('[data-edytor-block="p2"] [data-edytor-content]');
		const commentMark = page.locator('[data-edytor-block="p1"] mark.v9-comment');

		// Post a comment thread on "block" in p1 in dark mode.
		await setSelectionByTextIndex(page, p1Index, 6, p1Index, 11);
		await expect(page.getByTestId('toolbar-comment')).toBeVisible();
		await page.getByTestId('toolbar-comment').click();
		const composerField = page.locator('[data-edytor-comment-new] textarea');
		await expect(composerField).toBeFocused();
		await page.keyboard.type('Dark mode review note.');
		await page.keyboard.press('Enter');
		await expect(
			page.locator('[data-edytor-comment-card]:not([data-edytor-comment-new])').first()
		).toBeVisible();
		await expect(commentMark).toBeVisible();
		await expect(commentMark).toHaveText('block');

		// Trigger a tracked suggestion in p2 in dark mode.
		const suggestToggle = page.locator('[data-edytor-starter-suggesting]');
		await suggestToggle.click();
		await expect(suggestToggle).toHaveAttribute('aria-pressed', 'true');
		await setSelectionByTextIndex(page, p2Index, 'Second block'.length);
		await page.keyboard.type(' dark edit');
		await expect(page.locator('[data-suggestion-bar]').first()).toBeVisible();

		// Ensure the commented <mark> in p1 stayed intact (and is audited for dark-mode contrast)
		// and p2 received the review suggestion.
		await expect(commentMark).toBeVisible();
		await expect(commentMark).toHaveText('block');
		await expect(p1Content).toHaveText('First block');
		await expect(p2Content).toHaveText('Second block dark edit');

		await expectNoA11yViolations(page, '[data-edytor-starter]');
		issues.assertClean();
	});

	test('9. Kitchen Sink demo route (/) passes full-page WCAG 2 A/AA audit', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.goto('/');
		await waitForEditorReady(page);
		await expectNoA11yViolations(page);
		issues.assertClean();
	});
});
