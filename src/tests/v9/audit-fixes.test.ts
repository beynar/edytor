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
	toggleMark,
	unnestBlock
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	commentsPlugin,
	createCommentsController,
	parseCommentIds
} from '../../lib/plugins/comments.js';
import { columnsPlugin } from '../../lib/plugins/columns.js';
import { equationPlugin } from '../../lib/plugins/equation.js';
import { insertUploadedFiles, mediaPlugin } from '../../lib/plugins/media.js';
import { createSuggestionsController, suggestionsPlugin } from '../../lib/plugins/suggestions.js';
import { createTocController } from '../../lib/plugins/toc.js';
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
