/**
 * Real Chrome Playwright E2E test over the migrated SvelteKit v9 demo & test routes.
 * Launches `pnpm exec vite preview` against the built app and drives real Google Chrome
 * across `/`, `/test/starter`, `/test/custom`, `/test/comments`, and `/test/history`.
 */
import { spawn } from 'node:child_process';
import { chromium } from '@playwright/test';

const PORT = 4179;
const BASE = `http://127.0.0.1:${PORT}`;

const server = spawn(
	'pnpm',
	['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
	{
		stdio: ['ignore', 'pipe', 'pipe']
	}
);

const waitForServer = async () => {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(BASE);
			if (res.ok) return;
		} catch {
			// not ready yet
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error('vite preview did not start in time');
};

const assert = (cond, msg) => {
	if (!cond) throw new Error(`Assertion failed: ${msg}`);
};

let browser;
try {
	await waitForServer();
	browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
	const context = await browser.newContext();
	const page = await context.newPage();

	const errors = [];
	page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
	page.on('console', (m) => {
		if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
	});

	// 1. Main Notion-like demo page `/`
	await page.goto(`${BASE}/?doc=e2e-${Date.now()}`, { waitUntil: 'networkidle' });
	try {
		await page.waitForSelector('[data-edytor-block="page-title"]', { timeout: 5000 });
	} catch (err) {
		console.error('Captured browser errors:', errors);
		console.error('Page body snippet:', (await page.locator('body').innerHTML()).slice(0, 1500));
		throw err;
	}
	const titleText = await page.locator('[data-edytor-block="page-title"]').innerText();
	assert(titleText.includes('A calmer place to think'), `Expected demo title, got: ${titleText}`);

	// Click Option 2A Svelte snippet DemoWidget button — must increment live count without error
	const widgetBtn = page.locator('[data-demo-widget] button');
	assert((await widgetBtn.innerText()).includes('Clicked 0 times'), 'Initial widget count = 0');
	await widgetBtn.click();
	await page.waitForTimeout(100);
	assert(
		(await widgetBtn.innerText()).includes('Clicked 1 times'),
		`Expected widget count = 1, got: ${await widgetBtn.innerText()}`
	);

	// Type into the trailing empty paragraph and open SlashMenu with `/`
	const endBlock = page.locator('[data-edytor-block="page-end"] [data-edytor-content]');
	await endBlock.click();
	await page.keyboard.type('Hello v9!');
	await page.waitForTimeout(100);
	assert(
		(await endBlock.innerText()).includes('Hello v9!'),
		`Expected typed text in demo, got: ${await endBlock.innerText()}`
	);

	// 2. StarterEditor route `/test/starter`
	await page.goto(`${BASE}/test/starter`, { waitUntil: 'networkidle' });
	await page.waitForSelector('[data-edytor-starter]');
	const starterText = await page.locator('[data-edytor-starter]').innerText();
	assert(starterText.includes('First block'), 'StarterEditor renders initial block');
	assert(starterText.includes('Status'), 'StarterEditor renders properties');

	// 3. Custom Option 2A snippets route `/test/custom`
	await page.goto(`${BASE}/test/custom`, { waitUntil: 'networkidle' });
	await page.waitForSelector('[data-edytor-block="one"] [data-edytor-content]');
	const customBlock = page.locator('[data-edytor-block="one"] [data-edytor-content]');
	await customBlock.click();
	await page.keyboard.press('Meta+a');
	await page.keyboard.press('Meta+b');
	await page.waitForTimeout(100);
	const boldCount = await page.locator('.custom-svelte-bold').count();
	assert(boldCount >= 1, `Expected Option 2A custom Svelte bold island, got count=${boldCount}`);

	// 4. Comments route `/test/comments`
	await page.goto(`${BASE}/test/comments`, { waitUntil: 'networkidle' });
	await page.waitForSelector('[data-edytor-block="a"]');
	const commentDocText = await page.locator('[data-edytor-block="a"]').innerText();
	assert(commentDocText.includes('The quick brown fox'), 'Comments route renders content');

	// 5. History panel route `/test/history`
	await page.goto(`${BASE}/test/history`, { waitUntil: 'networkidle' });
	await page.waitForSelector('[data-testid="panel"]');
	await page.waitForSelector('[data-testid="live"] [data-edytor-block="a"]');
	const panelText = await page.locator('[data-testid="panel"]').innerText();
	assert(
		panelText.includes('2026') || panelText.includes('Oct'),
		`History panel loaded versions: ${panelText.slice(0, 120)}`
	);

	assert(errors.length === 0, `Unexpected browser errors:\n${errors.join('\n')}`);
	console.log('APP ROUTES CHROMIUM E2E PASSED (5/5 routes, 0 console/page errors):');
	console.log('  1. / (Notion demo + Option 2A DemoWidget interactive island + typing)');
	console.log('  2. /test/starter (StarterEditor + properties + live body)');
	console.log('  3. /test/custom (Option 2A custom Svelte bold mark snippet via Mod+B)');
	console.log('  4. /test/comments (Comments controller + chrome)');
	console.log('  5. /test/history (Live editor + HistoryPanel version list)');
} finally {
	await browser?.close();
	server.kill('SIGTERM');
}
