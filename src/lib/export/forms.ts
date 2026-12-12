import type { JSONBlock } from '$lib/utils/json.js';
import {
	sanitizeCssColorValue,
	sanitizeLinkHref,
	safeMediaSrc,
	safeWebUrl
} from '$lib/utils/sanitize.js';
import { resolveTableSpans, spanNum } from '$lib/utils/tableSpan.js';
import {
	escapeHtml,
	renderedChildren,
	type AtomForms,
	type BlockForms,
	type ExportKinds,
	type MarkForms,
	type SiblingsHtml
} from './helpers/serializeClipboardFragment.js';
import type { BlockDefinition, MarkDefinition } from './helpers/serializeClipboardFragment.js';
import {
	codeKinds,
	equationKinds,
	imageKinds,
	layoutKinds,
	mediaKinds,
	pageKinds,
	richTextKinds,
	richTextMarks,
	tableKinds,
	tocKinds
} from '$lib/crdt/semantics.js';
import { calloutHtml, iconOf } from './helpers/callouts.js';
import { imageAlignOf, imageAltOf, imageWidthOf, imgData, safeImageSrc } from './helpers/image.js';
import {
	EMBED_PROVIDERS,
	EMBED_SANDBOX,
	claimed,
	embedSourceOf,
	fileNameFor,
	fileNameOf,
	mediaSourceOf,
	type EmbedProvider
} from './helpers/sources.js';
import {
	pageHref,
	pageHtml,
	pageIdOf,
	pageTitleOf,
	type PagePluginOptions
} from './helpers/page.js';
import { expressionOf, parseEquation, sourceMathml } from './helpers/tex.js';

export type { AtomForms, BlockForms, MarkForms };
export type KindForms = {
	blocks?: Record<string, BlockForms>;
	marks?: Record<string, MarkForms>;
	inlineBlocks?: Record<string, AtomForms>;
};

type Data = Record<string, unknown> | undefined;
type Form = Omit<BlockForms, 'presets'>;
type Rows = Record<string, Form>;
type BlockMarkdown = NonNullable<BlockDefinition['markdown']>;

/* @__NO_SIDE_EFFECTS__ */
export const joined = <T extends object = Form>(
	...tables: Record<string, Partial<NoInfer<T>>>[]
): Record<string, T> => {
	const out: Record<string, T> = {};
	for (const t of tables) for (const k in t) out[k] = { ...out[k], ...t[k] } as T;
	return out;
};

export const headingLevel = (l: unknown) =>
	l === 'h1' || l === 'h2' || l === 'h3' ? l : l === undefined ? 'h1' : 'h3';
export const languageOf = (n: unknown) =>
	typeof n === 'string' && /^[\w#+.-]{1,40}$/.test(n) ? n : undefined;
export const HEADING_LEVELS = ['h1', 'h2', 'h3'] as const;
/* @__NO_SIDE_EFFECTS__ */
export const unlisted = (tag: 'li' | 'ul' | 'ol') => ({ tag, attributes: { role: 'none' } });

const wrap = (tag: string, inner: string) => `<${tag}>${inner}</${tag}>`;
const levelOf = (d: Data) => headingLevel(d?.level);
const disclosure = (s: string, c: string) => `<details><summary>${s}</summary>${c}</details>`;
const children = (_: JSONBlock, __: string, c: string) => c;
/* @__NO_SIDE_EFFECTS__ */
const matchSel = (sel: string): ((el: HTMLElement) => boolean) => {
	const m = /^([a-z0-9]*)\[([^\]]+)\]$/.exec(sel);
	if (m) return (el) => (!m[1] || el.localName === m[1]) && el.hasAttribute(m[2]!);
	if (sel.includes('>')) {
		const [p, c] = sel.split('>');
		return (el) => el.localName === c && el.parentElement?.localName === p;
	}
	const tags = sel.split(',');
	return tags.length === 1 ? (el) => el.localName === sel : (el) => tags.includes(el.localName);
};
/* @__NO_SIDE_EFFECTS__ */
const claims = (sel: string, data: (el: HTMLElement) => object | undefined = () => ({})) => {
	const test = matchSel(sel);
	return ((el: HTMLElement) => (test(el) ? data(el) : undefined)) as NonNullable<Form['parse']>;
};

const headingWrite: Form = { html: (b, c, ch) => wrap(levelOf(b.data), c) + ch };
const headingRead: Form = {
	contentElement: levelOf,
	parse: claims('h4,h5,h6', () => ({ level: 'h3' }))
};
const itemWrite: Form = { html: 'li' };
const itemRead: Form = { element: unlisted('li') };
const numberedRead: Form = { element: unlisted('li'), parse: claims('ol>li') };
const todoWrite: Form = {
	html: (b, c, ch) =>
		`<li data-edytor-todo-item="true"><input type="checkbox"${b.data?.checked === true ? ' checked' : ''}>${c}${ch}</li>`,
	plain: (b, c, ch) =>
		[`${b.data?.checked === true ? '[x]' : '[ ]'} ${c}`.trim(), ch].filter(Boolean).join('\n')
};
const toggleRead: Form = { element: 'details' };
const toggleHeadingWrite: Form = {
	html: (b, c, ch) => disclosure(wrap(levelOf(b.data), c), ch)
};
const toggleHeadingRead: Form = {
	element: 'details',
	contentElement: levelOf,
	parse: claims('details', (el) => {
		const t = el.querySelector(':scope > summary > :is(h1, h2, h3, h4, h5, h6)');
		return t ? { level: headingLevel(t.localName) } : undefined;
	})
};
const calloutWrite = (icon: (d: Data) => string): Form => ({
	html: (b, c, ch) => calloutHtml(icon(b.data), c, ch)
});
const calloutRead: Form = {
	parse: claims('[data-edytor-callout]', (el) => ({
		icon: el.getAttribute('data-edytor-callout')!
	}))
};
const quoteWrite: Form = { html: 'blockquote' };
const quoteRead: Form = { contentElement: 'blockquote' };
const dividerWrite: Form = { html: () => '<hr>', plain: () => '---' };
const dividerRead: Form = { element: 'hr' };
const orderedRead: Form = { element: unlisted('ol') };
const unorderedRead: Form = { element: unlisted('ul') };
const orderedWrite: Form = { itemKind: 'numbered-list-item', html: 'ol' };
const unorderedWrite: Form = { itemKind: 'bulleted-list-item', html: 'ul' };

export const richTextForms = (callout: (d: Data) => string): Rows =>
	joined(
		richTextKinds,
		{
			heading: headingRead,
			'bulleted-list-item': itemRead,
			'numbered-list-item': numberedRead,
			toggle: toggleRead,
			'toggle-heading': toggleHeadingRead,
			callout: calloutRead,
			quote: quoteRead,
			divider: dividerRead,
			'ordered-list': orderedRead,
			'unordered-list': unorderedRead,
			'list-item': itemRead
		},
		{
			heading: headingWrite,
			'bulleted-list-item': itemWrite,
			'numbered-list-item': itemWrite,
			'todo-item': todoWrite,
			'toggle-heading': toggleHeadingWrite,
			callout: calloutWrite(callout),
			quote: quoteWrite,
			divider: dividerWrite,
			'ordered-list': orderedWrite,
			'unordered-list': unorderedWrite,
			'list-item': itemWrite
		}
	);

/* @__NO_SIDE_EFFECTS__ */
const styled = (prop: string) => (v: unknown) => {
	const s = sanitizeCssColorValue(v);
	return { style: s ? `${prop}: ${s};` : undefined };
};
const linkAttrs = (m: { href?: unknown; target?: string }) => {
	const href = sanitizeLinkHref(m?.href) ?? undefined;
	return { href, target: href && m.target };
};
const linkRead = (el: HTMLElement) => {
	if (el.localName !== 'a') return undefined;
	const href = sanitizeLinkHref(el.getAttribute('href'));
	if (!href) return undefined;
	const target = el.getAttribute('target');
	return { href, ...(target ? { target } : {}) };
};
const NONE_COLOR =
	/^(initial|inherit|unset|revert|currentcolor|black|windowtext|#000|#000000|rgba?\(0,0,0(,1)?\))$/;
const NONE_BG =
	/^(initial|inherit|unset|revert|currentcolor|transparent|rgba\(\d+,\d+,\d+,0\)|white|#fff|#ffffff|rgba?\(255,255,255(,1)?\))$/;
const colorOf = (v: string | undefined, none: RegExp) =>
	!v || none.test(v.replace(/\s+/g, '').toLowerCase())
		? undefined
		: (sanitizeCssColorValue(v) ?? undefined);
const colorRead = (el: HTMLElement) =>
	el.hasAttribute('style') ? colorOf(el.style.color, NONE_COLOR) : undefined;
const highlightRead = (el: HTMLElement) =>
	el.hasAttribute('style') && el.style.backgroundColor
		? colorOf(el.style.backgroundColor, NONE_BG)
		: el.localName === 'mark'
			? 'yellow'
			: undefined;
/* @__NO_SIDE_EFFECTS__ */
const alias =
	(tags: RegExp, p: 'fontWeight' | 'fontStyle' | 'textDecoration', v: RegExp) =>
	(el: HTMLElement) => {
		const s = el.hasAttribute('style') ? el.style[p] : '';
		return (tags.test(el.localName) && !s) || (s !== '' && v.test(s)) || undefined;
	};
const boldRead = alias(/^b$/, 'fontWeight', /^(bold|[6-9]00)$/);
const italicRead = alias(/^i$/, 'fontStyle', /italic/);
const underlineRead = alias(/^u$/, 'textDecoration', /underline/);
const strikeRead = alias(/^(strike|del)$/, 'textDecoration', /line-through/);

export const richTextMarkForms = {
	bold: { tag: 'strong', parse: boldRead },
	italic: { tag: 'em', parse: italicRead },
	underline: { tag: 'u', parse: underlineRead },
	strike: { tag: 's', parse: strikeRead },
	code: { tag: 'code' },
	link: { ...richTextMarks.link, tag: 'a', attributes: linkAttrs, parse: linkRead },
	superscript: { tag: 'sup' },
	subscript: { tag: 'sub' },
	color: { tag: 'span', attributes: styled('color'), parse: colorRead },
	highlight: { tag: 'span', attributes: styled('background-color'), parse: highlightRead }
} satisfies Record<string, MarkForms & Pick<MarkDefinition, 'edge'>>;

const codeLineWrite: Form = { html: (_, c) => `<pre><code>${c}</code></pre>` };
export const codeForms = (): Rows => ({ code: codeKinds.code, codeLine: codeLineWrite });

const cellHasContent = (c: JSONBlock) =>
	!!c.content?.some((p) => ('type' in p ? true : p.text.length > 0));
const tableHtml = (b: JSONBlock, rows: string) => {
	const d = b.data ?? {};
	const rowBlocks = b.children ?? [];
	const grid = rowBlocks.map((r) => r.children ?? []);
	const g = resolveTableSpans(
		grid,
		(c) => [spanNum(c.data?.colspan), spanNum(c.data?.rowspan)],
		(c) => !cellHasContent(c)
	);
	const rowHtmls = renderedChildren.get(b);
	if (!rowHtmls) return `<table><tbody>${rows}</tbody></table>`;
	const outRows = rowBlocks.map((rowBlock, ri) => {
		const cellHtmls = renderedChildren.get(rowBlock);
		const trOpen = rowHtmls[ri]?.match(/^<tr\b[^>]*>/)?.[0] ?? '<tr>';
		const cells: string[] = [];
		(rowBlock.children ?? []).forEach((cell, ci) => {
			if (g.covered.has(cell)) return;
			const sp = g.spans.get(cell);
			const isTh = (d.headerRow === true && ri === 0) || (d.headerColumn === true && ci === 0);
			const attrs =
				(sp && sp.cs > 1 ? ` colspan="${sp.cs}"` : '') +
				(sp && sp.rs > 1 ? ` rowspan="${sp.rs}"` : '');
			const raw = cellHtmls?.[ci] ?? '<td></td>';
			if (!isTh && !attrs) {
				cells.push(raw);
				return;
			}
			const t = isTh ? 'th' : 'td';
			cells.push(
				raw.replace(/^<t[dh]\b([^>]*)>/, `<${t}$1${attrs}>`).replace(/<\/t[dh]>$/, `</${t}>`)
			);
		});
		return `${trOpen}${cells.join('')}</tr>`;
	});
	return `<table><tbody>${outRows.join('')}</tbody></table>`;
};
const cellsOf = (r: Element | null | undefined) =>
	[...(r?.children ?? [])].filter((c) => /^t[dh]$/.test(c.localName));
const htmlSpan = (c: Element, attr: string) => {
	const n = parseInt(c.getAttribute(attr) ?? '', 10);
	return n > 1 ? Math.min(1000, n) | 0 : 1;
};
const spanBudget = new WeakMap<object, number>();
const parseTable = (t: HTMLElement) => {
	const rows = [...t.querySelectorAll('tr')].filter((tr) => tr.closest('table') === t);
	const R = rows.length,
		docKey = t.ownerDocument ?? t,
		rem = spanBudget.get(docKey) ?? 10_000,
		hasSpan = rows.some((tr) =>
			cellsOf(tr).some((c) => htmlSpan(c, 'colspan') > 1 || htmlSpan(c, 'rowspan') > 1)
		),
		cap = R ? Math.floor(rem / R) : 0,
		maxC = hasSpan && cap >= 2 ? Math.min(1000, cap) : 0;
	const th = (c: Element | undefined) => c?.localName === 'th';
	const col0Th: boolean[] = [];
	let w = 1,
		lit = 0;
	if (maxC >= 2) {
		const occ: boolean[][] = Array.from({ length: R }, () => []);
		rows.forEach((tr, ri) => {
			const r = occ[ri]!,
				cells = cellsOf(tr);
			lit += cells.length;
			let ci = 0;
			cells.forEach((c, k) => {
				while (r[ci]) ci++;
				const lim = maxC - ci - (cells.length - 1 - k),
					cs = lim >= 2 ? Math.min(htmlSpan(c, 'colspan'), lim) : 1,
					rs = lim >= 1 && ci < maxC ? Math.min(htmlSpan(c, 'rowspan'), R - ri) : 1;
				for (let dr = 0; dr < rs; dr++) {
					if (ci === 0 && th(c)) col0Th[ri + dr] = true;
					for (let dc = 0; dc < cs; dc++) occ[ri + dr]![ci + dc] = true;
				}
				ci += cs;
			});
			if (r.length > w) w = r.length;
		});
		spanBudget.set(docKey, Math.max(0, rem - (R * w <= rem ? R * w : lit)));
	} else {
		rows.forEach((tr, ri) => {
			const cs = cellsOf(tr);
			lit += cs.length;
			if (th(cs[0])) col0Th[ri] = true;
			if (cs.length > w) w = cs.length;
		});
		spanBudget.set(docKey, Math.max(0, rem - lit));
	}
	const headerRow = rows.length > 1 && cellsOf(rows[0]).every(th);
	const headerColumn =
		rows.length > 0 &&
		rows.slice(headerRow ? 1 : 0).every((_, idx) => !!col0Th[idx + (headerRow ? 1 : 0)]);
	return {
		columns: Array.from({ length: w }, (_, i) => ({ id: `c${i + 1}` })),
		...(headerRow && { headerRow: true }),
		...(headerColumn && !headerRow && { headerColumn: true })
	};
};
const parseCell = (c: HTMLElement) => {
	const cs = htmlSpan(c, 'colspan'),
		rs = htmlSpan(c, 'rowspan');
	return {
		column: `c${Math.max(0, cellsOf(c.parentElement).indexOf(c)) + 1}`,
		...(cs > 1 ? { colspan: cs } : {}),
		...(rs > 1 ? { rowspan: rs } : {})
	};
};
const tableWrite: Form = { html: (b, _, r) => tableHtml(b, r), plain: children };
const tableRead: Form = { parse: claims('table', parseTable) };
const rowWrite: Form = {
	html: (_, __, c) => wrap('tr', c),
	plain: (_, __, c) => c.split('\n').join('\t')
};
const rowRead: Form = { parse: claims('tr') };
const cellWrite: Form = { html: (_, c) => wrap('td', c), plain: (_, c) => c.replace(/\n/g, ' ') };
const cellRead: Form = { parse: claims('td,th', parseCell) };
export const tableForms = (): Rows =>
	joined(
		tableKinds,
		{ table: tableWrite, tableRow: rowWrite, tableCell: cellWrite },
		{ table: tableRead, tableRow: rowRead, tableCell: cellRead }
	);

const figure = (m: string, c: string, mark = '') =>
	`<figure${mark}>${m}<figcaption>${c}</figcaption></figure>`;
const anchor = (href: string | null | undefined, text: string | null | undefined) =>
	href ? `<a href="${escapeHtml(href)}">${escapeHtml(text ?? '')}</a>` : '';

const imageWrite: Form = {
	html: (b, c) => {
		const src = safeImageSrc(b.data?.src);
		const w = imageWidthOf(b.data);
		const a = imageAlignOf(b.data);
		const img = src
			? `<img src="${escapeHtml(src)}" alt="${escapeHtml(imageAltOf(b.data))}"${w ? ` width="${Math.round(w)}"` : ''}>`
			: '';
		return figure(img, c, a === 'center' ? '' : ` data-align="${a}"`);
	}
};
const imageRead: Form = {
	parse: (el) => {
		if (el.localName === 'img') return imgData(el) ?? undefined;
		const d = el.localName === 'figure' && imgData(el.querySelector('img'));
		const a = d && el.getAttribute('data-align');
		return d ? (a === 'left' || a === 'right' ? { ...d, align: a } : d) : undefined;
	}
};
export const imageForms = (): Rows => ({
	image: { ...imageKinds.image, ...imageWrite, ...imageRead }
});

export const capped = (v: unknown, max: number) =>
	typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
const srcPlain = (s: string | null, c: string) => [s, c].filter(Boolean).join('\n');
const webPlain = (b: JSONBlock, c: string) => srcPlain(safeWebUrl(b.data?.url), c);

const embedWrite = (ps: readonly EmbedProvider[]): Form => ({
	html: (b, c) => {
		const p = embedSourceOf(b.data?.url, ps);
		const u = safeWebUrl(b.data?.url);
		return figure(
			p
				? `<iframe src="${escapeHtml(p.src)}" title="${escapeHtml(p.provider.name)}" sandbox="${EMBED_SANDBOX}" allowfullscreen></iframe>`
				: anchor(u, u),
			c
		);
	},
	plain: webPlain
});
const embedRead = (ps: readonly EmbedProvider[]): Form => ({
	parse: (el) => {
		const s = claimed(el, 'iframe')?.getAttribute('src');
		const u = embedSourceOf(s, ps) && safeWebUrl(s);
		return u ? { url: u } : undefined;
	}
});
const bookmarkWrite: Form = {
	html: (b, c) => {
		const u = safeWebUrl(b.data?.url);
		return figure(anchor(u, capped(b.data?.title, 300) ?? u), c, ' data-edytor-bookmark');
	},
	plain: webPlain
};
const figLink = (el: HTMLElement) => {
	const a = el.querySelector('a[href]');
	return [a?.getAttribute('href'), a?.textContent] as const;
};
const bookmarkRead: Form = {
	parse: claims('figure[data-edytor-bookmark]', (el) => {
		const [href, raw] = figLink(el);
		const u = safeWebUrl(href);
		const t = capped(raw, 300);
		return u ? { url: u, ...(t && t !== u ? { title: t } : {}) } : undefined;
	})
};
const fileWrite: Form = {
	html: (b, c) => {
		const s = safeMediaSrc(b.data?.src);
		return figure(anchor(s, fileNameFor(b.data, s)), c, ' data-edytor-file');
	},
	plain: (b, c) => srcPlain(safeMediaSrc(b.data?.src), c)
};
const fileRead: Form = {
	parse: claims('figure[data-edytor-file]', (el) => {
		const [href, raw] = figLink(el);
		const s = safeMediaSrc(href);
		const name = raw?.trim().slice(0, 300);
		return s ? { src: s, name: name || fileNameOf(s) } : undefined;
	})
};
const sourceWrite = (k: string): Form => ({
	html: (b, c) => {
		const s = safeMediaSrc(b.data?.src);
		return figure(s ? `<${k} src="${escapeHtml(s)}" controls></${k}>` : '', c);
	}
});
const sourceRead = (k: string): Form => ({
	parse: (el) => {
		const s = mediaSourceOf(claimed(el, k));
		return s ? { src: s } : undefined;
	}
});
export const mediaForms = (ps: readonly EmbedProvider[] = EMBED_PROVIDERS): Rows =>
	joined(
		mediaKinds,
		{
			embed: embedWrite(ps),
			bookmark: bookmarkWrite,
			file: fileWrite,
			video: sourceWrite('video'),
			audio: sourceWrite('audio')
		},
		{
			embed: embedRead(ps),
			bookmark: bookmarkRead,
			file: fileRead,
			video: sourceRead('video'),
			audio: sourceRead('audio')
		}
	);

const pageWrite = (o: PagePluginOptions = {}, u = 'Untitled'): Form => ({
	html: (b) => pageHtml(b.data, o, u),
	plain: (b) => pageTitleOf(b.data?.title) ?? u
});
const pageRead: Form = {
	parse: claims('p[data-edytor-page]', (el) => {
		const pageId = pageIdOf(el.getAttribute('data-edytor-page'));
		const title = pageTitleOf(el.textContent);
		return pageId ? { pageId, ...(title && { title }) } : undefined;
	})
};
export const pageForms = (o: PagePluginOptions = {}, u = 'Untitled'): Rows => ({
	page: { ...pageKinds.page, ...pageWrite(o, u), ...pageRead }
});

const tocWrite: Form = { html: () => '<nav data-edytor-toc></nav>', plain: () => '' };
const tocRead: Form = { parse: claims('nav[data-edytor-toc]') };
export const tocForms = (): Rows => ({ toc: { ...tocKinds.toc, ...tocWrite, ...tocRead } });

export type MathML = (tex: string, display: boolean) => string;
const equationWrite = (m: MathML): Form => ({
	html: (b) => `<div data-edytor-equation>${m(expressionOf(b.data), true)}</div>`,
	plain: (b) => expressionOf(b.data)
});
const equationRead: Form = { parse: (el) => parseEquation(el, true) };
const inlineEqWrite = (m: MathML): AtomForms => ({
	plain: expressionOf,
	html: (d) => m(expressionOf(d), false)
});
const inlineEqRead: AtomForms = { parse: (el) => parseEquation(el, false) };
export const equationForms = (m: MathML = sourceMathml) => ({
	blocks: { equation: { ...equationKinds.equation, ...equationWrite(m), ...equationRead } },
	inlineBlocks: { inlineEquation: { ...inlineEqWrite(m), ...inlineEqRead } }
});

export const weightOf = (d: Data) => {
	const w = d?.width;
	return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 1;
};
const colsWrite: Form = {
	html: (_, __, i) => `<div data-edytor-columns>${i}</div>`,
	plain: children
};
const colsRead: Form = { parse: claims('[data-edytor-columns]') };
const colWrite: Form = {
	html: (b, _, i) => `<div data-edytor-column data-width="${weightOf(b.data)}">${i}</div>`,
	plain: children
};
const colRead: Form = {
	parse: claims('[data-edytor-column]', (el) => {
		const w = Number(el.getAttribute('data-width'));
		return Number.isFinite(w) && w > 0 ? { width: w } : {};
	})
};
export const columnsForms = (): Rows => ({
	columns: { ...layoutKinds.columns, ...colsWrite, ...colsRead },
	column: { ...layoutKinds.column, ...colWrite, ...colRead }
});

const field = (d: unknown, k: string) => {
	const v = (d as Data)?.[k];
	return typeof v === 'string' ? v : '';
};
const mentionWrite = (kind: string, char: string): AtomForms => ({
	plain: (d) => char + field(d, 'label'),
	html: (d) => {
		const id = (d as Data)?.id;
		return `<span data-edytor-mention="${escapeHtml(kind)}"${typeof id === 'string' ? ` data-mention-id="${escapeHtml(id)}"` : ''}>${escapeHtml(char + field(d, 'label'))}</span>`;
	}
});
const mentionRead = (kind: string, char: string): AtomForms => ({
	parse: (el: HTMLElement) => {
		const own = el.getAttribute('data-edytor-mention');
		if (own === null || (own || 'mention') !== kind) return undefined;
		const t = el.textContent ?? '';
		return {
			id: el.getAttribute('data-mention-id') ?? '',
			label: t.startsWith(char) ? t.slice(char.length) : t
		};
	}
});
export const mentionForms = (kind = 'mention', char = '@'): AtomForms => ({
	...mentionWrite(kind, char),
	...mentionRead(kind, char)
});
export const pageLinkForms = (): AtomForms => ({ plain: (d) => field(d, 'title') });

const textOf = (b: JSONBlock) => (b.content ?? []).map((p) => ('text' in p ? p.text : '')).join('');
const linesOf = (b: JSONBlock) => (b.children ?? []).map(textOf).join('\n');

export const htmlExtras = (): Rows => ({
	code: {
		html: (b) => {
			const l = languageOf(b.data?.language);
			const n = l ? escapeHtml(l) : '';
			return `<pre${n && ` data-language="${n}"`}><code${n && ` class="language-${n}"`}>${escapeHtml(linesOf(b))}</code></pre>`;
		},
		plain: linesOf
	},
	toggle: { html: (_, c, ch) => disclosure(c, ch) }
});
export const parseExtras = (): Rows => ({
	code: {
		parse: claims('pre', (el) => {
			const c = [...el.children].find((x) => x.localName === 'code');
			const l = languageOf(
				[el, c]
					.map(
						(a) =>
							a?.getAttribute('data-language') ??
							/(?:^|\s)(?:language|lang)-([\w#+.-]+)/.exec(a?.getAttribute('class') ?? '')?.[1]
					)
					.find(Boolean)
			);
			return l ? { language: l } : {};
		})
	},
	'todo-item': {
		parse: claims('li', (el) => {
			const box = [...el.children].find(
				(x) => x.localName === 'input' && x.getAttribute('type') === 'checkbox'
			);
			return box ? { checked: box.hasAttribute('checked') } : undefined;
		})
	}
});

export const bundledWrite = () => ({
	blocks: {
		heading: headingWrite,
		'bulleted-list-item': itemWrite,
		'numbered-list-item': itemWrite,
		'todo-item': todoWrite,
		'toggle-heading': toggleHeadingWrite,
		callout: calloutWrite(iconOf),
		quote: quoteWrite,
		divider: dividerWrite,
		'ordered-list': orderedWrite,
		'unordered-list': unorderedWrite,
		'list-item': itemWrite,
		codeLine: codeLineWrite,
		table: tableWrite,
		tableRow: rowWrite,
		tableCell: cellWrite,
		image: imageWrite,
		embed: embedWrite(EMBED_PROVIDERS),
		bookmark: bookmarkWrite,
		file: fileWrite,
		video: sourceWrite('video'),
		audio: sourceWrite('audio'),
		page: pageWrite(),
		toc: tocWrite,
		equation: equationWrite(sourceMathml),
		columns: colsWrite,
		column: colWrite,
		...htmlExtras()
	} as Rows,
	marks: {
		bold: { tag: 'strong' },
		italic: { tag: 'em' },
		underline: { tag: 'u' },
		strike: { tag: 's' },
		code: { tag: 'code' },
		link: { tag: 'a', attributes: linkAttrs },
		superscript: { tag: 'sup' },
		subscript: { tag: 'sub' },
		color: { tag: 'span', attributes: styled('color') },
		highlight: { tag: 'span', attributes: styled('background-color') }
	} as Record<string, MarkForms>,
	inlineBlocks: {
		mention: mentionWrite('mention', '@'),
		pageLink: pageLinkForms(),
		inlineEquation: inlineEqWrite(sourceMathml)
	}
});

export const bundledRead = () => {
	const lv = { presets: HEADING_LEVELS.map((level) => ({ data: { level } })) };
	const one = { presets: [{}] };
	return {
		blocks: {
			paragraph: {},
			heading: { ...headingRead, ...lv },
			'bulleted-list-item': { ...itemRead, ...one },
			'numbered-list-item': { ...numberedRead, ...one },
			'todo-item': { presets: [{ data: { checked: false } }] },
			toggle: { ...toggleRead, ...one },
			'toggle-heading': { ...toggleHeadingRead, ...lv },
			callout: { ...calloutRead, ...one },
			quote: { ...quoteRead, ...one },
			divider: { ...richTextKinds.divider, ...dividerRead, ...one },
			'ordered-list': { ...richTextKinds['ordered-list'], ...orderedRead },
			'unordered-list': { ...richTextKinds['unordered-list'], ...unorderedRead },
			'list-item': itemRead,
			code: codeKinds.code,
			codeLine: {},
			table: { ...tableKinds.table, ...tableRead },
			tableRow: { ...tableKinds.tableRow, ...rowRead },
			tableCell: { ...tableKinds.tableCell, ...cellRead },
			image: { ...imageKinds.image, ...imageRead },
			embed: { ...mediaKinds.embed, ...embedRead(EMBED_PROVIDERS) },
			bookmark: { ...mediaKinds.bookmark, ...bookmarkRead },
			file: { ...mediaKinds.file, ...fileRead },
			video: { ...mediaKinds.video, ...sourceRead('video') },
			audio: { ...mediaKinds.audio, ...sourceRead('audio') },
			page: { ...pageKinds.page, ...pageRead },
			toc: { ...tocKinds.toc, ...tocRead },
			equation: { ...equationKinds.equation, ...equationRead },
			columns: { ...layoutKinds.columns, ...colsRead },
			column: { ...layoutKinds.column, ...colRead }
		} satisfies Record<string, BlockForms>,
		marks: {
			bold: { tag: 'strong', parse: boldRead },
			italic: { tag: 'em', parse: italicRead },
			underline: { tag: 'u', parse: underlineRead },
			strike: { tag: 's', parse: strikeRead },
			code: { tag: 'code' },
			link: { parse: linkRead },
			superscript: { tag: 'sup' },
			subscript: { tag: 'sub' },
			color: { parse: colorRead },
			highlight: { parse: highlightRead }
		} as Record<string, MarkForms>,
		inlineBlocks: { mention: mentionRead('mention', '@'), inlineEquation: inlineEqRead }
	};
};

export const listSiblings =
	(kinds: ExportKinds): SiblingsHtml =>
	(blocks, html, parent) => {
		let out = '';
		let open: string | null = null;
		blocks.forEach((b, i) => {
			let list: string | null = null;
			if (parent !== 'ul' && parent !== 'ol' && /^<li[\s>]/.test(html[i]!)) {
				list = 'ul';
				for (const [, k] of kinds.blocks)
					if (k.itemKind === b.type && (k.html === 'ol' || k.html === 'ul')) list = k.html;
			}
			if (open && open !== list) out += `</${open}>`;
			if (list && open !== list) out += `<${list}>`;
			open = list;
			out += html[i];
		});
		return open ? `${out}</${open}>` : out;
	};

const dest = (h: string) => (/[\s()<>]/.test(h) ? `<${h.replace(/>/g, '%3E')}>` : h);
const lbl = (t: string) => t.replace(/[\\[\]]/g, (c) => `\\${c}`);
const lnk = (t: string, h: string | null | undefined) => (h ? `[${lbl(t || h)}](${dest(h)})` : '');
const apart = (...ps: string[]) => ps.filter(Boolean).join('\n\n');
const quoted = (t: string) => t.replace(/^(.?)/gm, (_, c: string) => (c ? `> ${c}` : '>'));
const item =
	(mk: (b: JSONBlock, i: number) => string): BlockMarkdown =>
	(b, c, ch, { index, indent }) => {
		const o = mk(b, index);
		return o + c + (ch && `\n${indent(ch, ' '.repeat(o.length))}`);
	};
const details = (s: string, c: string) =>
	`<details>\n<summary>${s}</summary>\n\n${c && `${c}\n\n`}</details>`;
const linkLine =
	(read: (d: Data) => [string, string | null]): BlockMarkdown =>
	(b, cap, ch) => {
		const [t, h] = read(b.data);
		return apart(lnk(t, h), cap, ch);
	};

const mdForms = (): Record<string, BlockMarkdown> => {
	const media = linkLine((d) => {
		const s = safeMediaSrc(d?.src);
		return [s ?? '', s];
	});
	return {
		heading: (b, c, ch) => apart(`${'#'.repeat(Number(levelOf(b.data).slice(1)))} ${c}`, ch),
		'bulleted-list-item': item(() => '- '),
		'numbered-list-item': item((_, i) => `${i}. `),
		'todo-item': item((b) => `- [${b.data?.checked === true ? 'x' : ' '}] `),
		'list-item': item(() => '- '),
		toggle: (_, c, ch) => details(c, ch),
		'toggle-heading': (b, c, ch) => details(wrap(levelOf(b.data), c), ch),
		callout: (b, c, ch) =>
			quoted(
				['[!NOTE]', [iconOf(b.data), c].filter(Boolean).join(' '), ...(ch ? ['', ch] : [])].join(
					'\n'
				)
			),
		quote: (_, c, ch) => quoted(apart(c, ch)),
		divider: () => '---',
		'ordered-list': (_, __, ch) => {
			let n = 0;
			return ch.replace(/^- /gm, () => `${++n}. `);
		},
		'unordered-list': children,
		code: (b) => {
			const ls = linesOf(b);
			const f = '`'.repeat(
				Math.max(3, ...[...ls.matchAll(/^\s*(`{3,})/gm)].map((m) => m[1]!.length + 1))
			);
			return `${f}${languageOf(b.data?.language) ?? ''}\n${ls}${ls && '\n'}${f}`;
		},
		codeLine: textOf,
		table: (b, _, __, { inline }) => {
			const listed = b.data?.columns;
			const rawCols = Array.isArray(listed) ? listed : [];
			const allHaveId =
				rawCols.length > 0 &&
				rawCols.every(
					(c) =>
						c !== null &&
						typeof c === 'object' &&
						typeof (c as { id?: unknown }).id === 'string' &&
						(c as { id: string }).id.length > 0
				);
			const cols = allHaveId ? [...new Set((rawCols as { id: string }[]).map((c) => c.id))] : [];
			const rows = (b.children ?? []).map((r) => {
				const cs = r.children ?? [];
				let ordered: (JSONBlock['content'] | undefined)[];
				if (cols.length) {
					const used = new Set<JSONBlock>();
					ordered = cols.map((id) => {
						const match = cs.find((x) => !used.has(x) && x.data?.column === id);
						if (match) used.add(match);
						return match?.content;
					});
					for (const x of cs) {
						if (!used.has(x)) ordered.push(x.content);
					}
				} else {
					ordered = cs.map((x) => x.content);
				}
				return ordered.map((c) =>
					inline(c ?? [])
						.replace(/\|/g, '\\|')
						.replace(/\\\n/g, '<br>')
				);
			});
			if (!rows.length) return '';
			const w = Math.max(1, ...rows.map((r) => r.length));
			const line = (r: string[]) =>
				`| ${Array.from({ length: w }, (_, i) => r[i] ?? '').join(' | ')} |`;
			return [line(rows[0]!), line(Array(w).fill('---')), ...rows.slice(1).map(line)].join('\n');
		},
		tableCell: (_, c) => c,
		image: (b, cap, ch) => {
			const s = safeImageSrc(b.data?.src);
			const t = cap && ` "${cap.replace(/"/g, '\\"')}"`;
			return s ? apart(`![${lbl(imageAltOf(b.data))}](${dest(s)}${t})`, ch) : apart(cap, ch);
		},
		embed: linkLine((d) => {
			const u = safeWebUrl(d?.url);
			return [u ?? '', u];
		}),
		bookmark: linkLine((d) => {
			const u = safeWebUrl(d?.url);
			return [capped(d?.title, 300) ?? u ?? '', u];
		}),
		file: linkLine((d) => {
			const s = safeMediaSrc(d?.src);
			return [fileNameFor(d, s), s];
		}),
		video: media,
		audio: media,
		page: (b) => {
			const t = pageTitleOf(b.data?.title) ?? 'Untitled';
			return lnk(t, pageHref({}, pageIdOf(b.data?.pageId))) || lbl(t);
		},
		toc: () => '',
		equation: (b) => `$$\n${expressionOf(b.data)}\n$$`,
		columns: children,
		column: children
	};
};

const markMd = (): Record<string, NonNullable<MarkDefinition['markdown']>> => ({
	bold: ['**', '**'],
	italic: ['*', '*'],
	strike: ['~~', '~~'],
	code: ['`', '`'],
	link: (v: { href?: unknown }) => {
		const h = sanitizeLinkHref(v?.href);
		return h ? (['[', `](${dest(h)})`] as const) : undefined;
	}
});

const rowsOf = <T>(fs: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(fs).map(([k, markdown]) => [k, { markdown }])) as Record<
		string,
		T
	>;

export const markdownExtras = () => ({
	blocks: rowsOf<BlockForms>(mdForms()),
	marks: rowsOf<MarkForms>(markMd()),
	inlineBlocks: rowsOf<AtomForms>({ inlineEquation: (d: unknown) => `$${expressionOf(d)}$` })
});

export const bundledMarkdown = () => {
	const f = markdownExtras();
	return {
		...f,
		inlineBlocks: {
			mention: { plain: mentionWrite('mention', '@').plain },
			pageLink: pageLinkForms(),
			...f.inlineBlocks
		}
	};
};
