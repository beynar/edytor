import { hasKeys, nextId, normalizeRuns, sliceRuns, str } from '../core/local.js';
import type { AtomRun, BlockRecord, BlockSpec, ContentRun, Marks } from '../core/types.js';
import { escHtml, flattenRuns } from './clipboard.js';

const SAFE_HREF = /^(?:https?:|mailto:|\/(?!\/)|#)/i;
const SAFE_IMG = /^(?:https?:|blob:|\/(?!\/)|data:image\/(?!svg\+xml))/i;
const BG = 'background-color';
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

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';
const parseStyle = (style: string): Record<string, string> => {
	const st: Record<string, string> = {};
	for (const part of style.split(';')) {
		const i = part.indexOf(':');
		if (i > 0) st[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
	}
	return st;
};
/** Sanitize a CSS color value or palette token, blocking CSS injection payloads. */
export const safeCssColor = (value: unknown): string | null => {
	if (typeof value !== 'string') return null;
	const t = value.trim();
	return t &&
		t.length <= 128 &&
		!/[;{}<>\\'"`]/.test(t) &&
		!/url\s*\(|expression\s*\(|\/\*|\*\//i.test(t)
		? t
		: null;
};

const atomText = ({ type, data: d = {} }: AtomRun) =>
	type === 'mention'
		? `@${d.label ?? d.id ?? ''}`
		: type === 'equation'
			? typeof d.tex === 'string'
				? `$${d.tex}$`
				: ''
			: String(d.title ?? d.label ?? '');

export const sliceRichToHtmlPlain = (b: BlockRecord, from: number, to: number) => {
	let plain = '';
	let html = '';
	for (const r of sliceRuns(b.runs, from, to)) {
		if ('atom' in r) {
			const label = atomText(r);
			plain += label;
			html += `<span data-edytor-atom-type="${escHtml(r.type)}" data-edytor-atom-data="${escHtml(JSON.stringify(r.data ?? {}))}">${escHtml(label)}</span>`;
		} else {
			plain += r.text;
			let f = escHtml(r.text);
			const m = r.marks;
			if (m) {
				for (const [k, t] of MARK_TAGS) if (m[k]) f = `<${t}>${f}</${t}>`;
				if (m.highlight)
					f = `<mark${typeof m.highlight === 'string' ? ` style="background:${escHtml(m.highlight)}"` : ''}>${f}</mark>`;
				const fg = str(m.textColor) || str(m.color);
				const bg = str(m.backgroundColor);
				const st = [fg && `color:${escHtml(fg)}`, bg && `${BG}:${escHtml(bg)}`].filter(Boolean);
				if (st.length) f = `<span style="${st.join(';')}">${f}</span>`;
				const href = str(m.link);
				if (href && SAFE_HREF.test(href)) f = `<a href="${escHtml(href)}">${f}</a>`;
			}
			html += f;
		}
	}
	return { plain, html };
};

export const wrapRichHtml = ({ type: t, data: d }: BlockRecord, inner: string): string => {
	const w = (tag: string, attrs = '') => `<${tag}${attrs}>${inner}</${tag}>`;
	return t === 'divider'
		? '<hr>'
		: t === 'heading'
			? w(`h${Math.min(3, Math.max(1, +d.level! || 1))}`)
			: t === 'quote'
				? w('blockquote')
				: t === 'code'
					? `<pre data-language="${escHtml(str(d.language))}"><code>${inner}</code></pre>`
					: /^(?:bullet|ordered|todo)$/.test(t)
						? w(
								'li',
								` data-edytor-list="${t}"${t === 'todo' ? ` data-checked="${!!d.checked}"` : ''}`
							)
						: w('p');
};

/** Parse pasted HTML into simple BlockSpecs with inline marks and inline atoms. */
export const parseHtmlToBlocks = (html: string, defaultType = 'paragraph'): BlockSpec[] => {
	if (typeof DOMParser === 'undefined') return [];
	const ga = (e: Element, k: string) => e.getAttribute(k) ?? '';
	const tn = (e: Element | null) => e?.localName ?? '';
	const parse = (root: Node): BlockSpec[] => {
		const out: BlockSpec[] = [];
		let cur: ContentRun[] = [];
		const pushText = (text: string, marks?: Marks) =>
			cur.push(hasKeys(marks) ? { text, marks: { ...marks } } : { text });
		const flush = (type = defaultType, data?: Record<string, unknown>, forceEmpty = false) => {
			const runs = normalizeRuns(cur);
			cur = [];
			if (runs.length || forceEmpty)
				out.push(hasKeys(data) ? { type, data, runs } : { type, runs });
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
			if (/^(?:script|style|meta)$/.test(tag)) return;
			const atomType = ga(el, 'data-edytor-atom-type');
			if (atomType) {
				let data: Record<string, unknown> = {};
				try {
					const p = JSON.parse(ga(el, 'data-edytor-atom-data'));
					if (obj(p)) data = p;
				} catch {
					/* ignore */
				}
				return void cur.push({ atom: true, id: nextId('a'), type: atomType, data });
			}
			if (tag === 'hr') return (flush(), void out.push({ type: 'divider' }));
			if (tag === 'img') {
				const src = ga(el, 'src');
				if (src && SAFE_IMG.test(src)) {
					flush();
					const alt = ga(el, 'alt');
					out.push({ type: 'image', data: alt ? { src, alt } : { src } });
				}
				return;
			}
			if (tag === 'br') {
				const isAppNl = (e: Element) => e.classList?.contains('Apple-interchange-newline');
				if (isAppNl(el)) return;
				for (let s = el.nextSibling; s; s = s.nextSibling) {
					if (s.nodeType === 3 && /\S/.test(s.textContent ?? '')) return void pushText('\n');
					if (s.nodeType === 1) {
						const se = s as Element;
						if (isAppNl(se)) continue;
						return !cur.length &&
							(BLOCK_TAG_RE.test(se.localName) || /^(?:ul|ol|table|hr)$/.test(se.localName))
							? flush(defaultType, undefined, true)
							: void pushText('\n');
					}
				}
				if (pre) return void pushText('\n');
				if (!el.parentElement || /^(?:body|div)$/.test(tn(el.parentElement))) flush();
				return;
			}
			if (tag === 'table') {
				flush();
				const trs = [...el.querySelectorAll('tr')].filter((tr) => tr.closest('table') === el);
				const cellsOf = (tr: Element) => [...tr.children].filter((c) => /^t[dh]$/.test(tn(c)));
				const grid: (Element | null)[][] = [];
				let cols = 0;
				trs.forEach((tr, ri) => {
					const row = (grid[ri] ??= []);
					let ci = 0;
					for (const c of cellsOf(tr)) {
						while (row[ci] !== undefined) ci++;
						const cs = Math.max(1, +ga(c, 'colspan') || 1);
						const rs = Math.max(1, +ga(c, 'rowspan') || 1);
						for (let dr = 0; dr < rs; dr++)
							for (let dc = 0; dc < cs; dc++) (grid[ri + dr] ??= [])[ci + dc] = dr || dc ? null : c;
						ci += cs;
					}
					cols = Math.max(cols, row.length);
				});
				const rows = grid.filter((r) => r.length);
				if (rows.length && cols) {
					const fc = cellsOf(trs[0]!);
					const hdr =
						!!el.querySelector(':scope>thead tr') ||
						(!!fc.length && fc.every((c) => tn(c) === 'th'));
					out.push({
						type: 'table',
						...(hdr ? { data: { headerRow: true } } : {}),
						children: rows.map((row) => ({
							type: 'tableRow',
							children: Array.from({ length: cols }, (_, ci) => {
								const runs = row[ci] ? flattenRuns({ type: '', children: parse(row[ci]!) }) : [];
								return runs.length ? { type: 'tableCell', runs } : { type: 'tableCell' };
							})
						}))
					});
				}
				return;
			}
			if (tag === 'ul' || tag === 'ol') {
				flush();
				for (const c of el.childNodes) walk(c, marks);
				return flush();
			}
			if (BLOCK_TAG_RE.test(tag)) {
				flush();
				let { type = defaultType, data } = inherit ?? {};
				const isPre = tag === 'pre';
				if (tag[0] === 'h') ((type = 'heading'), (data = { level: Math.min(3, +tag[1]! || 1) }));
				else if (tag === 'blockquote') ((type = 'quote'), (data = undefined));
				else if (isPre) {
					const lang = ga(el, 'data-language');
					((type = 'code'), (data = lang ? { language: lang } : undefined));
				} else if (tag === 'li') {
					const lk = ga(el, 'data-edytor-list');
					((type =
						lk === 'todo'
							? 'todo'
							: lk === 'ordered' || tn(el.parentElement) === 'ol'
								? 'ordered'
								: 'bullet'),
						(data = lk === 'todo' ? { checked: ga(el, 'data-checked') === 'true' } : undefined));
				}
				const before = out.length;
				let usedInherit = false;
				for (const c of el.childNodes)
					walk(
						c,
						isPre ? {} : marks,
						isPre,
						(tag === 'li' || tag === 'blockquote') &&
							!usedInherit &&
							c.nodeType === 1 &&
							BLOCK_TAG_RE.test(tn(c as Element))
							? ((usedInherit = true), { type, data })
							: undefined
					);
				return flush(
					type,
					data,
					out.length === before &&
						!cur.length &&
						(tag === 'p' ||
							(tag === 'div' &&
								el.childNodes.length === 1 &&
								tn(el.firstChild as Element) === 'br'))
				);
			}
			const next: Marks = { ...marks };
			const style = ga(el, 'style');
			const st = parseStyle(style);
			const fw = st['font-weight'] ?? '';
			const bg = safeCssColor(st[BG]);
			if (TAG_TO_MARK[tag]) next[TAG_TO_MARK[tag]!] = true;
			else if (
				tag === 'b' &&
				!el.id?.startsWith('docs-internal-guid') &&
				!(fw && (/^(?:normal|lighter)$/i.test(fw) || (+fw > 0 && +fw < 600)))
			)
				next.bold = true;
			else if (tag === 'code' && !pre) next.code = true;
			else if (tag === 'mark') next.highlight = bg || safeCssColor(st.background) || true;
			else if (tag === 'a') {
				const href = ga(el, 'href');
				if (SAFE_HREF.test(href)) next.link = href;
			}
			if (style) {
				if (/^(?:bold|bolder)$/i.test(fw) || +fw >= 600) next.bold = true;
				if (/^(?:italic|oblique)$/i.test(st['font-style'] ?? '')) next.italic = true;
				const td = st['text-decoration'] ?? st['text-decoration-line'] ?? '';
				if (/underline/i.test(td)) next.underline = true;
				if (/line-through/i.test(td)) next.strike = true;
				if (tag !== 'mark') {
					const fg = safeCssColor(st.color);
					if (fg) next.textColor = fg;
					if (bg) next.backgroundColor = bg;
				}
			}
			for (const c of el.childNodes) walk(c, next, pre);
		};
		for (const c of root.childNodes) walk(c, {});
		flush();
		return out;
	};
	return parse(
		new DOMParser().parseFromString(
			/^\s*<t(?:r|d|h|body|head|foot)\b/i.test(html) ? `<table>${html}</table>` : html,
			'text/html'
		).body
	);
};
