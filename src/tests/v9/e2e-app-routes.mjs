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
	'./node_modules/.bin/vite',
	['preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
	{
		stdio: ['ignore', 'ignore', 'ignore']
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

	// Verify Notion visual layout & features: H1 40px, inline todo, side-by-side columns & table, syntax highlighting, image + caption
	await page.waitForTimeout(600);
	const layout = await page.evaluate(() => {
		const h1 = document.querySelector('[data-edytor-block="page-title"] > h1');
		const todoCb = document
			.querySelector('[data-edytor-block="page-task-one"] input[data-edytor-todo-checkbox]')
			?.getBoundingClientRect();
		const todoText = document
			.querySelector('[data-edytor-block="page-task-one"] [data-edytor-content]')
			?.getBoundingClientRect();
		const colL = document
			.querySelector('[data-edytor-block="page-column-left"]')
			?.getBoundingClientRect();
		const colR = document
			.querySelector('[data-edytor-block="page-column-right"]')
			?.getBoundingClientRect();
		const c11 = document
			.querySelector('[data-edytor-block="page-table-c11"]')
			?.getBoundingClientRect();
		const c12 = document
			.querySelector('[data-edytor-block="page-table-c12"]')
			?.getBoundingClientRect();
		const kw = document.querySelector('[data-edytor-block="page-code"] .th-keyword');
		const img = document.querySelector('[data-edytor-block="page-image"] img');
		return {
			h1Size: h1 ? getComputedStyle(h1).fontSize : null,
			todoInline: !!(
				todoCb &&
				todoText &&
				Math.abs(todoCb.top - todoText.top) < 12 &&
				todoText.left > todoCb.right
			),
			columnsSideBySide: !!(
				colL &&
				colR &&
				Math.abs(colL.top - colR.top) < 10 &&
				colR.left > colL.right
			),
			tableSideBySide: !!(
				c11 &&
				c12 &&
				Math.abs(c11.top - c12.top) < 5 &&
				c12.left >= c11.right - 1
			),
			hasSyntaxHighlight: !!kw && getComputedStyle(kw).color === 'rgb(0, 119, 170)',
			imgLoaded: !!(img && img.getBoundingClientRect().height > 50)
		};
	});
	assert(layout.h1Size === '40px', `Expected 40px H1, got ${layout.h1Size}`);
	assert(layout.todoInline, 'Expected todo checkbox inline with text');
	assert(layout.columnsSideBySide, 'Expected columns side by side');
	assert(layout.tableSideBySide, 'Expected table cells side by side');
	assert(layout.hasSyntaxHighlight, 'Expected TypeScript code syntax highlighting');
	assert(layout.imgLoaded, 'Expected demo image loaded');

	// Test real pointer Drag & Drop via ⋮⋮ block handle
	await page.locator('[data-edytor-block="page-task-two"]').hover();
	await page.waitForSelector('[data-testid="block-handle"]');
	const hBox = await page.locator('[data-testid="block-handle"]').boundingBox();
	const tBox = await page.locator('[data-edytor-block="page-task-one"]').boundingBox();
	await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
	await page.mouse.down();
	await page.mouse.move(tBox.x + 40, tBox.y + 3, { steps: 8 });
	await page.mouse.up();
	await page.waitForTimeout(100);
	const orderAfterDnd = await page.evaluate(() =>
		[...document.querySelectorAll('[data-edytor] > [data-edytor-block]')].map((el) =>
			el.getAttribute('data-edytor-block')
		)
	);
	assert(
		orderAfterDnd.indexOf('page-task-two') < orderAfterDnd.indexOf('page-task-one'),
		'Expected DnD to reorder page-task-two before page-task-one'
	);

	// Table Enter inserts newline inside cell (never creates a new cell)
	const tableRow0 = page.locator('[data-edytor-table] [data-edytor-table-row]').first();
	const tableCell00 = tableRow0.locator('[data-edytor-table-cell]').first();
	const tableCellsBefore = await tableRow0.locator('[data-edytor-table-cell]').count();
	await tableCell00.locator('[data-edytor-content]').click();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
	await page.keyboard.press('Enter');
	await page.keyboard.type('row0-line2');
	assert(
		(await tableRow0.locator('[data-edytor-table-cell]').count()) === tableCellsBefore,
		'Expected Enter in tableCell to keep cell count unchanged'
	);
	assert(
		(await tableCell00.innerText()).includes('row0-line2'),
		'Expected Enter in tableCell to insert newline inside cell'
	);

	// Image caption typing works without deleting image
	const imgCaption = page.locator(
		'[data-edytor-block="page-image"] figcaption[data-edytor-content]'
	);
	await imgCaption.scrollIntoViewIfNeeded();
	await imgCaption.click();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
	await page.keyboard.type('!');
	assert(
		(await page.locator('[data-edytor-block="page-image"]').count()) === 1 &&
			(await imgCaption.innerText()).endsWith('!'),
		'Expected image caption typing to edit caption without deleting image'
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

	// 2. StarterEditor route `/test/starter` — BlockMenu lock on hover + pixel-accurate DnD drop bar
	await page.goto(`${BASE}/test/starter`, { waitUntil: 'networkidle' });
	await page.waitForSelector('[data-edytor-starter]');
	const starterText = await page.locator('[data-edytor-starter]').innerText();
	assert(starterText.includes('First block'), 'StarterEditor renders initial block');
	assert(starterText.includes('Status'), 'StarterEditor renders properties');

	const sb1 = page.locator('[data-edytor] [data-edytor-block]').nth(0);
	const sb2 = page.locator('[data-edytor] [data-edytor-block]').nth(1);
	const sb2Id = await sb2.getAttribute('data-edytor-block');
	await sb2.hover();
	const sGrip = page.locator('[data-testid="block-handle"]');
	await sGrip.waitFor({ state: 'visible' });
	await sGrip.click();
	const sMenu = page.locator('[data-testid="block-menu"]');
	await sMenu.waitFor({ state: 'visible' });
	const sMenuBefore = await sMenu.boundingBox();
	await sb1.hover();
	await page.waitForTimeout(150);
	const sMenuAfter = await sMenu.boundingBox();
	assert(
		Math.abs(sMenuAfter.y - sMenuBefore.y) <= 1 &&
			(await sGrip.getAttribute('data-block-id')) === sb2Id,
		'StarterEditor BlockMenu & BlockHandle stay locked when hovering another block'
	);
	await sGrip.click();
	await page.waitForTimeout(80);
	assert(!(await sMenu.isVisible()), 'Clicking same grip toggles BlockMenu closed');

	// DnD on /test/starter: drop bar must appear on sb2, never at top of viewport (y=0)
	await sb1.hover();
	const sgBox = await sGrip.boundingBox();
	const sb2Box = await sb2.boundingBox();
	await page.mouse.move(sgBox.x + sgBox.width / 2, sgBox.y + sgBox.height / 2);
	await page.mouse.down();
	await page.mouse.move(sb2Box.x + 60, sb2Box.y + sb2Box.height - 3, { steps: 10 });
	await page.waitForTimeout(80);
	const indBox = await page.locator('[data-edytor-drop-indicator]').boundingBox();
	assert(
		indBox &&
			Math.abs(indBox.y - (sb2Box.y + sb2Box.height - 2)) <= 12 &&
			Math.abs(indBox.x - sb2Box.x) <= 12,
		`StarterEditor DnD drop bar misplaced: ${JSON.stringify(indBox)} vs ${JSON.stringify(sb2Box)}`
	);
	await page.mouse.up();
	await page.waitForTimeout(80);
	const starterOrder = await page.locator('[data-edytor] [data-edytor-block]').allTextContents();
	assert(
		starterOrder[0]?.includes('Second block') && starterOrder[1]?.includes('First block'),
		`StarterEditor DnD reorder failed: ${JSON.stringify(starterOrder)}`
	);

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
	server.kill('SIGKILL');
	server.unref();
}
