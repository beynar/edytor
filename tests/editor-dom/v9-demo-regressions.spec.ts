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
		await expect(page.locator('[data-edytor-equation] .katex').first()).toBeVisible({
			timeout: 10_000
		});
		await expect(page.locator('[data-edytor-inline-equation] .katex').first()).toBeVisible({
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
		await expect(menu.locator('.block-menu-heading')).toHaveText('Table');
		await expect(page.locator('[data-testid="block-menu-color"]')).toBeDisabled();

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

	test('Notion parity: CodeHeader + searchable LanguageMenu, MediaEmpty, BlockMenu polish, HTML table paste, and reactive table + bar', async ({
		page
	}) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		page.on('console', (m) => {
			if (m.type() === 'error') errors.push(m.text());
		});

		await page.setViewportSize({ width: 1200, height: 900 });
		await page.goto('/?doc=pw-notion-parity', { waitUntil: 'networkidle' });

		// 1. CodeHeader + searchable LanguageMenu (fallback native <select> hidden)
		const codeBlock = page.locator('[data-edytor-type="code"]').first();
		await codeBlock.scrollIntoViewIfNeeded();
		await expect(codeBlock.locator('.edytor-code-lang-select')).toBeHidden();
		const langBtn = codeBlock.locator('[data-edytor-code-language]');
		await expect(langBtn).toBeVisible();
		await langBtn.click();
		const langMenu = page.locator('[data-edytor-code-language-menu]');
		await expect(langMenu).toBeVisible();
		await langMenu.locator('input').fill('python');
		await page.keyboard.press('Enter');
		await expect(langMenu).toBeHidden();
		await expect(langBtn).toContainText('Python');

		// 2. Callout BlockMenu: heading "Callout" + Change icon opens CalloutIcons picker
		const callout = page.locator('[data-edytor-type="callout"]').first();
		await callout.scrollIntoViewIfNeeded();
		await callout.locator('[data-edytor-callout-title]').hover();
		const grip = page.locator('[data-edytor-drag-handle]');
		await expect(grip).toBeVisible();
		await grip.click();
		const menu = page.locator('[data-testid="block-menu"]');
		await expect(menu).toBeVisible();
		await expect(menu.locator('.block-menu-heading')).toHaveText('Callout');
		await expect(
			menu.locator('[data-testid="block-menu-duplicate"] .block-menu-hint')
		).toBeVisible();
		await page.locator('[data-testid="block-menu-callout.icon"]').click();
		await expect(page.locator('.callout-icons')).toBeVisible();
		await page.keyboard.press('Escape');

		// 3. Mod+/ opens BlockMenu on paragraph with active Turn into checkmark, and /image mounts MediaEmpty
		const firstPara = page.locator('[data-edytor-type="paragraph"] [data-edytor-content]').first();
		await firstPara.scrollIntoViewIfNeeded();
		await firstPara.click();
		const mod = await page.evaluate(() =>
			/mac|iphone|ipad/i.test(navigator.platform ?? '') ? 'Meta' : 'Control'
		);
		await page.keyboard.press(`${mod}+/`);
		await expect(menu).toBeVisible();
		await expect(menu.locator('.block-menu-heading')).toHaveText('Text');
		await page.locator('[data-testid="block-menu-turnInto"]').hover();
		await expect(page.locator('[data-testid="block-menu-turnInto:paragraph"]')).toHaveAttribute(
			'data-current',
			'true'
		);
		await page.keyboard.press('Escape');

		// Insert empty image via slash menu -> MediaEmpty appears and submits URL
		const beforeEmptyImgs = await page.locator('[data-edytor-image-add]').count();
		await firstPara.click();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('/image');
		await expect(page.locator('[data-edytor-slash-menu], .slash-menu').first()).toBeVisible();
		await page.keyboard.press('Enter');
		await expect(page.locator('[data-edytor-image-add]')).toHaveCount(beforeEmptyImgs + 1);
		const addImgBtn = page.locator('[data-edytor-image-add]').first();
		await addImgBtn.click();
		const imgInput = page.locator('[data-edytor-image-form] input').first();
		await expect(imgInput).toBeVisible();
		await imgInput.fill(
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
		);
		await page.keyboard.press('Enter');
		await expect(page.locator('[data-edytor-image-add]')).toHaveCount(beforeEmptyImgs);

		// 4. Table + row bar updates width reactively when viewport resizes during hover
		const table = page.locator('[data-edytor-table]').first();
		await table.scrollIntoViewIfNeeded();
		const firstCell = table.locator('[data-edytor-type="tableCell"]').first();
		await firstCell.hover();
		const addRowBar = page.locator('.edytor-table-add-row');
		await expect(addRowBar).toBeVisible();
		const w1 = await addRowBar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
		await page.setViewportSize({ width: 700, height: 900 });
		await expect
			.poll(async () => {
				const tableW = await table.evaluate((el) => Math.round(el.getBoundingClientRect().width));
				const barW = await addRowBar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
				return barW !== w1 && Math.abs(barW - tableW) <= 2;
			})
			.toBe(true);

		// 5. Inline equation Mod+Shift+E stays anchored while typing, cleans up empty atom on Escape without orphan undo
		await firstPara.scrollIntoViewIfNeeded();
		await firstPara.click();
		const inlineBefore = await page.locator('[data-edytor-inline-equation]').count();
		await page.keyboard.press(`${mod}+Shift+E`);
		const eqPanel = page.locator('[data-edytor-equation-editor]');
		await expect(eqPanel).toBeVisible();
		await expect(page.locator('[data-edytor-inline-equation]')).toHaveCount(inlineBefore + 1);
		const eqTextarea = eqPanel.locator('textarea');
		await eqTextarea.fill('a^2+b^2');
		// Panel must stay anchored near the inline equation (never drift to 0,0) and keep data-editing
		const activeInline = page.locator('[data-edytor-inline-equation][data-editing="true"]');
		await expect(activeInline).toHaveCount(1);
		const ir = await activeInline.boundingBox();
		const pr = await eqPanel.boundingBox();
		expect(ir).not.toBeNull();
		expect(pr).not.toBeNull();
		const distY = Math.min(
			Math.abs(pr!.y - (ir!.y + ir!.height)),
			Math.abs(ir!.y - (pr!.y + pr!.height))
		);
		expect(distY, `panel=${JSON.stringify(pr)} inline=${JSON.stringify(ir)}`).toBeLessThan(40);
		expect(pr!.y, `panel=${JSON.stringify(pr)} inline=${JSON.stringify(ir)}`).toBeGreaterThan(50);
		await page.keyboard.press('Enter');
		await expect(eqPanel).toBeHidden();
		await expect(page.locator('[data-edytor-inline-equation]')).toHaveCount(inlineBefore + 1);

		// Empty inline equation closed with Escape is removed cleanly (and Undo does not resurrect it)
		await firstPara.click({ position: { x: 10, y: 10 } });
		await page.keyboard.press(`${mod}+Shift+E`);
		await expect(eqPanel).toBeVisible();
		await expect(page.locator('[data-edytor-inline-equation]')).toHaveCount(inlineBefore + 2);
		await page.keyboard.press('Escape');
		await expect(eqPanel).toBeHidden();
		await expect(page.locator('[data-edytor-inline-equation]')).toHaveCount(inlineBefore + 1);
		// Undo must step back to before the equation edit, never resurrecting a phantom empty atom
		await page.keyboard.press(`${mod}+z`);
		await expect(page.locator('[data-edytor-inline-equation][data-tex=""]')).toHaveCount(0);

		// 6. Pasting an HTML <table> creates a native table block with header row
		const tablesBefore = await page.locator('[data-edytor-table]').count();
		await firstPara.click();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.evaluate(() => {
			const host = document.querySelector('[data-edytor]') as HTMLElement | null;
			if (!host) return;
			const dt = new DataTransfer();
			dt.setData(
				'text/html',
				'<table><thead><tr><th>Col A</th><th>Col B</th></tr></thead><tbody><tr><td>Val 1</td><td>Val 2</td></tr></tbody></table>'
			);
			dt.setData('text/plain', 'Col A\tCol B\nVal 1\tVal 2');
			host.dispatchEvent(
				new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
			);
		});
		await expect(page.locator('[data-edytor-table]')).toHaveCount(tablesBefore + 1);
		await expect(page.locator('[data-edytor-table]').first()).toContainText('Col A');

		expect(errors).toEqual([]);
	});
});
