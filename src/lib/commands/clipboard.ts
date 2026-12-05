import { blocksInRange, caret, orderedRange } from '../core/selection.js';
import type { BlockSpec, ContentRun, Editor, Marks } from '../core/types.js';
import { deleteSelectionInTx } from './text.js';

const escapeHtml = (s: string): string =>
	s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Serialize the current selection to plain text and HTML. */
export const serializeSelection = (editor: Editor): { plain: string; html: string } | null => {
	const sel = editor.selection;
	if (!sel) return null;
	if (sel.kind === 'blocks') {
		const texts = sel.ids.map((id) => editor.doc.textOf(id));
		return {
			plain: texts.join('\n'),
			html: texts.map((t) => `<p>${escapeHtml(t)}</p>`).join('')
		};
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
		let pos = 0;
		let pStr = '';
		let hStr = '';
		for (const run of b.runs) {
			const len = 'atom' in run ? 1 : run.text.length;
			const end = pos + len;
			if (end > from && pos < to) {
				if ('atom' in run) {
					pStr += '\uFFFC';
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
					if (typeof m?.link === 'string') frag = `<a href="${escapeHtml(m.link)}">${frag}</a>`;
					hStr += frag;
				}
			}
			pos = end;
		}
		plains.push(pStr);
		htmls.push(ids.length > 1 ? `<p>${hStr}</p>` : hStr);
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

/** Parse pasted HTML into simple BlockSpecs with inline marks. */
export const parseHtmlToBlocks = (html: string, defaultType = 'paragraph'): BlockSpec[] => {
	if (typeof DOMParser === 'undefined') return [];
	const doc = new DOMParser().parseFromString(html, 'text/html');
	const out: BlockSpec[] = [];
	let curRuns: ContentRun[] = [];
	const flush = (type = defaultType) => {
		if (curRuns.length) {
			out.push({ type, runs: curRuns });
			curRuns = [];
		}
	};
	const walk = (node: Node, marks: Marks) => {
		if (node.nodeType === 3) {
			const text = node.textContent ?? '';
			if (text) curRuns.push(Object.keys(marks).length ? { text, marks: { ...marks } } : { text });
			return;
		}
		if (node.nodeType !== 1) return;
		const el = node as Element;
		const tag = el.localName;
		if (tag === 'script' || tag === 'style') return;
		if (tag === 'br') {
			flush();
			return;
		}
		if (BLOCK_TAGS.has(tag)) {
			flush();
			const nextType = /^h[1-3]$/.test(tag)
				? 'heading'
				: tag === 'blockquote'
					? 'quote'
					: defaultType;
			for (const c of el.childNodes) walk(c, marks);
			flush(nextType);
			return;
		}
		const next: Marks = { ...marks };
		if (tag === 'strong' || tag === 'b') next.bold = true;
		else if (tag === 'em' || tag === 'i') next.italic = true;
		else if (tag === 'code') next.code = true;
		else if (tag === 's' || tag === 'del' || tag === 'strike') next.strike = true;
		else if (tag === 'u') next.underline = true;
		else if (tag === 'a') {
			const href = el.getAttribute('href');
			if (href && /^(https?:|mailto:|\/|#)/i.test(href)) next.link = href;
		}
		for (const c of el.childNodes) walk(c, next);
	};
	for (const c of doc.body.childNodes) walk(c, {});
	flush();
	return out;
};

/** Paste plain text or HTML from a DataTransfer into the editor. */
export const pasteDataTransfer = (editor: Editor, dt: DataTransfer): boolean => {
	const html = dt.getData('text/html');
	const plain = dt.getData('text/plain');
	const parsed = html ? parseHtmlToBlocks(html, editor.defaultBlockType) : [];
	const lines: BlockSpec[] =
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
	if (!lines.length) return false;
	return !!editor.transact((tx) => {
		const at = deleteSelectionInTx(editor, tx) ?? { block: tx.doc.order()[0]!, offset: 0 };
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
		const tailId = tx.split(at.block, off, editor.defaultBlockType);
		const pos = tx.doc.positionOf(at.block);
		const insertIdx = pos ? pos.index + 1 : tx.doc.children(null).length;
		const parent = pos ? pos.parent : null;
		const middle = lines.slice(1, -1);
		if (middle.length) tx.insert(parent, insertIdx, middle);
		const last = lines.at(-1)!;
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
