// @vitest-environment jsdom
import { describe, expect, test, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import {
	applyRoomAccess,
	connectSync,
	createCrdtBackend,
	createMemoryCommentsClient,
	type CommentsClient,
	type RoomAccess
} from '../../lib/collab-entry.js';
import {
	blocksSelection,
	caret,
	commentsPlugin,
	createCommentsController,
	createEditor,
	deleteBackward,
	deleteBlocks,
	insertBlocks,
	insertText,
	markdownShortcutsPlugin,
	moveBlocks,
	pasteDataTransfer,
	point,
	rangeSelection,
	richTextPlugin,
	selectAll,
	splitBlock,
	toggleMark,
	type Editor,
	type JsonDoc,
	type Plugin
} from '../../lib/core-entry.js';
import { moveTextRange } from '../../lib/commands/clipboard.js';
import { ACTOR_PREFIX } from '../../lib/crdt/attribution/attribution.js';
import type { EngineDoc } from '../../lib/crdt/engine-api.js';
import { ATTRIBUTION_ROOT } from '../../lib/crdt/schema.js';
import type { CommentSnapshot } from '../../lib/crdt/protocols/comments.js';
import type { CommentFeed } from '../../lib/collaboration/comments/client.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';
import CollaborativeEdytor from '../../lib/svelte/CollaborativeEdytor.svelte';
import Edytor from '../../lib/svelte/Edytor.svelte';
import EdytorChrome from '../../../registry/edytor/chrome/EdytorChrome.svelte';

const flush = async () => {
	flushSync();
	await tick();
	flushSync();
};

const makeMockSync = (initial: RoomAccess) => {
	let cur = initial;
	const listeners = new Set<(a: RoomAccess) => void>();
	return {
		get access() {
			return cur;
		},
		onAccess(fn: (a: RoomAccess) => void) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		emit(next: RoomAccess) {
			cur = next;
			for (const fn of [...listeners]) fn(next);
		}
	};
};

const fakeDataTransfer = (plain: string, html = ''): DataTransfer =>
	({
		files: [] as unknown as FileList,
		getData: (type: string) => (type === 'text/plain' ? plain : type === 'text/html' ? html : '')
	}) as unknown as DataTransfer;

const syncTwo = (
	a: ReturnType<typeof createCrdtBackend>,
	b: ReturnType<typeof createCrdtBackend>
) => {
	const uA = a.encodeState();
	const uB = b.encodeState();
	a.applyUpdate(uB, 'remote');
	b.applyUpdate(uA, 'remote');
};

describe('v9.4 Opus Round-1 regressions (P0-1 through P2)', () => {
	test('P0-1: same author in two live tabs converges after concurrent self-reject + typing', () => {
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
		};
		const adaUser = { id: 'ada', name: 'Ada', color: '#2563eb' };

		const b1 = createCrdtBackend({ initial });
		const b2 = createCrdtBackend();
		b2.applyUpdate(b1.encodeState(), 'remote');

		const ed1 = createEditor({
			backend: b1,
			plugins: [richTextPlugin(), reviewPlugin({ backend: b1, user: adaUser, mode: 'suggest' })]
		});
		const ed2 = createEditor({
			backend: b2,
			plugins: [richTextPlugin(), reviewPlugin({ backend: b2, user: adaUser, mode: 'suggest' })]
		});
		const rev1 = getReviewController(ed1)!;
		const rev2 = getReviewController(ed2)!;

		// Tab 1 suggests 'AAA', Tab 2 suggests 'BBB', then sync both ways.
		ed1.setSelection(caret('p1', 11));
		expect(insertText(ed1, 'AAA')).toBe(true);
		b1.stopCapturing();

		ed2.setSelection(caret('p1', 11));
		expect(insertText(ed2, 'BBB')).toBe(true);
		b2.stopCapturing();

		syncTwo(b1, b2);
		expect(ed1.doc.toJSON()).toEqual(ed2.doc.toJSON());

		// Tab 1 rejects 'AAA' while Tab 2 concurrently types 'CCC'.
		const aaaItem = rev1.list().find((it) => it.content === 'AAA');
		expect(aaaItem).toBeTruthy();
		expect(rev1.reject(aaaItem!.id)).toBe(true);

		ed2.setSelection(caret('p1', ed2.doc.lengthOf('p1')));
		expect(insertText(ed2, 'CCC')).toBe(true);
		b2.stopCapturing();

		// Full sync both ways -> identical convergence to 'hello worldBBBCCC' with 0 pending changes on 'AAA'.
		syncTwo(b1, b2);
		syncTwo(b1, b2);

		expect(ed1.doc.textOf('p1')).toBe('hello worldBBBCCC');
		expect(ed2.doc.textOf('p1')).toBe('hello worldBBBCCC');
		expect(ed1.doc.toJSON()).toEqual(ed2.doc.toJSON());
		expect(rev1.baseJSON()).toEqual(rev2.baseJSON());
		expect(rev1.baseJSON().children[0]?.runs).toEqual([{ text: 'hello world' }]);
		expect(rev1.changes().some((c) => c.text.includes('AAA'))).toBe(false);
		expect(rev2.changes().some((c) => c.text.includes('AAA'))).toBe(false);
		expect(rev1.list().map((i) => ({ id: i.id, content: i.content }))).toEqual(
			rev2.list().map((i) => ({ id: i.id, content: i.content }))
		);

		ed1.destroy();
		ed2.destroy();
		b1.destroy();
		b2.destroy();
	});

	test('P1-1a: portsOf proxy safety, optional backend, and Svelte 5 $state proxy bind:editor', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			// 1. Direct Proxy around Editor + optional `backend` on reviewPlugin
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
			});
			const editor = createEditor({
				backend,
				plugins: [richTextPlugin(), reviewPlugin({ user: { id: 'sam', name: 'Sam' } })]
			});
			const proxied = new Proxy(editor, {});
			const review = getReviewController(editor);
			expect(review).toBeTruthy();
			expect(getReviewController(proxied)).toBe(review);

			const sync = makeMockSync('suggest');
			const off = applyRoomAccess(proxied, sync);
			expect(proxied.readonly).toBe(false);
			expect(editor.readonly).toBe(false);
			expect(review!.mode).toBe('suggest');
			expect(warnSpy).not.toHaveBeenCalled();

			off();
			editor.destroy();
			backend.destroy();

			// 2. Svelte 5 <CollaborativeEdytor> with Proxy-wrapped bind:editor (simulating $state proxy) + optional backend
			const container = document.createElement('div');
			document.body.appendChild(container);
			let boundProxied: Editor | undefined;
			let rawEditor: Editor | undefined;
			const captureRaw: Plugin = (ed) => {
				rawEditor = ed;
				return {};
			};

			const app = mount(CollaborativeEdytor, {
				target: container,
				props: {
					room: 'p1-1a-proxy-bind',
					offline: false,
					initialAccess: 'suggest',
					initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'collab' }] }] },
					plugins: [
						richTextPlugin(),
						reviewPlugin({ user: { id: 'sam', name: 'Sam' } }),
						captureRaw
					],
					get editor() {
						return boundProxied;
					},
					set editor(v: Editor | undefined) {
						boundProxied = v ? new Proxy(v, {}) : undefined;
					}
				}
			});
			await flush();

			expect(rawEditor).toBeTruthy();
			expect(boundProxied).toBeTruthy();
			const collabReview = getReviewController(boundProxied!);
			expect(collabReview).toBeTruthy();
			expect(collabReview).toBe(getReviewController(rawEditor!));
			expect(boundProxied!.readonly).toBe(false);
			expect(collabReview!.mode).toBe('suggest');
			expect(warnSpy).not.toHaveBeenCalled();

			void unmount(app);
			container.remove();
		} finally {
			warnSpy.mockRestore();
		}
	});

	test('P1-1b: applyRoomAccess preserves mode: "suggest" under "write" and readonly toggles; only suggest -> write restores "edit"', () => {
		const backend = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'draft' }] }] }
		});
		const editor = createEditor({
			backend,
			plugins: [
				richTextPlugin(),
				reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
			]
		});
		const review = getReviewController(editor)!;
		const sync = makeMockSync('write');

		let off = applyRoomAccess(editor, sync);
		expect(editor.readonly).toBe(false);
		expect(review.mode).toBe('suggest');

		// Toggling readonly: true -> false under 'write' preserves user-selected 'suggest' mode
		off();
		off = applyRoomAccess(editor, sync, { readonly: true });
		expect(editor.readonly).toBe(true);
		expect(review.mode).toBe('suggest');

		off();
		off = applyRoomAccess(editor, sync, { readonly: false });
		expect(editor.readonly).toBe(false);
		expect(review.mode).toBe('suggest');

		// Transitioning suggest -> write restores 'edit'
		sync.emit('suggest');
		expect(review.mode).toBe('suggest');
		expect(editor.readonly).toBe(false);

		sync.emit('write');
		expect(review.mode).toBe('edit');
		expect(editor.readonly).toBe(false);

		off();
		editor.destroy();
		backend.destroy();
	});

	test('P1-3: suggest-only access blocks accept/reject-others and SuggestionBar hides unauthorized buttons', async () => {
		const container = document.createElement('div');
		document.body.appendChild(container);

		const adaBackend = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared text' }] }] }
		});
		const adaEditor = createEditor({
			backend: adaBackend,
			plugins: [
				richTextPlugin(),
				reviewPlugin({
					backend: adaBackend,
					user: { id: 'ada', name: 'Ada', color: '#2563eb' },
					mode: 'suggest'
				})
			]
		});
		const adaReview = getReviewController(adaEditor)!;

		const samBackend = createCrdtBackend();
		samBackend.applyUpdate(adaBackend.encodeState(), 'remote');

		let samEditor!: Editor;
		const captureSam: Plugin = (ed) => {
			samEditor = ed;
			return {};
		};
		const samApp = mount(Edytor, {
			target: container,
			props: {
				backend: samBackend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({
						backend: samBackend,
						user: { id: 'sam', name: 'Sam', color: '#16a34a' },
						mode: 'suggest'
					}),
					captureSam
				]
			}
		});
		await flush();

		const host = container.querySelector('[data-edytor]') as HTMLElement;
		const samReview = getReviewController(samEditor)!;
		const samSync = makeMockSync('suggest');
		const offSam = applyRoomAccess(samEditor, samSync);

		// Ada proposes 'Ada: ' at start; Sam proposes ' (Sam)' at end
		const adaId = adaReview.newSuggestion({ label: 'ada-change' });
		adaEditor.setSelection(caret('p1', 0));
		expect(insertText(adaEditor, 'Ada: ')).toBe(true);
		adaBackend.stopCapturing();

		const samId = samReview.newSuggestion({ label: 'sam-change' });
		samEditor.setSelection(caret('p1', samEditor.doc.lengthOf('p1')));
		expect(insertText(samEditor, ' (Sam)')).toBe(true);
		samBackend.stopCapturing();

		syncTwo(adaBackend, samBackend);
		await flush();

		const chromeApp = mount(EdytorChrome, {
			target: container,
			props: {
				editor: samEditor,
				host,
				suggestions: samReview
			}
		});
		await flush();

		// Programmatic guards under access: 'suggest'
		expect(samReview.canAccept()).toBe(false);
		expect(samReview.canAccept(adaId)).toBe(false);
		expect(samReview.canAccept(samId)).toBe(false);
		expect(samReview.canReject(samId)).toBe(true);
		expect(samReview.canReject(adaId)).toBe(false);

		const snapDoc = JSON.stringify(samEditor.doc.toJSON());
		const snapCount = samReview.changes().length;
		expect(samReview.accept(adaId)).toBe(false);
		expect(samReview.accept(samId)).toBe(false);
		expect(samReview.acceptAll()).toBe(false);
		expect(samReview.reject(adaId)).toBe(false);
		expect(JSON.stringify(samEditor.doc.toJSON())).toBe(snapDoc);
		expect(samReview.changes()).toHaveLength(snapCount);

		// DOM checks: SuggestionBar never renders Accept; Reject renders ONLY on Sam's own bar
		expect(container.querySelectorAll('[data-edytor-suggestion-accept]')).toHaveLength(0);
		const bars = [...container.querySelectorAll<HTMLElement>('[data-suggestion-bar]')];
		expect(bars).toHaveLength(2);
		const adaBar = bars.find((b) =>
			(b.querySelector('[data-edytor-suggestion-label]')?.textContent ?? '').includes('Ada')
		);
		const samBar = bars.find((b) =>
			(b.querySelector('[data-edytor-suggestion-label]')?.textContent ?? '').includes('Sam')
		);
		expect(adaBar).toBeTruthy();
		expect(samBar).toBeTruthy();
		expect(adaBar!.querySelector('[data-edytor-suggestion-accept]')).toBeNull();
		expect(adaBar!.querySelector('[data-edytor-suggestion-reject]')).toBeNull();
		expect(adaBar!.querySelector('[data-edytor-suggestion-pending]')).toBeTruthy();

		expect(samBar!.querySelector('[data-edytor-suggestion-accept]')).toBeNull();
		const samRejectBtn = samBar!.querySelector<HTMLButtonElement>(
			'[data-edytor-suggestion-reject]'
		);
		expect(samRejectBtn).toBeTruthy();

		// Clicking Sam's Reject button rejects Sam's suggestion while leaving Ada's untouched
		samRejectBtn!.click();
		await flush();
		expect(samReview.list().map((i) => i.id)).toEqual([adaId]);

		offSam();
		void unmount(chromeApp);
		void unmount(samApp);
		adaEditor.destroy();
		samBackend.destroy();
		adaBackend.destroy();
		container.remove();
	});

	test('P1-4: multi-line paste and mixed splice+format in one tx preserve exact order and marks', () => {
		// 1. Multi-line paste: 'one\ntwo\nthree' at end of 'hello'
		const b1 = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
		});
		const ed1 = createEditor({
			backend: b1,
			plugins: [
				richTextPlugin(),
				reviewPlugin({ backend: b1, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
			]
		});
		const rev1 = getReviewController(ed1)!;

		ed1.setSelection(caret('p1', 5));
		expect(pasteDataTransfer(ed1, fakeDataTransfer('one\ntwo\nthree'))).toBe(true);
		expect(
			rev1
				.baseJSON()
				.children.map((c) => (c.runs ?? []).map((r) => ('text' in r ? r.text : '')).join(''))
		).toEqual(['hello']);

		expect(rev1.acceptAll()).toBe(true);
		expect(ed1.doc.order().map((id) => ed1.doc.textOf(id))).toEqual(['helloone', 'two', 'three']);

		ed1.destroy();
		b1.destroy();

		// 2. Mixed splice + format in one transaction
		const b2 = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
		});
		const ed2 = createEditor({
			backend: b2,
			plugins: [
				richTextPlugin(),
				reviewPlugin({ backend: b2, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
			]
		});
		const rev2 = getReviewController(ed2)!;

		const ok = ed2.transact((tx) => {
			tx.splice('p1', 5, 0, ' world');
			tx.format('p1', 6, 5, { bold: true });
			return true;
		});
		expect(ok).toBe(true);
		expect(rev2.changes().some((c) => c.kind === 'insert' && c.text === ' world')).toBe(true);
		expect(
			rev2
				.changes()
				.some((c) => c.kind === 'format' && c.text === 'world' && c.marks?.bold === true)
		).toBe(true);
		expect(rev2.baseJSON().children[0]?.runs).toEqual([{ text: 'hello' }]);

		expect(rev2.acceptAll()).toBe(true);
		expect(ed2.doc.toJSON().children[0]?.runs).toEqual([
			{ text: 'hello ' },
			{ text: 'world', marks: { bold: true } }
		]);

		ed2.destroy();
		b2.destroy();
	});

	test('P1-5: common edits in suggest mode succeed as proposals, markdown shortcuts guard existing blocks, and refused move invokes onRefuse', () => {
		const refused: { reason: string; opCount: number }[] = [];
		const backend = createCrdtBackend({
			initial: {
				children: [
					{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [{ text: 'Hello World' }] },
					{ id: 't1', type: 'todo', data: { checked: true }, runs: [{ text: 'Finish task' }] },
					{ id: 'c1', type: 'paragraph', data: { color: 'blue' }, runs: [{ text: 'Blue line' }] },
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'Gamma delta' }] },
					{ id: 'p3', type: 'paragraph', runs: [{ text: 'Third' }] },
					{ id: 'p4', type: 'paragraph', runs: [{ text: '' }] }
				]
			}
		});
		const editor = createEditor({
			backend,
			plugins: [
				richTextPlugin(),
				markdownShortcutsPlugin(),
				reviewPlugin({
					backend,
					user: { id: 'ada', name: 'Ada' },
					mode: 'suggest',
					onRefuse: (reason, ops) => refused.push({ reason, opCount: ops.length })
				})
			]
		});
		const review = getReviewController(editor)!;

		// 1. Enter mid-heading (splitBlock + reset new block to paragraph) -> succeeds as proposal
		editor.setSelection(caret('h1', 5));
		expect(
			editor.transact((tx) => {
				const newId = tx.split('h1', 5, 'heading');
				tx.patch(newId, { type: 'paragraph', data: { level: undefined } });
				tx.select(caret(newId, 0));
				return true;
			})
		).toBe(true);
		const afterH1 = editor.doc.order()[editor.doc.indexOf('h1') + 1]!;
		expect(editor.doc.block(afterH1)?.type).toBe('paragraph');
		expect(editor.doc.textOf(afterH1)).toBe(' World');
		expect(review.changesIn(afterH1).some((c) => c.kind === 'split')).toBe(true);

		// 2. Enter in a checked todo -> new todo has checked: false
		editor.setSelection(caret('t1', 6));
		expect(splitBlock(editor)).toBe(true);
		const afterT1 = editor.doc.order()[editor.doc.indexOf('t1') + 1]!;
		expect(editor.doc.block(afterT1)?.type).toBe('todo');
		expect(editor.doc.block(afterT1)?.data?.checked).toBe(false);

		// 3. Enter in a colored paragraph -> succeeds as proposal preserving color
		editor.setSelection(caret('c1', 4));
		expect(splitBlock(editor)).toBe(true);
		const afterC1 = editor.doc.order()[editor.doc.indexOf('c1') + 1]!;
		expect(editor.doc.block(afterC1)?.type).toBe('paragraph');
		expect(editor.doc.block(afterC1)?.data?.color).toBe('blue');

		// 4. Paste a markdown list ('- one\n- two') -> succeeds as proposal
		editor.setSelection(caret('p4', 0));
		expect(pasteDataTransfer(editor, fakeDataTransfer('- one\n- two'))).toBe(true);
		const bullets = editor.doc
			.order()
			.map((id) => editor.doc.block(id)!)
			.filter((b) => b.type === 'bullet');
		expect(bullets.map((b) => editor.doc.textOf(b.id))).toEqual(['one', 'two']);

		// 5. Typing '- ', '# ', '> ' at start of existing paragraphs -> space NOT swallowed, stays 'paragraph'
		for (const [bid, prefix] of [
			['p1', '-'],
			['p2', '#'],
			['p3', '>']
		] as const) {
			editor.setSelection(caret(bid, 0));
			expect(insertText(editor, prefix)).toBe(true);
			expect(insertText(editor, ' ')).toBe(true);
			expect(editor.doc.block(bid)?.type).toBe('paragraph');
			expect(editor.doc.textOf(bid).startsWith(`${prefix} `)).toBe(true);
		}

		// On author's OWN pending paragraph, typing '- ' DOES convert to 'bullet'!
		const ownIds = insertBlocks(editor, null, editor.doc.children(null).length, [
			{ type: 'paragraph' }
		]);
		expect(ownIds).toHaveLength(1);
		const ownId = ownIds[0]!;
		editor.setSelection(caret(ownId, 0));
		expect(insertText(editor, '-')).toBe(true);
		expect(insertText(editor, ' ')).toBe(true);
		expect(editor.doc.block(ownId)?.type).toBe('bullet');

		// 6. Refused move invokes onRefuse callback!
		expect(moveBlocks(editor, ['p2'], null, 0)).toBe(false);
		expect(refused).toContainEqual({ reason: 'move', opCount: 1 });

		editor.destroy();
		backend.destroy();
	});

	test('P1-5 (range deletes): cross-block range delete, cross-block type-over, and select-all + delete succeed as proposals', () => {
		const initial: JsonDoc = {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'First paragraph' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second paragraph' }] }
			]
		};

		// 1. Cross-block range delete
		{
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;
			editor.setSelection(rangeSelection(point('p1', 6), point('p2', 7)));
			expect(deleteBackward(editor)).toBe(true);
			expect(review.changes().some((c) => c.kind === 'delete')).toBe(true);
			expect(review.baseJSON().children.map((c) => c.runs)).toEqual(
				initial.children.map((c) => c.runs)
			);
			expect(review.rejectAll()).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('First paragraph');
			expect(editor.doc.textOf('p2')).toBe('Second paragraph');
			editor.destroy();
			backend.destroy();
		}

		// 2. Cross-block type-over
		{
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;
			editor.setSelection(rangeSelection(point('p1', 6), point('p2', 7)));
			expect(insertText(editor, 'REPLACED')).toBe(true);
			expect(review.changes().some((c) => c.kind === 'insert' && c.text === 'REPLACED')).toBe(true);
			expect(review.changes().some((c) => c.kind === 'delete')).toBe(true);
			expect(review.rejectAll()).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('First paragraph');
			expect(editor.doc.textOf('p2')).toBe('Second paragraph');
			editor.destroy();
			backend.destroy();
		}

		// 3. Select-all + delete
		{
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;
			editor.setSelection(caret('p1', 0));
			selectAll(editor);
			expect(deleteBackward(editor)).toBe(true);
			expect(review.changes().length).toBeGreaterThan(0);
			expect(review.rejectAll()).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('First paragraph');
			expect(editor.doc.textOf('p2')).toBe('Second paragraph');
			editor.destroy();
			backend.destroy();
		}
	});

	test('P1-6: CSS injection via malicious remote author.color is sanitized out of rendered decorations', async () => {
		const evilColor =
			'red;position:fixed;inset:0;z-index:99999;background:url(https://evil.test/x)';

		const attackerBackend = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
		});
		const attackerEditor = createEditor({
			backend: attackerBackend,
			plugins: [
				richTextPlugin(),
				reviewPlugin({
					backend: attackerBackend,
					user: { id: 'mallory', name: 'Mallory' },
					mode: 'suggest'
				})
			]
		});

		// Attacker proposes text, then forges raw ATTRIBUTION_ROOT profile with CSS injection payload
		attackerEditor.setSelection(caret('p1', 5));
		expect(insertText(attackerEditor, ' world')).toBe(true);
		const attackerDoc = attackerBackend.ydoc as unknown as EngineDoc;
		attackerDoc.transact(() => {
			attackerDoc.get(ATTRIBUTION_ROOT).setAttr(ACTOR_PREFIX + 'mallory', {
				name: 'Mallory',
				color: evilColor
			});
		});

		// Victim receives the update and mounts <Edytor> in DOM
		const victimBackend = createCrdtBackend();
		victimBackend.applyUpdate(attackerBackend.encodeState(), 'remote');

		const container = document.createElement('div');
		document.body.appendChild(container);
		let victimEditor!: Editor;
		const captureVictim: Plugin = (ed) => {
			victimEditor = ed;
			return {};
		};
		const app = mount(Edytor, {
			target: container,
			props: {
				backend: victimBackend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({
						backend: victimBackend,
						user: { id: 'ada', name: 'Ada', color: '#2563eb' },
						mode: 'edit'
					}),
					captureVictim
				]
			}
		});
		await flush();

		const victimReview = getReviewController(victimEditor)!;
		expect(victimReview.changes()).toHaveLength(1);
		expect(victimReview.changes()[0]?.author?.color).toBeUndefined();

		const host = container.querySelector('[data-edytor]') as HTMLElement;
		const deco = host.querySelector<HTMLElement>('.v9-review-insert');
		expect(deco).toBeTruthy();
		const rawStyle = deco!.getAttribute('style') ?? '';
		expect(rawStyle).not.toContain('position:fixed');
		expect(rawStyle).not.toContain('url(');
		expect(rawStyle).not.toContain('evil.test');

		void unmount(app);
		attackerEditor.destroy();
		attackerBackend.destroy();
		victimBackend.destroy();
		container.remove();
	});

	test('P1-7: split inside format suggestion slices across both blocks (accept & reject) and repeated toggleMark toggles off cleanly', () => {
		const makeSplitPair = () => {
			const bAda = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '0123456789' }] }] }
			});
			const bBob = createCrdtBackend();
			bBob.applyUpdate(bAda.encodeState(), 'remote');

			const edAda = createEditor({
				backend: bAda,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend: bAda, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const edBob = createEditor({
				backend: bBob,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend: bBob, user: { id: 'bob', name: 'Bob' }, mode: 'edit' })
				]
			});
			const revAda = getReviewController(edAda)!;
			const revBob = getReviewController(edBob)!;

			// Ada suggests bold on [3, 8) ('34567'), Bob splits at 5 ('01234' | '56789'), sync
			edAda.setSelection(rangeSelection(point('p1', 3), point('p1', 8)));
			expect(toggleMark(edAda, 'bold')).toBe(true);

			edBob.setSelection(caret('p1', 5));
			expect(splitBlock(edBob)).toBe(true);

			syncTwo(bAda, bBob);
			return { bAda, bBob, edAda, edBob, revAda, revBob };
		};

		// 1a. Reject all leaves 0 pending changes and toJSON() matches baseJSON()
		{
			const { bAda, bBob, edAda, edBob, revAda, revBob } = makeSplitPair();
			const fmtChanges = revAda.changes().filter((c) => c.kind === 'format');
			expect(fmtChanges).toHaveLength(2);
			expect(fmtChanges.map((c) => c.text)).toEqual(['34', '567']);
			expect(new Set(fmtChanges.map((c) => c.block)).size).toBe(2);

			expect(revAda.rejectAll()).toBe(true);
			syncTwo(bAda, bBob);

			expect(revAda.changes()).toEqual([]);
			expect(revBob.changes()).toEqual([]);
			expect(edAda.doc.toJSON()).toEqual(revAda.baseJSON());
			expect(edBob.doc.toJSON()).toEqual(edAda.doc.toJSON());

			edAda.destroy();
			edBob.destroy();
			bAda.destroy();
			bBob.destroy();
		}

		// 1b. Accept all applies bold to BOTH halves!
		{
			const { bAda, bBob, edAda, edBob, revAda, revBob } = makeSplitPair();
			expect(revAda.acceptAll()).toBe(true);
			syncTwo(bAda, bBob);

			expect(revAda.changes()).toEqual([]);
			expect(revBob.changes()).toEqual([]);
			expect(edAda.doc.toJSON()).toEqual(edBob.doc.toJSON());
			expect(edAda.doc.toJSON().children).toHaveLength(2);
			expect(edAda.doc.toJSON().children[0]?.runs).toEqual([
				{ text: '012' },
				{ text: '34', marks: { bold: true } }
			]);
			expect(edAda.doc.toJSON().children[1]?.runs).toEqual([
				{ text: '567', marks: { bold: true } },
				{ text: '89' }
			]);

			edAda.destroy();
			edBob.destroy();
			bAda.destroy();
			bBob.destroy();
		}

		// 2. Repeated toggleMark(editor, 'bold') on same range twice in suggest mode toggles off cleanly
		{
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }] }
			});
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;

			editor.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
			expect(toggleMark(editor, 'bold')).toBe(true);
			expect(review.changes().filter((c) => c.kind === 'format')).toHaveLength(1);

			expect(toggleMark(editor, 'bold')).toBe(true);
			expect(review.changes().filter((c) => c.kind === 'format')).toHaveLength(0);

			editor.destroy();
			backend.destroy();
		}
	});

	test('P2s: connectSync initialAccess fail-closed, late createCommentsController inherits access, and list() merges without wiping newer change', async () => {
		// 1. connectSync(..., { initialAccess: 'read' }) fails closed immediately before join
		{
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'secret' }] }] }
			});
			const sync = connectSync(backend, {
				room: 'p2-fail-closed',
				offline: false,
				initialAccess: 'read'
			});
			expect(sync.access).toBe('read');
			sync.destroy();
			backend.destroy();
		}

		// 2. Late createCommentsController mounted AFTER applyRoomAccess inherits roomAccess ('comment' AND 'read')
		{
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }] }
			});
			const editor = createEditor({
				backend,
				plugins: [richTextPlugin(), commentsPlugin()]
			});
			const sync = makeMockSync('comment');
			const off = applyRoomAccess(editor, sync);
			expect(editor.readonly).toBe(true);

			// Mount comments controller AFTER applyRoomAccess already set 'comment'
			const comments = createCommentsController(editor, {
				client: createMemoryCommentsClient({ user: 'cal' }),
				me: { id: 'cal', name: 'Cal' }
			});
			expect(editor.readonly).toBe(true);
			expect(comments.canComment).toBe(true);
			const added = comments.addThread('Late comment allowed', {
				id: 't_late_comment',
				selection: rangeSelection(point('p1', 0), point('p1', 5))
			});
			expect(added).toBeTruthy();
			expect(comments.getThread('t_late_comment')?.comments[0]?.body).toBe('Late comment allowed');
			expect(
				editor.transact((tx) => {
					tx.splice('p1', 0, 0, 'X');
					return true;
				})
			).toBeUndefined();
			expect(editor.doc.textOf('p1')).toBe('hello world');

			off();
			comments.destroy();
			editor.destroy();
			backend.destroy();
		}

		// 2b. Companion check: late createCommentsController under 'read' inherits canComment === false (would fail under default 'write')
		{
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }] }
			});
			const editor = createEditor({
				backend,
				plugins: [richTextPlugin(), commentsPlugin()]
			});
			const sync = makeMockSync('read');
			const off = applyRoomAccess(editor, sync);
			expect(editor.readonly).toBe(true);

			const comments = createCommentsController(editor, {
				client: createMemoryCommentsClient({ user: 'reader' }),
				me: { id: 'reader', name: 'Reader' }
			});
			expect(editor.readonly).toBe(true);
			expect(comments.canComment).toBe(false);
			expect(
				comments.addThread('Should be blocked', {
					id: 't_late_read',
					selection: rangeSelection(point('p1', 0), point('p1', 5))
				})
			).toBeNull();

			off();
			comments.destroy();
			editor.destroy();
			backend.destroy();
		}

		// 3. Custom CommentsClient where a live change arrives before list() resolves
		{
			const backend = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }] }
			});
			const editor = createEditor({
				backend,
				plugins: [richTextPlugin(), commentsPlugin()]
			});

			let resolveList!: (snap: CommentSnapshot) => void;
			let pushFeed!: (msg: CommentFeed) => void;
			const customClient: CommentsClient = {
				list: () =>
					new Promise<CommentSnapshot>((resolve) => {
						resolveList = resolve;
					}),
				send: async () => {
					throw new Error('unused');
				},
				subscribe: (listener) => {
					pushFeed = listener;
					return () => {};
				}
			};

			const comments = createCommentsController(editor, {
				client: customClient,
				me: { id: 'ada', name: 'Ada' }
			});

			// A newer change (seq: 2) arrives over the live feed BEFORE list() resolves!
			pushFeed({
				type: 'change',
				change: {
					seq: 2,
					type: 'added',
					user: 'sam',
					at: 2000,
					comment: { id: 'm2', author: 'sam', body: 'Live comment', createdAt: 2000 },
					thread: {
						id: 't_live',
						block: 'p1',
						quote: 'world',
						createdBy: 'sam',
						createdAt: 2000,
						resolved: null,
						rev: 2,
						comments: [{ id: 'm2', author: 'sam', body: 'Live comment', createdAt: 2000 }]
					}
				}
			});
			expect(comments.getThread('t_live')?.comments[0]?.body).toBe('Live comment');

			// Now list() resolves with older snapshot (seq: 1) containing initial thread 't_init'
			resolveList({
				seq: 1,
				threads: [
					{
						id: 't_init',
						block: 'p1',
						quote: 'hello',
						createdBy: 'ada',
						createdAt: 1000,
						resolved: null,
						rev: 1,
						comments: [{ id: 'm1', author: 'ada', body: 'Initial comment', createdAt: 1000 }]
					}
				]
			});
			await Promise.resolve();
			await Promise.resolve();

			// Both t_init (merged from list) AND t_live (not wiped!) must exist!
			expect(comments.getThread('t_init')?.comments[0]?.body).toBe('Initial comment');
			expect(comments.getThread('t_live')?.comments[0]?.body).toBe('Live comment');
			expect(
				comments
					.threads()
					.map((t) => t.id)
					.sort()
			).toEqual(['t_init', 't_live']);

			comments.destroy();
			editor.destroy();
			backend.destroy();
		}
	});
});

describe('v9.4 Opus Round-2 regressions (P0, P1, P2-1..P2-4)', () => {
	const textsOf = (doc: JsonDoc): string[] =>
		doc.children.map((c) => (c.runs ?? []).map((r) => ('text' in r ? r.text : '')).join(''));

	const THREE_BLOCKS: JsonDoc = {
		children: [
			{ id: 'p0', type: 'paragraph', runs: [{ text: 'before' }] },
			{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] },
			{ id: 'p2', type: 'paragraph', runs: [{ text: 'after' }] }
		]
	};

	test('P0 (local): all 3 split-tail rows, select-all + delete after split, and type-over across split preserve foreign text', () => {
		const make = () => {
			const backend = createCrdtBackend({ initial: THREE_BLOCKS });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'sam', name: 'Sam' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;
			return { backend, editor, review };
		};

		// Row 1: split Hello| World, block-select splitId, deleteBackward -> rejectAll & acceptAll
		{
			const { backend, editor, review } = make();
			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);
			const splitId = editor.doc.order()[2]!;
			expect(editor.doc.textOf(splitId)).toBe(' World');

			editor.setSelection(blocksSelection([splitId]));
			expect(deleteBackward(editor)).toBe(true);
			expect(review.changes().some((c) => c.kind === 'delete' && c.text === ' World')).toBe(true);
			expect(textsOf(review.baseJSON())).toEqual(['before', 'Hello World', 'after']);

			expect(review.rejectAll()).toBe(true);
			expect(review.changes()).toEqual([]);
			expect(textsOf(editor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			editor.destroy();
			backend.destroy();
		}
		{
			const { backend, editor, review } = make();
			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);
			const splitId = editor.doc.order()[2]!;
			expect(deleteBlocks(editor, [splitId])).toBe(true);
			expect(review.acceptAll()).toBe(true);
			expect(textsOf(editor.doc.toJSON())).toEqual(['before', 'Hello', 'after']);
			editor.destroy();
			backend.destroy();
		}

		// Row 2: split Hello| World, drag He|llo -> aft|er + Backspace
		{
			const { backend, editor, review } = make();
			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);

			editor.setSelection(rangeSelection(point('p1', 2), point('p2', 3)));
			expect(deleteBackward(editor)).toBe(true);
			const delText = review
				.changes()
				.filter((c) => c.kind === 'delete')
				.map((c) => c.text)
				.join('');
			expect(delText).toContain(' World');
			expect(textsOf(review.baseJSON())).toEqual(['before', 'Hello World', 'after']);

			expect(review.rejectAll()).toBe(true);
			expect(textsOf(editor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			editor.destroy();
			backend.destroy();
		}

		// Row 3: split Hello| World, drag be|fore ->  Wo|rld + Backspace
		{
			const { backend, editor, review } = make();
			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);
			const splitId = editor.doc.order()[2]!;

			editor.setSelection(rangeSelection(point('p0', 2), point(splitId, 3)));
			expect(deleteBackward(editor)).toBe(true);
			expect(editor.doc.textOf('p0')).toBe('before');
			expect(textsOf(review.baseJSON())).toEqual(['before', 'Hello World', 'after']);

			expect(review.rejectAll()).toBe(true);
			expect(textsOf(editor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			editor.destroy();
			backend.destroy();
		}

		// Select-all + delete after splitting
		{
			const { backend, editor, review } = make();
			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);

			editor.setSelection(caret('p0', 0));
			selectAll(editor);
			expect(deleteBackward(editor)).toBe(true);
			expect(textsOf(review.baseJSON())).toEqual(['before', 'Hello World', 'after']);

			expect(review.rejectAll()).toBe(true);
			expect(textsOf(editor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			editor.destroy();
			backend.destroy();
		}

		// Type-over across split
		{
			const { backend, editor, review } = make();
			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);
			const splitId = editor.doc.order()[2]!;

			editor.setSelection(rangeSelection(point('p1', 2), point(splitId, 3)));
			expect(insertText(editor, 'X')).toBe(true);
			expect(review.changes().some((c) => c.kind === 'insert' && c.text === 'X')).toBe(true);
			expect(review.changes().some((c) => c.kind === 'delete')).toBe(true);
			expect(textsOf(review.baseJSON())).toEqual(['before', 'Hello World', 'after']);

			expect(review.rejectAll()).toBe(true);
			expect(textsOf(editor.doc.toJSON())).toEqual(['before', 'Hello World', 'after']);
			editor.destroy();
			backend.destroy();
		}
	});

	test('P1 (local): Cmd+B / toggleMark on split tail emits fmt/ proposal rather than direct mark', () => {
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] }]
		};
		for (const decision of ['reject', 'accept'] as const) {
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'sam', name: 'Sam' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;

			editor.setSelection(caret('p1', 5));
			expect(splitBlock(editor)).toBe(true);
			const splitId = editor.doc.order()[1]!;
			expect(editor.doc.textOf(splitId)).toBe(' World');

			editor.setSelection(rangeSelection(point(splitId, 1), point(splitId, 6)));
			expect(toggleMark(editor, 'bold')).toBe(true);

			// Must be a pending fmt/ suggestion, NOT a direct mark on the split block!
			expect(editor.doc.marksAt(point(splitId, 2)).bold).toBeFalsy();
			const fmt = review.changes().find((c) => c.kind === 'format');
			expect(fmt).toBeTruthy();
			expect(fmt?.text).toBe('World');
			expect(fmt?.marks).toEqual({ bold: true });
			expect(fmt?.formatId).toBeTruthy();

			if (decision === 'reject') {
				expect(review.rejectAll()).toBe(true);
				expect(review.changes()).toEqual([]);
				expect(editor.doc.toJSON().children).toEqual([
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello World' }] }
				]);
			} else {
				expect(review.acceptAll()).toBe(true);
				expect(review.changes()).toEqual([]);
				expect(editor.doc.toJSON().children).toEqual([
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] },
					{
						id: splitId,
						type: 'paragraph',
						runs: [{ text: ' ' }, { text: 'World', marks: { bold: true } }]
					}
				]);
			}

			editor.destroy();
			backend.destroy();
		}
	});

	test('P2-1 (local): setMode("edit"), mode = "edit", and suggesting = false are no-ops under access: "suggest"', () => {
		const backend = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }] }
		});
		const editor = createEditor({
			backend,
			plugins: [
				richTextPlugin(),
				reviewPlugin({ backend, user: { id: 'sam', name: 'Sam' }, mode: 'edit' })
			]
		});
		const review = getReviewController(editor)!;
		const sync = makeMockSync('suggest');
		const off = applyRoomAccess(editor, sync);

		expect(review.mode).toBe('suggest');
		review.setMode('edit');
		expect(review.mode).toBe('suggest');
		expect(review.suggesting).toBe(true);

		review.mode = 'edit';
		expect(review.mode).toBe('suggest');
		expect(review.suggesting).toBe(true);

		review.suggesting = false;
		expect(review.mode).toBe('suggest');
		expect(review.suggesting).toBe(true);

		editor.setSelection(caret('p1', 5));
		expect(insertText(editor, ' RAW')).toBe(true);
		expect(review.changes().some((c) => c.kind === 'insert' && c.text === ' RAW')).toBe(true);
		expect(review.baseJSON().children[0]?.runs).toEqual([{ text: 'Hello' }]);

		off();
		editor.destroy();
		backend.destroy();
	});

	test('P2-2: unsorted splices + insert shift in keptSpans and cross-block moveTextRange to AFTER selection preserve exact text', () => {
		// 1. Three unsorted splices in one transaction on '0123456789abcdefghij'
		{
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '0123456789abcdefghij' }] }]
			};
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;

			expect(
				editor.transact((tx) => {
					tx.splice('p1', 10, 5); // deletes 'abcde' -> '0123456789fghij'
					tx.splice('p1', 3, 4); // deletes '3456'  -> '012789fghij'
					tx.splice('p1', 6, 1); // deletes 'f'     -> '012789ghij'
					return true;
				})
			).toBe(true);
			expect(review.baseJSON().children[0]?.runs).toEqual([{ text: '0123456789abcdefghij' }]);

			expect(review.acceptAll()).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('012789ghij');

			editor.destroy();
			backend.destroy();
		}

		// 2. Insert before an existing keptSpan shifts the keptSpan for subsequent deletes
		{
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '0123456789ab' }] }]
			};
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;

			expect(
				editor.transact((tx) => {
					tx.splice('p1', 5, 3); // deletes '567' -> '0123489ab'
					tx.splice('p1', 2, 0, 'XX'); // inserts 'XX' -> '01XX23489ab'
					tx.splice('p1', 8, 2); // deletes '9a' -> '01XX2348b'
					return true;
				})
			).toBe(true);
			expect(review.baseJSON().children[0]?.runs).toEqual([{ text: '0123456789ab' }]);

			expect(review.acceptAll()).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('01XX2348b');

			editor.destroy();
			backend.destroy();
		}

		// 3a. moveTextRange dragging a cross-block selection (foreign blocks) to a point AFTER it in suggest mode (accept & reject)
		for (const decision of ['accept', 'reject'] as const) {
			const initial: JsonDoc = {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'Gamma delta epsilon' }] }
				]
			};
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;

			// Drag "beta\nGamma" to after " delta" (before " epsilon")
			expect(moveTextRange(editor, point('p1', 6), point('p2', 5), point('p2', 11))).toBe(true);
			expect(textsOf(review.baseJSON())).toEqual(['Alpha beta', 'Gamma delta epsilon']);

			if (decision === 'accept') {
				expect(review.acceptAll()).toBe(true);
				expect(textsOf(editor.doc.toJSON())).toEqual(['Alpha ', ' deltabeta', 'Gamma epsilon']);
			} else {
				expect(review.rejectAll()).toBe(true);
				expect(textsOf(editor.doc.toJSON())).toEqual(['Alpha beta', 'Gamma delta epsilon']);
			}

			editor.destroy();
			backend.destroy();
		}

		// 3b. moveTextRange dragging a cross-block selection across a split-born block to AFTER it in suggest mode (accept & reject)
		for (const decision of ['accept', 'reject'] as const) {
			const initial: JsonDoc = {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha betaGamma delta epsilon' }] }
				]
			};
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const review = getReviewController(editor)!;

			editor.setSelection(caret('p1', 10));
			expect(splitBlock(editor)).toBe(true);
			const splitId = editor.doc.order()[1]!;
			expect(editor.doc.textOf(splitId)).toBe('Gamma delta epsilon');

			// Drag "beta\nGamma" across p1 -> splitId to after " delta" (offset 11 of splitId)
			expect(moveTextRange(editor, point('p1', 6), point(splitId, 5), point(splitId, 11))).toBe(
				true
			);
			expect(textsOf(review.baseJSON())).toEqual(['Alpha betaGamma delta epsilon']);

			if (decision === 'accept') {
				expect(review.acceptAll()).toBe(true);
				expect(textsOf(editor.doc.toJSON())).toEqual(['Alpha  deltabeta', 'Gamma epsilon']);
			} else {
				expect(review.rejectAll()).toBe(true);
				expect(textsOf(editor.doc.toJSON())).toEqual(['Alpha betaGamma delta epsilon']);
			}

			editor.destroy();
			backend.destroy();
		}

		// 3c. moveTextRange dragging a cross-block selection to AFTER it in edit mode also preserves text
		{
			const initial: JsonDoc = {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'Gamma delta epsilon' }] }
				]
			};
			const backend = createCrdtBackend({ initial });
			const editor = createEditor({ backend, plugins: [richTextPlugin()] });

			expect(moveTextRange(editor, point('p1', 6), point('p2', 5), point('p2', 11))).toBe(true);
			expect(textsOf(editor.doc.toJSON())).toEqual(['Alpha  deltabeta', 'Gamma epsilon']);

			editor.destroy();
			backend.destroy();
		}
	});

	test('P2-3: suggest-insert-block "a" -> propose-format [0,1) -> suggest-delete -> suggest-replace "a" -> "a" -> sync converges changes()', () => {
		const initial: JsonDoc = {
			children: [
				{ id: 'u0', type: 'paragraph', runs: [{ text: 'hello world' }] },
				{ id: 'u1', type: 'paragraph', runs: [{ text: 'quick brown fox' }] }
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');

		const edA = createEditor({
			backend: bA,
			plugins: [
				richTextPlugin(),
				reviewPlugin({ backend: bA, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
			]
		});
		const edB = createEditor({
			backend: bB,
			plugins: [
				richTextPlugin(),
				reviewPlugin({ backend: bB, user: { id: 'sam', name: 'Sam' }, mode: 'edit' })
			]
		});
		const revA = getReviewController(edA)!;
		const revB = getReviewController(edB)!;

		// 1. suggest-insert-block "a" at index 0
		const [newBlockId] = insertBlocks(edA, null, 0, [{ type: 'paragraph', runs: [{ text: 'a' }] }]);
		expect(newBlockId).toBeTruthy();
		bA.stopCapturing();

		// 2. propose-format [0, 1) on newBlockId
		const fid = revA.proposeFormat(newBlockId!, 0, 1, { bold: true });
		expect(fid).toBeTruthy();
		expect(revA.changes().some((c) => c.kind === 'format' && c.formatId === fid)).toBe(true);

		// 3. suggest-delete on u0
		edA.setSelection(rangeSelection(point('u0', 0), point('u0', 1)));
		expect(deleteBackward(edA)).toBe(true);
		bA.stopCapturing();

		// 4. suggest-replace "a" -> "a" on newBlockId (same display text, new CRDT item -> format anchor collapses)
		edA.setSelection(rangeSelection(point(newBlockId!, 0), point(newBlockId!, 1)));
		expect(insertText(edA, 'a')).toBe(true);
		bA.stopCapturing();

		// 5. Sync -> both peers MUST agree on changes(), list(), and toJSON()!
		syncTwo(bA, bB);
		const norm = (list: ReturnType<typeof revA.changes>) =>
			list.map((c) => ({
				suggestion: c.suggestion,
				kind: c.kind,
				block: c.block,
				offset: c.offset,
				length: c.length,
				text: c.text,
				formatId: c.formatId ?? null
			}));
		expect(norm(revA.changes())).toEqual(norm(revB.changes()));
		expect(revA.list().map((i) => i.id)).toEqual(revB.list().map((i) => i.id));
		expect(edA.doc.toJSON()).toEqual(edB.doc.toJSON());

		edA.destroy();
		edB.destroy();
		bA.destroy();
		bB.destroy();
	});

	test('P2-4 (extraRecIds): rejectAll() and reject(id) settle hidden format proposals so they never resurrect', () => {
		for (const via of ['rejectAll', 'rejectById'] as const) {
			const bAda = createCrdtBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '0123456789' }] }] }
			});
			const bBob = createCrdtBackend();
			bBob.applyUpdate(bAda.encodeState(), 'remote');

			const edAda = createEditor({
				backend: bAda,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend: bAda, user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
				]
			});
			const edBob = createEditor({
				backend: bBob,
				plugins: [
					richTextPlugin(),
					reviewPlugin({ backend: bBob, user: { id: 'bob', name: 'Bob' }, mode: 'edit' })
				]
			});
			const revAda = getReviewController(edAda)!;
			const revBob = getReviewController(edBob)!;

			// Ada proposes bold on '34567' in suggestion sugId
			const sugId = revAda.newSuggestion({ label: 'hidden-fmt' });
			expect(revAda.proposeFormat('p1', 3, 5, { bold: true })).toBeTruthy();
			expect(revAda.changes().filter((c) => c.kind === 'format')).toHaveLength(1);
			syncTwo(bAda, bBob);

			// Bob (edit mode) deletes '34567' -> anchor collapses to zero width -> format hidden from changes()
			edBob.setSelection(rangeSelection(point('p1', 3), point('p1', 8)));
			expect(deleteBackward(edBob)).toBe(true);
			bBob.stopCapturing();
			syncTwo(bAda, bBob);

			expect(revAda.changes()).toEqual([]);
			expect(revBob.changes()).toEqual([]);

			// Settling via rejectAll() or reject(sugId) MUST still settle the hidden fmt/ entry via extraRecIds!
			if (via === 'rejectAll') expect(revAda.rejectAll()).toBe(true);
			else expect(revAda.reject(sugId)).toBe(true);
			syncTwo(bAda, bBob);

			// Bob undoes his delete -> '34567' reappears, but the rejected format proposal MUST NOT resurrect!
			expect(edBob.undo()).toBe(true);
			syncTwo(bAda, bBob);

			expect(edAda.doc.textOf('p1')).toBe('0123456789');
			expect(revAda.changes()).toEqual([]);
			expect(revBob.changes()).toEqual([]);

			edAda.destroy();
			edBob.destroy();
			bAda.destroy();
			bBob.destroy();
		}
	});
});
