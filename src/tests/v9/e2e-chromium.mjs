// Real Chromium Playwright E2E verification for Edytor v9 (Svelte 5 + Option 2A islands + IME + 2-peer CRDT + remote carets)
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const dir = join(root, 'node_modules/.cache/v9-e2e-app');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

writeFileSync(
	join(dir, 'index.html'),
	`<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  body { font-family: system-ui; padding: 24px; }
  [data-edytor] { border: 1px solid #ccc; padding: 12px; min-height: 120px; outline: none; }
  .peer-wrap { position: relative; margin-top: 20px; }
</style></head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>`
);

writeFileSync(
	join(dir, 'App.svelte'),
	`<script>
  import { Edytor } from '$lib/svelte/index.ts';
  import {
    richTextPlugin, markdownShortcutsPlugin, tablePlugin, codePlugin,
    insertTable, createEditor, createView, caret
  } from '$lib/core-entry.ts';
  import { createCrdtBackend, createPresence, mountRemoteCarets } from '$lib/collab-entry.ts';
  import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from '$lib/crdt/protocols/awareness.ts';

  let boldMounts = 0;
  let editor = $state();
  const initial = { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '' }] }] };

  // Two-peer CRDT setup mounted in real DOM
  let hostA, hostB;
  $effect(() => {
    if (!hostA || !hostB) return;
    const bA = createCrdtBackend({ initial: { children: [{ id: 'c1', type: 'paragraph', runs: [{ text: 'Shared doc' }] }] } });
    const bB = createCrdtBackend();
    bB.applyUpdate(bA.encodeState(), 'remote');
    const awA = new Awareness(bA.ydoc);
    const awB = new Awareness(bB.ydoc);

    // Wire in-memory bidirectional Yjs + Awareness sync
    bA.ydoc.on('update', (u, o) => { if (o !== 'remote') bB.applyUpdate(u, 'remote'); });
    bB.ydoc.on('update', (u, o) => { if (o !== 'remote') bA.applyUpdate(u, 'remote'); });
    awA.on('update', ({ added, updated, removed }, o) => {
      if (o !== 'remote') applyAwarenessUpdate(awB, encodeAwarenessUpdate(awA, [...added, ...updated, ...removed]), 'remote');
    });
    awB.on('update', ({ added, updated, removed }, o) => {
      if (o !== 'remote') applyAwarenessUpdate(awA, encodeAwarenessUpdate(awB, [...added, ...updated, ...removed]), 'remote');
    });

    const edA = createEditor({ backend: bA, plugins: [richTextPlugin()] });
    const edB = createEditor({ backend: bB, plugins: [richTextPlugin()] });
    const vA = createView(edA, hostA);
    const vB = createView(edB, hostB);
    const pA = createPresence(edA, awA, { name: 'Alice', color: '#e11d48' });
    const pB = createPresence(edB, awB, { name: 'Bob', color: '#2563eb' });
    const rcA = mountRemoteCarets(edA, hostA, vA.renderer.contentOf, pA);
    const rcB = mountRemoteCarets(edB, hostB, vB.renderer.contentOf, pB);

    window.__v9 = {
      get editor() { return editor; },
      get boldMounts() { return boldMounts; },
      insertTable: () => insertTable(editor, 2, 2),
      edA, edB, vA, vB, pA, pB,
      placeAlice: (off) => edA.setSelection(caret('c1', off))
    };

    return () => {
      rcA.destroy(); rcB.destroy(); pA.destroy(); pB.destroy();
      vA.destroy(); vB.destroy(); edA.destroy(); edB.destroy();
    };
  });
</script>

{#snippet customBold({ value, children })}
  {@const _ = boldMounts++}
  <strong class="svelte-bold" data-v={String(value)}>{@render children()}</strong>
{/snippet}

{#snippet customCallout({ block, content, children })}
  <aside class="svelte-callout" data-tone={block.data.tone ?? 'info'}>
    <div class="body">{@render content()}</div>
    <div class="kids">{@render children()}</div>
  </aside>
{/snippet}

<div id="solo">
  <Edytor
    {initial}
    plugins={[richTextPlugin(), markdownShortcutsPlugin(), tablePlugin(), codePlugin()]}
    marks={{ bold: { snippet: customBold } }}
    blocks={{ callout: { snippet: customCallout } }}
    bind:editor
  />
</div>
<div class="peer-wrap"><div id="peer-a" bind:this={hostA}></div></div>
<div class="peer-wrap"><div id="peer-b" bind:this={hostB}></div></div>`
);

writeFileSync(
	join(dir, 'main.js'),
	`import { mount } from 'svelte'; import App from './App.svelte'; mount(App, { target: document.getElementById('app') });`
);

const server = await createServer({
	root: dir,
	logLevel: 'silent',
	resolve: {
		alias: {
			'@v9': join(root, 'src/v9'),
			$lib: join(root, 'src/lib')
		}
	},
	plugins: [svelte()],
	server: { host: '127.0.0.1', port: 0 }
});
await server.listen();
const addr = server.httpServer.address();
const url = `http://127.0.0.1:${addr.port}/`;

const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => {
	errors.push(String(e));
	console.error('PAGEERROR:', e);
});

try {
	await page.goto(url, { waitUntil: 'networkidle' });
	const solo = page.locator('#solo [data-edytor]');
	await solo.click();

	// 1. Real typing + Markdown heading shortcut `# `
	await page.keyboard.type('# Hello ');
	const headingTag = await solo.locator('h1[data-level="1"]').textContent();
	if (headingTag !== 'Hello ')
		throw new Error(`Expected heading "Hello ", got ${JSON.stringify(headingTag)}`);

	// 2. Inline markdown **bold** triggers Svelte 5 Option 2A customBold snippet!
	await page.keyboard.type('**world**');
	const boldEl = solo.locator('strong.svelte-bold');
	const boldText = await boldEl.textContent();
	if (boldText !== 'world')
		throw new Error(`Expected Svelte bold "world", got ${JSON.stringify(boldText)}`);

	// 3. Enter splits block cleanly
	await page.keyboard.press('Enter');
	await page.keyboard.type('Second line ');
	const blockCount = await solo.locator('[data-edytor-block]').count();
	if (blockCount !== 2) throw new Error(`Expected 2 blocks after Enter, got ${blockCount}`);

	// 4. Real CDP IME composition (Japanese)
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Input.imeSetComposition', {
		text: 'にほんご',
		selectionStart: 4,
		selectionEnd: 4
	});
	await cdp.send('Input.insertText', { text: '日本語' });
	await page.waitForTimeout(30);
	const secondText = await solo.locator('[data-edytor-block]').nth(1).textContent();
	if (!secondText?.includes('日本語'))
		throw new Error(`Expected IME commit "日本語", got ${JSON.stringify(secondText)}`);

	// 5. Undo via Mod+Z
	const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
	await page.keyboard.press(`${mod}+z`);
	const afterUndo = await solo.locator('[data-edytor-block]').nth(1).textContent();
	if (afterUndo?.includes('日本語'))
		throw new Error(`Expected Undo to revert IME commit, still got ${JSON.stringify(afterUndo)}`);

	// 6. Table insert + Tab cell navigation
	await page.evaluate(() => window.__v9.insertTable());
	await page.waitForTimeout(30);
	const cellCount = await solo.locator('[data-edytor-table-cell]').count();
	if (cellCount !== 4) throw new Error(`Expected 4 table cells, got ${cellCount}`);

	// 7. 2-Peer CRDT sync + live remote caret overlay with real bounding rect!
	const peerA = page.locator('#peer-a');
	await peerA.click();
	await page.keyboard.type('LIVE ');
	await page.evaluate(() => window.__v9.placeAlice(5));
	await page.waitForTimeout(40);
	const peerBText = await page.locator('#peer-b').textContent();
	if (!peerBText?.includes('LIVE'))
		throw new Error(`Expected Peer B to sync "LIVE", got ${JSON.stringify(peerBText)}`);

	const remoteCaret = page.locator('[data-edytor-remote-caret]').first();
	const caretName = await remoteCaret.getAttribute('data-edytor-peer-name');
	const caretBox = await remoteCaret.boundingBox();
	if (caretName !== 'Alice') throw new Error(`Expected remote caret "Alice", got ${caretName}`);
	if (!caretBox || caretBox.height <= 0)
		throw new Error(`Expected visible remote caret rect, got ${JSON.stringify(caretBox)}`);

	if (errors.length) throw new Error(`Page errors: ${errors.join('; ')}`);

	console.log('PLAYWRIGHT CHROMIUM E2E PASSED (7/7 assertions, 0 page errors):');
	console.log('  1. Markdown heading # ->', JSON.stringify(headingTag));
	console.log('  2. Svelte 5 Option 2A mark snippet **world** ->', JSON.stringify(boldText));
	console.log('  3. Enter split ->', blockCount, 'blocks');
	console.log('  4. Real CDP IME composition ->', JSON.stringify(secondText));
	console.log('  5. Mod+Z undo ->', JSON.stringify(afterUndo));
	console.log('  6. Table plugin ->', cellCount, 'cells');
	console.log(
		'  7. 2-peer CRDT sync + remote caret ->',
		JSON.stringify(peerBText),
		`caret="${caretName}" rect=${Math.round(caretBox.x)},${Math.round(caretBox.y)} ${Math.round(caretBox.width)}x${Math.round(caretBox.height)}`
	);
} finally {
	await browser.close();
	await server.close();
	rmSync(dir, { recursive: true, force: true });
}
