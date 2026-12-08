/**
 * This oracle owns Edytor v9's clipboard serialization and HTML paste
 * sanitization promises across `parseHtmlToBlocks`, `safeCssColor`,
 * `sliceRichToHtmlPlain`, `wrapRichHtml`, `serializeSelection`, and
 * `pasteDataTransfer`. It owns `src/lib/commands/html.ts#parseHtmlToBlocks`,
 * `src/lib/commands/html.ts#safeCssColor`,
 * `src/lib/commands/html.ts#sliceRichToHtmlPlain`,
 * `src/lib/commands/html.ts#wrapRichHtml`,
 * `src/lib/commands/clipboard.ts#serializeSelection`, and
 * `src/lib/commands/clipboard.ts#pasteDataTransfer`.
 *
 * ```ts
 * parseHtmlToBlocks('<svg>x</svg><img src="data:image/svg;base64,PHN2Zz4=">')
 * // → drops active tags (script/style/svg/iframe/template) and all SVG data images
 * pasteDataTransfer(ed, htmlOnly('<script>evil()</script>'))
 * // → never leaks script/style text via body.textContent fallback
 * const clip = serializeSelection(src); pasteDataTransfer(dst, clip)
 * // → preserves visible text, marks, and valid selection identically on local and CRDT
 * ```
 *
 * The easy mistake in a paste pipeline is sanitizing only `parseHtmlToBlocks`
 * while leaving a `body.textContent` fallback in `pasteDataTransfer` — when
 * `parseHtmlToBlocks` cleanly strips a `<script>`-only payload to `[]`, the
 * fallback reads the script body right back into the document. A second trap
 * is blocking only `data:image/svg+xml` while letting `data:image/svg;base64`
 * or `<svg>`/`<iframe>`/`<template>` slip through.
 *
 * Two moving parts govern the contract: the **HTML paste sanitizer**
 * (`parseHtmlToBlocks` + `safeCssColor` + `pasteDataTransfer`) and the
 * **selection round-trip codec** (`serializeSelection` → `pasteDataTransfer`).
 *
 * Laws:
 * - For every adversarial HTML payload (active tags `<script>`, `<style>`,
 *   `<svg>`, `<iframe>`, `<template>`, CSS injection in `style`, unsafe link
 *   schemes, and `data:image/svg*` image sources), neither `parseHtmlToBlocks`
 *   nor HTML-only `pasteDataTransfer` admits active-tag content, unsafe URLs,
 *   or unsafe CSS colors, while safe links, safe raster images, and safe text
 *   are preserved.
 * - For every generated range or multi-block selection over formatted blocks,
 *   `serializeSelection` followed by `pasteDataTransfer` (HTML-only or full
 *   fragment) preserves visible text and valid selection bounds identically on
 *   `createLocalBackend` and `createCrdtBackend`.
 *
 * Limits: Installs a browser-compatible `DOMParser` wrapper over `linkedom`
 * when running in Node (auto-wrapping fragments in `<html><body>…</body></html>`,
 * matching browser `DOMParser.parseFromString(..., 'text/html')`).
 */
import fc from 'fast-check';
import { DOMParser as LinkedomDOMParser } from 'linkedom';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';
import { parseHtmlToBlocks, safeCssColor } from '../../lib/commands/html.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { blocksSelection, caret, rangeSelection } from '../../lib/core/selection.js';
import type {
	BlockSpec,
	ContentRun,
	DocView,
	Editor,
	JsonDoc,
	Marks
} from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { codePlugin } from '../../lib/plugins/code.js';
import { mediaPlugin } from '../../lib/plugins/media.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';

// Ensure browser-accurate DOMParser semantics in Node environment
const withBrowserDomParser = <T>(fn: () => T): T => {
	const had = 'DOMParser' in globalThis;
	const prev = globalThis.DOMParser;
	if (!had || !prev) {
		(globalThis as unknown as { DOMParser: unknown }).DOMParser = class {
			parseFromString(s: string, t: 'text/html' | 'image/svg+xml' | 'text/xml') {
				const wrapped = /<body[\s>]/i.test(s) ? s : `<!doctype html><html><body>${s}</body></html>`;
				return new LinkedomDOMParser().parseFromString(wrapped, t);
			}
		};
	}
	try {
		return fn();
	} finally {
		if (!had || !prev) {
			(globalThis as unknown as { DOMParser: unknown }).DOMParser = prev;
		}
	}
};

const makeDT = (map: Record<string, string>): DataTransfer =>
	({
		files: [],
		getData: (type: string) => map[type] ?? ''
	}) as unknown as DataTransfer;

const isSafeHref = (href: string): boolean => /^(?:https?:|mailto:|\/(?!\/)|#)/i.test(href.trim());
const isSafeImg = (src: string): boolean =>
	/^(?:https?:|blob:|\/(?!\/)|data:image\/(?!svg)[a-z0-9.+-]+[;,])/i.test(src.trim());

const collectDocText = (doc: DocView): string =>
	doc
		.order()
		.map((id) => doc.textOf(id))
		.join('\n');

const stripIds = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(stripIds);
	if (v && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			if (k === 'id') continue;
			const val = (v as Record<string, unknown>)[k];
			if (val !== undefined) out[k] = stripIds(val);
		}
		return out;
	}
	return v;
};

const auditSpecs = (specs: readonly BlockSpec[]): string[] => {
	const issues: string[] = [];
	const walk = (list: readonly BlockSpec[]) => {
		for (const b of list) {
			if (b.type === 'image' && typeof b.data?.src === 'string' && !isSafeImg(b.data.src)) {
				issues.push(`unsafe image src: ${b.data.src}`);
			}
			for (const r of b.runs ?? []) {
				if (!('atom' in r) && r.marks) {
					if (typeof r.marks.link === 'string' && !isSafeHref(r.marks.link)) {
						issues.push(`unsafe link href: ${r.marks.link}`);
					}
					for (const ck of ['textColor', 'backgroundColor', 'highlight'] as const) {
						const v = r.marks[ck];
						if (typeof v === 'string' && /url\s*\(|expression\s*\(|[;{}<>]/i.test(v)) {
							issues.push(`unsafe css ${ck}: ${v}`);
						}
					}
				}
			}
			if (b.children?.length) walk(b.children);
		}
	};
	walk(specs);
	return issues;
};

// ── Law 1: v9 HTML paste sanitization ───────────────────────────────────────

type PasteAttack =
	| 'script-only'
	| 'style-only'
	| 'svg-active'
	| 'iframe-active'
	| 'template-active'
	| 'js-href'
	| 'data-svg-xml-img'
	| 'data-svg-base64-img'
	| 'css-injection'
	| 'safe-link'
	| 'safe-png-img';

type PasteSanitizeHistory = {
	token: string;
	attacks: readonly PasteAttack[];
};

const wordArb = fc.stringMatching(/^[a-zA-Z0-9]{2,8}$/);

const pasteAttackArb: fc.Arbitrary<PasteAttack> = fc.constantFrom(
	'script-only' as const,
	'style-only' as const,
	'svg-active' as const,
	'iframe-active' as const,
	'template-active' as const,
	'js-href' as const,
	'data-svg-xml-img' as const,
	'data-svg-base64-img' as const,
	'css-injection' as const,
	'safe-link' as const,
	'safe-png-img' as const
);

const pasteSanitizeArb: fc.Arbitrary<PasteSanitizeHistory> = fc.record({
	token: wordArb,
	attacks: fc.array(pasteAttackArb, { minLength: 1, maxLength: 4 })
});

const buildPasteHtml = (h: PasteSanitizeHistory): string =>
	h.attacks
		.map((a) => {
			switch (a) {
				case 'script-only':
					return `<script>EVIL_SCRIPT_${h.token}()</script>`;
				case 'style-only':
					return `<style>.EVIL_STYLE_${h.token}{color:red}</style>`;
				case 'svg-active':
					return `<svg onload="alert(1)">EVIL_SVG_${h.token}</svg>`;
				case 'iframe-active':
					return `<iframe src="javascript:alert(1)">EVIL_IFRAME_${h.token}</iframe>`;
				case 'template-active':
					return `<template><p>EVIL_TPL_${h.token}</p></template>`;
				case 'js-href':
					return `<p><a href="javascript:alert(1)">linktxt</a></p>`;
				case 'data-svg-xml-img':
					return `<img src="data:image/svg+xml,<svg onload=1>">`;
				case 'data-svg-base64-img':
					return `<img src="data:image/svg;base64,PHN2Zz4=">`;
				case 'css-injection':
					return `<p><span style="color: expression(alert(1)); background-color: url(javascript:1)">csstxt</span></p>`;
				case 'safe-link':
					return `<p><a href="https://edytor.dev/${h.token}" onclick="bad()">safelink</a></p>`;
				case 'safe-png-img':
					return `<img src="data:image/png;base64,iVBORw0KGgo=" alt="${h.token}">`;
			}
		})
		.join('');

oracleProperty({
	id: 'clipboard-html-paste-sanitization',
	owns: [
		'src/lib/commands/html.ts#parseHtmlToBlocks',
		'src/lib/commands/html.ts#safeCssColor',
		'src/lib/commands/clipboard.ts#pasteDataTransfer'
	],
	law: {
		statement:
			'For every adversarial HTML paste payload combining active tags (<script>, <style>, <svg>, <iframe>, <template>), unsafe link schemes, data:image/svg* images, and CSS injection, neither parseHtmlToBlocks nor HTML-only pasteDataTransfer leaks active-tag text, unsafe URLs, or unsafe CSS colors, while safe links and raster PNG images are preserved.',
		authority:
			'src/lib/commands/html.ts (safeCssColor, SAFE_IMG, parseHtmlToBlocks) and src/lib/plugins/media.ts.',
		limits: 'Evaluated with browser-accurate DOMParser wrapping over linkedom.'
	},
	histories: {
		arbitrary: pasteSanitizeArb,
		runs: 70,
		fixedSeeds: [1505],
		bases: 3,
		states: [
			'script-only-no-fallback-leak',
			'svg-iframe-template-dropped',
			'svg-data-img-blocked',
			'css-injection-blocked',
			'safe-content-preserved'
		],
		constructed: [
			{
				name: 'script-and-style-only-paste',
				enters: ['script-only-no-fallback-leak'],
				build: (): PasteSanitizeHistory => ({
					token: 'abc',
					attacks: ['script-only', 'style-only']
				})
			},
			{
				name: 'svg-iframe-template-paste',
				enters: ['svg-iframe-template-dropped'],
				build: (): PasteSanitizeHistory => ({
					token: 'def',
					attacks: ['svg-active', 'iframe-active', 'template-active']
				})
			},
			{
				name: 'svg-data-images-blocked',
				enters: ['svg-data-img-blocked'],
				build: (): PasteSanitizeHistory => ({
					token: 'ghi',
					attacks: ['data-svg-xml-img', 'data-svg-base64-img']
				})
			},
			{
				name: 'css-injection-sanitized',
				enters: ['css-injection-blocked'],
				build: (): PasteSanitizeHistory => ({
					token: 'jkl',
					attacks: ['css-injection', 'js-href']
				})
			},
			{
				name: 'safe-link-and-png-kept',
				enters: ['safe-content-preserved'],
				build: (): PasteSanitizeHistory => ({
					token: 'mno',
					attacks: ['safe-link', 'safe-png-img']
				})
			}
		]
	},
	model: (h) => ({
		expectSafeLink: h.attacks.includes('safe-link'),
		expectSafePng: h.attacks.includes('safe-png-img')
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (h.attacks.every((a) => a === 'script-only' || a === 'style-only'))
			tags.add('script-only-no-fallback-leak');
		if (
			h.attacks.includes('svg-active') ||
			h.attacks.includes('iframe-active') ||
			h.attacks.includes('template-active')
		)
			tags.add('svg-iframe-template-dropped');
		if (h.attacks.includes('data-svg-xml-img') || h.attacks.includes('data-svg-base64-img'))
			tags.add('svg-data-img-blocked');
		if (h.attacks.includes('css-injection')) tags.add('css-injection-blocked');
		if (h.attacks.includes('safe-link') && h.attacks.includes('safe-png-img'))
			tags.add('safe-content-preserved');
		return tags;
	},
	driver: (h, observe) => {
		withBrowserDomParser(() => {
			const html = buildPasteHtml(h);
			const ed = createEditor({
				backend: createLocalBackend({
					initial: { children: [{ id: 'p0', type: 'paragraph', runs: [] }] }
				}),
				plugins: [richTextPlugin(), mediaPlugin()]
			});
			let err: string | null = null;
			let specIssues: string[] = [];
			let docIssues: string[] = [];
			let leakedActiveText = false;
			let hasSafeLink = false;
			let hasSafePng = false;
			let cssColorGuardOk = false;
			try {
				cssColorGuardOk =
					safeCssColor('expression(alert(1))') === null &&
					safeCssColor('url(javascript:1)') === null &&
					safeCssColor('#ff00aa') === '#ff00aa';

				const parsed = parseHtmlToBlocks(html);
				specIssues = auditSpecs(parsed);

				ed.setSelection(caret('p0', 0));
				pasteDataTransfer(ed, makeDT({ 'text/html': html }));
				const docJson = ed.doc.toJSON();
				docIssues = auditSpecs(docJson.children);
				const fullText = collectDocText(ed.doc);
				leakedActiveText = /EVIL_(?:SCRIPT|STYLE|SVG|IFRAME|TPL)_/.test(fullText);

				hasSafeLink = ed.doc
					.order()
					.some((id) =>
						ed.doc
							.block(id)
							?.runs.some(
								(r) => !('atom' in r) && r.marks?.link === `https://edytor.dev/${h.token}`
							)
					);
				hasSafePng = ed.doc.order().some((id) => {
					const b = ed.doc.block(id);
					return b?.type === 'image' && b.data?.src === 'data:image/png;base64,iVBORw0KGgo=';
				});
			} catch (e) {
				err = e instanceof Error ? e.message : String(e);
			} finally {
				ed.destroy();
			}
			observe('paste-sanitized', {
				err,
				specIssues,
				docIssues,
				leakedActiveText,
				hasSafeLink,
				hasSafePng,
				cssColorGuardOk
			});
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'paste-sanitized',
				'missing observation',
				'clipboard-html-paste-sanitization'
			);
		const val = obs.value as {
			err: string | null;
			specIssues: string[];
			docIssues: string[];
			leakedActiveText: boolean;
			hasSafeLink: boolean;
			hasSafePng: boolean;
			cssColorGuardOk: boolean;
		};
		if (val.err)
			return violation(
				'paste-sanitized',
				`HTML paste threw: ${val.err}`,
				'clipboard-html-paste-sanitization'
			);
		if (!val.cssColorGuardOk)
			return violation(
				'paste-sanitized',
				'safeCssColor accepted unsafe payload or rejected hex color',
				'clipboard-html-paste-sanitization'
			);
		if (val.specIssues.length) {
			return violation(
				'paste-sanitized',
				`parseHtmlToBlocks admitted unsafe data: ${val.specIssues.join('; ')}`,
				'clipboard-html-paste-sanitization',
				{
					actual: val.specIssues,
					expected: []
				}
			);
		}
		if (val.docIssues.length) {
			return violation(
				'paste-sanitized',
				`pasteDataTransfer admitted unsafe data: ${val.docIssues.join('; ')}`,
				'clipboard-html-paste-sanitization',
				{
					actual: val.docIssues,
					expected: []
				}
			);
		}
		if (val.leakedActiveText) {
			return violation(
				'paste-sanitized',
				'active tag text (script/style/svg/iframe/template) leaked into document',
				'clipboard-html-paste-sanitization'
			);
		}
		if (expected.expectSafeLink && !val.hasSafeLink) {
			return violation(
				'paste-sanitized',
				'safe https link was lost on paste',
				'clipboard-html-paste-sanitization'
			);
		}
		if (expected.expectSafePng && !val.hasSafePng) {
			return violation(
				'paste-sanitized',
				'safe raster PNG image was lost on paste',
				'clipboard-html-paste-sanitization'
			);
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-script-fallback-leak',
			law: 'clipboard-html-paste-sanitization',
			history: { constructed: 'script-and-style-only-paste' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), leakedActiveText: true }
				}))
		}
	]
});

// ── Law 2: Clipboard copy/paste round-trip on local & CRDT ──────────────────

type ClipBlockGene =
	| { kind: 'para'; text: string; bold: boolean; italic: boolean; code: boolean; link: boolean }
	| { kind: 'heading'; level: 1 | 2 | 3; text: string }
	| { kind: 'bullet'; text: string }
	| { kind: 'ordered'; text: string }
	| { kind: 'todo'; text: string; checked: boolean }
	| { kind: 'quote'; text: string }
	| { kind: 'code'; text: string };

type ClipRoundTripHistory = {
	blocks: readonly ClipBlockGene[];
	selectionMode: 'full-range' | 'blocks';
	htmlOnlyPaste: boolean;
};

const clipBlockArb: fc.Arbitrary<ClipBlockGene> = fc.oneof(
	fc.record({
		kind: fc.constant('para' as const),
		text: wordArb,
		bold: fc.boolean(),
		italic: fc.boolean(),
		code: fc.boolean(),
		link: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('heading' as const),
		level: fc.constantFrom(1 as const, 2 as const, 3 as const),
		text: wordArb
	}),
	fc.record({ kind: fc.constant('bullet' as const), text: wordArb }),
	fc.record({ kind: fc.constant('ordered' as const), text: wordArb }),
	fc.record({ kind: fc.constant('todo' as const), text: wordArb, checked: fc.boolean() }),
	fc.record({ kind: fc.constant('quote' as const), text: wordArb }),
	fc.record({ kind: fc.constant('code' as const), text: wordArb })
);

const clipRoundTripArb: fc.Arbitrary<ClipRoundTripHistory> = fc.record({
	blocks: fc.array(clipBlockArb, { minLength: 1, maxLength: 4 }),
	selectionMode: fc.constantFrom('full-range' as const, 'blocks' as const),
	htmlOnlyPaste: fc.boolean()
});

const buildClipDoc = (blocks: readonly ClipBlockGene[]): JsonDoc => ({
	children: blocks.map((b, i): BlockSpec => {
		const id = `c_${i}`;
		switch (b.kind) {
			case 'para': {
				const marks: Marks = {};
				if (b.bold && !b.code) marks.bold = true;
				if (b.italic && !b.code) marks.italic = true;
				if (b.code) marks.code = true;
				if (b.link) marks.link = 'https://edytor.dev/copy';
				const run: ContentRun = Object.keys(marks).length
					? { text: b.text, marks }
					: { text: b.text };
				return { id, type: 'paragraph', runs: [run] };
			}
			case 'heading':
				return { id, type: 'heading', data: { level: b.level }, runs: [{ text: b.text }] };
			case 'bullet':
				return { id, type: 'bullet', runs: [{ text: b.text }] };
			case 'ordered':
				return { id, type: 'ordered', runs: [{ text: b.text }] };
			case 'todo':
				return { id, type: 'todo', data: { checked: b.checked }, runs: [{ text: b.text }] };
			case 'quote':
				return { id, type: 'quote', runs: [{ text: b.text }] };
			case 'code':
				return { id, type: 'code', data: { language: 'ts' }, runs: [{ text: b.text }] };
		}
	})
});

const isSelInBounds = (ed: Editor): boolean => {
	const s = ed.selection;
	if (!s) return true;
	if (s.kind === 'blocks') return s.ids.every((id) => ed.doc.block(id) !== undefined);
	return (
		ed.doc.block(s.anchor.block) !== undefined &&
		ed.doc.block(s.focus.block) !== undefined &&
		s.anchor.offset >= 0 &&
		s.anchor.offset <= ed.doc.lengthOf(s.anchor.block) &&
		s.focus.offset >= 0 &&
		s.focus.offset <= ed.doc.lengthOf(s.focus.block)
	);
};

oracleProperty({
	id: 'clipboard-copy-paste-roundtrip',
	owns: [
		'src/lib/commands/clipboard.ts#serializeSelection',
		'src/lib/commands/clipboard.ts#pasteDataTransfer',
		'src/lib/commands/html.ts#sliceRichToHtmlPlain',
		'src/lib/commands/html.ts#wrapRichHtml'
	],
	law: {
		statement:
			'For every generated range or multi-block selection over formatted rich-text blocks, serializeSelection followed by pasteDataTransfer into a fresh editor (via HTML-only or full fragment+HTML+plain) never throws, preserves all visible text and valid selection bounds, and yields identical documents on createLocalBackend and createCrdtBackend.',
		authority:
			'src/lib/commands/clipboard.ts (serializeSelection, pasteDataTransfer) and src/lib/commands/html.ts.',
		limits: 'Compares normalized document trees modulo newly minted block ids.'
	},
	histories: {
		arbitrary: clipRoundTripArb,
		runs: 60,
		fixedSeeds: [1606],
		bases: 3,
		states: ['range-html-roundtrip', 'blocks-fragment-roundtrip'],
		constructed: [
			{
				name: 'range-html-only-roundtrip',
				enters: ['range-html-roundtrip'],
				build: (): ClipRoundTripHistory => ({
					blocks: [
						{ kind: 'heading', level: 2, text: 'Title' },
						{ kind: 'para', text: 'body', bold: true, italic: true, code: false, link: true },
						{ kind: 'todo', text: 'task', checked: true }
					],
					selectionMode: 'full-range',
					htmlOnlyPaste: true
				})
			},
			{
				name: 'blocks-fragment-roundtrip',
				enters: ['blocks-fragment-roundtrip'],
				build: (): ClipRoundTripHistory => ({
					blocks: [
						{ kind: 'bullet', text: 'item1' },
						{ kind: 'code', text: 'const' }
					],
					selectionMode: 'blocks',
					htmlOnlyPaste: false
				})
			}
		]
	},
	model: (h) => ({
		expectedTexts: h.blocks.map((b) => b.text)
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (h.selectionMode === 'full-range' && h.htmlOnlyPaste) tags.add('range-html-roundtrip');
		if (h.selectionMode === 'blocks' && !h.htmlOnlyPaste) tags.add('blocks-fragment-roundtrip');
		return tags;
	},
	driver: (h, observe) => {
		withBrowserDomParser(() => {
			const runOn = (crdt: boolean) => {
				const initial = buildClipDoc(h.blocks);
				const plugins = [richTextPlugin(), codePlugin(), mediaPlugin()];
				const src = createEditor({
					backend: crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial }),
					plugins
				});
				const dst = createEditor({
					backend: crdt
						? createCrdtBackend({
								initial: { children: [{ id: 'd0', type: 'paragraph', runs: [] }] }
							})
						: createLocalBackend({
								initial: { children: [{ id: 'd0', type: 'paragraph', runs: [] }] }
							}),
					plugins
				});
				let err: string | null = null;
				let pastedText = '';
				let validSel = false;
				let doc: unknown = null;
				try {
					const ord = src.doc.order();
					if (h.selectionMode === 'blocks') {
						src.setSelection(blocksSelection(ord));
					} else {
						const first = ord[0]!;
						const last = ord.at(-1)!;
						src.setSelection(
							rangeSelection(
								{ block: first, offset: 0 },
								{ block: last, offset: src.doc.lengthOf(last) }
							)
						);
					}
					const clip = serializeSelection(src);
					if (!clip) throw new Error('serializeSelection returned null');
					dst.setSelection(caret('d0', 0));
					const dt = h.htmlOnlyPaste
						? makeDT({ 'text/html': clip.html })
						: makeDT({
								'text/plain': clip.plain,
								'text/html': clip.html,
								...(clip.fragment ? { 'application/x-edytor-fragment': clip.fragment } : {})
							});
					pasteDataTransfer(dst, dt);
					pastedText = collectDocText(dst.doc);
					validSel = isSelInBounds(dst);
					doc = stripIds(dst.doc.toJSON());
				} catch (e) {
					err = e instanceof Error ? e.message : String(e);
				} finally {
					src.destroy();
					dst.destroy();
				}
				return { err, pastedText, validSel, doc };
			};

			observe('clip-roundtrip', { local: runOn(false), crdt: runOn(true) });
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('clip-roundtrip', 'missing observation', 'clipboard-copy-paste-roundtrip');
		const val = obs.value as {
			local: { err: string | null; pastedText: string; validSel: boolean; doc: unknown };
			crdt: { err: string | null; pastedText: string; validSel: boolean; doc: unknown };
		};
		if (val.local.err || val.crdt.err) {
			return violation(
				'clip-roundtrip',
				`clipboard round-trip threw: local=${val.local.err ?? 'ok'}, crdt=${val.crdt.err ?? 'ok'}`,
				'clipboard-copy-paste-roundtrip'
			);
		}
		if (!val.local.validSel || !val.crdt.validSel) {
			return violation(
				'clip-roundtrip',
				'selection out of bounds after paste',
				'clipboard-copy-paste-roundtrip'
			);
		}
		for (const t of expected.expectedTexts) {
			if (!val.local.pastedText.includes(t)) {
				return violation(
					'clip-roundtrip',
					`copied text "${t}" was lost after paste`,
					'clipboard-copy-paste-roundtrip',
					{
						actual: val.local.pastedText,
						expected: expected.expectedTexts
					}
				);
			}
		}
		return (
			differs(
				'clip-roundtrip',
				'clipboard-copy-paste-roundtrip',
				val.crdt.doc,
				val.local.doc,
				'crdt clipboard paste diverged from local'
			) ?? pass
		);
	},
	calibrations: [
		{
			name: 'rejects-lost-copied-text',
			law: 'clipboard-copy-paste-roundtrip',
			history: { constructed: 'range-html-only-roundtrip' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						local: {
							...(obs.value as { local: Record<string, unknown> }).local,
							pastedText: ''
						}
					}
				}))
		}
	]
});
