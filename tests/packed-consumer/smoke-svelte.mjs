/**
 * Packed Svelte-consumer proof (work unit 4): a REAL Vite/Svelte consumer of
 * the packed `edytor` tarball.
 *
 *   1. `vite build` — the tarball's shipped `.svelte` sources compile through
 *      the consumer's vite-plugin-svelte (the documented component-root
 *      boundary: bundler required, plain node can't — smoke.js pins that).
 *   2. `vite build --ssr` + `render()` — the supported SSR path: a readonly
 *      Edytor server-renders to markup (plain node importing .svelte stays an
 *      expected failure; this is the meaningful SSR check). Repeated renders
 *      clear every interval they start: a view-owned document is released
 *      after the render, never leaked per request.
 *   3. Browser mount — the built app is served (vite preview) and driven in a
 *      real browser via the repo's playwright: the packed component mounts,
 *      renders the supported plugin surface (createRichTextPlugin blocks + marks),
 *      edits content through the real input path AND the facade, mounts the
 *      supported readonly surface, and tears down via svelte `unmount()`.
 *
 * Requires the playwright browsers (installed for the editor-dom lanes); when
 * the binary is unavailable the mount section reports SKIP and the build/SSR
 * checks still run — a skipped mount is always printed, never claimed.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, preview } from 'vite';

const appDir = fileURLToPath(new URL('./svelte-app/', import.meta.url));

// `svelte-app/vite.config.mjs` is a default config (`svelte()` only);
// inline options only select the entry/output per build.
console.log('==> svelte consumer: vite build (client)');
await build({
	root: appDir,
	logLevel: 'warn',
	build: { outDir: 'dist', emptyOutDir: true }
});

const distAssets = readdirSync(new URL('./svelte-app/dist/assets/', import.meta.url));
assert.ok(
	distAssets.some((file) => file.endsWith('.js')),
	'client build must emit a JS bundle'
);
const indexHtml = readFileSync(new URL('./svelte-app/dist/index.html', import.meta.url), 'utf8');
assert.ok(indexHtml.includes('type="module"'), 'dist index.html must reference the bundle');
console.log('    client build emitted:', distAssets.join(', '));

// Plugins ship only when imported: this app uses createRichTextPlugin alone, so
// the code block (CodePlugin + TanStack Highlight + code.css) must not be
// in it. `th-code` is the code plugin's markup/CSS class; the positive
// control below proves the marker survives minification.
const shipped = (dir) =>
	readdirSync(new URL(`./svelte-app/${dir}/assets/`, import.meta.url))
		.map((file) =>
			readFileSync(new URL(`./svelte-app/${dir}/assets/${file}`, import.meta.url), 'utf8')
		)
		.join('\n');
assert.ok(!shipped('dist').includes('codeToken'), 'an app without codePlugin must not ship it');
console.log('==> svelte consumer: vite build (codePlugin entry, positive control)');
await build({
	root: appDir,
	logLevel: 'warn',
	build: { outDir: 'dist-code', emptyOutDir: true, rollupOptions: { input: 'code-entry.js' } }
});
assert.ok(shipped('dist-code').includes('codeToken'), 'an app importing codePlugin ships it');

console.log('==> svelte consumer: vite build --ssr (readonly editor render)');
await build({
	root: appDir,
	logLevel: 'warn',
	build: { ssr: 'ssr-entry.js', outDir: 'dist-ssr', emptyOutDir: true }
});

const ssrAssets = readdirSync(new URL('./svelte-app/dist-ssr/', import.meta.url));
const ssrBundle = ssrAssets.find((file) => file.endsWith('.js') || file.endsWith('.mjs'));
assert.ok(ssrBundle, 'SSR build must emit a node bundle');
// Count every interval the renders start and clear: a view-owned document
// (its awareness sweep) must not outlive the request that rendered it.
const intervals = { set: 0, cleared: new Set(), live: new Set() };
const { setInterval: realSetInterval, clearInterval: realClearInterval } = globalThis;
globalThis.setInterval = (...args) => {
	const handle = realSetInterval(...args);
	intervals.set++;
	intervals.live.add(handle);
	return handle;
};
globalThis.clearInterval = (handle) => {
	if (intervals.live.delete(handle)) intervals.cleared.add(handle);
	return realClearInterval(handle);
};
const ssrModule = await import(new URL(`./svelte-app/dist-ssr/${ssrBundle}`, import.meta.url));
const ssrHtml = ssrModule.html;
assert.ok(typeof ssrHtml === 'string' && ssrHtml.length > 0, 'SSR render must produce html');
assert.ok(ssrHtml.includes('aria-label="SSR editor"'), 'SSR html must render the host container');
assert.ok(!ssrHtml.includes('contenteditable="true"'), 'readonly SSR must not be editable');
console.log('    SSR render OK —', ssrHtml.length, 'bytes of markup');

const renders = 20;
for (let i = 0; i < renders; i++) {
	assert.ok(
		ssrModule.renderOnce().includes('aria-label="SSR editor"'),
		'every SSR render must produce the markup'
	);
}
globalThis.setInterval = realSetInterval;
globalThis.clearInterval = realClearInterval;
assert.equal(
	intervals.live.size,
	0,
	`every SSR render must leave zero intervals running (${intervals.live.size} left running)`
);
assert.equal(
	intervals.cleared.size,
	intervals.set,
	`every SSR render must clear what it started (${intervals.live.size} left running)`
);
console.log(
	`    SSR teardown OK — ${renders + 1} renders, ${intervals.set} intervals, all cleared`
);

// ── browser mount / edit / readonly / teardown ───────────────────────────
let chromium;
let playwrightNote = '';
try {
	({ chromium } = await import('@playwright/test'));
} catch {
	playwrightNote = '@playwright/test not resolvable';
}
if (chromium) {
	try {
		// Fail fast if the browser binary is missing — launch() throws then.
		const probe = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
		await probe.close();
	} catch (error) {
		chromium = undefined;
		playwrightNote = `browser launch failed: ${String(error).split('\n')[0]}`;
	}
}

if (!chromium) {
	console.log(`SKIP: browser mount section not run (${playwrightNote})`);
} else {
	console.log('==> svelte consumer: browser mount/edit/teardown');
	const server = await preview({
		root: appDir,
		logLevel: 'warn',
		build: { outDir: 'dist' },
		preview: { host: '127.0.0.1', port: 0 }
	});
	const address = server.httpServer.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	const url = `http://127.0.0.1:${port}/`;
	const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
	try {
		const page = await browser.newPage();
		const pageErrors = [];
		page.on('pageerror', (error) => pageErrors.push(error.message));
		await page.goto(url, { waitUntil: 'domcontentloaded' });

		// Mount: the packed component renders the seeded document.
		await page.waitForSelector('[data-testid="editable-root"] [data-edytor]');
		await page.waitForSelector('[data-testid="readonly-root"] [data-edytor]');
		assert.equal(
			await page.locator('[data-testid="editable-root"] [data-edytor-type="paragraph"]').count(),
			2,
			'editable editor must render both seeded paragraphs'
		);
		// Supported plugin surface: bold mark renders through richTextPlugin.
		assert.equal(
			await page.locator('[data-edytor-mark="bold"]').count(),
			1,
			'richTextPlugin bold mark must render'
		);
		// Supported readonly surface: contenteditable off + seeded content.
		const readonlyRoot = page.locator('[data-testid="readonly-root"] [data-edytor]');
		assert.equal(await readonlyRoot.getAttribute('contenteditable'), 'false');
		assert.equal(await readonlyRoot.getAttribute('aria-readonly'), 'true');
		assert.ok((await readonlyRoot.textContent()).includes('readonly surface'));

		const valueJson = () =>
			page.evaluate(() =>
				JSON.stringify((window.__EDYTOR_PACKED__ && window.__EDYTOR_PACKED__.doc.toJSON()) || null)
			);
		assert.ok((await valueJson()).includes('"id":"p1"'), 'seeded block ids must be intact');

		// Edit through the REAL input path: click into the first paragraph content, type.
		await page.locator('[data-testid="editable-root"] [data-edytor-content]').first().click();
		await page.keyboard.type('!');
		const afterTyping = await valueJson();
		assert.ok(afterTyping.includes('!'), 'typed character must reach the model');

		// Edit through the transaction API (the documented programmatic surface).
		await page.evaluate(() =>
			window.__EDYTOR_PACKED__.transact((tx) => tx.splice('p1', 0, 0, 'F>'))
		);
		const afterTx = await valueJson();
		assert.ok(afterTx.includes('F>'), 'transact splice must reach the model');

		// ── shared CRDT backend: two views on ONE CrdtBackend ────────
		await page.waitForSelector('[data-testid="shared-a"] [data-edytor]');
		await page.waitForSelector('[data-testid="shared-b"] [data-edytor]');
		await page.waitForFunction(() => window.__EDYTOR_PACKED_SHARED__ !== undefined);
		for (const tid of ['shared-a', 'shared-b']) {
			assert.equal(
				await page.locator(`[data-testid="${tid}"] [data-edytor-type="paragraph"]`).count(),
				2,
				`${tid} must render both shared-backend paragraphs`
			);
		}
		assert.ok(
			(await page.locator('[data-testid="shared-a"] [data-edytor]').textContent()).includes(
				'shared alpha'
			),
			'shared-a must render the seeded text'
		);
		assert.ok(
			(await page.locator('[data-testid="shared-b"] [data-edytor]').textContent()).includes(
				'shared beta'
			),
			'shared-b must render the seeded text'
		);

		const sameBackend = await page.evaluate(() => {
			const s = window.__EDYTOR_PACKED_SHARED__;
			return s.viewA.backend === s.backend && s.viewB.backend === s.backend;
		});
		assert.equal(sameBackend, true, 'both views must share the one CRDT backend');

		// Type through the REAL input path in view A → view B converges immediately.
		await page.locator('[data-testid="shared-a"] [data-edytor-content]').first().click();
		await page.keyboard.type('#');
		await page.waitForFunction(() => {
			const b = window.document.querySelector('[data-testid="shared-b"] [data-edytor]');
			return b !== null && (b.textContent ?? '').includes('#');
		});

		// Transaction-level edit lands in BOTH views.
		await page.evaluate(() =>
			window.__EDYTOR_PACKED_SHARED__.viewA.transact((tx) => tx.splice('s2', 0, 0, 'F>'))
		);
		await page.waitForFunction(() =>
			['shared-a', 'shared-b'].every((sel) => {
				const el = window.document.querySelector(`[data-testid="${sel}"] [data-edytor]`);
				return el !== null && (el.textContent ?? '').includes('F>');
			})
		);

		// Undo undoes the edit across both views.
		await page.evaluate(() => window.__EDYTOR_PACKED_SHARED__.viewA.undo());
		await page.waitForFunction(() => {
			const b = window.document.querySelector('[data-testid="shared-b"] [data-edytor]');
			return b !== null && !(b.textContent ?? '').includes('F>');
		});

		// encodeState → applyUpdate round-trips inside the packed artifact.
		const same = await page.evaluate(() => {
			const s = window.__EDYTOR_PACKED_SHARED__;
			const restored = s.createCrdtBackend();
			restored.applyUpdate(s.backend.encodeState(), 'remote');
			const ok = JSON.stringify(restored.toJSON()) === JSON.stringify(s.backend.toJSON());
			restored.destroy();
			return ok;
		});
		assert.equal(same, true, 'encodeState → applyUpdate must restore identical JSON');
		console.log('    shared CRDT backend: two views + connectSync + encodeState/applyUpdate OK');

		// Teardown: svelte unmount() detaches the whole tree. The shared
		// backend outlives the views (borrowed, not owned).
		await page.evaluate(() => window.__EDYTOR_PACKED_UNMOUNT__());
		assert.equal(await page.locator('[data-edytor]').count(), 0, 'unmount must detach editor');
		await page.evaluate(() => {
			const s = window.__EDYTOR_PACKED_SHARED__;
			s.sync.destroy();
			s.backend.destroy();
		});

		assert.deepEqual(pageErrors, [], 'no page errors during mount/edit/teardown');
		console.log('    browser mount/edit/readonly/teardown OK at', url);
	} finally {
		await browser.close();
		await server.close();
	}
}

console.log('packed-consumer svelte OK — build + SSR + mount surface verified');
