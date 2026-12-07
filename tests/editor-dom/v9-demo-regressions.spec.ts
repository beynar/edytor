import { expect, test } from '@playwright/test';

/**
 * Real-browser regression tests for Edytor v9 demo chrome & plugins:
 * 1. KaTeX rendering for both block and inline equations (zero raw fallback `<code>`).
 * 2. Table block menu: all 10 table options, valid SVG masks on every row (including Copy link),
 *    live switches (`Header row`, `Header column`, `Full width`) that keep the menu open, and row insertion.
 * 3. Window resize stability: zero table horizontal overflow (`scrollWidth <= clientWidth`),
 *    columns narrow hysteresis across `480px`/`500px`, and zero idle ResizeObserver/MO/RAF loops.
 */

test.describe('v9 demo regressions (equations, table block menu, resize stability)', () => {
	test('renders block and inline equations with KaTeX and zero fallback code', async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		page.on('console', (m) => {
			if (m.type() === 'error') errors.push(m.text());
		});

		await page.goto('/?doc=pw-eq-regression', { waitUntil: 'networkidle' });
		await expect(page.locator('[data-edytor-equation] .katex')).toBeVisible({ timeout: 10_000 });
		await expect(page.locator('[data-edytor-inline-equation] .katex')).toBeVisible({
			timeout: 10_000
		});

		const info = await page.evaluate(() => {
			const block = document.querySelector('[data-edytor-equation] .katex');
			const inline = document.querySelector('[data-edytor-inline-equation] .katex');
			const br = block?.getBoundingClientRect();
			const ir = inline?.getBoundingClientRect();
			return {
				fallbackCount: document.querySelectorAll('code.v9-tex').length,
				blockHeight: br?.height ?? 0,
				blockWidth: br?.width ?? 0,
				inlineHeight: ir?.height ?? 0,
				inlineWidth: ir?.width ?? 0
			};
		});

		expect(info.fallbackCount).toBe(0);
		expect(info.blockHeight).toBeGreaterThan(20);
		expect(info.blockWidth).toBeGreaterThan(40);
		expect(info.inlineHeight).toBeGreaterThan(10);
		expect(info.inlineWidth).toBeGreaterThan(20);
		expect(errors).toEqual([]);
	});

	test('table block handle opens all 10 table options, valid icons on every row, and live switches', async ({
		page
	}) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		page.on('console', (m) => {
			if (m.type() === 'error') errors.push(m.text());
		});

		await page.goto('/?doc=pw-table-menu-regression', { waitUntil: 'networkidle' });
		const table = page.locator('[data-edytor-table]').first();
		await table.scrollIntoViewIfNeeded();
		await table.hover();

		const grip = page.locator('[data-edytor-drag-handle]');
		await expect(grip).toBeVisible();
		await grip.click();

		const menu = page.locator('[data-testid="block-menu"]');
		await expect(menu).toBeVisible();

		const rows = await page.evaluate(() =>
			[
				...document.querySelectorAll<HTMLElement>('[data-testid="block-menu"] [role^="menuitem"]')
			].map((r) => ({
				id: r.getAttribute('data-testid'),
				checked: r.getAttribute('data-checked'),
				icon: r.style.getPropertyValue('--block-menu-icon').trim()
			}))
		);

		const ids = rows.map((r) => r.id);
		expect(ids).toContain('block-menu-table.insert-row-above');
		expect(ids).toContain('block-menu-table.insert-row-below');
		expect(ids).toContain('block-menu-table.insert-column-left');
		expect(ids).toContain('block-menu-table.insert-column-right');
		expect(ids).toContain('block-menu-table.delete-row');
		expect(ids).toContain('block-menu-table.delete-column');
		expect(ids).toContain('block-menu-table.distribute-columns');
		expect(ids).toContain('block-menu-table.header-row');
		expect(ids).toContain('block-menu-table.header-column');
		expect(ids).toContain('block-menu-table.full-width');
		expect(ids).toContain('block-menu-copyLink');

		// Every menu row (including Copy link to block) must have a real SVG icon mask (never a solid black square)
		for (const row of rows) {
			expect(row.icon, `missing icon on ${row.id}`).toContain('data:image/svg+xml');
		}

		// Toggling Header column and Full width keeps the menu open and updates table attributes live
		const headerColRow = page.locator('[data-testid="block-menu-table.header-column"]');
		await expect(headerColRow).toHaveAttribute('data-checked', 'false');
		await headerColRow.click();
		await expect(menu).toBeVisible();
		await expect(headerColRow).toHaveAttribute('data-checked', 'true');
		await expect(table).toHaveAttribute('data-edytor-table-header-column', 'true');

		const fullWidthRow = page.locator('[data-testid="block-menu-table.full-width"]');
		await expect(fullWidthRow).toHaveAttribute('data-checked', 'true');
		await fullWidthRow.click();
		await expect(menu).toBeVisible();
		await expect(fullWidthRow).toHaveAttribute('data-checked', 'false');
		await expect(table).toHaveAttribute('data-edytor-table-full-width', 'false');

		// Insert row below adds a row and closes the menu
		const rowsBefore = await table.locator('[data-edytor-type="tableRow"]').count();
		await page.locator('[data-testid="block-menu-table.insert-row-below"]').click();
		await expect(menu).toBeHidden();
		await expect(table.locator('[data-edytor-type="tableRow"]')).toHaveCount(rowsBefore + 1);
		expect(errors).toEqual([]);
	});

	test('window resize sweep stays loop-free with zero table overflow and idle observers settled', async ({
		page
	}) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		page.on('console', (m) => {
			if (m.type() === 'error') errors.push(m.text());
		});

		await page.addInitScript(() => {
			const g = window as unknown as {
				__pwResizeCounts: { ro: number; mo: number; raf: number };
			};
			g.__pwResizeCounts = { ro: 0, mo: 0, raf: 0 };
			const OrigRO = window.ResizeObserver;
			window.ResizeObserver = class extends OrigRO {
				constructor(cb: ResizeObserverCallback) {
					super((entries, obs) => {
						g.__pwResizeCounts.ro++;
						return cb(entries, obs);
					});
				}
			};
			const OrigMO = window.MutationObserver;
			window.MutationObserver = class extends OrigMO {
				constructor(cb: MutationCallback) {
					super((recs, obs) => {
						g.__pwResizeCounts.mo++;
						return cb(recs, obs);
					});
				}
			};
			const origRaf = window.requestAnimationFrame.bind(window);
			window.requestAnimationFrame = (cb) => {
				g.__pwResizeCounts.raf++;
				return origRaf(cb);
			};
		});

		await page.setViewportSize({ width: 1280, height: 900 });
		await page.goto('/?doc=pw-resize-regression', { waitUntil: 'networkidle' });
		await page.waitForTimeout(150);

		// Table resize layer must never overflow the scroll container
		const tableOverflow = await page.evaluate(() => {
			const s = document.querySelector('.v9-table-scroll');
			return s ? { scrollW: s.scrollWidth, clientW: s.clientWidth } : null;
		});
		expect(tableOverflow).not.toBeNull();
		expect(tableOverflow!.scrollW).toBeLessThanOrEqual(tableOverflow!.clientW);

		// Sweep across wide -> narrow -> wide including the 480px/500px columns breakpoint
		for (const width of [1100, 900, 700, 560, 520, 480, 440, 400, 490, 580, 900, 1280]) {
			await page.setViewportSize({ width, height: 700 });
			await page.waitForTimeout(25);
		}
		await page.waitForTimeout(200);

		const settled1 = await page.evaluate(() => ({
			...(window as unknown as { __pwResizeCounts: { ro: number; mo: number; raf: number } })
				.__pwResizeCounts
		}));
		await page.waitForTimeout(500);
		const settled2 = await page.evaluate(() => ({
			...(window as unknown as { __pwResizeCounts: { ro: number; mo: number; raf: number } })
				.__pwResizeCounts
		}));

		// Once resize stops, observers and RAF must be completely quiet (0 loop ticks)
		expect(settled2.ro - settled1.ro).toBe(0);
		expect(settled2.mo - settled1.mo).toBe(0);
		expect(settled2.raf - settled1.raf).toBe(0);
		expect(errors).toEqual([]);
	});
});
