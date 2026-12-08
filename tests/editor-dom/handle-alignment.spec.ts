import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

const ALIGNMENT_TOLERANCE_PX = 4;

/** Hover a block (scrolling it into view first) and wait for the floating handle to target it. */
const hoverBlockHandle = async (page: Page, blockId: string) => {
	const block = page.locator(`[data-edytor-block="${blockId}"]`).first();
	await block.scrollIntoViewIfNeeded();
	const target = block.locator('[data-edytor-content]').first();
	const loc = (await target.count()) > 0 ? target : block;
	const rect = (await loc.boundingBox())!;
	await page.mouse.move(
		rect.x + Math.min(20, rect.width / 2),
		rect.y + Math.min(12, rect.height / 2)
	);
	const handle = page.locator(`[data-testid="block-handle"][data-block-id="${blockId}"]`);
	await expect(handle).toBeVisible();
	return handle;
};

const readSingleBlockAlignment = (page: Page, blockId: string) =>
	page.evaluate((id) => {
		const handle = document.querySelector<HTMLElement>(
			`[data-testid="block-handle"][data-block-id="${id}"]`
		);
		const block = document.querySelector<HTMLElement>(`[data-edytor-block="${id}"]`);
		if (!handle || !block)
			return { id, handleCenter: NaN, lineCenter: NaN, delta: NaN, leftOfBlock: false };

		const firstTextLineCenter = (element: Element) => {
			const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			let leaf = walker.nextNode();
			while (leaf) {
				const content = leaf.textContent ?? '';
				const firstNonSpace = content.search(/\S/);
				if (firstNonSpace >= 0) {
					const range = document.createRange();
					range.setStart(leaf, firstNonSpace);
					range.setEnd(leaf, firstNonSpace + 1);
					const rect = range.getBoundingClientRect();
					if (rect.height > 0) return rect.top + rect.height / 2;
				}
				leaf = walker.nextNode();
			}
			const r = element.getBoundingClientRect();
			return r.top + Math.min(r.height, 28) / 2;
		};

		const handleRect = handle.getBoundingClientRect();
		const blockRect = block.getBoundingClientRect();
		const handleCenter = handleRect.top + handleRect.height / 2;
		const type = block.getAttribute('data-edytor-type');
		const line = type === 'code' ? block : block.querySelector(':scope > [data-edytor-content]');
		const lineCenter =
			type === 'code' || !line
				? blockRect.top + Math.min(blockRect.height, 28) / 2
				: firstTextLineCenter(line);

		return {
			id,
			handleCenter,
			lineCenter,
			delta: handleCenter - lineCenter,
			leftOfBlock: handleRect.right <= blockRect.left + 3
		};
	}, blockId);

const readMenuGeometry = (page: Page, blockId: string) =>
	page.evaluate((id) => {
		const handle = document.querySelector<HTMLElement>(
			`[data-testid="block-handle"][data-block-id="${id}"]`
		);
		const menu = document.querySelector<HTMLElement>('[data-testid="block-menu"]');
		if (!handle || !menu) throw new Error(`Missing handle or menu for ${id}`);
		const handleRect = handle.getBoundingClientRect();
		const menuRect = menu.getBoundingClientRect();
		return {
			xGap: menuRect.left - handleRect.right,
			yGap: menuRect.top - handleRect.top,
			handleX: handleRect.left,
			handleY: handleRect.top,
			menuLeft: menuRect.left,
			menuTop: menuRect.top,
			isUnclamped:
				handleRect.right + 8 + menuRect.width < window.innerWidth - 8 &&
				handleRect.top + menuRect.height < window.innerHeight - 8
		};
	}, blockId);

const openMenu = async (page: Page, blockId: string) => {
	const handle = await hoverBlockHandle(page, blockId);
	await handle.click();
	await expect(page.getByRole('menu', { name: 'Block actions' })).toBeVisible();
};

const expectMenuAligned = async (page: Page, blockId: string) => {
	const geometry = await readMenuGeometry(page, blockId);
	expect(geometry.isUnclamped).toBe(true);
	await expect
		.poll(async () => Math.abs((await readMenuGeometry(page, blockId)).xGap))
		.toBeLessThanOrEqual(16);
	await expect
		.poll(async () => Math.abs((await readMenuGeometry(page, blockId)).yGap))
		.toBeLessThanOrEqual(8);
};

test.describe('demo block handle alignment', () => {
	test('centers the floating handle on each hovered block’s first visible row', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 1440, height: 1100 });
		await page.goto('/');
		await waitForEditorReady(page);
		await page.waitForFunction(() => document.fonts.status === 'loaded');

		const blockIds = [
			'page-section',
			'page-section-intro',
			'page-callout',
			'page-bullet-one',
			'page-quote',
			'page-toggle',
			'page-code'
		];

		for (const id of blockIds) {
			await hoverBlockHandle(page, id);
			await expect
				.poll(
					async () => {
						const row = await readSingleBlockAlignment(page, id);
						return Math.abs(row.delta) <= ALIGNMENT_TOLERANCE_PX && row.leftOfBlock;
					},
					{ message: `Alignment failed for ${id}` }
				)
				.toBe(true);
		}
		issues.assertClean();
	});

	test('keeps the open block menu beside its handle while scrolling', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 1440, height: 1100 });
		await page.goto('/');
		await waitForEditorReady(page);
		await openMenu(page, 'page-intro');
		await expectMenuAligned(page, 'page-intro');
		const before = await readMenuGeometry(page, 'page-intro');
		await page.evaluate(() => window.scrollBy(0, 80));
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(40);
		await expect
			.poll(async () => (await readMenuGeometry(page, 'page-intro')).handleY)
			.toBeLessThan(before.handleY - 40);
		await expectMenuAligned(page, 'page-intro');
		issues.assertClean();
	});

	test('keeps the open block menu beside its handle after viewport resize', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 1440, height: 1100 });
		await page.goto('/');
		await waitForEditorReady(page);
		await openMenu(page, 'page-intro');
		await expectMenuAligned(page, 'page-intro');
		const before = await readMenuGeometry(page, 'page-intro');
		await page.setViewportSize({ width: 1200, height: 1100 });
		await expect
			.poll(async () => (await readMenuGeometry(page, 'page-intro')).handleX)
			.toBeLessThan(before.handleX - 40);
		await expectMenuAligned(page, 'page-intro');
		issues.assertClean();
	});

	test('realigns a handle after its block moves', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 1440, height: 1100 });
		await page.goto('/');
		await waitForEditorReady(page);
		await openMenu(page, 'page-section');
		await page.getByRole('menuitem', { name: 'Move down' }).click();
		await hoverBlockHandle(page, 'page-section');
		await expect
			.poll(async () => Math.abs((await readSingleBlockAlignment(page, 'page-section')).delta))
			.toBeLessThanOrEqual(ALIGNMENT_TOLERANCE_PX);
		issues.assertClean();
	});

	test('aligns a handle when a readonly editor becomes editable', async ({ page }) => {
		const issues = trackPageIssues(page);
		await page.goto('/test/dom?scenario=callout&handles=true&dynamicReadonly=true&readonly=true');
		await waitForEditorReady(page, { requireRuntime: true });
		const firstBlock = page.locator('[data-edytor-block]').first();
		const id = (await firstBlock.getAttribute('data-edytor-block'))!;
		await firstBlock.hover();
		await expect(page.getByTestId('block-handle')).toHaveCount(0);

		await page.getByTestId('toggle-readonly').click();
		await hoverBlockHandle(page, id);
		await expect
			.poll(async () => Math.abs((await readSingleBlockAlignment(page, id)).delta))
			.toBeLessThanOrEqual(ALIGNMENT_TOLERANCE_PX);
		issues.assertClean();
	});

	test('keeps a flipped menu in a narrow viewport and keeps the keyboard row in view', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 390, height: 500 });
		await page.goto('/');
		await waitForEditorReady(page);
		// Open via Mod+/ or grip so even when the left gutter is narrow the menu opens cleanly.
		await page.locator('[data-edytor-block="page-title"] [data-edytor-content]').click();
		await page.keyboard.press('ControlOrMeta+/');
		await expect(page.getByRole('menu', { name: 'Block actions' })).toBeVisible();
		await page.keyboard.press('End');
		await expect
			.poll(() =>
				page.evaluate(() => {
					const menu = document.querySelector<HTMLElement>('[data-testid="block-menu"]');
					const focused = menu?.querySelector<HTMLElement>('[data-selected="true"]');
					if (!menu || !focused) return false;
					const menuRect = menu.getBoundingClientRect();
					const focusedRect = focused.getBoundingClientRect();
					return (
						menuRect.left >= 0 &&
						menuRect.right <= innerWidth &&
						menuRect.top >= 0 &&
						menuRect.bottom <= innerHeight &&
						focused.textContent?.includes('Delete') &&
						focusedRect.top >= menuRect.top &&
						focusedRect.bottom <= menuRect.bottom
					);
				})
			)
			.toBe(true);
		issues.assertClean();
	});
});
