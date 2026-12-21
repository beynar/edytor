import { pickMedia, type PickedMedia } from '../src/mediaPicker.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { buildCustomSurface } from '../builder.mjs';
import { withSurfaceCsp } from '../src/theme.js';
import { mountSurface, paragraph, htmlForMode } from './harness.js';

const custom = async (code: string, mode: 'core' | 'full' = 'core') => {
	const dir = mkdtempSync(path.join(tmpdir(), 'edytor-surface-'));
	try {
		const entry = path.join(dir, 'entry.ts');
		writeFileSync(
			entry,
			"import {bootSurface,createCollabFactory} from '@edytor/react-native/surface';\n" + code
		);
		return (await buildCustomSurface({ entry, mode })).html;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};
const caret = (block: string, offset = 0) =>
	({
		name: 'setSelection',
		selection: { kind: 'range', anchor: { block, offset }, focus: { block, offset } }
	}) as const;
const doc = { children: [paragraph('p', ''), paragraph('q', 'other')] };

test('French catalogue filters in the surface and consumes /image at a stable block', async ({
	page
}) => {
	const surface = await mountSurface(page);
	const { client } = surface;
	await surface.open({ docKey: 'a', doc, locale: 'fr-FR' });
	await client.request(caret('p'));
	for (const [query, id] of [
		['titre', 'heading1'],
		['tâche', 'todo'],
		['tache', 'todo']
	] as const) {
		await client.request({ name: 'insertText', text: '/' + query });
		expect(client.getState().slash.items.map((i) => i.id)).toContain(id);
		await client.request({ name: 'undo' });
		await client.request(caret('p'));
	}
	await expect(page.locator('html')).toHaveAttribute('lang', 'fr-FR');
	await client.request({ name: 'insertText', text: '/image' });
	const pending = await client.beginInsertion('image');
	expect((await client.exportDoc('json')).children[0]?.runs ?? []).toEqual([]);
	await client.request(caret('q', 3));
	expect(await pending.insert({ type: 'image', data: { src: '/files/a' } })).toMatchObject({
		committed: true
	});
	const exported = await client.exportDoc('json');
	expect(exported.children[0]?.type).toBe('image');
	expect(exported.children.at(-1)?.id).toBe('q');
	expect(JSON.stringify(exported)).not.toContain('/image');
	expect(surface.pageErrors).toEqual([]);
});

test('native insertion cannot follow the current caret, access or document after await', async ({
	page
}) => {
	const surface = await mountSurface(page);
	const { client } = surface;
	await surface.open({ docKey: 'a', doc });
	await client.request(caret('p'));
	const a = await client.beginInsertion();
	await surface.open({ docKey: 'b', doc });
	await client.request(caret('q'));
	expect(a.signal.aborted).toBe(true);
	await expect(a.insert({ type: 'image', data: { src: '/files/old' } })).rejects.toMatchObject({
		code: 'reset'
	});
	const b = await client.beginInsertion();
	client.setReadonly(true);
	await surface.state((s) => s.doc.readonly);
	await expect(b.insert({ type: 'image', data: { src: '/files/readonly' } })).rejects.toMatchObject(
		{ code: 'command' }
	);
	expect((await client.exportDoc('json')).children.map((b) => b.id)).toEqual(['p', 'q']);
	expect(surface.pageErrors).toEqual([]);
});

test('surface extensions replace the menus and select a canonical person in suggest mode', async ({
	page
}) => {
	const html = await custom(
		`
		bootSurface({mode:'full',collab:createCollabFactory(),extend:{
			slashItems:(defaults,ctx)=>defaults.filter(x=>x.id==='todo').map(x=>({...x,label:'Activité',keywords:['travail']})),
			blockMenu:(defaults,ctx)=>defaults.filter(x=>x.id==='moveDown').concat({id:'mine',label:ctx.blockId}),
			mention:{
				atomName:'person',
				render:(el,{atom})=>{el.textContent='Personne '+atom.data.id},
				onSelect:(editor,item,{block,from,to})=>editor.transact(tx=>{
					tx.splice(block,from,to-from,{type:'person',data:{id:item.id}});
				})
			}
		}});
	`,
		'full'
	);
	const surface = await mountSurface(page, {
		html,
		events: { onTriggerSearch: () => [{ id: 'u1', label: 'Léa' }] }
	});
	const { client } = surface;
	await surface.open({ docKey: 'a', doc });
	await client.request(caret('p'));
	await client.request({ name: 'slash.openInsert' });
	expect(client.getState().slash.items.map((i) => i.label)).toEqual(['Activité']);
	await client.request({ name: 'slash.close' });
	await client.request({ name: 'blockMenu.open', blockId: 'p' });
	expect(client.getState().blockMenu.items.map((i) => i.label)).toEqual(['Move down', 'p']);
	await surface.open({
		docKey: 'review',
		doc,
		plugins: { mention: true, review: { mode: 'suggest' } },
		user: { id: '1', name: 'Ada' }
	});
	await client.request(caret('p'));
	await client.request({ name: 'insertText', text: '@l' });
	await surface.state((s) => s.trigger.items.length === 1);
	await client.request({ name: 'trigger.choose', index: 0 });
	await surface.state((s) => s.review.items.length > 0);
	await client.request({ name: 'review.acceptAll' });
	await surface.state((s) => s.review.items.length === 0);
	expect((await client.exportDoc('json')).children[0]?.runs).toEqual([
		expect.objectContaining({ atom: true, type: 'person', data: { id: 'u1' } })
	]);
	await expect(page.getByText('Personne u1')).toBeVisible();
	expect(surface.pageErrors).toEqual([]);
});

test('closing a native picker after A → B neither edits nor focuses B', async ({ page }) => {
	const surface = await mountSurface(page);
	const { client } = surface;
	await surface.open({ docKey: 'a', doc });
	await client.request(caret('p'));
	await client.request({ name: 'insertText', text: '/image' });
	let finish!: (picked: PickedMedia) => void;
	let signal: AbortSignal | undefined;
	const picking = pickMedia(
		client,
		'image',
		(_kind, handle) => {
			signal = handle.signal;
			return new Promise((resolve) => {
				finish = resolve;
			});
		},
		'image'
	);
	await expect.poll(() => signal?.aborted).toBe(false);
	await surface.open({ docKey: 'b', doc });
	expect(signal?.aborted).toBe(true);
	finish({ src: '/files/a' });
	expect(await picking).toBe(false);
	expect((await client.exportDoc('json')).children.map((b) => b.type)).toEqual([
		'paragraph',
		'paragraph'
	]);
	expect(client.getState().doc.focused).toBe(false);
	expect(surface.pageErrors).toEqual([]);
});

test('authenticated image, audio, video, bookmark and file use transient sources only and abort on navigation', async ({
	page
}) => {
	const urls: string[] = [];
	const opened: string[] = [];
	const signals: AbortSignal[] = [];
	const surface = await mountSurface(page, {
		events: {
			mediaResolver: async (media, ctx) => {
				signals.push(ctx.signal);
				urls.push(media.src);
				ctx.progress(0.4);
				if (media.blockId === 'delayed') return new Promise<string>(() => {});
				if (media.kind === 'image')
					return 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
				return 'https://cdn.test/signed-' + media.kind;
			},
			onOpenExternalLink: (href) => opened.push('external ' + href),
			onOpenInternalLink: (href) => opened.push('internal ' + href),
			onOpenMedia: (media, scope) => opened.push(scope.docKey + ' ' + media.src)
		}
	});
	const children = ['image', 'video', 'audio', 'file', 'bookmark', 'delayed'].map((id) => ({
		id,
		type: id === 'delayed' ? 'image' : id,
		data:
			id === 'bookmark'
				? { url: '/files/bookmark', title: 'Favori' }
				: { src: '/files/' + id, name: id }
	}));
	await surface.open({ docKey: 'a', doc: { children } });
	await expect(page.locator('[data-edytor-block="image"] img')).toHaveAttribute(
		'src',
		/^data:image/
	);
	for (const kind of ['video', 'audio'])
		await expect(page.locator(kind)).toHaveAttribute('src', 'https://cdn.test/signed-' + kind);
	for (const kind of ['file', 'bookmark']) {
		const link = page.locator('[data-edytor-block="' + kind + '"] a');
		await expect(link).toHaveAttribute('href', 'https://cdn.test/signed-' + kind);
		await link.click();
	}
	await expect.poll(() => opened).toEqual(['a /files/file', 'a /files/bookmark']);
	expect(urls.sort()).toEqual(children.map((item) => '/files/' + item.id).sort());
	await expect(page.locator('progress')).toHaveJSProperty('value', 0.4);
	const json = await surface.client.exportDoc('json');
	expect(json.children.map((b) => b.data?.src ?? b.data?.url)).toEqual(
		children.map((b) => '/files/' + b.id)
	);
	expect(JSON.stringify(json)).not.toContain('signed-');
	expect(surface.requests.filter((url) => url.includes('/files/'))).toEqual([]);
	await surface.open({ docKey: 'b', doc });
	expect(signals.at(-1)?.aborted).toBe(true);
	expect(surface.pageErrors).toEqual([]);
});

test('retry a failed resolver without changing document history', async ({ page }) => {
	let count = 0;
	const s = await mountSurface(page, {
		events: {
			mediaResolver: () => {
				if (!count++) throw Error('offline');
				return 'https://cdn.test/file';
			}
		}
	});
	await s.open({
		docKey: 'a',
		locale: 'fr',
		doc: { children: [{ id: 'f', type: 'file', data: { src: '/files/test' } }] }
	});
	await page.getByRole('button', { name: 'Réessayer' }).click();
	await expect(page.locator('a')).toHaveAttribute('href', 'https://cdn.test/file');
	expect(s.client.getState().doc.canUndo).toBe(false);
	expect(count).toBe(2);
});

test('block and inline equations, bookmark preview and embed have native edit receipts and no empty cancelled block', async ({
	page
}) => {
	const replies: Array<{ blockId: string; committed: boolean; error?: string }> = [];
	let cancel = false;
	const s = await mountSurface(page, {
		events: {
			onEditBlock: async (edit, session) => {
				expect(session.docKey).toBe('edit');
				if (cancel) return null;
				return edit.kind === 'bookmark' || edit.kind === 'embed'
					? { url: 'https://example.test/one' }
					: { tex: edit.inserting ? 'x^2' : 'y^2' };
			},
			onLinkPreview: async () => ({ title: 'Un lien', description: 'Détails' }),
			onBlockEdited: (result) => replies.push(result)
		}
	});
	const { client } = s;
	const ids = ['equation', 'inlineEquation', 'bookmark', 'embed', 'cancel'];
	await s.open({
		docKey: 'edit',
		doc: { children: ids.map((id) => paragraph(id, '')) },
		plugins: { embeds: false }
	});
	for (const [i, id] of ids.entries()) {
		cancel = id === 'cancel';
		await client.request(caret(id));
		await client.request({ name: 'insertText', text: '/' + (cancel ? 'equation' : id) });
		await client.request({ name: 'slash.choose', id: cancel ? 'equation' : id });
		await expect.poll(() => replies.length).toBe(i + 1);
		expect(replies[i]).toMatchObject({ blockId: id, committed: !cancel });
	}
	cancel = false;
	const children = (await client.exportDoc('json')).children;
	expect(children[0]).toMatchObject({ type: 'equation', data: { tex: 'x^2' } });
	expect(children[1]?.runs?.[0]).toMatchObject({ type: 'equation', data: { tex: 'x^2' } });
	expect(children[2]?.data).toMatchObject({
		url: 'https://example.test/one',
		title: 'Un lien',
		description: 'Détails'
	});
	expect(children[3]).toMatchObject({ type: 'embed', data: { url: 'https://example.test/one' } });
	expect(children[4]?.type).toBe('paragraph');
	const edit = await client.execute({ name: 'block.edit', blockId: 'equation' });
	expect(edit.committed).toBe(true);
	expect((await client.exportDoc('json')).children[0]?.data?.tex).toBe('y^2');
	expect(s.pageErrors).toEqual([]);
});

test('open internal, external and relative page links and copy the app’s canonical block link', async ({
	page
}) => {
	const actions: string[] = [];
	const s = await mountSurface(page, {
		events: {
			onOpenPageLink: (p) => actions.push('page ' + p.href),
			onOpenInternalLink: (href) => actions.push('internal ' + href),
			onOpenExternalLink: (href) => actions.push('external ' + href),
			onCopyBlockLink: (id, ctx) => actions.push('copy ' + ctx.docKey + ' ' + id)
		}
	});
	const { client } = s;
	await s.open({
		docKey: 'links',
		plugins: { pageLink: true },
		readonly: true,
		doc: {
			children: [
				{
					id: 'p',
					type: 'paragraph',
					runs: [
						{
							atom: true,
							id: 'a',
							type: 'pageLink',
							data: { id: 'b', title: 'Ma page', href: '/pages/b' }
						},
						{ text: 'interne', marks: { link: '/docs/p' } },
						{ text: 'externe', marks: { link: 'https://example.org/a' } }
					]
				}
			]
		}
	});
	for (const label of ['Ma page', 'interne', 'externe'])
		await page.getByText(label, { exact: true }).click();
	client.setReadonly(false);
	await s.state((state) => !state.doc.readonly);
	await client.request({ name: 'blockMenu.open', blockId: 'p' });
	await client.request({ name: 'blockMenu.activate', id: 'copyLink' });
	expect(actions).toEqual([
		'page /pages/b',
		'internal /docs/p',
		'external https://example.org/a',
		'copy links p'
	]);
	expect(s.pageErrors).toEqual([]);
});

test('a default long press on text preserves native selection and a handle can opt into a short delay', async ({
	page
}) => {
	const phases: string[] = [];
	const s = await mountSurface(page, { events: { onDndEvent: (e) => phases.push(e.phase) } });
	await s.open({ docKey: 'text', doc, plugins: { dnd: { longPressMs: 30 } } });
	const hold = (handle: boolean) =>
		page.evaluate(async (grip) => {
			const node = document.querySelector('[data-edytor-block="q"]')!;
			const el = grip ? node.appendChild(document.createElement('span')) : node;
			if (grip) el.setAttribute('data-edytor-drag-handle', 'q');
			const event = new Event('touchstart', { bubbles: true, cancelable: true });
			Object.defineProperty(event, 'touches', { value: [{ clientX: 20, clientY: 50 }] });
			el.dispatchEvent(event);
			await new Promise((r) => setTimeout(r, 90));
			document.dispatchEvent(new Event('touchend', { bubbles: true, cancelable: true }));
		}, handle);
	await hold(false);
	expect(phases).toEqual([]);
	await s.open({ docKey: 'grip', doc, plugins: { dnd: { longPressMs: 30 } } });
	await hold(true);
	await expect.poll(() => phases).toContain('pickup');
	expect(s.pageErrors).toEqual([]);
});

test('French labels reach core controls, placeholders and accessible names without mutating another view', async ({
	page
}) => {
	const s = await mountSurface(page);
	const body = {
		children: [
			{ id: 'p', type: 'heading', data: { level: 2 } },
			{ id: 't', type: 'todo' },
			{ id: 'z', type: 'toggle', data: { open: true } },
			{ id: 'q', type: 'equation' },
			{ id: 'c', type: 'code' },
			{ id: 'nav', type: 'toc' },
			{ id: 'pg', type: 'page' }
		]
	};
	await s.open({
		docKey: 'fr',
		locale: 'fr',
		labels: { toggleTodo: 'Terminer', heading2: 'Intertitre' },
		doc: body
	});
	await expect(page.getByRole('checkbox', { name: 'Terminer' })).toHaveCount(1);
	await expect(page.getByRole('button', { name: 'Déplier ou replier la liste' })).toHaveCount(1);
	await expect(page.getByRole('combobox', { name: 'Langage du code' })).toHaveCount(1);
	await expect(page.getByRole('button', { name: 'Copier', exact: true })).toHaveCount(1);
	await expect(page.getByRole('navigation', { name: 'Table des matières' })).toHaveCount(1);
	await expect(page.getByText('Ajouter une équation TeX')).toHaveCount(1);
	await expect(page.getByRole('button', { name: /Sans titre/ })).toHaveCount(1);
	await s.client.request(caret('p'));
	await s.client.request({ name: 'focus' });
	await expect(page.locator('[data-placeholder="Intertitre"]')).toHaveCount(1);
	await s.open({ docKey: 'en', doc: body });
	await expect(page.getByRole('checkbox', { name: 'Toggle todo' })).toHaveCount(1);
	expect(s.pageErrors).toEqual([]);
});

test('offline media resolves inline data and never delegates invalid imported paths to the app', async ({
	page
}) => {
	const sources: string[] = [];
	const s = await mountSurface(page, {
		html: withSurfaceCsp(htmlForMode('core'), 'offline'),
		events: {
			mediaResolver: (media) => {
				sources.push(media.src);
				return 'data:application/pdf;base64,JVBERi0=';
			}
		}
	});
	await s.open({
		docKey: 'offline',
		doc: {
			children: [
				{ id: 'f', type: 'file', data: { src: '/files/report.pdf' } },
				{ id: 'bad', type: 'image', data: { src: 'invalid:foo' } },
				{ id: 'outside', type: 'audio', data: { src: '//other.example/test' } },
				{ id: 'bad2', type: 'bookmark', data: { url: 'file:///tmp/test' } }
			]
		}
	});
	await expect(page.locator('[data-edytor-block="f"] a')).toHaveAttribute('href', /^blob:/);
	expect(sources).toEqual(['/files/report.pdf']);
	const policy = await page
		.locator('meta[http-equiv="Content-Security-Policy"]')
		.getAttribute('content');
	expect(policy).toContain("connect-src 'none'");
	expect(policy).not.toContain('https:');
	expect((await s.client.exportDoc('json')).children[0]?.data?.src).toBe('/files/report.pdf');
	expect(s.pageErrors).toEqual([]);
});

test('a custom ticket socket keeps authentication out of the URL and review remains active across renewal', async ({
	page
}) => {
	const html = await custom(
		`
		const appointments=[];
		bootSurface({mode:'full',collab:createCollabFactory({
			backend:{semantics:{roles:{metric:{void:true}}}},
			createSocket:(url,credentials)=>{
				const protocols=['edytor',credentials.token];
				appointments.push({url,protocols});
				return new WebSocket(url,protocols)
			}
		}),extend:{commands:{calls:()=>appointments}}});
	`,
		'full'
	);
	let expire!: () => void;
	const urls: string[] = [];
	await page.routeWebSocket(/^wss:\/\/ticket\.example\//, (ws) => {
		urls.push(ws.url());
		expire = () => void ws.close({ code: 4401, reason: 'renew' });
	});
	const s = await mountSurface(page, {
		html,
		events: { onTokenRequest: async () => ({ url: 'wss://ticket.example/new', token: 'second' }) }
	});
	await s.open({
		docKey: 't',
		plugins: { review: true },
		collab: {
			mode: 'webview',
			room: 'r',
			url: 'wss://ticket.example/old',
			params: { lang: 'fr', token: 'omit' },
			token: 'first'
		}
	});
	await s.state((state) => state.collab.connectionState === 'connected');
	expire();
	await expect.poll(() => urls.length).toBe(2);
	await s.state((state) => state.collab.connectionState === 'connected');
	expect(urls.map((url) => new URL(url).pathname)).toEqual(['/old/r', '/new/r']);
	for (const url of urls) {
		const params = new URL(url).searchParams;
		expect(params.get('lang')).toBe('fr');
		expect(params.has('token')).toBe(false);
		expect(url).not.toMatch(/first|second|omit/);
	}
	expect(await s.client.requestCustom('calls')).toEqual([
		{ url: urls[0], protocols: ['edytor', 'first'] },
		{ url: urls[1], protocols: ['edytor', 'second'] }
	]);
	expect(s.client.getState().review.available).toBe(true);
	expect(s.client.getState().doc.readonly).toBe(true);
	expect(s.pageErrors).toEqual([]);
});

test('a ticket socket that refuses construction stays closed until credentials change', async ({
	page
}) => {
	const html = await custom(
		`
		bootSurface({mode:'full',collab:createCollabFactory({
			createSocket:(url,credentials)=>{
				if(!credentials.token) throw new Error('Ticket required');
				return new WebSocket(url,['edytor',credentials.token]);
			}
		})});
	`,
		'full'
	);
	const urls: string[] = [];
	await page.routeWebSocket('wss://tickets.example/**', (ws) => {
		urls.push(ws.url());
	});
	const surface = await mountSurface(page, { html });
	await surface.open({
		docKey: 't',
		collab: { mode: 'webview', room: 'room', url: 'wss://tickets.example' }
	});
	const state = await surface.state((s) => s.collab.connectionState === 'disconnected');
	expect(state.doc.readonly).toBe(true);
	expect(state.collab.accessConfirmed).toBe('pending');
	expect(urls).toEqual([]);
	const ref = surface.client.session!;
	surface.client.setCredentials({ url: 'wss://tickets.example', token: 'valid' }, ref);
	await surface.state((s) => s.collab.connectionState === 'connected');
	expect(urls).toHaveLength(1);
	expect(urls[0]).not.toContain('valid');
	expect(surface.client.current?.epoch).toBe(ref.epoch);
	expect(surface.pageErrors).toEqual([]);
});

test('async custom commands report truthful committed even with concurrent edits', async ({
	page
}) => {
	const html = await custom(`
		import { pluginKey } from 'edytor/core';
		import { commandResult } from '@edytor/react-native/surface';
		let releaseWrite, releaseNoop, releaseWriterEnd, triggerSetupEdit;
		const seenEditors = new WeakMap();
		const key = pluginKey('rn-test-identity');
		bootSurface({
			mode: 'core',
			extend: {
				plugins: [
					(editor) => {
						key.set(editor, 'plugin-tag-42');
					}
				],
				setup: ({ editor, onCommand }) => {
					seenEditors.set(editor, key.get(editor));
					triggerSetupEdit = () => {
						setTimeout(() => {
							editor.transact((tx) => tx.patch(null, { data: { fromSetupTimer: true } }));
						}, 0);
					};
					onCommand('setupTitle', async (title) => {
						await Promise.resolve();
						const before = editor.doc.version;
						editor.transact((tx) => tx.patch(null, { data: { title } }));
						return commandResult('ok', editor.doc.version !== before);
					});
					onCommand('setupSyncPatch', (title) => {
						editor.transact((tx) => tx.patch(null, { data: { title } }));
						return 'sync-ok';
					});
					onCommand('setupWriteThenWait', async (title) => {
						await Promise.resolve();
						const before = editor.doc.version;
						editor.transact((tx) => tx.patch(null, { data: { title } }));
						const wrote = editor.doc.version !== before;
						await new Promise((r) => (releaseWriterEnd = r));
						return commandResult('wrote-then-waited', wrote);
					});
				},
				commands: {
					writeLater: async (_payload, { editor }) => {
						await new Promise((r) => (releaseWrite = r));
						const before = editor.doc.version;
						editor.transact((tx) => tx.splice('p', 0, 0, 'ok'));
						return commandResult(
							{ weak: seenEditors.get(editor), plugin: key.get(editor) },
							editor.doc.version !== before
						);
					},
					undoLater: async (_payload, { editor }) => {
						await Promise.resolve();
						const before = editor.doc.version;
						const ok = editor.undo();
						return commandResult(ok, editor.doc.version !== before);
					},
					noopLater: async () => {
						await new Promise((r) => (releaseNoop = r));
						return false;
					},
					neverSettles: () => new Promise(() => {}),
					scheduleSetupEdit: () => {
						triggerSetupEdit?.();
						return true;
					},
					release: () => {
						releaseWrite?.();
						releaseNoop?.();
						return true;
					},
					releaseWriter: () => {
						releaseWriterEnd?.();
						return true;
					}
				}
			}
		});
	`);
	const s = await mountSurface(page, {
		html,
		events: {
			onEditBlock: async () => ({ tex: 'E=mc^2' })
		}
	});
	const { client } = s;
	await s.open({
		docKey: 'async-cmd',
		doc: {
			children: [paragraph('p', 'hello'), { id: 'eq', type: 'equation', data: { tex: 'a=b' } }]
		}
	});
	const pWrite = client.execute({ name: 'custom', action: 'writeLater' });
	await client.requestCustom('release');
	expect(await pWrite).toMatchObject({
		result: { weak: 'plugin-tag-42', plugin: 'plugin-tag-42' },
		committed: true
	});

	// Single async setup onCommand + async undo() must both report committed: true.
	const pSetup = await client.execute({
		name: 'custom',
		action: 'setupTitle',
		payload: 'FromSetup'
	});
	expect(pSetup).toMatchObject({ result: 'ok', committed: true });
	expect((await client.getDocumentData()).data.title).toBe('FromSetup');
	const pUndo = await client.execute({ name: 'custom', action: 'undoLater' });
	expect(pUndo).toMatchObject({ result: true, committed: true });

	// Concurrent real DOM typing, keyboard undo, async block.edit, independent setup timer,
	// sync custom command, and overlapping async writer finishing AFTER noopLater:
	// noopLater must NEVER become committed: true.
	const pNoop = client.execute({ name: 'custom', action: 'noopLater' });
	await page.locator('[data-edytor-block="p"] [data-edytor-content]').click();
	await page.keyboard.type('ABC');
	await page.keyboard.press('ControlOrMeta+z');
	expect(await client.execute({ name: 'block.edit', blockId: 'eq' })).toMatchObject({
		committed: true
	});
	await client.requestCustom('scheduleSetupEdit');
	await expect.poll(async () => (await client.getDocumentData()).data.fromSetupTimer).toBe(true);
	expect(
		await client.execute({ name: 'custom', action: 'setupSyncPatch', payload: 'OverlappingSync' })
	).toMatchObject({ result: 'sync-ok', committed: true });
	const pConcurrentWriter = client.execute({
		name: 'custom',
		action: 'setupWriteThenWait',
		payload: 'OverlappingAsync'
	});
	await expect
		.poll(async () => (await client.getDocumentData()).data.title)
		.toBe('OverlappingAsync');
	await client.requestCustom('release');
	expect(await pNoop).toMatchObject({ result: false, committed: false });
	await client.requestCustom('releaseWriter');
	expect(await pConcurrentWriter).toMatchObject({
		result: 'wrote-then-waited',
		committed: true
	});

	// Cancelled never-settling command must not leak state or break subsequent async writers.
	await expect(
		client.execute({ name: 'custom', action: 'neverSettles' }, { timeoutMs: 80 })
	).rejects.toMatchObject({ code: 'timeout' });
	const pAfterCancel = await client.execute({
		name: 'custom',
		action: 'setupTitle',
		payload: 'AfterCancel'
	});
	expect(pAfterCancel).toMatchObject({ result: 'ok', committed: true });
	expect(s.pageErrors).toEqual([]);
});

test('cancelling a + button insert (image or equation) leaves no empty block or undo step', async ({
	page
}) => {
	const s = await mountSurface(page, {
		events: {
			onEditBlock: async () => null
		}
	});
	const { client } = s;
	await s.open({ docKey: 'plus', doc: { children: [paragraph('p', 'Hello')] } });
	await client.request(caret('p', 5));

	// Cancel equation from + menu
	await client.request({ name: 'slash.openInsert', place: 'after' });
	await client.request({ name: 'slash.choose', id: 'equation' });
	expect((await client.exportDoc('json')).children).toHaveLength(1);
	expect(client.getState().doc.canUndo).toBe(false);

	// Cancel image from + menu via beginInsertion
	await client.request({ name: 'slash.openInsert', place: 'after' });
	const handle = await client.beginInsertion('image');
	await handle.cancel();
	expect((await client.exportDoc('json')).children).toHaveLength(1);
	expect(client.getState().doc.canUndo).toBe(false);
	expect(s.pageErrors).toEqual([]);
});

test('timed-out block.edit cancels and ignores a late host reply', async ({ page }) => {
	let finish!: (v: { tex: string }) => void;
	const s = await mountSurface(page, {
		events: {
			timeoutMs: 120,
			onEditBlock: () =>
				new Promise((resolve) => {
					finish = resolve;
				})
		}
	});
	const { client } = s;
	await s.open({
		docKey: 'edit-timeout',
		doc: { children: [{ id: 'eq', type: 'equation', data: { tex: 'A' } }] }
	});
	await expect(client.execute({ name: 'block.edit', blockId: 'eq' })).rejects.toMatchObject({
		code: 'timeout'
	});
	finish({ tex: 'B' });
	await client.getDocumentData();
	expect((await client.exportDoc('json')).children[0]?.data?.tex).toBe('A');
	expect(s.pageErrors).toEqual([]);
});

test('relative bookmarks work with mediaResolver and onLinkPreview errors still commit bookmarks', async ({
	page
}) => {
	let nextUrl = '/files/bookmark';
	const s = await mountSurface(page, {
		events: {
			mediaResolver: ({ src }) => 'https://cdn.example' + src,
			onEditBlock: async () => ({ url: nextUrl }),
			onLinkPreview: async () => {
				throw new Error('network down');
			}
		}
	});
	const { client } = s;
	await s.open({
		docKey: 'bookmarks',
		doc: { children: [paragraph('p', ''), paragraph('q', '')] }
	});
	await client.request(caret('p'));
	await client.request({ name: 'insertText', text: '/bookmark' });
	await client.request({ name: 'slash.choose', id: 'bookmark' });
	await expect
		.poll(async () => (await client.exportDoc('json')).children[0]?.type)
		.toBe('bookmark');
	expect((await client.exportDoc('json')).children[0]?.data?.url).toBe('/files/bookmark');

	nextUrl = 'https://example.test/still-works';
	await client.request(caret('q'));
	await client.request({ name: 'insertText', text: '/bookmark' });
	await client.request({ name: 'slash.choose', id: 'bookmark' });
	await expect
		.poll(async () => (await client.exportDoc('json')).children[1]?.type)
		.toBe('bookmark');
	expect((await client.exportDoc('json')).children[1]?.data?.url).toBe(
		'https://example.test/still-works'
	);
	expect(s.pageErrors).toEqual([]);
});

test('touch double-tap with handleOnly never falls through to mouse drag preview', async ({
	page
}) => {
	const phases: string[] = [];
	const s = await mountSurface(page, { events: { onDndEvent: (e) => phases.push(e.phase) } });
	await s.open({
		docKey: 'touch-dbl',
		doc: { children: [paragraph('p', 'Hello world'), paragraph('q', 'Second')] },
		plugins: { dnd: { handleOnly: true } }
	});
	const hasPreview = await page.evaluate(() => {
		const el = document.querySelector('[data-edytor-block="p"]')!;
		const rect = el.getBoundingClientRect();
		const x = rect.left + 12;
		const y = rect.top + 10;
		const dispatchTouch = (type: string) => {
			const e = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(e, 'touches', {
				value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }]
			});
			el.dispatchEvent(e);
		};
		// First tap
		el.dispatchEvent(
			new PointerEvent('pointerdown', {
				bubbles: true,
				pointerId: 1,
				pointerType: 'touch',
				clientX: x,
				clientY: y
			})
		);
		dispatchTouch('touchstart');
		dispatchTouch('touchend');
		// Second tap (double-tap) + small move
		el.dispatchEvent(
			new PointerEvent('pointerdown', {
				bubbles: true,
				pointerId: 2,
				pointerType: 'touch',
				clientX: x,
				clientY: y
			})
		);
		dispatchTouch('touchstart');
		document.dispatchEvent(
			new PointerEvent('pointermove', {
				bubbles: true,
				pointerId: 2,
				pointerType: 'touch',
				clientX: x + 8,
				clientY: y + 8
			})
		);
		const preview = document.querySelector('.edytor-drag-preview');
		document.dispatchEvent(
			new PointerEvent('pointerup', {
				bubbles: true,
				pointerId: 2,
				pointerType: 'touch',
				clientX: x + 8,
				clientY: y + 8
			})
		);
		dispatchTouch('touchend');
		return preview !== null;
	});
	expect(hasPreview).toBe(false);
	expect(phases).toEqual([]);
	expect(s.pageErrors).toEqual([]);
});

test('localized controls stay active when a host plugin overrides a block type', async ({
	page
}) => {
	const html = await custom(`
		import { richTextPlugin } from 'edytor/core';
		bootSurface({
			mode: 'core',
			extend: {
				plugins: [richTextPlugin()]
			}
		});
	`);
	const s = await mountSurface(page, { html });
	await s.open({
		docKey: 'loc-order',
		locale: 'fr',
		labels: { heading2: 'Sous-titre personnalisé' },
		doc: { children: [{ id: 'h', type: 'heading', data: { level: 2 } }] }
	});
	await s.client.request(caret('h'));
	await s.client.request({ name: 'focus' });
	await expect(page.locator('[data-placeholder="Sous-titre personnalisé"]')).toHaveCount(1);
	expect(s.pageErrors).toEqual([]);
});
