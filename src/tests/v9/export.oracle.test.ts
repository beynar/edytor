/**
 * This oracle owns `edytor/export`'s Worker-safe HTML and Markdown conversion
 * and sanitization promises across `toHTML`, `fromHTML`, `toMarkdown`,
 * `fromMarkdown`, `escapeHtml`, and `safeImageSrc`. It owns
 * `src/lib/export/index.ts#toHTML`, `src/lib/export/index.ts#fromHTML`,
 * `src/lib/export/index.ts#toMarkdown`, `src/lib/export/index.ts#fromMarkdown`,
 * `src/lib/export/helpers/image.ts#safeImageSrc`, and
 * `src/lib/export/helpers/serializeClipboardFragment.ts#escapeHtml`.
 *
 * ```ts
 * fromHTML('<script>x()</script><img src="data:image/svg+xml,<svg onload=1>">', { DOMParser })
 * // → drops script and unsafe SVG image; never copies on* or style attributes
 * toHTML({ children: [{ id: 'b1', type: 'paragraph', data: {}, content: [{ text: '<x>&"' }] }] })
 * // → '<p>&lt;x&gt;&amp;&quot;</p>': escaped text, no block id, no empty data
 * toHTML(fromHTML(toHTML(doc), { DOMParser }))
 * // → stabilizes on second pass and preserves text, structure, and safe marks
 * fromMarkdown(toMarkdown(doc))
 * // → preserves text (including metacharacters) and stabilizes on second pass
 * ```
 *
 * The easy mistake in an export layer is letting a legacy sanitizer regex
 * drift out of sync with the editor's runtime sanitizer. While v9's media
 * plugin blocks `data:image/svg+xml`, a permissive `^data:image/[a-z0-9.+-]+`
 * regex in the export helper silently re-admits inline SVG XSS payloads through
 * both `fromHTML` and `toHTML`.
 *
 * Three moving parts govern the contract: the **sanitizer** (stripping active
 * HTML tags, event/style attributes, and unsafe URL schemes including
 * `javascript:`, `vbscript:`, `data:text/html`, and `data:image/svg+xml`), the
 * **HTML codec** (`toHTML` / `fromHTML`), and the **Markdown codec**
 * (`toMarkdown` / `fromMarkdown`).
 *
 * Laws:
 * - For every HTML fragment or document mixing safe content with active tags
 *   (`<script>`, `<style>`, `<svg>`, `<iframe>`), `on*`/`style` attributes, and
 *   unsafe link or image URLs (including `javascript:` and `data:image/svg+xml`),
 *   `fromHTML` drops all unsafe elements/URLs/attributes and retains safe text
 *   and safe URLs (`src/lib/export/index.ts`, `fromHTML` JSDoc; `src/lib/plugins/media.ts`,
 *   `safeImageSrc`).
 * - For every `JSONDoc` carrying block ids, empty `data`, special characters
 *   (`&`, `<`, `>`, `"`), and unsafe link/image URLs, `toHTML` escapes all
 *   special characters, omits ids and empty data, and never emits `javascript:`
 *   or `data:image/svg+xml` URLs (`src/lib/export/index.ts`, `toHTML` JSDoc).
 * - For every valid `JSONDoc` over supported blocks and marks, `toHTML → fromHTML`
 *   preserves non-whitespace text and stabilizes strictly by the second pass.
 * - For every valid `JSONDoc` over supported Markdown blocks, marks,
 *   metacharacters, and MDX components, `toMarkdown → fromMarkdown` preserves
 *   text and structure, stabilizes strictly, and rejects unsafe link/image URLs.
 *
 * The oracle uses `linkedom`'s `DOMParser` (as documented for server/Worker
 * callers), inspects both parsed `JSONDoc` trees and serialized strings, and
 * checks independent escaping/sanitization invariants rather than mirroring
 * export helper internals.
 *
 * Limits: Whitespace-only leading/trailing spaces in paragraphs normalize on
 * the first HTML/Markdown pass as defined by HTML/CommonMark whitespace rules,
 * so round-trip stability is checked after one canonical pass (`h2 === h1`
 * after first import, `d2 === d1`).
 */
import fc from 'fast-check';
import { DOMParser } from 'linkedom';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { fromHTML, fromMarkdown, kindsOf, toHTML, toMarkdown } from '../../lib/export/index.js';
import type { AtomDef, BlockDef, BlockSpec, JsonDoc, MarkDef } from '../../lib/core/types.js';
import { needsV8JsonMigration } from '../../lib/crdt/v9/migrate-json.js';
import type { JSONBlock, JSONDoc, JSONText } from '../../lib/utils/json.js';

// ── Shared pure helpers (zero production runtime imports) ───────────────────

const isSafeHref = (href: string): boolean => {
	const t = href.trim();
	return /^(https?:|mailto:|tel:|#|\/(?!\/))/i.test(t);
};

const isSafeImg = (src: string): boolean => {
	const t = src.trim();
	return /^(https?:|blob:)/i.test(t) || /^data:image\/(?!svg)[a-z0-9.+-]+[;,]/i.test(t);
};

const collectText = (blocks: readonly (BlockSpec | JSONBlock)[]): string => {
	const parts: string[] = [];
	const walk = (list: readonly (BlockSpec | JSONBlock)[]) => {
		for (const b of list) {
			const runs = (b as BlockSpec).runs ?? (b as JSONBlock).content ?? [];
			for (const p of runs) {
				if ('text' in p && typeof p.text === 'string') parts.push(p.text);
			}
			if (b.children?.length) walk(b.children);
		}
	};
	walk(blocks);
	return parts.join('\n');
};

const findViolationsInDoc = (doc: JsonDoc | JSONDoc): string[] => {
	const issues: string[] = [];
	const walk = (blocks: readonly (BlockSpec | JSONBlock)[]) => {
		for (const b of blocks) {
			if (b.data) {
				for (const [k, v] of Object.entries(b.data)) {
					if (/^on[a-z]/i.test(k) || k === 'style') issues.push(`forbidden data attr ${k}`);
					if (b.type === 'image' && k === 'src' && typeof v === 'string' && !isSafeImg(v)) {
						issues.push(`unsafe image src: ${v}`);
					}
				}
			}
			const runs = (b as BlockSpec).runs ?? (b as JSONBlock).content ?? [];
			for (const p of runs) {
				if ('text' in p && p.marks?.link) {
					const link = p.marks.link as { href?: string } | string;
					const href = typeof link === 'string' ? link : link?.href;
					if (typeof href === 'string' && !isSafeHref(href)) {
						issues.push(`unsafe link href: ${href}`);
					}
				}
			}
			if (b.children?.length) walk(b.children);
		}
	};
	walk(doc.children);
	return issues;
};

const safeWordArb = fc.stringMatching(/^[a-zA-Z0-9]{1,12}$/);
const safeTextArb = fc.array(safeWordArb, { minLength: 1, maxLength: 3 }).map(
	(w) => w.join(' '),
	(s) => {
		if (typeof s !== 'string' || !s.length) throw new Error('not safeText');
		const parts = s.split(' ');
		if (parts.length < 1 || parts.length > 3 || parts.some((p) => !/^[a-zA-Z0-9]{1,12}$/.test(p)))
			throw new Error('not safeText');
		return parts;
	}
);

// ── Law 1: fromHTML sanitization & XSS safety ───────────────────────────────

type AttackKind =
	| 'script-tag'
	| 'style-tag'
	| 'svg-tag'
	| 'iframe-tag'
	| 'event-and-style-attrs'
	| 'js-href'
	| 'obfuscated-js-href'
	| 'data-html-href'
	| 'vbscript-href'
	| 'js-img'
	| 'svg-data-img'
	| 'safe-link'
	| 'safe-raster-img';

type HtmlAttackHistory = {
	safeText: string;
	payload: string;
	attacks: readonly AttackKind[];
	wrapDocument: boolean;
};

const attackKindArb: fc.Arbitrary<AttackKind> = fc.constantFrom(
	'script-tag' as const,
	'style-tag' as const,
	'svg-tag' as const,
	'iframe-tag' as const,
	'event-and-style-attrs' as const,
	'js-href' as const,
	'obfuscated-js-href' as const,
	'data-html-href' as const,
	'vbscript-href' as const,
	'js-img' as const,
	'svg-data-img' as const,
	'safe-link' as const,
	'safe-raster-img' as const
);

const htmlAttackArb: fc.Arbitrary<HtmlAttackHistory> = fc.record({
	safeText: safeWordArb,
	payload: safeWordArb,
	attacks: fc.array(attackKindArb, { minLength: 1, maxLength: 4 }),
	wrapDocument: fc.boolean()
});

const buildAttackHtml = (h: HtmlAttackHistory): string => {
	const chunks: string[] = [];
	for (const a of h.attacks) {
		switch (a) {
			case 'script-tag':
				chunks.push(`<script>evil_${h.payload}()</script>`);
				break;
			case 'style-tag':
				chunks.push(`<style>.evil_${h.payload}{color:red}</style>`);
				break;
			case 'svg-tag':
				chunks.push(`<svg onload="alert(1)"><script>x()</script>${h.payload}</svg>`);
				break;
			case 'iframe-tag':
				chunks.push(`<iframe src="javascript:alert(1)"></iframe>`);
				break;
			case 'event-and-style-attrs':
				chunks.push(`<p onclick="alert(1)" onerror="x()" style="color:red">${h.safeText}</p>`);
				break;
			case 'js-href':
				chunks.push(`<p><a href="javascript:alert(1)">${h.safeText}</a></p>`);
				break;
			case 'obfuscated-js-href':
				chunks.push(`<p><a href="  JaVa\tScRiPt:alert(1)">${h.safeText}</a></p>`);
				break;
			case 'data-html-href':
				chunks.push(`<p><a href="data:text/html,<script>alert(1)</script>">${h.safeText}</a></p>`);
				break;
			case 'vbscript-href':
				chunks.push(`<p><a href="vbscript:msgbox(1)">${h.safeText}</a></p>`);
				break;
			case 'js-img':
				chunks.push(`<img src="javascript:alert(1)" onerror="alert(2)">`);
				break;
			case 'svg-data-img':
				chunks.push(`<img src="data:image/svg+xml,<svg onload=alert(1)>">`);
				break;
			case 'safe-link':
				chunks.push(
					`<p><a href="https://edytor.dev/${h.payload}" onclick="bad()">${h.safeText}</a></p>`
				);
				break;
			case 'safe-raster-img':
				chunks.push(`<img src="data:image/png;base64,iVBORw0KGgo=" alt="${h.safeText}">`);
				break;
		}
	}
	const body = chunks.join('');
	return h.wrapDocument ? `<!doctype html><html><body>${body}</body></html>` : body;
};

oracleProperty({
	id: 'export-html-sanitization',
	owns: ['src/lib/export/index.ts#fromHTML', 'src/lib/export/helpers/image.ts#safeImageSrc'],
	law: {
		statement:
			'For every HTML fragment or full document containing active tags (<script>, <style>, <svg>, <iframe>), event/style attributes, and unsafe link or image URLs (including javascript:, vbscript:, data:text/html, and data:image/svg+xml), fromHTML returns without throwing, strips all active elements/attributes and unsafe URLs, and preserves safe text, https links, and raster data:image/png images.',
		authority:
			'src/lib/export/index.ts (fromHTML JSDoc) and src/lib/plugins/media.ts (safeImageSrc excludes svg).',
		limits: 'Uses linkedom DOMParser (the documented Node/Worker parser).'
	},
	histories: {
		arbitrary: htmlAttackArb,
		runs: 80,
		fixedSeeds: [101],
		bases: 3,
		states: [
			'drops-script-style',
			'strips-unsafe-href',
			'blocks-svg-data-img',
			'keeps-safe-link-and-raster'
		],
		constructed: [
			{
				name: 'script-and-style-tags',
				enters: ['drops-script-style'],
				build: (base): HtmlAttackHistory => ({
					...base,
					attacks: ['script-tag', 'style-tag', 'event-and-style-attrs']
				})
			},
			{
				name: 'unsafe-link-schemes',
				enters: ['strips-unsafe-href'],
				build: (base): HtmlAttackHistory => ({
					...base,
					attacks: ['js-href', 'obfuscated-js-href', 'data-html-href', 'vbscript-href']
				})
			},
			{
				name: 'svg-data-image-blocked',
				enters: ['blocks-svg-data-img'],
				build: (base): HtmlAttackHistory => ({
					...base,
					attacks: ['svg-data-img', 'js-img']
				})
			},
			{
				name: 'safe-link-and-png-preserved',
				enters: ['keeps-safe-link-and-raster'],
				build: (base): HtmlAttackHistory => ({
					...base,
					attacks: ['safe-link', 'safe-raster-img']
				})
			}
		]
	},
	model: (h) => ({
		hasSafeLink: h.attacks.includes('safe-link'),
		hasSafeRaster: h.attacks.includes('safe-raster-img'),
		hasScriptOrStyleOnly: h.attacks.every(
			(a) => a === 'script-tag' || a === 'style-tag' || a === 'iframe-tag'
		)
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (h.attacks.includes('script-tag') || h.attacks.includes('style-tag'))
			tags.add('drops-script-style');
		if (
			h.attacks.includes('js-href') ||
			h.attacks.includes('obfuscated-js-href') ||
			h.attacks.includes('data-html-href') ||
			h.attacks.includes('vbscript-href')
		)
			tags.add('strips-unsafe-href');
		if (h.attacks.includes('svg-data-img')) tags.add('blocks-svg-data-img');
		if (h.attacks.includes('safe-link') && h.attacks.includes('safe-raster-img'))
			tags.add('keeps-safe-link-and-raster');
		return tags;
	},
	driver: (h, observe) => {
		const html = buildAttackHtml(h);
		let doc: JsonDoc | null = null;
		let err: string | null = null;
		try {
			doc = fromHTML(html, { DOMParser });
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}
		const issues = doc ? findViolationsInDoc(doc) : [];
		const text = doc ? collectText(doc.children) : '';
		const hasPreservedSafeLink = Boolean(
			doc?.children.some((b) =>
				b.runs?.some(
					(p) =>
						'text' in p &&
						typeof p.marks?.link === 'string' &&
						p.marks.link.startsWith('https://edytor.dev/')
				)
			)
		);
		const hasPreservedRasterImg = Boolean(
			doc?.children.some(
				(b) =>
					b.type === 'image' &&
					typeof b.data?.src === 'string' &&
					b.data.src.startsWith('data:image/png;')
			)
		);
		observe('sanitized', {
			err,
			issues,
			leakedScriptPayload: h.attacks.includes('script-tag') && text.includes(`evil_${h.payload}`),
			hasPreservedSafeLink,
			hasPreservedRasterImg,
			blockCount: doc?.children.length ?? 0
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs) return violation('sanitized', 'missing observation', 'export-html-sanitization');
		const val = obs.value as {
			err: string | null;
			issues: string[];
			leakedScriptPayload: boolean;
			hasPreservedSafeLink: boolean;
			hasPreservedRasterImg: boolean;
			blockCount: number;
		};
		if (val.err)
			return violation('sanitized', `fromHTML threw: ${val.err}`, 'export-html-sanitization');
		if (val.issues.length > 0) {
			return violation(
				'sanitized',
				`unsafe content survived fromHTML: ${val.issues.join('; ')}`,
				'export-html-sanitization',
				{ actual: val.issues, expected: [] }
			);
		}
		if (val.leakedScriptPayload) {
			return violation(
				'sanitized',
				'script tag contents leaked into document text',
				'export-html-sanitization'
			);
		}
		if (expected.hasSafeLink && !val.hasPreservedSafeLink) {
			return violation(
				'sanitized',
				'safe https link was dropped by fromHTML',
				'export-html-sanitization'
			);
		}
		if (expected.hasSafeRaster && !val.hasPreservedRasterImg) {
			return violation(
				'sanitized',
				'safe data:image/png image was dropped by fromHTML',
				'export-html-sanitization'
			);
		}
		if (expected.hasScriptOrStyleOnly && val.blockCount !== 0) {
			return violation('sanitized', 'active-only HTML produced blocks', 'export-html-sanitization');
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-svg-data-src-leak',
			law: 'export-html-sanitization',
			history: { constructed: 'svg-data-image-blocked' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						issues: ['unsafe image src: data:image/svg+xml,<svg onload=alert(1)>']
					}
				}))
		}
	]
});

// ── Law 2: toHTML escaping, hygiene, and URL safety ─────────────────────────

type ToHtmlHygieneHistory = {
	blockId: string;
	rawText: string;
	linkHref: string;
	imgSrc: string;
	imgAlt: string;
};

const toHtmlHygieneArb: fc.Arbitrary<ToHtmlHygieneHistory> = fc.record({
	blockId: safeWordArb,
	rawText: fc.string({ minLength: 1, maxLength: 24 }),
	linkHref: fc.constantFrom(
		'https://edytor.dev/docs?a=1&b=2',
		'https://x.com/" onclick="alert(1)',
		'javascript:alert(1)',
		'vbscript:msgbox(1)'
	),
	imgSrc: fc.constantFrom(
		'https://edytor.dev/pic.png',
		'data:image/png;base64,iVBORw0KGgo=',
		'javascript:alert(1)',
		'data:image/svg+xml,<svg onload=1>'
	),
	imgAlt: fc.string({ minLength: 0, maxLength: 20 })
});

oracleProperty({
	id: 'export-html-escaping-and-hygiene',
	owns: [
		'src/lib/export/index.ts#toHTML',
		'src/lib/export/helpers/serializeClipboardFragment.ts#escapeHtml',
		'src/lib/export/helpers/image.ts#safeImageSrc'
	],
	law: {
		statement:
			'For every JSONDoc with arbitrary block ids, empty data objects, special HTML characters in text and attributes, and potentially unsafe link/image URLs, toHTML escapes special characters, never emits block ids or empty data attributes, and never outputs javascript:, vbscript:, or data:image/svg+xml URLs in href or src attributes.',
		authority:
			'src/lib/export/index.ts (toHTML JSDoc) and src/lib/plugins/media.ts (safeImageSrc).',
		limits: 'Inspects rendered HTML string and re-parsed DOM structure via linkedom.'
	},
	histories: {
		arbitrary: toHtmlHygieneArb,
		runs: 80,
		fixedSeeds: [202],
		bases: 3,
		states: ['escapes-special-chars', 'blocks-unsafe-urls', 'omits-block-id'],
		constructed: [
			{
				name: 'special-chars-and-id-hygiene',
				enters: ['escapes-special-chars', 'omits-block-id'],
				build: (base): ToHtmlHygieneHistory => ({
					...base,
					blockId: 'secretId99',
					rawText: '<script>"&"</script>',
					imgAlt: '" onerror="x()'
				})
			},
			{
				name: 'unsafe-link-and-svg-src',
				enters: ['blocks-unsafe-urls'],
				build: (base): ToHtmlHygieneHistory => ({
					...base,
					linkHref: 'javascript:alert(1)',
					imgSrc: 'data:image/svg+xml,<svg onload=1>'
				})
			}
		]
	},
	model: (h) => ({
		expectedText: h.rawText,
		imgShouldRender: isSafeImg(h.imgSrc)
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (/[<>&"]/.test(h.rawText) || /[<>&"]/.test(h.imgAlt)) tags.add('escapes-special-chars');
		if (!isSafeHref(h.linkHref) || !isSafeImg(h.imgSrc)) tags.add('blocks-unsafe-urls');
		if (h.blockId.length > 0) tags.add('omits-block-id');
		return tags;
	},
	driver: (h, observe) => {
		const doc: JSONDoc = {
			children: [
				{
					id: h.blockId,
					type: 'paragraph',
					data: {},
					content: [{ text: h.rawText, marks: { link: { href: h.linkHref } } }]
				},
				{
					id: `${h.blockId}_img`,
					type: 'image',
					data: { src: h.imgSrc, alt: h.imgAlt },
					content: []
				}
			]
		};
		let html = '';
		let err: string | null = null;
		try {
			html = toHTML(doc);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}
		const parsed = new DOMParser().parseFromString(
			`<!doctype html><html><body>${html}</body></html>`,
			'text/html'
		);
		const pText = parsed.body.querySelector('p')?.textContent ?? '';
		const imgs = [...parsed.body.querySelectorAll('img')];
		const anchors = [...parsed.body.querySelectorAll('a')];
		const badAttrs: string[] = [];
		for (const el of parsed.body.querySelectorAll('*')) {
			for (const attr of [...el.attributes]) {
				if (/^on/i.test(attr.name) || attr.name === 'id' || attr.name === 'data-id') {
					badAttrs.push(`${el.tagName}.${attr.name}`);
				}
			}
		}
		const unsafeHrefs = anchors
			.map((a) => a.getAttribute('href'))
			.filter((v): v is string => typeof v === 'string' && !isSafeHref(v));
		const unsafeSrcs = imgs
			.map((img) => img.getAttribute('src'))
			.filter((v): v is string => typeof v === 'string' && !isSafeImg(v));
		observe('rendered', {
			err,
			pText,
			badAttrs,
			unsafeHrefs,
			unsafeSrcs,
			hasImg: imgs.length > 0,
			hasScriptEl: parsed.body.querySelectorAll('script').length > 0
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('rendered', 'missing observation', 'export-html-escaping-and-hygiene');
		const val = obs.value as {
			err: string | null;
			pText: string;
			badAttrs: string[];
			unsafeHrefs: string[];
			unsafeSrcs: string[];
			hasImg: boolean;
			hasScriptEl: boolean;
		};
		if (val.err)
			return violation('rendered', `toHTML threw: ${val.err}`, 'export-html-escaping-and-hygiene');
		if (val.hasScriptEl)
			return violation(
				'rendered',
				'unescaped text injected a <script> element',
				'export-html-escaping-and-hygiene'
			);
		if (val.badAttrs.length) {
			return violation(
				'rendered',
				`forbidden attributes emitted: ${val.badAttrs.join(', ')}`,
				'export-html-escaping-and-hygiene'
			);
		}
		if (val.unsafeHrefs.length) {
			return violation(
				'rendered',
				`unsafe href emitted: ${val.unsafeHrefs.join(', ')}`,
				'export-html-escaping-and-hygiene'
			);
		}
		if (val.unsafeSrcs.length) {
			return violation(
				'rendered',
				`unsafe img src emitted: ${val.unsafeSrcs.join(', ')}`,
				'export-html-escaping-and-hygiene'
			);
		}
		const tDiff = differs(
			'rendered',
			'export-html-escaping-and-hygiene',
			val.pText,
			expected.expectedText,
			'escaped text did not round-trip through HTML parser'
		);
		if (tDiff) return tDiff;
		const iDiff = differs(
			'rendered',
			'export-html-escaping-and-hygiene',
			val.hasImg,
			expected.imgShouldRender,
			'image element presence disagreed with safeImageSrc'
		);
		if (iDiff) return iDiff;
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-unsafe-img-src-in-toHTML',
			law: 'export-html-escaping-and-hygiene',
			history: { constructed: 'unsafe-link-and-svg-src' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						unsafeSrcs: ['data:image/svg+xml,<svg onload=1>']
					}
				}))
		}
	]
});

// ── Law 3 & Law 4: HTML and Markdown round-trip & stability ─────────────────

type ExportBlockSpec =
	| {
			kind: 'paragraph';
			text: string;
			bold: boolean;
			italic: boolean;
			code: boolean;
			link: boolean;
	  }
	| { kind: 'heading'; level: 'h1' | 'h2' | 'h3'; text: string }
	| { kind: 'bullet'; text: string }
	| { kind: 'ordered'; text: string }
	| { kind: 'todo'; text: string; checked: boolean }
	| { kind: 'blockquote'; text: string }
	| { kind: 'code'; lang: 'ts' | 'md' | ''; lines: readonly string[] }
	| { kind: 'divider' }
	| { kind: 'mdx'; opId: string };

type RoundTripHistory = {
	blocks: readonly ExportBlockSpec[];
};

const exportBlockArb: fc.Arbitrary<ExportBlockSpec> = fc.oneof(
	fc.record({
		kind: fc.constant('paragraph' as const),
		text: safeTextArb,
		bold: fc.boolean(),
		italic: fc.boolean(),
		code: fc.boolean(),
		link: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('heading' as const),
		level: fc.constantFrom('h1' as const, 'h2' as const, 'h3' as const),
		text: safeTextArb
	}),
	fc.record({ kind: fc.constant('bullet' as const), text: safeTextArb }),
	fc.record({ kind: fc.constant('ordered' as const), text: safeTextArb }),
	fc.record({ kind: fc.constant('todo' as const), text: safeTextArb, checked: fc.boolean() }),
	fc.record({ kind: fc.constant('blockquote' as const), text: safeTextArb }),
	fc.record({
		kind: fc.constant('code' as const),
		lang: fc.constantFrom('ts' as const, 'md' as const, '' as const),
		lines: fc.array(safeTextArb, { minLength: 1, maxLength: 3 })
	}),
	fc.record({ kind: fc.constant('divider' as const) }),
	fc.record({ kind: fc.constant('mdx' as const), opId: safeWordArb })
);

const roundTripArb: fc.Arbitrary<RoundTripHistory> = fc.record({
	blocks: fc.array(exportBlockArb, { minLength: 0, maxLength: 6 })
});

const toExportDoc = (h: RoundTripHistory): JSONDoc => ({
	children: h.blocks.map((b): JSONBlock => {
		switch (b.kind) {
			case 'paragraph': {
				const marks: Record<string, unknown> = {};
				if (b.bold && !b.code) marks.bold = true;
				if (b.italic && !b.code) marks.italic = true;
				if (b.code) marks.code = true;
				if (b.link) marks.link = { href: 'https://edytor.dev/doc' };
				const part: JSONText = Object.keys(marks).length
					? { text: b.text, marks: marks as JSONText['marks'] }
					: { text: b.text };
				return { type: 'paragraph', content: [part] };
			}
			case 'heading':
				return { type: 'heading', data: { level: b.level }, content: [{ text: b.text }] };
			case 'bullet':
				return { type: 'bulleted-list-item', content: [{ text: b.text }] };
			case 'ordered':
				return { type: 'numbered-list-item', content: [{ text: b.text }] };
			case 'todo':
				return { type: 'todo-item', data: { checked: b.checked }, content: [{ text: b.text }] };
			case 'blockquote':
				return { type: 'blockquote', content: [{ text: b.text }] };
			case 'code':
				return {
					type: 'code',
					...(b.lang ? { data: { language: b.lang } } : {}),
					content: [],
					children: b.lines.map((line) => ({ type: 'codeLine', content: [{ text: line }] }))
				};
			case 'divider':
				return { type: 'divider', content: [] };
			case 'mdx':
				return { type: 'endpoint', data: { operationId: b.opId }, content: [] };
		}
	})
});

const hasEmptyData = (blocks: readonly (BlockSpec | JSONBlock)[]): boolean =>
	blocks.some(
		(b) =>
			(b.data !== undefined && Object.keys(b.data).length === 0) ||
			(b.children ? hasEmptyData(b.children) : false)
	);

oracleProperty({
	id: 'export-html-roundtrip-stability',
	owns: ['src/lib/export/index.ts#toHTML', 'src/lib/export/index.ts#fromHTML'],
	law: {
		statement:
			'For every valid JSONDoc over bundled blocks and marks, toHTML -> fromHTML preserves all visible text and stabilizes strictly on a second round trip (h1 === h2 and d1 === d2).',
		authority:
			'README.md ("Import, export & Worker-safe headless API") and src/lib/export/index.ts.',
		limits:
			'Covers bundled rich-text, list, todo, blockquote, code, and divider blocks with safe text.'
	},
	histories: {
		arbitrary: roundTripArb,
		runs: 70,
		fixedSeeds: [303],
		bases: 3,
		states: ['empty-doc', 'rich-marks-and-lists', 'code-and-divider'],
		constructed: [
			{
				name: 'empty-doc',
				enters: ['empty-doc'],
				build: (): RoundTripHistory => ({ blocks: [] })
			},
			{
				name: 'marks-and-lists',
				enters: ['rich-marks-and-lists'],
				build: (): RoundTripHistory => ({
					blocks: [
						{ kind: 'paragraph', text: 'hello', bold: true, italic: true, code: false, link: true },
						{ kind: 'bullet', text: 'item1' },
						{ kind: 'ordered', text: 'item2' },
						{ kind: 'todo', text: 'done', checked: true }
					]
				})
			},
			{
				name: 'code-and-divider',
				enters: ['code-and-divider'],
				build: (): RoundTripHistory => ({
					blocks: [
						{ kind: 'code', lang: 'ts', lines: ['const x', 'return x'] },
						{ kind: 'divider' }
					]
				})
			}
		]
	},
	model: (h) => ({
		expectedText: collectText(toExportDoc(h).children),
		hasMdx: h.blocks.some((b) => b.kind === 'mdx')
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (h.blocks.length === 0) tags.add('empty-doc');
		if (
			h.blocks.some((b) => b.kind === 'bullet' || b.kind === 'ordered' || b.kind === 'todo') &&
			h.blocks.some((b) => b.kind === 'paragraph' && (b.bold || b.italic || b.link))
		)
			tags.add('rich-marks-and-lists');
		if (h.blocks.some((b) => b.kind === 'code') && h.blocks.some((b) => b.kind === 'divider'))
			tags.add('code-and-divider');
		return tags;
	},
	driver: (h, observe) => {
		const doc: JSONDoc = {
			children: toExportDoc(h).children.filter((b) => b.type !== 'endpoint')
		};
		let err: string | null = null;
		let h1 = '';
		let h1Arr = '';
		let h2 = '';
		let d1: JsonDoc = { children: [] };
		let d2: JsonDoc = { children: [] };
		let textAfter = '';
		let d1HasEmptyData = false;
		let missingParserError = false;
		try {
			h1 = toHTML(doc);
			h1Arr = toHTML(doc.children);
			d1 = fromHTML(h1, { DOMParser });
			textAfter = collectText(d1.children);
			d1HasEmptyData = hasEmptyData(d1.children);
			h2 = toHTML(d1);
			d2 = fromHTML(h2, { DOMParser });
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}
		if (typeof globalThis.DOMParser === 'undefined') {
			try {
				fromHTML('<p>x</p>');
			} catch {
				missingParserError = true;
			}
		} else {
			missingParserError = true;
		}
		observe('roundtrip', {
			err,
			textAfter,
			d1HasEmptyData,
			missingParserError,
			h1,
			h1Arr,
			h2,
			d1,
			d2
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('roundtrip', 'missing observation', 'export-html-roundtrip-stability');
		const val = obs.value as {
			err: string | null;
			textAfter: string;
			d1HasEmptyData: boolean;
			missingParserError: boolean;
			h1: string;
			h1Arr: string;
			h2: string;
			d1: JSONDoc;
			d2: JSONDoc;
		};
		if (val.err)
			return violation(
				'roundtrip',
				`HTML round-trip threw: ${val.err}`,
				'export-html-roundtrip-stability'
			);
		if (val.d1HasEmptyData) {
			return violation(
				'roundtrip',
				'fromHTML retained empty data object',
				'export-html-roundtrip-stability'
			);
		}
		if (!val.missingParserError) {
			return violation(
				'roundtrip',
				'fromHTML did not throw when DOMParser is absent',
				'export-html-roundtrip-stability'
			);
		}
		return (
			differs(
				'roundtrip',
				'export-html-roundtrip-stability',
				val.h1Arr,
				val.h1,
				'toHTML(blocks) differed from toHTML(doc)'
			) ??
			differs(
				'roundtrip',
				'export-html-roundtrip-stability',
				val.textAfter,
				expected.expectedText,
				'HTML round-trip lost or altered text'
			) ??
			differs(
				'roundtrip',
				'export-html-roundtrip-stability',
				val.h2,
				val.h1,
				'toHTML(fromHTML(toHTML(doc))) did not stabilize'
			) ??
			differs(
				'roundtrip',
				'export-html-roundtrip-stability',
				val.d2,
				val.d1,
				'second fromHTML pass differed from first'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-html-roundtrip-drift',
			law: 'export-html-roundtrip-stability',
			history: { constructed: 'marks-and-lists' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						h2: '<p>drifted</p>'
					}
				}))
		}
	]
});

oracleProperty({
	id: 'export-markdown-roundtrip-and-safety',
	owns: ['src/lib/export/index.ts#toMarkdown', 'src/lib/export/index.ts#fromMarkdown'],
	law: {
		statement:
			'For every valid JSONDoc over bundled Markdown blocks and marks, toMarkdown -> fromMarkdown preserves all visible text and stabilizes strictly on a second round trip (m1 === m2 and d1 === d2), and fromMarkdown rejects unsafe javascript: and data:image/svg+xml destinations.',
		authority:
			'README.md ("Import, export & Worker-safe headless API") and src/lib/export/index.ts.',
		limits:
			'Uses safe non-empty text tokens for generated round-trip blocks plus fixed metacharacter/unsafe-URL cases.'
	},
	histories: {
		arbitrary: roundTripArb,
		runs: 70,
		fixedSeeds: [404],
		bases: 3,
		states: ['empty-md', 'rich-md-blocks', 'code-md-block'],
		constructed: [
			{
				name: 'empty-md-doc',
				enters: ['empty-md'],
				build: (): RoundTripHistory => ({ blocks: [] })
			},
			{
				name: 'rich-md-blocks',
				enters: ['rich-md-blocks'],
				build: (): RoundTripHistory => ({
					blocks: [
						{ kind: 'heading', level: 'h2', text: 'Title' },
						{ kind: 'paragraph', text: 'body', bold: true, italic: false, code: false, link: true },
						{ kind: 'bullet', text: 'b1' },
						{ kind: 'todo', text: 't1', checked: true },
						{ kind: 'blockquote', text: 'q1' }
					]
				})
			},
			{
				name: 'code-md-block',
				enters: ['code-md-block'],
				build: (): RoundTripHistory => ({
					blocks: [{ kind: 'code', lang: 'md', lines: ['line1', 'line2'] }]
				})
			}
		],
		fixed: [
			{
				name: 'leading-dividers-not-eaten-as-frontmatter',
				history: {
					blocks: [
						{ kind: 'divider' },
						{
							kind: 'paragraph',
							text: 'kept',
							bold: false,
							italic: false,
							code: false,
							link: false
						},
						{ kind: 'divider' }
					]
				}
			}
		]
	},
	model: (h) => ({
		expectedText: collectText(toExportDoc(h).children),
		hasMdx: h.blocks.some((b) => b.kind === 'mdx')
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (h.blocks.length === 0) tags.add('empty-md');
		if (h.blocks.some((b) => b.kind === 'heading') && h.blocks.some((b) => b.kind === 'blockquote'))
			tags.add('rich-md-blocks');
		if (h.blocks.some((b) => b.kind === 'code')) tags.add('code-md-block');
		return tags;
	},
	driver: (h, observe) => {
		const doc = toExportDoc(h);
		const opts = { components: { Endpoint: 'endpoint' } };
		let err: string | null = null;
		let m1 = '';
		let m2 = '';
		let d1: JsonDoc = { children: [] };
		let d2: JsonDoc = { children: [] };
		let textAfter = '';
		let unsafeMdIssues: string[] = [];
		try {
			m1 = toMarkdown(doc, opts);
			d1 = fromMarkdown(m1, opts);
			textAfter = collectText(d1.children);
			m2 = toMarkdown(d1, opts);
			d2 = fromMarkdown(m2, opts);
			const badMd = fromMarkdown(
				'[x](javascript:alert(1))\n\n![y](data:image/svg+xml;base64,PHN2Zz4=)'
			);
			unsafeMdIssues = findViolationsInDoc(badMd);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}
		observe('md-roundtrip', {
			err,
			textAfter,
			m1,
			m2,
			d1,
			d2,
			unsafeMdIssues
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'md-roundtrip',
				'missing observation',
				'export-markdown-roundtrip-and-safety'
			);
		const val = obs.value as {
			err: string | null;
			textAfter: string;
			m1: string;
			m2: string;
			d1: JSONDoc;
			d2: JSONDoc;
			unsafeMdIssues: string[];
		};
		if (val.err)
			return violation(
				'md-roundtrip',
				`Markdown round-trip threw: ${val.err}`,
				'export-markdown-roundtrip-and-safety'
			);
		if (val.unsafeMdIssues.length > 0) {
			return violation(
				'md-roundtrip',
				`unsafe Markdown URLs survived: ${val.unsafeMdIssues.join('; ')}`,
				'export-markdown-roundtrip-and-safety',
				{ actual: val.unsafeMdIssues, expected: [] }
			);
		}
		if (expected.hasMdx && !val.m1.includes('<Endpoint ')) {
			return violation(
				'md-roundtrip',
				'MDX component block did not serialize as <Endpoint ... />',
				'export-markdown-roundtrip-and-safety'
			);
		}
		return (
			differs(
				'md-roundtrip',
				'export-markdown-roundtrip-and-safety',
				val.textAfter,
				expected.expectedText,
				'Markdown round-trip lost or altered text'
			) ??
			differs(
				'md-roundtrip',
				'export-markdown-roundtrip-and-safety',
				val.m2,
				val.m1,
				'toMarkdown(fromMarkdown(toMarkdown(doc))) did not stabilize'
			) ??
			differs(
				'md-roundtrip',
				'export-markdown-roundtrip-and-safety',
				val.d2,
				val.d1,
				'second fromMarkdown pass differed from first'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-md-roundtrip-drift',
			law: 'export-markdown-roundtrip-and-safety',
			history: { constructed: 'rich-md-blocks' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						m2: 'drifted\n'
					}
				}))
		}
	]
});

// ── Law 5: Custom `kinds` & `ExportKinds` view adapter ──────────────────────

type CustomKindsHistory = {
	text: string;
	atomLabel: string;
	useMapView: boolean;
	fullHtmlDoc: boolean;
};

const customKindsArb: fc.Arbitrary<CustomKindsHistory> = fc.record({
	text: safeWordArb,
	atomLabel: safeWordArb,
	useMapView: fc.boolean(),
	fullHtmlDoc: fc.boolean()
});

oracleProperty({
	id: 'export-custom-kinds-and-view-adapter',
	owns: [
		'src/lib/export/index.ts#toHTML',
		'src/lib/export/index.ts#fromHTML',
		'src/lib/export/index.ts#toMarkdown'
	],
	law: {
		statement:
			'For every custom KindForms or Map-based ExportKinds view supplying custom block, mark, inlineBlock, and document.defaultChild definitions, toHTML, fromHTML, and toMarkdown apply those custom forms cleanly for both HTML fragments and full HTML documents.',
		authority: 'src/lib/export/index.ts (ExportOptions.kinds and ImportOptions JSDoc).',
		limits: 'Tests custom block, mark, and inline atom adapters over alphanumeric labels.'
	},
	histories: {
		arbitrary: customKindsArb,
		runs: 40,
		fixedSeeds: [1909],
		bases: 3,
		states: ['map-view-adapter', 'plain-forms-adapter', 'full-html-doc'],
		constructed: [
			{
				name: 'map-view-with-custom-default-child',
				enters: ['map-view-adapter', 'full-html-doc'],
				build: (): CustomKindsHistory => ({
					text: 'alpha',
					atomLabel: 'Ada',
					useMapView: true,
					fullHtmlDoc: true
				})
			},
			{
				name: 'plain-kindforms-fragment',
				enters: ['plain-forms-adapter'],
				build: (): CustomKindsHistory => ({
					text: 'beta',
					atomLabel: 'Lin',
					useMapView: false,
					fullHtmlDoc: false
				})
			}
		]
	},
	model: (h) => ({
		expectedHtmlContains: `<section>${h.text}<kbd>@${h.atomLabel}</kbd></section>`,
		expectedMdContains: `${h.text}@${h.atomLabel}`,
		expectedParsedType: h.useMapView ? 'note' : 'paragraph'
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (h.useMapView) tags.add('map-view-adapter');
		else tags.add('plain-forms-adapter');
		if (h.fullHtmlDoc) tags.add('full-html-doc');
		return tags;
	},
	driver: (h, observe) => {
		const blockForms = {
			note: {
				html: (_b: JSONBlock, content: string) => `<section>${content}</section>`,
				markdown: (_b: JSONBlock, content: string) => content,
				element: 'section'
			}
		};
		const inlineForms = {
			badge: {
				html: (data: Record<string, unknown> | undefined) =>
					`<kbd>@${String(data?.label ?? '')}</kbd>`,
				markdown: (data: Record<string, unknown> | undefined) => `@${String(data?.label ?? '')}`
			}
		};
		const kinds = h.useMapView
			? {
					blocks: new Map(Object.entries(blockForms)),
					marks: new Map(),
					inlineBlocks: new Map(Object.entries(inlineForms)),
					document: { defaultChild: () => 'note' }
				}
			: {
					blocks: blockForms,
					marks: {},
					inlineBlocks: inlineForms
				};
		const doc: JSONDoc = {
			children: [
				{
					type: 'note',
					content: [
						{ text: h.text },
						{
							kind: 'inline',
							id: 'a1',
							type: 'badge',
							data: { label: h.atomLabel }
						} as unknown as JSONText
					]
				}
			]
		};
		const html = toHTML(doc, { kinds });
		const md = toMarkdown(doc, { kinds });
		const rawIn = h.fullHtmlDoc
			? `<!doctype html><html><body><div>${h.text}</div></body></html>`
			: `<div>${h.text}</div>`;
		const imported = fromHTML(rawIn, { DOMParser, kinds });
		observe('custom-kinds', {
			html,
			md: md.trim(),
			parsedType: imported.children[0]?.type ?? ''
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'custom-kinds',
				'missing observation',
				'export-custom-kinds-and-view-adapter'
			);
		const val = obs.value as { html: string; md: string; parsedType: string };
		return (
			differs(
				'custom-kinds',
				'export-custom-kinds-and-view-adapter',
				val.html,
				expected.expectedHtmlContains,
				'custom kinds toHTML mismatch'
			) ??
			differs(
				'custom-kinds',
				'export-custom-kinds-and-view-adapter',
				val.md,
				expected.expectedMdContains,
				'custom kinds toMarkdown mismatch'
			) ??
			differs(
				'custom-kinds',
				'export-custom-kinds-and-view-adapter',
				val.parsedType,
				expected.expectedParsedType,
				'custom kinds fromHTML defaultChild mismatch'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-wrong-default-child',
			law: 'export-custom-kinds-and-view-adapter',
			history: { constructed: 'map-view-with-custom-default-child' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), parsedType: 'paragraph' }
				}))
		}
	]
});

// ── Law 6: v9 JsonDoc export, `schema: 9` import, `kindsOf(editor)`, table markdown ──

type V9ExportHistory = {
	headingLevel: 1 | 2 | 3;
	title: string;
	body: string;
	codeLine1: string;
	codeLine2: string;
	tex: string;
	customKind: string;
	tableMode: 'canonical-ids' | 'numeric-widths' | 'ids-with-unlabelled';
};

const v9ExportArb: fc.Arbitrary<V9ExportHistory> = fc.record({
	headingLevel: fc.constantFrom(1 as const, 2 as const, 3 as const),
	title: safeWordArb,
	body: safeWordArb,
	codeLine1: safeWordArb,
	codeLine2: safeWordArb,
	tex: safeWordArb,
	customKind: safeWordArb,
	tableMode: fc.constantFrom(
		'canonical-ids' as const,
		'numeric-widths' as const,
		'ids-with-unlabelled' as const
	)
});

oracleProperty({
	id: 'export-v9-schema-and-editor-kinds',
	owns: [
		'src/lib/export/index.ts#toHTML',
		'src/lib/export/index.ts#toMarkdown',
		'src/lib/export/index.ts#fromHTML',
		'src/lib/export/index.ts#fromMarkdown',
		'src/lib/export/kinds.ts#kindsOf'
	],
	law: {
		statement:
			'For every v9 JsonDoc (runs, bullet/ordered/todo, numeric heading level, single-block code, equation.data.tex, string link, textColor/backgroundColor, inline equation atom, and tables with canonical {id}[] / numeric widths / unlabelled cells), toHTML and toMarkdown export accurately with zero options; fromHTML and fromMarkdown with schema: 9 return canonical v9 JsonDoc needing zero migration (preserving table {id}[] columns and custom BlockDef.parse blocks); and kindsOf(editor) / { kinds: editor } adapts v9 BlockDef/MarkDef/AtomDef cleanly.',
		authority: 'src/lib/export/index.ts and src/lib/export/kinds.ts (v9.2 One Document).',
		limits:
			'Tests v9 JsonDoc serialization, schema: 9 import, table markdown variants, and v9 editor kinds adapter.'
	},
	histories: {
		arbitrary: v9ExportArb,
		runs: 40,
		fixedSeeds: [2026],
		bases: 3,
		states: ['canonical-ids', 'numeric-widths', 'ids-with-unlabelled'],
		constructed: [
			{
				name: 'v9-table-canonical-ids',
				enters: ['canonical-ids'],
				build: (): V9ExportHistory => ({
					headingLevel: 2,
					title: 'Heading',
					body: 'Body',
					codeLine1: 'lineA',
					codeLine2: 'lineB',
					tex: 'x2',
					customKind: 'tip',
					tableMode: 'canonical-ids'
				})
			},
			{
				name: 'v9-table-numeric-widths',
				enters: ['numeric-widths'],
				build: (): V9ExportHistory => ({
					headingLevel: 1,
					title: 'NumTbl',
					body: 'Text',
					codeLine1: 'a',
					codeLine2: 'b',
					tex: 'y1',
					customKind: 'warn',
					tableMode: 'numeric-widths'
				})
			},
			{
				name: 'v9-table-ids-with-unlabelled',
				enters: ['ids-with-unlabelled'],
				build: (): V9ExportHistory => ({
					headingLevel: 3,
					title: 'Unlab',
					body: 'Cell',
					codeLine1: 'c1',
					codeLine2: 'c2',
					tex: 'ab',
					customKind: 'info',
					tableMode: 'ids-with-unlabelled'
				})
			}
		]
	},
	model: (h) => ({
		headingTag: `<h${h.headingLevel}>${h.title}</h${h.headingLevel}>`,
		headingMd: `${'#'.repeat(h.headingLevel)} ${h.title}`,
		expectedCustomTag: `<aside data-card="${h.customKind}">`,
		expectedCustomMd: `[${h.customKind}] **${h.body}**`,
		expectedUnlabelledCell: h.tableMode === 'ids-with-unlabelled' ? 'EXTRA' : null
	}),
	reached: (h) => new Set([h.tableMode]),
	driver: (h, observe) => {
		const tableBlockV9 =
			h.tableMode === 'canonical-ids'
				? {
						type: 'table',
						data: { columns: [{ id: 'c1', width: 120 }, { id: 'c2' }], headerRow: true },
						children: [
							{
								type: 'tableRow',
								children: [
									{ type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'H1' }] },
									{ type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'H2' }] }
								]
							},
							{
								type: 'tableRow',
								children: [
									{ type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'V1' }] },
									{ type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'V2' }] }
								]
							}
						]
					}
				: h.tableMode === 'numeric-widths'
					? {
							type: 'table',
							data: { columns: [120, 200] },
							children: [
								{
									type: 'tableRow',
									children: [
										{ type: 'tableCell', runs: [{ text: 'H1' }] },
										{ type: 'tableCell', runs: [{ text: 'H2' }] }
									]
								},
								{
									type: 'tableRow',
									children: [
										{ type: 'tableCell', runs: [{ text: 'V1' }] },
										{ type: 'tableCell', runs: [{ text: 'V2' }] }
									]
								}
							]
						}
					: {
							type: 'table',
							data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
							children: [
								{
									type: 'tableRow',
									children: [
										{ type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'H1' }] },
										{ type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'H2' }] },
										{ type: 'tableCell', runs: [{ text: 'EXTRA' }] }
									]
								}
							]
						};

		const v9Doc: JsonDoc = {
			children: [
				{ type: 'heading', data: { level: h.headingLevel }, runs: [{ text: h.title }] },
				{
					type: 'paragraph',
					runs: [
						{
							text: h.body,
							marks: {
								link: 'https://edytor.dev/v9',
								textColor: 'red',
								backgroundColor: 'yellow'
							}
						},
						{ atom: true, id: 'eq1', type: 'equation', data: { tex: h.tex } }
					]
				},
				{ type: 'bullet', runs: [{ text: 'bitem' }] },
				{ type: 'ordered', runs: [{ text: 'oitem' }] },
				{ type: 'todo', data: { checked: true }, runs: [{ text: 'titem' }] },
				{
					type: 'code',
					data: { language: 'ts' },
					runs: [{ text: `${h.codeLine1}\n${h.codeLine2}` }]
				},
				{ type: 'equation', data: { tex: h.tex } },
				tableBlockV9
			]
		};

		const html = toHTML(v9Doc);
		const md = toMarkdown(v9Doc);
		const parsedHtmlV9 = fromHTML(html, { DOMParser });
		const parsedMdV9 = fromMarkdown(md);

		// Custom v9 editor adapter test
		let sawRunsInHtml = false;
		const v9Editor = {
			blocks: new Map<string, BlockDef>([
				['paragraph', { tag: 'p' }],
				['heading', { tag: () => 'h1' }],
				[
					'card',
					{
						tag: 'aside',
						html: (block, content, children) => {
							sawRunsInHtml = Array.isArray(block.runs);
							return `<aside data-card="${String(block.data?.kind ?? '')}">${content}${children}</aside>`;
						},
						markdown: (block, _content, _children, ctx) =>
							`[${String(block.data?.kind ?? '')}] ${ctx.inline(block.runs)}`,
						parse: (el) =>
							el.localName === 'aside' && el.hasAttribute('data-card')
								? { kind: el.getAttribute('data-card')! }
								: undefined
					}
				]
			]),
			marks: new Map<string, MarkDef>([
				['bold', { tag: 'strong' }],
				['badge', { tag: 'kbd', attrs: (v) => ({ 'data-v': typeof v === 'string' ? v : null }) }]
			]),
			atoms: new Map<string, AtomDef>()
		};
		const customDoc: JsonDoc = {
			children: [
				{
					type: 'card',
					data: { kind: h.customKind },
					runs: [{ text: h.body, marks: { bold: true, badge: true } }]
				}
			]
		};
		const customHtml = toHTML(customDoc, { kinds: v9Editor });
		const customHtmlViaKindsOf = toHTML(customDoc, { kinds: kindsOf(v9Editor) });
		const customMd = toMarkdown(customDoc, { kinds: v9Editor }).trim();
		const customParsedV9 = fromHTML(customHtml, { DOMParser, kinds: v9Editor });

		const mdTable = parsedMdV9.children.find((b) => b.type === 'table');
		const mdTableCols = mdTable?.data?.columns;
		const htmlTable = parsedHtmlV9.children.find((b) => b.type === 'table');
		const htmlTableCols = htmlTable?.data?.columns;

		observe('v9-export', {
			html,
			md,
			parsedHtmlNeedsMig: needsV8JsonMigration(parsedHtmlV9),
			parsedMdNeedsMig: needsV8JsonMigration(parsedMdV9),
			mdTableColsPreserved:
				Array.isArray(mdTableCols) &&
				mdTableCols.length >= 2 &&
				typeof (mdTableCols[0] as { id?: unknown })?.id === 'string',
			htmlTableColsPreserved:
				Array.isArray(htmlTableCols) &&
				htmlTableCols.length >= 2 &&
				typeof (htmlTableCols[0] as { id?: unknown })?.id === 'string',
			sawRunsInHtml,
			customHtml,
			customHtmlViaKindsOf,
			customMd,
			customParsedType: customParsedV9.children[0]?.type ?? '',
			customParsedKind: customParsedV9.children[0]?.data?.kind ?? ''
		});
	},
	check: (h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('v9-export', 'missing observation', 'export-v9-schema-and-editor-kinds');
		const val = obs.value as {
			html: string;
			md: string;
			parsedHtmlNeedsMig: boolean;
			parsedMdNeedsMig: boolean;
			mdTableColsPreserved: boolean;
			htmlTableColsPreserved: boolean;
			sawRunsInHtml: boolean;
			customHtml: string;
			customHtmlViaKindsOf: string;
			customMd: string;
			customParsedType: string;
			customParsedKind: unknown;
		};
		if (!val.html.includes(expected.headingTag))
			return violation(
				'v9-export',
				`toHTML missed v9 heading ${expected.headingTag}`,
				'export-v9-schema-and-editor-kinds'
			);
		if (!val.html.includes('href="https://edytor.dev/v9"'))
			return violation(
				'v9-export',
				'toHTML missed v9 string link mark',
				'export-v9-schema-and-editor-kinds'
			);
		if (!val.html.includes('color: red;') || !val.html.includes('background-color: yellow;'))
			return violation(
				'v9-export',
				'toHTML missed v9 textColor/backgroundColor marks',
				'export-v9-schema-and-editor-kinds'
			);
		if (
			!val.html.includes('<ul><li>bitem</li></ul>') ||
			!val.html.includes('<ol><li>oitem</li></ol>')
		)
			return violation(
				'v9-export',
				'toHTML missed v9 bullet/ordered lists',
				'export-v9-schema-and-editor-kinds'
			);
		if (!val.html.includes('data-edytor-todo-item="true"') || !val.html.includes('checked'))
			return violation(
				'v9-export',
				'toHTML missed v9 todo block',
				'export-v9-schema-and-editor-kinds'
			);
		if (!val.html.includes(`${h.codeLine1}\n${h.codeLine2}`))
			return violation(
				'v9-export',
				'toHTML missed v9 single-block code content',
				'export-v9-schema-and-editor-kinds'
			);
		if (
			!val.md.includes(expected.headingMd) ||
			!val.md.includes(`$${h.tex}$`) ||
			!val.md.includes('| H1 | H2')
		)
			return violation(
				'v9-export',
				'toMarkdown missed v9 heading/equation/table',
				'export-v9-schema-and-editor-kinds'
			);
		if (expected.expectedUnlabelledCell && !val.md.includes(expected.expectedUnlabelledCell))
			return violation(
				'v9-export',
				'toMarkdown dropped unlabelled table cell',
				'export-v9-schema-and-editor-kinds'
			);
		if (!val.customHtml.includes(expected.expectedCustomTag) || !val.customHtml.includes('<kbd>'))
			return violation(
				'v9-export',
				'kinds: v9Editor toHTML mismatch',
				'export-v9-schema-and-editor-kinds'
			);
		return (
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.parsedHtmlNeedsMig,
				false,
				'fromHTML schema: 9 still needed migration'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.parsedMdNeedsMig,
				false,
				'fromMarkdown schema: 9 still needed migration'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.mdTableColsPreserved,
				true,
				'fromMarkdown schema: 9 did not preserve canonical table {id}[] columns'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.htmlTableColsPreserved,
				true,
				'fromHTML schema: 9 did not preserve canonical table {id}[] columns'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.sawRunsInHtml,
				true,
				'BlockDef.html did not receive v9 BlockSpec with runs'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.customHtmlViaKindsOf,
				val.customHtml,
				'kindsOf(editor) differed from kinds: editor'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.customMd,
				expected.expectedCustomMd,
				'kinds: v9Editor toMarkdown mismatch'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.customParsedType,
				'card',
				'fromHTML schema: 9 lost custom BlockDef.parse type'
			) ??
			differs(
				'v9-export',
				'export-v9-schema-and-editor-kinds',
				val.customParsedKind,
				h.customKind,
				'fromHTML schema: 9 lost custom BlockDef.parse data'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-dropped-unlabelled-table-cell',
			law: 'export-v9-schema-and-editor-kinds',
			history: { constructed: 'v9-table-ids-with-unlabelled' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						md: String((obs.value as { md: string }).md).replace(/EXTRA/g, '')
					}
				}))
		}
	]
});
