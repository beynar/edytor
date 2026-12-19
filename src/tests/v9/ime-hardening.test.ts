import { inputRulesPlugin } from '../../lib/plugins/inputRules.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';
import type {
	ChangeReport,
	DocBackend,
	JsonDoc,
	Op,
	Plugin,
	Selection
} from '../../lib/core/types.js';
import { expect, test, onTestFinished, vi } from 'vitest';
import fc from 'fast-check';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { blocksSelection, caret, point, rangeSelection } from '../../lib/core/selection.js';
import { insertText, splitBlock } from '../../lib/commands/text.js';
import {
	EDYTOR_FRAGMENT_MIME,
	moveTextRange,
	pasteDataTransfer,
	serializeSelection
} from '../../lib/commands/clipboard.js';
import { Y } from '../../lib/crdt/engine.js';
import { createView } from '../../lib/view/view.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import { tablePlugin } from '../../lib/plugins/table.js';
import { codePlugin } from '../../lib/plugins/code.js';
import { portsOf } from '../../lib/core/local.js';

// A synthetic native replacement. The expected model is a splice on the
// original UTF-16 interval plus independently committed edge insertions.
const history = fc.record({
	left: fc.constantFrom('👩‍💻', 'e\u0301', 'أ', 'ש', '東京'),
	right: fc.constantFrom('é', '📌', '가', '!'),
	target: fc.constantFrom('atom', 'é', '👩‍💻', ''),
	reverse: fc.boolean(),
	previews: fc.array(fc.constantFrom('n', 'に', 'ㄅ', 'hao', '漢'), { minLength: 1, maxLength: 4 }),
	prefix: fc.boolean(),
	suffix: fc.boolean()
});
const runs = Number(import.meta.env.EDYTOR_IME_RUNS ?? 16);
const emoji = {
	left: '👩‍💻',
	right: 'é',
	target: '👩‍💻',
	reverse: false,
	previews: ['n'],
	prefix: false,
	suffix: false
} as const;
for (const [kind, make] of [
	['local', createLocalBackend],
	['crdt', createCrdtBackend]
] as const) {
	for (const finish of ['commit', 'cancel', 'veto', 'blur']) {
		test(kind + ' IME ' + finish + ' across Unicode selections and foreign edits', () => {
			expect(Number.isInteger(runs) && runs > 0).toBe(true);
			fc.assert(
				fc.property(history, (h) => {
					const mid = h.target === 'atom' ? '\ufffc' : h.target;
					const atom = { atom: true as const, id: 'M', type: 'mention', data: { label: 'Lou' } };
					const backend = make({
						initial: {
							children: [
								{
									id: 'p',
									type: 'paragraph',
									runs: [
										{ text: h.left, marks: { bold: true } },
										...(mid ? [h.target === 'atom' ? atom : { text: mid }] : []),
										{ text: h.right }
									]
								}
							]
						}
					});
					const editor = createEditor({
						backend,
						plugins: [
							richTextPlugin(),
							() => ({
								onBeforeCommit(tx) {
									if (
										finish === 'veto' &&
										tx.ops.some((op) => op.op === 'splice' && op.ins === '日本')
									)
										return false;
								}
							})
						]
					});
					const host = document.body.appendChild(document.createElement('div'));
					const view = createView(editor, host);
					try {
						document.getSelection()?.removeAllRanges();
						const a = point('p', h.left.length),
							b = point('p', h.left.length + mid.length);
						editor.setSelection(h.reverse ? rangeSelection(b, a) : rangeSelection(a, b));
						host.dispatchEvent(new CompositionEvent('compositionstart'));
						const content = view.renderer.contentOf('p')!;
						for (const [i, s] of h.previews.entries()) {
							const data = { inputType: 'insertCompositionText', data: s, isComposing: true };
							host.dispatchEvent(new InputEvent('beforeinput', data));
							content.textContent = h.left + s + h.right;
							host.dispatchEvent(new InputEvent('input', data));
							if (i === 0 && h.prefix) editor.transact((tx) => tx.splice('p', 0, 0, 'A'), 'remote');
						}
						if (h.suffix)
							editor.transact((tx) => tx.splice('p', editor.doc.lengthOf('p'), 0, 'B'), 'remote');
						const blur = finish === 'blur';
						if (blur) host.dispatchEvent(new FocusEvent('blur'));
						host.dispatchEvent(
							new CompositionEvent('compositionend', { data: finish === 'cancel' ? '' : '日本' })
						);
						// A remote change makes an unpublished DOM replacement of a mention stale on blur.
						const confirmed =
							finish === 'commit' || (blur && !(h.target === 'atom' && (h.prefix || h.suffix)));
						const before = (h.prefix ? 'A' : '') + h.left,
							after = h.right + (h.suffix ? 'B' : '');
						const written = blur ? h.previews.at(-1)! : '日本';
						const check = (done: boolean) => {
							expect(editor.doc.textOf('p')).toBe(before + (done ? written : mid) + after);
							const runs = editor.doc.block('p')!.runs;
							expect(runs.filter((r) => 'atom' in r).map((r) => r.id)).toEqual(
								h.target === 'atom' && !done ? ['M'] : []
							);
							expect(
								runs.some((r) => 'text' in r && r.text.includes(h.left) && r.marks?.bold)
							).toBe(true);
							const sel = editor.selection;
							expect(sel?.kind).toBe('range');
							if (h.target === '👩‍💻' && sel?.kind === 'range') {
								const start = before.length,
									end = start + (done ? written : mid).length;
								expect([sel.anchor.offset, sel.focus.offset]).toEqual(
									done ? [end, end] : h.reverse ? [end, start] : [start, end]
								);
							}
							if (sel?.kind === 'range')
								for (const pt of [sel.anchor, sel.focus]) {
									expect(pt.block).toBe('p');
									expect(pt.offset).toBeGreaterThanOrEqual(0);
									expect(pt.offset).toBeLessThanOrEqual(editor.doc.lengthOf('p'));
									expect(editor.doc.textOf('p').slice(0, pt.offset)).not.toMatch(
										/[\ud800-\udbff]$/
									);
								}
						};
						check(confirmed);
						if (confirmed) {
							expect(editor.undo()).toBe(true);
							check(false);
							expect(backend.canUndo()).toBe(false);
							expect(editor.redo()).toBe(true);
							check(true);
						} else expect(backend.canUndo()).toBe(false);
					} finally {
						view.destroy();
						host.remove();
						editor.destroy();
						backend.destroy();
					}
				}),
				{
					seed: 3451,
					numRuns: runs + 3,
					examples: [
						[{ ...emoji, previews: ['n'] }],
						[{ ...emoji, previews: ['n'], prefix: true, reverse: true }],
						[{ ...emoji, previews: ['n'], suffix: true }]
					]
				}
			);
		});
	}
}

const initial = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] };
function composition(backend: DocBackend, plugins: Plugin[] = []) {
	const editor = createEditor({ backend, plugins: [richTextPlugin(), ...plugins] });
	const host = document.body.appendChild(document.createElement('div'));
	const view = createView(editor, host);
	onTestFinished(() => {
		view.destroy();
		host.remove();
		editor.destroy();
		backend.destroy();
	});
	document.getSelection()?.removeAllRanges();
	let suffix = '';
	const start = () => {
		suffix = backend.textOf('p').slice(1);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
	};
	const preview = (data: string) => {
		const input = { inputType: 'insertCompositionText', data, isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', input));
		view.renderer.contentOf('p')!.textContent = 'a' + data + suffix;
		host.dispatchEvent(new InputEvent('input', input));
	};
	const end = (data: string) => {
		view.renderer.contentOf('p')!.textContent = 'a' + data + suffix;
		host.dispatchEvent(new CompositionEvent('compositionend', { data }));
	};
	return { editor, start, preview, end, host, view };
}
const arrow = (applied?: () => void) =>
	inputRulesPlugin([
		{
			match: /->$/,
			handler: ({ tx, blockId, from }) => {
				applied?.();
				tx.splice(blockId, from, 2, '→');
			}
		}
	]);
test.each(['veto', 'rule', 'progressive-rule'])(
	'forced finish selects only accepted IME text after %s',
	async (mode) => {
		const b = createCrdtBackend({ initial });
		const { start, preview, editor } = composition(b, [
			mode !== 'veto'
				? arrow()
				: () => ({
						onBeforeCommit(tx) {
							if (tx.ops.some((op) => op.op === 'splice' && op.ins === 'ni')) return false;
						}
					})
		]);
		start();
		if (mode === 'progressive-rule') preview('n');
		preview(mode !== 'veto' ? '->' : 'ni');
		editor.transact((tx) => tx.patch('p', { type: 'quote' }), 'remote');
		await Promise.resolve();
		expect(editor.selection).toMatchObject({
			anchor: point('p', 1),
			focus: point('p', mode !== 'veto' ? 2 : 1)
		});
		expect(b.textOf('p')).toBe(mode !== 'veto' ? 'a→bc' : 'abc');
	}
);
test.each(['cancel', 'accept', 'reject'])(
	'only final IME text enters suggestion history on %s',
	(mode) => {
		const b = createCrdtBackend({ initial });
		const { editor, start, preview, end } = composition(b, [
			reviewPlugin({ backend: b, user: { id: 'student' }, mode: 'suggest' })
		]);
		const review = getReviewController(editor)!;
		start();
		preview('n');
		preview('ni');
		expect(review.changes()).toHaveLength(0);
		end(mode === 'cancel' ? '' : '日');
		expect(review.changes().map((c) => c.text)).toEqual(mode === 'cancel' ? [] : ['日']);
		if (mode === 'cancel') expect(b.canUndo()).toBe(false);
		else {
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(review.changes()).toHaveLength(0);
			expect(editor.redo()).toBe(true);
			expect(b.textOf('p')).toBe('a日bc');
			expect(review.changes().map((c) => c.text)).toEqual(['日']);
		}
		if (mode === 'accept') review.acceptAll();
		if (mode === 'reject') review.rejectAll();
		expect(b.textOf('p')).toBe(mode === 'accept' ? 'a日bc' : 'abc');
	}
);
test.each([1, 2])('a peer splits the live draft at %i', (offset) => {
	const b = createCrdtBackend({ initial });
	const { editor, start, preview, host } = composition(b);
	start();
	preview('ni');
	const peer = createCrdtBackend();
	peer.applyUpdate(b.encodeState(), 'remote');
	const e = createEditor({ backend: peer });
	try {
		expect(peer.textOf('p')).toBe('anibc');
		e.transact((tx) => tx.split('p', offset, 'paragraph', 'q'));
		b.applyUpdate(peer.encodeState(), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		const texts = () => b.order().map((id) => b.textOf(id));
		expect(texts()).toEqual(['a日', 'bc']);
		peer.applyUpdate(b.encodeState(), 'remote');
		expect(peer.order().map((id) => peer.textOf(id))).toEqual(texts());
		expect(editor.undo()).toBe(true);
		expect(texts()).toEqual(['a', 'bc']);
		expect(editor.redo()).toBe(true);
		expect(texts()).toEqual(['a日', 'bc']);
	} finally {
		e.destroy();
		peer.destroy();
	}
});
test.each(['readonly', 'undo'])('local IME preserves an untracked prefix on %s', (mode) => {
	const b = createLocalBackend({ initial });
	const { editor, start, preview, end } = composition(b);
	start();
	preview('ni');
	editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
	if (mode === 'undo') editor.undo();
	else editor.readonly = true;
	end('');
	expect(b.textOf('p')).toBe('Rabc');
});
for (const [kind, make] of [
	['local', createLocalBackend],
	['crdt', createCrdtBackend]
] as const) {
	test(kind + ' progressive IME applies a final input rule', () => {
		const b = make({ initial });
		let calls = 0;
		const { editor, start, preview, end } = composition(b, [arrow(() => calls++)]);
		start();
		preview('n');
		preview('->');
		expect(calls).toBe(0);
		end('->');
		expect(calls).toBe(1);
		expect(b.textOf('p')).toBe('a→bc');
		editor.undo();
		expect(b.textOf('p')).toBe('abc');
	});
	test(kind + ' cancelled draft does not evict committed history', () => {
		const b = make({ initial });
		const { editor, host, start, preview, end } = composition(b);
		for (let i = 0; i < 200; i++) {
			b.stopCapturing();
			editor.transact((tx) => tx.splice('p', 3, 0, '!'));
		}
		start();
		preview('ni');
		end('');
		let n = 0;
		while (n < 201 && editor.undo()) n++;
		expect(n).toBe(200);
		expect(b.textOf('p')).toBe('abc');
	});
	test(kind + ' blur commits deferred input-rule preview and revokes cleared preview', () => {
		for (const empty of [false, true]) {
			const b = make({ initial });
			let calls = 0;
			const { start, preview, host } = composition(b, [arrow(() => calls++)]);
			start();
			preview('ni');
			preview(empty ? '' : '->');
			host.dispatchEvent(new FocusEvent('blur'));
			expect(b.textOf('p')).toBe(empty ? 'abc' : 'a→bc');
			expect(calls).toBe(empty ? 0 : 1);
		}
	});
	test(kind + ' blur after transitioning to readonly revokes provisional draft', () => {
		const b = make({ initial });
		const { editor, start, preview, host } = composition(b);
		start();
		preview('に');
		expect(b.textOf('p')).toBe('aにbc');
		editor.readonly = true;
		host.dispatchEvent(new FocusEvent('blur'));
		expect(b.textOf('p')).toBe('abc');
	});
	test(kind + ' tracked edit in another block during IME still strips cancelled draft', () => {
		const b = make({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		start();
		preview('に');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p2', 3, 0, '!'));
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('p2')).toBe('xyz!');
	});
	test(kind + ' cross-block IME cancel and veto at historyLimit preserve all 200 steps', () => {
		for (const veto of [false, true]) {
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'world' }] }
					]
				}
			});
			const { editor, host, preview, end } = composition(b, [
				() => ({
					onBeforeCommit(tx) {
						if (veto && tx.ops.some((op) => op.op === 'splice' && op.ins === '日本')) return false;
					}
				})
			]);
			for (let i = 0; i < 200; i++) {
				b.stopCapturing();
				editor.transact((tx) => tx.splice('q', 5, 0, '!'));
			}
			editor.setSelection(rangeSelection(point('p', 2), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('に');
			end(veto ? '日本' : '');
			expect(b.order()).toEqual(['p', 'q']);
			expect(b.textOf('p')).toBe('hello');
			let n = 0;
			while (n < 201 && editor.undo()) n++;
			expect(n).toBe(200);
			expect(b.textOf('q')).toBe('world');
		}
	});
	test(kind + ' input rule fires after intervening peer insertion inside draft', () => {
		const b = make({ initial });
		let calls = 0;
		const { editor, start, preview, end } = composition(b, [arrow(() => calls++)]);
		start();
		preview('ni');
		editor.transact((tx) => tx.splice('p', 2, 0, 'R'), 'remote');
		preview('->');
		expect(calls).toBe(0);
		end('->');
		expect(calls).toBe(1);
		expect(b.textOf('p')).toBe('a→Rbc');
	});
	test(kind + ' view.destroy during structural composition closes capture window', () => {
		const b = make({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'world' }] }
				]
			}
		});
		const editor = createEditor({ backend: b, plugins: [richTextPlugin()] });
		const host = document.body.appendChild(document.createElement('div'));
		const view = createView(editor, host);
		try {
			editor.setSelection(rangeSelection(point('p', 3), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			b.stopCapturing();
			view.destroy();
			editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
			expect(editor.undo()).toBe(true);
			expect(b.order().map((id) => b.textOf(id))).toEqual(['helrld']);
		} finally {
			host.remove();
			editor.destroy();
			b.destroy();
		}
	});
}

test('peer splitting before live draft migrates comp target, guards and confirmation (P0-2)', async () => {
	const b = createCrdtBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
	});
	const { editor, host } = composition(b);
	editor.setSelection(caret('p', 4));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const sendPreview = (data: string) => {
		const input = { inputType: 'insertCompositionText', data, isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', input));
		host.dispatchEvent(new InputEvent('input', input));
	};
	sendPreview('に');
	const peer = createCrdtBackend();
	peer.applyUpdate(b.encodeState(), 'remote');
	const pe = createEditor({ backend: peer });
	try {
		pe.transact((tx) => tx.split('p', 2, 'paragraph', 'q'));
		b.applyUpdate(peer.encodeState(), 'remote');
		sendPreview('にほん');
		peer.applyUpdate(b.encodeState(), 'remote');
		expect(peer.textOf('q')).toBe('cdにほんef');
		// Peer deletes the draft in q; confirming must still restore 'にほん'.
		pe.transact((tx) => tx.splice('q', 2, 3));
		b.applyUpdate(peer.encodeState(), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: 'にほん' }));
		expect(b.textOf('q')).toBe('cdにほんef');

		// Second sub-case: retyping q after split before draft triggers forced finish.
		editor.setSelection(caret('q', 2));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		sendPreview('に');
		peer.applyUpdate(b.encodeState(), 'remote');
		pe.transact((tx) => tx.split('q', 1, 'paragraph', 'r'));
		b.applyUpdate(peer.encodeState(), 'remote');
		sendPreview('にほん');
		peer.applyUpdate(b.encodeState(), 'remote');
		pe.transact((tx) => tx.patch('r', { type: 'quote' }));
		b.applyUpdate(peer.encodeState(), 'remote');
		await Promise.resolve();
		expect(host.getAttribute('data-edytor-composing')).toBeNull();
	} finally {
		pe.destroy();
		peer.destroy();
	}
});

test.each(['R', '😀', 'i', 'mention'] as const)(
	'forced IME finish preserves foreign %s inserted inside draft before native confirmation (P1-3)',
	async (foreign) => {
		const b = createCrdtBackend({ initial });
		const { editor, start, preview, host } = composition(b);
		start();
		preview('ni');
		const peer = createCrdtBackend();
		peer.applyUpdate(b.encodeState(), 'remote');
		const pe = createEditor({ backend: peer });
		try {
			pe.transact((tx) => {
				tx.splice(
					'p',
					2,
					0,
					foreign === 'mention' ? { id: 'm1', type: 'mention', data: { label: 'Ada' } } : foreign
				);
				tx.patch('p', { type: 'quote' });
			});
			b.applyUpdate(peer.encodeState(), 'remote');
			await Promise.resolve();
			const ev = new InputEvent('beforeinput', {
				inputType: 'insertText',
				data: '日',
				cancelable: true
			});
			host.dispatchEvent(ev);
			if (!ev.defaultPrevented) {
				host.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '日' }));
			}
			const exp = foreign === 'mention' ? '\ufffc' : foreign;
			expect(b.textOf('p')).toBe('a日' + exp + 'bc');
			peer.applyUpdate(b.encodeState(), 'remote');
			expect(peer.textOf('p')).toBe('a日' + exp + 'bc');
		} finally {
			pe.destroy();
			peer.destroy();
		}
	}
);

test('IME final confirmation runs beforeCommit even when e.data equals c.shown (P1-5)', () => {
	const b = createCrdtBackend({ initial });
	const { editor, start, preview, end } = composition(b, [
		reviewPlugin({ backend: b, user: { id: 'ada' }, mode: 'edit' })
	]);
	const review = getReviewController(editor)!;
	start();
	preview('に');
	expect(b.textOf('p')).toBe('aにbc');
	review.setMode('suggest');
	end('に');
	// Switching to suggest mid-composition must not silently commit an unreviewed direct edit.
	expect(b.textOf('p')).toBe('abc');
	expect(review.changes()).toHaveLength(0);
});

test('local draft rebase preserves remote type patch and remote split on cancel/undo (P2-16)', () => {
	const b1 = createLocalBackend({ initial });
	const c1 = composition(b1);
	c1.start();
	c1.preview('ni');
	c1.editor.transact((tx) => tx.patch('p', { type: 'quote' }), 'remote');
	c1.end('');
	expect(b1.block('p')?.type).toBe('quote');
	expect(b1.textOf('p')).toBe('abc');

	const b2 = createLocalBackend({ initial });
	const c2 = composition(b2);
	c2.start();
	c2.preview('ni');
	c2.editor.transact((tx) => tx.split('p', 2, 'paragraph', 'q'), 'remote');
	c2.end('');
	expect(b2.order().map((id) => b2.textOf(id))).toEqual(['a', 'bc']);

	const b3 = createLocalBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
	});
	const c3 = composition(b3);
	c3.editor.setSelection(caret('p', 4));
	c3.host.dispatchEvent(new CompositionEvent('compositionstart'));
	const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
	c3.host.dispatchEvent(new InputEvent('beforeinput', ev));
	c3.host.dispatchEvent(new InputEvent('input', ev));
	c3.editor.transact((tx) => tx.split('p', 2, 'paragraph', 'q'), 'remote');
	c3.host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
	expect(b3.order().map((id) => b3.textOf(id))).toEqual(['ab', 'cdef']);
});

test('forced finish without live draft (historyLimit: 0) selects identical-suffix replacement (P2-18)', async () => {
	const b = createLocalBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] },
		historyLimit: 0
	});
	const { editor, host } = composition(b);
	editor.setSelection(rangeSelection(point('p', 1), point('p', 3)));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const ev = { inputType: 'insertCompositionText', data: 'c', isComposing: true };
	host.dispatchEvent(new InputEvent('beforeinput', ev));
	host.dispatchEvent(new InputEvent('input', ev));
	editor.transact((tx) => tx.patch('p', { type: 'quote' }), 'remote');
	await Promise.resolve();
	expect(b.textOf('p')).toBe('acd');
	expect(editor.selection).toMatchObject({ anchor: point('p', 1), focus: point('p', 2) });
});

test('blur after peer edit still runs beforeCommit / suggest mode validation (Astra P1-E + Neon #6)', () => {
	const b = createCrdtBackend({ initial });
	const peer = createCrdtBackend();
	peer.applyUpdate(b.encodeState(), 'remote');
	const pe = createEditor({ backend: peer });
	const { editor, host, start, preview } = composition(b, [
		reviewPlugin({ backend: b, user: { id: 'ada' }, mode: 'edit' })
	]);
	const review = getReviewController(editor)!;
	try {
		start();
		preview('に');
		expect(b.textOf('p')).toBe('aにbc');
		pe.transact((tx) => tx.splice('p', 0, 0, 'R'));
		b.applyUpdate(peer.encodeState(), 'remote');
		expect(b.textOf('p')).toBe('Raにbc');
		review.setMode('suggest');
		host.dispatchEvent(new FocusEvent('blur'));
		expect(b.textOf('p')).toBe('Rabc');
		expect(review.changes()).toHaveLength(0);
		peer.applyUpdate(b.encodeState(), 'remote');
		expect(peer.textOf('p')).toBe('Rabc');
	} finally {
		pe.destroy();
		peer.destroy();
	}
});

test('structural IME cancel/veto/blur without history or after preview veto preserves cross-block text (Astra P1-F + Neon #7)', () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	// 1. Local historyLimit: 0 — cross-block preview + cancel restores ['abc', 'xyz']
	{
		const b = createLocalBackend({ initial: two, historyLimit: 0 });
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
	}
	// 2. Veto both first preview AND confirmation over cross-block range (local + crdt)
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial: two });
		let veto = false;
		const { editor, host } = composition(b, [
			() => ({
				onBeforeCommit: () => (veto ? false : undefined)
			})
		]);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		veto = true;
		const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: 'に' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
	}
	// 3. Blur immediately after cross-block compositionstart before first preview (local + crdt)
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial: two });
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		host.dispatchEvent(new FocusEvent('blur'));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
	}
});

test('IME cancel after intervening tracked edit in 3rd block restores cleanly without undo resurrection or readonly leak (Astra P1-F + Neon #8)', () => {
	const three = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// 1. Cross-block preview -> tracked edit in r -> cancel -> restores p & q, keeps r, undo undoes r
		{
			const b = make({ initial: three });
			const { editor, host } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
			host.dispatchEvent(new InputEvent('beforeinput', ev));
			host.dispatchEvent(new InputEvent('input', ev));
			editor.backend.stopCapturing();
			editor.transact((tx) => tx.splice('r', 3, 0, '4'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz', '1234']);
			expect(editor.undo()).toBe(true);
			expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz', '123']);
		}
		// 2. Single-block preview -> tracked edit in r -> cancel -> undo must NOT resurrect draft
		{
			const b = make({ initial: three });
			const { editor, host, start, preview, end } = composition(b);
			start();
			preview('に');
			editor.backend.stopCapturing();
			editor.transact((tx) => tx.splice('r', 3, 0, '4'));
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('r')).toBe('1234');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('r')).toBe('123');
			expect(host.getAttribute('data-edytor-composing')).toBeNull();
		}
		// 3. Preview -> tracked edit in r -> readonly = true -> cancel must NOT leave draft in p
		{
			const b = make({ initial: three });
			const { editor, host, start, preview, end } = composition(b);
			start();
			preview('に');
			editor.backend.stopCapturing();
			editor.transact((tx) => tx.splice('r', 3, 0, '4'));
			editor.readonly = true;
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('r')).toBe('1234');
		}
	}
	// 4. CRDT suggest mode active on cancel after tracked edit in r leaves 0 suggestions
	{
		const b = createCrdtBackend({ initial: three });
		const { editor, start, preview, end } = composition(b, [
			reviewPlugin({ backend: b, user: { id: 'ada' }, mode: 'edit' })
		]);
		const review = getReviewController(editor)!;
		start();
		preview('に');
		editor.backend.stopCapturing();
		editor.transact((tx) => tx.splice('r', 3, 0, '4'));
		review.setMode('suggest');
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('1234');
		expect(review.changes()).toHaveLength(0);
	}
});

test('peer split before live draft repairs stale native text in original host block on confirmation (Neon #3 + Astra P2-1)', async () => {
	const b = createCrdtBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
	});
	const { editor, host } = composition(b);
	editor.setSelection(caret('p', 4));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const sendPreview = (data: string) => {
		const input = { inputType: 'insertCompositionText', data, isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', input));
		host.dispatchEvent(new InputEvent('input', input));
	};
	sendPreview('に');
	const peer = createCrdtBackend();
	peer.applyUpdate(b.encodeState(), 'remote');
	const pe = createEditor({ backend: peer });
	try {
		pe.transact((tx) => tx.split('p', 2, 'paragraph', 'q'));
		b.applyUpdate(peer.encodeState(), 'remote');
		// Native IME remains attached to original block p and writes draft text there.
		const pContent = host.querySelector<HTMLElement>(
			'[data-edytor-block="p"] [data-edytor-content]'
		)!;
		pContent.textContent = 'abにほん';
		host.dispatchEvent(new CompositionEvent('compositionend', { data: 'にほん' }));
		expect(pContent.textContent).toBe('ab');
		expect(b.textOf('p')).toBe('ab');
		expect(b.textOf('q')).toBe('cdにほんef');
		// Subsequent native DOM mutation in p must not adopt stale draft text.
		pContent.textContent = 'ab!';
		await Promise.resolve();
		expect(b.textOf('p')).toBe('ab!');
		expect(b.textOf('q')).toBe('cdにほんef');
	} finally {
		pe.destroy();
		peer.destroy();
	}
});

test('local rebase preserves remote prefix edit in original split block on cancel and confirm+undo (Astra P1-G)', () => {
	const initSplit = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] };
	// 1. Cancel after split + remote prefix in p
	{
		const b = createLocalBackend({ initial: initSplit });
		const { editor, host } = composition(b);
		editor.setSelection(caret('p', 4));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'ni', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 'q'), 'remote');
		editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['Rab', 'cdef']);
	}
	// 2. Confirm + undo after split + remote prefix in p
	{
		const b = createLocalBackend({ initial: initSplit });
		const { editor, host } = composition(b);
		editor.setSelection(caret('p', 4));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'ni', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 'q'), 'remote');
		editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: 'ni' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['Rab', 'cdnief']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['Rab', 'cdef']);
	}
});

test('local untracked merge of composing block finishes cleanly without resurrecting detached block (Astra P2-2)', async () => {
	const two = {
		children: [
			{ id: 'left', type: 'paragraph', runs: [{ text: 'left' }] },
			{ id: 'abc', type: 'paragraph', runs: [{ text: 'abc' }] }
		]
	};
	const b = createLocalBackend({ initial: two });
	const { editor, host } = composition(b);
	editor.setSelection(caret('abc', 1));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const ev = { inputType: 'insertCompositionText', data: 'ni', isComposing: true };
	host.dispatchEvent(new InputEvent('beforeinput', ev));
	host.dispatchEvent(new InputEvent('input', ev));
	editor.transact((tx) => tx.merge('abc', 'left'), 'remote');
	await Promise.resolve();
	expect(host.getAttribute('data-edytor-composing')).toBeNull();
	expect(b.textOf('left')).toBe('leftanibc');
	expect(b.block('abc')).toBeUndefined();
	expect(editor.undo()).toBe(true);
	expect(b.textOf('left')).toBe('leftabc');
	expect(b.block('abc')).toBeUndefined();
	expect(editor.selection?.kind === 'range' && editor.selection.anchor.block).toBe('left');
});

test('inputRulesPlugin fires on first IME preview -> replacing selection (Astra P2-3)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial });
		let hits = 0;
		const { editor, host } = composition(b, [
			inputRulesPlugin([
				{
					match: /->$/,
					handler: ({ tx, blockId, from, to }) => {
						hits++;
						tx.splice(blockId, from, to - from, '→');
						tx.select(caret(blockId, from + 1));
					}
				}
			])
		]);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: '->', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '->' }));
		expect(hits).toBe(1);
		expect(b.textOf('p')).toBe('a→c');
	}
});

test('suggest mode: structural compositionstart creates zero pending suggestions until confirmation (Neon P1-4)', () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	const b = createCrdtBackend({ initial: two });
	const { editor, host } = composition(b, [
		reviewPlugin({ backend: b, user: { id: 'ada' }, mode: 'suggest' })
	]);
	const rev = getReviewController(editor)!;
	editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	expect(rev.changes()).toEqual([]);
	host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
	expect(rev.changes()).toEqual([]);
	expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
});

test('second IME preview after intervening tracked edit revokes cleanly on cancel, readonly blur and suggest blur (Astra #2)', () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial: two });
		const { editor, host } = composition(b);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev1 = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev1));
		host.dispatchEvent(new InputEvent('input', ev1));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 0, 0, '!'));
		const ev2 = { inputType: 'insertCompositionText', data: 'ni', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev2));
		host.dispatchEvent(new InputEvent('input', ev2));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('!123');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('123');
	}
	// CRDT suggest-mode blur variant (including encode & reopen)
	const b = createCrdtBackend({ initial: two });
	const { editor, host } = composition(b, [
		reviewPlugin({ backend: b, user: { id: 'ada' }, mode: 'edit' })
	]);
	const rev = getReviewController(editor)!;
	editor.setSelection(caret('p', 1));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const ev1 = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
	host.dispatchEvent(new InputEvent('beforeinput', ev1));
	host.dispatchEvent(new InputEvent('input', ev1));
	b.stopCapturing();
	editor.transact((tx) => tx.splice('r', 0, 0, '!'));
	const ev2 = { inputType: 'insertCompositionText', data: 'ni', isComposing: true };
	host.dispatchEvent(new InputEvent('beforeinput', ev2));
	host.dispatchEvent(new InputEvent('input', ev2));
	rev.setMode('suggest');
	host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
	expect(b.textOf('p')).toBe('abc');
	expect(b.textOf('r')).toBe('!123');
	expect(rev.changes()).toEqual([]);
	const cold = createCrdtBackend();
	cold.applyUpdate(b.encodeState(), 'remote');
	expect(cold.textOf('p')).toBe('abc');
	cold.destroy();
});

test('local overlapping tracked edit in composing block cancels cleanly without resurrecting draft on undo (Astra #3 + Neon P1-6)', () => {
	// 1. Cross-block structural overlap
	{
		const two = {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		};
		const b = createLocalBackend({ initial: two });
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, '!'));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['!abc', 'xyz']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
	}
	// 2. Single-block overlap
	{
		const b = createLocalBackend({ initial });
		const { editor, host } = composition(b);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 4, 0, '!'));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.textOf('p')).toBe('abc!');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
	}
});

test('deferred cross-block replacement tracks anchored endpoints after foreign prefix (Astra #4)', () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	const b = createLocalBackend({ initial: two, historyLimit: 0 });
	const { editor, host } = composition(b);
	editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
	host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
	expect(b.order().map((id) => b.textOf(id))).toEqual(['Ra日z']);
});

test('local structural compositionstart rebases remote edit received before first preview on cancel, blur and confirm+undo (Astra #5 + Neon P1-5)', () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	for (const mode of ['cancel', 'blur', 'confirm-undo'] as const) {
		const b = createLocalBackend({ initial: two });
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
		if (mode === 'cancel') host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		else if (mode === 'blur')
			host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
		else {
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(editor.undo()).toBe(true);
		}
		expect(b.order().map((id) => b.textOf(id))).toEqual(['Rabc', 'xyz']);
	}
});

test('local rebase preserves remotely inserted root blocks and child blocks on cancel (Astra #6 + Neon P2-2)', () => {
	// 1. Remote root block during cross-block composition
	{
		const three = {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
			]
		};
		const b = createLocalBackend({ initial: three });
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		editor.transact(
			(tx) => tx.insert(null, 2, [{ id: 's', type: 'paragraph', runs: [{ text: 'peer' }] }]),
			'remote'
		);
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order()).toEqual(['p', 'q', 'r', 's']);
		expect(b.textOf('s')).toBe('peer');
	}
	// 2. Remote child block inserted under composing block
	{
		const b = createLocalBackend({ initial });
		const { editor, host } = composition(b);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		editor.transact(
			(tx) => tx.insert('p', 0, [{ id: 'ch', type: 'paragraph', runs: [{ text: 'child' }] }]),
			'remote'
		);
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.children('p')).toEqual(['ch']);
		expect(b.order()).toEqual(['p', 'ch']);
	}
});

test('vetoed multi-block native composition repairs end block DOM so later edits cannot leak it (Astra #7)', async () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial: two });
		const noRemove: Plugin = () => ({
			onBeforeCommit: (tx) => !tx.ops.some((o) => o.op === 'remove')
		});
		const { editor, host } = composition(b, [noRemove]);
		const contentOf = (id: string) =>
			host.querySelector(`[data-edytor-block="${id}"] [data-edytor-content]`) as HTMLElement;
		editor.setSelection({ kind: 'blocks', ids: ['p', 'q'] });
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const pText = contentOf('p').firstChild as Text;
		const qText = contentOf('q').firstChild as Text;
		const bi = new InputEvent('beforeinput', {
			inputType: 'insertCompositionText',
			data: '日',
			isComposing: true
		});
		Object.defineProperty(bi, 'getTargetRanges', {
			value: () => [
				{
					startContainer: pText,
					startOffset: 0,
					endContainer: qText,
					endOffset: 2,
					collapsed: false
				}
			]
		});
		host.dispatchEvent(bi);
		qText.data = '日z';
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(b.textOf('q')).toBe('xyz');
		expect(contentOf('q').textContent).toBe('xyz');
		const qTextAfter = contentOf('q').firstChild as Text;
		qTextAfter.data = 'xyz!';
		await Promise.resolve();
		expect(b.textOf('q')).toBe('xyz!');
	}
});

test('vetoed DOM adoption on compositionend does not retry via insertText (Astra #8)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial });
		let calls = 0;
		const rejectFirst: Plugin = () => ({
			onBeforeCommit: () => ++calls > 1
		});
		const { editor, host } = composition(b, [rejectFirst]);
		const pEl = () =>
			host.querySelector('[data-edytor-block="p"] [data-edytor-content]') as HTMLElement;
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		(pEl().firstChild as Text).data = 'a日bc';
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(calls).toBe(1);
		expect(b.textOf('p')).toBe('abc');
	}
});

test('flushComp does not adopt DOM on empty cross-block blur and fires input rule on deferred selection blur (Neon P2-1)', () => {
	// (a) cross-block empty blur must not fall through to adoptCompDom
	{
		const two = {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		};
		const b = createLocalBackend({ initial: two, historyLimit: 0 });
		const { editor, host } = composition(b);
		const pEl = () =>
			host.querySelector('[data-edytor-block="p"] [data-edytor-content]') as HTMLElement;
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		(pEl().firstChild as Text).data = 'aにbc';
		host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
	}
	// (b) blur after first-preview -> over a selection triggers inputRulesPlugin
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial });
		let hits = 0;
		const { editor, host } = composition(b, [
			inputRulesPlugin([
				{
					match: /->$/,
					handler: ({ tx, blockId, from, to }) => {
						hits++;
						tx.splice(blockId, from, to - from, '→');
						tx.select(caret(blockId, from + 1));
					}
				}
			])
		]);
		const pEl = () =>
			host.querySelector('[data-edytor-block="p"] [data-edytor-content]') as HTMLElement;
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: '->', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		(pEl().firstChild as Text).data = 'a->c';
		host.dispatchEvent(new InputEvent('input', ev));
		host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
		expect(hits).toBe(1);
		expect(b.textOf('p')).toBe('a→c');
	}
});

test('cancelling IME preserves independent committed edit made without stopCapturing (Astra P1-1)', () => {
	const two = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial: two });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		// Commit an unrelated edit WITHOUT calling stopCapturing()
		editor.transact((tx) => tx.splice('r', 0, 0, '!'));
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('!123');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('r')).toBe('123');
	}
});

test('second preview after intervening same-block tracked edit cancels without resurrecting draft on undo (Astra P1-2 + Neon P1-1)', () => {
	// (a) Cross-block with 2nd preview + cancel + undo
	{
		const two = {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		};
		for (const mode of ['cancel', 'readonly-blur'] as const) {
			const b = createLocalBackend({ initial: two });
			const { editor, host, start, preview, end } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.splice('p', 0, 0, '!'));
			preview('ni');
			if (mode === 'cancel') end('');
			else {
				editor.readonly = true;
				host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
				editor.readonly = false;
			}
			expect(b.order().map((id) => b.textOf(id))).toEqual(['!abc', 'xyz']);
			expect(editor.undo()).toBe(true);
			expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
		}
	}
	// (b) Single-block with 2nd preview + cancel + undo (and optional 2nd tracked edit)
	for (const extraTracked of [false, true]) {
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'Hello' }] }] }
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(caret('p', 5));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('に');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		preview('にほん');
		if (extraTracked) {
			b.stopCapturing();
			editor.transact((tx) => tx.splice('p', 0, 0, 'Y'));
		}
		end('');
		expect(b.textOf('p')).toBe(extraTracked ? 'YXHello' : 'XHello');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe(extraTracked ? 'XHello' : 'Hello');
		if (extraTracked) {
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('Hello');
		}
	}
});

test('local structural rebase neither duplicates reparented children nor loses nested remote siblings (Astra P1-3 + Neon P1-2)', () => {
	// (a) q has child a; compose across p..q, remote prepend R to p, cancel (and confirm+undo)
	for (const mode of ['cancel-before-preview', 'cancel-after-preview', 'confirm-undo'] as const) {
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'a', type: 'paragraph', runs: [{ text: 'kid' }] }]
					}
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		if (mode !== 'cancel-before-preview') preview('に');
		editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
		if (mode === 'confirm-undo') {
			end('日');
			expect(editor.undo()).toBe(true);
		} else end('');
		expect(b.order()).toEqual(['p', 'q', 'a']);
		expect(b.children('p')).toEqual([]);
		expect(b.children('q')).toEqual(['a']);
		expect(b.parentOf('a')).toBe('q');
		expect(b.textOf('p')).toBe('Rabc');
	}
	// (b) p, q, r under nested parent o; remote append sibling s under o
	for (const mode of ['cancel', 'confirm-undo'] as const) {
		const b = createLocalBackend({
			initial: {
				children: [
					{
						id: 'o',
						type: 'paragraph',
						runs: [{ text: 'outer' }],
						children: [
							{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
							{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
							{ id: 'r', type: 'paragraph', runs: [{ text: 'end' }] }
						]
					}
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('に');
		editor.transact(
			(tx) => tx.insert('o', 2, [{ id: 's', type: 'paragraph', runs: [{ text: 'peer' }] }]),
			'remote'
		);
		if (mode === 'confirm-undo') {
			end('日');
			expect(editor.undo()).toBe(true);
		} else end('');
		expect(b.order()).toContain('s');
		expect(b.children('o')).toContain('s');
		expect(b.textOf('s')).toBe('peer');
	}
});

test('blur preserves deferred IME input after remote edit across collapsed, expanded, rule and suggest modes (Astra P1-4 + Neon P2-3)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Collapsed caret + remote prepend before first preview + native input + blur
		{
			const b = make({ initial });
			const { editor, host } = composition(b);
			editor.setSelection(caret('p', 1));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
			const ev = { inputType: 'insertCompositionText', data: '日', isComposing: true };
			host.dispatchEvent(new InputEvent('beforeinput', ev));
			host.dispatchEvent(new InputEvent('input', ev));
			host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
			expect(b.textOf('p')).toBe('Ra日bc');
		}
		// (b) Expanded selection + remote prepend + input rule + blur
		{
			const b = make({ initial });
			const { editor, host } = composition(b, [
				inputRulesPlugin([
					{
						match: /->$/,
						handler: ({ tx, blockId, from, to }) => {
							tx.splice(blockId, from, to - from, '→');
							tx.select(caret(blockId, from + 1));
						}
					}
				])
			]);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
			const ev = { inputType: 'insertCompositionText', data: '->', isComposing: true };
			host.dispatchEvent(new InputEvent('beforeinput', ev));
			host.dispatchEvent(new InputEvent('input', ev));
			host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
			expect(b.textOf('p')).toBe('Ra→c');
		}
	}
	// (c) CRDT suggest mode collapsed blur after remote prepend (Neon P2-3)
	{
		const b = createCrdtBackend({ initial });
		const { editor, host } = composition(b, [
			reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'suggest' })
		]);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const ev = { inputType: 'insertCompositionText', data: 'に', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', ev));
		host.dispatchEvent(new InputEvent('input', ev));
		editor.transact((tx) => tx.splice('p', 0, 0, 'R'), 'remote');
		host.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.body }));
		expect(b.textOf('p')).toBe('Raにbc');
	}
});

test('first multi-block beforeinput target range from collapsed caret marks all spanned blocks stale on veto (Astra P1-5)', async () => {
	const three = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'aaa' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'bbb' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: 'ccc' }] }
		]
	};
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial: three });
		let blockCommit = true;
		const veto: Plugin = () => ({ onBeforeCommit: () => !blockCommit });
		const { editor, host } = composition(b, [veto]);
		const el = (id: string) =>
			host.querySelector(`[data-edytor-block="${id}"] [data-edytor-content]`) as HTMLElement;
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const rng = new StaticRange({
			startContainer: el('p').firstChild!,
			startOffset: 1,
			endContainer: el('r').firstChild!,
			endOffset: 2
		});
		const bi = new InputEvent('beforeinput', {
			inputType: 'insertCompositionText',
			data: 'X',
			isComposing: true
		});
		Object.defineProperty(bi, 'getTargetRanges', { value: () => [rng] });
		host.dispatchEvent(bi);
		(el('q').firstChild as Text).data = 'LEAK';
		host.dispatchEvent(new CompositionEvent('compositionend', { data: 'X' }));
		expect(el('q').textContent).toBe('bbb');
		blockCommit = false;
		(el('q').firstChild as Text).data = 'bbb!';
		await Promise.resolve();
		expect(b.textOf('q')).not.toContain('LEAK');
	}
});

test('history pressure preserves provisional preimage and full committed stack on both backends (Astra P1-6 + P2-1)', () => {
	// (a) Local historyLimit: 2 with 2nd preview after intervening edit
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			},
			historyLimit: 2
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(caret('p', 1));
		start();
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 0, 0, '!'));
		preview('ni');
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('!123');
	}
	// (b) Local historyLimit: 1 cross-block cancel after intervening edit
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			},
			historyLimit: 1
		});
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 0, 0, '!'));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz', '!123']);
	}
	// (c) Default limit 200 filled before IME + intervening edit + 2nd preview + cancel leaves 200 steps
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '' }] }
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		for (let i = 0; i < 200; i++) {
			b.stopCapturing();
			editor.transact((tx) => tx.splice('r', i, 0, 'x'));
		}
		editor.setSelection(caret('p', 1));
		start();
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 200, 0, '!'));
		preview('ni');
		end('');
		expect(b.textOf('p')).toBe('abc');
		let n = 0;
		while (n < 205 && editor.undo()) n++;
		expect(n).toBe(200);
		expect(b.textOf('r')).toBe('x');
	}
	// (d) Astra P2-1: confirmation after intervening edit does not resurrect preview 'n' on undo
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(caret('p', 1));
		start();
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 0, 0, '!'));
		end('日');
		expect(b.textOf('p')).toBe('a日bc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('r')).toBe('123');
	}
});

test('local cancelAfter preserves exact offsets across multiple tracked edits, remote edits, and cross-block tail edits (Neon P1-3 + Astra P2-2)', () => {
	// (a) Two tracked inserts after draft (Neon P1-3 #1)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(caret('p', 2));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('にほん');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 6, 0, 'X'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 7, 0, 'Y'));
		end('');
		expect(b.textOf('p')).toBe('abcXYdef');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abcXdef');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abcdef');
	}
	// (b) Multiple tracked edits on both sides of draft (Astra P2-2)
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('ni');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 3, 0, '!'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, '#'));
		end('');
		expect(b.textOf('p')).toBe('#a!bc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('a!bc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
	}
	// (c) Post-tracked remote edit preserved on undo (Neon P1-3 #2)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'Hello' }] }] }
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(caret('p', 5));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('に');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		editor.transact((tx) => tx.splice('p', 0, 0, 'Z'), 'remote');
		end('');
		expect(b.textOf('p')).toBe('ZXHello');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('ZHello');
	}
	// (d) Cross-block tail tracked edit undoable in q after cancel (Neon P1-3 #3)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'world' }] }
				]
			}
		});
		const { editor, host, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 2), point('q', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 3, 0, 'X'));
		end('');
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'worlXd']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'world']);
	}
});

test('local history capture timeout respects Date.now spies (Astra P3-2)', () => {
	let clock = 1_000_000;
	const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
	try {
		const b = createLocalBackend({ initial });
		const e = createEditor({ backend: b, plugins: [richTextPlugin()] });
		e.transact((tx) => tx.splice('p', 3, 0, '1'));
		clock += 10_000;
		e.transact((tx) => tx.splice('p', 4, 0, '2'));
		expect(b.textOf('p')).toBe('abc12');
		expect(e.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc1');
		expect(e.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
		e.destroy();
	} finally {
		spy.mockRestore();
	}
});

test('CRDT and local preview update coalesces across non-local intervening origin, custom final tx.origin, and format-only rewrite (Neon P1-1)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Non-'local' intervening origin on another block then 2nd preview & final commit
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, start, preview, end } = composition(b);
			editor.setSelection(caret('p', 1));
			start();
			preview('n');
			editor.transact((tx) => tx.splice('r', 0, 0, '!'), 'custom-origin');
			preview('ni');
			end('日');
			expect(b.textOf('p')).toBe('a日bc');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('r')).toBe('123');
		}
		// (b) Final onBeforeCommit changes tx.origin to custom origin and rewrites to format-only ops
		{
			const b = make({ initial });
			const plugin: Plugin = () => ({
				onBeforeCommit(tx) {
					const op = tx.ops.at(-1);
					if (op?.op === 'splice' && op.ins === '日') {
						tx.origin = 'rewrite-plugin';
						tx.ops.length = 0;
						tx.format('p', 0, 1, { bold: true });
					}
				}
			});
			const { editor, host, start, preview, end } = composition(b, [plugin]);
			editor.setSelection(caret('p', 1));
			start();
			preview('n');
			end('日');
			expect(b.block('p')?.runs[0]).toMatchObject({ text: 'a', marks: { bold: true } });
			// One undo must revert BOTH the format AND the provisional 'n'
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(b.marksAt(point('p', 1)).bold).toBeUndefined();
			expect(b.canUndo()).toBe(false);
		}
	}
});

test('synchronous onChange listener committing during first preview does not get captured or cancelled (Astra P1-4)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		let fired = false;
		const { editor, host, start, preview, end } = composition(b);
		editor.onChange((c) => {
			if (!fired && c.dirty.has('p')) {
				fired = true;
				editor.transact((tx) => tx.splice('r', 0, 0, '!'));
			}
		});
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		expect(b.textOf('r')).toBe('!123');
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('!123');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('r')).toBe('123');
		expect(b.textOf('p')).toBe('abc');
	}
});

test('direct editor.undo() during composition handles pre-preview cross-block and post-intervening redo preservation (Astra P1-5 + Neon P1-5)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Pre-preview cross-block compositionstart -> editor.undo() tears down comp & composing attr
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
					]
				}
			});
			const { editor, host, start, end } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			expect(b.order()).toEqual(['p']);
			expect(editor.undo()).toBe(true);
			expect(b.order()).toEqual(['p', 'q']);
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('q')).toBe('xyz');
			expect(host.hasAttribute('data-edytor-composing')).toBe(false);
			end('');
			expect(b.order()).toEqual(['p', 'q']);
			expect(b.textOf('p')).toBe('abc');
		}
		// (b) Intervening edit on r -> editor.undo() undoes r, keeps draft live, cancel preserves redo
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, start, preview, end } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.splice('r', 0, 0, '!'));
			expect(editor.undo()).toBe(true);
			expect(b.textOf('r')).toBe('123');
			expect(b.textOf('p')).toBe('anc');
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('r')).toBe('123');
			expect(b.canUndo()).toBe(false);
			expect(editor.redo()).toBe(true);
			expect(b.textOf('r')).toBe('!123');
			expect(b.textOf('p')).toBe('abc');
		}
		// (c) Intervening edit on same block p -> editor.undo() does not commit/resurrect draft
		{
			const b = make({ initial });
			const { editor, host, start, preview, end } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.splice('p', 0, 0, '!'));
			expect(editor.undo()).toBe(true);
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(b.canUndo()).toBe(false);
			expect(editor.redo()).toBe(true);
			expect(b.textOf('p')).toBe('!abc');
		}
	}
});

test('local tracked patch, mixed-block tx, child insert, tracked split, and coalesced cross-block tail edits preserve clean history (Astra P1-1 + Neon P1-3)', () => {
	// (a) Cross-block composition + tracked patch on p
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.patch('p', { data: { note: 1 } }));
		end('');
		expect(b.order()).toEqual(['p', 'q']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.block('p')?.data).toEqual({ note: 1 });
		expect(editor.undo()).toBe(true);
		expect(b.block('p')?.data).toEqual({});
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (b) Single-block composition + tracked patch + mixed-block tx + child insert
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => {
			tx.patch('p', { data: { k: 1 } });
			tx.splice('r', 0, 0, '!');
		});
		b.stopCapturing();
		editor.transact((tx) =>
			tx.insert('p', 0, [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }])
		);
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.block('p')?.data).toEqual({ k: 1 });
		expect(b.textOf('r')).toBe('!123');
		expect(b.children('p')).toEqual(['k']);
		expect(editor.undo()).toBe(true);
		expect(b.children('p')).toEqual([]);
		expect(b.textOf('p')).toBe('abc');
		expect(editor.undo()).toBe(true);
		expect(b.block('p')?.data).toEqual({});
		expect(b.textOf('r')).toBe('123');
		expect(b.textOf('p')).toBe('abc');
	}
	// (c) Tracked split on p during preview: cancel + undo must NOT resurrect 'n'
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'p2'));
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p']);
		expect(b.textOf('p')).toBe('abc');
	}
	// (d) Coalesced cross-block tail edits (Neon P1-3)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'world' }] }
				]
			}
		});
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 2), point('q', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 4, 0, '!'));
		editor.transact((tx) => tx.splice('p', 5, 0, '?'));
		end('');
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'worl!?d']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'world']);
	}
});

test('local remote move and remote remove of reparented child during cross-block composition avoid duplication and resurrection (Astra P1-2 + Neon P1-4)', () => {
	// (a) Remote move reparented child k from p to r
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }]
					},
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		expect(b.children('p')).toEqual(['k']);
		editor.transact((tx) => tx.move(['k'], 'r', 0), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order()).toEqual(['p', 'q', 'r', 'k']);
		expect(b.children('p')).toEqual([]);
		expect(b.children('q')).toEqual([]);
		expect(b.children('r')).toEqual(['k']);
		expect(b.parentOf('k')).toBe('r');
	}
	// (b) Remote remove reparented child k
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }]
					}
				]
			}
		});
		const { editor, host, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		editor.transact((tx) => tx.remove(['k']), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order()).toEqual(['p', 'q']);
		expect(b.block('k')).toBeUndefined();
		expect(b.children('q')).toEqual([]);
	}
});

test('local remote delete, repeated inserts, format, seam, and multi-splice projection onto pv.t stay exact (Astra P1-3 + Neon P2-1)', () => {
	// (a) Remote deletes tracked insertion X -> undo must NOT eat 'a'
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		editor.transact((tx) => tx.splice('p', 0, 1), 'remote');
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
	}
	// (b) Repeated remote inserts Y at 0 then Z at 1 -> undo keeps 'YZabc' (not 'ZYabc')
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		editor.transact((tx) => tx.splice('p', 0, 0, 'Y'), 'remote');
		editor.transact((tx) => tx.splice('p', 1, 0, 'Z'), 'remote');
		end('');
		expect(b.textOf('p')).toBe('YZXabc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('YZabc');
	}
	// (c) Remote format bold on 'c' after tracked insert X -> survives undo
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		// Live p is 'Xanc'; 'c' is at offset 3
		editor.transact((tx) => tx.format('p', 3, 1, { bold: true }), 'remote');
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
		expect(b.marksAt(point('p', 3)).bold).toBe(true);
	}
	// (d) Remote insert at exact seam right after draft 'n' (rawOff = at + 1) lands AFTER 'b', before 'c' (Neon P2-1)
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		// Live p is 'Xanc'; right after 'n' is offset 3
		editor.transact((tx) => tx.splice('p', 3, 0, 'Z'), 'remote');
		end('');
		expect(b.textOf('p')).toBe('XabZc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abZc');
	}
	// (e) Multi-splice remote tx in one transaction
	{
		const b = createLocalBackend({ initial });
		const { editor, host, start, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		editor.transact((tx) => {
			tx.splice('p', 0, 0, 'P');
			tx.splice('p', 4, 0, 'S');
		}, 'remote');
		end('');
		expect(b.textOf('p')).toBe('PXabSc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('PabSc');
	}
});

test('onBeforeInput targetRange does not overwrite rebased anchor after peer prepend or cross-block runPrep, and handles native cross-block targetRange (Astra P1-6 + Neon P1-7)', () => {
	const makeInputWithRange = (data: string, range: StaticRange) => {
		const ev = new InputEvent('beforeinput', {
			inputType: 'insertCompositionText',
			data,
			isComposing: true
		});
		Object.defineProperty(ev, 'getTargetRanges', { value: () => [range] });
		return ev;
	};
	// (a) Peer prepends '!' before first beforeinput carrying stale targetRange(1,1) -> must keep rebased offset 2
	{
		const b = createLocalBackend({ initial });
		const { editor, host, view, end } = composition(b);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		editor.transact((tx) => tx.splice('p', 0, 0, '!'), 'remote');
		const textNode = view.renderer.contentOf('p')!.firstChild!;
		host.dispatchEvent(
			makeInputWithRange('n', {
				startContainer: textNode,
				startOffset: 1,
				endContainer: textNode,
				endOffset: 1,
				collapsed: true
			})
		);
		host.dispatchEvent(
			new InputEvent('input', { inputType: 'insertCompositionText', data: 'n', isComposing: true })
		);
		end('日');
		expect(b.textOf('p')).toBe('!a日bc');
	}
	// (b) Cross-block runPrep sets comp.s = true so targetRange cannot corrupt comp.o
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, view, start, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const textNode = view.renderer.contentOf('p')!.firstChild!;
		host.dispatchEvent(
			makeInputWithRange('n', {
				startContainer: textNode,
				startOffset: 0,
				endContainer: textNode,
				endOffset: 0,
				collapsed: true
			})
		);
		host.dispatchEvent(
			new InputEvent('input', { inputType: 'insertCompositionText', data: 'n', isComposing: true })
		);
		end('日');
		expect(b.order()).toEqual(['p']);
		expect(b.textOf('p')).toBe('a日z');
	}
	// (c) Native cross-block targetRange on first beforeinput replaces full cross-block span (Neon P1-7)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, view, start, end } = composition(b);
		editor.setSelection(caret('p', 0));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const pNode = view.renderer.contentOf('p')!.firstChild!;
		const qNode = view.renderer.contentOf('q')!.firstChild!;
		host.dispatchEvent(
			makeInputWithRange('n', {
				startContainer: pNode,
				startOffset: 1,
				endContainer: qNode,
				endOffset: 2,
				collapsed: false
			})
		);
		host.dispatchEvent(
			new InputEvent('input', { inputType: 'insertCompositionText', data: 'n', isComposing: true })
		);
		end('日');
		expect(b.order()).toEqual(['p']);
		expect(b.textOf('p')).toBe('a日z');
	}
});

test('switching reviewPlugin edit -> suggest after cross-block compositionstart revokes unreviewed deletion and proposes full replacement (Neon P1-6)', () => {
	const b = createCrdtBackend({
		initial: {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		}
	});
	const { editor, host, end } = composition(b, [
		reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'edit' })
	]);
	const rev = getReviewController(editor)!;
	editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	expect(b.order()).toEqual(['p']);
	rev.setMode('suggest');
	end('日');
	const base = rev.baseJSON();
	expect(
		base.children.map((c) => c.runs?.map((r) => ('text' in r ? r.text : '')).join(''))
	).toEqual(['abc', 'xyz']);
	expect(rev.list().length).toBeGreaterThan(0);
	rev.rejectAll();
	expect(b.order()).toEqual(['p', 'q']);
	expect(b.textOf('p')).toBe('abc');
	expect(b.textOf('q')).toBe('xyz');
});

test('renderer preserves `this` receiver on block tag(), mount(), decorateRuns(), placeholder(), and atom/mark mount() (Astra P2-1)', () => {
	const seen: string[] = [];
	const blockDef = {
		label: 'box',
		tag(this: { label: string }) {
			seen.push(`tag:${this?.label}`);
			return 'div';
		},
		placeholder(this: { label: string }) {
			seen.push(`ph:${this?.label}`);
			return 'type';
		},
		decorateRuns(this: { label: string }, block: { runs: readonly unknown[] }) {
			seen.push(`dec:${this?.label}`);
			return block.runs as never;
		},
		mount(this: { label: string }, el: HTMLElement, { contentSlot }: { contentSlot: HTMLElement }) {
			seen.push(`bm:${this?.label}`);
			el.append(contentSlot);
			return {
				label: 'inst',
				destroy(this: { label: string }) {
					seen.push(`bd:${this?.label}`);
				}
			};
		}
	};
	const atomDef = {
		label: 'chip',
		mount(this: { label: string }, el: HTMLElement) {
			seen.push(`am:${this?.label}`);
			el.textContent = 'chip';
			return {
				label: 'ainst',
				update(this: { label: string }) {
					seen.push(`au:${this?.label}`);
				},
				destroy(this: { label: string }) {
					seen.push(`ad:${this?.label}`);
				}
			};
		}
	};
	const markDef = {
		label: 'hi',
		mount(this: { label: string }, el: HTMLElement, { slot }: { slot: HTMLElement }) {
			seen.push(`mm:${this?.label}`);
			el.append(slot);
			return {
				label: 'minst',
				destroy(this: { label: string }) {
					seen.push(`md:${this?.label}`);
				}
			};
		}
	};
	const b = createLocalBackend({
		initial: {
			children: [
				{ id: 'b1', type: 'box', runs: [] },
				{
					id: 'b2',
					type: 'box',
					runs: [
						{ text: 'x', marks: { hi: true } },
						{ atom: true, id: 'a1', type: 'chip', data: { v: 1 } }
					]
				}
			]
		}
	});
	const editor = createEditor({
		backend: b,
		plugins: [
			() => ({
				blocks: { box: blockDef },
				atoms: { chip: atomDef },
				marks: { hi: markDef as never }
			})
		]
	});
	const host = document.body.appendChild(document.createElement('div'));
	const view = createView(editor, host);
	onTestFinished(() => {
		view.destroy();
		host.remove();
		editor.destroy();
	});
	editor.setSelection(caret('b1', 0));
	editor.transact((tx) => tx.splice('b2', 1, 1, { id: 'a1', type: 'chip', data: { v: 2 } }));
	view.destroy();
	expect(seen).toContain('tag:box');
	expect(seen).toContain('ph:box');
	expect(seen).toContain('dec:box');
	expect(seen).toContain('bm:box');
	expect(seen).toContain('bd:inst');
	expect(seen).toContain('am:chip');
	expect(seen).toContain('au:ainst');
	expect(seen).toContain('ad:ainst');
	expect(seen).toContain('mm:hi');
	expect(seen).toContain('md:minst');
});

test('synchronous same-block onChange listener during preview or runPrep preserves live anchors and clean history (Astra P1-1 + Neon P1-1 #1,#2)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Trigger on first preview 'n'
		{
			const b = make({ initial });
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					editor.transact((tx) => tx.splice('p', 0, 0, '!'));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			end('日');
			expect(b.textOf('p')).toBe('!a日c');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('!abc');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
		}
		// (b) Trigger on second preview 'ni'
		{
			const b = make({ initial });
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anic') {
					fired = true;
					editor.transact((tx) => tx.splice('p', 0, 0, '!'));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			preview('ni');
			end('');
			expect(b.textOf('p')).toBe('!abc');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
		}
	}
	// (c) Local cross-block runPrep sync onChange listener prepending '!'
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'world' }] }
				]
			}
		});
		const { editor, host } = composition(b);
		let fired = false;
		editor.onChange(() => {
			if (!fired && b.textOf('p') === 'held') {
				fired = true;
				editor.transact((tx) => tx.splice('p', 0, 0, '!'));
			}
		});
		editor.setSelection(rangeSelection(point('p', 2), point('q', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['!hello', 'world']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'world']);
	}
});

test('reentrant editor.undo() inside onChange during preview update revokes cleanly without resurrection (Astra P1-7)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({ initial });
		const { editor, host, preview, end } = composition(b);
		let fired = false;
		editor.onChange(() => {
			if (!fired && b.textOf('p') === 'anic') {
				fired = true;
				editor.undo();
			}
		});
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		preview('ni');
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.canUndo()).toBe(false);
		expect(editor.undo()).toBe(false);
		expect(b.textOf('p')).toBe('abc');
	}
});

test('sync onChange listeners during preview/revoke respect redoStack, historyLimit, and preserve listener undo steps (Neon P1-1 #3,#4 + Astra P2-1, P2-2)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) No stale redo resurrection when sync onChange commits during preview('ni')
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anic') {
					fired = true;
					editor.transact((tx) => tx.splice('r', 0, 0, 'NEW'));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.splice('r', 0, 0, 'OLD'));
			expect(editor.undo()).toBe(true);
			expect(b.canRedo()).toBe(true);
			preview('ni');
			expect(b.textOf('r')).toBe('NEW123');
			expect(b.canRedo()).toBe(false);
		}
		// (b) Sync listener during cancel revoke keeps its undo step (Astra P2-2)
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
					]
				}
			});
			const { editor, host, preview, end } = composition(b);
			let armed = false,
				fired = false;
			editor.onChange((c) => {
				if (armed && !fired && c.history) {
					fired = true;
					editor.transact((tx) => tx.splice('q', 0, 0, '!'));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			armed = true;
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('q')).toBe('!xyz');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('q')).toBe('xyz');
		}
	}
	// (c) Local historyLimit: 2 not exceeded when sync onChange pushes during update (Neon P1-1 #4 + Astra P2-1)
	{
		const b = createLocalBackend({
			historyLimit: 2,
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.transact((tx) => tx.splice('r', 0, 0, '1'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 1, 0, '2'));
		b.stopCapturing();
		let fired = false;
		editor.onChange(() => {
			if (!fired && b.textOf('p') === 'anic') {
				fired = true;
				b.stopCapturing();
				editor.transact((tx) => tx.splice('r', 2, 0, '3'));
				b.stopCapturing();
				editor.transact((tx) => tx.splice('r', 3, 0, '4'));
			}
		});
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		preview('ni');
		end('');
		expect(b.textOf('r')).toBe('1234');
		const steps: string[] = [];
		while (editor.undo()) steps.push(b.textOf('r'));
		expect(steps).toEqual(['123', '12']);
	}
});

test('onBeforeCommit side-effect transaction does not steal preview seal or coalesce (Neon P1-3)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		let done = false;
		const plugin: Plugin = (ed) => ({
			onBeforeCommit(tx) {
				if (!done && tx.ops.some((o) => o.op === 'splice' && o.block === 'p')) {
					done = true;
					ed.transact((t2) => t2.splice('r', 0, 0, 'SIDE'), 'side-effect');
				}
			}
		});
		const { editor, start, preview, end } = composition(b, [plugin]);
		start();
		preview('n');
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('r')).toBe('SIDE123');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('r')).toBe('123');
		expect(b.canUndo()).toBe(false);
	}
});

test('reviewPlugin edit -> suggest switch works on blocksSelection compositionend and after local prepend (Neon P1-2 + Astra P1-8)', () => {
	// (a) blocksSelection compositionend in suggest mode
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host } = composition(b, [
			reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'edit' })
		]);
		const rev = getReviewController(editor)!;
		editor.setSelection({ kind: 'blocks', ids: ['p', 'q'] });
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		rev.setMode('suggest');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(rev.list().length).toBeGreaterThan(0);
		rev.acceptAll();
		expect(b.order().map((id) => b.textOf(id))).toEqual(['日']);
	}
	// (b) Cross-block compositionstart + local tracked prepend '!' -> switch to suggest -> confirm '日' (Astra P1-8)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host } = composition(b, [
			reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'edit' })
		]);
		const rev = getReviewController(editor)!;
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, '!'));
		rev.setMode('suggest');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(rev.list().length).toBeGreaterThan(0);
		rev.acceptAll();
		expect(b.textOf('p')).toBe('!a日');
		expect(b.textOf('q')).toBe('z');
	}
});

test('cross-block composition + tracked split/insert/move/draft-delete restores both blocks cleanly on cancel and undo (Astra P1-2, P1-3 + Neon P1-6)', () => {
	// (a) CRDT + Local: cross-block preview 'n' + tracked split('p', 2, 's') -> cancel -> undo split -> ['abc', 'xyz']
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		for (const withPreview of [true, false]) {
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
					]
				}
			});
			const { editor, host, preview } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			if (withPreview) preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.split('p', withPreview ? 2 : 1, 'paragraph', 's'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			expect(b.order()).toContain('q');
			expect(b.textOf('q')).toBe('xyz');
			expect(editor.undo()).toBe(true);
			expect(b.order()).toEqual(['p', 'q']);
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('q')).toBe('xyz');
		}
	}
	// (b) Local: cross-block preview + tracked root insert -> cancel -> undo
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) =>
			tx.insert(null, 1, [{ id: 's', type: 'paragraph', runs: [{ text: 'S' }] }])
		);
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz', 'S']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['abc', 'xyz']);
	}
	// (c) Local: cross-block preview + tracked delete of draft unit + direct undo
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'world' }] }
				]
			}
		});
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 2), point('q', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('X');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 2, 1));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'world']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['hello', 'world']);
	}
	// (d) Local: cross-block runPrep + tracked move of reparented child k to r
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }]
					},
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.move(['k'], 'r', 0));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order()).toEqual(['p', 'q', 'r', 'k']);
		expect(b.textOf('q')).toBe('xyz');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'k', 'r']);
		expect(b.parentOf('k')).toBe('q');
	}
});

test('local tracked remove([p]) during preview abandons cleanly without resurrecting orphan ghost on undo (Neon P1-5)', () => {
	const b = createLocalBackend({
		initial: {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		}
	});
	const { editor, start, preview } = composition(b);
	start();
	preview('n');
	b.stopCapturing();
	editor.transact((tx) => tx.remove(['p']));
	expect(editor.undo()).toBe(true);
	expect(b.order()).toEqual(['p', 'q']);
	expect(b.textOf('p')).toBe('abc');
});

test('local reparented child remote move/remove after tracked edit and remote text splice before commit+undo stay consistent (Astra P1-6 + Neon P1-7)', () => {
	// (a) Astra P1-6: remote move(['k'], 'r', 0) after tracked tail '!' -> cancel -> undo has no duplicate k
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }]
					},
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 3, 0, '!'));
		editor.transact((tx) => tx.move(['k'], 'r', 0), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r', 'k']);
		expect(b.children('q')).toEqual([]);
		expect(b.children('r')).toEqual(['k']);
	}
	// (b) Neon P1-7: remote text splice on reparented child k survives commit + undo
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }]
					}
				]
			}
		});
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		editor.transact((tx) => tx.splice('k', 3, 0, 'REMOTE'), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(editor.undo()).toBe(true);
		expect(b.textOf('k')).toBe('kidREMOTE');
	}
});

test('local exact unit-tagged stream preserves all interleaved tracked and remote edits (Astra P1-4, P1-5 + Neon P1-4, P1-8)', () => {
	// (a) Astra P1-4: tracked 'XY', remote 'Z' inside, remote delete 'Y'
	{
		const b = createLocalBackend({ initial });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'XY'));
		editor.transact((tx) => tx.splice('p', 1, 0, 'Z'), 'remote');
		editor.transact((tx) => tx.splice('p', 2, 1), 'remote');
		end('');
		expect(b.textOf('p')).toBe('XZabc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('Zabc');
	}
	// (b) Astra P1-5 (1): tracked replace 'a' -> 'X', remote delete 'X' -> undo restores 'abc'
	{
		const b = createLocalBackend({ initial });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 1, 'X'));
		editor.transact((tx) => tx.splice('p', 0, 1), 'remote');
		end('');
		expect(b.textOf('p')).toBe('bc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
	}
	// (c) Astra P1-5 (2): tracked 'X', remote replaces draft with 'Z', remote deletes 'Z' -> undo restores 'abc'
	{
		const b = createLocalBackend({ initial });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, 'X'));
		editor.transact((tx) => tx.splice('p', 2, 1, 'Z'), 'remote');
		editor.transact((tx) => tx.splice('p', 2, 1), 'remote');
		end('');
		expect(b.textOf('p')).toBe('Xabc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
	}
	// (d) Neon P1-4 #1: cross-block remote replace spanning/after draft
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'ab' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'cd' }] }
				]
			}
		});
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 1)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('12');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, '!'));
		editor.transact((tx) => tx.splice('p', 3, 2, 'QQ'), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order().map((id) => b.textOf(id))).toEqual(['!ab', 'cQQ']);
		expect(editor.undo()).toBe(true);
		expect(b.order().map((id) => b.textOf(id))).toEqual(['ab', 'cQQ']);
	}
	// (e) Neon P1-4 #2: single-block remote replace spanning end of draft + following char
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'aXYZde' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 4)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('12');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 4, 0, '!'));
		editor.transact((tx) => tx.splice('p', 2, 2, 'QQ'), 'remote');
		editor.transact((tx) => tx.splice('p', 5, 0, 'Z'), 'remote');
		end('');
		expect(b.textOf('p')).toBe('aXYZQQ!Ze');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('aXYZQQZe');
	}
	// (f) Neon P1-4 #3: remote delete over split draft + middle remote 'M'
	{
		const b = createLocalBackend({ initial });
		const { editor, start, preview, end } = composition(b);
		start();
		preview('12');
		editor.transact((tx) => tx.splice('p', 2, 0, 'M'), 'remote');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, '!'));
		editor.transact((tx) => tx.splice('p', 2, 2), 'remote');
		end('');
		expect(b.textOf('p')).toBe('!abc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
	}
	// (g) Neon P1-4 #4: remote insert+delete at tracked delete site and inside tracked insert
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(caret('p', 6));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 1, 4));
		editor.transact((tx) => tx.splice('p', 1, 0, 'QQ'), 'remote');
		editor.transact((tx) => tx.splice('p', 1, 2), 'remote');
		end('');
		expect(b.textOf('p')).toBe('af');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abcdef');
	}
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(caret('p', 6));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 2, 0, '1234'));
		editor.transact((tx) => tx.splice('p', 3, 1, 'QQ'), 'remote');
		editor.transact((tx) => tx.splice('p', 3, 2), 'remote');
		end('');
		expect(b.textOf('p')).toBe('ab134cdef');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abcdef');
	}
	// (h) Neon P1-8 #1: multi-splice tracked tx shifting then deleting draft
	{
		const b = createLocalBackend({ initial });
		const { editor, start, preview, end } = composition(b);
		start();
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => {
			tx.splice('p', 0, 0, 'XXXX');
			tx.splice('p', 5, 1);
		});
		editor.transact((tx) => tx.splice('p', 5, 0, 'R'), 'remote');
		end('');
		expect(b.textOf('p')).toBe('XXXXaRbc');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('aRbc');
	}
	// (i) Neon P1-8 #2: seam-crossing tracked splice on pre-preview cross-block join
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'ab' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'cd' }] }
				]
			}
		});
		const { editor, host } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 1)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 2));
		editor.transact((tx) => tx.splice('p', 0, 0, 'Z'), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		const afterCancel = b.order().map((id) => b.textOf(id));
		expect(editor.undo()).toBe(true);
		const afterUndo = b.order().map((id) => b.textOf(id));
		// 'Z' must stay in the same block across cancel and undo
		expect(afterCancel[0]!.includes('Z')).toBe(afterUndo[0]!.includes('Z'));
		expect(afterCancel[1]!.includes('Z')).toBe(afterUndo[1]!.includes('Z'));
	}
});

test('onBeforeInput targetRange migrating comp.b to another block re-watches the new host block (Neon P2-1)', async () => {
	const b = createLocalBackend({
		initial: {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		}
	});
	const { editor, host, view } = composition(b);
	editor.setSelection(caret('p', 0));
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const qNode = view.renderer.contentOf('q')!.firstChild!;
	const ev = new InputEvent('beforeinput', {
		inputType: 'insertCompositionText',
		data: 'n',
		isComposing: true
	});
	Object.defineProperty(ev, 'getTargetRanges', {
		value: () => [
			{ startContainer: qNode, startOffset: 1, endContainer: qNode, endOffset: 1, collapsed: true }
		]
	});
	host.dispatchEvent(ev);
	host.dispatchEvent(
		new InputEvent('input', { inputType: 'insertCompositionText', data: 'n', isComposing: true })
	);
	editor.transact((tx) => tx.patch('q', { type: 'quote' }), 'remote');
	await Promise.resolve();
	expect(host.hasAttribute('data-edytor-composing')).toBe(false);
});

test('local TrackUnit stream uses UTF-16 code units with surrogate pairs / emoji (Astra P1-1 + Neon P1-1)', () => {
	// (a) Emoji before edit
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: '😀abc' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 2), point('p', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 3, 1));
		end('');
		expect(b.textOf('p')).toBe('😀ac');
	}
	// (b) Emoji inside preview
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('😀');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 3, 1));
		end('');
		expect(b.textOf('p')).toBe('abd');
	}
});

test('reentrant undo, nested preview, compositionend, abandon, and blur during first preview / update stay consistent (Astra P1-2, P1-3 + Neon P1-3, P1-4)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) First-preview expanded-selection reentrant undo (Astra P1-2 + Neon P1-3 #1)
		{
			const b = make({ initial });
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					editor.undo();
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(b.canUndo()).toBe(false);
		}
		// (b) Update reentrant undo with non-conflicting intervening edit (Neon P1-3 #2)
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anic') {
					fired = true;
					editor.undo();
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.splice('r', 0, 0, 'X'));
			preview('ni');
			end('日');
			expect(b.textOf('r')).toBe('123');
			expect(b.textOf('p')).toBe('a日c');
		}
		// (c) Update reentrant undo with conflicting intervening edit on Local (Neon P1-3 #3)
		if (make === createLocalBackend) {
			const b = make({ initial });
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === '!anic') {
					fired = true;
					editor.undo();
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.splice('p', 0, 0, '!'));
			preview('ni');
			end('');
			expect(b.textOf('p')).toBe('abc');
		}
		// (d) Nested preview('ni') during first preview onChange -> cancel (Astra P1-3 #1)
		{
			const b = make({ initial });
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					preview('ni');
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			end('');
			expect(b.textOf('p')).toBe('abc');
			expect(portsOf(b).previewUndo).toBeUndefined();
			expect(b.canUndo()).toBe(false);
			expect(editor.undo()).toBe(false);
		}
		// (e) Synchronous compositionend('日') during first preview onChange -> undo (Astra P1-3 #2)
		{
			const b = make({ initial });
			const { editor, host, preview, end } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					end('日');
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			expect(b.textOf('p')).toBe('a日c');
			expect(portsOf(b).previewUndo).toBeUndefined();
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
		}
		// (f) Sync onChange remove(['p']) during first preview doesn't leak previewUndo (Neon P1-4 #1)
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview } = composition(b);
			editor.transact((tx) => tx.splice('r', 0, 0, 'PRIOR_'));
			b.stopCapturing();
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					editor.transact((tx) => tx.remove(['p']));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			expect(portsOf(b).previewUndo).toBeUndefined();
			expect(editor.undo()).toBe(true);
			expect(editor.undo()).toBe(true);
			expect(b.textOf('r')).toBe('123');
		}
		// (g) Sync onChange blur during first preview commits undoable step (Neon P1-4 #2)
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview } = composition(b);
			editor.transact((tx) => tx.splice('r', 0, 0, 'PRIOR_'));
			b.stopCapturing();
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					host.dispatchEvent(new FocusEvent('blur'));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			expect(b.textOf('p')).toBe('anc');
			expect(portsOf(b).previewUndo).toBeUndefined();
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('r')).toBe('123');
		}
	}
});

test('CRDT cross-block claim lineage handles confirm+undo, chained splits, multi-claim items, and undo/redo cycles (Astra P1-4, P1-5 + Neon P1-5)', () => {
	// (a) Confirm + split + undo twice (Astra P1-4)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		end('日');
		expect(editor.undo()).toBe(true);
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (b) Chained splits in one tx -> cancel -> undo (Astra P1-5 #1)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => {
			tx.split('p', 2, 'paragraph', 's');
			tx.split('s', 0, 'paragraph', 't');
		});
		end('');
		expect(b.order()).toContain('q');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (c) Multi-claim ContentAny item (c.length > 1) (Neon P1-5 #1)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'a' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'b' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: 'c' }] }
				]
			}
		});
		const { editor, host, end } = composition(b);
		editor.transact((tx) => tx.merge('q', 'p'));
		b.stopCapturing();
		editor.setSelection(rangeSelection(point('p', 1), point('r', 1)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 1, 'paragraph', 's'));
		end('');
		expect(b.order()).toContain('r');
		expect(b.textOf('r')).toBe('c');
	}
	// (d) split -> undo -> redo -> cancel (Astra P1-5 #2 + Neon P1-5 #2)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 1, 'paragraph', 's'));
		expect(editor.undo()).toBe(true);
		expect(editor.redo()).toBe(true);
		end('');
		expect(b.order()).toContain('q');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (e) split -> undo -> cancel -> redo (Neon P1-5 #3)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 1, 'paragraph', 's'));
		expect(editor.undo()).toBe(true);
		end('');
		expect(b.order()).toContain('q');
		expect(editor.redo()).toBe(true);
		expect(b.order()).toContain('q');
		expect(b.textOf('q')).toBe('xyz');
	}
});

test('local cross-block merge, host move, and multi-fragment split tracking preserve all content and structure (Astra P1-6, P1-7 + Neon P1-6, P1-9)', () => {
	// (a) Cross-block preview + merge('r', 'p') -> cancel -> undo (Astra P1-6 + Neon P1-9)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.merge('r', 'p'));
		end('');
		expect(b.order()).toContain('q');
		expect(b.textOf('q')).toBe('xyz');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('r')).toBe('123');
	}
	// (b) Cross-block preview + move(['p'], 'r', 0) -> cancel -> undo AND confirm -> undo (Astra P1-6)
	for (const confirmText of ['', '日']) {
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.move(['p'], 'r', 0));
		end(confirmText);
		if (confirmText) expect(editor.undo()).toBe(true);
		expect(b.order().filter((id) => id === 'p').length).toBe(1);
		expect(b.order()).toContain('q');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('r')).toBe('123');
	}
	// (c) Edit and second split in continuation 's' (Astra P1-7)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('s', 1, 0, '!'));
		end('');
		expect(b.textOf('p')).toBe('ab');
		expect(b.textOf('s')).toBe('c!d');
	}
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.split('s', 1, 'paragraph', 't'));
		end('');
		expect(b.textOf('p')).toBe('ab');
		expect(b.textOf('s')).toBe('c');
		expect(b.textOf('t')).toBe('d');
	}
	// (d) Follow-up edit on 'p' after split doesn't duplicate tail (Neon P1-6 #1)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 2), point('p', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 4, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 0, 0, '!'));
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abcd');
		expect(b.textOf('s')).toBe('ef');
	}
	// (e) Follow-up edit on 's' after split doesn't resurrect draft (Neon P1-6 #2)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 2), point('p', 3)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 1, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('s', 0, 0, '?'));
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('s')).toBe('bcdef');
	}
	// (f) Offset-0 split migrating comp.b to 's' restores 'q' cleanly (Neon P1-6 #3)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 0, 'paragraph', 's'));
		end('');
		expect(b.order()).toContain('q');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('p') + b.textOf('s')).toBe('abc');
	}
});

test('same-block onBeforeCommit side effect re-resolves IME offsets and preserves TrackUnit sync (Astra P1-8 + Neon P1-7)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Side effect during preview('ni') -> confirm('日')
		{
			const b = make({ initial });
			let fired = false;
			const plugin: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (!fired && tx.ops.some((o) => o.op === 'splice' && o.ins === 'ni')) {
						fired = true;
						ed.transact((t2) => t2.splice('p', 0, 0, '!'), 'side-effect');
					}
				}
			});
			const { editor, host, preview, end } = composition(b, [plugin]);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			preview('ni');
			end('日');
			expect(b.textOf('p')).toBe('!a日c');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('!abc');
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
		}
		// (b) Side effect during preview('ni') -> cancel
		{
			const b = make({ initial });
			let fired = false;
			const plugin: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (!fired && tx.ops.some((o) => o.op === 'splice' && o.ins === 'ni')) {
						fired = true;
						ed.transact((t2) => t2.splice('p', 0, 0, '!'), 'side-effect');
					}
				}
			});
			const { editor, host, preview, end } = composition(b, [plugin]);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			preview('ni');
			end('');
			expect(b.textOf('p')).toBe('!abc');
		}
	}
});

test('LocalBackend remote move and remote remove preserve parent/child tree invariants on undo (Astra P1-9 + Neon P1-2)', () => {
	// (a) Non-IME remote move (Neon P1-2 #1)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{
						id: 'a',
						type: 'paragraph',
						runs: [{ text: 'a' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'k' }] }]
					},
					{ id: 'b', type: 'paragraph', runs: [{ text: 'b' }] },
					{ id: 'c', type: 'paragraph', runs: [{ text: 'c' }] }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.move(['k'], 'b', 0));
		editor.transact((tx) => tx.move(['k'], 'c', 0), 'remote');
		expect(editor.undo()).toBe(true);
		const p = b.parentOf('k');
		expect(p).toBe('c');
		expect(b.children(p)).toContain('k');
		expect(b.children('a')).toEqual([]);
	}
	// (b) Non-IME remote remove (Neon P1-2 #2)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{
						id: 'a',
						type: 'paragraph',
						runs: [{ text: 'a' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'k' }] }]
					},
					{ id: 'b', type: 'paragraph', runs: [{ text: 'b' }] }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.move(['k'], 'b', 0));
		editor.transact((tx) => tx.remove(['k']), 'remote');
		expect(editor.undo()).toBe(true);
		expect(b.order().includes('k')).toBe(false);
		expect(b.block('k')).toBeUndefined();
	}
	// (c) IME + tracked prepend on 'r' + remote move('k' -> 'r') + cancel + undo (Astra P1-9)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 'q',
						type: 'paragraph',
						runs: [{ text: 'xyz' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'kid' }] }]
					},
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('r', 0, 0, '!'));
		editor.transact((tx) => tx.move(['k'], 'r', 0), 'remote');
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.parentOf('k')).toBe('r');
		expect(b.children('r')).toContain('k');
		expect(b.order()).toContain('k');
	}
});

test('large local insertion during preview does not throw stack overflow and atom IDs stay stable (Astra P1-10, P2-1 + Neon P2-1)', () => {
	// (a) 150,000-char insertion during preview
	{
		const b = createLocalBackend({ initial });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(caret('p', 1));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		const big = 'X'.repeat(150_000);
		expect(() => editor.transact((tx) => tx.splice('p', 0, 0, big))).not.toThrow();
		end('');
		expect(b.textOf('p').length).toBe(150_003);
	}
	// (b) Atom inserted without explicit id preserves its id across cancel
	{
		const b = createLocalBackend({ initial });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) =>
			tx.splice('p', 0, 0, { atom: true, type: 'mention', data: { label: 'Ada' } } as never)
		);
		const first = b.block('p')!.runs[0] as { atom?: boolean; id?: string };
		const origId = first.id;
		expect(origId).toBeTruthy();
		end('');
		const after = b.block('p')!.runs[0] as { atom?: boolean; id?: string };
		expect(after.id).toBe(origId);
	}
});

test('runPrep emptying the whole document ([table, code]) re-anchors comp onto the materialized paragraph (Neon P1-8)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{
						id: 't1',
						type: 'table',
						children: [
							{
								id: 'r0',
								type: 'tableRow',
								children: [{ id: 'c00', type: 'tableCell', runs: [{ text: 'hi' }] }]
							}
						]
					},
					{ id: 'code1', type: 'code', runs: [{ text: 'x' }] }
				]
			}
		});
		const { editor, host, view } = composition(b, [richTextPlugin(), tablePlugin(), codePlugin()]);
		editor.setSelection(rangeSelection(point('c00', 0), point('code1', 1)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		const inp = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
		host.dispatchEvent(new InputEvent('beforeinput', inp));
		const id = b.order()[0]!;
		view.renderer.contentOf(id)!.textContent = 'n';
		host.dispatchEvent(new InputEvent('input', inp));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(b.order().map((k) => b.textOf(k))).toEqual(['日']);
	}
});

test('blocksSelection edit -> suggest after live preview proposes the replacement for review (Astra P2-2)', () => {
	const b = createCrdtBackend({
		initial: {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		}
	});
	const { editor, host, view } = composition(b, [
		reviewPlugin({ user: { id: 'ada', name: 'Ada' }, mode: 'edit' })
	]);
	const rev = getReviewController(editor)!;
	editor.setSelection({ kind: 'blocks', ids: ['p', 'q'] });
	host.dispatchEvent(new CompositionEvent('compositionstart'));
	const inp = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
	host.dispatchEvent(new InputEvent('beforeinput', inp));
	const id = b.order()[0]!;
	view.renderer.contentOf(id)!.textContent = 'n';
	host.dispatchEvent(new InputEvent('input', inp));
	rev.setMode('suggest');
	host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
	expect(rev.list().length).toBeGreaterThan(0);
	rev.acceptAll();
	expect(b.order().map((k) => b.textOf(k))).toEqual(['日']);
});

test('CRDT reentrant editor.undo() inside onChange during um.undo() executes both undos and returns true (Neon P2-2)', () => {
	const b = createCrdtBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'a' }] }] }
	});
	const editor = createEditor({ backend: b });
	editor.transact((tx) => tx.splice('p', 1, 0, 'b'));
	b.stopCapturing();
	editor.transact((tx) => tx.splice('p', 2, 0, 'c'));
	b.stopCapturing();
	let fired = false,
		inner = false;
	editor.onChange((c) => {
		if (!fired && c.history) {
			fired = true;
			inner = editor.undo();
		}
	});
	const outer = editor.undo();
	expect(inner).toBe(true);
	expect(outer).toBe(true);
	expect(b.textOf('p')).toBe('a');
});

test('LocalBackend undo preserves acyclic reachable tree across remote move, insert, remove, and same-parent reorder (R7 Astra P1-1, P2-1 + Neon P1-7)', () => {
	const checkTree = (b: ReturnType<typeof createLocalBackend>) => {
		const order = b.order();
		const seen = new Set(order);
		expect(seen.size).toBe(order.length);
		for (const id of order) {
			const p = b.parentOf(id);
			if (p !== null) {
				expect(seen.has(p)).toBe(true);
				expect(b.children(p)).toContain(id);
			} else {
				expect(b.children(null)).toContain(id);
			}
			for (const c of b.children(id)) {
				expect(b.block(c)).toBeDefined();
				expect(b.parentOf(c)).toBe(id);
			}
		}
		for (const r of b.children(null)) {
			expect(b.block(r)).toBeDefined();
			expect(b.parentOf(r)).toBeNull();
		}
		expect(b.toJSON().children.every(Boolean)).toBe(true);
	};
	// (a) Local move(k -> root), remote move(a -> k), undo -> no cycle!
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{
						id: 'a',
						type: 'paragraph',
						runs: [{ text: 'a' }],
						children: [{ id: 'k', type: 'paragraph', runs: [{ text: 'k' }] }]
					},
					{ id: 'b', type: 'paragraph', runs: [{ text: 'b' }] },
					{ id: 'c', type: 'paragraph', runs: [{ text: 'c' }] }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.move(['k'], null, 0));
		editor.transact((tx) => tx.move(['a'], 'k', 0), 'remote');
		expect(editor.undo()).toBe(true);
		checkTree(b);
		expect(b.order()).toContain('a');
		expect(b.order()).toContain('k');
		expect(b.parentOf('a')).toBe('k');
	}
	// (b) Local insert(d), remote move(k -> d), undo -> k remains reachable
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'a', type: 'paragraph', children: [{ id: 'k', type: 'paragraph' }] },
					{ id: 'b', type: 'paragraph' }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.insert(null, 0, [{ id: 'd', type: 'paragraph' }]));
		editor.transact((tx) => tx.move(['k'], 'd', 0), 'remote');
		expect(editor.undo()).toBe(true);
		checkTree(b);
		expect(b.order()).toContain('k');
		expect(b.block('d')).toBeUndefined();
	}
	// (c) Local insert(d), remote move(d -> b), undo -> no dangling d in b.children
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'a', type: 'paragraph' },
					{ id: 'b', type: 'paragraph' }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.insert('a', 0, [{ id: 'd', type: 'paragraph' }]));
		editor.transact((tx) => tx.move(['d'], 'b', 0), 'remote');
		expect(editor.undo()).toBe(true);
		checkTree(b);
		expect(b.children('b')).not.toContain('d');
	}
	// (d) Local move(k -> root), remote remove(a), undo -> k stays reachable
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'a', type: 'paragraph', children: [{ id: 'k', type: 'paragraph' }] },
					{ id: 'b', type: 'paragraph' }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.move(['k'], null, 0));
		editor.transact((tx) => tx.remove(['a']), 'remote');
		expect(editor.undo()).toBe(true);
		checkTree(b);
		expect(b.order()).toContain('k');
	}
	// (e) Local move(b -> a), remote insert(x -> a), undo -> x stays in a
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'a', type: 'paragraph' },
					{ id: 'b', type: 'paragraph' }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.move(['b'], 'a', 0));
		editor.transact((tx) => tx.insert('a', 0, [{ id: 'x', type: 'paragraph' }]), 'remote');
		expect(editor.undo()).toBe(true);
		checkTree(b);
		expect(b.children('a')).toContain('x');
	}
	// (f) Same-parent remote reorder preserved on undo (Astra P2-1)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph' },
					{ id: 'q', type: 'paragraph' },
					{ id: 'r', type: 'paragraph' }
				]
			}
		});
		const editor = createEditor({ backend: b });
		editor.transact((tx) => tx.insert(null, 3, [{ id: 'd', type: 'paragraph' }]));
		editor.transact((tx) => tx.move(['q'], null, 0), 'remote');
		expect(editor.undo()).toBe(true);
		checkTree(b);
		expect(b.children(null)).toEqual(['q', 'p', 'r']);
	}
});

test('table-to-code runPrep cancel and confirm+undo restore exact blocks without phantom paragraph or wiped code (R7 Astra P1-2 + Neon P1-1)', () => {
	const makeDoc = () => ({
		children: [
			{
				id: 't1',
				type: 'table',
				children: [
					{
						id: 'r0',
						type: 'tableRow',
						children: [{ id: 'c00', type: 'tableCell', runs: [{ text: 'hi' }] }]
					}
				]
			},
			{ id: 'code1', type: 'code', runs: [{ text: 'x' }] }
		]
	});
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		for (const mode of ['cancel-bare', 'cancel-preview', 'confirm-undo'] as const) {
			const b = make({ initial: makeDoc() });
			const { editor, host, view } = composition(b, [
				richTextPlugin(),
				tablePlugin(),
				codePlugin()
			]);
			editor.setSelection(rangeSelection(point('c00', 0), point('code1', 1)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			const matId = b.order()[0]!;
			if (mode !== 'cancel-bare') {
				const inp = { inputType: 'insertCompositionText', data: 'n', isComposing: true };
				host.dispatchEvent(new InputEvent('beforeinput', inp));
				view.renderer.contentOf(matId)!.textContent = 'n';
				host.dispatchEvent(new InputEvent('input', inp));
			}
			host.dispatchEvent(
				new CompositionEvent('compositionend', { data: mode === 'confirm-undo' ? '日' : '' })
			);
			if (mode === 'confirm-undo') expect(editor.undo()).toBe(true);
			expect(b.order()).toEqual(['t1', 'r0', 'c00', 'code1']);
			expect(b.textOf('c00')).toBe('hi');
			expect(b.textOf('code1')).toBe('x');
			expect(b.block(matId)).toBeUndefined();
		}
	}
});

test('CRDT peer-owned split, evicted local split, and non-claim {m} attr keep exact claim lineage (R7 Astra P1-3, P1-4 + Neon P2-1)', () => {
	const init3 = () => ({
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	});
	// (a) Peer-owned split + cancel OR confirm+undo + peer undo (Astra P1-3)
	for (const confirmText of ['', '日']) {
		const a = createCrdtBackend({ initial: init3() });
		const b = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		const ca = composition(a);
		const eb = createEditor({ backend: b });
		ca.editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		ca.host.dispatchEvent(new CompositionEvent('compositionstart'));
		ca.preview('n');
		b.applyUpdate(a.encodeState(), 'remote');
		eb.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		a.applyUpdate(b.encodeState(), 'remote');
		ca.end(confirmText);
		if (confirmText) expect(ca.editor.undo()).toBe(true);
		b.applyUpdate(a.encodeState(), 'remote');
		expect(eb.undo()).toBe(true);
		a.applyUpdate(b.encodeState(), 'remote');
		b.applyUpdate(a.encodeState(), 'remote');
		for (const peer of [a, b]) {
			expect(peer.order()).toEqual(['p', 'q', 'r']);
			expect(peer.textOf('p')).toBe('abc');
			expect(peer.textOf('q')).toBe('xyz');
			expect(peer.textOf('r')).toBe('123');
		}
	}
	// (b) Evicted local split after 201 edits (Astra P1-4)
	for (const confirmText of ['', '日']) {
		const b = createCrdtBackend({ initial: init3() });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		for (let i = 0; i < 201; i++) {
			b.stopCapturing();
			editor.transact((tx) => tx.splice('r', 0, 0, '.'));
		}
		end(confirmText);
		if (confirmText) expect(editor.undo()).toBe(true);
		expect(b.order()).toContain('q');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('p')).toBe('abc');
	}
	// (c) Non-claim { m: 'q' } data attr does not corrupt array data (Neon P2-1)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{
						id: 'p',
						type: 'paragraph',
						data: { items: ['keep1', 'keep2'] },
						runs: [{ text: 'abc' }]
					},
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => {
			tx.split('p', 2, 'paragraph', 's');
			tx.patch('p', { data: { meta: { m: 'q' } } });
		});
		end('');
		expect((b.block('p')!.data as { items?: string[] }).items).toEqual(['keep1', 'keep2']);
		expect(b.order()).toContain('q');
	}
});

test('removing composing host cleans provisional text and cross-block preimage on undo (R7 Astra P1-5)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Single-block remove
		{
			const b = make({ initial });
			const { editor, host, preview } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.remove(['p']));
			expect(editor.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
		}
		// (b) Cross-block remove
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview } = composition(b);
			editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			b.stopCapturing();
			editor.transact((tx) => tx.remove(['p']));
			expect(editor.undo()).toBe(true);
			expect(b.order()).toEqual(['p', 'q', 'r']);
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('q')).toBe('xyz');
		}
	}
});

test('local multi-fragment splits, split+merge, continuation snapshots, merge source runs, ancestor remove, !safe fallback, and remote format stay exact (R7 Astra P1-6, P1-7, P1-8 + Neon P1-2, P1-3, P1-4, P2-2)', () => {
	// (a) Same-tx double split p->s->t (Astra P1-6 #1)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => {
			tx.split('p', 2, 'paragraph', 's');
			tx.split('s', 0, 'paragraph', 't');
		});
		end('');
		expect(b.order()).toContain('q');
		expect(b.textOf('q')).toBe('xyz');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (b) Split p->s then merge s->p (Astra P1-6 #2)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.merge('s', 'p'));
		end('');
		expect(b.order()).toContain('q');
		expect(editor.undo()).toBe(true);
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (c) Continuation move(['s'], 'r', 0) and side-1 splice in 's' don't duplicate 'z' (Astra P1-7 + Neon P1-3)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.move(['s'], 'r', 0));
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('s')).toBe('');
		expect(b.textOf('q')).toBe('xyz');
	}
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('s', 1, 0, '!'));
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('s')).toBe('');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (d) Same-tx splice('r') + merge('r', 'p') preserves '!' (Astra P1-8)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => {
			tx.splice('r', 0, 0, '!');
			tx.merge('r', 'p');
		});
		end('');
		expect(b.textOf('p')).toBe('abc!123');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (e) !safe fallback across split fragments doesn't duplicate tail or resurrect draft (Neon P1-2)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.merge('p', 'r'));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('ab');
		expect(b.textOf('s')).toBe('cd');
	}
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 0, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.merge('s', 'r'));
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('');
		expect(b.textOf('s')).toBe('abcd');
	}
	// (f) Indirect ancestor remove(['a']) leaves no dangling q in roots (Neon P1-4)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{
						id: 'a',
						type: 'paragraph',
						runs: [{ text: 'a' }],
						children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }]
					},
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.remove(['a']));
		expect(editor.undo()).toBe(true);
		for (const r of b.children(null)) expect(b.block(r)).toBeDefined();
		expect(b.toJSON().children.every(Boolean)).toBe(true);
	}
	// (g) Remote format on split continuation fragment 's' doesn't double-apply marks (Neon P2-2)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'aaaaaa' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('nn');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 0, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.splice('s', 7, 0, '!'));
		editor.transact((tx) => tx.format('s', 3, 2, { bold: true }), 'remote');
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.block('s')!.runs).toEqual([
			{ text: 'aa' },
			{ text: 'aa', marks: { bold: true } },
			{ text: 'aa' }
		]);
	}
});

test('onBeforeCommit chained hooks, overlapping first-write side effects, runPrep side effect, and ending comp in hook stay exact (R7 Astra P1-9 + Neon P1-5, P1-6)', () => {
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		// (a) Chained hooks: rewrite '日' -> '月', second hook prepends '!' (Astra P1-9 #1)
		{
			const b = make({ initial });
			let didPrepend = false;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					for (const op of tx.ops)
						if (op.op === 'splice' && op.ins === '日') (op as { ins: string }).ins = '月';
				}
			});
			const p2: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (!didPrepend && tx.ops.some((o) => o.op === 'splice' && o.ins === '月')) {
						didPrepend = true;
						ed.transact((t2) => t2.splice('p', 0, 0, '!'), 'side-effect');
					}
				}
			});
			const { editor, host, preview, end } = composition(b, [p1, p2]);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			end('日');
			expect(b.textOf('p')).toBe('!a月c');
		}
		// (b) Overlapping first-write side effect deletes part of selection (Astra P1-9 #2 + Neon P1-5b)
		{
			const b = make({
				initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] }
			});
			let fired = false;
			const plugin: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (!fired && tx.ops.some((o) => o.op === 'splice' && o.block === 'p')) {
						fired = true;
						ed.transact((t2) => t2.splice('p', 2, 1), 'side-effect');
					}
				}
			});
			const { editor, host, preview, end } = composition(b, [plugin]);
			editor.setSelection(rangeSelection(point('p', 1), point('p', 3)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			end('日');
			expect(b.textOf('p')).toBe('a日d');
		}
		// (c) Ending comp inside onBeforeCommit does not corrupt selection or new composition (Neon P1-6)
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			let fired = false;
			let endFn!: (s: string) => void;
			let hostEl!: HTMLElement;
			const plugin: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (!fired && tx.ops.some((o) => o.op === 'splice' && o.ins === 'ni')) {
						fired = true;
						endFn('日');
						ed.setSelection(caret('r', 1));
						hostEl.dispatchEvent(new CompositionEvent('compositionstart'));
					}
				}
			});
			const c = composition(b, [plugin]);
			endFn = c.end;
			hostEl = c.host;
			c.editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			c.host.dispatchEvent(new CompositionEvent('compositionstart'));
			c.preview('n');
			c.preview('ni');
			expect(b.textOf('p')).toBe('a日c');
			expect(b.textOf('r')).toBe('123');
		}
	}
	// (d) Local first-preview prepend keeps attachPv bounds exact (Neon P1-5a)
	{
		const b = createLocalBackend({ initial });
		let fired = false;
		const plugin: Plugin = (ed) => ({
			onBeforeCommit(tx) {
				if (!fired && tx.ops.some((o) => o.op === 'splice' && o.ins === 'n')) {
					fired = true;
					ed.transact((t2) => t2.splice('p', 0, 0, '!'), 'side-effect');
				}
			}
		});
		const { editor, host, preview, end } = composition(b, [plugin]);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 1, 1, 'X'));
		end('');
		expect(b.textOf('p')).toBe('!Xbc');
	}
	// (e) Local runPrep side effect prepending to 'q' refreshes join.offset (Neon P1-5c)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		let fired = false;
		const plugin: Plugin = (ed) => ({
			onBeforeCommit(tx) {
				if (!fired && tx.ops.some((o) => o.op === 'merge')) {
					fired = true;
					ed.transact((t2) => t2.splice('q', 0, 0, '!'), 'side-effect');
				}
			}
		});
		const { editor, host, preview, end } = composition(b, [plugin]);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 2, 1, 'Z'));
		end('');
		expect(b.textOf('q')).toBe('!xyZ');
	}
});

test('CRDT ydoc update during preview preserves both ChangeReports, deferred double undo/blur work, and reentrant CRDT undo keeps inner selection (R7 Neon P1-8, P2-3 + Astra P2-2)', () => {
	// (a) CRDT ydoc.on('update') applying remote delete('p') during preview('n') (Neon P1-8)
	{
		const b = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		const peer = createCrdtBackend();
		peer.applyUpdate(b.encodeState(), 'remote');
		const peerEd = createEditor({ backend: peer });
		peerEd.transact((tx) => tx.remove(['p']));
		const remoteDeleteP = peer.encodeState();
		const { editor, host, preview } = composition(b);
		const seen: { origin: unknown; local: boolean }[] = [];
		editor.onChange((c) => seen.push({ origin: c.origin, local: c.local }));
		let injected = false;
		b.ydoc.on('update', () => {
			if (!injected && b.textOf('p') === 'anc') {
				injected = true;
				b.applyUpdate(remoteDeleteP, 'remote');
			}
		});
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		expect(seen.length).toBeGreaterThanOrEqual(2);
		expect(seen.at(-1)?.local).toBe(false);
		expect(seen.at(-1)?.origin).toBe('remote');
		expect(host.hasAttribute('data-edytor-composing')).toBe(false);
	}
	// (b) Double reentrant editor.undo() and undo+blur in first onChange (Astra P2-2)
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		{
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview } = composition(b);
			editor.transact((tx) => tx.splice('r', 0, 0, 'X'));
			b.stopCapturing();
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					expect(editor.undo()).toBe(true);
					expect(editor.undo()).toBe(true);
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('r')).toBe('123');
		}
		{
			const b = make({ initial });
			const { editor, host, preview } = composition(b);
			let fired = false;
			editor.onChange(() => {
				if (!fired && b.textOf('p') === 'anc') {
					fired = true;
					expect(editor.undo()).toBe(true);
					host.dispatchEvent(new FocusEvent('blur'));
				}
			});
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			expect(b.textOf('p')).toBe('abc');
		}
	}
	// (c) CRDT reentrant undo inside onChange restores inner selection (Neon P2-3)
	{
		const b = createCrdtBackend({ initial });
		const editor = createEditor({ backend: b });
		editor.setSelection(caret('p', 1));
		editor.transact((tx) => {
			tx.splice('p', 1, 0, 'X');
			tx.selection = caret('p', 2);
		});
		b.stopCapturing();
		editor.transact((tx) => {
			tx.splice('p', 2, 0, 'Y');
			tx.selection = caret('p', 3);
		});
		b.stopCapturing();
		let fired = false;
		editor.onChange((c) => {
			if (!fired && c.history) {
				fired = true;
				editor.undo();
			}
		});
		editor.undo();
		expect(b.textOf('p')).toBe('abc');
		expect(editor.selection).toEqual(caret('p', 1));
	}
});

test('runPrep deleting table+code preserves untouched trailing/leading paragraph and replaces in place (R8 Astra P1-1 + Neon P2-4)', () => {
	// (a) [table(hi), code(xy), p(abc)] — cancel without preview must not wipe p
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{
						id: 't1',
						type: 'table',
						children: [
							{
								id: 'r0',
								type: 'tableRow',
								children: [{ id: 'c00', type: 'tableCell', runs: [{ text: 'hi' }] }]
							}
						]
					},
					{ id: 'code1', type: 'code', runs: [{ text: 'xy' }] },
					{ id: 'p0', type: 'paragraph', runs: [{ text: 'abc' }] }
				]
			}
		});
		const { editor, host } = composition(b, [tablePlugin(), codePlugin()]);
		editor.setSelection(rangeSelection(point('c00', 0), point('code1', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.textOf('p0')).toBe('abc');
		expect(b.textOf('c00')).toBe('hi');
		expect(b.textOf('code1')).toBe('xy');
	}
	// (b) [p0(before), table(hi), code(xy)] — typing replaces [table, code] in place, not prepending onto p0
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		const b = make({
			initial: {
				children: [
					{ id: 'p0', type: 'paragraph', runs: [{ text: 'before' }] },
					{
						id: 't1',
						type: 'table',
						children: [
							{
								id: 'r0',
								type: 'tableRow',
								children: [{ id: 'c00', type: 'tableCell', runs: [{ text: 'hi' }] }]
							}
						]
					},
					{ id: 'code1', type: 'code', runs: [{ text: 'xy' }] }
				]
			}
		});
		const { editor, host } = composition(b, [tablePlugin(), codePlugin()]);
		editor.setSelection(rangeSelection(point('c00', 0), point('code1', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		host.dispatchEvent(
			new InputEvent('beforeinput', {
				inputType: 'insertCompositionText',
				data: '日',
				isComposing: true,
				cancelable: true
			})
		);
		host.dispatchEvent(
			new InputEvent('input', {
				inputType: 'insertCompositionText',
				data: '日',
				isComposing: true
			})
		);
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
		expect(b.textOf('p0')).toBe('before');
		expect(b.children(null).length).toBe(2);
		expect(b.textOf(b.children(null)[1]!)).toBe('日');
		expect(editor.undo()).toBe(true);
		expect(b.children(null)).toEqual(['p0', 't1', 'code1']);
		expect(b.textOf('p0')).toBe('before');
		expect(b.textOf('c00')).toBe('hi');
		expect(b.textOf('code1')).toBe('xy');
	}
});

test('onBeforeCommit cancelling first preview without mutating version or chaining delete/split stays exact (R8 Neon P1-1, P1-5 + Astra P1-4)', () => {
	// (a) Cancel/blur first preview inside onBeforeCommit without version bump (Neon P1-1)
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		for (const restart of [false, true]) {
			let runEnd!: (s: string) => void;
			let edRef!: ReturnType<typeof createEditor>;
			let hostRef!: HTMLElement;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === 'n')) {
						runEnd('');
						if (restart) {
							edRef.setSelection(caret('r', 1));
							hostRef.dispatchEvent(new CompositionEvent('compositionstart'));
						}
					}
				}
			});
			const b = make({
				initial: {
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			});
			const { editor, host, preview, end } = composition(b, [p1]);
			runEnd = end;
			edRef = editor;
			hostRef = host;
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview('n');
			if (restart) {
				preview('x');
				end('X');
				expect(b.textOf('p')).toBe('abc');
				expect(b.textOf('r')).toBe('1X23');
			} else {
				expect(b.textOf('p')).toBe('abc');
				expect(b.canUndo()).toBe(false);
			}
		}
	}
	// (b) Chained hooks: hook 1 rewrites final 日 -> 月, hook 2 deletes draft unit or splits host (Astra P1-4 + Neon P1-5)
	for (const make of [createLocalBackend, createCrdtBackend] as const) {
		for (const mode of ['delete-partial', 'delete-full', 'split'] as const) {
			const b = make({ initial });
			let edRef!: ReturnType<typeof createEditor>;
			const h1: Plugin = () => ({
				onBeforeCommit(tx) {
					for (const o of tx.ops)
						if (o.op === 'splice' && o.ins === '日') (o as { ins?: string }).ins = '月';
				}
			});
			const h2: Plugin = () => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === '月')) {
						if (mode === 'delete-partial') edRef.transact((t) => t.splice('p', 2, 1));
						else if (mode === 'delete-full') edRef.transact((t) => t.splice('p', 1, 1));
						else edRef.transact((t) => t.split('p', 0, 'paragraph', 's'));
					}
				}
			});
			const { editor, host, preview, end } = composition(b, [h1, h2]);
			edRef = editor;
			editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			preview(mode === 'delete-partial' ? 'nn' : 'n');
			end('日');
			if (mode === 'split') {
				expect(b.textOf('p')).toBe('');
				expect(b.textOf('s')).toBe('a月c');
			} else {
				expect(b.textOf('p')).toBe('a月c');
			}
		}
	}
});

test('local cross-block move/remove/merge, non-merged [p, code], dead-fragment insertUnits, and remote split stay exact (R8 Astra P1-2, P1-3 + Neon P1-2, P1-4, P2-3)', () => {
	const init3 = () => ({
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	});
	// (a) move(['r'], 'p', 0) cancel + undo, and confirm + 2x undo (Astra P1-2 + Neon P1-4 #2a/#2b)
	for (const confirmText of ['', '日']) {
		const b = createLocalBackend({ initial: init3() });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.move(['r'], 'p', 0));
		end(confirmText);
		if (confirmText) expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.parentOf('r')).toBe('p');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('r')).toBe('123');
	}
	// (b) split('p', 2, 's') then remove(['s']) -> cancel + undo (Astra P1-2)
	{
		const b = createLocalBackend({ initial: init3() });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.remove(['s']));
		end('');
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xy');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('q')).toBe('xyz');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['p', 'q', 'r']);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (c) split('p', 2, 's') then remove(['p']) -> undo must not duplicate 'z' (Neon P1-4 #2c)
	{
		const b = createLocalBackend({ initial: init3() });
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.remove(['p']));
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('s')).toBe('');
	}
	// (d) split('p', 0, 's') then remove(['p']) -> cancel keeps s='abc', q='xyz' (Neon P1-4 #2d)
	{
		const b = createLocalBackend({ initial: init3() });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 0, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => tx.remove(['p']));
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(b.order()).toContain('q');
		expect(b.textOf('s')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
	}
	// (e) Non-merged [p, code] edit on code during preview -> cancel restores both (Neon P1-4)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'code1', type: 'code', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const { editor, host, preview, end } = composition(b, [codePlugin()]);
		editor.setSelection(rangeSelection(point('p', 1), point('code1', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('code1', 1, 0, '!'));
		end('');
		expect(b.textOf('p')).toBe('abc');
		expect(b.textOf('code1')).toBe('xyz!');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('code1')).toBe('xyz');
	}
	// (f) Dead merged fragment not shifted when inserting past its startIdx (Neon P1-2)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] }
		});
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('p', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		editor.transact((tx) => {
			tx.merge('s', 'p');
			tx.splice('p', 3, 0, 'X');
		});
		end('');
		expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('ab');
		expect(b.textOf('s')).toBe('cd');
	}
	// (g) Remote split('p', 0, 'paragraph', 's') during cross-block preview (Astra P1-3)
	for (const confirmText of ['', '日']) {
		const b = createLocalBackend({ initial: init3() });
		const { editor, host, preview, end } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.commit([{ op: 'split', block: 'p', offset: 0, newId: 's', type: 'paragraph' }], 'remote');
		end(confirmText);
		if (confirmText) expect(editor.undo()).toBe(true);
		expect(b.textOf('p')).toBe('');
		expect(b.textOf('s')).toBe('abc');
		expect(b.textOf('q')).toBe('xyz');
		expect(b.textOf('r')).toBe('123');
	}
	// (h) Cross-block side-1 edit then remote remove(['p']) does not resurrect 'q' on undo (Neon P2-3)
	{
		const b = createLocalBackend({ initial: init3() });
		const { editor, host, preview } = composition(b);
		editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		host.dispatchEvent(new CompositionEvent('compositionstart'));
		preview('n');
		b.stopCapturing();
		editor.transact((tx) => tx.splice('p', 2, 0, '!'));
		b.commit([{ op: 'remove', ids: ['p'] }], 'remote');
		expect(editor.undo()).toBe(true);
		expect(b.order()).toEqual(['r']);
	}
});

test('CRDT peer host removal, 2-step peer splits, and multi-claim items stay convergent (R8 Astra P1-5, P1-6 + Neon P1-3)', () => {
	const init3 = () => ({
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	});
	// (a) Peer removes p during preview (with and without preview text), then peer undoes (Astra P1-5)
	for (const withPreview of [true, false]) {
		const a = createCrdtBackend({ initial: init3() });
		const b = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		const ea = composition(a);
		const eb = createEditor({ backend: b });
		ea.editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		ea.host.dispatchEvent(new CompositionEvent('compositionstart'));
		if (withPreview) ea.preview('n');
		b.applyUpdate(a.encodeState(), 'remote');
		eb.transact((tx) => tx.remove(['p']));
		a.applyUpdate(b.encodeState(), 'remote');
		ea.host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		b.applyUpdate(a.encodeState(), 'remote');
		expect(eb.undo()).toBe(true);
		a.applyUpdate(b.encodeState(), 'remote');
		b.applyUpdate(a.encodeState(), 'remote');
		for (const peer of [a, b]) {
			expect(peer.order()).toEqual(['p', 'q', 'r']);
			expect(peer.textOf('p')).toBe('abc');
			expect(peer.textOf('q')).toBe('xyz');
			expect(peer.textOf('r')).toBe('123');
		}
	}
	// (b) 2-step peer split p->s then s->t, cancel or confirm+undo, peer undoes only 2nd split (Astra P1-6 + Neon P1-3A)
	for (const confirmText of ['', '日']) {
		const a = createCrdtBackend({ initial: init3() });
		const b = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		const ea = composition(a);
		const eb = createEditor({ backend: b });
		ea.editor.setSelection(rangeSelection(point('p', 1), point('q', 2)));
		ea.host.dispatchEvent(new CompositionEvent('compositionstart'));
		ea.preview('n');
		b.applyUpdate(a.encodeState(), 'remote');
		eb.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.stopCapturing();
		a.applyUpdate(b.encodeState(), 'remote');
		eb.transact((tx) => tx.split('s', 0, 'paragraph', 't'));
		b.stopCapturing();
		a.applyUpdate(b.encodeState(), 'remote');
		ea.end(confirmText);
		if (confirmText) expect(ea.editor.undo()).toBe(true);
		b.applyUpdate(a.encodeState(), 'remote');
		expect(eb.undo()).toBe(true);
		a.applyUpdate(b.encodeState(), 'remote');
		b.applyUpdate(a.encodeState(), 'remote');
		for (const peer of [a, b]) {
			expect(peer.order()).toContain('q');
			expect(peer.textOf('q')).toBe('xyz');
			expect(peer.textOf('p')).toBe('abc');
		}
	}
	// (c) Multi-claim item moved into s by local split, then peer splits s->t and undoes (Neon P1-3B)
	{
		const a = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q1', type: 'paragraph', runs: [{ text: 'def' }] },
					{ id: 'q2', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const b = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		const ea = composition(a);
		const eb = createEditor({ backend: b });
		ea.editor.setSelection(rangeSelection(point('p', 1), point('q2', 2)));
		ea.host.dispatchEvent(new CompositionEvent('compositionstart'));
		ea.preview('n');
		a.stopCapturing();
		ea.editor.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		b.applyUpdate(a.encodeState(), 'remote');
		eb.transact((tx) => tx.split('s', 0, 'paragraph', 't'));
		a.applyUpdate(b.encodeState(), 'remote');
		ea.end('');
		b.applyUpdate(a.encodeState(), 'remote');
		expect(eb.undo()).toBe(true);
		a.applyUpdate(b.encodeState(), 'remote');
		b.applyUpdate(a.encodeState(), 'remote');
		for (const peer of [a, b]) {
			expect(peer.order()).toContain('q1');
			expect(peer.order()).toContain('q2');
			expect(peer.textOf('q1')).toBe('def');
			expect(peer.textOf('q2')).toBe('xyz');
		}
	}
});

test('LocalBackend multi-block reorder, cycle tail selection, CRDT report order/ownership, view receivers, and O(1) undo (R8 Astra P2-1..P2-4 + Neon P2-1, P2-2)', () => {
	// (a) Multi-block remote reorder [q, r] -> 0 and [p, q] -> 3 (Astra P2-1 + Neon P2-2)
	for (const [ids, idx, want] of [
		[['q', 'r'], 0, ['q', 'r', 'p']],
		[['p', 'q'], 3, ['r', 'p', 'q']]
	] as const) {
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'p' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'q' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: 'r' }] }
				]
			}
		});
		const ed = createEditor({ backend: b });
		ed.transact((tx) => tx.insert(null, 3, [{ id: 'd', type: 'paragraph' }]));
		b.commit([{ op: 'move', ids: [...ids], parent: null, index: idx }], 'remote');
		expect(ed.undo()).toBe(true);
		expect(b.children(null)).toEqual([...want]);
	}
	// (b) Cycle breaker slices to actual cycle, not tail node (Neon P2-1)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'd', type: 'paragraph' },
					{ id: 'a', type: 'paragraph', children: [{ id: 'k', type: 'paragraph' }] },
					{ id: 'b', type: 'paragraph' }
				]
			}
		});
		const ed = createEditor({ backend: b });
		b.commit([{ op: 'move', ids: ['d'], parent: 'a', index: 0 }], 'remote');
		ed.transact((tx) => {
			tx.move(['d'], 'b', 0);
			tx.move(['k'], null, 0);
		});
		b.commit([{ op: 'move', ids: ['a'], parent: 'k', index: 0 }], 'remote');
		expect(ed.undo()).toBe(true);
		expect(b.parentOf('d')).toBe('a');
	}
	// (c) CRDT report ordering and own commit() return value (Astra P2-2)
	{
		const a = createCrdtBackend({ initial });
		const b = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		b.commit([{ op: 'splice', block: 'q', offset: 0, del: 0, ins: 'R' }]);
		const remoteUpdate = b.encodeState();
		const ed = createEditor({ backend: a });
		let injected = false;
		const off = a.ydoc.on('update', () => {
			if (!injected) {
				injected = true;
				a.applyUpdate(remoteUpdate, 'remote');
			}
		});
		const versions: number[] = [];
		let nested = false;
		ed.onChange((c) => {
			versions.push(c.version);
			if (!nested) {
				nested = true;
				ed.transact((tx) => tx.splice('p', 0, 0, '!'));
			}
		});
		const ret = a.commit([{ op: 'splice', block: 'p', offset: 0, del: 0, ins: 'A' }]);
		a.ydoc.off('update', off as never);
		expect(ret?.local).toBe(true);
		expect(versions).toEqual([...versions].sort((x, y) => x - y));
	}
	// (d) createView preserves `this` receiver on editor.transact and editor.setSelection (Astra P2-3)
	{
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b });
		const origTransact = ed.transact.bind(ed);
		const origSetSel = ed.setSelection.bind(ed);
		let badReceiver = false;
		(ed as { transact: typeof ed.transact }).transact = function (this: unknown, fn, origin) {
			if (this !== ed) badReceiver = true;
			return origTransact(fn, origin);
		};
		(ed as { setSelection: typeof ed.setSelection }).setSelection = function (
			this: unknown,
			sel,
			...rest: unknown[]
		) {
			if (this !== ed) badReceiver = true;
			return (origSetSel as (...a: unknown[]) => void)(sel, ...rest);
		};
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			ed.transact((tx) => tx.remove(['p']));
			expect(badReceiver).toBe(false);
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (e) O(1) LocalBackend text undo + O(N) structural undo on 20,000-block document (Astra P2-4)
	{
		const children = Array.from({ length: 20_000 }, (_, i) => ({
			id: `b${i}`,
			type: 'paragraph',
			runs: [{ text: 'x' }]
		}));
		const b = createLocalBackend({ initial: { children } });
		b.commit([{ op: 'splice', block: 'b0', offset: 1, del: 0, ins: 'y' }]);
		const orderBefore = b.order();
		const rep = b.undo();
		expect(rep).not.toBeNull();
		expect(rep!.orderChanged.size).toBe(0);
		expect(rep!.removed.size).toBe(0);
		expect(b.order()).toBe(orderBefore);
		expect(b.textOf('b0')).toBe('x');
		// Structural undo on 20,000 root siblings also stays linear and exact
		b.commit([{ op: 'move', ids: ['b0'], parent: 'b1', index: 0 }]);
		expect(b.undo()).not.toBeNull();
		expect(b.children(null).length).toBe(20_000);
		expect(b.children('b1')).toEqual([]);
	}
});

test('local safe check, unrelated split, atomic split+remove, non-merged code ops, bulk remove, and block order (R9 Astra P1-1 + Neon P1-1, P1-3c, P1-6b, P2-2)', () => {
	const mk = (initial: JsonDoc, plugins: Plugin[] = []) => {
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b, plugins });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) => {
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		};
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) Unrelated root split r:1 -> s, cancel, undo preserves q (Astra P1-1 + Neon P1-1 #1)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('r', 1, 'paragraph', 's'));
			s.end('');
			expect(s.b.order()).toEqual(['p', 'q', 'r', 's']);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.order()).toEqual(['p', 'q', 'r']);
			expect(s.b.textOf('r')).toBe('123');
		} finally {
			s.cleanup();
		}
	}
	// (b) Atomic split(p, 0, s) + remove([p]) in single tx, plus block order [r, p, q] -> [r, s, q] (Astra P1-1 + Neon P1-1 #2, P2-2)
	{
		const s = mk({
			children: [
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] },
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('p', 0, 'paragraph', 's');
				tx.remove(['p']);
			});
			s.end('');
			expect(s.b.order()).toEqual(['r', 's', 'q']);
			expect(s.b.textOf('s')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (c) Non-merged [p, code1, r]: remove(code1), move(code1 -> r), patch(code1) (Neon P1-1 #3, P1-3c)
	for (const op of ['remove', 'move', 'patch'] as const) {
		const s = mk(
			{
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'code1', type: 'code', data: {}, runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			},
			[codePlugin()]
		);
		try {
			s.start(rangeSelection(point('p', 1), point('code1', 2)));
			s.prev('n');
			s.b.stopCapturing();
			if (op === 'remove') s.ed.transact((tx) => tx.remove(['code1']));
			else if (op === 'move') s.ed.transact((tx) => tx.move(['code1'], 'r', 0));
			else s.ed.transact((tx) => tx.patch('code1', { data: { lang: 'ts' } }));
			s.end('');
			expect(s.b.textOf('p')).toBe('abc');
			if (op === 'remove') {
				expect(s.b.block('code1')).toBeUndefined();
				expect(s.ed.undo()).toBe(true);
				expect(s.b.textOf('code1')).toBe('xyz');
			} else if (op === 'move') {
				expect(s.b.parentOf('code1')).toBe('r');
				expect(s.b.textOf('code1')).toBe('xyz');
			} else {
				expect(s.b.block('code1')?.data.lang).toBe('ts');
				expect(s.b.textOf('code1')).toBe('xyz');
			}
		} finally {
			s.cleanup();
		}
	}
	// (d) Bulk remove(['p', 's']) in !safe does not duplicate 'z' on undo (Neon P1-6b)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.remove(['p', 's']));
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('s')).toBe('');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
});

test('local remote split/remove/merge, dead-fragment remote insert, and remote-split tracked undo (R9 Astra P1-2..P1-4 + Neon P1-6a, P1-6c, P1-6d)', () => {
	const mk = (initial: JsonDoc) => {
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) Remote split(p, 0, s) then remote remove([p]) then cancel preserves q (Astra P1-2 + Neon P1-6c)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.commit([{ op: 'split', block: 'p', offset: 0, newId: 's', type: 'paragraph' }], 'remote');
			s.b.commit([{ op: 'remove', ids: ['p'] }], 'remote');
			s.end('');
			expect(s.b.order()).toEqual(['s', 'q', 'r']);
			expect(s.b.textOf('s')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (b) Direct remote merge(p, r) then cancel preserves r='123abc' and q='xyz' (Astra P1-2)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.commit([{ op: 'merge', from: 'p', into: 'r' }], 'remote');
			s.end('');
			expect(s.b.textOf('r')).toBe('123abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (c) Remote split(p, 0, s) then tracked merge(s, p) then cancel does not resurrect s (Astra P1-3)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.commit([{ op: 'split', block: 'p', offset: 0, newId: 's', type: 'paragraph' }], 'remote');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.merge('s', 'p'));
			s.end('');
			expect(s.b.order()).toEqual(['p', 'q', 'r']);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (d) Tracked splice(p, 0, 1, 'X') then remote split(p, 0, s) then cancel then undo restores 'abc' (Astra P1-4)
	{
		const s = mk({ children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] });
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice('p', 0, 1, 'X'));
			s.b.commit([{ op: 'split', block: 'p', offset: 0, newId: 's', type: 'paragraph' }], 'remote');
			s.end('');
			expect(s.b.textOf('s')).toBe('Xbc');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('s')).toBe('abc');
		} finally {
			s.cleanup();
		}
	}
	// (e) Dead removed fragment + remote insert at end of p does not teleport into s on undo (Neon P1-6a)
	{
		const s = mk({ children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] });
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('p', 3, 'paragraph', 's'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.remove(['s']));
			s.b.commit([{ op: 'splice', block: 'p', offset: 3, del: 0, ins: 'R' }], 'remote');
			s.end('');
			expect(s.b.textOf('p')).toBe('abcR');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('s')).toBe('def');
		} finally {
			s.cleanup();
		}
	}
	// (f) Remote non-adjacent fragment merge(t, p) does not duplicate 'z' (Neon P1-6d)
	{
		const s = mk({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('s', 0, 'paragraph', 't'));
			s.b.commit([{ op: 'merge', from: 't', into: 'p' }], 'remote');
			s.end('');
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
});

test('runPrep container-leading slot, join.block === id, and end-deleted attachPv (R9 Astra P2-1 + Neon P1-2, P1-3a, P1-3b)', () => {
	// (a) Container-leading [p0, t1(c00), code1, p1, p2] keeps replacement before p1 on both backends (Astra P2-1 + Neon P1-2)
	for (const kind of ['local', 'crdt'] as const) {
		const initial: JsonDoc = {
			children: [
				{ id: 'p0', type: 'paragraph', runs: [{ text: 'before' }] },
				{
					id: 't1',
					type: 'table',
					data: { columns: [100] },
					children: [
						{
							id: 'r0',
							type: 'tableRow',
							children: [{ id: 'c00', type: 'tableCell', runs: [{ text: 'hi' }] }]
						}
					]
				},
				{ id: 'code1', type: 'code', data: {}, runs: [{ text: 'xy' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'after' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'end' }] }
			]
		};
		const b = kind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });
		const ed = createEditor({ backend: b, plugins: [tablePlugin(), codePlugin()] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('c00', 0), point('code1', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: '日',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: '日' })
			);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['before', '日', 'after', 'end']);
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (b) join.block === id on [p0(''), h1('abc')] preserves tracked delete on cancel (Neon P1-3a)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p0', type: 'paragraph', runs: [] },
					{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'abc' }] }
				]
			}
		});
		const ed = createEditor({ backend: b, plugins: [richTextPlugin()] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p0', 0), point('h1', 1)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			b.stopCapturing();
			ed.transact((tx) => tx.splice('h1', 1, 1));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			expect(b.textOf('h1')).toBe('ac');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (c) join === undefined cross-block [p('abc'), t1(c00)] marks p's deleted tail properly (Neon P1-3b)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 't1',
						type: 'table',
						data: { columns: [100] },
						children: [
							{
								id: 'r0',
								type: 'tableRow',
								children: [{ id: 'c00', type: 'tableCell', runs: [{ text: 'hi' }] }]
							}
						]
					}
				]
			}
		});
		const ed = createEditor({ backend: b, plugins: [tablePlugin()] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p', 1), point('c00', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			b.stopCapturing();
			ed.transact((tx) => tx.splice('p', 2, 0, 'X'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			expect(b.textOf('p')).toBe('abcX');
		} finally {
			view.destroy();
			host.remove();
		}
	}
});

test('chained onBeforeCommit hooks handle split drafts, dropUnits, patch.target, selection-only rewrites, and non-live finishComp (R9 Astra P1-5, P2-3 + Neon P1-5)', () => {
	for (const kind of ['local', 'crdt'] as const) {
		const mk = (initial: JsonDoc, plugins: Plugin[]) => {
			const b = kind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });
			const ed = createEditor({ backend: b, plugins });
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(ed, host);
			return { b, ed, host, cleanup: () => (view.destroy(), host.remove()) };
		};
		const base: JsonDoc = {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
			]
		};
		// (a) Hook 1 rewrites 日->月, Hook 2 inserts 'X' inside 'nn' (Astra P1-5)
		{
			let step = 0;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					const sp = tx.ops.find(
						(o): o is Extract<Op, { op: 'splice' }> => o.op === 'splice' && o.ins === '日'
					);
					if (sp) (sp as { ins?: string }).ins = '月';
				}
			});
			const p2: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === '月') && !step++)
						ed.transact((t) => t.splice('p', 2, 0, 'X'));
				}
			});
			const s = mk(base, [p1, p2]);
			try {
				s.ed.setSelection(rangeSelection(point('p', 1), point('p', 2)));
				s.host.dispatchEvent(new CompositionEvent('compositionstart'));
				s.host.dispatchEvent(
					new InputEvent('beforeinput', {
						inputType: 'insertCompositionText',
						data: 'nn',
						cancelable: true
					})
				);
				s.host.dispatchEvent(
					new InputEvent('input', { inputType: 'insertCompositionText', data: 'nn' })
				);
				s.host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(s.b.textOf('p')).toBe('a月Xc');
			} finally {
				s.cleanup();
			}
		}
		// (b) Split draft (anRibc) -> Hook 1 rewrites 日->月, Hook 2 deletes 'i' (Neon P1-5a1)
		{
			let step = 0;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					const sp = tx.ops.find(
						(o): o is Extract<Op, { op: 'splice' }> => o.op === 'splice' && o.ins === '日'
					);
					if (sp) (sp as { ins?: string }).ins = '月';
				}
			});
			const p2: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === '月') && !step++)
						ed.transact((t) => t.splice('p', 3, 1));
				}
			});
			const s = mk(base, [p1, p2]);
			try {
				s.ed.setSelection(caret('p', 1));
				s.host.dispatchEvent(new CompositionEvent('compositionstart'));
				s.host.dispatchEvent(
					new InputEvent('beforeinput', {
						inputType: 'insertCompositionText',
						data: 'ni',
						cancelable: true
					})
				);
				s.host.dispatchEvent(
					new InputEvent('input', { inputType: 'insertCompositionText', data: 'ni' })
				);
				s.b.commit([{ op: 'splice', block: 'p', offset: 2, del: 0, ins: 'R' }], 'remote');
				s.host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(s.b.textOf('p')).toBe('a月Rbc');
			} finally {
				s.cleanup();
			}
		}
		// (c) Hook 1 adds patch('p', { type: 'heading' }), Hook 2 splits p at 0 -> s (Neon P1-5b)
		{
			let step = 0;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					const sp = tx.ops.find(
						(o): o is Extract<Op, { op: 'splice' }> => o.op === 'splice' && o.ins === '日'
					);
					if (sp) {
						(sp as { ins?: string }).ins = '月';
						tx.patch('p', { type: 'heading', data: { level: 1 } });
					}
				}
			});
			const p2: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === '月') && !step++)
						ed.transact((t) => t.split('p', 0, 'paragraph', 's'));
				}
			});
			const s = mk(base, [richTextPlugin(), p1, p2]);
			try {
				s.ed.setSelection(caret('p', 1));
				s.host.dispatchEvent(new CompositionEvent('compositionstart'));
				s.host.dispatchEvent(
					new InputEvent('beforeinput', {
						inputType: 'insertCompositionText',
						data: 'n',
						cancelable: true
					})
				);
				s.host.dispatchEvent(
					new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
				);
				s.host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(s.b.block('s')?.type).toBe('heading');
			} finally {
				s.cleanup();
			}
		}
		// (d) Selection-only rewrite in Hook 1 + unrelated Hook 2 edit preserves Hook 1 selection (Astra P2-3)
		{
			let step = 0;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === '日'))
						tx.select(rangeSelection(point('p', 0), point('p', 1)));
				}
			});
			const p2: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (tx.ops.some((o) => o.op === 'splice' && o.ins === '日') && !step++)
						ed.transact((t) => t.splice('r', 0, 0, 'X'));
				}
			});
			const s = mk(base, [p1, p2]);
			try {
				s.ed.setSelection(rangeSelection(point('p', 1), point('p', 2)));
				s.host.dispatchEvent(new CompositionEvent('compositionstart'));
				s.host.dispatchEvent(
					new InputEvent('beforeinput', {
						inputType: 'insertCompositionText',
						data: 'n',
						cancelable: true
					})
				);
				s.host.dispatchEvent(
					new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
				);
				s.host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(s.ed.selection).toEqual(rangeSelection(point('p', 0), point('p', 1)));
			} finally {
				s.cleanup();
			}
		}
	}
	// (e) Non-live finishComp hook blurring and starting new composition keeps new composition alive (Neon P1-5c)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			}
		});
		let tripped = false;
		const host = document.createElement('div');
		document.body.appendChild(host);
		const ed = createEditor({
			backend: b,
			plugins: [
				() => ({
					onBeforeCommit(tx) {
						if (!tripped && tx.ops.length === 0) {
							tripped = true;
							host.dispatchEvent(new FocusEvent('blur'));
							ed.setSelection(caret('r', 1));
							host.dispatchEvent(new CompositionEvent('compositionstart'));
						}
					}
				})
			]
		});
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(host.getAttribute('data-edytor-composing')).toBe('true');
		} finally {
			view.destroy();
			host.remove();
		}
	}
});

test('CRDT reversed peer undo order, concurrent unrelated peer merge, cancelled draft hold, and discard cleanup (R9 Astra P1-6, P1-7 + Neon P1-4, P2-4)', () => {
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	const sync = (
		a: ReturnType<typeof createCrdtBackend>,
		b: ReturnType<typeof createCrdtBackend>
	) => {
		const ua = a.encodeState();
		const ub = b.encodeState();
		a.applyUpdate(ub, 'remote');
		b.applyUpdate(ua, 'remote');
	};
	// (a) Reversed undo order: B splits p:2->s -> A confirms 日 -> B undoes FIRST -> A undoes SECOND restores q (Astra P1-6 Variant A)
	{
		const a = createCrdtBackend({ initial: base3 });
		const b = createCrdtBackend();
		sync(a, b);
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			sync(a, b);
			eb.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a, b);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			sync(a, b);
			expect(eb.undo()).toBe(true);
			sync(a, b);
			expect(ea.undo()).toBe(true);
			sync(a, b);
			expect(a.order()).toEqual(['p', 'q', 'r']);
			expect(b.order()).toEqual(['p', 'q', 'r']);
			expect(a.textOf('p')).toBe('abc');
			expect(a.textOf('q')).toBe('xyz');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (b) Concurrent independent peer merge('q', 'r') survives Peer A's cancel AND confirm+undo (Neon P1-4)
	for (const confirm of [false, true]) {
		const a = createCrdtBackend({ initial: base3 });
		const b = createCrdtBackend();
		sync(a, b);
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			eb.transact((tx) => tx.merge('q', 'r'));
			a.applyUpdate(b.encodeState(), 'remote');
			if (confirm) {
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(ea.undo()).toBe(true);
			} else {
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			}
			sync(a, b);
			expect(a.order()).toEqual(['p', 'r']);
			expect(b.order()).toEqual(['p', 'r']);
			expect(a.textOf('p')).toBe('abc');
			expect(a.textOf('r')).toBe('123xyz');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (c) Peer deletes preview 'n', A cancels (or confirms+undoes), peer undoes deletion -> 'n' never resurrects (Astra P1-7)
	for (const confirm of [false, true]) {
		const a = createCrdtBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
		});
		const b = createCrdtBackend();
		sync(a, b);
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			sync(a, b);
			eb.transact((tx) => tx.splice('p', 1, 1));
			sync(a, b);
			if (confirm) {
				host.dispatchEvent(new CompositionEvent('compositionend', { data: 'n' }));
				expect(ea.undo()).toBe(true);
			} else {
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			}
			sync(a, b);
			eb.undo();
			sync(a, b);
			expect(a.textOf('p')).toBe('abc');
			expect(b.textOf('p')).toBe('abc');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (d) Direct backend.undo() removing host p during cross-block p..q spanning r revokes provisional deletion of r (Neon P2-4)
	{
		const a = createCrdtBackend({
			initial: {
				children: [
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			}
		});
		const ea = createEditor({ backend: a });
		ea.transact((tx) =>
			tx.insert(null, 0, [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }])
		);
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 0), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			expect(a.undo()).not.toBeNull();
			expect(a.order()).toEqual(['r', 'q']);
			expect(a.textOf('r')).toBe('123');
			expect(a.textOf('q')).toBe('xyz');
		} finally {
			view.destroy();
			host.remove();
		}
	}
});

test('CRDT nested FIFO reports with real remote update, sameKids comma safety, and sameSelection explicit undefined marks (R9 Astra P2-2 + Neon P1-7, P2-1, P2-3)', () => {
	// (a) CRDT two backend listeners: nested commit preserves FIFO [2, 3] and own return values (Astra P2-2)
	{
		const a = createCrdtBackend({
			initial: {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'a' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'b' }] }
				]
			}
		});
		const l2: number[] = [];
		const innerBox: { ret: ChangeReport | null } = { ret: null };
		let ran = false;
		a.onChange(() => {
			if (!ran) {
				ran = true;
				innerBox.ret = a.commit([{ op: 'splice', block: 'q', offset: 0, del: 0, ins: 'Q' }]);
			}
		});
		a.onChange((c) => l2.push(c.version));
		const outerRet = a.commit([{ op: 'splice', block: 'p', offset: 0, del: 0, ins: 'P' }]);
		expect(outerRet?.dirty.has('p')).toBe(true);
		expect(innerBox.ret?.dirty.has('q')).toBe(true);
		expect(outerRet?.version).not.toBe(innerBox.ret?.version);
		expect(l2).toEqual([outerRet!.version, innerBox.ret!.version]);
	}
	// (b) CRDT nested transact with real queued remote update preserves non-null commit & FIFO event order (Neon P1-7)
	{
		const a = createCrdtBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
		});
		const b = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		b.commit([{ op: 'splice', block: 'p', offset: 3, del: 0, ins: 'R' }]);
		const remoteUpdate = b.encodeState();
		const ed = createEditor({ backend: a });
		let injected = false;
		const off = a.ydoc.on('update', () => {
			if (!injected) {
				injected = true;
				a.applyUpdate(remoteUpdate, 'remote');
			}
		});
		const log: string[] = [];
		let nested = false;
		ed.onChange((c) => {
			log.push(`change:${c.version}:${c.local}`);
			if (!nested) {
				nested = true;
				ed.transact((tx) => {
					tx.splice('p', 0, 0, '!');
					tx.select(caret('p', 1));
				});
			}
		});
		ed.onSelection((s) => {
			if (s?.kind === 'range') log.push(`sel:${s.anchor.offset}`);
		});
		const nestedCommit = a.commit([{ op: 'splice', block: 'p', offset: 0, del: 0, ins: 'A' }]);
		a.ydoc.off('update', off as never);
		expect(nestedCommit?.local).toBe(true);
		expect(log).toEqual(['change:2:true', 'change:3:false', 'change:4:true', 'sel:1']);
	}
	// (c) LocalBackend sameKids comma collision (Neon P2-1)
	{
		const b = createLocalBackend({
			initial: {
				children: [
					{
						id: 'root',
						type: 'paragraph',
						children: [
							{ id: 'a', type: 'paragraph', runs: [] },
							{ id: 'b', type: 'paragraph', runs: [] }
						]
					}
				]
			}
		});
		b.commit([
			{ op: 'remove', ids: ['a', 'b'] },
			{ op: 'insert', parent: 'root', index: 0, blocks: [{ id: 'a,b', type: 'paragraph' }] }
		]);
		const rep = b.undo();
		expect(rep?.orderChanged.has('root')).toBe(true);
	}
	// (d) sameSelection treats explicit marks: undefined identically to omitted marks (Neon P2-3)
	{
		const ed = createEditor({
			backend: createLocalBackend({
				initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
			})
		});
		ed.setSelection(caret('p', 0));
		let calls = 0;
		ed.onSelection(() => calls++);
		ed.setSelection({
			kind: 'range',
			anchor: point('p', 0),
			focus: point('p', 0),
			marks: undefined
		});
		expect(calls).toBe(0);
	}
});

test('local tracked+remote merge/remove, unrelated remove, combined remote tx, reverse merge, tracked merge-out, atomic split+remove undo, and hook confirm undo (R10 Astra P1-1..P1-7 + Neon P1-1, P1-2)', () => {
	const mk = (initial: JsonDoc, plugins: Plugin[] = []) => {
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b, plugins });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) Tracked splice then remote merge(p, r) or remote remove([p]) never throws (Astra P1-1 + Neon P1-1)
	for (const op of ['merge', 'remove'] as const) {
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice('p', 0, 1, 'X'));
			if (op === 'merge') s.b.commit([{ op: 'merge', from: 'p', into: 'r' }], 'remote');
			else s.b.commit([{ op: 'remove', ids: ['p'] }], 'remote');
			s.end('');
			if (op === 'merge') {
				expect(s.b.textOf('r')).toBe('123Xbc');
				expect(s.b.textOf('q')).toBe('xyz');
				expect(s.ed.undo()).toBe(true);
				expect(s.b.textOf('r')).toBe('123abc');
			}
		} finally {
			s.cleanup();
		}
	}
	// (b) Select p:1..q:3 -> preview -> unrelated remote remove([r]) -> cancel preserves q (Astra P1-2 + Neon P1-2)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 3)));
			s.prev('n');
			s.b.commit([{ op: 'remove', ids: ['r'] }], 'remote');
			s.end('');
			expect(s.b.order()).toEqual(['p', 'q']);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (c) Single remote tx [splice(r, 1, 0, 'X'), merge(p, r)] preserves 'X' on cancel (Astra P1-3)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.commit(
				[
					{ op: 'splice', block: 'r', offset: 1, del: 0, ins: 'X' },
					{ op: 'merge', from: 'p', into: 'r' }
				],
				'remote'
			);
			s.end('');
			expect(s.b.textOf('r')).toBe('1X23abc');
		} finally {
			s.cleanup();
		}
	}
	// (d) Reverse remote merge(p, s) after remote split(p, 2, s) preserves selected 'b' (Astra P1-4 + Neon P1-1)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.commit([{ op: 'split', block: 'p', offset: 2, newId: 's', type: 'paragraph' }], 'remote');
			s.b.commit([{ op: 'merge', from: 'p', into: 's' }], 'remote');
			s.end('');
			expect(s.b.textOf('s')).toBe('cab');
		} finally {
			s.cleanup();
		}
	}
	// (e) Tracked split(p, 1, s) then tracked merge(s, r) strips 'n' on cancel (Astra P1-5)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('p', 1, 'paragraph', 's'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.merge('s', 'r'));
			s.end('');
			expect(s.b.textOf('p')).toBe('ab');
			expect(s.b.textOf('r')).toBe('123c');
		} finally {
			s.cleanup();
		}
	}
	// (f) Atomic split(p, 0, s) + remove([p]) -> cancel -> undo restores p='abc' (not 'anc'/'anz') (Astra P1-6)
	for (const cross of [false, true]) {
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), cross ? point('q', 2) : point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('p', 0, 'paragraph', 's');
				tx.remove(['p']);
			});
			s.end('');
			expect(s.b.textOf('s')).toBe('abc');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (g) Local confirm with Hook 1 extra splice on r + Hook 2 edit on q -> undo restores r='123' (Astra P1-7)
	{
		let ran = false;
		const p1: Plugin = () => ({
			onBeforeCommit(tx) {
				if (tx.ops.some((o) => o.op === 'splice' && o.ins === '日')) tx.splice('r', 0, 0, '!');
			}
		});
		const p2: Plugin = (ed) => ({
			onBeforeCommit(tx) {
				if (tx.ops.some((o) => o.op === 'splice' && o.ins === '日') && !ran) {
					ran = true;
					ed.transact((t) => t.splice('q', 0, 0, 'X'));
				}
			}
		});
		const s = mk(base3, [p1, p2]);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('ni');
			s.end('日');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('Xxyz');
			expect(s.b.textOf('r')).toBe('123');
		} finally {
			s.cleanup();
		}
	}
});

test('local p:0 split+remove, double split+remove, local undo/remote host remove, blocksSelection cancel+undo, and non-adjacent tracked merge (R10 Neon P1-3, P1-4)', () => {
	const mk = (initial: JsonDoc) => {
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	// (a) p:0..q:2 + preview + atomic split(p, 0, s) + remove([p]) + cancel preserves s='abc', q='xyz' (Neon P1-3a)
	{
		const s = mk({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
			]
		});
		try {
			s.start(rangeSelection(point('p', 0), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('p', 0, 'paragraph', 's');
				tx.remove(['p']);
			});
			s.end('');
			expect(s.b.order()).toEqual(['s', 'q', 'r']);
			expect(s.b.textOf('s')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (b) Local direct b.undo() and remote remove(['p']) during cross-block p:0..q:2 preserve ['r', 'q'] (Neon P1-3b)
	{
		const s = mk({
			children: [
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.ed.transact((tx) =>
				tx.insert(null, 0, [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }])
			);
			s.start(rangeSelection(point('p', 0), point('q', 2)));
			expect(s.b.undo()).not.toBeNull();
			expect(s.b.order()).toEqual(['r', 'q']);
			expect(s.b.textOf('r')).toBe('123');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	{
		const s = mk({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.start(rangeSelection(point('p', 0), point('q', 2)));
			s.b.commit([{ op: 'remove', ids: ['p'] }], 'remote');
			expect(s.b.order()).toEqual(['r', 'q']);
			expect(s.b.textOf('r')).toBe('123');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (c) Double atomic split+remove (p->s->t) preserves order ['r', 't', 'q'] (Neon P1-3c)
	{
		const s = mk({
			children: [
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] },
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('p', 0, 'paragraph', 's');
				tx.remove(['p']);
			});
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('s', 0, 'paragraph', 't');
				tx.remove(['s']);
			});
			s.end('');
			expect(s.b.order()).toEqual(['r', 't', 'q']);
		} finally {
			s.cleanup();
		}
	}
	// (d) blocksSelection cancel + undo never resurrects 'n' (Neon P1-4a)
	{
		const s = mk({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.start(blocksSelection(['p', 'q']));
			s.prev('n');
			const newId = s.b.order()[0]!;
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice(newId, 0, 0, '!'));
			s.end('');
			s.ed.undo();
			expect(s.b.order().map((id) => s.b.textOf(id))).not.toContain('n');
		} finally {
			s.cleanup();
		}
	}
	// (e) Tracked non-adjacent merge(t, p) after split(p, 2, s) + split(s, 0, t) preserves q on cancel (Neon P1-4b)
	{
		const s = mk({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
			]
		});
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('s', 0, 'paragraph', 't'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.merge('t', 'p'));
			s.end('');
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
});

test('chained hook op unshift, table+code ensureCaretInTx, and clipboard codec receiver (R10 Astra P1-8, P1-9 + Neon P1-7, P2-2)', () => {
	// (a) Hook 1 unshifts op before split-draft dropUnits + Hook 2 edits q or deletes draft unit (Astra P1-8 + Neon P1-7)
	for (const kind of ['local', 'crdt'] as const) {
		for (const mode of ['other', 'deleteDraft'] as const) {
			let step = 0;
			const p1: Plugin = () => ({
				onBeforeCommit(tx) {
					const sp = tx.ops.find(
						(o): o is Extract<Op, { op: 'splice' }> => o.op === 'splice' && o.ins === '日'
					);
					if (sp) {
						if (mode === 'deleteDraft') (sp as { ins?: string }).ins = '月';
						tx.ops.unshift({ op: 'patch', target: 'r', data: { tag: 1 } });
					}
				}
			});
			const p2: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (
						tx.ops.some((o) => o.op === 'splice' && (o.ins === '日' || o.ins === '月')) &&
						!step++
					) {
						if (mode === 'other') ed.transact((t) => t.splice('q', 0, 0, 'X'));
						else ed.transact((t) => t.splice('p', 3, 1));
					}
				}
			});
			const initial: JsonDoc = {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
					{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
				]
			};
			const b = kind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });
			const ed = createEditor({ backend: b, plugins: [p1, p2] });
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(ed, host);
			try {
				ed.setSelection(
					mode === 'other' ? rangeSelection(point('p', 1), point('p', 2)) : caret('p', 1)
				);
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				host.dispatchEvent(
					new InputEvent('beforeinput', {
						inputType: 'insertCompositionText',
						data: 'ni',
						cancelable: true
					})
				);
				host.dispatchEvent(
					new InputEvent('input', { inputType: 'insertCompositionText', data: 'ni' })
				);
				b.commit([{ op: 'splice', block: 'p', offset: 2, del: 0, ins: 'R' }], 'remote');
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(b.textOf('p')).toBe(mode === 'other' ? 'a日Rc' : 'a月Rbc');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	}
	// (b) insertText and historyLimit:0 IME across [p, table(c), code, q] keep '日' in place (Astra P1-9)
	const tableDoc: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{
				id: 't1',
				type: 'table',
				data: { columns: [100] },
				children: [
					{
						id: 'r0',
						type: 'tableRow',
						children: [{ id: 'c', type: 'tableCell', runs: [{ text: 'hi' }] }]
					}
				]
			},
			{ id: 'code', type: 'code', data: {}, runs: [{ text: 'xy' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	for (const kind of ['local', 'crdt'] as const) {
		const b =
			kind === 'local'
				? createLocalBackend({ initial: tableDoc })
				: createCrdtBackend({ initial: tableDoc });
		const ed = createEditor({ backend: b, plugins: [tablePlugin(), codePlugin()] });
		ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
		expect(insertText(ed, '日')).toBe(true);
		expect(b.children(null).map((id) => b.textOf(id))).toEqual(['abc', '日', 'xyz']);
	}
	{
		const b = createLocalBackend({ initial: tableDoc, historyLimit: 0 });
		const ed = createEditor({ backend: b, plugins: [tablePlugin(), codePlugin()] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['abc', '日', 'xyz']);
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (c) serializeSelection preserves `this` receiver on codec.slice (Neon P2-2)
	{
		const b = createLocalBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'hello' }] }] }
		});
		const ed = createEditor({ backend: b });
		const codec = {
			tag: 'ok',
			slice(this: { tag?: string }, block: { runs: readonly { text?: string }[] }) {
				if (this?.tag !== 'ok') throw new TypeError('bad receiver');
				return block.runs;
			},
			toHtml: () => '<p>hello</p>',
			parse: () => []
		};
		portsOf(ed).html = codec;
		ed.setSelection(rangeSelection(point('p', 0), point('p', 5)));
		expect(() => serializeSelection(ed)).not.toThrow();
	}
});

test('CRDT confirmed draft hold, redo claim lineage, local undo claim replay, 3-peer merged update, remote-first nested commit, and deferred redo selection (R10 Astra P1-10, P1-11, P2-1, P2-2 + Neon P1-5, P1-6, P2-1)', () => {
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	const sync = (
		a: ReturnType<typeof createCrdtBackend>,
		b: ReturnType<typeof createCrdtBackend>
	) => {
		const ua = a.encodeState();
		const ub = b.encodeState();
		a.applyUpdate(ub, 'remote');
		b.applyUpdate(ua, 'remote');
	};
	// (a) Superseded provisional draft 'n' never resurrects on peer undo after confirm '日' or 'n' (Astra P1-10 + Neon P1-6)
	for (const finalText of ['日', 'n'] as const) {
		const a = createCrdtBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] }
		});
		const b = createCrdtBackend();
		sync(a, b);
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			sync(a, b);
			eb.transact((tx) => tx.splice('p', 1, 1));
			sync(a, b);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: finalText }));
			sync(a, b);
			expect(eb.undo()).toBe(true);
			sync(a, b);
			expect(a.textOf('p')).toBe(`a${finalText}c`);
			expect(b.textOf('p')).toBe(`a${finalText}c`);
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (b) Redo preserves claim lineage across B split + B undo -> A undo (Astra P1-11 + Neon P1-5b)
	{
		const a = createCrdtBackend({ initial: base3 });
		const b = createCrdtBackend();
		sync(a, b);
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			sync(a, b);
			expect(ea.undo()).toBe(true);
			expect(ea.redo()).toBe(true);
			sync(a, b);
			eb.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a, b);
			expect(eb.undo()).toBe(true);
			sync(a, b);
			expect(ea.undo()).toBe(true);
			sync(a, b);
			expect(a.order()).toEqual(['p', 'q', 'r']);
			expect(b.order()).toEqual(['p', 'q', 'r']);
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (c) Local undo of intervening split during preview -> confirm -> peer split -> A undo restores q (Neon P1-5a)
	{
		const a = createCrdtBackend({ initial: base3 });
		const b = createCrdtBackend();
		sync(a, b);
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			a.stopCapturing();
			ea.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			expect(ea.undo()).toBe(true);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			sync(a, b);
			eb.transact((tx) => tx.split('p', 2, 'paragraph', 't'));
			sync(a, b);
			expect(ea.undo()).toBe(true);
			sync(a, b);
			expect(a.order()).toEqual(['p', 't', 'q', 'r']);
			expect(b.order()).toEqual(['p', 't', 'q', 'r']);
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (d) 3-peer merged update Y.mergeUpdates([B_split, C_merge]) keeps C's independent merge('q', 'r') (Neon P1-5c)
	{
		const a = createCrdtBackend({ initial: base3 });
		const b = createCrdtBackend();
		const c = createCrdtBackend();
		b.applyUpdate(a.encodeState(), 'remote');
		c.applyUpdate(a.encodeState(), 'remote');
		const ea = createEditor({ backend: a });
		const eb = createEditor({ backend: b });
		const ec = createEditor({ backend: c });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea, host);
		try {
			ea.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			b.applyUpdate(a.encodeState(), 'remote');
			eb.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			ec.transact((tx) => tx.merge('q', 'r'));
			a.applyUpdate(
				Y.mergeUpdates([
					b.encodeState() as Uint8Array<ArrayBuffer>,
					c.encodeState() as Uint8Array<ArrayBuffer>
				]),
				'remote'
			);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			sync(a, b);
			sync(a, c);
			sync(b, c);
			expect(a.textOf('r')).toBe('123xyz');
			expect(b.textOf('r')).toBe('123xyz');
			expect(c.textOf('r')).toBe('123xyz');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (e) Remote-first nested commit returns non-null report (Astra P2-1)
	{
		const a = createCrdtBackend({ initial: base3 });
		const b = createCrdtBackend();
		sync(a, b);
		b.commit([{ op: 'splice', block: 'p', offset: 0, del: 0, ins: 'P' }]);
		const box: { ret: ChangeReport | null } = { ret: null };
		let ran = false;
		a.onChange((c) => {
			if (!c.local && !ran) {
				ran = true;
				box.ret = a.commit([{ op: 'splice', block: 'q', offset: 0, del: 0, ins: 'Q' }]);
			}
		});
		a.applyUpdate(b.encodeState(), 'remote');
		expect(box.ret).not.toBeNull();
		expect(box.ret?.dirty.has('q')).toBe(true);
	}
	// (f) Nested ed.transact inside onChange captures deferred selection into redo history (Astra P2-2 + Neon P2-1)
	{
		const a = createCrdtBackend({ initial: base3 });
		const ed = createEditor({ backend: a });
		ed.setSelection(caret('p', 0));
		let ran = false;
		ed.onChange(() => {
			if (!ran) {
				ran = true;
				ed.transact((tx) => {
					tx.splice('q', 0, 0, 'Q');
					tx.select(caret('q', 1));
				});
			}
		});
		a.commit([{ op: 'splice', block: 'p', offset: 0, del: 0, ins: 'P' }]);
		expect(ed.selection).toEqual(caret('q', 1));
		expect(ed.undo()).toBe(true);
		expect(ed.redo()).toBe(true);
		expect(ed.selection).toEqual(caret('q', 1));
	}
});

test('local adjacent/reverse merges, killed-frag barriers, host merge-out, blocksSelection cancel/undo/redo, parent patch, and direct undo (R11 Astra P1-2..4, P1-8, P1-9 + Neon P1-1, P1-3)', () => {
	const mk = (initial: JsonDoc, plugins: Plugin[] = []) => {
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b, plugins });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) Adjacent & reverse remote merges after tracked edit (Astra P1-2 + Neon P1-1a,b)
	for (const [editBlock, from, into, exp] of [
		['p', 's', 'p', 'abc'],
		['s', 's', 'p', 'abc'],
		['p', 'p', 's', 'cab']
	] as const) {
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.commit([{ op: 'split', block: 'p', offset: 2, newId: 's', type: 'paragraph' }], 'remote');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice(editBlock, 0, 1, 'X'));
			s.b.commit([{ op: 'merge', from, into }], 'remote');
			s.end('');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf(into)).toBe(exp);
		} finally {
			s.cleanup();
		}
	}
	// (a2) Tracked edit to p then atomic remote [split(p, 0, s), merge(s, r)] (Astra P1-2)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice('p', 0, 1, 'X'));
			s.b.commit(
				[
					{ op: 'split', block: 'p', offset: 0, newId: 's', type: 'paragraph' },
					{ op: 'merge', from: 's', into: 'r' }
				],
				'remote'
			);
			s.end('');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('r')).toBe('123abc');
		} finally {
			s.cleanup();
		}
	}
	// (b) Killed-fragment barrier x[2] < at & safe OP_REMOVE on liveF (Neon P1-1c)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('p', 1, 'paragraph', 's');
				tx.remove(['s']);
			});
			s.end('');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('abc');
		} finally {
			s.cleanup();
		}
	}
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('p', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice('p', 0, 0, 'X'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.split('p', 3, 'paragraph', 's'));
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.remove(['s']));
			s.b.commit([{ op: 'splice', block: 'p', offset: 0, del: 0, ins: 'R' }], 'remote');
			s.end('');
			expect(s.ed.undo()).toBe(true);
			expect(s.ed.undo()).toBe(true);
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('Rabc');
		} finally {
			s.cleanup();
		}
	}
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => {
				tx.split('p', 0, 'paragraph', 's');
				tx.remove(['p', 's']);
			});
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (c) Cross-block reverse merge preserves q='xyz' order (Astra P1-3)
	for (const remote of [false, true]) {
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			if (remote) {
				s.b.commit(
					[{ op: 'split', block: 'p', offset: 2, newId: 's', type: 'paragraph' }],
					'remote'
				);
				s.b.commit([{ op: 'merge', from: 'p', into: 's' }], 'remote');
			} else {
				s.b.stopCapturing();
				s.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
				s.b.stopCapturing();
				s.ed.transact((tx) => tx.merge('p', 's'));
			}
			s.end('');
			expect(s.b.textOf('q')).toBe('xyz');
			if (!remote) {
				expect(s.ed.undo()).toBe(true);
				expect(s.ed.undo()).toBe(true);
				expect(s.b.textOf('p')).toBe('abc');
				expect(s.b.textOf('q')).toBe('xyz');
			}
		} finally {
			s.cleanup();
		}
	}
	// (d) Tracked merge(p, r) during cross-block p:1..q:2 preserves preimage on cancel and confirm+undo (Astra P1-4)
	for (const finalText of ['', '日'] as const) {
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.merge('p', 'r'));
			s.end(finalText);
			if (finalText) expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('r')).toBe('123abc');
			expect(s.b.textOf('q')).toBe('xyz');
			expect(s.ed.undo()).toBe(true);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
			expect(s.b.textOf('r')).toBe('123');
		} finally {
			s.cleanup();
		}
	}
	// (e) blocksSelection cancel/undo/redo matches CRDT (Astra P1-8)
	{
		const s = mk({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			s.start(blocksSelection(['p', 'q']));
			s.prev('n');
			const newId = s.b.order()[0]!;
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice(newId, 0, 0, '!'));
			s.end('');
			expect(s.b.order().map((id) => s.b.textOf(id))).toEqual(['!', 'abc', 'xyz']);
			expect(s.ed.undo()).toBe(true);
			expect(s.b.order().map((id) => s.b.textOf(id))).toEqual(['abc', 'xyz']);
			expect(s.ed.redo()).toBe(true);
			expect(s.b.order().map((id) => s.b.textOf(id))).toEqual(['!', 'abc', 'xyz']);
		} finally {
			s.cleanup();
		}
	}
	// (f) p:0..q:2 no-preview + [split(p, 0, s), remove([p])] remote & tracked (Neon P1-3a)
	for (const remote of [true, false]) {
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 0), point('q', 2)));
			if (remote) {
				s.b.commit(
					[
						{ op: 'split', block: 'p', offset: 0, newId: 's', type: 'paragraph' },
						{ op: 'remove', ids: ['p'] }
					],
					'remote'
				);
			} else {
				s.b.stopCapturing();
				s.ed.transact((tx) => {
					tx.split('p', 0, 'paragraph', 's');
					tx.remove(['p']);
				});
			}
			s.end('');
			expect(s.b.order()).toEqual(['s', 'q', 'r']);
			expect(s.b.textOf('s')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (g) Unrelated tracked edit on r + remote remove(['p']) preserves q (Neon P1-3b)
	{
		const s = mk(base3);
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.splice('r', 0, 0, '!'));
			s.b.commit([{ op: 'remove', ids: ['p'] }], 'remote');
			expect(s.b.order()).toEqual(['q', 'r']);
			expect(s.b.textOf('q')).toBe('xyz');
			expect(s.b.textOf('r')).toBe('!123');
		} finally {
			s.cleanup();
		}
	}
	// (h) Direct b.undo() touching surviving host p restores q and keeps redo clean (Astra P1-9 + Neon P1-3c)
	for (const withPreview of [true, false]) {
		const s = mk(base3);
		try {
			s.ed.transact((tx) => tx.splice('p', 0, 0, 'X'));
			s.b.stopCapturing();
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			if (withPreview) s.prev('n');
			expect(s.b.undo()).not.toBeNull();
			s.end('');
			expect(s.b.order()).toEqual(['p', 'q', 'r']);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
			expect(s.ed.redo()).toBe(true);
			expect(s.b.textOf('p')).toBe('Xabc');
			expect(s.b.textOf('q')).toBe('xyz');
		} finally {
			s.cleanup();
		}
	}
	// (i) Cross-block IME inside parent block + tracked parent patch + cancel preserves q (Neon P1-3d)
	{
		const s = mk({
			children: [
				{
					id: 'box',
					type: 'paragraph',
					data: { open: true },
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
					]
				}
			]
		});
		try {
			s.start(rangeSelection(point('p', 1), point('q', 2)));
			s.prev('n');
			s.b.stopCapturing();
			s.ed.transact((tx) => tx.patch('box', { data: { open: false } }));
			s.end('');
			expect(s.b.children('box')).toEqual(['p', 'q']);
			expect(s.b.textOf('p')).toBe('abc');
			expect(s.b.textOf('q')).toBe('xyz');
			expect(s.b.block('box')!.data).toEqual({ open: false });
		} finally {
			s.cleanup();
		}
	}
});

test('confirm hook rebase, non-live cross-block confirm, interleaved hook ops, multiline/fragment paste, splitBlock, and nested selection history (R11 Astra P1-5..7, P2-1 + Neon P1-2, P1-5)', () => {
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) Local live confirm + same-block hook side effect undo/redo (Astra P1-5 + Neon P1-2a)
	{
		let ran = false;
		const hook: Plugin = (ed) => ({
			onBeforeCommit(tx) {
				if (!ran && tx.ops.some((o) => o.op === 'splice' && o.ins === '日')) {
					ran = true;
					ed.transact((t) => t.splice('p', 0, 0, 'X'));
				}
			}
		});
		const b = createLocalBackend({ initial: base3 });
		const ed = createEditor({ backend: b, plugins: [hook] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(b.textOf('p')).toBe('Xa日c');
			expect(ed.undo()).toBe(true);
			expect(b.textOf('p')).toBe('Xabc');
			expect(ed.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(ed.redo()).toBe(true);
			expect(b.textOf('p')).toBe('Xabc');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (b) Non-live cross-block confirm + hook side effect at p:0 and p:2 (Neon P1-2b)
	for (const kind of ['local', 'crdt'] as const) {
		for (const off of [0, 2] as const) {
			let ran = false;
			const hook: Plugin = (ed) => ({
				onBeforeCommit(tx) {
					if (!ran && tx.ops.some((o) => o.op === 'splice' && o.ins === '日')) {
						ran = true;
						ed.transact((t) => t.splice('p', off, 0, 'X'));
					}
				}
			});
			const b =
				kind === 'local'
					? createLocalBackend({ initial: base3 })
					: createCrdtBackend({ initial: base3 });
			const ed = createEditor({ backend: b, plugins: [hook] });
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(ed, host);
			try {
				ed.setSelection(rangeSelection(point('p', 1), point('q', 2)));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(b.textOf('p')).toBe(off === 0 ? 'Xa日z' : 'a日zX');
				expect(ed.undo()).toBe(true);
				expect(b.textOf('p')).toBe(off === 0 ? 'Xabc' : 'abc');
				expect(b.textOf('q')).toBe(off === 0 ? 'xyz' : 'xyzX');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	}
	// (c) Interleaving hook op between draft deletions keeps remote 'R' (Astra P1-6)
	for (const kind of ['local', 'crdt'] as const) {
		let step = 0;
		const p1: Plugin = () => ({
			onBeforeCommit(tx) {
				if (tx.ops.some((o) => o.op === 'splice' && o.ins === '日'))
					tx.ops.splice(1, 0, { op: 'patch', target: 'r', data: { tag: 1 } });
			}
		});
		const p2: Plugin = (ed) => ({
			onBeforeCommit(tx) {
				if (tx.ops.some((o) => o.op === 'splice' && o.ins === '日') && !step++)
					ed.transact((t) => t.splice('q', 0, 0, 'X'));
			}
		});
		const b =
			kind === 'local'
				? createLocalBackend({ initial: base3 })
				: createCrdtBackend({ initial: base3 });
		const ed = createEditor({ backend: b, plugins: [p1, p2] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p', 1), point('p', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'ni',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'ni' })
			);
			b.commit([{ op: 'splice', block: 'p', offset: 2, del: 0, ins: 'R' }], 'remote');
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
			expect(b.textOf('p')).toBe('a日Rc');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	// (d) Multiline paste, fragment paste, and splitBlock across [p, table(c), code, q] (Astra P1-7 + Neon P1-5)
	const tableDoc: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{
				id: 't1',
				type: 'table',
				data: { columns: [100] },
				children: [
					{
						id: 'r0',
						type: 'tableRow',
						children: [{ id: 'c', type: 'tableCell', runs: [{ text: 'hi' }] }]
					}
				]
			},
			{ id: 'code', type: 'code', data: {}, runs: [{ text: 'xy' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	const mkDt = (map: Record<string, string>) =>
		({ getData: (t: string) => map[t] ?? '', types: Object.keys(map) }) as unknown as DataTransfer;
	for (const kind of ['local', 'crdt'] as const) {
		const mkEd = (doc = tableDoc) => {
			const b =
				kind === 'local'
					? createLocalBackend({ initial: doc })
					: createCrdtBackend({ initial: doc });
			return { b, ed: createEditor({ backend: b, plugins: [tablePlugin(), codePlugin()] }) };
		};
		// multiline text paste
		{
			const { b, ed } = mkEd();
			ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			expect(pasteDataTransfer(ed, mkDt({ 'text/plain': 'a\nb\nc' }))).toBe(true);
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['abc', 'a', 'b', 'c', 'xyz']);
		}
		// fragment paste
		{
			const { b, ed } = mkEd();
			ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			const frag = JSON.stringify([{ type: 'paragraph', runs: [{ text: 'Foo' }] }]);
			expect(
				pasteDataTransfer(ed, mkDt({ [EDYTOR_FRAGMENT_MIME]: frag, 'text/plain': 'WRONG' }))
			).toBe(true);
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['abc', 'Foo', 'xyz']);
		}
		// splitBlock (Enter)
		{
			const { b, ed } = mkEd();
			ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			expect(splitBlock(ed)).toBe(true);
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['abc', '', 'xyz']);
		}
		// splitBlock when [table, code] are the only blocks
		{
			const { b, ed } = mkEd({ children: tableDoc.children.slice(1, 3) });
			ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			expect(splitBlock(ed)).toBe(true);
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['']);
			expect(ed.selection).not.toBeNull();
		}
	}
	// (e) Nested transactions preserve outer & chained selection history slots (Astra P2-1)
	for (const kind of ['local', 'crdt'] as const) {
		const b =
			kind === 'local'
				? createLocalBackend({ initial: base3 })
				: createCrdtBackend({ initial: base3 });
		const ed = createEditor({ backend: b });
		ed.setSelection(caret('p', 1));
		let step = 0;
		ed.onChange(() => {
			if (step === 0) {
				step = 1;
				ed.transact((tx) => {
					tx.splice('q', 0, 0, 'X');
					tx.select(caret('q', 2));
				});
			} else if (step === 1 && kind === 'crdt') {
				step = 2;
				ed.transact((tx) => {
					tx.splice('r', 0, 0, 'Y');
					tx.select(caret('r', 2));
				});
			}
		});
		ed.transact((tx) => {
			tx.splice('p', 0, 0, 'P');
			tx.select(caret('p', 2));
		});
		if (kind === 'crdt') {
			expect(ed.undo()).toBe(true);
			expect(ed.selection).toEqual(caret('q', 2));
		}
		expect(ed.undo()).toBe(true);
		expect(ed.selection).toEqual(caret('p', 2));
		expect(ed.undo()).toBe(true);
		expect(ed.selection).toEqual(caret('p', 1));
		expect(ed.redo()).toBe(true);
		expect(ed.selection).toEqual(caret('p', 2));
		expect(ed.redo()).toBe(true);
		expect(ed.selection).toEqual(caret('q', 2));
	}
});

test('CRDT late peer split, 2nd IME cancel claimSteps, cross-stream splitAt, remote peer undo claim redo, and final text not over-held (R11 Astra P1-1 + Neon P1-4)', () => {
	const sync = (
		a: ReturnType<typeof createCrdtBackend>,
		b: ReturnType<typeof createCrdtBackend>
	) => {
		const ua = a.encodeState();
		const ub = b.encodeState();
		a.applyUpdate(ub, 'remote');
		b.applyUpdate(ua, 'remote');
	};
	const mkPeer = (initial?: JsonDoc) => {
		const b = createCrdtBackend(initial ? { initial } : undefined);
		const ed = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	const base4: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] },
			{ id: 'w', type: 'paragraph', runs: [{ text: '789' }] }
		]
	};
	// (a) Late withheld peer split -> A cancels OR A confirms+undoes -> sync -> B undoes split (Astra P1-1)
	for (const confirm of [false, true]) {
		const a = mkPeer(base3);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.start(rangeSelection(point('p', 1), point('q', 2)));
			a.prev('n');
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			a.end(confirm ? '日' : '');
			if (confirm) expect(a.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			for (const p of [a.b, b.b]) {
				expect(p.order()).toEqual(['p', 'q', 'r']);
				expect(p.textOf('p')).toBe('abc');
				expect(p.textOf('q')).toBe('xyz');
			}
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
	// (b) Cancelling 2nd IME does not evict confirmed IME #1 from claimSteps (Neon P1-4a)
	{
		const a = mkPeer(base4);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.start(rangeSelection(point('p', 1), point('q', 2)));
			a.prev('n');
			a.end('日');
			sync(a.b, b.b);
			a.start(rangeSelection(point('r', 1), point('w', 2)));
			a.prev('m');
			a.end('');
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a.b, b.b);
			expect(a.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(a.b.order()).toEqual(['p', 's', 'q', 'r', 'w']);
			expect(b.b.order()).toEqual(['p', 's', 'q', 'r', 'w']);
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
	// (c) Cross-stream splitAt relocation tracked cleanly (Neon P1-4b)
	{
		const a = mkPeer(base4);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.ed.transact((tx) => tx.merge('q', 'p'));
			sync(a.b, b.b);
			a.b.stopCapturing();
			a.start(rangeSelection(point('p', 4), point('r', 2)));
			a.prev('n');
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', 4, 'paragraph', 's'));
			sync(a.b, b.b);
			a.end('');
			sync(a.b, b.b);
			expect(a.b.order()).toEqual(['p', 's', 'r', 'w']);
			expect(b.b.order()).toEqual(['p', 's', 'r', 'w']);
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
	// (d) Remote peer undo redoing deleted claim: 2-peer & 3-peer (Neon P1-4c)
	{
		const a = mkPeer(base4);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.start(rangeSelection(point('p', 1), point('q', 2)));
			a.prev('n');
			a.end('日');
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a.b, b.b);
			expect(a.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(a.ed.redo()).toBe(true);
			sync(a.b, b.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(a.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(a.b.order()).toEqual(['p', 'q', 'r', 'w']);
			expect(b.b.order()).toEqual(['p', 'q', 'r', 'w']);
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
	{
		const a = mkPeer({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
				{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
			]
		});
		const b = mkPeer();
		const c = mkPeer();
		try {
			sync(a.b, b.b);
			sync(a.b, c.b);
			a.start(rangeSelection(point('p', 4), point('q', 2)));
			a.prev('n');
			sync(a.b, b.b);
			sync(a.b, c.b);
			b.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(b.b, c.b);
			sync(a.b, b.b);
			c.ed.transact((tx) => tx.split('s', 1, 'paragraph', 't'));
			sync(b.b, c.b);
			sync(a.b, c.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			sync(b.b, c.b);
			a.end('');
			sync(a.b, b.b);
			sync(a.b, c.b);
			sync(b.b, c.b);
			expect(a.b.order()).toContain('q');
			expect(b.b.order()).toContain('q');
			expect(c.b.order()).toContain('q');
		} finally {
			a.cleanup();
			b.cleanup();
			c.cleanup();
		}
	}
	// (e) Confirmed final text '日' deleted before endComp(false) is NOT permanently held (Neon P1-4d)
	{
		const a = mkPeer({ children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] }] });
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			let intercepted = false;
			a.ed.onChange(() => {
				if (!intercepted && a.b.textOf('p') === 'a日c') {
					intercepted = true;
					sync(a.b, b.b);
					b.ed.transact((tx) => tx.splice('p', 1, 1));
					sync(a.b, b.b);
				}
			});
			a.start(rangeSelection(point('p', 1), point('p', 2)));
			a.prev('n');
			a.end('日');
			sync(a.b, b.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(a.b.textOf('p')).toBe('a日c');
			expect(b.b.textOf('p')).toBe('a日c');
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
});

test('local IME dieFrag merge, secondary merge-out, parent edits, reentrant undo, divider retype, confirm hook order, and blocksSelection rebase (R12 Astra P1-4..7, P2-1 + Neon P1-2..4, P2-2)', () => {
	const mkLocal = (initial: JsonDoc, plugins: Plugin[] = []) => {
		const b = createLocalBackend({ initial });
		const ed = createEditor({ backend: b, plugins });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) Merging two surviving fragments across a removed (dieFrag) middle fragment (Neon P1-2)
	for (const origin of ['remote', 'local'] as const) {
		for (const confirm of [false, true]) {
			const h = mkLocal({ children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcdef' }] }] });
			try {
				h.start(caret('p', 0));
				h.prev('Z');
				h.ed.transact((tx) => tx.split('p', 3, 'paragraph', 'p1'), origin);
				h.b.stopCapturing();
				h.ed.transact((tx) => tx.split('p1', 2, 'paragraph', 'p2'), origin);
				h.b.stopCapturing();
				h.ed.transact((tx) => tx.remove(['p1']), origin);
				h.b.stopCapturing();
				h.ed.transact((tx) => tx.merge('p2', 'p'), origin);
				h.b.stopCapturing();
				h.end(confirm ? '日' : '');
				if (confirm) expect(h.ed.undo()).toBe(true);
				expect(h.b.textOf('p')).toBe('abef');
			} finally {
				h.cleanup();
			}
		}
	}
	// (b) Tracked split + merge of secondary fragment into non-fragment (Astra P1-4 + Neon P1-3)
	for (const confirm of [false, true]) {
		const h = mkLocal(base3);
		try {
			h.start(rangeSelection(point('p', 1), point('q', 2)));
			h.prev('n');
			h.ed.transact((tx) => tx.split('p', 0, 'paragraph', 's'));
			h.b.stopCapturing();
			h.ed.transact((tx) => tx.merge('s', 'r'));
			h.b.stopCapturing();
			h.end(confirm ? '日' : '');
			if (confirm) expect(h.ed.undo()).toBe(true);
			expect(h.b.textOf('p')).toBe('');
			expect(h.b.textOf('q')).toBe('xyz');
			expect(h.b.textOf('r')).toBe('123abc');
		} finally {
			h.cleanup();
		}
	}
	for (const confirm of [false, true]) {
		const h = mkLocal({
			children: [
				{ id: 'r', type: 'paragraph', runs: [{ text: 'RR' }] },
				{ id: 'p', type: 'paragraph', runs: [{ text: 'AAABB' }] }
			]
		});
		try {
			h.start(caret('p', 3));
			h.prev('X');
			h.ed.transact((tx) => tx.split('p', 2, 'paragraph', 'p2'));
			h.b.stopCapturing();
			h.ed.transact((tx) => tx.merge('p2', 'r'));
			h.b.stopCapturing();
			h.ed.transact((tx) => tx.splice('r', 0, 0, '!'));
			h.b.stopCapturing();
			h.end(confirm ? 'Y' : '');
			if (confirm) expect(h.ed.undo()).toBe(true);
			expect(h.ed.undo()).toBe(true);
			expect(h.b.textOf('r')).toBe('RRABB');
		} finally {
			h.cleanup();
		}
	}
	// (c) Independent parent text edits (splice, format, split) during cross-block IME (Astra P1-5)
	for (const mode of ['splice', 'format', 'split'] as const) {
		const h = mkLocal({
			children: [
				{
					id: 'box',
					type: 'paragraph',
					runs: [{ text: 'Box' }],
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
						{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
					]
				}
			]
		});
		try {
			h.start(rangeSelection(point('p', 1), point('q', 2)));
			h.prev('n');
			h.ed.transact((tx) => {
				if (mode === 'splice') tx.splice('box', 0, 0, 'X');
				else if (mode === 'format') tx.format('box', 0, 3, { bold: true });
				else tx.split('box', 1, 'paragraph', 'box2');
			});
			h.b.stopCapturing();
			h.end('');
			expect(h.b.children('box').map((id) => h.b.textOf(id))).toEqual(['abc', 'xyz', '123']);
			if (mode === 'splice') expect(h.b.textOf('box')).toBe('XBox');
			if (mode === 'split') expect(h.b.textOf('box2')).toBe('ox');
		} finally {
			h.cleanup();
		}
	}
	// (d) Reentrant direct backend.undo() during writeDepth (Astra P1-6)
	{
		const h = mkLocal(base3);
		try {
			h.ed.transact((tx) => tx.splice('p', 0, 0, 'W'));
			h.b.stopCapturing();
			h.ed.transact((tx) => tx.splice('p', 0, 0, 'X'));
			h.b.stopCapturing();
			h.start(rangeSelection(point('p', 3), point('q', 2)));
			let fired = false;
			h.ed.onChange(() => {
				if (!fired && h.b.textOf('p').includes('n')) {
					fired = true;
					h.b.undo();
				}
			});
			h.prev('n');
			h.end('');
			expect(h.b.order()).toEqual(['p', 'q', 'r']);
			expect(h.b.textOf('p')).toBe('Wabc');
			expect(h.b.textOf('q')).toBe('xyz');
			expect(h.ed.redo()).toBe(true);
			expect(h.b.order()).toEqual(['p', 'q', 'r']);
			expect(h.b.textOf('p')).toBe('XWabc');
			expect(h.b.textOf('q')).toBe('xyz');
		} finally {
			h.cleanup();
		}
	}
	// (e) Tracked retype of composing host to divider cancels draft (Astra P1-7)
	{
		const h = mkLocal(base3, [richTextPlugin()]);
		try {
			h.start(rangeSelection(point('p', 1), point('q', 2)));
			h.prev('n');
			h.ed.transact((tx) => tx.patch('p', { type: 'divider' }));
			h.b.stopCapturing();
			h.end('');
			h.ed.transact((tx) => tx.patch('p', { type: 'paragraph' }));
			expect(h.b.order()).toEqual(['p', 'q', 'r']);
			expect(h.b.textOf('p')).toBe('abc');
			expect(h.b.textOf('q')).toBe('xyz');
		} finally {
			h.cleanup();
		}
	}
	// (f) onBeforeCommit hook inserting/moving sibling during confirm syncs sSnap order (Neon P1-4)
	for (const opKind of ['insert', 'move'] as const) {
		for (const live of [false, true]) {
			let ran = false;
			let edRef!: ReturnType<typeof createEditor>;
			let bRef!: ReturnType<typeof createLocalBackend>;
			const h = mkLocal(
				{
					children: [
						{ id: 'a', type: 'paragraph', runs: [{ text: 'A' }] },
						{ id: 'b', type: 'paragraph', runs: [{ text: 'B' }] },
						{ id: 'p', type: 'paragraph', runs: [{ text: 'PP' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'QQ' }] }
					]
				},
				[
					() => ({
						name: 'r12-confirm-order',
						onBeforeCommit(tx) {
							if (!ran && tx.ops.some((o) => o.op === 'splice' && o.ins === '日')) {
								ran = true;
								edRef.transact((t) =>
									opKind === 'insert'
										? t.insert(null, 0, [{ id: 'z', type: 'paragraph', runs: [{ text: 'Z' }] }])
										: t.move(['b'], null, 0)
								);
								bRef.stopCapturing();
							}
						}
					})
				]
			);
			edRef = h.ed;
			bRef = h.b;
			try {
				h.start(rangeSelection(point('p', 1), point('q', 1)));
				if (live) h.prev('X');
				h.end('日');
				expect(h.ed.undo()).toBe(true);
				expect(h.b.children(null)).toEqual(
					opKind === 'insert' ? ['z', 'a', 'b', 'p', 'q'] : ['b', 'a', 'p', 'q']
				);
			} finally {
				h.cleanup();
			}
		}
	}
	// (g) blocksSelection empty replacement, child preservation, and live slot order (Astra P2-1 + Neon P2-2)
	{
		const h = mkLocal({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
			]
		});
		try {
			h.start(blocksSelection(['p', 'q']));
			h.prev('n');
			const newId = h.b.children(null)[0]!;
			h.ed.transact((tx) => tx.splice(newId, 0, 0, '!'));
			h.b.stopCapturing();
			h.ed.transact((tx) => tx.splice(newId, 0, 1));
			h.b.stopCapturing();
			h.end('');
			expect(h.ed.undo()).toBe(true);
			expect(h.ed.undo()).toBe(true);
			expect(h.b.children(null).map((id) => h.b.textOf(id))).toEqual(['abc', 'xyz']);
		} finally {
			h.cleanup();
		}
	}
	{
		const h = mkLocal({
			children: [
				{ id: 'aaa', type: 'paragraph', runs: [{ text: 'aaa' }] },
				{ id: 'ppp', type: 'paragraph', runs: [{ text: 'ppp' }] },
				{ id: 'qqq', type: 'paragraph', runs: [{ text: 'qqq' }] },
				{ id: 'zzz', type: 'paragraph', runs: [{ text: 'zzz' }] }
			]
		});
		try {
			h.start(blocksSelection(['ppp', 'qqq']));
			h.prev('n');
			const newId = h.b.children(null)[1]!;
			h.ed.transact((tx) => tx.splice(newId, 0, 0, '!'));
			h.b.stopCapturing();
			h.end('');
			expect(h.b.children(null).map((id) => h.b.textOf(id))).toEqual([
				'aaa',
				'!',
				'ppp',
				'qqq',
				'zzz'
			]);
		} finally {
			h.cleanup();
		}
	}
	{
		const h = mkLocal({
			children: [
				{ id: 'ppp', type: 'paragraph', runs: [{ text: 'ppp' }] },
				{ id: 'qqq', type: 'paragraph', runs: [{ text: 'qqq' }] }
			]
		});
		try {
			h.start(blocksSelection(['ppp', 'qqq']));
			h.prev('n');
			const newId = h.b.children(null)[0]!;
			h.ed.transact((tx) =>
				tx.insert(newId, 0, [{ id: 'ch', type: 'paragraph', runs: [{ text: 'child' }] }])
			);
			h.b.stopCapturing();
			h.end('');
			expect(h.b.parentOf('ch')).toBe(newId);
			expect(h.ed.undo()).toBe(true);
			expect(h.b.children(null).map((id) => h.b.textOf(id))).toEqual(['ppp', 'qqq']);
		} finally {
			h.cleanup();
		}
	}
});

test('equivalent hook rewrites, real fragment tail selection, moveTextRange, and unsorted blocksSelection paste (R12 Astra P1-8, P1-9 + Neon P1-6)', () => {
	const mkDt = (map: Record<string, string>) =>
		({
			getData: (t: string) => map[t] ?? '',
			types: Object.keys(map)
		}) as unknown as DataTransfer;
	for (const kind of ['local', 'crdt'] as const) {
		const mk = (initial: JsonDoc, plugins: Plugin[] = []) => {
			const b = kind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });
			return { b, ed: createEditor({ backend: b, plugins }) };
		};
		// (a) Equivalent hook rewrite (ins: '' / key order) preserves peer insert 'R' (Astra P1-8)
		{
			let h1 = false,
				h2 = false,
				edRef!: ReturnType<typeof createEditor>;
			const { b, ed } = mk(
				{
					children: [
						{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
						{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
					]
				},
				[
					() => ({
						name: 'r12-h1',
						onBeforeCommit(tx) {
							if (!h1 && tx.ops.some((o) => o.op === 'splice' && o.ins === '日')) {
								h1 = true;
								const o0 = tx.ops[0] as Extract<Op, { op: 'splice' }>;
								tx.ops[0] = { del: o0.del, offset: o0.offset, block: o0.block, op: o0.op, ins: '' };
							}
						}
					}),
					() => ({
						name: 'r12-h2',
						onBeforeCommit(tx) {
							if (!h2 && tx.ops.some((o) => o.op === 'splice' && o.ins === '日')) {
								h2 = true;
								edRef.transact((t) => t.splice('q', 0, 0, 'X'));
							}
						}
					})
				]
			);
			edRef = ed;
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(ed, host);
			try {
				ed.setSelection(rangeSelection(point('p', 1), point('p', 2)));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				host.dispatchEvent(
					new InputEvent('beforeinput', {
						inputType: 'insertCompositionText',
						data: 'ni',
						cancelable: true
					})
				);
				host.dispatchEvent(
					new InputEvent('input', { inputType: 'insertCompositionText', data: 'ni' })
				);
				ed.transact((tx) => tx.splice('p', 2, 0, 'R'), 'remote');
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
				expect(b.textOf('p')).toBe('a日Rc');
				expect(b.textOf('q')).toBe('Xxyz');
			} finally {
				view.destroy();
				host.remove();
			}
		}
		// (b) Real serialized table & paragraph fragment paste selects tail cleanly (Astra P1-9)
		{
			const tableDoc: JsonDoc = {
				children: [
					{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
					{
						id: 't1',
						type: 'table',
						data: { columns: [{ id: 'c1', width: 120 }] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'hi' }] }
								]
							}
						]
					},
					{ id: 'code', type: 'code', runs: [{ text: 'xy' }] },
					{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
				]
			};
			const { b, ed } = mk(tableDoc, [tablePlugin(), codePlugin()]);
			ed.setSelection(blocksSelection(['t1']));
			const frag = serializeSelection(ed)!;
			ed.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			expect(pasteDataTransfer(ed, mkDt({ [EDYTOR_FRAGMENT_MIME]: frag.fragment! }))).toBe(true);
			expect(ed.selection?.kind).toBe('blocks');
			const insertedTable = b.children(null)[1]!;
			expect(ed.selection).toEqual(blocksSelection([insertedTable]));
			expect(b.textOf('p')).toBe('abc');
			// Also serialized paragraph fragment leaves caret at end of pasted paragraph
			const { b: b2, ed: ed2 } = mk(tableDoc, [tablePlugin(), codePlugin()]);
			ed2.setSelection(blocksSelection(['p']));
			const pFrag = serializeSelection(ed2)!;
			ed2.setSelection(rangeSelection(point('c', 0), point('code', 2)));
			expect(pasteDataTransfer(ed2, mkDt({ [EDYTOR_FRAGMENT_MIME]: pFrag.fragment! }))).toBe(true);
			const pastedId = b2.children(null)[1]!;
			expect(ed2.selection).toEqual(caret(pastedId, 3));
		}
		// (c) moveTextRange forward across 3+ blocks keeps middle block in order (Neon P1-6)
		{
			const { b, ed } = mk({
				children: [
					{ id: 'p0', type: 'paragraph', runs: [{ text: 'aaa' }] },
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'bbb' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'ccc' }] },
					{ id: 'p3', type: 'paragraph', runs: [{ text: 'ddd' }] }
				]
			});
			expect(moveTextRange(ed, point('p0', 1), point('p2', 2), point('p3', 1), false)).toBe(true);
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['ac', 'daa', 'bbb', 'ccdd']);
		}
		// (d) pasteDataTransfer over unsorted blocksSelection uses earliest index (Neon P1-6)
		{
			const { b, ed } = mk({
				children: [
					{ id: 'b1', type: 'paragraph', runs: [{ text: 'one' }] },
					{ id: 'b2', type: 'paragraph', runs: [{ text: 'two' }] },
					{ id: 'b3', type: 'paragraph', runs: [{ text: 'three' }] }
				]
			});
			ed.setSelection(blocksSelection(['b2', 'b1']));
			expect(pasteDataTransfer(ed, mkDt({ 'text/plain': 'NEW' }))).toBe(true);
			expect(b.children(null).map((id) => b.textOf(id))).toEqual(['NEW', 'three']);
		}
	}
});

test('CRDT redo after both peers undo, 3-peer independent merge, multi-claim items, 0-char cancel selection, and redoStack eviction (R12 Astra P1-2, P1-3 + Neon P1-5)', () => {
	const sync = (
		a: ReturnType<typeof createCrdtBackend>,
		b: ReturnType<typeof createCrdtBackend>
	) => {
		const ua = a.encodeState();
		const ub = b.encodeState();
		a.applyUpdate(ub, 'remote');
		b.applyUpdate(ua, 'remote');
	};
	const mkPeer = (initial?: JsonDoc) => {
		const b = createCrdtBackend(initial ? { initial } : undefined);
		const ed = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const start = (sel: Selection) => {
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
		};
		const prev = (data: string) => {
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data,
					cancelable: true
				})
			);
			host.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data }));
		};
		const end = (data: string) =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data }));
		const cleanup = () => {
			view.destroy();
			host.remove();
		};
		return { b, ed, host, start, prev, end, cleanup };
	};
	const base3: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] },
			{ id: 'r', type: 'paragraph', runs: [{ text: '123' }] }
		]
	};
	// (a) A confirms -> B splits -> A undoes -> B undoes -> A redoes (Astra P1-2)
	for (const off of [0, 1, 2]) {
		const a = mkPeer(base3);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.start(rangeSelection(point('p', 1), point('q', 2)));
			a.prev('n');
			a.end('日');
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', off, 'paragraph', 's'));
			sync(a.b, b.b);
			expect(a.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(a.ed.redo()).toBe(true);
			sync(a.b, b.b);
			for (const p of [a.b, b.b]) {
				expect(p.order()).toEqual(['p', 'r']);
				expect(p.textOf('p')).toBe('a日z');
			}
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
	// (b) 3-peer independent C merge('q', 'p') delivered after B's split survives A's cancel (Astra P1-3)
	{
		const a = mkPeer(base3);
		const b = mkPeer();
		const c = mkPeer();
		try {
			sync(a.b, b.b);
			sync(a.b, c.b);
			c.ed.transact((tx) => tx.merge('q', 'p'));
			a.start(rangeSelection(point('p', 1), point('q', 2)));
			a.prev('n');
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a.b, b.b);
			a.b.applyUpdate(c.b.encodeState(), 'remote');
			a.end('');
			sync(a.b, b.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			sync(a.b, c.b);
			sync(b.b, c.b);
			for (const p of [a.b, b.b, c.b]) {
				expect(p.order()).toEqual(['p', 'r']);
				expect(p.textOf('p')).toBe('abcxyz');
			}
		} finally {
			a.cleanup();
			b.cleanup();
			c.cleanup();
		}
	}
	// (c) Multi-claim ContentAny (length >= 2) held properly on undo (Neon P1-5(1))
	{
		const a = mkPeer(base3);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.ed.transact((tx) => {
				tx.splice('p', 2, 0, '!');
				tx.merge('q', 'p');
				tx.merge('r', 'p');
			});
			sync(a.b, b.b);
			b.ed.transact((tx) => tx.split('p', 1, 'paragraph', 's'));
			sync(a.b, b.b);
			expect(a.ed.undo()).toBe(true);
			sync(a.b, b.b);
			expect(b.ed.undo()).toBe(true);
			sync(a.b, b.b);
			for (const p of [a.b, b.b]) expect(p.order()).toEqual(['p', 'q', 'r']);
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
	// (d) Zero-char cross-block IME p:2..q:0 cancel restores pre-composition selection (Neon P1-5(2))
	{
		const a = mkPeer({
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'ab' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'cd' }] }
			]
		});
		try {
			const sel = rangeSelection(point('p', 2), point('q', 0));
			a.start(sel);
			expect(a.ed.undo()).toBe(true);
			expect(a.b.order()).toEqual(['p', 'q']);
			expect(a.ed.selection).toEqual(sel);
		} finally {
			a.cleanup();
		}
	}
	// (e) onAfterTx keeps redoStack steps in claimSteps (Neon P1-5(3))
	{
		const a = mkPeer(base3);
		const b = mkPeer();
		try {
			sync(a.b, b.b);
			a.start(rangeSelection(point('p', 1), point('q', 2)));
			a.prev('n');
			a.end('日');
			sync(a.b, b.b);
			expect(a.ed.undo()).toBe(true);
			b.ed.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a.b, b.b);
			expect(a.ed.redo()).toBe(true);
			expect(a.ed.undo()).toBe(true);
			expect(a.b.order()).toContain('q');
		} finally {
			a.cleanup();
			b.cleanup();
		}
	}
});

test('local IME preserves cleared middle table cells and nested ancestors, and 0-preview compositionend cancel restores selection (R13 Neon P1-1, P1-7)', () => {
	const tableDoc: JsonDoc = {
		children: [
			{
				id: 't',
				type: 'table',
				data: {
					columns: [
						{ id: 'k1', width: 100 },
						{ id: 'k2', width: 100 },
						{ id: 'k3', width: 100 }
					]
				},
				children: [
					{
						id: 'row',
						type: 'tableRow',
						children: [
							{ id: 'c1', type: 'tableCell', data: { column: 'k1' }, runs: [{ text: 'aaa' }] },
							{ id: 'c2', type: 'tableCell', data: { column: 'k2' }, runs: [{ text: 'bbb' }] },
							{ id: 'c3', type: 'tableCell', data: { column: 'k3' }, runs: [{ text: 'ccc' }] }
						]
					}
				]
			}
		]
	};
	for (const withPrev of [false, true]) {
		for (const confirm of [false, true]) {
			const b = createLocalBackend({ initial: tableDoc });
			const ed = createEditor({ backend: b, plugins: [tablePlugin()] });
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(ed, host);
			try {
				ed.setSelection(rangeSelection(point('c1', 1), point('c3', 2)));
				host.dispatchEvent(new CompositionEvent('compositionstart'));
				if (withPrev) {
					host.dispatchEvent(
						new InputEvent('beforeinput', {
							inputType: 'insertCompositionText',
							data: 'n',
							cancelable: true
						})
					);
					host.dispatchEvent(
						new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
					);
				}
				host.dispatchEvent(new CompositionEvent('compositionend', { data: confirm ? '日' : '' }));
				if (confirm) expect(ed.undo()).toBe(true);
				expect(b.textOf('c1')).toBe('aaa');
				expect(b.textOf('c2')).toBe('bbb');
				expect(b.textOf('c3')).toBe('ccc');
			} finally {
				view.destroy();
				host.remove();
			}
		}
	}
	const nestedDoc: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{
				id: 'mid',
				type: 'paragraph',
				runs: [{ text: 'MIDDLE' }],
				children: [{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }]
			}
		]
	};
	for (const confirm of [false, true]) {
		const b = createLocalBackend({ initial: nestedDoc });
		const ed = createEditor({ backend: b, plugins: [richTextPlugin()] });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: confirm ? '日' : '' }));
			if (confirm) expect(ed.undo()).toBe(true);
			expect(b.textOf('p')).toBe('abc');
			expect(b.textOf('mid')).toBe('MIDDLE');
			expect(b.textOf('q')).toBe('xyz');
		} finally {
			view.destroy();
			host.remove();
		}
	}
	for (const kind of ['local', 'crdt'] as const) {
		const b =
			kind === 'local'
				? createLocalBackend({
						initial: {
							children: [
								{ id: 'p', type: 'paragraph', runs: [{ text: 'ab' }] },
								{ id: 'q', type: 'paragraph', runs: [{ text: 'cd' }] }
							]
						}
					})
				: createCrdtBackend({
						initial: {
							children: [
								{ id: 'p', type: 'paragraph', runs: [{ text: 'ab' }] },
								{ id: 'q', type: 'paragraph', runs: [{ text: 'cd' }] }
							]
						}
					});
		const ed = createEditor({ backend: b });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			const sel = rangeSelection(point('p', 2), point('q', 0));
			ed.setSelection(sel);
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			expect(ed.selection).toEqual(sel);
		} finally {
			view.destroy();
			host.remove();
		}
	}
});

test('CRDT undo of merge does not remove an independent peer merge+split relocated claim', () => {
	const initial: JsonDoc = {
		children: [
			{ id: 'p', type: 'paragraph', runs: [{ text: 'abc' }] },
			{ id: 'q', type: 'paragraph', runs: [{ text: 'xyz' }] }
		]
	};
	const a = createCrdtBackend({ initial });
	const b = createCrdtBackend();
	const c = createCrdtBackend();
	const sync = (
		x: ReturnType<typeof createCrdtBackend>,
		y: ReturnType<typeof createCrdtBackend>
	) => {
		y.applyUpdate(x.encodeState(), 'remote');
		x.applyUpdate(y.encodeState(), 'remote');
	};
	sync(a, b);
	sync(a, c);
	const ea = createEditor({ backend: a });
	const eb = createEditor({ backend: b });
	const ec = createEditor({ backend: c });

	// 1. C independently merges q -> p, stops capturing, then splits p:3 -> t (withheld)
	ec.transact((tx) => tx.merge('q', 'p'));
	c.stopCapturing();
	ec.transact((tx) => tx.split('p', 3, 'paragraph', 't'));

	// 2. A merges q -> p; sync A and B
	ea.transact((tx) => tx.merge('q', 'p'));
	sync(a, b);

	// 3. B splits p:2 -> s; sync A and B
	eb.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
	sync(a, b);

	// 4. Deliver C's state to A
	a.applyUpdate(c.encodeState(), 'remote');

	// 5. A undoes its merge; sync A and B
	expect(ea.undo()).toBe(true);
	sync(a, b);

	// 6. B undoes its split; synchronize all peers
	expect(eb.undo()).toBe(true);
	sync(a, b);
	sync(a, c);
	sync(b, c);

	for (const peer of [a, b, c]) {
		expect(peer.textOf('p')).toBe('abc');
		expect(peer.textOf('t')).toBe('xyz');
	}
	const cold = createCrdtBackend();
	cold.applyUpdate(a.encodeState(), 'remote');
	expect(cold.textOf('p')).toBe('abc');
	expect(cold.textOf('t')).toBe('xyz');

	// Variant 2: IME cancellation variant (A cancels cross-block IME instead of undoing raw merge)
	{
		const a2 = createCrdtBackend({ initial });
		const b2 = createCrdtBackend();
		const c2 = createCrdtBackend();
		sync(a2, b2);
		sync(a2, c2);
		const ea2 = createEditor({ backend: a2 });
		const eb2 = createEditor({ backend: b2 });
		const ec2 = createEditor({ backend: c2 });
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ea2, host);
		try {
			ec2.transact((tx) => tx.merge('q', 'p'));
			c2.stopCapturing();
			ec2.transact((tx) => tx.split('p', 3, 'paragraph', 't'));
			ea2.setSelection(rangeSelection(point('p', 1), point('q', 2)));
			host.dispatchEvent(new CompositionEvent('compositionstart'));
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					inputType: 'insertCompositionText',
					data: 'n',
					cancelable: true
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { inputType: 'insertCompositionText', data: 'n' })
			);
			sync(a2, b2);
			eb2.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
			sync(a2, b2);
			a2.applyUpdate(c2.encodeState(), 'remote');
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
			sync(a2, b2);
			expect(eb2.undo()).toBe(true);
			sync(a2, b2);
			sync(a2, c2);
			sync(b2, c2);
			for (const peer of [a2, b2, c2]) {
				expect(peer.textOf('p')).toBe('abc');
				expect(peer.textOf('t')).toBe('xyz');
			}
		} finally {
			view.destroy();
			host.remove();
		}
	}

	// Variant 3: Merged update [B_split, C_merge+split] delivered to A in one transaction before A undoes
	{
		const a3 = createCrdtBackend({ initial });
		const b3 = createCrdtBackend();
		const c3 = createCrdtBackend();
		sync(a3, b3);
		sync(a3, c3);
		const ea3 = createEditor({ backend: a3 });
		const eb3 = createEditor({ backend: b3 });
		const ec3 = createEditor({ backend: c3 });
		ec3.transact((tx) => tx.merge('q', 'p'));
		c3.stopCapturing();
		ec3.transact((tx) => tx.split('p', 3, 'paragraph', 't'));
		ea3.transact((tx) => tx.merge('q', 'p'));
		sync(a3, b3);
		eb3.transact((tx) => tx.split('p', 2, 'paragraph', 's'));
		a3.applyUpdate(
			Y.mergeUpdates([
				b3.encodeState() as Uint8Array<ArrayBuffer>,
				c3.encodeState() as Uint8Array<ArrayBuffer>
			]),
			'remote'
		);
		expect(ea3.undo()).toBe(true);
		sync(a3, b3);
		sync(a3, c3);
		sync(b3, c3);
		for (const peer of [a3, b3, c3]) {
			expect(peer.textOf('t')).toBe('xyz');
		}
	}
});
