import { expect, test, type Page } from './editorTest';
import { setSelectionByTextIndex, trackPageIssues, waitForEditorReady } from './helpers';

const gotoDemo = async (page: Page, name: string) => {
	await page.goto(`/?doc=${name}-${Date.now()}`);
	await waitForEditorReady(page);
};

const handle = (page: Page, id: string) =>
	page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`);

const showHandle = async (page: Page, id: string) => {
	const blk = page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();
	await blk.scrollIntoViewIfNeeded();
	await blk.hover();
	const h = handle(page, id);
	await expect(h).toBeVisible();
	return h;
};

const openBlockMenu = async (page: Page, id: string) => {
	const h = await showHandle(page, id);
	await h.click();
	await expect(page.getByRole('menu', { name: 'Block actions' })).toBeVisible();
};

/** Notion's "Turn into": the block menu's flyout. */
const turnInto = async (page: Page, id: string, label: string) => {
	await openBlockMenu(page, id);
	await page.getByTestId('block-menu-turnInto').hover();
	await page
		.getByRole('menu', { name: 'Turn into' })
		.getByRole('menuitem', { name: label, exact: true })
		.click();
};

const rootOrder = (page: Page) =>
	page
		.locator('[data-edytor] > [data-edytor-block]')
		.evaluateAll((blocks) => blocks.map((block) => block.getAttribute('data-edytor-block')));

test.describe('document demo', () => {
	test('keeps code block hover consistent with the code surface', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.goto(`/?doc=demo-code-${Date.now()}`);
		const code = page.locator('[data-edytor-block="page-code"] [data-edytor-content]');
		await expect(code).toBeVisible();
		const background = await code.evaluate((node) => getComputedStyle(node).backgroundColor);
		await code.hover();
		await expect
			.poll(() => code.evaluate((node) => getComputedStyle(node).backgroundColor))
			.toBe(background);
		issues.assertClean();
	});

	test('the block menu keeps its block selected, then returns to text', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.goto(`/?doc=demo-menu-${Date.now()}`);
		const block = page.locator('[data-edytor-block="page-section-intro"]');
		await openBlockMenu(page, 'page-section-intro');
		await page.getByTestId('block-menu-turnInto').hover();
		await page
			.getByRole('menu', { name: 'Turn into' })
			.getByRole('menuitem', { name: 'Heading 3', exact: true })
			.click();
		// …and an action returns to a text caret in it.
		await expect(block).not.toHaveAttribute('data-edytor-selected', 'true');
		await expect
			.poll(() =>
				block.evaluate((node) => node.contains(window.getSelection()?.anchorNode ?? null))
			)
			.toBe(true);
		issues.assertClean();
	});

	// Nesting drops land in the lower half of the target's row, more than one
	// nesting step (24px) right of its text start (Notion's zones).
	test('places a dragged block on a new line inside a bullet', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.goto(`/?doc=demo-bullet-${Date.now()}`);
		const target = page.locator('[data-edytor-block="page-bullet-two"]');
		await target.scrollIntoViewIfNeeded();
		const targetBox = await target.boundingBox();
		if (!targetBox) throw new Error('Missing bullet target');
		const h = await showHandle(page, 'page-section-intro');
		await h.dragTo(target, {
			targetPosition: { x: Math.min(80, targetBox.width / 2), y: targetBox.height * 0.75 }
		});
		const child = target.locator('[data-edytor-block="page-section-intro"]');
		await expect(child).toHaveCount(1);
		await expect
			.poll(() =>
				target.evaluate((list) => {
					const content = list.querySelector(':scope > [data-edytor-content]');
					const nested = list.querySelector('[data-edytor-block="page-section-intro"]');
					if (!content || !nested) return false;
					const contentRect = content.getBoundingClientRect();
					const childRect = nested.getBoundingClientRect();
					return childRect.top >= contentRect.bottom - 2;
				})
			)
			.toBe(true);
		issues.assertClean();
	});

	for (const [name, blockId] of [
		['callout', 'page-callout'],
		['todo', 'page-task-one']
	]) {
		test(`places a dragged block below ${name} content`, async ({ page }) => {
			const issues = trackPageIssues(page);
			await page.goto(`/?doc=demo-${name}-${Date.now()}`);
			const target = page.locator(`[data-edytor-block="${blockId}"]`);
			await target.scrollIntoViewIfNeeded();
			const targetBox = await target.boundingBox();
			if (!targetBox) throw new Error(`Missing ${name} target`);
			const h = await showHandle(page, 'page-section-intro');
			await h.dragTo(target, {
				targetPosition: { x: Math.min(80, targetBox.width / 2), y: targetBox.height * 0.75 }
			});
			const child = target.locator('[data-edytor-block="page-section-intro"]');
			await expect(child).toHaveCount(1);
			await expect
				.poll(() =>
					target.evaluate((block) => {
						const content = block.querySelector(':scope > [data-edytor-content]');
						const nested = block.querySelector('[data-edytor-block="page-section-intro"]');
						if (!content || !nested) return false;
						return nested.getBoundingClientRect().top >= content.getBoundingClientRect().bottom - 2;
					})
				)
				.toBe(true);
			issues.assertClean();
		});
	}

	test('keeps nested blocks on the next row across other editable block types', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		for (const [name, blockId, sourceId] of [
			['paragraph', 'page-section-intro', 'page-intro'],
			['heading', 'page-section', 'page-section-intro'],
			['quote', 'page-quote', 'page-section-intro'],
			['numbered list', 'page-bullet-one', 'page-section-intro']
		]) {
			await gotoDemo(page, `nested-${name.replace(/\s/g, '-')}`);
			if (name === 'numbered list') await turnInto(page, blockId, 'Numbered list');
			const target = page.locator(`[data-edytor-block="${blockId}"]`);
			const targetRow = target.locator(':scope > [data-edytor-content]').first();
			await targetRow.scrollIntoViewIfNeeded();
			const targetBox = await targetRow.boundingBox();
			if (!targetBox) throw new Error(`Missing ${name} target`);
			const h = await showHandle(page, sourceId);
			await h.dragTo(targetRow, {
				targetPosition: { x: Math.min(80, targetBox.width / 2), y: targetBox.height * 0.75 }
			});
			const parentId = await page
				.locator(`[data-edytor-block="${sourceId}"]`)
				.evaluate((node) =>
					node.parentElement?.closest('[data-edytor-block]')?.getAttribute('data-edytor-block')
				);
			expect(parentId, `${name} owns the moved block`).toBe(blockId);
			const child = target.locator(`[data-edytor-block="${sourceId}"]`);
			await expect(child, `${name} accepts the nested block`).toHaveCount(1);
			const onNextRow = await target.evaluate((block, movedId) => {
				const ownText = Array.from(
					block.querySelectorAll<HTMLElement>('[data-edytor-content]')
				).filter((text) => text.closest('[data-edytor-block]') === block);
				const nested = block.querySelector<HTMLElement>(`[data-edytor-block="${movedId}"]`);
				if (!ownText.length || !nested) return false;
				const ownTextBottom = Math.max(
					...ownText.map((text) => text.getBoundingClientRect().bottom)
				);
				return nested.getBoundingClientRect().top >= ownTextBottom - 2;
			}, sourceId);
			expect(onNextRow, `${name} renders its child below its text`).toBe(true);
		}
		issues.assertClean();
	});

	test('nests a dragged block into the closed toggle row', async ({ page }) => {
		await gotoDemo(page, 'demo-toggle');
		const toggle = page.locator('[data-edytor-block="ks-toggle-root-closed"]');
		const summary = toggle.locator(':scope > [data-edytor-content]');
		await toggle.scrollIntoViewIfNeeded();
		const h = await showHandle(page, 'page-toggle');
		const source = await h.boundingBox();
		const target = await summary.boundingBox();
		if (!source || !target) throw new Error('Missing toggle drag coordinates');
		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		const over = { x: target.x + 80, y: target.y + target.height * 0.75 };
		await page.mouse.move(over.x, over.y, { steps: 12 });
		const indicator = page.locator('[data-edytor-drop-indicator]');
		await expect
			.poll(async () => {
				await page.mouse.move(over.x, over.y);
				return indicator.getAttribute('data-position');
			})
			.toBe('inside');
		await page.mouse.up();
		const nested = toggle.locator('[data-edytor-block="page-toggle"]');
		await expect(nested).toHaveCount(1);
		await toggle.locator(':scope > [data-edytor-toggle-btn]').click();
		await expect(nested).toBeVisible();
		const summaryBox = await summary.boundingBox();
		const childBox = await nested.boundingBox();
		if (!summaryBox || !childBox) throw new Error('Missing visible toggle rows');
		expect(childBox.y).toBeGreaterThanOrEqual(summaryBox.y + summaryBox.height - 2);
	});

	test('hydrates cleanly and shows a working selection toolbar', async ({ page }) => {
		const issues = trackPageIssues(page);
		const hydrationWarnings: string[] = [];
		page.on('console', (message) => {
			if (message.type() === 'warning' && message.text().includes('hydration_mismatch')) {
				hydrationWarnings.push(message.text());
			}
		});

		await page.goto(`/?doc=demo-hydrate-${Date.now()}`);
		await expect(page.locator('[data-edytor]')).toBeVisible();
		await expect(page.getByRole('heading', { name: /A calmer place to think/ })).toBeVisible();
		const textIndex = await page
			.locator('[data-edytor-content]')
			.evaluateAll((texts) =>
				texts.findIndex((text) => Boolean(text.closest('[data-edytor-block="page-section-intro"]')))
			);
		expect(textIndex).toBeGreaterThanOrEqual(0);
		await setSelectionByTextIndex(page, textIndex, 0, textIndex, 5);
		await expect(page.getByTestId('selection-toolbar')).toBeVisible();
		await page.getByTestId('toolbar-bold').click();
		await expect(page.locator('[data-edytor-block="page-section-intro"] strong')).toHaveCount(1);

		expect(hydrationWarnings).toEqual([]);
		issues.assertClean();
	});

	test('transforms, duplicates, and deletes blocks from the handle menu', async ({ page }) => {
		const issues = trackPageIssues(page);
		await gotoDemo(page, 'demo-menu-ops');
		const calloutCount = await page.locator('[data-edytor-type="callout"]').count();

		await turnInto(page, 'page-section-intro', 'Heading 3');
		await expect(page.locator('[data-edytor-block="page-section-intro"] > h3')).toHaveText(
			'Start with a thought. Give it structure when you need it.'
		);

		await openBlockMenu(page, 'page-callout');
		await page.getByRole('menuitem', { name: /Duplicate/ }).click();
		await expect(page.locator('[data-edytor-type="callout"]')).toHaveCount(calloutCount + 1);

		await openBlockMenu(page, 'page-callout');
		await page.getByRole('menuitem', { name: /Delete/ }).click();
		await expect(page.locator('[data-edytor-block="page-callout"]')).toHaveCount(0);
		await expect(page.locator('[data-edytor-type="callout"]')).toHaveCount(calloutCount);
		issues.assertClean();
	});

	test('moves blocks from the handle menu and nests them with Tab', async ({ page }) => {
		const issues = trackPageIssues(page);
		await gotoDemo(page, 'demo-move');
		const originalOrder = await rootOrder(page);

		await openBlockMenu(page, 'page-callout');
		await page.getByRole('menuitem', { name: /Move up/ }).click();
		await expect
			.poll(async () => (await rootOrder(page)).indexOf('page-callout'))
			.toBe(originalOrder.indexOf('page-callout') - 1);

		// Notion nests from the keyboard: Tab, then Shift+Tab.
		await page.locator('[data-edytor-block="page-task-two"] [data-edytor-content]').first().click();
		await page.keyboard.press('Tab');
		await expect(
			page.locator('[data-edytor] > [data-edytor-block="page-task-two"]')
		).toHaveCount(0);
		await showHandle(page, 'page-task-two');

		await page.keyboard.press('Shift+Tab');
		await expect(
			page.locator('[data-edytor] > [data-edytor-block="page-task-two"]')
		).toHaveCount(1);
		issues.assertClean();
	});

	test('searches actions from the keyboard, and Escape returns to the text', async ({ page }) => {
		const issues = trackPageIssues(page);
		await gotoDemo(page, 'block-menu-keys');
		const calloutCount = await page.locator('[data-edytor-type="callout"]').count();
		await openBlockMenu(page, 'page-callout');
		const search = page.getByRole('textbox', { name: 'Search actions' });
		await expect(search).toBeFocused();
		await page.keyboard.type('dup');
		await expect(
			page.getByRole('menu', { name: 'Block actions' }).getByRole('menuitem')
		).toHaveText([/^Duplicate/]);
		await page.keyboard.press('Enter');
		await expect(page.locator('[data-edytor-type="callout"]')).toHaveCount(calloutCount + 1);

		await openBlockMenu(page, 'page-section-intro');
		await page.keyboard.press('ArrowDown');
		await expect(
			page.getByRole('menu', { name: 'Block actions' }).locator('[data-selected="true"]')
		).toHaveCount(1);
		await page.keyboard.press('Escape');
		await expect(page.getByRole('menu', { name: 'Block actions' })).toHaveCount(0);
		await expect
			.poll(() =>
				page
					.locator('[data-edytor-block="page-section-intro"]')
					.evaluate((node) => node.contains(window.getSelection()?.anchorNode ?? null))
			)
			.toBe(true);
		issues.assertClean();
	});

	test('creates an editable code block from the slash menu', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.goto(`/?doc=demo-slash-code-${Date.now()}`);
		await page.locator('[data-edytor-block="page-end"] [data-edytor-content]').click();
		await page.keyboard.type('/code');
		await expect(page.getByTestId('slash-menu-item')).toHaveText('Code');
		await page.keyboard.press('Enter');
		await page.keyboard.type('hello');
		await expect(
			page.locator('[data-edytor-block="page-end"] [data-edytor-content]')
		).toContainText('hello');
		issues.assertClean();
	});

	test('copies code and block links', async ({ page, browserName }) => {
		test.skip(browserName !== 'chromium', 'Clipboard permission is verified in Chromium');
		const issues = trackPageIssues(page);
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
		await page.goto(`/?doc=demo-copy-${Date.now()}`);
		await expect(page.locator('#block-page-callout')).toHaveCount(1);

		const copyBtn = page
			.locator('[data-edytor-block="page-code"]')
			.getByRole('button', { name: 'Copy' });
		await copyBtn.scrollIntoViewIfNeeded();
		await copyBtn.click();
		await expect
			.poll(() => page.evaluate(() => navigator.clipboard.readText()))
			.toContain('export function fibonacci');

		await openBlockMenu(page, 'page-callout');
		await page.getByRole('menuitem', { name: /Copy link to block/ }).click();
		await expect
			.poll(() => page.evaluate(() => navigator.clipboard.readText()))
			.toMatch(/#block-page-callout$/);
		issues.assertClean();
	});
});
