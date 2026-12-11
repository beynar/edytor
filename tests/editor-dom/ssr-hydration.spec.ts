import { expect, test } from './editorTest';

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
	});

	test('raw HTTP GET /test/ssr?ssr=0 omits data-edytor-block SSR markup', async ({ request }) => {
		const response = await request.get('/test/ssr?ssr=0');
		expect(response.ok()).toBe(true);
		const html = await response.text();

		expect(html).toContain('data-edytor');
		expect(html).not.toContain('data-edytor-block');
	});

	test('Chromium hydrates /test/ssr with zero warnings, zero errors, zero CLS, and immediate live editing', async ({
		page
	}) => {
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
		expect(cls).toBeLessThan(0.001);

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
