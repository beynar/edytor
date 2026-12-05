import { nextId } from '../core/local.js';
import { blocksInRange, caret, isCollapsed, orderedRange } from '../core/selection.js';
import type { AtomRun, BlockRecord, BlockSpec, ContentRun, Editor, Marks } from '../core/types.js';
import { deleteSelectionInTx, ensureCaretInTx, setMark } from './text.js';

const escapeHtml = (s: string): string =>
	s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const atomPlainText = (run: AtomRun): string => {
	const d = run.data ?? {};
	if (run.type === 'mention') return `@${String(d.label ?? d.id ?? '')}`;
	if (run.type === 'pageLink') return String(d.title ?? d.label ?? '');
	if (run.type === 'equation') return typeof d.tex === 'string' ? `$${d.tex}$` : '';
	return String(d.label ?? d.title ?? '');
};

const wrapBlockHtml = (b: BlockRecord, inner: string): string => {
	if (b.type === 'heading') {
		const lvl = Math.min(3, Math.max(1, Number(b.data.level) || 1));
		return `<h${lvl}>${inner}</h${lvl}>`;
	}
	if (b.type === 'quote') return `<blockquote>${inner}</blockquote>`;
	if (b.type === 'code') {
		const lang = typeof b.data.language === 'string' ? b.data.language : '';
		return `<pre data-language="${escapeHtml(lang)}"><code>${inner}</code></pre>`;
	}
	if (b.type === 'bullet' || b.type === 'ordered' || b.type === 'todo') {
		const checked = b.type === 'todo' ? ` data-checked="${b.data.checked ? 'true' : 'false'}"` : '';
		return `<li data-edytor-list="${b.type}"${checked}>${inner}</li>`;
	}
	return `<p>${inner}</p>`;
};

const serializeBlockSlice = (
	b: BlockRecord,
	from: number,
	to: number
): { plain: string; html: string } => {
	let pos = 0;
	let pStr = '';
	let hStr = '';
	for (const run of b.runs) {
		const len = 'atom' in run ? 1 : run.text.length;
		const end = pos + len;
		if (end > from && pos < to) {
			if ('atom' in run) {
				const label = atomPlainText(run);
				pStr += label;
				const dataAttr = escapeHtml(JSON.stringify(run.data ?? {}));
				hStr += `<span data-edytor-atom-type="${escapeHtml(run.type)}" data-edytor-atom-data="${dataAttr}">${escapeHtml(label)}</span>`;
			} else {
				const chunk = run.text.slice(Math.max(0, from - pos), Math.min(len, to - pos));
				pStr += chunk;
				let frag = escapeHtml(chunk);
				const m = run.marks;
				if (m?.code) frag = `<code>${frag}</code>`;
				if (m?.bold) frag = `<strong>${frag}</strong>`;
				if (m?.italic) frag = `<em>${frag}</em>`;
				if (m?.strike) frag = `<s>${frag}</s>`;
				if (m?.underline) frag = `<u>${frag}</u>`;
				if (m?.highlight) {
					const hc =
						typeof m.highlight === 'string' ? ` style="background:${escapeHtml(m.highlight)}"` : '';
					frag = `<mark${hc}>${frag}</mark>`;
				}
				const styles: string[] = [];
				const fg =
					typeof m?.textColor === 'string'
						? m.textColor
						: typeof m?.color === 'string'
							? m.color
							: '';
				if (fg) styles.push(`color:${escapeHtml(fg)}`);
				if (typeof m?.backgroundColor === 'string' && m.backgroundColor) {
					styles.push(`background-color:${escapeHtml(m.backgroundColor)}`);
				}
				if (styles.length) frag = `<span style="${styles.join(';')}">${frag}</span>`;
				if (typeof m?.link === 'string') frag = `<a href="${escapeHtml(m.link)}">${frag}</a>`;
				hStr += frag;
			}
		}
		pos = end;
	}
	return { plain: pStr, html: hStr };
};

/** Serialize the current selection to plain text and HTML. */
export const serializeSelection = (editor: Editor): { plain: string; html: string } | null => {
	const sel = editor.selection;
	if (!sel) return null;
	if (sel.kind === 'blocks') {
		const plains: string[] = [];
		const htmls: string[] = [];
		for (const id of sel.ids) {
			const b = editor.doc.block(id);
			if (!b) continue;
			const s = serializeBlockSlice(b, 0, editor.doc.lengthOf(id));
			plains.push(s.plain);
			htmls.push(wrapBlockHtml(b, s.html));
		}
		return { plain: plains.join('\n'), html: htmls.join('') };
	}
	const r = orderedRange(editor.doc, sel);
	if (!r) return null;
	const ids = blocksInRange(editor.doc, r.start, r.end);
	const plains: string[] = [];
	const htmls: string[] = [];
	for (const id of ids) {
		const b = editor.doc.block(id);
		if (!b) continue;
		const from = id === r.start.block ? r.start.offset : 0;
		const to = id === r.end.block ? r.end.offset : editor.doc.lengthOf(id);
		const s = serializeBlockSlice(b, from, to);
		plains.push(s.plain);
		const wrapWhole =
			ids.length > 1 ||
			(from === 0 && to === editor.doc.lengthOf(id) && b.type !== editor.defaultBlockType);
		htmls.push(wrapWhole ? wrapBlockHtml(b, s.html) : s.html);
	}
	return { plain: plains.join('\n'), html: htmls.join('') };
};

const BLOCK_TAGS = new Set([
	'p',
	'div',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'li',
	'blockquote',
	'pre'
]);
const LIST_WRAPPERS = new Set(['ul', 'ol']);

const extractStyleColor = (
	style: string,
	prop: 'color' | 'background-color' | 'background'
): string | null => {
	const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
	const m = style.match(re);
	const v = m?.[1]?.trim();
	return v && v.length < 64 && !/[;"'()<>\\]|url\(/i.test(v) ? v : null;
};

/** Parse pasted HTML into simple BlockSpecs with inline marks and inline atoms. */
export const parseHtmlToBlocks = (html: string, defaultType = 'paragraph'): BlockSpec[] => {
	if (typeof DOMParser === 'undefined') return [];
	const doc = new DOMParser().parseFromString(html, 'text/html');
	const out: BlockSpec[] = [];
	let curRuns: ContentRun[] = [];
	const flush = (type = defaultType, data?: Record<string, unknown>) => {
		if (curRuns.length) {
			out.push(
				data && Object.keys(data).length ? { type, data, runs: curRuns } : { type, runs: curRuns }
			);
			curRuns = [];
		}
	};
	const walk = (node: Node, marks: Marks, inPre = false) => {
		if (node.nodeType === 3) {
			const text = node.textContent ?? '';
			if (!text) return;
			// Ignore formatting whitespace (newlines/indentation) between block elements outside <pre>.
			if (!inPre && !/\S/.test(text) && /[\r\n]/.test(text)) {
				const parentTag = node.parentElement?.localName ?? '';
				if (
					curRuns.length === 0 ||
					parentTag === 'body' ||
					LIST_WRAPPERS.has(parentTag) ||
					parentTag === 'div' ||
					parentTag === 'blockquote'
				) {
					return;
				}
			}
			curRuns.push(Object.keys(marks).length ? { text, marks: { ...marks } } : { text });
			return;
		}
		if (node.nodeType !== 1) return;
		const el = node as Element;
		const tag = el.localName;
		if (tag === 'script' || tag === 'style' || tag === 'meta') return;

		// Round-trip inline Edytor atoms (mention, pageLink, equation, etc.)
		const atomType = el.getAttribute('data-edytor-atom-type');
		if (atomType) {
			let data: Record<string, unknown> = {};
			const rawData = el.getAttribute('data-edytor-atom-data');
			if (rawData) {
				try {
					const parsed = JSON.parse(rawData);
					if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
				} catch {
					// Ignore malformed atom JSON
				}
			}
			curRuns.push({ atom: true, id: nextId('a'), type: atomType, data });
			return;
		}

		if (tag === 'br') {
			if (inPre) curRuns.push({ text: '\n' });
			else flush();
			return;
		}
		if (LIST_WRAPPERS.has(tag)) {
			flush();
			for (const c of el.childNodes) walk(c, marks, false);
			flush();
			return;
		}
		if (BLOCK_TAGS.has(tag)) {
			flush();
			let nextType = defaultType;
			let data: Record<string, unknown> | undefined;
			if (/^h[1-6]$/.test(tag)) {
				nextType = 'heading';
				data = { level: Math.min(3, Number(tag[1]) || 1) };
			} else if (tag === 'blockquote') {
				nextType = 'quote';
			} else if (tag === 'pre') {
				nextType = 'code';
				const lang = el.getAttribute('data-language');
				if (lang) data = { language: lang };
			} else if (tag === 'li') {
				const listKind = el.getAttribute('data-edytor-list');
				if (listKind === 'todo') {
					nextType = 'todo';
					data = { checked: el.getAttribute('data-checked') === 'true' };
				} else if (listKind === 'ordered' || el.parentElement?.localName === 'ol') {
					nextType = 'ordered';
				} else {
					nextType = 'bullet';
				}
			}
			const childInPre = tag === 'pre';
			for (const c of el.childNodes) walk(c, childInPre ? {} : marks, childInPre);
			flush(nextType, data);
			return;
		}
		const next: Marks = { ...marks };
		if (tag === 'strong' || tag === 'b') next.bold = true;
		else if (tag === 'em' || tag === 'i') next.italic = true;
		else if (tag === 'code' && !inPre) next.code = true;
		else if (tag === 's' || tag === 'del' || tag === 'strike') next.strike = true;
		else if (tag === 'u') next.underline = true;
		else if (tag === 'mark') {
			const style = el.getAttribute('style') ?? '';
			const bg =
				extractStyleColor(style, 'background-color') ?? extractStyleColor(style, 'background');
			next.highlight = bg ?? true;
		} else if (tag === 'a') {
			const href = el.getAttribute('href');
			if (href && /^(https?:|mailto:|\/|#)/i.test(href)) next.link = href;
		}
		const style = el.getAttribute('style');
		if (style && tag !== 'mark') {
			const fg = extractStyleColor(style, 'color');
			const bg = extractStyleColor(style, 'background-color');
			if (fg) next.textColor = fg;
			if (bg) next.backgroundColor = bg;
		}
		for (const c of el.childNodes) walk(c, next, inPre);
	};
	for (const c of doc.body.childNodes) walk(c, {}, false);
	flush();
	return out;
};

const URL_RE = /^https?:\/\/\S+$/i;

/** Paste plain text or HTML from a DataTransfer into the editor. */
export const pasteDataTransfer = (editor: Editor, dt: DataTransfer): boolean => {
	const html = dt.getData('text/html');
	const plain = dt.getData('text/plain');
	const trimmedPlain = plain.trim();

	// Pasting a bare URL over a non-collapsed range selection turns the selection into a link.
	const sel = editor.selection;
	if (
		URL_RE.test(trimmedPlain) &&
		sel?.kind === 'range' &&
		!isCollapsed(sel) &&
		(!html || html.replace(/<[^>]+>/g, '').trim() === trimmedPlain)
	) {
		const r = orderedRange(editor.doc, sel);
		const blk = r ? editor.doc.block(r.start.block) : undefined;
		if (blk && blk.type !== 'code') {
			return setMark(editor, 'link', trimmedPlain);
		}
	}

	const parsed = html ? parseHtmlToBlocks(html, editor.defaultBlockType) : [];
	const rawLines: BlockSpec[] =
		parsed.length > 0
			? parsed
			: plain
				? plain
						.replace(/\r\n?/g, '\n')
						.split('\n')
						.map((text) => ({
							type: editor.defaultBlockType,
							runs: text ? [{ text }] : []
						}))
				: [];
	const lines: BlockSpec[] = rawLines.map((spec) =>
		editor.blocks.has(spec.type)
			? spec
			: { ...spec, type: editor.defaultBlockType, data: undefined }
	);
	if (!lines.length) return false;
	return !!editor.transact((tx) => {
		const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
		const blk = tx.doc.block(at.block);
		const role = blk ? editor.roleOf(blk.type) : undefined;
		const isCode = blk?.type === 'code';

		// Islands (tableCell, code) and void captions never split or insert sibling blocks on paste:
		// join all pasted lines with '\n' inside the single block instead.
		if (role?.island || role?.void) {
			let off = at.offset;
			for (let i = 0; i < lines.length; i++) {
				if (i > 0) {
					tx.splice(at.block, off, 0, '\n');
					off += 1;
				}
				for (const r of lines[i]!.runs ?? []) {
					if ('atom' in r) {
						if (!isCode) {
							tx.splice(at.block, off, 0, { id: r.id, type: r.type, data: r.data });
							off += 1;
						}
					} else {
						tx.splice(at.block, off, 0, r.text, isCode ? undefined : r.marks);
						off += r.text.length;
					}
				}
			}
			tx.select(caret(at.block, off));
			return true;
		}

		const first = lines[0]!;
		const wasEmptyDefault =
			blk?.type === editor.defaultBlockType && tx.doc.lengthOf(at.block) === 0;
		if (wasEmptyDefault && first.type !== editor.defaultBlockType) {
			tx.patch(at.block, { type: first.type, ...(first.data ? { data: first.data } : {}) });
		}
		let off = at.offset;
		for (const r of first.runs ?? []) {
			if ('atom' in r) {
				tx.splice(at.block, off, 0, { id: r.id, type: r.type, data: r.data });
				off += 1;
			} else {
				tx.splice(at.block, off, 0, r.text, r.marks);
				off += r.text.length;
			}
		}
		if (lines.length === 1) {
			tx.select(caret(at.block, off));
			return true;
		}
		// Multi-block paste: split tail off current block, insert middle lines, merge last line's text before tail
		const last = lines.at(-1)!;
		const hasTrailing = at.offset < tx.doc.lengthOf(at.block);
		const tailType = !hasTrailing && last.type ? last.type : editor.defaultBlockType;
		const tailId = tx.split(at.block, off, tailType);
		if (!hasTrailing && last.data && Object.keys(last.data).length) {
			tx.patch(tailId, { data: last.data });
		}
		const pos = tx.doc.positionOf(at.block);
		const insertIdx = pos ? pos.index + 1 : tx.doc.children(null).length;
		const parent = pos ? pos.parent : null;
		const middle = lines.slice(1, -1);
		if (middle.length) tx.insert(parent, insertIdx, middle);
		let tailOff = 0;
		for (const r of last.runs ?? []) {
			if ('atom' in r) {
				tx.splice(tailId, tailOff, 0, { id: r.id, type: r.type, data: r.data });
				tailOff += 1;
			} else {
				tx.splice(tailId, tailOff, 0, r.text, r.marks);
				tailOff += r.text.length;
			}
		}
		tx.select(caret(tailId, tailOff));
		return true;
	});
};
