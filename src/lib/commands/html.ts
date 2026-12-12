import { hasKeys, nextId, normalizeRuns, sliceRuns, str } from '../core/local.js';
import type { BlockDef, BlockRecord, BlockSpec, ContentRun, Marks } from '../core/types.js';
import { clamp } from '../utils/dom.js';
import { escHtml, flattenRuns, isObj, SAFE_HREF } from './clipboard.js';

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
						: String(d.title ?? d.label ?? '');
			plain += label;
			html += elHtml(
				'span',
				escHtml(label),
				at(`${ATOM}type`, r.type) + at(`${ATOM}data`, JSON.stringify(d))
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
						? elHtml('li', inner, at(LIST, t) + (t === 'todo' ? at(CHK, String(!!d.checked)) : ''))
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
	let spanLeft = 1e4;
	const parse = (root: Node, dt = defaultType): BlockSpec[] => {
		const out: BlockSpec[] = [];
		let cur: ContentRun[] = [];
		const pushText = (text: string, marks?: Marks) =>
			cur.push(hasKeys(marks) ? { text, marks: { ...marks } } : { text });
		const flush = (type = dt, data?: Record<string, unknown>, forceEmpty = false) => {
			const runs = normalizeRuns(cur);
			cur = [];
			if (runs.length || forceEmpty)
				out.push(hasKeys(data) ? { type, data, runs } : { type, runs });
		};
		const walkKids = (n: Node, marks: Marks, pre?: boolean) => {
			for (const c of n.childNodes) walk(c, marks, pre);
		};
		const walk = (
			node: Node,
			marks: Marks,
			pre = false,
			inherit?: { type: string; data?: Record<string, unknown> }
		) => {
			if (node.nodeType === 3) {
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
			if (node.nodeType !== 1) return;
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
				const data = hasKeys(parsed) ? parsed : undefined;
				if (def.role?.void) return void out.push(data ? { type, data } : { type });
				const kids = parse(el, def.defaultChild ?? dt);
				const runs = def.role?.container
					? null
					: normalizeRuns(flattenRuns({ type, children: kids }));
				const body = runs ? runs.length && { runs } : kids.length && { children: kids };
				if (data || body) out.push({ type, ...(data ? { data } : {}), ...(body || {}) });
				return;
			}
			if (tag === 'hr') return (flush(), void out.push({ type: 'divider' }));
			if (tag === 'img') {
				const src = ga(el, 'src').trim(),
					alt = ga(el, 'alt');
				if (SAFE_IMG.test(src))
					(flush(), out.push({ type: 'image', data: alt ? { src, alt } : { src } }));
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
				else if (!el.parentElement || /^(?:body|div)$/.test(tn(el.parentElement))) flush();
				return;
			}
			if (tag === 'table') {
				flush();
				const trCells = [...el.querySelectorAll('tr')]
					.filter((tr) => tr.closest('table') === el)
					.map((tr) => [...tr.children].filter((c) => /^t[dh]$/.test(tn(c))));
				const { max, min } = Math,
					R = trCells.length,
					span = (c: Element, k: string) => {
						const n = parseInt(ga(c, `${k}span`), 10);
						return n > 1 ? min(1e3, n) | 0 : 1;
					},
					rawMax = max(0, ...trCells.map((cs) => cs.length)),
					avail = R ? ((spanLeft / R) | 0) - (R > 1 ? rawMax : 0) : 0,
					maxC = avail >= 2 ? min(1e3, avail) : 0,
					grid: ([Element, number, number] | null)[][] = trCells.map(() => []);
				let cols = 0,
					hadSpan = 0;
				trCells.forEach((cells, ri) => {
					const row = grid[ri]!;
					let ci = 0;
					for (const c of cells) {
						while (row[ci] !== undefined) ci++;
						const cs = ci < maxC ? min(span(c, 'col'), maxC - ci) : 1,
							rs = ci < maxC ? min(span(c, 'row'), R - ri) : 1;
						if (cs > 1 || rs > 1) hadSpan = 1;
						for (let dr = 0; dr < rs; dr++)
							for (let dc = 0; dc < cs; dc++)
								grid[ri + dr]![ci + dc] = dr || dc ? null : [c, cs, rs];
						ci += cs;
					}
					cols = max(cols, row.length);
				});
				if (hadSpan) spanLeft = max(0, spanLeft - R * cols);
				const rows = grid.filter((r) => r.length);
				if (rows.length) {
					const fc = trCells[0]!,
						hdr =
							!!el.querySelector(':scope>thead tr') ||
							(!!fc.length && fc.every((c) => tn(c) === 'th'));
					out.push({
						type: 'table',
						...(hdr && { data: { headerRow: true } }),
						children: rows.map((row, ri) => ({
							type: 'tableRow',
							children: Array.from({ length: cols }, (_, ci) => {
								const cell = row[ci];
								if (!cell) return { type: 'tableCell' };
								const [c, cs, rawRs] = cell,
									runs = flattenRuns({ type: '', children: parse(c) }),
									rs = min(rawRs, rows.length - ri),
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
				if (tag[0] === 'h') ((type = 'heading'), (data = { level: Math.min(3, +tag[1]!) }));
				else if (tag === 'blockquote') type = 'quote';
				else if (isPre) {
					const lang = ga(el, DL);
					type = 'code';
					if (lang) data = { language: lang };
				} else if (tag === 'li') {
					const lk = ga(el, LIST);
					if (lk === 'todo') ((type = 'todo'), (data = { checked: ga(el, CHK) === 'true' }));
					else type = lk === 'ordered' || tn(el.parentElement) === 'ol' ? 'ordered' : 'bullet';
				} else if (inherit) ({ type, data } = inherit);
				const before = out.length;
				let inh = tag === 'li' || tag === 'blockquote' ? { type, data } : undefined;
				for (const c of el.childNodes) {
					const pass = inh && c.nodeType === 1 && BLOCK_TAG_RE.test(tn(c)) ? inh : undefined;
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
			if (style)
				for (const p of style.split(';')) {
					const i = p.indexOf(':');
					if (i > 0) st[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
				}
			const fw = st['font-weight'] ?? '',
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
				if (/^(?:italic|oblique)$/i.test(st['font-style'] ?? '')) next.italic = true;
				const td = st['text-decoration'] || st['text-decoration-line'] || '';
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
	return parse(
		new DOMParser().parseFromString(
			/^\s*<t(?:[rdh]|body|head|foot)\b/i.test(html) ? `<table>${html}</table>` : html,
			'text/html'
		).body
	);
};
