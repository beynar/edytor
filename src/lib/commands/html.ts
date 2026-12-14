import {
	lowerCase,
	stringify,
	hasKeys,
	nextId,
	normalizeRuns,
	sliceRuns,
	str
} from '../core/local.js';
import type { BlockDef, BlockRecord, BlockSpec, ContentRun, Marks } from '../core/types.js';
import { clamp } from '../utils/dom.js';
import { escHtml, flattenRuns, isObj, SAFE_HREF } from './clipboard.js';

const { max, min } = Math;
const SAFE_IMG = /^(?:https?:|blob:|\/(?!\/)|data:image\/(?!svg)[a-z0-9.+-]+[;,])/i;
const BG = 'background-color';
const ATOM = 'data-edytor-atom-';
const DL = 'data-language';
const LIST = 'data-edytor-list';
const CHK = 'data-checked';
const BLOCK_TAG_RE = /^(?:p|div|h[1-6]|li|blockquote|pre)$/;
export const MARK_TAGS =
	'code:code bold:strong italic:em strike:s underline:u superscript:sup subscript:sub'
		.split(' ')
		.map((s) => s.split(':') as [string, string]);
const TAG_TO_MARK: Record<string, string> = {
	...Object.fromEntries(MARK_TAGS.slice(1).map(([m, t]) => [t, m])),
	i: 'italic',
	del: 'strike',
	strike: 'strike'
};
const elHtml = (t: string, inner: string, attrs = '') => `<${t}${attrs}>${inner}</${t}>`;
const at = (k: string, v: string) => ` ${k}="${escHtml(v)}"`;

/** Sanitize a CSS color value or palette token, blocking CSS injection payloads. */
export const safeCssColor = (value: unknown): string | null => {
	const t = str(value).trim();
	return t && t.length <= 128 && !/[;{}<>\\'"`]|(?:url|expression)\s*\(|\/\*|\*\//i.test(t)
		? t
		: null;
};

export const sliceRichToHtmlPlain = (b: BlockRecord, from: number, to: number) => {
	let plain = '';
	let html = '';
	for (const r of sliceRuns(b.runs, from, to)) {
		if ('atom' in r) {
			const d = r.data ?? {};
			const label =
				r.type === 'mention'
					? `@${d.label ?? d.id ?? ''}`
					: r.type === 'equation'
						? typeof d.tex === 'string'
							? `$${d.tex}$`
							: ''
						: `${d.title ?? d.label ?? ''}`;
			plain += label;
			html += elHtml(
				'span',
				escHtml(label),
				at(`${ATOM}type`, r.type) + at(`${ATOM}data`, stringify(d))
			);
		} else {
			plain += r.text;
			let f = escHtml(r.text);
			const m = r.marks;
			if (m) {
				for (const [k, t] of MARK_TAGS) if (m[k]) f = elHtml(t, f);
				if (m.highlight)
					f = elHtml(
						'mark',
						f,
						typeof m.highlight === 'string' ? at('style', `background:${m.highlight}`) : ''
					);
				const fg = str(m.textColor) || str(m.color);
				const bg = str(m.backgroundColor);
				const st = `${fg ? `color:${fg}${bg ? ';' : ''}` : ''}${bg ? `${BG}:${bg}` : ''}`;
				if (st) f = elHtml('span', f, at('style', st));
				const href = str(m.link);
				if (SAFE_HREF.test(href)) f = elHtml('a', f, at('href', href));
			}
			html += f;
		}
	}
	return { plain, html };
};

export const wrapRichHtml = (
	b: BlockRecord,
	inner: string,
	blocks?: ReadonlyMap<string, BlockDef>
): string => {
	const { type: t, data: d } = b;
	const h = blocks?.get(t)?.html;
	if (h !== undefined)
		return typeof h === 'function'
			? h(b, inner, '')
			: elHtml(/^[a-z][a-z0-9-]*$/i.test(h) ? h : 'p', inner);
	return t === 'divider'
		? '<hr>'
		: t === 'heading'
			? elHtml(`h${clamp(+d.level! || 1, 1, 3)}`, inner)
			: t === 'quote'
				? elHtml('blockquote', inner)
				: t === 'code'
					? elHtml('pre', elHtml('code', inner), at(DL, str(d.language)))
					: /^(?:bullet|ordered|todo)$/.test(t)
						? elHtml('li', inner, at(LIST, t) + (t === 'todo' ? at(CHK, `${!!d.checked}`) : ''))
						: elHtml('p', inner);
};

/** Parse pasted HTML into simple BlockSpecs with inline marks and inline atoms. */
export const parseHtmlToBlocks = (
	html: string,
	defaultType = 'paragraph',
	blocks?: ReadonlyMap<string, BlockDef>
): BlockSpec[] => {
	if (typeof DOMParser === 'undefined') return [];
	const ga = (e: Element, k: string) => e.getAttribute(k) ?? '';
	const tn = (e: Node | null) => (e as Element | null)?.localName ?? '';
	const isApp = (e: Element) => e.classList?.contains('Apple-interchange-newline');
	const parsers = blocks ? [...blocks].filter(([, d]) => d.parse) : [];

	const parse = (root: Node, dt = defaultType): BlockSpec[] => {
		const out: BlockSpec[] = [];
		let cur: ContentRun[] = [];
		const pushText = (text: string, marks?: Marks) =>
			cur.push(hasKeys(marks) ? { text, marks: { ...marks } } : { text });
		const add = (type: string, data?: Record<string, unknown>, extra?: Partial<BlockSpec>) =>
			void out.push({ type, ...(hasKeys(data) && { data }), ...extra });
		const flush = (type = dt, data?: Record<string, unknown>, forceEmpty = false) => {
			const runs = normalizeRuns(cur);
			cur = [];
			if (runs.length || forceEmpty) add(type, data, { runs });
		};
		const walkKids = (n: Node, marks: Marks, pre?: boolean) => {
			for (const c of n.childNodes) walk(c, marks, pre);
		};
		const walk = (
			node: Node,
			marks: Marks,
			pre = false,
			inherit?: readonly [string, Record<string, unknown> | undefined]
		) => {
			const nt = node.nodeType;
			if (nt === 3) {
				const text = node.textContent ?? '';
				if (
					text &&
					(pre ||
						/\S/.test(text) ||
						!/[\r\n]/.test(text) ||
						(cur.length && !/^(?:body|ul|ol|div|blockquote)$/.test(tn(node.parentElement))))
				)
					pushText(text, marks);
				return;
			}
			if (nt !== 1) return;
			const el = node as Element;
			const tag = el.localName;
			if (/^(?:script|style|meta|svg|iframe|object|embed|template|noscript|title|head)$/.test(tag))
				return;
			const atomType = ga(el, `${ATOM}type`);
			if (atomType) {
				let data: Record<string, unknown> = {};
				try {
					const p = JSON.parse(ga(el, `${ATOM}data`));
					if (isObj(p)) data = p;
				} catch {
					/* ignore */
				}
				return void cur.push({ atom: true, id: nextId('a'), type: atomType, data });
			}
			for (const [type, def] of parsers) {
				let parsed: unknown;
				try {
					parsed = def.parse!(el as HTMLElement);
				} catch {
					continue;
				}
				if (!isObj(parsed)) continue;
				flush();
				const role = def.role;
				if (role?.void) return add(type, parsed);
				const kids = parse(el, def.defaultChild ?? dt),
					list = role?.container ? kids : normalizeRuns(flattenRuns({ type, children: kids })),
					body = list.length ? { [role?.container ? 'children' : 'runs']: list } : undefined;
				if (hasKeys(parsed) || body) add(type, parsed, body);
				return;
			}
			if (tag === 'hr') return (flush(), add('divider'));
			if (tag === 'img') {
				const src = ga(el, 'src').trim(),
					alt = ga(el, 'alt');
				if (SAFE_IMG.test(src)) (flush(), add('image', alt ? { src, alt } : { src }));
				return;
			}
			if (tag === 'br') {
				if (isApp(el)) return;
				for (let s = el.nextSibling; s; s = s.nextSibling) {
					if (s.nodeType === 3 && /\S/.test(s.textContent ?? '')) return void pushText('\n');
					if (s.nodeType === 1 && !isApp(s as Element)) {
						const st = tn(s);
						return !cur.length && (BLOCK_TAG_RE.test(st) || /^(?:ul|ol|table|hr)$/.test(st))
							? flush(dt, undefined, true)
							: void pushText('\n');
					}
				}
				if (pre) pushText('\n');
				else if (/^(?:|body|div)$/.test(tn(el.parentElement))) flush();
				return;
			}
			if (tag === 'table') {
				flush();
				const trCells = [...el.querySelectorAll('tr')]
					.filter((tr) => tr.closest('table') === el)
					.map((tr) => [...tr.children].filter((c) => /^t[dh]$/.test(tn(c))));
				spanLeft += trCells.reduce((n, r) => n + r.length, 0);
				const R = trCells.length,
					span = (c: Element, k: string) => {
						const n = parseInt(ga(c, `${k}span`), 10);
						return n > 1 ? min(1e3, n) : 1;
					},
					rawMax = max(0, ...trCells.map((cs) => cs.length)),
					cap = R ? (spanLeft / R) | 0 : 0,
					maxC = cap >= 2 ? min(1e3, cap) : 0,
					grid: ([Element, number, number] | null)[][] = trCells.map(() => []);
				let cols = 0;
				trCells.forEach((cells, ri) => {
					const row = grid[ri]!;
					let ci = 0;
					cells.forEach((c, k) => {
						while (row[ci] !== undefined) ci++;
						const rawRs = ci < maxC ? min(span(c, 'row'), R - ri) : 1,
							rest = max(cells.length - 1 - k, rawRs > 1 ? rawMax - ci : 0),
							lim = maxC - ci - rest,
							cs = lim >= 2 ? min(span(c, 'col'), lim) : 1,
							rs = lim >= 1 ? rawRs : 1;
						for (let dr = 0; dr < rs; dr++)
							for (let dc = 0; dc < cs; dc++)
								grid[ri + dr]![ci + dc] = dr || dc ? null : [c, cs, rs];
						ci += cs;
					});
					cols = max(cols, row.length);
				});
				const rows = grid.filter((r) => r.length),
					rn = rows.length,
					full = rn * cols,
					padRow = full <= spanLeft;
				spanLeft -= padRow ? full : rows.reduce((s, r) => s + r.length, 0);
				if (rn) {
					const fc = trCells[0]!,
						hdr =
							!!el.querySelector(':scope>thead tr') ||
							(!!fc.length && fc.every((c) => tn(c) === 'th'));
					add('table', hdr ? { headerRow: true } : undefined, {
						children: rows.map((row, ri) => ({
							type: 'tableRow',
							children: Array.from({ length: padRow ? cols : row.length }, (_, ci) => {
								const cell = row[ci],
									runs = cell ? flattenRuns({ type: '', children: parse(cell[0]) }) : [],
									cs = cell ? cell[1] : 1,
									rs = cell ? min(cell[2], rn - ri) : 1,
									data: Record<string, number> = {};
								if (cs > 1) data.colspan = cs;
								if (rs > 1) data.rowspan = rs;
								return {
									type: 'tableCell',
									...(hasKeys(data) && { data }),
									...(runs.length && { runs })
								};
							})
						}))
					});
				}
				return;
			}
			if (tag === 'ul' || tag === 'ol') return (flush(), walkKids(el, marks), flush());
			if (BLOCK_TAG_RE.test(tag)) {
				flush();
				const isPre = tag === 'pre';
				let type = dt;
				let data: Record<string, unknown> | undefined;
				if (tag[0] === 'h') ((type = 'heading'), (data = { level: min(3, +tag[1]!) }));
				else if (tag === 'blockquote') type = 'quote';
				else if (isPre) {
					const lang = ga(el, DL);
					type = 'code';
					if (lang) data = { language: lang };
				} else if (tag === 'li') {
					const lk = ga(el, LIST);
					if (lk === 'todo') ((type = 'todo'), (data = { checked: ga(el, CHK) === 'true' }));
					else type = lk === 'ordered' || tn(el.parentElement) === 'ol' ? 'ordered' : 'bullet';
				} else if (inherit) [type, data] = inherit;
				const before = out.length;
				let inh: readonly [string, Record<string, unknown> | undefined] | undefined =
					tag === 'li' || tag === 'blockquote' ? [type, data] : undefined;
				for (const c of el.childNodes) {
					const pass = inh && BLOCK_TAG_RE.test(tn(c)) ? inh : undefined;
					if (pass) inh = undefined;
					walk(c, isPre ? {} : marks, isPre, pass);
				}
				return flush(
					type,
					data,
					out.length === before &&
						!cur.length &&
						(tag === 'p' ||
							(tag === 'div' && el.childNodes.length === 1 && tn(el.firstChild) === 'br'))
				);
			}
			const next: Marks = { ...marks },
				style = ga(el, 'style'),
				st: Record<string, string> = {};
			for (const [, k, v] of style.matchAll(/([^:;]+):([^;]+)/g))
				st[lowerCase(k!.trim())] = v!.trim();
			const fw = st['font-weight']!,
				bg = safeCssColor(st[BG]),
				tm = TAG_TO_MARK[tag];
			if (tm) next[tm] = true;
			else if (
				tag === 'b' &&
				!el.id.startsWith('docs-internal-guid') &&
				!/^(?:normal|lighter)$/i.test(fw) &&
				!(+fw > 0 && +fw < 600)
			)
				next.bold = true;
			else if (tag === 'code' && !pre) next.code = true;
			else if (tag === 'mark') next.highlight = bg || safeCssColor(st.background) || true;
			else if (tag === 'a') {
				const href = ga(el, 'href').trim();
				if (SAFE_HREF.test(href)) next.link = href;
			}
			if (style) {
				if (/^(?:bold|bolder)$/i.test(fw) || +fw >= 600) next.bold = true;
				if (/^(?:italic|oblique)$/i.test(st['font-style']!)) next.italic = true;
				const td = (st['text-decoration'] || st['text-decoration-line'])!;
				if (/underline/i.test(td)) next.underline = true;
				if (/line-through/i.test(td)) next.strike = true;
				if (tag !== 'mark') {
					const fg = safeCssColor(st.color);
					if (fg) next.textColor = fg;
					if (bg) next.backgroundColor = bg;
				}
			}
			walkKids(el, next, pre);
		};
		walkKids(root, {});
		flush();
		return out;
	};
	const body = new DOMParser().parseFromString(
		/^\s*<t(?:[rdh]|body|head|foot)\b/i.test(html) ? `<table>${html}</table>` : html,
		'text/html'
	).body;
	// Reserve literal cells in later tables before spending the expansion budget.
	let spanLeft = 1e4 - body.querySelectorAll('tr>td,tr>th').length;
	return parse(body);
};
