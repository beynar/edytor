// Run from the repository root with node bench/reliability-storage.mjs.
// Use a real same-origin database in two pages, without a network or a room.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium, firefox, webkit } from '@playwright/test';
import { build } from 'vite';

const entry = resolve('src/lib/crdt/persistence-probe.js');
const result = await build({
	configFile: false,
	logLevel: 'error',
	plugins: [
		{
			name: 'persistence-probe',
			resolveId(id) {
				if (id === entry) return id;
			},
			load(id) {
				if (id === entry)
					return `export {createCrdtBackend} from './v9/backend.ts';
						export {createEditor} from '../core/editor.ts';
						export {createView} from '../view/view.ts';
						export {Doc} from './vendor/yjs/src/index.js';
						export * as engine from './vendor/yjs/src/index.js';
						export {bindIndexeddbProvider} from './providers/indexeddb.ts';`;
			}
		}
	],
	build: { write: false, lib: { entry, name: 'Probe', formats: ['iife'] } }
});
const code = (Array.isArray(result) ? result[0] : result).output[0].code;
for (const engine of [chromium, firefox, webkit]) {
	const browser = await engine.launch();
	try {
		const ctx = await browser.newContext();
		const url = 'http://localhost/probe';
		await ctx.route(url, (route) =>
			route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Storage</title>' })
		);
		const tab = async () => {
			const page = await ctx.newPage();
			await page.goto(url);
			await page.addScriptTag({ content: code });
			await page.evaluate(() => {
				const { Doc, engine, bindIndexeddbProvider } = window.Probe;
				const { IndexeddbPersistence } = bindIndexeddbProvider(engine);
				window.openDocument = async () => {
					const doc = new Doc();
					const store = new IndexeddbPersistence('probe', doc, { disableBc: true });
					const content = doc.get('content');
					window.errors = [];
					store.on('message-error', (error) => window.errors.push(error.name));
					window.write = (key, value) => doc.transact(() => content.setAttr(key, value));
					window.read = () => ['a', 'b', 'c'].map((key) => content.getAttr(key));
					window.closeDocument = async () => {
						await store.destroy();
						doc.destroy();
					};
					await store.whenSynced;
				};
			});
			return page;
		};
		const [a, b] = await Promise.all([tab(), tab()]);
		await Promise.all([a, b].map((p) => p.evaluate(() => window.openDocument())));
		await Promise.all(
			[a, b].map((p, i) =>
				p.evaluate(
					async (key) => {
						window.write(key, key.toUpperCase());
						await window.closeDocument();
					},
					i ? 'b' : 'a'
				)
			)
		);
		await a.evaluate(async () => {
			const add = IDBObjectStore.prototype.add;
			IDBObjectStore.prototype.add = function (...args) {
				IDBObjectStore.prototype.add = add;
				const req = add.apply(this, args);
				req.addEventListener('success', () => this.transaction.abort());
				return req;
			};
			await window.openDocument();
		});
		await a.waitForFunction(() => window.errors.length === 1, undefined, { timeout: 5000 });
		assert.deepEqual(await a.evaluate(() => window.read().slice(0, 2)), ['A', 'B']);
		await a.evaluate(async () => {
			window.write('c', 'C');
			await window.closeDocument();
		});
		await a.close();
		await b.evaluate(() => window.openDocument());
		assert.deepEqual(await b.evaluate(() => window.read()), ['A', 'B', 'C']);
		// Two queued deltas after a rejected add must not depend on a
		// missing clock. Close immediately, before the queued writes settle.
		await b.evaluate(async () => {
			const add = IDBObjectStore.prototype.add;
			IDBObjectStore.prototype.add = function () {
				IDBObjectStore.prototype.add = add;
				throw new DOMException('Injected quota failure', 'QuotaExceededError');
			};
			window.write('a', '1');
			window.write('b', '2');
			window.write('c', '3');
			await window.closeDocument();
		});
		assert.deepEqual(await b.evaluate(() => window.errors), ['QuotaExceededError']);
		const reopened = await tab();
		await reopened.evaluate(() => window.openDocument());
		assert.deepEqual(await reopened.evaluate(() => window.read()), ['1', '2', '3']);
		await reopened.evaluate(() => window.closeDocument());
		console.log(
			engine.name(),
			browser.version(),
			'two tabs, aborted startup, simulated quota and reopen passed'
		);
		// Interrupt after a committed IndexedDB write, without compositionend or
		// provider teardown. A renderer crash is available only through CDP.
		const origin = await tab();
		await origin.evaluate(async () => {
			const { createCrdtBackend, createEditor, createView, engine, bindIndexeddbProvider } =
				window.Probe;
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
			});
			const { IndexeddbPersistence } = bindIndexeddbProvider(engine);
			const store = new IndexeddbPersistence('composition', backend.ydoc, { disableBc: true });
			await store.whenSynced;
			const editor = createEditor({ backend });
			const host = document.body.appendChild(document.createElement('div'));
			const view = createView(editor, host);
			view.focus();
			editor.setSelection({
				kind: 'range',
				anchor: { block: 'p', offset: 2 },
				focus: { block: 'p', offset: 1 }
			});
			window.ime = { host, view, backend, store, started: false, ended: false };
			host.addEventListener('compositionstart', () => (window.ime.started = true));
			host.addEventListener('compositionend', () => (window.ime.ended = true));
		});
		const cdp = engine === chromium ? await ctx.newCDPSession(origin) : null;
		if (cdp) {
			await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
		} else {
			await origin.evaluate(() => {
				const { host, view } = window.ime;
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				const event = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
				host.dispatchEvent(new InputEvent('beforeinput', event));
				view.renderer.contentOf('p').textContent = 'aにc';
				host.dispatchEvent(new InputEvent('input', event));
			});
		}
		assert.deepEqual(
			await origin.evaluate(async () => {
				const { store, backend } = window.ime;
				// A read on the same stores waits for the earlier write transactions.
				await new Promise((resolve, reject) => {
					const tx = store.db.transaction(Array.from(store.db.objectStoreNames));
					tx.oncomplete = resolve;
					tx.onabort = () => reject(tx.error);
				});
				return [window.ime.started, window.ime.ended, backend.textOf('p')];
			}),
			[true, false, 'aにc']
		);
		if (cdp) {
			const crashed = origin.waitForEvent('crash', { timeout: 10000 });
			void cdp.send('Page.crash').catch(() => {});
			await crashed;
		}
		await origin.close();
		const recovered = await tab();
		assert.deepEqual(
			await recovered.evaluate(async () => {
				const { createCrdtBackend, engine, bindIndexeddbProvider } = window.Probe;
				const { IndexeddbPersistence } = bindIndexeddbProvider(engine);
				const backend = createCrdtBackend();
				const store = new IndexeddbPersistence('composition', backend.ydoc, { disableBc: true });
				await store.whenSynced;
				const state = [backend.textOf('p'), backend.canUndo()];
				await store.destroy();
				backend.destroy();
				return state;
			}),
			['aにc', false]
		);
		console.log(
			engine.name(),
			cdp ? 'CDP composition and renderer crash' : 'synthetic composition and tab close',
			'reopen passed'
		);
	} finally {
		await browser.close();
	}
}
