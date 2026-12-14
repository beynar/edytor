import { afterEach, describe, test, expect, vi } from 'vitest';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend, portsOf } from '../../lib/core/local.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import type { ContentRun, Editor } from '../../lib/core/types.js';
import { createFindController, findMatches } from '../../lib/plugins/find.js';
import { inputRulesPlugin } from '../../lib/plugins/inputRules.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import { markdownShortcutsPlugin } from '../../lib/plugins/markdownShortcuts.js';
import { insertTable, tablePlugin } from '../../lib/plugins/table.js';
import { domToPoint } from '../../lib/view/domSelection.js';
import { createView } from '../../lib/view/view.js';
import { blocksSelection, caret, point, rangeSelection } from '../../lib/core/selection.js';
import { pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';

describe.each(['local', 'crdt'])('content integrity (%s)', (kind) => {
	const make = kind === 'local' ? createLocalBackend : createCrdtBackend;
	let editor: Editor;
	afterEach(() => editor.destroy());
	const search = (runs: ContentRun[]) => {
		editor = createEditor({
			backend: make({ initial: { children: [{ id: 'p', type: 'paragraph', runs }] } }),
			plugins: [richTextPlugin()]
		});
		const f = createFindController(editor);
		f.open();
		return f;
	};
	test.each(['->', '📌'])('undo a replacement of %s inserted in the same transaction', (draft) => {
		editor = createEditor({
			backend: make({
				initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'hel!' }] }] }
			})
		});
		const before = editor.doc.toJSON();
		editor.transact((tx) => {
			tx.splice('p', 3, 0, draft);
			tx.splice('p', 3, draft.length, '→');
		});
		expect(editor.doc.textOf('p')).toBe('hel→!');
		expect(editor.undo()).toBe(true);
		expect(editor.doc.toJSON()).toEqual(before);
		expect(editor.redo()).toBe(true);
		expect(editor.doc.textOf('p')).toBe('hel→!');
	});
	test.each(['next', 'requery', 'close', 'removed'])(
		'reveal refreshes the match before replacing across a mention (%s)',
		(mode) => {
			editor = createEditor({
				backend: make({
					initial: {
						children: [
							{
								id: 't',
								type: 'toggle',
								data: { open: false },
								children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'needle' }] }]
							}
						]
					}
				}),
				plugins: [
					richTextPlugin(),
					() => ({
						onBeforeCommit(tx) {
							if (tx.ops.some((op) => op.op === 'patch' && op.target === 't' && op.data?.open))
								tx.splice('p', 0, mode === 'removed' ? 6 : 0, {
									type: 'mention',
									id: 'm',
									data: { label: 'Jane' }
								});
						}
					})
				]
			});
			const f = createFindController(editor);
			f.open();
			f.setQuery('needle');
			if (mode === 'removed') {
				expect(f.next()).toBeNull();
				expect(f.state().matches).toHaveLength(0);
				expect(editor.doc.textOf('p')).toBe('\ufffc');
				f.destroy();
				return;
			}
			if (mode === 'close') f.close();
			else expect(f.next()?.start).toBe(1);
			expect(editor.selection).toMatchObject({ anchor: point('p', 1), focus: point('p', 7) });
			const requery = mode === 'requery';
			expect(editor.doc.textOf('p')).toBe('\ufffcneedle');
			if (requery) f.setQuery('nee');
			expect(f.replaceAll('N')).toBe(1);
			expect(editor.doc.textOf('p')).toBe(requery ? '\ufffcNdle' : '\ufffcN');
			expect(editor.doc.block('p')!.runs[0]).toMatchObject({ atom: true, id: 'm' });
			f.destroy();
		}
	);
	test('ragged TSV keeps the literal text instead of expanding thousands of padding cells', () => {
		editor = createEditor({ backend: make(), plugins: [richTextPlugin(), tablePlugin()] });
		const t = insertTable(editor, 2, 2)!;
		const rows = editor.doc.children(t);
		const ids = editor.doc.children(rows[0]!);
		editor.transact((tx) => tx.splice(ids[1]!, 0, 0, 'keep'));
		editor.setSelection(blocksSelection(ids));
		const plain = '\t'.repeat(100) + '\n'.repeat(101);
		expect(
			pasteDataTransfer(
				editor,
				{ getData: (type: string) => (type === 'text/plain' ? plain : '') } as DataTransfer,
				{ plainOnly: true }
			)
		).toBe(true);
		expect(editor.doc.children(t)).toHaveLength(2);
		expect(editor.doc.children(rows[0]!)).toHaveLength(2);
		expect(editor.doc.textOf(ids[0]!)).toBe(plain);
		// Multi-cell fallback replaces the selected rectangle, clearing secondary cells.
		expect(editor.doc.textOf(ids[1]!)).toBe('');
	});
	test('tab-separated paste with trailing newline into a 1-column multi-row selection preserves the next row', () => {
		editor = createEditor({ backend: make(), plugins: [richTextPlugin(), tablePlugin()] });
		const t = insertTable(editor, 3, 2)!;
		const rows = editor.doc.children(t);
		const cells = rows.map((r) => editor.doc.children(r));
		editor.transact((tx) => {
			tx.splice(cells[0]![0]!, 0, 0, 'A0');
			tx.splice(cells[0]![1]!, 0, 0, 'A1');
			tx.splice(cells[1]![0]!, 0, 0, 'B0');
			tx.splice(cells[1]![1]!, 0, 0, 'B1');
		});
		editor.setSelection(blocksSelection([cells[0]![0]!, cells[1]![0]!]));
		expect(
			pasteDataTransfer(
				editor,
				{ getData: (type: string) => (type === 'text/plain' ? 'X\tY\n' : '') } as DataTransfer,
				{ plainOnly: true }
			)
		).toBe(true);
		expect(editor.doc.textOf(cells[0]![0]!)).toBe('X');
		expect(editor.doc.textOf(cells[0]![1]!)).toBe('Y');
		expect(editor.doc.textOf(cells[1]![0]!)).toBe('B0');
		expect(editor.doc.textOf(cells[1]![1]!)).toBe('B1');
	});
	test('single-cell plain-text copy/paste preserves quotes and newlines without CSV wrapping', () => {
		editor = createEditor({ backend: make(), plugins: [richTextPlugin(), tablePlugin()] });
		const t = insertTable(editor, 1, 2)!;
		const [c0, c1] = editor.doc.children(editor.doc.children(t)[0]!);
		editor.transact((tx) => tx.splice(c0!, 0, 0, 'A"B'));
		editor.setSelection(blocksSelection([c0!]));
		const data = serializeSelection(editor)!;
		expect(data.plain).toBe('A"B');
		editor.setSelection(blocksSelection([c1!]));
		expect(
			pasteDataTransfer(
				editor,
				{ getData: (type: string) => (type === 'text/plain' ? data.plain : '') } as DataTransfer,
				{ plainOnly: true }
			)
		).toBe(true);
		expect(editor.doc.textOf(c1!)).toBe('A"B');
	});
	test('identity replacement preserves the mention, marks and history', () => {
		const f = search([
			{ text: 'A', marks: { bold: true } },
			{ atom: true, id: 'm', type: 'mention', data: { label: 'Lou' } },
			{ text: 'B' }
		]);
		const before = editor.doc.block('p')!.runs;
		f.setQuery('A.B', { regex: true });
		f.replaceAll('$&');
		expect(editor.doc.block('p')!.runs).toEqual(before);
		expect(editor.backend.canUndo()).toBe(false);
	});
	test('a capture outside the match must not turn an atom into plain text', () => {
		const f = search([
			{ text: 'A' },
			{ atom: true, id: 'm', type: 'mention', data: { label: 'Lou' } },
			{ text: 'B' }
		]);
		f.setQuery('(?<=(.))B', { regex: true });
		expect(f.replaceAll('$1')).toBe(0);
		expect(editor.doc.textOf('p')).toBe('A\uFFFCB');
		expect(editor.backend.canUndo()).toBe(false);
	});
	test.each([
		'commit',
		'cancel',
		'remote',
		'blur',
		'zwsp',
		'split',
		'replace',
		'veto',
		'replace-blur',
		'prepend-blur',
		'sibling-blur',
		'split-blur'
	])('empty IME host handles %s without persisting its filler', (mode) => {
		editor = createEditor({
			backend: make({ initial: { children: [{ id: 'p', type: 'paragraph' }] } }),
			plugins: [
				richTextPlugin(),
				() => ({ onBeforeCommit: () => (mode === 'veto' ? false : undefined) })
			]
		});
		const host = document.createElement('div');
		document.body.append(host);
		const view = createView(editor, host);
		try {
			document.getSelection()?.removeAllRanges();
			editor.setSelection(caret('p', 0));
			const content = view.renderer.contentOf('p')!;
			expect(content.firstChild?.nodeName).toBe('BR');
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			const pinned = document.getSelection()!.anchorNode as Text;
			expect(pinned.data).toBe('\u200B');
			const input = [
				'zwsp',
				'split',
				'replace',
				'replace-blur',
				'prepend-blur',
				'split-blur'
			].includes(mode)
				? '日\u200B本'
				: '日';
			if (mode === 'sibling-blur') {
				const sibling = document.createTextNode(input);
				content.append(sibling);
				document.getSelection()!.collapse(sibling, input.length);
				host.dispatchEvent(
					new InputEvent('input', {
						inputType: 'insertCompositionText',
						data: input,
						isComposing: true
					})
				);
				expect(content.textContent).toBe(input);
				expect(document.getSelection()!.focusNode).toBe(sibling);
			} else if (mode.startsWith('replace')) pinned.data = input;
			else if (mode === 'prepend-blur') pinned.insertData(0, input);
			else if (mode.startsWith('split')) {
				pinned.appendData(input[0]!);
				pinned.after(input.slice(1));
			} else if (mode === 'veto') content.replaceChildren(input);
			else pinned.appendData(input);
			if (mode === 'prepend-blur' || mode === 'split-blur') {
				const node = pinned.nextSibling ?? pinned;
				expect(domToPoint(host, node, node.textContent!.length)).toEqual({
					block: 'p',
					offset: input.length
				});
			}
			expect(editor.doc.textOf('p')).toBe('');
			if (mode === 'remote')
				editor.backend.commit(
					[{ op: 'splice', block: 'p', offset: 0, ins: 'R', del: 0 }],
					'remote'
				);
			if (mode === 'cancel') pinned.data = '\u200B';
			host.dispatchEvent(
				mode.endsWith('blur')
					? new Event('blur')
					: new CompositionEvent('compositionend', { data: mode === 'cancel' ? '' : input })
			);
			const text = editor.doc.textOf('p');
			if (mode === 'remote') expect([...text].sort()).toEqual(['R', '日']);
			else expect(text).toBe(mode === 'cancel' || mode === 'veto' ? '' : input);
			expect(content.textContent).toBe(text);
			if (mode === 'commit') expect(content.firstChild).toBe(pinned);
			if (mode === 'cancel' || mode === 'veto') expect(editor.backend.canUndo()).toBe(false);
			else {
				expect(editor.undo()).toBe(true);
				expect(editor.doc.textOf('p')).toBe(mode === 'remote' ? 'R' : '');
				expect(editor.redo()).toBe(true);
				expect(editor.doc.textOf('p')).toBe(text);
			}
		} finally {
			view.destroy();
			host.remove();
		}
	});
	test.each(kind === 'crdt' ? ['delete', 'merge'] : ['delete'])(
		'a late composition follows only a surviving anchor after remote %s',
		(action) => {
			editor = createEditor({
				backend: make({
					initial: {
						children: [
							{ id: 'a', type: 'paragraph', runs: [{ text: 'alpha' }] },
							{ id: 'b', type: 'paragraph', runs: [{ text: 'beta' }] }
						]
					}
				})
			});
			const host = document.body.appendChild(document.createElement('div'));
			host.tabIndex = 0;
			const view = createView(editor, host);
			try {
				host.focus();
				editor.setSelection(caret('b', 4));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				view.renderer.contentOf('b')!.textContent = 'betan';
				if (action === 'merge') {
					editor.transact((tx) => tx.merge('b', 'a'), 'remote');
					expect(document.activeElement).toBe(host);
					host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
					expect(editor.doc.textOf('a')).toBe('alphabeta日');
					return;
				}
				editor.transact((tx) => tx.remove(['b']), 'remote');
				expect(document.activeElement).not.toBe(host);
				expect(editor.selection).toBeNull();
				host.dispatchEvent(new CompositionEvent('compositionend', { data: 'n' }));
				expect(editor.doc.textOf('a')).toBe('alpha');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	);
	test.each(['retype', 'move', 'unrelated', 'destroy', 'cancel', 'void'])(
		'a remote %s during an IME preview respects the composition target',
		async (action) => {
			editor = createEditor({
				backend: make({
					initial: {
						children: ['a', 'b', 'c'].map((id) => ({ id, type: 'paragraph', runs: [{ text: id }] }))
					}
				}),
				plugins: [richTextPlugin()]
			});
			const host = document.body.appendChild(document.createElement('div'));
			const view = createView(editor, host);
			try {
				document.getSelection()?.removeAllRanges();
				editor.setSelection(caret('b', 1));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				view.renderer.contentOf('b')!.textContent = 'bn';
				host.dispatchEvent(
					new InputEvent('input', {
						inputType: 'insertCompositionText',
						data: 'n',
						isComposing: true
					})
				);
				editor.transact((tx) => {
					if (action === 'move' || action === 'destroy' || action === 'cancel')
						tx.move(['b'], null, 3);
					else if (action === 'retype' || action === 'void')
						tx.patch('b', { type: action === 'void' ? 'divider' : 'quote' });
					else tx.insert(null, 0, [{ id: 'p', type: 'paragraph' }]);
				}, 'remote');
				if (action === 'destroy') view.destroy();
				if (action === 'cancel')
					host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
				await Promise.resolve();
				if (action === 'void') {
					expect(editor.doc.textOf('a')).toBe('a');
					expect(editor.backend.canUndo()).toBe(false);
				} else if (action === 'destroy' || action === 'cancel') {
					expect(editor.doc.textOf('b')).toBe('b');
					expect(editor.backend.canUndo()).toBe(false);
				} else if (action === 'unrelated') {
					expect(host.hasAttribute('data-edytor-composing')).toBe(true);
					view.renderer.contentOf('b')!.textContent = 'b日';
					host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
					expect(editor.doc.textOf('b')).toBe('b日');
				} else {
					expect(editor.doc.textOf('b')).toBe('bn');
					expect(host.hasAttribute('data-edytor-composing')).toBe(false);
					host.dispatchEvent(new CompositionEvent('compositionend', { data: 'n' }));
					expect(editor.doc.textOf('b')).toBe('bn');
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('b')).toBe('b');
				}
			} finally {
				if (action !== 'destroy') view.destroy();
				host.remove();
			}
		}
	);
	if (kind === 'crdt')
		test('after a split a non-editable IME destination cannot redirect a commit', () => {
			editor = createEditor({
				backend: make({
					initial: { children: [{ id: 'a', type: 'paragraph', runs: [{ text: 'abc' }] }] }
				}),
				plugins: [richTextPlugin()]
			});
			const host = document.body.appendChild(document.createElement('div'));
			const view = createView(editor, host);
			try {
				document.getSelection()?.removeAllRanges();
				editor.setSelection(caret('a', 3));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				editor.transact((tx) => tx.split('a', 1, 'paragraph', 'b'), 'remote');
				editor.transact((tx) => tx.patch('b', { type: 'divider' }), 'remote');
				host.dispatchEvent(new CompositionEvent('compositionend', { data: 'x' }));
				expect(editor.doc.textOf('a')).toBe('a');
				expect(editor.backend.canUndo()).toBe(false);
			} finally {
				view.destroy();
				host.remove();
			}
		});
	test.each([
		'confirm',
		'cancel',
		'redo',
		'selection',
		'cancel-selection',
		'boundary',
		'cancel-boundary',
		'hook',
		'cancel-hook'
	])('live IME %s publishes previews and keeps their history atomic', (mode) => {
		editor = createEditor({
			plugins: mode.endsWith('hook')
				? [
						() => ({
							onBeforeCommit() {
								editor.backend.stopCapturing();
							}
						})
					]
				: [],
			backend: make({
				initial: {
					children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc', marks: { bold: true } }] }]
				}
			})
		});
		const host = document.body.appendChild(document.createElement('div'));
		const view = createView(editor, host);
		try {
			document.getSelection()?.removeAllRanges();
			if (mode === 'redo') {
				editor.transact((tx) => tx.splice('p', 3, 0, '!'));
				expect(editor.undo()).toBe(true);
			}
			const range = mode.endsWith('selection');
			editor.setSelection(range ? rangeSelection(point('p', 2), point('p', 1)) : caret('p', 1));
			const before = editor.doc.toJSON();
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			const content = view.renderer.contentOf('p')!;
			const preview = (s: string) => {
				const event = { inputType: 'insertCompositionText', data: s, isComposing: true };
				host.dispatchEvent(new InputEvent('beforeinput', event));
				content.textContent = 'a' + s + (range ? 'c' : 'bc');
				host.dispatchEvent(new InputEvent('input', event));
				expect(editor.doc.textOf('p')).toBe('a' + s + (range ? 'c' : 'bc'));
			};
			preview('に');
			if (mode.endsWith('boundary')) editor.backend.stopCapturing();
			preview('にほ');
			const cancel = mode.startsWith('cancel') || mode === 'redo';
			host.dispatchEvent(new CompositionEvent('compositionend', { data: cancel ? '' : '日本' }));
			if (cancel) {
				expect(editor.doc.toJSON()).toEqual(before);
				expect(editor.backend.canUndo()).toBe(false);
				expect(editor.backend.canRedo()).toBe(mode === 'redo');
				if (mode === 'redo') {
					expect(editor.redo()).toBe(true);
					expect(editor.doc.textOf('p')).toBe('abc!');
				}
			} else {
				const after = editor.doc.toJSON();
				expect(editor.doc.textOf('p')).toBe(range ? 'a日本c' : 'a日本bc');
				expect(editor.undo()).toBe(true);
				expect(editor.doc.toJSON()).toEqual(before);
				expect(editor.backend.canUndo()).toBe(false);
				expect(editor.redo()).toBe(true);
				expect(editor.doc.toJSON()).toEqual(after);
			}
		} finally {
			view.destroy();
			host.remove();
		}
	});
	test.each([
		'rule',
		'reconversion',
		'veto',
		'peer-rule',
		'structural-veto',
		'structural-cut-veto',
		'structural-cut'
	])('live IME respects %s without consuming the suffix', (mode) => {
		const structural = mode.startsWith('structural'),
			veto = mode.endsWith('veto'),
			peer = mode === 'peer-rule';
		editor = createEditor({
			backend: make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'hel!' }] },
						...(structural ? [{ id: 'q', type: 'paragraph', runs: [{ text: '!' }] }] : [])
					]
				}
			}),
			plugins: [
				inputRulesPlugin([
					{
						match: /->$/,
						handler: ({ tx, blockId, from }) => {
							if (peer) {
								tx.ops.length = 0;
								tx.splice(blockId, from, 0, '→');
							} else tx.splice(blockId, from, 2, '→');
						}
					}
				]),
				() => ({
					onBeforeCommit(tx) {
						if (mode.startsWith('structural-cut')) editor.backend.stopCapturing();
						if (veto && tx.ops.some((op) => op.op === 'splice' && op.ins === '日本')) return false;
					}
				})
			]
		});
		const host = document.body.appendChild(document.createElement('div'));
		const view = createView(editor, host);
		try {
			document.getSelection()?.removeAllRanges();
			const before = editor.doc.toJSON();
			editor.setSelection(
				structural ? rangeSelection(point('p', 3), point('q', 0)) : caret('p', 3)
			);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			const content = view.renderer.contentOf('p')!;
			const reconvert = mode === 'reconversion';
			for (const data of reconvert ? ['hello', 'hellos'] : [mode === 'rule' ? '->' : 'n', 'に']) {
				const event = { inputType: 'insertCompositionText', data, isComposing: true };
				const input = new InputEvent('beforeinput', event);
				const text = content.firstChild!;
				if (reconvert)
					Object.defineProperty(input, 'getTargetRanges', {
						value: () => [
							{ startContainer: text, startOffset: 0, endContainer: text, endOffset: 3 }
						]
					});
				host.dispatchEvent(input);
				content.textContent = (reconvert ? '' : 'hel') + data + '!';
				host.dispatchEvent(new InputEvent('input', event));
				if (reconvert) expect(editor.doc.textOf('p')).toBe(data + '!');
			}
			if (peer) editor.transact((tx) => tx.splice('p', 3, 1), 'remote');
			host.dispatchEvent(
				new CompositionEvent('compositionend', {
					data: peer ? '->' : reconvert ? 'hello' : '日本'
				})
			);
			expect(editor.doc.textOf('p')).toBe(
				peer ? 'hel→!' : reconvert ? 'hello!' : veto ? 'hel!' : 'hel日本!'
			);
			if (!veto) expect(editor.undo()).toBe(true);
			expect(editor.doc.textOf('p')).toBe('hel!');
			expect(editor.doc.toJSON()).toEqual(before);
			expect(editor.backend.canUndo()).toBe(false);
		} finally {
			view.destroy();
			host.remove();
		}
	});
	test.each(['undone', 'untracked', 'late commit'])(
		'IME preview (%s) cannot revoke the preceding step',
		(mode) => {
			editor = createEditor({
				plugins: [
					() => ({
						onBeforeCommit(tx) {
							if (mode === 'untracked' && tx.ops.some((op) => op.op === 'splice' && op.ins === 'n'))
								tx.origin = 'remote';
						}
					})
				],
				backend: make({
					initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'a' }] }] }
				})
			});
			const host = document.body.appendChild(document.createElement('div'));
			const view = createView(editor, host);
			try {
				document.getSelection()?.removeAllRanges();
				editor.transact((tx) => tx.splice('p', 1, 0, 'bc'));
				editor.setSelection(caret('p', 3));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				const event = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
				host.dispatchEvent(new InputEvent('beforeinput', event));
				view.renderer.contentOf('p')!.textContent = 'abcn';
				host.dispatchEvent(new InputEvent('input', event));
				if (mode !== 'untracked') {
					expect(editor.doc.textOf('p')).toBe('abcn');
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p')).toBe('abc');
				}
				host.dispatchEvent(
					new CompositionEvent('compositionend', { data: mode === 'late commit' ? '日' : '' })
				);
				expect(editor.doc.textOf('p')).toBe('abc');
				expect(editor.undo()).toBe(true);
				expect(editor.doc.textOf('p')).toBe('a');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	);
	test.each(['drift', 'before', 'inside', 'delete', 'replace', 'cancel-peer'])(
		'live IME keeps unrelated text after %s',
		(mode) => {
			editor = createEditor({
				backend: make({
					initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] }
				})
			});
			const host = document.body.appendChild(document.createElement('div'));
			const view = createView(editor, host);
			try {
				document.getSelection()?.removeAllRanges();
				editor.setSelection(caret('p', 2));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				const content = view.renderer.contentOf('p')!;
				const preview = (s: string) => {
					const event = { inputType: 'insertCompositionText', data: s, isComposing: true };
					host.dispatchEvent(new InputEvent('beforeinput', event));
					content.textContent = 'ab' + s + 'cd';
					host.dispatchEvent(new InputEvent('input', event));
				};
				if (mode === 'drift') editor.setSelection(caret('p', 0));
				preview('ni');
				expect(editor.doc.textOf('p')).toBe('abnicd');
				const del = mode === 'delete' || mode === 'replace';
				const other = mode === 'drift' || mode === 'delete' ? '' : mode === 'replace' ? 'ni' : 'X';
				if (mode !== 'drift')
					editor.transact(
						(tx) => tx.splice('p', mode === 'inside' ? 3 : 2, del ? 2 : 0, other || undefined),
						'remote'
					);
				if (mode === 'before') preview('nih');
				const cancel = mode === 'cancel-peer';
				host.dispatchEvent(new CompositionEvent('compositionend', { data: cancel ? '' : '日' }));
				const original = 'ab' + other + 'cd';
				expect(editor.doc.textOf('p')).toBe(
					cancel
						? original
						: mode === 'inside' || mode === 'replace'
							? 'ab日' + other + 'cd'
							: 'ab' + other + '日cd'
				);
				if (!cancel) {
					editor.undo();
					expect(editor.doc.textOf('p')).toBe(original);
				}
			} finally {
				view.destroy();
				host.remove();
			}
		}
	);
	test.each(['prefix', 'suffix', 'both'])(
		'undo a structural IME commit after a foreign %s edit',
		(mode) => {
			editor = createEditor({
				backend: make({
					initial: {
						children: [
							{ id: 'p', type: 'paragraph', runs: [{ text: 'helX' }] },
							{ id: 'q', type: 'paragraph', runs: [{ text: 'WY' }] }
						]
					}
				})
			});
			const host = document.body.appendChild(document.createElement('div'));
			const view = createView(editor, host);
			try {
				document.getSelection()?.removeAllRanges();
				editor.setSelection(rangeSelection(point('q', 1), point('p', 3)));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				expect(editor.doc.textOf('p')).toBe('helY');
				const preview = (data: string) => {
					const event = { inputType: 'insertCompositionText', data, isComposing: true };
					host.dispatchEvent(new InputEvent('beforeinput', event));
					view.renderer.contentOf('p')!.textContent = 'hel' + data + 'Y';
					host.dispatchEvent(new InputEvent('input', event));
				};
				preview('n');
				expect(editor.doc.textOf('p')).toBe('helnY');
				if (mode !== 'suffix') editor.transact((tx) => tx.splice('p', 0, 0, 'A'), 'remote');
				if (mode === 'both') preview('ni');
				if (mode !== 'prefix')
					editor.transact((tx) => tx.splice('p', editor.doc.lengthOf('p'), 0, 'B'), 'remote');
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				const prefix = mode === 'suffix' ? '' : 'A',
					suffix = mode === 'prefix' ? '' : 'B';
				expect(editor.doc.textOf('p')).toBe(prefix + 'hel日Y' + suffix);
				const after = editor.doc.toJSON();
				expect(editor.undo()).toBe(true);
				expect(editor.doc.order().map((id) => editor.doc.textOf(id))).toEqual([
					prefix + 'helX',
					'WY' + suffix
				]);
				expect(editor.redo()).toBe(true);
				expect(editor.doc.toJSON()).toEqual(after);
			} finally {
				view.destroy();
				host.remove();
			}
		}
	);
	test('a ten-second pause before committing across blocks still takes one undo', () => {
		editor = createEditor({
			backend: make({
				initial: {
					children: [
						{ id: 'a', type: 'paragraph', runs: [{ text: 'first' }] },
						{ id: 'b', type: 'paragraph', runs: [{ text: 'last' }] }
					]
				}
			})
		});
		const host = document.body.appendChild(document.createElement('div'));
		const view = createView(editor, host);
		const start = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			document.getSelection()?.removeAllRanges();
			const range = rangeSelection({ block: 'b', offset: 2 }, { block: 'a', offset: 2 });
			editor.setSelection(range);
			const before = editor.doc.toJSON();
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			expect(editor.doc.textOf('a')).toBe('fist');
			clock.mockReturnValue(start + 10000);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(editor.doc.textOf('a')).toBe('fi日st');
			const after = editor.doc.toJSON();
			expect(editor.undo()).toBe(true);
			expect(editor.doc.toJSON()).toEqual(before);
			expect(editor.selection).toEqual(range);
			expect(editor.redo()).toBe(true);
			expect(editor.doc.toJSON()).toEqual(after);
		} finally {
			clock.mockRestore();
			view.destroy();
			host.remove();
		}
	});
	test('an IME commit preserves a remotely substituted mention with the same placeholder', () => {
		search([
			{ text: 'Ax' },
			{ atom: true, id: 'm', type: 'mention', data: { label: 'Lou' } },
			{ text: 'yB' }
		]);
		const host = document.createElement('div');
		document.body.append(host);
		const view = createView(editor, host);
		try {
			document.getSelection()?.removeAllRanges();
			editor.setSelection(rangeSelection({ block: 'p', offset: 4 }, { block: 'p', offset: 1 }));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			editor.backend.commit(
				[
					{
						op: 'splice',
						block: 'p',
						offset: 2,
						ins: { id: 'm2', type: 'mention', data: { label: 'New' } },
						del: 1
					}
				],
				'remote'
			);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(editor.doc.textOf('p')).toBe('A日x\uFFFCyB');
			expect(editor.doc.block('p')!.runs).toContainEqual(expect.objectContaining({ id: 'm2' }));
		} finally {
			view.destroy();
			host.remove();
		}
	});
	test.each(['cancel', 'blur', 'remote'])(
		'IME over an atom handles %s without losing neighbouring text',
		(mode) => {
			search([
				{ text: 'A' },
				{ atom: true, id: 'm', type: 'mention', data: { label: 'Lou' } },
				{ text: 'B' }
			]);
			const host = document.createElement('div');
			document.body.append(host);
			const view = createView(editor, host);
			try {
				document.getSelection()?.removeAllRanges();
				editor.setSelection(rangeSelection({ block: 'p', offset: 2 }, { block: 'p', offset: 1 }));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				if (mode === 'remote')
					editor.backend.commit(
						[{ op: 'splice', block: 'p', offset: 0, ins: 'R', del: 0 }],
						'remote'
					);
				host.dispatchEvent(
					mode === 'blur'
						? new FocusEvent('blur')
						: new CompositionEvent('compositionend', { data: mode === 'cancel' ? '' : '日' })
				);
				expect(editor.doc.textOf('p')).toBe(mode === 'remote' ? 'RA日B' : 'A\uFFFCB');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	);
	test.each([false, true])(
		'IME replacement and one undo restore a reversed inline selection (atom %s)',
		(atom) => {
			search([
				{ text: 'A' },
				atom ? { atom: true, id: 'm', type: 'mention', data: { label: 'Lou' } } : { text: 'x' },
				{ text: 'B' }
			]);
			const host = document.createElement('div');
			document.body.append(host);
			const view = createView(editor, host);
			const before = editor.doc.block('p')!.runs;
			try {
				const sel = rangeSelection({ block: 'p', offset: 2 }, { block: 'p', offset: 1 });
				editor.setSelection(sel);
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '日本' }));
				expect(editor.doc.textOf('p')).toBe('A日本B');
				editor.undo();
				expect(editor.doc.block('p')!.runs).toEqual(before);
				expect(editor.selection).toEqual(sel);
				editor.redo();
				expect(editor.doc.textOf('p')).toBe('A日本B');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	);
	test.each(['🙂', '👩‍💻', 'e\u0301', '🇫🇷'])(
		'Mac Ctrl+T transposes the full grapheme %s',
		(cluster) => {
			search([{ text: 'a' + cluster }]);
			const host = document.createElement('div');
			document.body.append(host);
			const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
			const view = createView(editor, host);
			try {
				editor.setSelection(caret('p', 1 + cluster.length));
				host.dispatchEvent(
					new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true, cancelable: true })
				);
				expect(editor.doc.textOf('p')).toBe(cluster + 'a');
			} finally {
				view.destroy();
				host.remove();
				platform.mockRestore();
			}
		}
	);
	test('identity does not collapse formatting and skips to the next hit', () => {
		const f = search([
			{ text: 'prix ' },
			{ text: '4', marks: { bold: true } },
			{ text: '2', marks: { italic: true } },
			{ text: ' € 43 €' }
		]);
		const before = editor.doc.toJSON();
		f.setQuery('(?<= )([0-9]+)(?= €)', { regex: true });
		expect(f.replace('$1')).toBe(false);
		expect(f.state().active?.text).toBe('43');
		expect(editor.doc.toJSON()).toEqual(before);
		expect(editor.backend.canUndo()).toBe(false);
	});
	test('legacy regex syntax keeps matching punctuation', () => {
		search([{ text: '@#:=," a{]' }]);
		for (const token of ['\\@', '\\#', '\\:', '\\=', '\\,', '\\"', '\\ ', 'a{', ']'])
			expect(findMatches(editor.doc, token, { regex: true }), token).toHaveLength(1);
	});
	test('legacy escaped punctuation and exact captures', () => {
		const f = search([{ text: 'a-b_c' }]);
		for (const token of ['\\-', '\\_'])
			expect(findMatches(editor.doc, token, { regex: true })).toHaveLength(1);
		f.setQuery('(?<left>a)-(b)', { regex: true });
		expect(f.replaceAll('$2-$<left>')).toBe(1);
		expect(editor.doc.textOf('p')).toBe('b-a_c');
	});
	test.each(['html', 'markdown'])(
		'paste %s retains marks and Unicode through undo and redo',
		(format) => {
			editor = createEditor({
				backend: make({ initial: { children: [{ id: 'p', type: 'paragraph' }] } }),
				plugins: [richTextPlugin(), markdownShortcutsPlugin()]
			});
			editor.setSelection(caret('p', 0));
			const text = 'cafe\u0301 שלום 👨‍👧‍👧 東京';
			const mime = format === 'html' ? 'text/html' : 'text/plain';
			expect(
				pasteDataTransfer(editor, {
					getData: (type: string) =>
						type === mime
							? format === 'html'
								? '<strong>' + text + '</strong>'
								: '**' + text + '**'
							: ''
				} as DataTransfer)
			).toBe(true);
			expect(editor.doc.textOf('p')).toBe(text);
			expect(editor.doc.marksAt({ block: 'p', offset: 1 }).bold).toBe(true);
			const post = editor.doc.toJSON();
			expect(editor.undo()).toBe(true);
			expect(editor.doc.textOf('p')).toBe('');
			expect(editor.redo()).toBe(true);
			expect(editor.doc.toJSON()).toEqual(post);
		}
	);
	test('regex consumes a complete Unicode code point and skips empty matches', () => {
		const f = search([{ text: '🙂!' }]);
		f.setQuery('^.', { regex: true });
		expect(f.replaceAll('X')).toBe(1);
		expect(editor.doc.textOf('p')).toBe('X!');
		editor.backend.undo();
		expect(editor.doc.textOf('p')).toBe('🙂!');
		expect(findMatches(editor.doc, '(?=.)', { regex: true })).toEqual([]);
	});
	test('replacement evaluates assertions and captures against the original block', () => {
		const f = search([{ text: 'prix 42 € et 43 €' }]);
		f.setQuery('(?<= )([0-9]+)(?= €)', { regex: true });
		expect(f.replaceAll('USD $1')).toBe(2);
		expect(editor.doc.textOf('p')).toBe('prix USD 42 € et USD 43 €');
		editor.backend.undo();
		expect(editor.doc.textOf('p')).toBe('prix 42 € et 43 €');
		editor.backend.redo();
		expect(editor.doc.textOf('p')).toBe('prix USD 42 € et USD 43 €');
	});
	test('whole words include Unicode letters and combining marks', () => {
		search([{ text: 'été café cafe\u0301 שלום مرحبا 東京' }]);
		for (const q of ['été', 'café', 'cafe\u0301', 'שלום', 'مرحبا', '東京'])
			expect(findMatches(editor.doc, q, { wholeWord: true }), q).toHaveLength(1);
		for (const q of ['caf', 'cafe', 'של', 'مر'])
			expect(findMatches(editor.doc, q, { wholeWord: true }), q).toHaveLength(0);
	});
	test.each([
		[0, 1, 2, 3],
		[0, 2],
		[1, 3]
	])(
		'plain TSV round trip retains cell boundaries and quoted values %i',
		(...indices: number[]) => {
			const ids = ['a', 'b', 'c', 'd'],
				values = ['A', 'B\nC', '"D"', 'E\tF'];
			editor = createEditor({
				backend: make({
					initial: {
						children: [
							{
								id: 'T',
								type: 'table',
								data: { columns: [{ id: 'x' }, { id: 'y' }] },
								children: [0, 1].map((r) => ({
									type: 'tableRow',
									id: 'r' + r,
									children: ['x', 'y'].map((column, c) => ({
										type: 'tableCell',
										id: ids[2 * r + c]!,
										data: { column },
										runs: [{ text: values[2 * r + c]! }]
									}))
								}))
							}
						]
					}
				}),
				plugins: [richTextPlugin(), tablePlugin()]
			});
			editor.setSelection(blocksSelection(indices.map((i) => ids[i]!)));
			const plain = serializeSelection(editor)!.plain;
			// A no-op paste must not pass a round trip just because the source
			// cells already contain the expected text.
			editor.transact((tx) => {
				for (const i of indices) tx.splice(ids[i]!, 0, values[i]!.length, 'old');
			});
			editor.backend.stopCapturing();
			const before = editor.doc.toJSON();
			expect(
				pasteDataTransfer(editor, {
					getData: (type: string) => (type === 'text/plain' ? plain : '')
				} as DataTransfer)
			).toBe(true);
			expect(ids.map((id) => editor.doc.textOf(id))).toEqual(values);
			const after = editor.doc.toJSON();
			expect(editor.undo()).toBe(true);
			expect(editor.doc.toJSON()).toEqual(before);
			expect(editor.redo()).toBe(true);
			expect(editor.doc.toJSON()).toEqual(after);
			editor.setSelection(caret('a', 1));
			pasteDataTransfer(editor, {
				getData: (type: string) => (type === 'text/plain' ? 'X\tY' : '')
			} as DataTransfer);
			expect(editor.doc.textOf('a')).toBe('AX\tY');
			expect(editor.doc.textOf('b')).toBe(values[1]);
		}
	);
});

test('undo of one typing burst restores the touched block once', () => {
	const backend = createLocalBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'A' }] }] },
		captureTimeout: 60000
	});
	try {
		for (let i = 0; i < 200; i++)
			backend.commit([{ op: 'splice', block: 'p', offset: i + 1, del: 0, ins: 'x' }]);
		const clone = vi.spyOn(globalThis, 'structuredClone');
		try {
			backend.undo();
			expect(
				clone.mock.calls.filter(([value]) => (value as { id?: string })?.id === 'p').length
			).toBeLessThanOrEqual(1);
		} finally {
			clone.mockRestore();
		}
		expect(backend.textOf('p')).toBe('A');
		backend.redo();
		expect(backend.textOf('p')).toBe('A' + 'x'.repeat(200));
	} finally {
		backend.destroy();
	}
});

test('captured structural history swaps roots, subtree and document data atomically', () => {
	const b = createLocalBackend({
		initial: {
			children: [
				{ id: 'p', type: 'paragraph' },
				{ id: 'q', type: 'paragraph' }
			]
		},
		captureTimeout: 60000
	});
	try {
		const before = b.toJSON();
		b.commit([{ op: 'move', parent: 'p', index: 0, ids: ['q'] }]);
		b.commit([{ op: 'insert', parent: null, index: 1, blocks: [{ id: 'r', type: 'paragraph' }] }]);
		b.commit([{ op: 'patch', target: null, data: { title: 'draft' } }]);
		b.commit([{ op: 'patch', target: 'q', data: { checked: true } }], 'media-upload');
		const after = b.toJSON();
		for (let i = 0; i < 3; i++) {
			expect(b.undo()).toBeTruthy();
			expect(b.children(null)).toEqual(['p', 'q']);
			expect(b.docData()).toEqual(before.data ?? {});
			expect(b.block('q')?.data.checked).toBe(true);
			expect(b.canUndo()).toBe(false);
			expect(b.redo()).toBeTruthy();
			expect(b.toJSON()).toEqual(after);
		}
	} finally {
		b.destroy();
	}
});

test('undoing format preserves a child moved by an untracked merge (4635)', () => {
	const doc = createLocalBackend({
		initial: {
			children: [
				{ id: 'a', type: 'paragraph' },
				{
					id: 'b',
					type: 'paragraph',
					children: [{ id: 'c', type: 'paragraph', runs: [{ text: 'kid' }] }]
				}
			]
		}
	});
	doc.commit([{ op: 'format', block: 'c', offset: 0, len: 2, marks: { bold: true } }], 'local');
	doc.commit([{ op: 'merge', from: 'b', into: 'a' }], 'remote');
	doc.undo();
	expect(doc.parentOf('c')).toBe('a');
	doc.commit([{ op: 'split', block: 'c', offset: 2, newId: 'n' }], 'local');
	expect(doc.children('a')).toEqual(['c', 'n']);
	expect(doc.textOf('c') + doc.textOf('n')).toBe('kid');
});

test('cancelled IME target ranges release the local anchor on every attempt', () => {
	const backend = createLocalBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
	});
	const editor = createEditor({ backend, plugins: [richTextPlugin()] });
	const host = document.createElement('div');
	document.body.append(host);
	const view = createView(editor, host);
	const anchors = portsOf(backend).anchors as Set<unknown>;
	try {
		editor.setSelection(caret('p', 1));
		const count = anchors.size;
		for (let i = 0; i < 20; i++) {
			const text = view.renderer.contentOf('p')!.firstChild!;
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			const input = new InputEvent('beforeinput', {
				inputType: 'insertCompositionText',
				data: '仮'
			});
			Object.defineProperty(input, 'getTargetRanges', {
				value: () => [{ startContainer: text, startOffset: 1, endContainer: text, endOffset: 1 }]
			});
			host.dispatchEvent(input);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		}
		expect(anchors.size).toBe(count);
	} finally {
		view.destroy();
		host.remove();
		editor.destroy();
	}
});

test('cancelling an IME preview preserves text with local history disabled', () => {
	const backend = createLocalBackend({
		historyLimit: 0,
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
	});
	const editor = createEditor({ backend });
	const host = document.body.appendChild(document.createElement('div'));
	const view = createView(editor, host);
	try {
		document.getSelection()?.removeAllRanges();
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const event = { inputType: 'insertCompositionText', data: '仮', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', event));
		const el = view.renderer.contentOf('p')!;
		el.textContent = 'a仮bc';
		host.dispatchEvent(new InputEvent('input', event));
		el.textContent = 'abc';
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(backend.textOf('p')).toBe('abc');
		expect(backend.canUndo()).toBe(false);
	} finally {
		view.destroy();
		host.remove();
		editor.destroy();
	}
});

test.each(['', '日本'])('reopening a provisional IME snapshot then replaying %j', (data) => {
	const source = createCrdtBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
	});
	const reopened = createCrdtBackend();
	const ed = createEditor({ backend: source });
	const host = document.body.appendChild(document.createElement('div'));
	const view = createView(ed, host);
	try {
		document.getSelection()?.removeAllRanges();
		ed.setSelection(rangeSelection(point('p', 2), point('p', 1)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const event = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', event));
		view.renderer.contentOf('p')!.textContent = 'aにc';
		host.dispatchEvent(new InputEvent('input', event));
		const saved = source.encodeState();
		reopened.applyUpdate(saved);
		expect(reopened.textOf('p')).toBe('aにc');
		expect(reopened.canUndo()).toBe(false);
		host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		reopened.applyUpdate(source.encodeState());
		reopened.applyUpdate(saved);
		expect(reopened.textOf('p')).toBe(data ? 'a日本c' : 'abc');
		expect(reopened.toJSON()).toEqual(source.toJSON());
		expect(reopened.canUndo()).toBe(false);
	} finally {
		view.destroy();
		host.remove();
		ed.destroy();
		reopened.destroy();
	}
});
