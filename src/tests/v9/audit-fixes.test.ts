import { afterEach, describe, expect, test } from 'vitest';
import {
	caret,
	createEditor,
	createLocalBackend,
	createView,
	deleteBackward,
	deleteForward,
	duplicateBlock,
	EDYTOR_FRAGMENT_MIME,
	insertText,
	pasteDataTransfer,
	point,
	rangeSelection,
	richTextPlugin,
	serializeSelection,
	setMark,
	splitBlock,
	toggleMark,
	unnestBlock
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import { connectSync } from '../../lib/crdt/v9/sync.js';
import {
	commentsPlugin,
	createCommentsController,
	parseCommentIds
} from '../../lib/plugins/comments.js';
import { columnsPlugin } from '../../lib/plugins/columns.js';
import { equationPlugin } from '../../lib/plugins/equation.js';
import { markdownShortcutsPlugin } from '../../lib/plugins/markdownShortcuts.js';
import { insertUploadedFiles, mediaPlugin } from '../../lib/plugins/media.js';
import { createSuggestionsController, suggestionsPlugin } from '../../lib/plugins/suggestions.js';
import { createTocController } from '../../lib/plugins/toc.js';
import { tablePlugin } from '../../lib/plugins/table.js';
import { observeResize } from '../../lib/utils/dom.js';
import { mountRemoteCarets } from '../../lib/view/remoteCarets.js';
import { createPresence } from '../../lib/crdt/v9/presence.js';
import {
	applyAwarenessUpdate,
	Awareness,
	encodeAwarenessUpdate
} from '../../lib/crdt/protocols/awareness.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

describe.each(backends)(
	'Full-codebase adversarial audit fixes (%s backend)',
	(_kind, makeBackend) => {
		test('C1 & C2: suggesting mode preserves blocks on multi-block delete and direct typing never inherits suggestionDelete', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), suggestionsPlugin()],
				initial: {
					children: [
						{ id: 'a', type: 'paragraph', runs: [{ text: 'aaa' }] },
						{ id: 'b', type: 'paragraph', runs: [{ text: 'MIDDLE' }] },
						{ id: 'c', type: 'paragraph', runs: [{ text: 'ccc' }] }
					]
				}
			});
			cleanups.push(() => editor.destroy());
			const sug = createSuggestionsController(editor, { suggesting: true });
			cleanups.push(() => sug.destroy());

			// C1: multi-block Backspace marks text deleted without removing block B or merging C
			editor.setSelection(rangeSelection(point('a', 1), point('c', 1)));
			deleteBackward(editor);
			expect(editor.doc.order()).toEqual(['a', 'b', 'c']);
			expect(sug.rejectAll()).toBe(true);
			expect(editor.doc.order().map((id) => editor.doc.textOf(id))).toEqual([
				'aaa',
				'MIDDLE',
				'ccc'
			]);

			// C2: typing directly after a pending suggestionDelete does not inherit suggestionDelete
			editor.setSelection(rangeSelection(point('a', 1), point('a', 3)));
			deleteBackward(editor);
			sug.suggesting = false;
			editor.setSelection(caret('a', 3));
			insertText(editor, ' NEW');
			expect(sug.acceptAll()).toBe(true);
			expect(editor.doc.textOf('a')).toBe('a NEW');
		});

		test('H1, H2, H3: outdent preserves sibling order, merge into parent inserts grandchildren at index, range delete clears covered ancestor text', () => {
			// H1: outdent of first nested child adopts following siblings
			const e1 = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{
							id: 'p',
							type: 'bullet',
							runs: [{ text: 'parent' }],
							children: [
								{ id: 'a', type: 'bullet', runs: [{ text: 'a' }] },
								{ id: 'b', type: 'bullet', runs: [{ text: 'b' }] }
							]
						}
					]
				}
			});
			cleanups.push(() => e1.destroy());
			expect(unnestBlock(e1, 'a')).toBe(true);
			expect(e1.doc.order()).toEqual(['p', 'a', 'b']);
			expect(e1.doc.parentOf('b')).toBe('a');

			// H2: merging first child into parent places grandchildren before following siblings
			const e2 = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{
							id: 'p',
							type: 'paragraph',
							runs: [{ text: 'parent' }],
							children: [
								{
									id: 'c1',
									type: 'paragraph',
									runs: [{ text: 'x' }],
									children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'k' }] }]
								},
								{ id: 'c2', type: 'paragraph', runs: [{ text: 'y' }] }
							]
						}
					]
				}
			});
			cleanups.push(() => e2.destroy());
			e2.setSelection(caret('c1', 0));
			deleteBackward(e2);
			expect(e2.doc.order().map((id) => e2.doc.textOf(id))).toEqual(['parentx', 'k', 'y']);

			// H3: range delete clears fully covered ancestor's text while preserving shell for remaining child
			const e3 = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{ id: 'a', type: 'paragraph', runs: [{ text: 'hello' }] },
						{
							id: 'b',
							type: 'paragraph',
							runs: [{ text: 'world' }],
							children: [{ id: 'c', type: 'paragraph', runs: [{ text: 'foo' }] }]
						}
					]
				}
			});
			cleanups.push(() => e3.destroy());
			e3.setSelection(rangeSelection(point('a', 2), point('c', 1)));
			deleteBackward(e3);
			expect(e3.doc.textOf('b')).toBe('');
			expect(e3.doc.textOf('a')).toBe('heoo');
		});

		test('H5 & M13: failed upload removes pending block without persisting blob URL, and caption edit does not recreate img DOM', async () => {
			let rejectUpload!: (err: Error) => void;
			const upload = () => new Promise<string>((_res, rej) => (rejectUpload = rej));
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), mediaPlugin({ upload })],
				initial: {
					children: [
						{ id: 'img1', type: 'image', data: { src: 'https://example.com/a.png' }, runs: [] }
					]
				}
			});
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(editor, host);
			cleanups.push(() => {
				view.destroy();
				editor.destroy();
				host.remove();
			});

			// M13: editing caption preserves exact <img> DOM node
			const imgBefore = host.querySelector('#block-img1 img');
			expect(imgBefore).toBeTruthy();
			editor.setSelection(caret('img1', 0));
			insertText(editor, 'Caption text');
			expect(host.querySelector('#block-img1 img')).toBe(imgBefore);

			// H5: upload preview stays view-local and failed upload removes pending block
			const file = new File(['abc'], 'photo.png', { type: 'image/png' });
			expect(insertUploadedFiles(editor, [file])).toBe(true);
			const pendingId = editor.doc.order().find((id) => id !== 'img1')!;
			expect(editor.doc.block(pendingId)?.data.src).toBeUndefined();
			expect(editor.doc.block(pendingId)?.data.uploading).toBeUndefined();

			rejectUpload(new Error('network fail'));
			await Promise.resolve();
			await Promise.resolve();
			expect(editor.doc.block(pendingId)).toBeUndefined();
		});

		test('M1, M2, M4, M5, M6, M10, L2, L3: origin grouping, vetoed empty tx, fresh atom ids, immutable records, move dedupe, safe clipboard', () => {
			// M2: vetoed tx on empty doc does not leave materialized block
			const emptyEd = createEditor({
				backend: makeBackend(),
				plugins: [() => ({ onBeforeCommit: () => false })]
			});
			cleanups.push(() => emptyEd.destroy());
			insertText(emptyEd, 'x');
			expect(emptyEd.doc.order()).toEqual([]);

			// M1 + M4 + M5 + M6
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), columnsPlugin(), equationPlugin()],
				initial: {
					children: [
						{
							id: 'p1',
							type: 'paragraph',
							runs: [
								{ text: 'hi ' },
								{ atom: true, id: 'atom1', type: 'equation', data: { tex: 'x^2' } }
							]
						},
						{ id: 'p2', type: 'paragraph', runs: [{ text: 'two' }] }
					]
				}
			});
			cleanups.push(() => editor.destroy());

			// M5: old BlockRecord snapshot is not mutated in place
			const beforeRec = editor.doc.block('p1')!;
			editor.transact((tx) => tx.patch('p1', { data: { color: 'blue' } }), 'plugin-x');
			expect(beforeRec.data.color).toBeUndefined();

			// M4: duplicateBlock mints fresh atom id
			const dupId = duplicateBlock(editor, 'p1')!;
			const dupAtom = editor.doc.block(dupId)?.runs.find((r) => 'atom' in r);
			expect(dupAtom && 'atom' in dupAtom ? dupAtom.id : null).not.toBe('atom1');

			// M6: duplicate ids in move do not duplicate block in tree
			editor.transact((tx) => tx.move(['p1', 'p1'], null, 2));
			expect(editor.doc.children(null).filter((id) => id === 'p1')).toHaveLength(1);

			// L2 & L3 & M10: unsafe links stripped on copy/paste; bare tableRow fragment rejected into paragraph
			editor.setSelection(rangeSelection(point('p2', 0), point('p2', 3)));
			setMark(editor, 'link', 'javascript:alert(1)');
			const copied = serializeSelection(editor)!;
			expect(copied.html).not.toContain('javascript:');

			const makeDt = (map: Record<string, string>) =>
				({
					files: [],
					getData: (k: string) => map[k] ?? ''
				}) as unknown as DataTransfer;

			editor.setSelection(caret('p2', 3));
			pasteDataTransfer(
				editor,
				makeDt({
					[EDYTOR_FRAGMENT_MIME]: JSON.stringify([
						{ type: 'tableRow', runs: [{ text: 'evil', marks: { link: '//evil.com' } }] }
					])
				})
			);
			const lastId = editor.doc.order().at(-1)!;
			expect(editor.doc.block(lastId)?.type).toBe('paragraph');
			expect(editor.doc.marksAt(point(lastId, 1)).link).toBeUndefined();

			// M1: different origins do not coalesce in undo on either backend
			const eUndo = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: { children: [{ id: 'u1', type: 'paragraph', runs: [] }] }
			});
			cleanups.push(() => eUndo.destroy());
			eUndo.setSelection(caret('u1', 0));
			insertText(eUndo, 'hello');
			eUndo.transact((tx) => tx.patch('u1', { type: 'heading', data: { level: 2 } }), 'plugin-x');
			eUndo.undo();
			expect(eUndo.doc.block('u1')?.type).toBe('paragraph');
			expect(eUndo.doc.textOf('u1')).toBe('hello');
		});

		test('H8, M7, M16: Safari keyCode 229 guard, remote edits never steal external DOM selection, incremental TOC updates', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Title' }] },
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'Body' }] }
					]
				}
			});
			const host = document.createElement('div');
			const outside = document.createElement('p');
			outside.textContent = 'External page text';
			document.body.append(host, outside);
			const view = createView(editor, host);
			cleanups.push(() => {
				view.destroy();
				editor.destroy();
				host.remove();
				outside.remove();
			});

			// H8: Safari keyCode 229 Enter must not split block
			editor.setSelection(caret('p1', 2));
			const ev229 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
			Object.defineProperty(ev229, 'keyCode', { value: 229 });
			host.dispatchEvent(ev229);
			expect(editor.doc.order()).toEqual(['h1', 'p1']);

			// M7: external text selection is not stolen when editor updates
			const domSel = document.getSelection()!;
			const r = document.createRange();
			r.setStart(outside.firstChild!, 0);
			r.setEnd(outside.firstChild!, 8);
			domSel.removeAllRanges();
			domSel.addRange(r);
			editor.transact((tx) => tx.splice('p1', 0, 0, 'X'), 'remote');
			expect(outside.contains(domSel.anchorNode)).toBe(true);

			// M16: incremental TOC tracks edits and removals accurately
			const toc = createTocController(editor);
			cleanups.push(() => toc.destroy());
			expect(toc.entries()).toEqual([{ id: 'h1', level: 1, text: 'Title' }]);
			editor.transact((tx) => tx.splice('h1', 5, 0, ' 2'));
			expect(toc.entries()).toEqual([{ id: 'h1', level: 1, text: 'Title 2' }]);
			editor.transact((tx) => tx.remove(['h1']));
			expect(toc.entries()).toEqual([]);
		});
	}
);

describe('CRDT-specific audit fixes (C3, H4, M3, M11)', () => {
	test('H4: concurrent overlapping comments on CRDT replicas both survive sync', () => {
		const backendA = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'abcdefgh' }] }] }
		});
		const backendB = createCrdtBackend();
		backendB.applyUpdate(backendA.encodeState(), 'remote');

		const edA = createEditor({ backend: backendA, plugins: [richTextPlugin(), commentsPlugin()] });
		const edB = createEditor({ backend: backendB, plugins: [richTextPlugin(), commentsPlugin()] });
		const cA = createCommentsController(edA);
		const cB = createCommentsController(edB);
		cleanups.push(() => {
			cA.destroy();
			cB.destroy();
			edA.destroy();
			edB.destroy();
		});

		edA.setSelection(rangeSelection(point('p1', 0), point('p1', 6)));
		cA.addThread('A', { id: 'T1' });
		edB.setSelection(rangeSelection(point('p1', 2), point('p1', 8)));
		cB.addThread('B', { id: 'T2' });

		backendA.applyUpdate(backendB.encodeState(), 'remote');
		backendB.applyUpdate(backendA.encodeState(), 'remote');

		expect(parseCommentIds(edA.doc.marksAt(point('p1', 4))).sort()).toEqual(['T1', 'T2']);
		expect(parseCommentIds(edB.doc.marksAt(point('p1', 4))).sort()).toEqual(['T1', 'T2']);
	});

	test('C3, M3, M11: CRDT seed is idempotent on non-empty doc, remote edit keeps pending marks, remoteCarets sanitizes peer color', () => {
		const backendA = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Welcome' }] }] }
		});
		// C3: calling seed() on a non-empty CRDT doc is a no-op (no duplication)
		backendA.seed({ children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Welcome' }] }] });
		expect(backendA.order()).toEqual(['p1']);
		expect(backendA.textOf('p1')).toBe('Welcome');

		const backendB = createCrdtBackend();
		backendB.applyUpdate(backendA.encodeState(), 'remote');
		const edA = createEditor({ backend: backendA, plugins: [richTextPlugin()] });
		const edB = createEditor({ backend: backendB, plugins: [richTextPlugin()] });
		cleanups.push(() => {
			edA.destroy();
			edB.destroy();
		});

		// M3: remote edit preserves collapsed pending marks
		edA.setSelection(caret('p1', 7));
		toggleMark(edA, 'bold');
		expect(edA.selection?.kind === 'range' && edA.selection.marks?.bold).toBe(true);
		edB.transact((tx) => tx.splice('p1', 0, 0, 'Hi '));
		backendA.applyUpdate(backendB.encodeState(), 'remote');
		expect(edA.selection?.kind === 'range' && edA.selection.marks?.bold).toBe(true);

		// M11: malicious CSS color in awareness cannot inject url(...)
		const wrap = document.createElement('div');
		const host = document.createElement('div');
		wrap.appendChild(host);
		document.body.appendChild(wrap);
		const view = createView(edA, host);
		const awA = new Awareness(backendA.ydoc);
		const awB = new Awareness(backendB.ydoc);
		const presA = createPresence(edA, awA, { name: 'Me' });
		const presB = createPresence(edB, awB, {
			name: 'Evil',
			color: 'url(https://evil.test/leak)'
		});
		const carets = mountRemoteCarets(edA, wrap, (id) => view.renderer.contentOf(id), presA);
		cleanups.push(() => {
			carets.destroy();
			presA.destroy();
			presB.destroy();
			awA.destroy();
			awB.destroy();
			view.destroy();
			wrap.remove();
		});
		edB.setSelection(rangeSelection(point('p1', 0), point('p1', 3)));
		applyAwarenessUpdate(awA, encodeAwarenessUpdate(awB, [awB.clientID]), 'remote');
		const caretEl = wrap.querySelector(
			`[data-edytor-remote-caret="${awB.clientID}"]`
		) as HTMLElement | null;
		expect(caretEl).toBeTruthy();
		expect(caretEl!.style.background).not.toContain('url(');
	});
});

describe.each(backends)('Round-2 re-check fixes (%s backend)', (_label, makeBackend) => {
	test('R2-1: IME commit preserves exact caret on repeated chars/GBoard and strips non-inheritable marks', () => {
		const backend = makeBackend();
		backend.seed({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'ab' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: '하하' }] },
				{ id: 'p3', type: 'paragraph', runs: [{ text: 'helo world' }] },
				{ id: 'p4', type: 'paragraph', runs: [{ text: 'aaa' }] }
			]
		});
		const ed = createEditor({
			backend,
			plugins: [richTextPlugin(), suggestionsPlugin(), commentsPlugin()]
		});
		const sug = createSuggestionsController(ed);
		const com = createCommentsController(ed);
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		cleanups.push(() => {
			view.destroy();
			sug.destroy();
			com.destroy();
			ed.destroy();
			host.remove();
		});

		const runIme = (
			blockId: string,
			startOff: number,
			nextDomText: string,
			committed: string,
			domCaret?: number
		) => {
			ed.setSelection(caret(blockId, startOff));
			host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
			const contentEl = view.renderer.contentOf(blockId)!;
			const tn = contentEl.firstChild as Text;
			tn.data = nextDomText;
			if (domCaret !== undefined) {
				const domSel = document.getSelection()!;
				domSel.removeAllRanges();
				const r = document.createRange();
				r.setStart(tn, domCaret);
				r.collapse(true);
				domSel.addRange(r);
			}
			host.dispatchEvent(
				new CompositionEvent('compositionend', { bubbles: true, data: committed })
			);
		};

		// Case 1: "ab", caret at 1, compose "b" -> "abb", caret at 2 (not 3)
		runIme('p1', 1, 'abb', 'b');
		expect(ed.doc.textOf('p1')).toBe('abb');
		expect(ed.selection).toMatchObject({ kind: 'range', focus: { block: 'p1', offset: 2 } });

		// Case 2: "하하", caret at 0, compose "하" -> "하하하", caret at 1 (not 3)
		runIme('p2', 0, '하하하', '하');
		expect(ed.doc.textOf('p2')).toBe('하하하');
		expect(ed.selection).toMatchObject({ kind: 'range', focus: { block: 'p2', offset: 1 } });

		// Case 3: GBoard "helo world", caret at 4 -> "hello world" with DOM caret at 5 -> model caret at 5
		runIme('p3', 4, 'hello world', 'hello', 5);
		expect(ed.doc.textOf('p3')).toBe('hello world');
		expect(ed.selection).toMatchObject({ kind: 'range', focus: { block: 'p3', offset: 5 } });

		// Case 4: IME commit after suggestionDelete + comment does not inherit them
		sug.suggesting = true;
		ed.setSelection(rangeSelection(point('p4', 1), point('p4', 3)));
		deleteBackward(ed);
		sug.suggesting = false;
		ed.setSelection(rangeSelection(point('p4', 0), point('p4', 3)));
		com.addThread('note', { id: 'c1' });
		ed.setSelection(caret('p4', 3));
		host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		const p4Content = view.renderer.contentOf('p4')!;
		const lastTextNode = [...p4Content.querySelectorAll('*')]
			.map((el) => el.firstChild)
			.find((n) => n?.nodeType === 3 && n.textContent === 'aa') as Text;
		lastTextNode.data = 'aaNEW';
		host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'NEW' }));
		expect(ed.doc.textOf('p4')).toBe('aaaNEW');
		expect(ed.doc.marksAt(point('p4', 6)).suggestionDelete).toBeUndefined();
		expect(parseCommentIds(ed.doc.marksAt(point('p4', 6)))).toEqual([]);
		sug.acceptAll();
		expect(ed.doc.textOf('p4')).toBe('aNEW');
	});

	test('R2-2: markdown shortcuts do not drop space in suggesting mode', () => {
		const backend = makeBackend();
		backend.seed({ children: [{ id: 'p1', type: 'paragraph', runs: [] }] });
		const ed = createEditor({
			backend,
			plugins: [richTextPlugin(), markdownShortcutsPlugin(), suggestionsPlugin()]
		});
		const sug = createSuggestionsController(ed, { suggesting: true });
		cleanups.push(() => {
			sug.destroy();
			ed.destroy();
		});
		ed.setSelection(caret('p1', 0));
		insertText(ed, '#');
		insertText(ed, ' ');
		insertText(ed, 'T');
		expect(ed.doc.block('p1')?.type).toBe('paragraph');
		expect(ed.doc.textOf('p1')).toBe('# T');
	});

	test('R2-3: fragment paste over selection reaching block end leaves no extra empty paragraph', () => {
		const backend = makeBackend();
		backend.seed({
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
		});
		const ed = createEditor({ backend, plugins: [richTextPlugin()] });
		cleanups.push(() => ed.destroy());

		const frag = JSON.stringify([{ type: 'paragraph', runs: [{ text: 'X' }] }]);
		const dt = {
			files: [] as unknown as FileList,
			getData: (mime: string) => (mime === EDYTOR_FRAGMENT_MIME ? frag : '')
		} as unknown as DataTransfer;

		ed.setSelection(rangeSelection(point('p1', 6), point('p1', 11)));
		expect(pasteDataTransfer(ed, dt)).toBe(true);
		expect(ed.doc.order().map((id) => ed.doc.textOf(id))).toEqual(['hello ', 'X']);
	});

	test('R2-4: undo + redo preserves untracked media-upload src and comments marks', async () => {
		const backend = makeBackend();
		backend.seed({ children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }] });
		let resolveUpload!: (url: string) => void;
		const ed = createEditor({
			backend,
			plugins: [
				richTextPlugin(),
				mediaPlugin({
					upload: () =>
						new Promise<string>((r) => {
							resolveUpload = r;
						})
				}),
				commentsPlugin()
			]
		});
		const com = createCommentsController(ed);
		cleanups.push(() => {
			com.destroy();
			ed.destroy();
		});

		ed.setSelection(caret('p1', 5));
		const file = new File(['x'], 'photo.png', { type: 'image/png' });
		insertUploadedFiles(ed, [file]);
		const imgId = ed.doc.order().find((id) => ed.doc.block(id)?.type === 'image')!;
		resolveUpload('https://cdn.example/photo.png');
		await new Promise((r) => setTimeout(r, 0));
		expect(ed.doc.block(imgId)?.data.src).toBe('https://cdn.example/photo.png');

		ed.undo();
		expect(ed.doc.block(imgId)).toBeUndefined();
		ed.redo();
		expect(ed.doc.block(imgId)?.data.src).toBe('https://cdn.example/photo.png');

		// Untracked comment survives undo/redo of a surrounding edit
		ed.backend.stopCapturing();
		ed.setSelection(caret('p1', 11));
		insertText(ed, '!');
		ed.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
		com.addThread('comment', { id: 'c-keep' });
		expect(parseCommentIds(ed.doc.marksAt(point('p1', 3)))).toEqual(['c-keep']);
		ed.undo();
		expect(parseCommentIds(ed.doc.marksAt(point('p1', 3)))).toEqual(['c-keep']);
		ed.redo();
		expect(parseCommentIds(ed.doc.marksAt(point('p1', 3)))).toEqual(['c-keep']);
	});

	test('R2-7: deleteByDrag deletes source range in model so drop moves instead of copying', () => {
		const backend = makeBackend();
		backend.seed({
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
		});
		const ed = createEditor({ backend, plugins: [richTextPlugin()] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		cleanups.push(() => {
			view.destroy();
			ed.destroy();
			host.remove();
		});

		ed.setSelection(rangeSelection(point('p1', 0), point('p1', 6)));
		const ev = new InputEvent('beforeinput', {
			bubbles: true,
			cancelable: true,
			inputType: 'deleteByDrag'
		});
		host.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(true);
		expect(ed.doc.textOf('p1')).toBe('world');
	});

	test('Enter on empty trailing child paragraph escapes nested callout/toggle without escaping columns or middle lines', () => {
		const backend = makeBackend();
		backend.seed({
			children: [
				{
					id: 'co1',
					type: 'callout',
					runs: [{ text: 'Heads up' }],
					children: [
						{ id: 'c1', type: 'paragraph', runs: [{ text: 'Line 1' }] },
						{ id: 'c2', type: 'paragraph', runs: [] },
						{ id: 'c3', type: 'paragraph', runs: [{ text: 'Line 2' }] }
					]
				}
			]
		});
		const ed = createEditor({ backend, plugins: [richTextPlugin(), columnsPlugin()] });
		cleanups.push(() => ed.destroy());

		// Enter on empty middle paragraph stays inside callout
		ed.setSelection(caret('c2', 0));
		splitBlock(ed);
		expect(ed.doc.parentOf('c2')).toBe('co1');
		expect(ed.doc.children('co1').length).toBe(4);

		// Enter at end of last child creates an empty trailing paragraph inside callout,
		// and a second Enter escapes out of the callout to root right after `co1`.
		ed.setSelection(caret('c3', 6));
		splitBlock(ed);
		const trailingId = ed.doc.children('co1').at(-1)!;
		expect(ed.doc.parentOf(trailingId)).toBe('co1');
		expect(ed.doc.textOf(trailingId)).toBe('');

		splitBlock(ed);
		expect(ed.doc.parentOf(trailingId)).toBeNull();
		expect(ed.doc.children(null)).toEqual(['co1', trailingId]);
		expect(ed.selection).toMatchObject({ kind: 'range', focus: { block: trailingId, offset: 0 } });
	});
});

describe('Sync token refresh & 4410 reseed (R2-5, R2-6)', () => {
	test('connectSync refreshes async token on 4401, updates token via setToken, and signals onReseed on 4410', async () => {
		const sockets: { url: string; close(): void; onclose: ((e: CloseEvent) => void) | null }[] = [];
		const OrigWS = globalThis.WebSocket;
		class FakeWS {
			static OPEN = 1;
			readyState = 0;
			binaryType = 'arraybuffer';
			onopen: (() => void) | null = null;
			onmessage: ((e: MessageEvent) => void) | null = null;
			onerror: ((e: Event) => void) | null = null;
			onclose: ((e: CloseEvent) => void) | null = null;
			constructor(public url: string) {
				sockets.push(this);
			}
			send() {}
			close() {}
		}
		globalThis.WebSocket = FakeWS as unknown as typeof WebSocket;
		cleanups.push(() => {
			globalThis.WebSocket = OrigWS;
		});

		let tokenNum = 0;
		const refused: number[] = [];
		let reseeded = 0;
		const backend = createCrdtBackend();
		const sync = connectSync(backend, {
			room: 'room-r2',
			url: 'wss://sync.example',
			offline: false,
			token: async () => `tok-${++tokenNum}`,
			onRefused: (r) => refused.push(r.code),
			onReseed: () => reseeded++
		});
		cleanups.push(() => {
			sync.destroy();
			backend.destroy();
		});

		await new Promise((r) => setTimeout(r, 10));
		expect(sockets.length).toBe(1);
		expect(sockets[0]!.url).toContain('token=tok-1');

		// 4401 expired triggers token() refresh before redial
		sockets[0]!.onclose?.({ code: 4401, reason: 'expired' } as CloseEvent);
		await new Promise((r) => setTimeout(r, 260));
		expect(sockets.length).toBeGreaterThanOrEqual(2);
		expect(sockets.at(-1)!.url).toContain('token=tok-2');

		// setToken updates params in place for subsequent reconnects without recreating sync
		sync.setToken('tok-manual');
		sockets.at(-1)!.onclose?.({ code: 1006, reason: 'drop' } as CloseEvent);
		await new Promise((r) => setTimeout(r, 500));
		expect(sockets.at(-1)!.url).toContain('token=tok-manual');

		// 4410 reseed: first close with unsaved local doc attempts rebase redial; terminal 4410 invokes onRefused + onReseed
		sockets.at(-1)!.onclose?.({ code: 4410, reason: 'reseeded' } as CloseEvent);
		sockets.at(-1)!.onclose?.({ code: 4410, reason: 'reseeded' } as CloseEvent);
		await new Promise((r) => setTimeout(r, 20));
		expect(refused).toContain(4410);
		expect(reseeded).toBe(1);
	});
});

describe('Resize stability regressions (observeResize, columns hysteresis, control MO guard)', () => {
	test('observeResize coalesces burst ResizeObserver notifications into one RAF and cancels pending RAF on cleanup', () => {
		const OrigRO = globalThis.ResizeObserver;
		const origRaf = window.requestAnimationFrame;
		const origCancel = window.cancelAnimationFrame;
		let roCb: (() => void) | null = null;
		let disconnected = 0;
		const rafQueue = new Map<number, FrameRequestCallback>();
		let nextRaf = 1;

		class FakeRO {
			constructor(cb: ResizeObserverCallback) {
				roCb = () => cb([], this as unknown as ResizeObserver);
			}
			observe() {}
			unobserve() {}
			disconnect() {
				disconnected++;
			}
		}

		globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
		window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			const id = nextRaf++;
			rafQueue.set(id, cb);
			return id;
		}) as typeof window.requestAnimationFrame;
		window.cancelAnimationFrame = ((id: number) => {
			rafQueue.delete(id);
		}) as typeof window.cancelAnimationFrame;
		cleanups.push(() => {
			globalThis.ResizeObserver = OrigRO;
			window.requestAnimationFrame = origRaf;
			window.cancelAnimationFrame = origCancel;
		});

		const el = document.createElement('div');
		document.body.appendChild(el);
		cleanups.push(() => el.remove());

		let calls = 0;
		const stop = observeResize(el, () => calls++);
		expect(roCb).toBeTruthy();

		// 5 synchronous ResizeObserver bursts coalesce into a single scheduled RAF
		for (let i = 0; i < 5; i++) roCb!();
		expect(calls).toBe(0);
		expect(rafQueue.size).toBe(1);

		// Flush frame -> fires exactly once
		const [first] = [...rafQueue.values()];
		rafQueue.clear();
		first!(16);
		expect(calls).toBe(1);

		// Pending RAF is cancelled cleanly on cleanup (never fires after teardown)
		roCb!();
		expect(rafQueue.size).toBe(1);
		stop();
		expect(disconnected).toBe(1);
		expect(rafQueue.size).toBe(0);
	});

	test('columnsPlugin applies narrow hysteresis (480px enter / 500px exit) and view MO ignores [data-edytor-control] mutations', async () => {
		const OrigRO = globalThis.ResizeObserver;
		const origRaf = window.requestAnimationFrame;
		const roCallbacks = new Map<Element, () => void>();

		class FakeRO {
			private cb: ResizeObserverCallback;
			constructor(cb: ResizeObserverCallback) {
				this.cb = cb;
			}
			observe(target: Element) {
				roCallbacks.set(target, () => this.cb([], this as unknown as ResizeObserver));
			}
			unobserve(target: Element) {
				roCallbacks.delete(target);
			}
			disconnect() {}
		}

		globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
		window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			cb(0);
			return 1;
		}) as typeof window.requestAnimationFrame;
		cleanups.push(() => {
			globalThis.ResizeObserver = OrigRO;
			window.requestAnimationFrame = origRaf;
		});

		const editor = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin(), columnsPlugin(), tablePlugin()],
			initial: {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] },
					{
						id: 'cols',
						type: 'columns',
						children: [
							{
								id: 'c1',
								type: 'column',
								children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: 'Left' }] }]
							},
							{
								id: 'c2',
								type: 'column',
								children: [{ id: 'cp2', type: 'paragraph', runs: [{ text: 'Right' }] }]
							}
						]
					},
					{
						id: 'tbl',
						type: 'table',
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'tc1', type: 'tableCell', runs: [{ text: 'A' }] },
									{ id: 'tc2', type: 'tableCell', runs: [{ text: 'B' }] }
								]
							}
						]
					}
				]
			}
		});

		const host = document.createElement('div');
		const outside = document.createElement('p');
		outside.textContent = 'External selection';
		document.body.append(host, outside);
		const view = createView(editor, host);
		cleanups.push(() => {
			view.destroy();
			editor.destroy();
			host.remove();
			outside.remove();
		});

		const colsEl = host.querySelector<HTMLElement>('[data-edytor-block="cols"]')!;
		let width = 600;
		Object.defineProperty(colsEl, 'clientWidth', { get: () => width, configurable: true });
		const fireColsResize = roCallbacks.get(colsEl)!;
		expect(fireColsResize).toBeTruthy();

		// Wide (>= 480) -> not narrow
		fireColsResize();
		expect(colsEl.hasAttribute('data-narrow')).toBe(false);

		// Drop below 480 -> enters narrow
		width = 475;
		fireColsResize();
		expect(colsEl.getAttribute('data-narrow')).toBe('true');

		// Widen to 485 (within 480..499 hysteresis band) -> stays narrow, avoiding scrollbar oscillation
		width = 485;
		fireColsResize();
		expect(colsEl.getAttribute('data-narrow')).toBe('true');

		// Widen to >= 500 -> exits narrow
		width = 500;
		fireColsResize();
		expect(colsEl.hasAttribute('data-narrow')).toBe(false);

		// Mutating `[data-edytor-control]` inside table must NOT wake view MO or steal external selection
		const domSel = document.getSelection()!;
		const range = document.createRange();
		range.setStart(outside.firstChild!, 0);
		range.setEnd(outside.firstChild!, 8);
		domSel.removeAllRanges();
		domSel.addRange(range);

		const resizeLayer = host.querySelector<HTMLElement>('.v9-table-resize-layer')!;
		const probe = document.createElement('div');
		resizeLayer.appendChild(probe);
		await Promise.resolve();
		await Promise.resolve();
		expect(outside.contains(domSel.anchorNode)).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello');
	});
});
