import { describe, expect, test, vi } from 'vitest';
import { escHtml, pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';
import { parseHtmlToBlocks, wrapRichHtml } from '../../lib/commands/html.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { blocksSelection, caret, rangeSelection } from '../../lib/core/selection.js';
import type { BlockDef, BlockSpec, Plugin } from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { fromHTML, toHTML } from '../../lib/export/index.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';

const htmlOnly = (html: string): DataTransfer =>
	({
		files: [],
		getData: (type: string) => (type === 'text/html' ? html : '')
	}) as unknown as DataTransfer;

const badgeDef: BlockDef = {
	tag: 'aside',
	html: (b, inner) => `<aside data-badge="${escHtml(String(b.data?.kind ?? ''))}">${inner}</aside>`,
	parse: (el) =>
		el.localName === 'aside' && el.hasAttribute('data-badge')
			? { kind: el.getAttribute('data-badge') }
			: undefined
};

const sectionDef: BlockDef = {
	tag: 'section',
	html: 'section',
	parse: (el) => (el.localName === 'section' ? {} : undefined)
};

const widgetDef: BlockDef = {
	tag: 'div',
	role: { void: true },
	html: (b) => `<div data-widget="${escHtml(String(b.data?.slug ?? ''))}"></div>`,
	parse: (el) =>
		el.localName === 'div' && el.hasAttribute('data-widget')
			? { slug: el.getAttribute('data-widget') }
			: undefined
};

const cardDef: BlockDef = {
	tag: 'div',
	role: { container: true },
	defaultChild: 'paragraph',
	html: (b, _inner, children) =>
		`<div data-card="${escHtml(String(b.data?.tone ?? ''))}">${children}</div>`,
	parse: (el) =>
		el.localName === 'div' && el.hasAttribute('data-card')
			? { tone: el.getAttribute('data-card') }
			: undefined
};

const customBlocksPlugin = (): Plugin => () => ({
	blocks: {
		badge: badgeDef,
		section: sectionDef,
		widget: widgetDef,
		card: cardDef
	}
});

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

describe('custom BlockDef.html and BlockDef.parse clipboard codec', () => {
	describe.each(backends)('round-trip HTML-only copy/paste (%s backend)', (_name, makeBackend) => {
		test('serializes and restores custom text block with data and formatted runs', () => {
			const src = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), customBlocksPlugin()],
				initial: {
					children: [
						{
							id: 'b1',
							type: 'badge',
							data: { kind: 'tip' },
							runs: [{ text: 'Hello ' }, { text: 'world', marks: { bold: true } }]
						}
					]
				}
			});
			src.setSelection(rangeSelection({ block: 'b1', offset: 0 }, { block: 'b1', offset: 11 }));

			const clip = serializeSelection(src);
			expect(clip?.html).toBe('<aside data-badge="tip">Hello <strong>world</strong></aside>');

			const dst = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), customBlocksPlugin()],
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
			});
			dst.setSelection(caret('p1', 0));

			expect(pasteDataTransfer(dst, htmlOnly(clip!.html))).toBe(true);
			const pasted = dst.doc.block(dst.doc.order()[0]!);
			expect(pasted?.type).toBe('badge');
			expect(pasted?.data).toEqual({ kind: 'tip' });
			expect(pasted?.runs).toEqual([{ text: 'Hello ' }, { text: 'world', marks: { bold: true } }]);
		});

		test('serializes and restores string-tag custom block (html: "section")', () => {
			const src = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), customBlocksPlugin()],
				initial: {
					children: [
						{
							id: 's1',
							type: 'section',
							runs: [{ text: 'Section ' }, { text: 'emphasis', marks: { italic: true } }]
						}
					]
				}
			});
			src.setSelection(blocksSelection(['s1']));

			const clip = serializeSelection(src);
			expect(clip?.html).toBe('<section>Section <em>emphasis</em></section>');

			const dst = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), customBlocksPlugin()],
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
			});
			dst.setSelection(caret('p1', 0));

			expect(pasteDataTransfer(dst, htmlOnly(clip!.html))).toBe(true);
			const pasted = dst.doc.block(dst.doc.order()[0]!);
			expect(pasted?.type).toBe('section');
			expect(pasted?.runs).toEqual([
				{ text: 'Section ' },
				{ text: 'emphasis', marks: { italic: true } }
			]);
		});

		test('serializes and restores custom void block with no stray text runs', () => {
			const src = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), customBlocksPlugin()],
				initial: {
					children: [{ id: 'w1', type: 'widget', data: { slug: 'chart-42' } }]
				}
			});
			src.setSelection(blocksSelection(['w1']));

			const clip = serializeSelection(src);
			expect(clip?.html).toBe('<div data-widget="chart-42"></div>');

			const dst = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), customBlocksPlugin()],
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
			});
			dst.setSelection(caret('p1', 0));

			// Include stray inner text in HTML to verify void blocks never retain runs
			expect(
				pasteDataTransfer(dst, htmlOnly('<div data-widget="chart-42">stray fallback text</div>'))
			).toBe(true);
			const pasted = dst.doc.block(dst.doc.order()[0]!);
			expect(pasted?.type).toBe('widget');
			expect(pasted?.data).toEqual({ slug: 'chart-42' });
			expect(pasted?.runs).toEqual([]);
		});
	});

	test('wrapRichHtml falls back to <p> for invalid string tag names', () => {
		const blocks = new Map<string, BlockDef>([
			['bad', { html: 'div onclick="evil()"' }],
			['good', { html: 'custom-card' }]
		]);
		expect(
			wrapRichHtml({ id: '1', type: 'bad', parent: null, data: {}, runs: [] }, 'hi', blocks)
		).toBe('<p>hi</p>');
		expect(
			wrapRichHtml({ id: '2', type: 'good', parent: null, data: {}, runs: [] }, 'hi', blocks)
		).toBe('<custom-card>hi</custom-card>');
	});

	test('empty custom block with parsed data is still emitted', () => {
		const blocks = new Map<string, BlockDef>([['badge', badgeDef]]);
		expect(parseHtmlToBlocks('<aside data-badge="info"></aside>', 'paragraph', blocks)).toEqual([
			{ type: 'badge', data: { kind: 'info' } }
		]);
	});

	test('custom container block preserves nested child blocks', () => {
		const blocks = new Map<string, BlockDef>([['card', cardDef]]);
		expect(
			parseHtmlToBlocks(
				'<div data-card="blue"><p>First</p><p><strong>Second</strong></p></div>',
				'paragraph',
				blocks
			)
		).toEqual([
			{
				type: 'card',
				data: { tone: 'blue' },
				children: [
					{ type: 'paragraph', runs: [{ text: 'First' }] },
					{ type: 'paragraph', runs: [{ text: 'Second', marks: { bold: true } }] }
				]
			}
		]);
	});

	test('def.parse returning undefined falls through cleanly to built-in HTML parsing', () => {
		const blocks = new Map<string, BlockDef>([
			['badge', badgeDef],
			['widget', widgetDef]
		]);
		const specs = parseHtmlToBlocks(
			'<h1>Title</h1><p>Body <em>text</em></p><blockquote>Quote</blockquote><aside>Plain aside</aside>',
			'paragraph',
			blocks
		);
		expect(specs).toEqual([
			{ type: 'heading', data: { level: 1 }, runs: [{ text: 'Title' }] },
			{
				type: 'paragraph',
				runs: [{ text: 'Body ' }, { text: 'text', marks: { italic: true } }]
			},
			{ type: 'quote', runs: [{ text: 'Quote' }] },
			{ type: 'paragraph', runs: [{ text: 'Plain aside' }] }
		]);
	});

	test('dangerous tags are dropped BEFORE def.parse is ever invoked', () => {
		const seenTags: string[] = [];
		const spyParse = vi.fn((el: HTMLElement) => {
			seenTags.push(el.localName);
			return el.hasAttribute('data-badge') ? { kind: el.getAttribute('data-badge') } : undefined;
		});
		const blocks = new Map<string, BlockDef>([['badge', { parse: spyParse }]]);

		const specs = parseHtmlToBlocks(
			'<script data-badge="xss">alert(1)</script>' +
				'<iframe data-badge="xss" src="https://evil.example"></iframe>' +
				'<style data-badge="xss">body{display:none}</style>' +
				'<svg data-badge="xss"><text>nope</text></svg>' +
				'<template data-badge="xss"><p>hidden</p></template>' +
				'<aside data-badge="ok"><script>evil()</script>Safe <strong>text</strong></aside>',
			'paragraph',
			blocks
		);

		for (const bad of ['script', 'iframe', 'style', 'svg', 'template']) {
			expect(seenTags).not.toContain(bad);
		}
		expect(seenTags).toContain('aside');
		expect(specs).toEqual([
			{
				type: 'badge',
				data: { kind: 'ok' },
				runs: [{ text: 'Safe ' }, { text: 'text', marks: { bold: true } }]
			}
		]);
	});

	test('parity with edytor/export toHTML and fromHTML using kinds: editor', () => {
		const initial: readonly BlockSpec[] = [
			{
				id: 'b1',
				type: 'badge',
				data: { kind: 'tip' },
				runs: [{ text: 'Hello ' }, { text: 'world', marks: { bold: true } }]
			},
			{
				id: 's1',
				type: 'section',
				runs: [{ text: 'Plain section' }]
			},
			{
				id: 'w1',
				type: 'widget',
				data: { slug: 'embed-1' }
			}
		];
		const editor = createEditor({
			plugins: [richTextPlugin(), customBlocksPlugin()],
			initial: { children: initial }
		});
		editor.setSelection(blocksSelection(['b1', 's1', 'w1']));

		const clipHtml = serializeSelection(editor)!.html;
		const exportHtml = toHTML(editor.doc.toJSON(), { kinds: editor });
		expect(clipHtml).toBe(exportHtml);

		const fromClip = parseHtmlToBlocks(clipHtml, editor.defaultBlockType, editor.blocks);
		const fromExport = fromHTML(exportHtml, { kinds: editor, schema: 9 }).children;

		const normalize = (list: readonly BlockSpec[]) =>
			list.map(({ type, data, runs }) => ({
				type,
				...(data && Object.keys(data).length ? { data } : {}),
				...(runs?.length ? { runs } : {})
			}));
		expect(normalize(fromClip)).toEqual(normalize(fromExport));
	});

	test('style attribute with thousands of spaces parses in linear time', () => {
		const html = `<span style="${' '.repeat(4000)}">ok</span>`;
		const start = performance.now();
		const specs = parseHtmlToBlocks(html);
		const elapsed = performance.now() - start;
		expect(elapsed).toBeLessThan(50);
		expect(specs).toEqual([{ type: 'paragraph', runs: [{ text: 'ok' }] }]);
	});

	test('text node with tens of thousands of newlines parses in linear time', () => {
		const start = performance.now();
		const empty = parseHtmlToBlocks(`<p>${'\n'.repeat(60000)}</p>`);
		const withTail = parseHtmlToBlocks(`<p>${'\n'.repeat(60000)}x</p>`);
		const elapsed = performance.now() - start;
		expect(elapsed).toBeLessThan(100);
		expect(empty).toEqual([{ type: 'paragraph', runs: [] }]);
		expect(withTail).toEqual([{ type: 'paragraph', runs: [{ text: `${'\n'.repeat(60000)}x` }] }]);
	});

	test('throwing BlockDef.parse fails closed without aborting surrounding paste', () => {
		const throwingDef: BlockDef = {
			parse: (el) => {
				if (el.localName === 'aside') throw new Error('broken custom parser');
				return undefined;
			}
		};
		const editor = createEditor({
			backend: createLocalBackend(),
			plugins: [
				richTextPlugin(),
				() => ({
					blocks: {
						broken: throwingDef
					}
				})
			],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
		});
		editor.setSelection(caret('p1', 0));

		const ok = pasteDataTransfer(
			editor,
			htmlOnly('<p>Before</p><aside>Fallback</aside><p>After</p>')
		);
		expect(ok).toBe(true);
		const texts = editor.doc.order().map((id) =>
			editor.doc
				.block(id)!
				.runs.map((r) => ('text' in r ? r.text : ''))
				.join('')
		);
		expect(texts).toEqual(['Before', 'Fallback', 'After']);
	});
});
