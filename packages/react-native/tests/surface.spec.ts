import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { buildCustomSurface } from '../builder.mjs';
import type { BlockSpec, JsonDoc, MenuItemSnapshot } from '../src/protocol.js';
import { SURFACE_BASE_URL } from '../src/surfaces.js';
import { metaForMode, mountSurface, pageHtml, paragraph, serve } from './harness.js';

const HELLO: JsonDoc = { children: [paragraph('p1', 'Hello world')] };

const range = (block: string, from: number, to: number) =>
	({
		name: 'setSelection',
		selection: { kind: 'range', anchor: { block, offset: from }, focus: { block, offset: to } }
	}) as const;

const background = (page: Page) =>
	page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

/** Every block of a document, depth first. */
const flat = (blocks: readonly BlockSpec[]): BlockSpec[] =>
	blocks.flatMap((block) => [block, ...flat(block.children ?? [])]);

const textOf = (block: BlockSpec) =>
	(block.runs ?? []).map((run) => ('text' in run ? run.text : '')).join('');

test.describe('boot', () => {
	test('ready, init, hydrated: the document renders with no request but the page', async ({
		page
	}) => {
		const hydrated: unknown[] = [];
		const surface = await mountSurface(page, {
			events: { onHydrated: (info) => hydrated.push(info) }
		});
		await surface.open({ docKey: 'a', doc: HELLO });

		const types = surface.received.map((entry) => entry.msg.type);
		expect(types[0]).toBe('surface.ready');
		expect(types.indexOf('surface.hydrated')).toBeGreaterThan(0);
		expect(types.indexOf('surface.state')).toBeGreaterThan(types.indexOf('surface.hydrated'));
		expect(surface.received[0]!.msg).toMatchObject({
			type: 'surface.ready',
			mode: 'core',
			protocol: 1,
			edytor: metaForMode('core').edytor
		});
		expect(hydrated).toEqual([
			expect.objectContaining({ docKey: 'a', epoch: 1, blocks: 1, recovered: false })
		]);

		expect(await surface.text()).toContain('Hello world');
		expect(surface.client.getState().doc).toMatchObject({
			blocks: 1,
			empty: false,
			readonly: false
		});
		expect(surface.client.getState().find.available).toBe(true);
		await expect(page.locator('#edytor-root [contenteditable="true"]')).toHaveCount(1);

		// One string, nothing fetched: no script, style, font or image request.
		expect(surface.requests).toEqual([SURFACE_BASE_URL]);
		expect(surface.pageErrors).toEqual([]);
	});

	test('the page is self-contained markup', async ({ page }) => {
		for (const mode of ['core', 'full'] as const) {
			const html = pageHtml(mode);
			await serve(page, html);
			await page.goto(SURFACE_BASE_URL);
			expect(
				await page.evaluate(() => ({
					external: document.querySelectorAll('script[src], link[href], img[src], iframe').length,
					scripts: document.scripts.length,
					csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]') !== null
				}))
			).toEqual({ external: 0, scripts: 1, csp: true });
			expect(new TextEncoder().encode(html).length).toBeGreaterThan(metaForMode(mode).bytes);
		}
	});

	test('an idle editor posts nothing', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		await surface.client.request({ name: 'scrollToCaret' });
		const before = surface.received.length;
		for (let frame = 0; frame < 30; frame++)
			await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
		const later = surface.received.slice(before).map((entry) => entry.msg.type);
		// The retained document may still arrive (its debounce); state and layout must not.
		expect(later.filter((type) => type !== 'surface.doc')).toEqual([]);
	});
});

test.describe('theme', () => {
	test('a dark theme is in the first paint, before any script runs', async ({ browser }) => {
		// With JavaScript off the page is only what the HTML string paints.
		const context = await browser.newContext({ javaScriptEnabled: false });
		const page = await context.newPage();
		await serve(page, pageHtml('core', { scheme: 'dark' }));
		await page.goto(SURFACE_BASE_URL);
		await expect(page.locator('html')).toHaveClass(/\bdark\b/);
		await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(25, 25, 25)');
		await expect(page.locator('body')).toHaveCSS('color', 'rgb(230, 230, 229)');
		await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');

		await serve(page, pageHtml('core', { scheme: 'dark', background: '#0b1020' }));
		await page.goto(SURFACE_BASE_URL);
		await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(11, 16, 32)');
		await context.close();
	});

	test('the first frame a script sees is already dark, and stays dark once hydrated', async ({
		page
	}) => {
		await page.addInitScript(() => {
			// The background at the first moments a flash could show.
			const seen: string[] = [];
			const read = () => seen.push(getComputedStyle(document.documentElement).backgroundColor);
			document.addEventListener('DOMContentLoaded', read);
			requestAnimationFrame(read);
			(window as unknown as { __seen: string[] }).__seen = seen;
		});
		const surface = await mountSurface(page, { theme: { scheme: 'dark' } });
		await surface.open({ docKey: 'a', doc: HELLO, theme: undefined });
		const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
		expect(seen.length).toBeGreaterThan(0);
		expect(new Set(seen)).toEqual(new Set(['rgb(25, 25, 25)']));
		expect(await background(page)).toBe('rgb(25, 25, 25)');
	});

	test('host.theme restyles the page in place, and refuses a forged theme', async ({ page }) => {
		const { resolveTheme } = await import('../src/theme.js');
		const surface = await mountSurface(page, { theme: { scheme: 'dark' } });
		await surface.open({ docKey: 'a', doc: HELLO, theme: resolveTheme({ scheme: 'dark' }) });
		await page.evaluate(() => (window.__marker = 1));

		surface.client.setTheme(resolveTheme({ scheme: 'light', colors: { primary: '#ff0066' } }));
		await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
		await expect(page.locator('html')).toHaveClass(/\blight\b/);
		expect(
			await page.evaluate(() =>
				getComputedStyle(document.querySelector('.edytor-notion')!).getPropertyValue('--primary')
			)
		).toBe('#ff0066');

		// A value that would leave its declaration never reaches a style element.
		surface.client.setTheme({
			...resolveTheme({ scheme: 'dark' }),
			background: 'red;} body{display:none'
		});
		await surface.client.request({ name: 'scrollToCaret' });
		await expect(page.locator('body')).toBeVisible();
		// The page keeps the last theme that passed.
		await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
		expect(
			await page.evaluate(() =>
				[...document.querySelectorAll('style')].some((style) =>
					(style.textContent ?? '').includes('red;}')
				)
			)
		).toBe(false);
		expect(await page.evaluate(() => window.__marker)).toBe(1);
	});
});

test.describe('host.cmd', () => {
	test('toggleMark: the toolbar slice and the document follow', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		const { client } = surface;

		client.command(range('p1', 0, 5));
		await surface.state((s) => s.selection.kind === 'range', 'a range selection');
		expect(client.getState().toolbar.marks).toEqual({});
		expect(client.getState().link.canLink).toBe(true);

		expect(await client.request({ name: 'toggleMark', mark: 'bold' })).toBe(true);
		await surface.state((s) => s.toolbar.marks.bold === true, 'bold on');
		await expect(page.locator('#edytor-root strong, #edytor-root b')).toHaveText('Hello');
		expect(await client.exportDoc('json')).toEqual({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'Hello', marks: { bold: true } }, { text: ' world' }]
				}
			]
		});

		await client.request({ name: 'toggleMark', mark: 'bold' });
		await surface.state((s) => !s.toolbar.marks.bold, 'bold off');
		expect(await client.exportDoc('json')).toEqual(HELLO);
	});

	test('setBlockType, then undo and redo with their flags', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		const { client } = surface;
		client.command(range('p1', 3, 3));
		await surface.state((s) => s.selection.kind === 'caret', 'a caret');
		expect(client.getState().doc).toMatchObject({ canUndo: false, canRedo: false });

		await client.request({ name: 'setBlockType', type: 'quote' });
		await surface.state((s) => s.selection.blockType === 'quote', 'a quote');
		expect(client.getState().doc).toMatchObject({ canUndo: true, canRedo: false });
		expect((await client.exportDoc('json')).children[0]).toMatchObject({ id: 'p1', type: 'quote' });

		await client.request({ name: 'undo' });
		await surface.state((s) => s.selection.blockType === 'paragraph', 'the paragraph back');
		expect(client.getState().doc).toMatchObject({ canUndo: false, canRedo: true });
		expect(await client.exportDoc('json')).toEqual(HELLO);

		await client.request({ name: 'redo' });
		await surface.state((s) => s.doc.canUndo && !s.doc.canRedo, 'redone');
		expect((await client.exportDoc('json')).children[0]).toMatchObject({ type: 'quote' });
	});

	test('insertText writes at the caret', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		surface.client.command(range('p1', 5, 5));
		await surface.client.request({ name: 'insertText', text: ', dear' });
		expect(await surface.text()).toContain('Hello, dear world');
	});

	test('slash: the insert menu opens, filters and inserts what was chosen', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		const { client } = surface;
		client.command(range('p1', 11, 11));

		await client.request({ name: 'slash.openInsert' });
		const open = await surface.state((s) => s.slash.open, 'the slash menu');
		const ids = open.slash.items.map((item: MenuItemSnapshot) => item.id);
		expect(ids).toEqual(expect.arrayContaining(['paragraph', 'heading1', 'bullet', 'table']));
		expect(open.slash.items.every((item) => item.label.length > 0)).toBe(true);

		// The controller filters: the host only sends the query.
		await client.request({ name: 'slash.setQuery', query: 'head' });
		const filtered = await surface.state(
			(s) => s.slash.open && s.slash.items.length < ids.length,
			'a filtered menu'
		);
		expect(filtered.slash.query).toBe('head');
		expect(filtered.slash.items.length).toBeGreaterThan(0);
		// Labels and keywords both match: what matches is the controller's rule.
		const filteredIds = filtered.slash.items.map((item) => item.id);
		expect(filteredIds).toEqual(expect.arrayContaining(['heading1', 'heading2', 'heading3']));
		expect(filteredIds).not.toContain('paragraph');
		expect(filteredIds).not.toContain('bullet');

		await client.request({ name: 'slash.move', delta: 1 });
		await surface.state((s) => s.slash.selectedIndex === 1, 'the second item highlighted');

		expect(await client.request({ name: 'slash.choose', id: 'heading2' })).toBe(true);
		await surface.state((s) => !s.slash.open, 'the menu closed');
		const doc = await client.exportDoc('json');
		expect(doc.children).toHaveLength(2);
		expect(doc.children[0]).toEqual(HELLO.children[0]);
		expect(doc.children[1]!.type).not.toBe('paragraph');
		expect(JSON.stringify(doc.children[1])).toMatch(/heading/);

		// A closed menu chooses nothing: the controller's answer, and no second block.
		expect(await client.request({ name: 'slash.choose', id: 'heading2' })).toBe(false);
		expect((await client.exportDoc('json')).children).toHaveLength(2);
		await expect(
			client.request({ name: 'slash.choose', id: 'no-such-item' })
		).rejects.toMatchObject({ code: 'command' });
	});

	test('block menu: its items, its submenu, and an action', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'a',
			doc: { children: [paragraph('p1', 'One'), paragraph('p2', 'Two')] }
		});
		const { client } = surface;
		client.command(range('p1', 0, 0));
		await client.request({ name: 'blockMenu.open' });
		const open = await surface.state((s) => s.blockMenu.open, 'the block menu');
		expect(open.blockMenu.blockId).toBe('p1');
		const item = (id: string) => open.blockMenu.items.find((entry) => entry.id === id);
		expect(item('turnInto')).toMatchObject({ submenu: 'turnInto' });
		expect(item('delete')).toMatchObject({ danger: true });
		// The first block cannot move up: the controller says so, not the sheet.
		expect(item('moveUp')).toMatchObject({ disabled: true });
		expect(item('moveDown')?.disabled).toBeFalsy();

		await client.request({ name: 'blockMenu.openSubmenu', id: 'turnInto' });
		const sub = await surface.state((s) => s.blockMenu.submenu === 'turnInto', 'the submenu');
		expect(sub.blockMenu.submenuItems.map((entry) => entry.id)).toContain('turnInto:quote');

		await client.request({ name: 'blockMenu.activate', id: 'turnInto:quote' });
		await surface.state((s) => !s.blockMenu.open, 'the menu closed');
		expect((await client.exportDoc('json')).children.map((block) => block.type)).toEqual([
			'quote',
			'paragraph'
		]);

		await client.request({ name: 'blockMenu.open', blockId: 'p2' });
		await surface.state((s) => s.blockMenu.open && s.blockMenu.blockId === 'p2', 'p2 menu');
		await client.request({ name: 'blockMenu.activate', id: 'delete' });
		await surface.state((s) => s.doc.blocks === 1, 'one block left');
		expect((await client.exportDoc('json')).children.map((block) => block.id)).toEqual(['p1']);
	});

	test('table: insert, rows and columns, merge and split', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		const { client } = surface;
		client.command(range('p1', 11, 11));
		expect(client.getState().table.active).toBe(false);

		const tableId = await client.request<string>({ name: 'table.insert', rows: 2, cols: 3 });
		expect(typeof tableId).toBe('string');
		const tableOf = async () => {
			const doc = await client.exportDoc('json');
			const table = flat(doc.children).find((block) => block.id === tableId)!;
			return { table, rows: table.children ?? [] };
		};
		let { rows } = await tableOf();
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.children?.length)).toEqual([3, 3]);
		await expect(page.locator('#edytor-root [data-edytor-table]')).toHaveCount(1);
		await expect(page.locator('#edytor-root [data-edytor-table-cell]')).toHaveCount(6);

		// A caret in the first cell: the table slice says where it stands.
		const first = rows[0]!.children![0]!;
		const caretBlock = flat([first]).at(-1)!.id!;
		client.command(range(caretBlock, 0, 0));
		const active = await surface.state((s) => s.table.active, 'the caret in the table');
		expect(active.table).toMatchObject({
			tableId,
			rowIndex: 0,
			colIndex: 0,
			rows: 2,
			cols: 3,
			canMerge: false
		});

		await client.request({ name: 'table.addRow', where: 'below' });
		await client.request({ name: 'table.addColumn', where: 'right' });
		await surface.state((s) => s.table.rows === 3 && s.table.cols === 4, '3 × 4');
		({ rows } = await tableOf());
		expect(rows.map((row) => row.children?.length)).toEqual([4, 4, 4]);
		// The caret's row stays first: the new one went below it.
		expect(rows[0]!.children![0]!.id).toBe(first.id);

		// The row the caret stands in moves; where the caret stands is the surface's answer.
		const from = client.getState().table.rowIndex;
		expect(from).toBeLessThan(2);
		const movedRow = rows[from]!.id;
		await client.request({ name: 'table.moveRow', delta: 1 });
		await surface.state((s) => s.table.rowIndex === from + 1, 'the row moved down');
		({ rows } = await tableOf());
		expect(rows[from + 1]!.id).toBe(movedRow);
		await client.request({ name: 'table.moveRow', delta: -1 });
		await surface.state((s) => s.table.rowIndex === from, 'the row moved back up');
		({ rows } = await tableOf());
		expect(rows[from]!.id).toBe(movedRow);

		const column = client.getState().table.colIndex;
		const movedCell = rows[from]!.children![column]!.id;
		await client.request({ name: 'table.moveColumn', delta: 1 });
		await surface.state((s) => s.table.colIndex === column + 1, 'the column moved right');
		({ rows } = await tableOf());
		expect(rows[from]!.children![column + 1]!.id).toBe(movedCell);

		// Two cells of one row, selected as blocks, merge into one and split back.
		const [a, b] = rows[0]!.children!;
		await client.request({ name: 'table.selectCells', ids: [a!.id!, b!.id!] });
		await surface.state((s) => s.table.canMerge, 'two cells that can merge');
		expect(await client.request({ name: 'table.merge' })).toBeTruthy();
		const merged = await surface.state((s) => s.table.canSplit, 'a merged cell');
		expect(merged.table.canMerge).toBe(false);
		const mergedDoc = JSON.stringify((await tableOf()).table);

		expect(await client.request({ name: 'table.split' })).toBeTruthy();
		await surface.state((s) => s.table.active && !s.table.canSplit, 'the cell split');
		expect(JSON.stringify((await tableOf()).table)).not.toBe(mergedDoc);
		expect((await tableOf()).rows.map((row) => row.children?.length)).toEqual([4, 4, 4]);

		await client.request({ name: 'table.deleteColumn' });
		await surface.state((s) => s.table.cols === 3, 'three columns');
		await client.request({ name: 'table.deleteRow' });
		await surface.state((s) => !s.table.active || s.table.rows === 2, 'two rows');
		({ rows } = await tableOf());
		expect(rows.map((row) => row.children?.length)).toEqual([3, 3]);
	});

	test('a table command with no table is an error the host can catch', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		surface.client.command(range('p1', 0, 0));
		await expect(surface.client.request({ name: 'table.addRow' })).rejects.toMatchObject({
			name: 'BridgeError',
			code: 'command'
		});
		expect(await surface.client.exportDoc('json')).toEqual(HELLO);
	});

	test('find: matches, navigation, replace and replace all', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'a',
			doc: { children: [paragraph('p1', 'one two one'), paragraph('p2', 'One more')] }
		});
		const { client } = surface;
		await client.request({ name: 'find.open' });
		await client.request({ name: 'find.setQuery', query: 'one' });
		const found = await surface.state((s) => s.find.open && s.find.count === 3, 'three matches');
		expect(found.find).toMatchObject({ query: 'one', caseSensitive: false, error: null });
		const start = found.find.activeIndex;

		await client.request({ name: 'find.next' });
		const next = await surface.state((s) => s.find.activeIndex !== start, 'the next match');
		await client.request({ name: 'find.prev' });
		await surface.state((s) => s.find.activeIndex !== next.find.activeIndex, 'the previous one');

		await client.request({ name: 'find.setQuery', query: 'one', options: { caseSensitive: true } });
		await surface.state((s) => s.find.caseSensitive && s.find.count === 2, 'two exact matches');

		await client.request({ name: 'find.replace', replacement: '1' });
		await surface.state((s) => s.find.count === 1, 'one match left');
		expect(await client.request({ name: 'find.replaceAll', replacement: '1' })).toBe(1);
		await surface.state((s) => s.find.count === 0, 'no match left');
		const doc = await client.exportDoc('json');
		expect(doc.children.map(textOf)).toEqual(['1 two 1', 'One more']);

		await client.request({ name: 'find.setQuery', query: '(', options: { regex: true } });
		await surface.state((s) => s.find.error !== null, 'a regex error');
		await client.request({ name: 'find.close' });
		await surface.state((s) => !s.find.open, 'find closed');
	});

	test('link: set on a range, reported at the caret, removed', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		const { client } = surface;
		client.command(range('p1', 0, 5));
		await client.request({ name: 'link.set', href: 'https://example.com/a' });
		await expect(page.locator('#edytor-root a')).toHaveText('Hello');

		client.command(range('p1', 2, 2));
		const linked = await surface.state((s) => s.link.active, 'a caret in the link');
		expect(linked.link.href).toBe('https://example.com/a');

		await client.request({ name: 'link.remove' });
		await surface.state((s) => !s.link.active, 'no link');
		await expect(page.locator('#edytor-root a')).toHaveCount(0);
		expect((await client.exportDoc('json')).children.map(textOf)).toEqual(['Hello world']);
	});

	test('a native field takes the focus: the selection and the open menu survive it', async ({
		page
	}) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO });
		const { client } = surface;
		// What the link sheet's field does to the page: its editable loses the focus.
		const blur = async () => {
			await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
			await surface.state((s) => !s.doc.focused, 'the editor blurred');
		};

		client.command(range('p1', 0, 5));
		await client.request({ name: 'focus' });
		await surface.state((s) => s.doc.focused && s.link.canLink, 'a focused range');
		await blur();
		await client.request({ name: 'link.set', href: 'https://example.com/a' });
		await expect(page.locator('#edytor-root a')).toHaveText('Hello');

		// The insert menu's search field: the query comes from the host while the page is blurred.
		client.command(range('p1', 11, 11));
		await client.request({ name: 'focus' });
		await client.request({ name: 'slash.openInsert' });
		await surface.state((s) => s.slash.open, 'the insert menu');
		await blur();
		expect(client.getState().slash.open).toBe(true);
		await client.request({ name: 'slash.setQuery', query: 'quote' });
		await surface.state((s) => s.slash.open && s.slash.items[0]?.id === 'quote', 'quote first');
		expect(await client.request({ name: 'slash.choose' })).toBe(true);
		const doc = await client.exportDoc('json');
		expect(doc.children.map((block) => block.type)).toEqual(['paragraph', 'quote']);

		// Handing the focus back puts the caret in the editor again.
		await client.request({ name: 'focus' });
		await surface.state((s) => s.doc.focused, 'the editor focused again');
	});

	test('a tapped link is an intent, never a navigation', async ({ page }) => {
		const opened: string[] = [];
		const surface = await mountSurface(page, {
			events: { onOpenLink: (href) => opened.push(href) }
		});
		await surface.open({
			docKey: 'a',
			readonly: true,
			doc: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						runs: [{ text: 'site', marks: { link: 'https://example.com/x' } }]
					}
				]
			}
		});
		await page.locator('#edytor-root a').click();
		await expect.poll(() => opened).toEqual(['https://example.com/x']);
		expect(page.url()).toBe(SURFACE_BASE_URL);
		expect(surface.requests).toEqual([SURFACE_BASE_URL]);
	});

	test('export: json, html and markdown of the same document', async ({ page }) => {
		const surface = await mountSurface(page);
		const doc: JsonDoc = {
			children: [
				{
					id: 'h',
					type: 'paragraph',
					runs: [{ text: 'Bold', marks: { bold: true } }, { text: ' text' }]
				},
				paragraph('p', 'Second <b>&</b> line')
			]
		};
		await surface.open({ docKey: 'a', doc });
		expect(await surface.client.exportDoc('json')).toEqual(doc);
		const html = await surface.client.exportDoc('html');
		expect(html).toMatch(/<(strong|b)>Bold<\/(strong|b)> text/);
		expect(html).toContain('Second &lt;b&gt;&amp;&lt;/b&gt; line');
		const markdown = await surface.client.exportDoc('markdown');
		expect(markdown).toContain('**Bold** text');
		expect(markdown).toContain('Second');
		// A local document has no CRDT state to export.
		await expect(surface.client.exportDoc('yjs')).rejects.toMatchObject({ code: 'command' });
	});

	test('readonly: the page is not editable and a write changes nothing', async ({ page }) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'a', doc: HELLO, readonly: true });
		await expect(page.locator('#edytor-root [contenteditable="true"]')).toHaveCount(0);
		expect(surface.client.getState().doc.readonly).toBe(true);

		surface.client.setReadonly(false);
		await surface.state((s) => !s.doc.readonly, 'editable');
		await expect(page.locator('#edytor-root [contenteditable="true"]')).toHaveCount(1);
		surface.client.setReadonly(true);
		await surface.state((s) => s.doc.readonly, 'readonly again');
		surface.client.command(range('p1', 5, 5));
		await surface.client.request({ name: 'insertText', text: '!!!' }).catch(() => undefined);
		expect(await surface.client.exportDoc('json')).toEqual(HELLO);
	});

	test('typing with the keyboard reaches the document and the retained copy', async ({ page }) => {
		const docs: JsonDoc[] = [];
		const surface = await mountSurface(page, { events: { onDocChange: (doc) => docs.push(doc) } });
		await surface.open({ docKey: 'a', doc: HELLO });
		surface.client.command(range('p1', 11, 11));
		await surface.client.request({ name: 'focus' });
		await surface.state((s) => s.doc.focused, 'the editor focused');
		await page.keyboard.type('!');
		await surface.state((s) => s.doc.canUndo, 'an edit');
		expect(await surface.text()).toContain('Hello world!');
		await expect.poll(() => docs.at(-1)?.children.map(textOf)).toEqual(['Hello world!']);
		expect(surface.client.getDoc()?.children.map(textOf)).toEqual(['Hello world!']);
	});
});

test.describe('trigger menus', () => {
	test('@ asks the host for its items and inserts the chosen one', async ({ page }) => {
		const searches: [string, string][] = [];
		const surface = await mountSurface(page, {
			events: {
				onTriggerSearch: (trigger, query) => {
					searches.push([trigger, query]);
					return [
						{ id: 'u1', label: 'Ada Lovelace' },
						{ id: 'u2', label: 'Grace Hopper' }
					].filter((user) => user.label.toLowerCase().includes(query.toLowerCase()));
				}
			}
		});
		await surface.open({
			docKey: 'a',
			doc: { children: [paragraph('p1', '')] },
			plugins: { mention: true }
		});
		surface.client.command(range('p1', 0, 0));
		await surface.client.request({ name: 'focus' });
		await surface.state((s) => s.doc.focused, 'the editor focused');
		await page.keyboard.type('@gr');
		const open = await surface.state(
			(s) =>
				s.trigger.open &&
				s.trigger.query === 'gr' &&
				!s.trigger.loading &&
				s.trigger.items.length === 1,
			'the mention menu with one match'
		);
		expect(open.trigger).toMatchObject({ trigger: '@', query: 'gr' });
		expect(open.trigger.items[0]).toMatchObject({ id: 'u2', label: 'Grace Hopper' });
		expect(searches.at(-1)).toEqual(['@', 'gr']);

		await surface.client.request({ name: 'trigger.choose', index: 0 });
		await surface.state((s) => !s.trigger.open, 'the menu closed');
		const doc = await surface.client.exportDoc('json');
		expect(JSON.stringify(doc)).toContain('Grace Hopper');
		expect(await surface.text()).not.toContain('@gr');
	});
});

test.describe('host.reset', () => {
	test('opens another document in the same page, with no reload', async ({ page }) => {
		const left: { doc: JsonDoc; docKey: string }[] = [];
		const surface = await mountSurface(page, {
			events: { onDocChange: (doc, ref) => left.push({ doc, docKey: ref.docKey }) }
		});
		const { client } = surface;
		let navigations = 0;
		page.on('framenavigated', () => navigations++);

		await surface.open({ docKey: 'a', doc: HELLO });
		await page.evaluate(() => (window.__marker = 42));
		client.command(range('p1', 0, 5));
		await client.request({ name: 'toggleMark', mark: 'bold' });
		await client.request({ name: 'find.open' });
		await client.request({ name: 'find.setQuery', query: 'world' });
		await surface.state((s) => s.find.count === 1 && s.doc.canUndo, 'a used document');

		const next: JsonDoc = { children: [paragraph('q1', 'Second document'), paragraph('q2', 'x')] };
		await surface.open({ docKey: 'b', doc: next });

		// The same page: its globals survive, nothing was requested, nothing navigated.
		expect(await page.evaluate(() => window.__marker)).toBe(42);
		expect(navigations).toBe(0);
		expect(surface.requests).toEqual([SURFACE_BASE_URL]);
		expect(surface.received.filter((entry) => entry.msg.type === 'surface.ready')).toHaveLength(1);
		expect(client.current).toEqual({ docKey: 'b', epoch: 2 });

		// A new document: content, history, selection and every controller start over.
		expect(await surface.text()).toContain('Second document');
		expect(await surface.text()).not.toContain('Hello world');
		expect(client.getState()).toMatchObject({
			doc: { blocks: 2, canUndo: false, canRedo: false },
			selection: { kind: 'none' },
			toolbar: { marks: {} },
			find: { open: false, query: '', count: 0 }
		});
		expect(await client.exportDoc('json')).toEqual(next);
		await expect(page.locator('#edytor-root [contenteditable="true"]')).toHaveCount(1);

		// What was written in the document just left was delivered, under its own name.
		expect(left.filter((entry) => entry.docKey === 'a').at(-1)?.doc.children[0]).toMatchObject({
			runs: [{ text: 'Hello', marks: { bold: true } }, { text: ' world' }]
		});
		expect(
			left.every(
				(entry) => entry.docKey !== 'b' || textOf(entry.doc.children[0]!) !== 'Hello world'
			)
		).toBe(true);

		// The new document takes commands; undo never reaches into the old one.
		client.command(range('q1', 0, 6));
		await client.request({ name: 'toggleMark', mark: 'italic' });
		await client.request({ name: 'undo' });
		await client.request({ name: 'undo' });
		expect(await client.exportDoc('json')).toEqual(next);
		expect(surface.pageErrors).toEqual([]);
	});

	test('twenty resets leave one editor and no listeners behind', async ({ page }) => {
		const surface = await mountSurface(page);
		for (let i = 0; i < 20; i++)
			await surface.open({
				docKey: `doc-${i}`,
				doc: { children: [paragraph(`p${i}`, `Doc ${i}`)] }
			});
		await expect(page.locator('#edytor-root [contenteditable]')).toHaveCount(1);
		expect(await surface.text()).toContain('Doc 19');
		expect(surface.client.current?.epoch).toBe(20);
		surface.client.command(range('p19', 0, 3));
		await surface.client.request({ name: 'toggleMark', mark: 'bold' });
		// One state per change, not one per editor that ever lived.
		const before = surface.received.length;
		await surface.client.request({ name: 'toggleMark', mark: 'bold' });
		await surface.state((s) => !s.toolbar.marks.bold, 'bold off');
		const states = surface.received
			.slice(before)
			.filter((entry) => entry.msg.type === 'surface.state');
		expect(states.length).toBeLessThanOrEqual(2);
		expect(surface.pageErrors).toEqual([]);
	});

	test("a reload (the WebView's process died) rebuilds the last posted document", async ({
		page
	}) => {
		const hydrated: { recovered: boolean }[] = [];
		const surface = await mountSurface(page, {
			events: { onHydrated: (info) => hydrated.push(info) }
		});
		const { client } = surface;
		await surface.open({ docKey: 'a', doc: HELLO });
		client.command(range('p1', 11, 11));
		await client.request({ name: 'insertText', text: ' again' });
		await expect.poll(() => client.getDoc()?.children.map(textOf)).toEqual(['Hello world again']);

		client.handleCrash();
		await page.reload();
		await surface.state((s) => s.doc.version > 0, 'the rebuilt document');
		expect(hydrated.at(-1)).toMatchObject({ recovered: true, docKey: 'a', epoch: 2 });
		expect(await surface.text()).toContain('Hello world again');
		expect(await client.exportDoc('json')).toEqual({
			children: [paragraph('p1', 'Hello world again')]
		});
	});
});

test.describe('full surface', () => {
	test('boots like the core one, with a CRDT state to export', async ({ page }) => {
		const surface = await mountSurface(page, { mode: 'full' });
		await surface.open({ docKey: 'a', doc: HELLO, collab: { mode: 'host' } });
		expect(surface.received[0]!.msg).toMatchObject({ type: 'surface.ready', mode: 'full' });
		expect(await surface.text()).toContain('Hello world');
		expect(surface.client.getState().collab).toMatchObject({ mode: 'host', synced: true });
		const state = await surface.client.exportDoc('yjs');
		expect(state).toBeInstanceOf(Uint8Array);
		expect(state.length).toBeGreaterThan(0);
		expect(surface.requests).toEqual([SURFACE_BASE_URL]);
		expect(surface.pageErrors).toEqual([]);
	});

	test('Mode B: two surfaces converge through updates their hosts relay', async ({ browser }) => {
		const contextA = await browser.newContext();
		const contextB = await browser.newContext();
		const pageA = await contextA.newPage();
		const pageB = await contextB.newPage();

		// Each host relays what its surface posts to the other's, like a transport would.
		// `link` is off for the concurrent part: updates queue up as on a slow network.
		let linked = true;
		const toB: Uint8Array[] = [];
		const toA: Uint8Array[] = [];
		let relayed = 0;
		const a = await mountSurface(pageA, {
			mode: 'full',
			events: {
				onCrdtUpdate: (updates) => {
					relayed += updates.length;
					if (linked) b.client.applyCrdtUpdate(updates);
					else toB.push(...updates);
				}
			}
		});
		const b = await mountSurface(pageB, {
			mode: 'full',
			events: {
				onCrdtUpdate: (updates) => {
					relayed += updates.length;
					if (linked) a.client.applyCrdtUpdate(updates);
					else toA.push(...updates);
				}
			}
		});

		// A seeds the document; B starts from A's state, as a peer that joins.
		await a.open({
			docKey: 'shared',
			doc: { children: [paragraph('p1', 'Hello world'), paragraph('p2', 'Second')] },
			collab: { mode: 'host', user: { name: 'Ada' } }
		});
		const seed = await a.client.exportDoc('yjs');
		const { encodeBase64 } = await import('../src/protocol.js');
		await b.open({
			docKey: 'shared',
			collab: { mode: 'host', state: encodeBase64(seed), user: { name: 'Grace' } }
		});
		expect(await b.client.exportDoc('json')).toEqual(await a.client.exportDoc('json'));
		// Joining from a state is not an edit: B has nothing to tell A.
		const afterJoin = relayed;

		const settle = async () => {
			await expect
				.poll(async () => JSON.stringify(await b.client.exportDoc('json')), { timeout: 10_000 })
				.toBe(JSON.stringify(await a.client.exportDoc('json')));
			return a.client.exportDoc('json');
		};

		// A writes, B sees it.
		a.client.command(range('p1', 0, 5));
		await a.client.request({ name: 'toggleMark', mark: 'bold' });
		a.client.command(range('p1', 11, 11));
		await a.client.request({ name: 'insertText', text: '!' });
		let doc = await settle();
		expect(doc.children[0]).toMatchObject({
			runs: [{ text: 'Hello', marks: { bold: true } }, { text: ' world!' }]
		});
		expect(relayed).toBeGreaterThan(afterJoin);
		await expect(pageB.locator('#edytor-root strong, #edytor-root b')).toHaveText('Hello');
		expect(await b.text()).toContain('Hello world!');

		// B writes, A sees it; an applied update is not echoed back as B's own.
		b.client.command(range('p2', 6, 6));
		await b.client.request({ name: 'insertText', text: ' line' });
		await b.client.request({ name: 'setBlockType', type: 'quote' });
		doc = await settle();
		expect(doc.children[1]).toMatchObject({ type: 'quote', runs: [{ text: 'Second line' }] });
		expect(await a.text()).toContain('Second line');

		// Both write the same paragraph while apart, then exchange what they missed.
		linked = false;
		a.client.command(range('p1', 0, 0));
		await a.client.request({ name: 'insertText', text: 'A:' });
		b.client.command(range('p1', 12, 12));
		await b.client.request({ name: 'insertText', text: ':B' });
		b.client.command(range('p2', 0, 0));
		await b.client.request({ name: 'table.insert', rows: 2, cols: 2 });
		await expect.poll(() => toB.length).toBeGreaterThan(0);
		await expect.poll(() => toA.length).toBeGreaterThan(0);
		expect(textOf((await a.client.exportDoc('json')).children[0]!)).toBe('A:Hello world!');
		expect(textOf((await b.client.exportDoc('json')).children[0]!)).toBe('Hello world!:B');

		linked = true;
		// Delivered out of order and twice: a CRDT update is idempotent and commutative.
		a.client.applyCrdtUpdate([...toA].reverse());
		a.client.applyCrdtUpdate(toA);
		b.client.applyCrdtUpdate(toB);
		doc = await settle();
		expect(textOf(doc.children[0]!)).toBe('A:Hello world!:B');
		expect(flat(doc.children).some((block) => block.type === 'table')).toBe(true);
		await expect(pageA.locator('#edytor-root [data-edytor-table]')).toHaveCount(1);
		await expect(pageB.locator('#edytor-root [data-edytor-table]')).toHaveCount(1);

		// A's undo takes back A's edit only.
		a.client.command(range('p1', 0, 0));
		await a.client.request({ name: 'undo' });
		doc = await settle();
		expect(textOf(doc.children[0]!)).toBe('Hello world!:B');

		// The shared document grew past its seed: the edits are in its CRDT state.
		expect((await a.client.exportDoc('yjs')).length).toBeGreaterThan(seed.length);
		expect(a.pageErrors).toEqual([]);
		expect(b.pageErrors).toEqual([]);
		expect(a.requests).toEqual([SURFACE_BASE_URL]);
		expect(b.requests).toEqual([SURFACE_BASE_URL]);
		await contextA.close();
		await contextB.close();
	});

	test('Mode B: a crashed surface comes back from its CRDT state and keeps syncing', async ({
		page
	}) => {
		const out: Uint8Array[] = [];
		const surface = await mountSurface(page, {
			mode: 'full',
			events: { onCrdtUpdate: (updates) => out.push(...updates) }
		});
		const { client } = surface;
		await surface.open({ docKey: 'a', doc: HELLO, collab: { mode: 'host' } });
		client.command(range('p1', 11, 11));
		await client.request({ name: 'insertText', text: '?' });
		const before = await client.exportDoc('yjs');
		await expect.poll(() => client.getDoc()?.children.map(textOf)).toEqual(['Hello world?']);

		client.handleCrash();
		await page.reload();
		await surface.state((s) => s.doc.version > 0, 'the rebuilt document');
		expect(await client.exportDoc('json')).toEqual({ children: [paragraph('p1', 'Hello world?')] });
		// The same CRDT document, not a new one seeded from JSON: a peer still merges with it.
		const sent = out.length;
		client.applyCrdtUpdate(before);
		await client.request({ name: 'scrollToCaret' });
		expect(await client.exportDoc('json')).toEqual({ children: [paragraph('p1', 'Hello world?')] });
		expect(out.length).toBe(sent);
	});

	test('Mode B: flushDoc() flushes debounced CRDT state before crash/reload without waiting for retainDelayMs', async ({
		page
	}) => {
		const hydrated: Array<{ recovered: boolean; epoch: number }> = [];
		const surface = await mountSurface(page, {
			mode: 'full',
			events: { onHydrated: (info) => hydrated.push(info) }
		});
		const { client } = surface;
		// Long 60s retain delay: only an explicit flushDoc() (as triggered by AppState backgrounding)
		// can persist the edit before the WebView crashes and reloads.
		await surface.open({
			docKey: 'bg-flush',
			doc: HELLO,
			collab: { mode: 'host' },
			retainDelayMs: 60_000
		});
		client.command(range('p1', 11, 11));
		await client.request({ name: 'insertText', text: ' flushed!' });
		// Still within the 60s debounce window: host hasn't received surface.doc yet.
		expect(client.getDoc()?.children.map(textOf)).toEqual(['Hello world']);

		const flushedDoc = await client.flushDoc();
		expect(flushedDoc?.children.map(textOf)).toEqual(['Hello world flushed!']);
		expect(client.getDoc()?.children.map(textOf)).toEqual(['Hello world flushed!']);

		// Simulate WKWebView process termination + reload.
		client.handleCrash();
		await page.reload();
		await surface.state((s) => s.doc.version > 0, 'recovered full CRDT document');
		expect(hydrated.at(-1)).toMatchObject({ recovered: true, epoch: 2 });
		expect((await client.exportDoc('json')).children.map(textOf)).toEqual(['Hello world flushed!']);
		expect((await client.exportDoc('yjs')).length).toBeGreaterThan(0);
		expect(surface.pageErrors).toEqual([]);
	});

	test('continuous typing still persists via retainMaxWaitMs without waiting for a typing pause', async ({
		page
	}) => {
		const saved: JsonDoc[] = [];
		const surface = await mountSurface(page, {
			events: { onDocChange: (doc) => saved.push(doc) }
		});
		await surface.open({
			docKey: 'max-wait',
			doc: HELLO,
			retainDelayMs: 400,
			retainMaxWaitMs: 600
		});
		surface.client.command(range('p1', 11, 11));
		// Type every 150ms (< 400ms trailing debounce) for ~900ms (> 600ms maxWait).
		for (let i = 0; i < 6; i++) {
			await surface.client.request({ name: 'insertText', text: String(i) });
			await page.waitForTimeout(150);
		}
		expect(saved.length).toBeGreaterThan(0);
		// Awaiting flushDoc() immediately delivers the final characters too.
		const finalDoc = await surface.client.flushDoc();
		expect(finalDoc?.children.map(textOf)).toEqual(['Hello world012345']);
		expect(saved.at(-1)?.children.map(textOf)).toEqual(['Hello world012345']);
		expect(surface.pageErrors).toEqual([]);
	});

	test('suggesting mode: an edit is a suggestion the host can accept', async ({ page }) => {
		const surface = await mountSurface(page, { mode: 'full' });
		const { client } = surface;
		await surface.open({
			docKey: 'a',
			doc: HELLO,
			plugins: { review: { mode: 'suggest' } },
			user: { id: 'u1', name: 'Ada' }
		});
		expect(client.getState().review).toMatchObject({ available: true, mode: 'suggest' });
		client.command(range('p1', 11, 11));
		await client.request({ name: 'insertText', text: ' again' });
		const pending = await surface.state((s) => s.review.items.length > 0, 'a suggestion');
		expect(pending.review.items[0]).toMatchObject({ blockId: 'p1', canAccept: true });

		await client.request({ name: 'review.acceptAll' });
		await surface.state((s) => s.review.items.length === 0, 'no suggestion left');
		expect((await client.exportDoc('json')).children.map(textOf)).toEqual(['Hello world again']);
	});
});

test.describe('120fps scroll performance & custom surface extensions', () => {
	test('scrolling sends zero bridge messages when no layout listener is active', async ({
		page
	}) => {
		const longDoc: JsonDoc = {
			children: Array.from({ length: 80 }, (_, i) =>
				paragraph(`p${i}`, `Paragraph ${i} — enough content to make the document scroll cleanly.`)
			)
		};
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'scroll', doc: longDoc });

		const before = surface.received.length;
		for (let y = 100; y <= 800; y += 100) {
			await page.evaluate((top) => window.scrollTo(0, top), y);
			await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
		}
		const duringScroll = surface.received
			.slice(before)
			.map((entry) => entry.msg.type)
			.filter((t) => t !== 'surface.doc');
		expect(duringScroll).toEqual([]);

		// Subscribing to layout immediately opts into `surface.layout` updates on scroll.
		const layouts: number[] = [];
		const off = surface.client.subscribeLayout(() => {
			layouts.push(surface.client.getLayout().scrollY);
		});
		await expect.poll(() => surface.client.getLayout().contentHeight).toBeGreaterThan(400);
		await page.evaluate(() => window.scrollTo(0, 200));
		await expect.poll(() => surface.client.getLayout().scrollY).toBeGreaterThan(0);
		expect(layouts.length).toBeGreaterThan(0);
		off();
	});

	test('declarative custom slash items insert blocks and emit custom events', async ({ page }) => {
		const events: { event: string; payload: unknown }[] = [];
		const surface = await mountSurface(page, {
			events: { onCustomEvent: (event, payload) => events.push({ event, payload }) }
		});
		await surface.open({
			docKey: 'custom-slash',
			doc: { children: [paragraph('p1', '')] },
			plugins: {
				slashItems: [
					{
						id: 'ai-draft',
						label: 'AI Draft',
						group: 'Custom',
						icon: '✨',
						customEvent: 'openAiComposer',
						payload: { source: 'slash' }
					}
				]
			}
		});
		surface.client.command(range('p1', 0, 0));
		await surface.client.request({ name: 'slash.openInsert' });
		const open = await surface.state((s) => s.slash.open, 'slash open');
		expect(open.slash.items.some((item) => item.id === 'ai-draft')).toBe(true);
		await surface.client.request({ name: 'slash.choose', id: 'ai-draft' });
		await expect
			.poll(() => events)
			.toEqual([{ event: 'openAiComposer', payload: { source: 'slash' } }]);
	});

	test('buildCustomSurface: custom Web Component block, custom CSS, block.patch & custom RPC', async ({
		page
	}) => {
		const dir = mkdtempSync(path.join(tmpdir(), 'edytor-rn-custom-'));
		try {
			const entry = path.join(dir, 'custom.surface.ts');
			writeFileSync(
				entry,
				[
					"import { bootSurface } from '@edytor/react-native/surface';",
					"import type { BlockDef } from 'edytor/core';",
					'',
					'class MetricBadge extends HTMLElement {',
					'  set metric(value: { label: string; count: number }) {',
					'    this.textContent = `${value.label}: ${value.count}`;',
					'  }',
					'}',
					"if (!customElements.get('metric-badge')) customElements.define('metric-badge', MetricBadge);",
					'',
					'const metricBlock: BlockDef = {',
					"  tag: 'div',",
					'  role: { void: true },',
					'  mount(el, { block }) {',
					"    const badge = document.createElement('metric-badge') as MetricBadge;",
					'    const sync = (b: typeof block) => {',
					"      badge.metric = { label: String(b.data?.label ?? 'Score'), count: Number(b.data?.count ?? 0) };",
					'    };',
					'    sync(block);',
					'    el.replaceChildren(badge);',
					'    return { update: sync };',
					'  }',
					'};',
					'',
					'bootSurface({',
					"  mode: 'core',",
					'  extend: {',
					'    blocks: { metric: metricBlock },',
					'    commands: {',
					'      ping: (payload, ctx) => {',
					"        ctx.emit('pong', { received: payload, blocks: ctx.editor.doc.order().length });",
					'        return { ok: true, echo: payload };',
					'      }',
					'    },',
					'    setup(ctx) {',
					'      const onClick = (e: MouseEvent) => {',
					"        const badge = (e.target as Element | null)?.closest?.('metric-badge');",
					"        const blockEl = badge?.closest?.('[data-edytor-block]');",
					'        if (blockEl) {',
					"          ctx.emit('metric.tap', { blockId: blockEl.getAttribute('data-edytor-block') });",
					'        }',
					'      };',
					"      ctx.view.host.addEventListener('click', onClick);",
					"      return () => ctx.view.host.removeEventListener('click', onClick);",
					'    }',
					'  }',
					'});',
					''
				].join('\n')
			);
			const built = await buildCustomSurface({
				entry,
				mode: 'core',
				css: 'metric-badge { display: inline-block; padding: 4px 10px; border-radius: 999px; color: rgb(12, 34, 56); }'
			});
			// Regression guard: `@edytor/react-native/surface` must keep `notion.css` & `styles.css` (not tree-shaken).
			expect(built.meta.styleBytes).toBeGreaterThan(30_000);
			const events: { event: string; payload: unknown }[] = [];
			const surface = await mountSurface(page, {
				html: built.html,
				events: { onCustomEvent: (event, payload) => events.push({ event, payload }) }
			});
			await surface.open({
				docKey: 'custom-wc',
				doc: {
					children: [
						paragraph('p1', 'Intro'),
						{ id: 'm1', type: 'metric', data: { label: 'FPS', count: 120 } }
					]
				}
			});

			const badge = page.locator('metric-badge');
			await expect(badge).toHaveText('FPS: 120');
			await expect(badge).toHaveCSS('color', 'rgb(12, 34, 56)');

			await badge.click();
			await expect
				.poll(() => events)
				.toContainEqual({
					event: 'metric.tap',
					payload: { blockId: 'm1' }
				});

			// Host patches custom block data -> Web Component updates in place!
			await surface.client.request({
				name: 'block.patch',
				blockId: 'm1',
				data: { count: 240 }
			});
			await expect(badge).toHaveText('FPS: 240');

			// Host invokes custom surface RPC -> receives ack + custom event!
			const reply = await surface.client.requestCustom<{ ok: boolean; echo: unknown }>('ping', {
				hello: 'rn'
			});
			expect(reply).toEqual({ ok: true, echo: { hello: 'rn' } });
			expect(events).toContainEqual({
				event: 'pong',
				payload: { received: { hello: 'rn' }, blocks: 2 }
			});
			expect(surface.pageErrors).toEqual([]);
			expect(surface.requests).toEqual([SURFACE_BASE_URL]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

test.describe('touch long-press drag and drop', () => {
	test('long-pressing a block selects it, drags it below another block, and emits intent.dnd', async ({
		page
	}) => {
		const dndEvents: Array<{
			phase: string;
			blockIds: readonly string[];
			placement?: string | null;
		}> = [];
		const surface = await mountSurface(page, {
			events: { onDndEvent: (event) => dndEvents.push(event) }
		});
		await surface.open({
			docKey: 'touch-dnd',
			plugins: { dnd: { handleOnly: false } },
			doc: {
				children: [
					paragraph('b1', 'First block'),
					paragraph('b2', 'Second block'),
					paragraph('b3', 'Third block')
				]
			}
		});

		const b1Box = (await page.locator('[data-edytor-block="b1"]').boundingBox())!;
		const b3Box = (await page.locator('[data-edytor-block="b3"]').boundingBox())!;

		// Simulate a real touch long-press (>440ms) on b1, drag vertically down to the bottom of b3, and release.
		await page.evaluate(
			async ({ startX, startY, endY }) => {
				const b1 = document.querySelector('[data-edytor-block="b1"]')!;
				const mk = (type: string, x: number, y: number, active: boolean) => {
					const ev = new Event(type, { bubbles: true, cancelable: true });
					Object.defineProperty(ev, 'touches', {
						value: active ? [{ clientX: x, clientY: y }] : []
					});
					return ev;
				};
				b1.dispatchEvent(mk('touchstart', startX, startY, true));
				await new Promise((r) => setTimeout(r, 490));
				document.dispatchEvent(mk('touchmove', startX, endY, true));
				document.dispatchEvent(mk('touchend', startX, endY, false));
			},
			{
				startX: b1Box.x + b1Box.width / 2,
				startY: b1Box.y + b1Box.height / 2,
				endY: b3Box.y + b3Box.height - 2
			}
		);

		await expect.poll(() => dndEvents.map((e) => e.phase)).toEqual(['pickup', 'target', 'drop']);
		expect(dndEvents[0]!.blockIds).toEqual(['b1']);
		expect(dndEvents[2]!.placement).toBe('after');
		const exported = await surface.client.exportDoc('json');
		expect(exported.children.map((c) => c.id)).toEqual(['b2', 'b3', 'b1']);
		expect(surface.client.getState().selection).toMatchObject({
			kind: 'blocks',
			blockIds: ['b1']
		});
		expect(surface.pageErrors).toEqual([]);
	});

	test('touch long-press works while editing with a collapsed caret, and is blocked only on expanded text selection', async ({
		page
	}) => {
		const dndEvents: Array<{ phase: string; blockIds: readonly string[] }> = [];
		const surface = await mountSurface(page, {
			events: { onDndEvent: (event) => dndEvents.push(event) }
		});
		await surface.open({
			docKey: 'touch-dnd-editing',
			plugins: { dnd: { handleOnly: false } },
			doc: {
				children: [
					paragraph('b1', 'First block'),
					paragraph('b2', 'Second block'),
					paragraph('b3', 'Third block')
				]
			}
		});

		const b1Box = (await page.locator('[data-edytor-block="b1"]').boundingBox())!;
		const b3Box = (await page.locator('[data-edytor-block="b3"]').boundingBox())!;

		const longPressAndDrag = (endY: number) =>
			page.evaluate(
				async ({ startX, startY, endY }) => {
					const b1 = document.querySelector('[data-edytor-block="b1"]')!;
					const mk = (type: string, x: number, y: number, active: boolean) => {
						const ev = new Event(type, { bubbles: true, cancelable: true });
						Object.defineProperty(ev, 'touches', {
							value: active ? [{ clientX: x, clientY: y }] : []
						});
						return ev;
					};
					b1.dispatchEvent(mk('touchstart', startX, startY, true));
					await new Promise((r) => setTimeout(r, 490));
					document.dispatchEvent(mk('touchmove', startX, endY, true));
					document.dispatchEvent(mk('touchend', startX, endY, false));
				},
				{
					startX: b1Box.x + b1Box.width / 2,
					startY: b1Box.y + b1Box.height / 2,
					endY
				}
			);

		// 1. Focus editor with an expanded text selection -> touch long-press must NOT start DnD.
		surface.client.focus();
		await expect.poll(() => surface.client.getState().doc.focused).toBe(true);
		surface.client.command(range('b1', 0, 5));
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'range', blockId: 'b1' });
		await longPressAndDrag(b3Box.y + b3Box.height - 2);
		expect(dndEvents).toEqual([]);
		expect((await surface.client.exportDoc('json')).children.map((c) => c.id)).toEqual([
			'b1',
			'b2',
			'b3'
		]);

		// 2. Collapse caret while staying focused in editing mode -> wait past double-tap window,
		// then touch long-press MUST pick up and reorder the block.
		surface.client.command(range('b1', 2, 2));
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'caret', blockId: 'b1' });
		expect(surface.client.getState().doc.focused).toBe(true);
		await page.waitForTimeout(480);
		await longPressAndDrag(b3Box.y + b3Box.height - 2);

		await expect.poll(() => dndEvents.map((e) => e.phase)).toEqual(['pickup', 'target', 'drop']);
		expect((await surface.client.exportDoc('json')).children.map((c) => c.id)).toEqual([
			'b2',
			'b3',
			'b1'
		]);
		expect(surface.pageErrors).toEqual([]);
	});

	test('checking a checkbox, toggling a toggle, patching data, or shrinking insets never yanks scroll back to an off-screen caret', async ({
		page
	}) => {
		const surface = await mountSurface(page);
		const fillers = Array.from({ length: 30 }, (_, i) =>
			paragraph(`f${i}`, `Filler paragraph ${i} with enough text to make the viewport scroll.`)
		);
		await surface.open({
			docKey: 'no-scroll-jump',
			doc: {
				children: [
					paragraph('top', 'Top focused block'),
					...fillers,
					{ id: 't1', type: 'todo', data: { checked: false }, runs: [{ text: 'Bottom task' }] },
					{
						id: 'tg1',
						type: 'toggle',
						data: { open: false },
						runs: [{ text: 'Bottom toggle' }],
						children: [paragraph('tg1c', 'Hidden child')]
					},
					paragraph('after1', 'Trailing space 1'),
					paragraph('after2', 'Trailing space 2'),
					paragraph('after3', 'Trailing space 3'),
					paragraph('after4', 'Trailing space 4')
				]
			}
		});
		// Focus the top block with an active bottom chrome inset, then scroll to the bottom.
		surface.client.setInsets({ keyboard: 90 });
		surface.client.focus();
		await expect.poll(() => surface.client.getState().doc.focused).toBe(true);

		const scrolledY = await page.evaluate(() => {
			// Scroll partway down (leaving >100px below so shrinking bottom padding doesn't clamp maxScrollY).
			const target = Math.max(
				220,
				document.documentElement.scrollHeight - window.innerHeight - 120
			);
			window.scrollTo(0, target);
			return window.scrollY;
		});
		expect(scrolledY).toBeGreaterThan(200);

		// 1. Checking and unchecking the bottom todo checkbox must NOT scroll back to top.
		const checkbox = page.locator('[data-edytor-block="t1"] [data-edytor-todo-checkbox]');
		await checkbox.click();
		await expect(checkbox).toBeChecked();
		await page.waitForTimeout(80);
		expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledY)).toBeLessThanOrEqual(
			2
		);

		await checkbox.click();
		await expect(checkbox).not.toBeChecked();
		await page.waitForTimeout(80);
		expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledY)).toBeLessThanOrEqual(
			2
		);

		// 2. Opening a toggle block must NOT scroll back to top.
		const toggleBtn = page.locator('[data-edytor-block="tg1"] [data-edytor-toggle-btn]');
		await toggleBtn.click();
		await page.waitForTimeout(80);
		expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledY)).toBeLessThanOrEqual(
			2
		);

		// 3. Patching block data from host must NOT scroll back to top.
		await surface.client.request({ name: 'block.patch', blockId: 't1', data: { checked: true } });
		await page.waitForTimeout(80);
		expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledY)).toBeLessThanOrEqual(
			2
		);

		// 4. Shrinking keyboard/chrome inset (closing keyboard or sheet) must NOT scroll back to top.
		surface.client.setInsets({ keyboard: 48 });
		await page.waitForTimeout(80);
		expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledY)).toBeLessThanOrEqual(
			2
		);

		// 5. Typing at the off-screen caret STILL reveals the caret as expected.
		surface.client.command({ name: 'insertText', text: '!' });
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(scrolledY - 100);
		expect(surface.pageErrors).toEqual([]);
	});

	test('tapping beside a mention-only or mention-ending block focuses it instead of jumping blocks', async ({
		page,
		hasTouch
	}) => {
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'mention-only-focus',
			doc: {
				children: [
					paragraph('b1', 'First paragraph'),
					{
						id: 'b2',
						type: 'paragraph',
						runs: [{ atom: true, id: 'm1', type: 'mention', data: { id: 'u1', label: 'Ada' } }]
					},
					{
						id: 'ends',
						type: 'paragraph',
						runs: [
							{ text: 'Hi ' },
							{ atom: true, id: 'm2', type: 'mention', data: { id: 'u1', label: 'Ada' } }
						]
					},
					paragraph('b3', 'Third paragraph')
				]
			},
			plugins: { mention: true }
		});
		await page.waitForSelector('[data-edytor-block="b2"] [data-edytor-atom]');

		const tapOrClick = (x: number, y: number) =>
			hasTouch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
		const atomBox = (await page
			.locator('[data-edytor-block="b2"] [data-edytor-atom]')
			.boundingBox())!;
		const rightOfMention = { x: atomBox.x + atomBox.width + 40, y: atomBox.y + atomBox.height / 2 };

		// 1. Tap right of the sole mention while blurred -> focuses b2 with a collapsed caret.
		await tapOrClick(rightOfMention.x, rightOfMention.y);
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'caret', blockId: 'b2' });
		expect(surface.client.getState().doc.focused).toBe(true);

		// 2. Tap b1, then tap right of the sole mention -> must land in b2 (not jump to b3/ends).
		const b1Box = (await page
			.locator('[data-edytor-block="b1"] [data-edytor-content]')
			.boundingBox())!;
		await tapOrClick(b1Box.x + 20, b1Box.y + b1Box.height / 2);
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'caret', blockId: 'b1' });
		await tapOrClick(rightOfMention.x, rightOfMention.y);
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'caret', blockId: 'b2' });

		// 3. Tap right of a block ending with a mention ("Hi @Ada") -> must land in "ends".
		const endsBox = (await page
			.locator('[data-edytor-block="ends"] [data-edytor-content]')
			.boundingBox())!;
		await tapOrClick(endsBox.x + 150, endsBox.y + endsBox.height / 2);
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'caret', blockId: 'ends' });

		// 4. Tap directly on the mention (selects [0..1]), then tap right of it and type -> keeps the mention.
		await tapOrClick(atomBox.x + atomBox.width / 2, atomBox.y + atomBox.height / 2);
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'range', blockId: 'b2' });
		await tapOrClick(rightOfMention.x, rightOfMention.y);
		await expect
			.poll(() => surface.client.getState().selection)
			.toMatchObject({ kind: 'caret', blockId: 'b2' });
		await page.keyboard.type(' ok');
		await expect
			.poll(() =>
				page.evaluate(
					() =>
						document.querySelector('[data-edytor-block="b2"] [data-edytor-content]')?.textContent
				)
			)
			.toBe('@Ada ok');
		expect(surface.pageErrors).toEqual([]);
	});

	test('pressing Return twice in todo/bullet/ordered lists exits to a paragraph even when iOS auto-shift sets shiftKey on keydown', async ({
		page,
		isMobile
	}) => {
		test.skip(!isMobile, 'iOS/mobile soft keyboard auto-shift path applies to mobile user agents');
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'mobile-list-exit',
			doc: {
				children: [
					{ id: 't1', type: 'todo', data: { checked: false }, runs: [{ text: 'Task 1' }] },
					{ id: 'b1', type: 'bullet', runs: [{ text: 'Bullet 1' }] },
					{ id: 'o1', type: 'ordered', runs: [{ text: 'Order 1' }] },
					{ id: 'ws1', type: 'todo', data: { checked: false }, runs: [{ text: ' ' }] },
					{ id: 'nl1', type: 'todo', data: { checked: false }, runs: [{ text: '\n' }] }
				]
			}
		});

		const pressIosAutoShiftReturn = () =>
			page.evaluate(() => {
				const host = document.querySelector<HTMLElement>('[data-edytor]')!;
				const kd = new KeyboardEvent('keydown', {
					key: 'Enter',
					shiftKey: true,
					bubbles: true,
					cancelable: true
				});
				host.dispatchEvent(kd);
				if (kd.defaultPrevented) return 'keydown-intercepted';
				const bi = new InputEvent('beforeinput', {
					inputType: 'insertParagraph',
					bubbles: true,
					cancelable: true
				});
				host.dispatchEvent(bi);
				return bi.defaultPrevented ? 'beforeinput-handled' : 'ignored';
			});

		for (const [id, text] of [
			['t1', 'Task 1'],
			['b1', 'Bullet 1'],
			['o1', 'Order 1']
		] as const) {
			surface.client.focus();
			surface.client.command(range(id, text.length, text.length));
			await expect
				.poll(() => surface.client.getState().selection)
				.toMatchObject({ kind: 'caret', blockId: id });
			// 1st Return creates a new empty list item of the same kind.
			await page.keyboard.press('Enter');
			await expect
				.poll(() => {
					const sel = surface.client.getState().selection;
					return sel?.kind === 'caret' && sel.blockId !== id ? sel.blockId : null;
				})
				.not.toBeNull();
			const emptyItemId = (surface.client.getState().selection as { blockId: string }).blockId;

			// 2nd Return on iOS has shiftKey:true from auto-capitalize + beforeinput(insertParagraph).
			// It must convert the empty list item into a paragraph, NOT insert a soft break '\n'.
			expect(await pressIosAutoShiftReturn()).toBe('beforeinput-handled');
			await expect
				.poll(async () => {
					const doc = await surface.client.exportDoc('json');
					const blk = doc.children.find((c) => c.id === emptyItemId);
					return blk ? { type: blk.type, text: textOf(blk) } : null;
				})
				.toEqual({ type: 'paragraph', text: '' });
		}

		// Whitespace-only todo items (' ' or '\n' at offset 0) must ALSO exit cleanly to an empty
		// paragraph rather than splitting at offset 0 into infinite empty checkboxes.
		for (const id of ['ws1', 'nl1'] as const) {
			surface.client.focus();
			surface.client.command(range(id, 0, 0));
			await expect
				.poll(() => surface.client.getState().selection)
				.toMatchObject({ kind: 'caret', blockId: id });
			expect(await pressIosAutoShiftReturn()).toBe('beforeinput-handled');
			await expect
				.poll(async () => {
					const doc = await surface.client.exportDoc('json');
					const blk = doc.children.find((c) => c.id === id);
					return blk ? { type: blk.type, text: textOf(blk) } : null;
				})
				.toEqual({ type: 'paragraph', text: '' });
		}
		expect(surface.pageErrors).toEqual([]);
	});

	test('touch drag preview preserves block theme styles (quote, checked todo, heading) without selection tint', async ({
		page
	}) => {
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'touch-drag-preview-styles',
			plugins: { dnd: { handleOnly: false } },
			doc: {
				children: [
					{ id: 'q1', type: 'quote', runs: [{ text: 'Quoted text' }] },
					{ id: 't1', type: 'todo', data: { checked: true }, runs: [{ text: 'Done item' }] },
					{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Heading one' }] }
				]
			}
		});

		const inspectPreview = async (blockId: string) => {
			const box = (await page.locator(`[data-edytor-block="${blockId}"]`).boundingBox())!;
			return page.evaluate(
				async ({ id, x, y }) => {
					const el = document.querySelector(`[data-edytor-block="${id}"]`)!;
					const mk = (type: string, active: boolean) => {
						const ev = new Event(type, { bubbles: true, cancelable: true });
						Object.defineProperty(ev, 'touches', {
							value: active ? [{ clientX: x, clientY: y }] : []
						});
						return ev;
					};
					el.dispatchEvent(mk('touchstart', true));
					await new Promise((r) => setTimeout(r, 490));
					const preview = document.querySelector<HTMLElement>('[data-edytor-drag-preview="touch"]');
					const clone = preview?.firstElementChild as HTMLElement | null;
					const bq = clone?.querySelector('blockquote');
					const cb = clone?.querySelector<HTMLInputElement>('input[type="checkbox"]');
					const res = {
						hasNotionClass: preview?.classList.contains('edytor-notion') ?? false,
						selectedCount: preview?.querySelectorAll('[data-edytor-selected]').length ?? -1,
						draggingCount: preview?.querySelectorAll('[data-edytor-dragging]').length ?? -1,
						cloneDisplay: clone ? getComputedStyle(clone).display : '',
						cloneBorderLeft: clone ? getComputedStyle(clone).borderLeftWidth : '',
						cloneMarginTop: clone ? getComputedStyle(clone).marginTop : '',
						blockquoteMarginLeft: bq ? getComputedStyle(bq).marginLeft : null,
						checkboxChecked: cb ? cb.checked : null
					};
					document.dispatchEvent(mk('touchend', false));
					return res;
				},
				{ id: blockId, x: box.x + box.width / 2, y: box.y + box.height / 2 }
			);
		};

		// 1. Quote: inherits .edytor-notion -> 3px left bar, 0px blockquote margin, no selection tint.
		const quote = await inspectPreview('q1');
		expect(quote).toMatchObject({
			hasNotionClass: true,
			selectedCount: 0,
			draggingCount: 0,
			cloneBorderLeft: '3px',
			blockquoteMarginLeft: '0px'
		});

		await page.waitForTimeout(480);

		// 2. Checked todo: keeps grid layout and checked checkbox property.
		const todo = await inspectPreview('t1');
		expect(todo).toMatchObject({
			hasNotionClass: true,
			selectedCount: 0,
			draggingCount: 0,
			cloneDisplay: 'grid',
			checkboxChecked: true
		});

		await page.waitForTimeout(480);

		// 3. Heading: strips top margin inside the floating preview card.
		const heading = await inspectPreview('h1');
		expect(heading).toMatchObject({
			hasNotionClass: true,
			selectedCount: 0,
			draggingCount: 0,
			cloneMarginTop: '0px'
		});
		expect(surface.pageErrors).toEqual([]);
	});

	test('wide tables scroll horizontally without widening the viewport or triggering touch DnD, and table commands work', async ({
		page
	}) => {
		const dndEvents: Array<{ phase: string }> = [];
		const surface = await mountSurface(page, {
			events: { onDndEvent: (event) => dndEvents.push(event) }
		});
		await surface.open({
			docKey: 'wide-table-mobile',
			doc: {
				children: [
					{
						id: 'tbl1',
						type: 'table',
						data: {
							columns: [
								{ width: 150 },
								{ width: 150 },
								{ width: 150 },
								{ width: 150 },
								{ width: 150 }
							]
						},
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c11', type: 'tableCell', runs: [{ text: 'Col 1' }] },
									{ id: 'c12', type: 'tableCell', runs: [{ text: 'Col 2' }] },
									{ id: 'c13', type: 'tableCell', runs: [{ text: 'Col 3' }] },
									{ id: 'c14', type: 'tableCell', runs: [{ text: 'Col 4' }] },
									{ id: 'c15', type: 'tableCell', runs: [{ text: 'Col 5' }] }
								]
							},
							{
								id: 'r2',
								type: 'tableRow',
								children: [
									{ id: 'c21', type: 'tableCell', runs: [{ text: 'A' }] },
									{ id: 'c22', type: 'tableCell', runs: [{ text: 'B' }] },
									{ id: 'c23', type: 'tableCell', runs: [{ text: 'C' }] },
									{ id: 'c24', type: 'tableCell', runs: [{ text: 'D' }] },
									{ id: 'c25', type: 'tableCell', runs: [{ text: 'E' }] }
								]
							}
						]
					}
				]
			}
		});
		await page.waitForSelector('.v9-table-scroll');

		const metrics = await page.evaluate(() => {
			const sc = document.querySelector<HTMLElement>('.v9-table-scroll')!;
			const cell = document.querySelector<HTMLElement>('[data-edytor-block="c11"]')!;
			return {
				pageOverflows: document.documentElement.scrollWidth > window.innerWidth,
				tableScrollWidth: sc.scrollWidth,
				tableClientWidth: sc.clientWidth,
				cellRadius: getComputedStyle(cell).borderRadius
			};
		});
		expect(metrics.pageOverflows).toBe(false);
		expect(metrics.cellRadius).toBe('0px');
		if (metrics.tableClientWidth < 700) {
			expect(metrics.tableScrollWidth).toBeGreaterThan(metrics.tableClientWidth);
		}

		// Touch drag across table cells must NOT trigger multi-cell selection or touch DnD.
		const cellBox = (await page.locator('[data-edytor-block="c11"]').boundingBox())!;
		const cell2Box = (await page.locator('[data-edytor-block="c12"]').boundingBox())!;
		await page.evaluate(
			async ({ x1, y1, x2, y2 }) => {
				const cell = document.querySelector('[data-edytor-block="c11"]')!;
				const mkTouch = (type: string, cx: number, cy: number, active: boolean) => {
					const ev = new Event(type, { bubbles: true, cancelable: true });
					Object.defineProperty(ev, 'touches', {
						value: active ? [{ clientX: cx, clientY: cy }] : []
					});
					return ev;
				};
				cell.dispatchEvent(
					new PointerEvent('pointerdown', {
						bubbles: true,
						cancelable: true,
						pointerType: 'touch',
						button: 0,
						clientX: x1,
						clientY: y1
					})
				);
				cell.dispatchEvent(mkTouch('touchstart', x1, y1, true));
				await new Promise((r) => setTimeout(r, 80));
				document.dispatchEvent(
					new PointerEvent('pointermove', {
						bubbles: true,
						cancelable: true,
						pointerType: 'touch',
						clientX: x2,
						clientY: y2
					})
				);
				document.dispatchEvent(mkTouch('touchmove', x1 - 80, y1, true));
				await new Promise((r) => setTimeout(r, 450));
				document.dispatchEvent(
					new PointerEvent('pointerup', {
						bubbles: true,
						cancelable: true,
						pointerType: 'touch',
						clientX: x2,
						clientY: y2
					})
				);
				document.dispatchEvent(mkTouch('touchend', x1 - 80, y1, false));
			},
			{
				x1: cellBox.x + cellBox.width / 2,
				y1: cellBox.y + cellBox.height / 2,
				x2: cell2Box.x + cell2Box.width / 2,
				y2: cell2Box.y + cell2Box.height / 2
			}
		);
		expect(dndEvents).toEqual([]);
		expect(surface.client.getState().selection.kind).not.toBe('blocks');
		expect(surface.client.getState().table.canMerge).toBe(false);

		// Focusing a cell enables table actions; adding a row updates the snapshot and document.
		surface.client.focus();
		surface.client.command(range('c11', 2, 2));
		await surface.state((s) => s.table.active && s.table.rows === 2 && s.table.cols === 5);
		await surface.client.request({ name: 'table.addRow', where: 'below' });
		await surface.state((s) => s.table.rows === 3 && s.table.cols === 5);

		// Opening insert menu (+) from inside a table cell inserts a fresh paragraph AFTER the table.
		await surface.client.request({ name: 'slash.openInsert', place: 'after' });
		await surface.state((s) => s.slash.open);
		await surface.client.request({ name: 'slash.choose', id: 'paragraph' });
		await surface.state(
			(s) => !s.slash.open && s.selection.blockType === 'paragraph' && !s.table.active
		);
		const afterInsert = await surface.client.exportDoc('json');
		expect(afterInsert.children.map((b) => b.type)).toEqual(['table', 'paragraph']);
		expect(surface.pageErrors).toEqual([]);
	});

	test('tapping below a trailing table or island block appends and focuses a new paragraph', async ({
		page
	}) => {
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'trailing-table',
			doc: {
				children: [
					{
						id: 't1',
						type: 'table',
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c1', type: 'tableCell', runs: [{ text: 'Cell 1' }] },
									{ id: 'c2', type: 'tableCell', runs: [{ text: 'Cell 2' }] }
								]
							}
						]
					}
				]
			}
		});
		const tblBox = (await page.locator('[data-edytor-block="t1"]').boundingBox())!;
		await page.mouse.click(tblBox.x + 24, tblBox.y + tblBox.height + 36);
		await surface.state(
			(s) => s.selection.kind === 'caret' && s.selection.blockType === 'paragraph' && s.doc.focused
		);
		const doc1 = await surface.client.exportDoc('json');
		expect(doc1.children.map((b) => b.type)).toEqual(['table', 'paragraph']);

		// Same for a trailing void / island block (divider).
		await surface.open({
			docKey: 'trailing-divider',
			doc: {
				children: [paragraph('p1', 'Top'), { id: 'd1', type: 'divider' }]
			}
		});
		const divBox = (await page.locator('[data-edytor-block="d1"]').boundingBox())!;
		await page.mouse.click(divBox.x + 24, divBox.y + divBox.height + 36);
		await surface.state(
			(s) =>
				s.selection.kind === 'caret' &&
				s.selection.blockType === 'paragraph' &&
				s.selection.blockId !== 'p1' &&
				s.doc.focused
		);
		const doc2 = await surface.client.exportDoc('json');
		expect(doc2.children.map((b) => b.type)).toEqual(['paragraph', 'divider', 'paragraph']);
		expect(surface.pageErrors).toEqual([]);
	});

	test('touch scroll starting on a void block does not select it, while a tap still selects it', async ({
		page
	}) => {
		const surface = await mountSurface(page);
		await surface.open({
			docKey: 'void-touch-scroll',
			doc: {
				children: [paragraph('p1', 'Intro'), { id: 'd1', type: 'divider' }, paragraph('p2', 'End')]
			}
		});
		const box = (await page.locator('[data-edytor-block="d1"]').boundingBox())!;
		// Touch scroll: pointerdown(touch) followed by pointercancel (no mousedown/click).
		await page.evaluate(
			({ x, y }) => {
				const el = document.querySelector('[data-edytor-block="d1"]')!;
				el.dispatchEvent(
					new PointerEvent('pointerdown', {
						bubbles: true,
						cancelable: true,
						pointerType: 'touch',
						button: 0,
						clientX: x,
						clientY: y
					})
				);
				el.dispatchEvent(
					new PointerEvent('pointercancel', {
						bubbles: true,
						pointerType: 'touch',
						clientX: x,
						clientY: y - 40
					})
				);
			},
			{ x: box.x + box.width / 2, y: box.y + box.height / 2 }
		);
		await page.waitForTimeout(80);
		expect(surface.client.getState().selection.kind).toBe('none');

		// Genuine tap on the void block selects it, and dismiss (setSelection(null) + blur) clears it.
		await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
		await surface.state(
			(s) => s.selection.kind === 'blocks' && s.selection.blockIds.includes('d1')
		);
		surface.client.command({ name: 'setSelection', selection: null });
		surface.client.command({ name: 'blur' });
		await surface.state((s) => s.selection.kind === 'none' && !s.doc.focused);
		expect(surface.pageErrors).toEqual([]);
	});

	test('inserting an image block via insertBlocks (onPickMedia flow) renders cleanly within the mobile viewport', async ({
		page
	}) => {
		const surface = await mountSurface(page);
		await surface.open({ docKey: 'media-pick', doc: HELLO });
		surface.client.command(range('p1', 5, 5));
		const dataUri =
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADElEQVR42mNgoCMAAADIAAGq88R6AAAAAElFTkSuQmCC';
		await surface.client.request({
			name: 'insertBlocks',
			blocks: [{ type: 'image', data: { src: dataUri, alt: 'Picked photo', caption: 'Demo' } }]
		});
		const img = page.locator('#edytor-root img');
		await expect(img).toHaveCount(1);
		await expect(img).toHaveAttribute('alt', 'Picked photo');
		const fits = await page.evaluate(() => {
			const el = document.querySelector<HTMLImageElement>('#edytor-root img')!;
			return {
				pageOverflows: document.documentElement.scrollWidth > window.innerWidth,
				imgWidth: el.getBoundingClientRect().width,
				vw: window.innerWidth
			};
		});
		expect(fits.pageOverflows).toBe(false);
		expect(fits.imgWidth).toBeLessThanOrEqual(fits.vw);
		expect(surface.pageErrors).toEqual([]);
	});
});

test('webview access stays pending and readonly before the server grants it', async ({ page }) => {
	await page.routeWebSocket('wss://room.example/**', () => {});
	const surface = await mountSurface(page, { mode: 'full' });
	await surface.open({
		docKey: 'a',
		collab: { mode: 'webview', room: 'doc', url: 'wss://room.example' }
	});
	expect(surface.client.getState().doc.readonly).toBe(true);
	expect(surface.client.getState().collab).toMatchObject({
		accessConfirmed: 'pending',
		roomSynced: false,
		saved: false
	});
});

for (const mode of ['core', 'full'] as const)
	test(mode + ' hot layout, acknowledged metadata and a close barrier', async ({ page }) => {
		const surface = await mountSurface(page, { mode });
		const { client } = surface;
		await surface.open({
			docKey: 'a',
			doc: { ...HELLO, data: { title: 'start', icon: 'keep' } },
			...(mode === 'full' ? { collab: { mode: 'host' as const } } : {})
		});
		const initial = client.current;
		const changed = await client.patchDocumentData({ title: 'changed' });
		expect(changed).toMatchObject({
			committed: true,
			...initial,
			result: { data: { title: 'changed', icon: 'keep' }, changedKeys: ['title'], access: 'write' }
		});
		expect(client.getState().documentData).toEqual(changed.result);
		expect(await client.getDocumentData()).toEqual(changed.result);
		client.setAutoHeight(true);
		await expect(page.locator('html')).toHaveClass(/edytor-auto-height/);
		client.setAutoHeight(false);
		await expect(page.locator('html')).not.toHaveClass(/edytor-auto-height/);
		expect(client.current).toEqual(initial);
		client.command(range('p1', 11, 11));
		await client.request({ name: 'insertText', text: ' after' });
		const close = await client.prepareToClose();
		expect(close.doc.children.map(textOf)).toEqual(['Hello world after']);
		expect(close.doc.data?.title).toBe('changed');
		expect((await client.patchDocumentData({ icon: 'wrong' })).committed).toBe(false);
		expect((await client.execute({ name: 'insertText', text: 'no' })).committed).toBe(false);
		client.resumeEditing();
		await surface.state((s) => !s.doc.readonly);
		await expect(client.prepareToClose({ barrier: 'local' })).rejects.toMatchObject({
			code: 'command'
		});
		await surface.state((s) => !s.doc.readonly);
		expect((await client.getDocumentData()).data.icon).toBe('keep');
		await surface.open({ docKey: 'b', doc: HELLO });
		await page.evaluate(() =>
			window.__edytorRecv?.(
				JSON.stringify({
					v: 1,
					epoch: 1,
					docKey: 'a',
					msgs: [{ type: 'host.cmd', cmd: { name: 'document.patch', patch: { title: 'old' } } }]
				})
			)
		);
		expect((await client.getDocumentData()).data.title).toBeUndefined();
		expect(surface.pageErrors).toEqual([]);
	});

for (const mode of ['core', 'full'] as const)
	test(mode + ' preparing a close commits the IME preview before delivery', async ({ page }) => {
		const surface = await mountSurface(page, { mode });
		const { client } = surface;
		await surface.open({
			docKey: 'ime',
			doc: HELLO,
			retainDelayMs: 60000,
			...(mode === 'full' ? { collab: { mode: 'host' as const } } : {})
		});
		await client.request(range('p1', 5, 5));
		await client.request({ name: 'focus' });
		await page.evaluate(() => {
			const host = document.querySelector<HTMLElement>('[data-edytor]')!;
			host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
			if (!host.hasAttribute('data-edytor-composing')) throw new Error('Missing composition');
			const node = window.getSelection()!.focusNode as Text;
			node.insertData(5, '日本');
			window.getSelection()!.collapse(node, 7);
			host.dispatchEvent(
				new InputEvent('input', {
					bubbles: true,
					inputType: 'insertCompositionText',
					data: '日本',
					isComposing: true
				})
			);
		});
		const receipt = await client.prepareToClose();
		expect(textOf(receipt.doc.children[0]!)).toBe('Hello日本 world');
		await expect(page.locator('[data-edytor-composing]')).toHaveCount(0);
		await surface.state((s) => s.doc.readonly);
		client.resumeEditing();
		await surface.state((s) => !s.doc.readonly);
		expect(textOf((await client.flushAndDetach()).doc.children[0]!)).toBe('Hello日本 world');
		await expect(page.locator('[data-edytor]')).toHaveCount(0);
		expect(surface.pageErrors).toEqual([]);
	});
