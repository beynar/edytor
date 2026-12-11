import { expect, test } from './editorTest';

const PARITY_IDS = ['yt1', 'tg-closed', 'tg-open-empty', 'eq1', 'toc1'] as const;

test.describe('v9.6 SvelteKit SSR & zero-CLS hydration', () => {
	test('raw HTTP GET /test/ssr emits full semantic SSR HTML before JS executes', async ({
		request
	}) => {
		const response = await request.get('/test/ssr');
		expect(response.ok()).toBe(true);
		const html = await response.text();

		expect(html).toContain('data-edytor');
		expect(html).toContain('data-edytor-block="h1"');
		expect(html).toContain('<h1');
		expect(html).toContain('SSR Hydration Heading');
		expect(html).toContain('<strong');
		expect(html).toContain('bold');
		expect(html).toContain('<a ');
		expect(html).toContain('href="https://edytor.dev"');
		expect(html).toContain('data-edytor-type="table"');
		expect(html).toContain('Cell A');
		expect(html).toContain('data-edytor-type="columns"');
		expect(html).toContain('Left column');
		expect(html).toContain('Right column');

		// P1-5: embed, closed toggle, empty open toggle, equation, and toc SSR markup
		expect(html).toContain('class="v9-embed-frame"');
		expect(html).not.toContain('<iframe');
		expect(html).toMatch(/<div[^>]*data-edytor-children[^>]*\bhidden\b/);
		expect(html).toContain('data-edytor-empty-body');
		expect(html).toContain('v9-equation');
		expect(html).toContain('data-edytor-toc');
	});

	test('raw HTTP GET /test/ssr?ssr=0 omits data-edytor-block SSR markup', async ({ request }) => {
		const response = await request.get('/test/ssr?ssr=0');
		expect(response.ok()).toBe(true);
		const html = await response.text();

		expect(html).toContain('data-edytor');
		expect(html).not.toContain('data-edytor-block');
	});

	test('Chromium hydrates /test/ssr with zero warnings, zero errors, CLS < 0.01, SSR vs live height parity, and immediate live editing', async ({
		browser,
		page
	}) => {
		// Step 1: Measure pure SSR layout (JS disabled) and verify closed toggle child is hidden
		const ssrContext = await browser.newContext({
			javaScriptEnabled: false,
			viewport: { width: 1280, height: 900 }
		});
		const ssrPage = await ssrContext.newPage();
		const ssrHeights: Record<string, number> = {};
		let ssrTableGridWidth: number;
		try {
			await ssrPage.goto('/test/ssr', { waitUntil: 'load' });
			await expect(ssrPage.locator('[data-edytor-block="tg-closed-child"]')).toBeHidden();
			await expect(
				ssrPage.locator('[data-edytor-block="tg-open-empty"] [data-edytor-empty-body]')
			).toBeVisible();
			await expect(ssrPage.locator('[data-edytor-block="yt1"] .v9-embed-frame')).toBeVisible();
			await expect(ssrPage.locator('[data-edytor-block="eq1"] .v9-equation')).toBeVisible();
			await expect(ssrPage.locator('[data-edytor-block="toc1"] [data-edytor-toc]')).toBeVisible();

			const t1GridBox = await ssrPage
				.locator('[data-edytor-block="t1"] [data-edytor-table-grid]')
				.boundingBox();
			expect(t1GridBox).not.toBeNull();
			ssrTableGridWidth = t1GridBox!.width;

			for (const id of PARITY_IDS) {
				const box = await ssrPage.locator(`[data-edytor-block="${id}"]`).boundingBox();
				expect(box, `SSR boundingBox for ${id}`).not.toBeNull();
				ssrHeights[id] = box!.height;
			}
		} finally {
			await ssrContext.close();
		}

		// Step 2: Live Chromium hydration with CLS observer and stubbed external embed iframe
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.route('https://www.youtube-nocookie.com/**', (route) =>
			route.fulfill({
				status: 200,
				contentType: 'text/html',
				body: '<!doctype html><html><body style="margin:0;background:#111"></body></html>'
			})
		);

		const consoleErrors: string[] = [];
		const consoleWarnings: string[] = [];
		const pageErrors: string[] = [];

		page.on('console', (msg) => {
			if (msg.type() === 'error') consoleErrors.push(msg.text());
			else if (msg.type() === 'warning') consoleWarnings.push(msg.text());
		});
		page.on('pageerror', (err) => {
			pageErrors.push(err.stack ?? err.message);
		});

		await page.addInitScript(() => {
			const w = window as unknown as { __CLS_TOTAL__: number };
			w.__CLS_TOTAL__ = 0;
			try {
				const po = new PerformanceObserver((list) => {
					for (const entry of list.getEntries() as Array<
						PerformanceEntry & { value?: number; hadRecentInput?: boolean }
					>) {
						if (!entry.hadRecentInput && typeof entry.value === 'number') {
							w.__CLS_TOTAL__ += entry.value;
						}
					}
				});
				po.observe({ type: 'layout-shift', buffered: true });
			} catch {
				// Browser without layout-shift support
			}
		});

		await page.goto('/test/ssr', { waitUntil: 'load' });

		// Wait for Svelte hydration + imperative Edytor view attachment (no fixed sleep)
		const host = page.locator('[data-edytor]');
		await expect(host).toHaveAttribute('contenteditable', 'true');
		await expect(page.locator('[data-edytor-block="h1"]')).toContainText('SSR Hydration Heading');
		await expect(page.locator('[data-edytor-type="table"]')).toContainText('Cell A');
		await expect(page.locator('[data-edytor-type="columns"]')).toContainText('Left column');
		await expect(page.locator('[data-edytor-block="tg-closed-child"]')).toBeHidden();
		await expect(page.locator('[data-edytor-block="yt1"] iframe.v9-embed-frame')).toBeVisible();
		await expect(page.locator('[data-edytor-block="toc1"] [data-edytor-toc]')).toBeVisible();

		// Flush two animation frames so buffered layout-shift entries settle
		const cls = await page.evaluate(
			() =>
				new Promise<number>((resolve) => {
					requestAnimationFrame(() =>
						requestAnimationFrame(() => {
							resolve((window as unknown as { __CLS_TOTAL__: number }).__CLS_TOTAL__);
						})
					);
				})
		);

		expect(consoleErrors).toEqual([]);
		expect(consoleWarnings).toEqual([]);
		expect(pageErrors).toEqual([]);
		expect(cls).toBeLessThan(0.01);

		// Verify SSR vs live rendered table grid width parity (zero horizontal jump on hydration)
		const liveTableGridBox = await page
			.locator('[data-edytor-block="t1"] [data-edytor-table-grid]')
			.boundingBox();
		expect(liveTableGridBox).not.toBeNull();
		expect(
			Math.abs(liveTableGridBox!.width - ssrTableGridWidth),
			`SSR (${ssrTableGridWidth}px) vs live (${liveTableGridBox!.width}px) table grid width drift`
		).toBeLessThanOrEqual(2);

		// Verify SSR vs live rendered heights match closely across all P1-5 blocks
		for (const id of PARITY_IDS) {
			const liveBox = await page.locator(`[data-edytor-block="${id}"]`).boundingBox();
			expect(liveBox, `live boundingBox for ${id}`).not.toBeNull();
			const diff = Math.abs(liveBox!.height - ssrHeights[id]!);
			expect(
				diff,
				`SSR (${ssrHeights[id]}px) vs live (${liveBox!.height}px) height drift for ${id}`
			).toBeLessThanOrEqual(24);
		}

		// Click into the hydrated editor and type ' live'
		const p1 = page.locator('[data-edytor-block="p1"] [data-edytor-content]').first();
		const box = (await p1.boundingBox())!;
		await page.mouse.click(box.x + box.width - 2, box.y + box.height / 2);
		await page.keyboard.type(' live');

		await expect(p1).toContainText('live');
		expect(consoleErrors).toEqual([]);
		expect(consoleWarnings).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});
