import { nextId, pruneMoveIds } from '../core/local.js';
import { blocksInRange, caret, isCollapsed, orderedRange } from '../core/selection.js';
import type {
	AtomRun,
	BlockId,
	BlockRecord,
	BlockSpec,
	ContentRun,
	Editor,
	Marks,
	Tx
} from '../core/types.js';
import { deleteSelectionInTx, ensureCaretInTx, inheritableMarks, setMark } from './text.js';

export const EDYTOR_FRAGMENT_MIME = 'application/x-edytor-fragment';
const SAFE_HREF_RE = /^(?:https?:|mailto:|\/(?!\/)|#)/i;

type FilePasteHandler = (editor: Editor, files: readonly File[]) => boolean;
const filePasteHandlers = new WeakMap<Editor, FilePasteHandler>();
export const registerFilePasteHandler = (editor: Editor, fn: FilePasteHandler): void => {
	filePasteHandlers.set(editor, fn);
};

type UrlPasteListener = (detail: { blockId: BlockId; url: string }) => void;
const urlPasteListeners = new WeakMap<Editor, Set<UrlPasteListener>>();
export const onUrlPaste = (editor: Editor, fn: UrlPasteListener): (() => void) => {
	let set = urlPasteListeners.get(editor);
	if (!set) {
		set = new Set();
		urlPasteListeners.set(editor, set);
	}
	set.add(fn);
	return () => {
		set?.delete(fn);
	};
};
const emitUrlPaste = (editor: Editor, blockId: BlockId, url: string) => {
	const set = urlPasteListeners.get(editor);
	if (!set) return;
	for (const fn of set) fn({ blockId, url });
};

const ESC_HTML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ESC_HTML[c]!);

const atomPlainText = (run: AtomRun): string => {
	const d = run.data ?? {};
	if (run.type === 'mention') return `@${String(d.label ?? d.id ?? '')}`;
	if (run.type === 'equation') return typeof d.tex === 'string' ? `$${d.tex}$` : '';
	return String(d.title ?? d.label ?? '');
};

const wrapBlockHtml = (b: BlockRecord, inner: string): string => {
	const t = b.type;
	if (t === 'heading') {
		const lvl = Math.min(3, Math.max(1, Number(b.data.level) || 1));
		return `<h${lvl}>${inner}</h${lvl}>`;
	}
	if (t === 'quote') return `<blockquote>${inner}</blockquote>`;
	if (t === 'code') {
		return `<pre data-language="${escapeHtml(typeof b.data.language === 'string' ? b.data.language : '')}"><code>${inner}</code></pre>`;
	}
	if (t === 'bullet' || t === 'ordered' || t === 'todo') {
		return `<li data-edytor-list="${t}"${t === 'todo' ? ` data-checked="${b.data.checked ? 'true' : 'false'}"` : ''}>${inner}</li>`;
	}
	return `<p>${inner}</p>`;
};

const MARK_TAGS = [
	['code', 'code'],
	['bold', 'strong'],
	['italic', 'em'],
	['strike', 's'],
	['underline', 'u'],
	['superscript', 'sup'],
	['subscript', 'sub']
] as const;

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
				hStr += `<span data-edytor-atom-type="${escapeHtml(run.type)}" data-edytor-atom-data="${escapeHtml(JSON.stringify(run.data ?? {}))}">${escapeHtml(label)}</span>`;
			} else {
				const chunk = run.text.slice(Math.max(0, from - pos), Math.min(len, to - pos));
				pStr += chunk;
				let frag = escapeHtml(chunk);
				const m = run.marks;
				if (m) {
					for (const [k, t] of MARK_TAGS) if (m[k]) frag = `<${t}>${frag}</${t}>`;
					if (m.highlight) {
						frag = `<mark${typeof m.highlight === 'string' ? ` style="background:${escapeHtml(m.highlight)}"` : ''}>${frag}</mark>`;
					}
					const styles: string[] = [];
					const fg =
						typeof m.textColor === 'string'
							? m.textColor
							: typeof m.color === 'string'
								? m.color
								: '';
					if (fg) styles.push(`color:${escapeHtml(fg)}`);
					if (typeof m.backgroundColor === 'string' && m.backgroundColor)
						styles.push(`background-color:${escapeHtml(m.backgroundColor)}`);
					if (styles.length) frag = `<span style="${styles.join(';')}">${frag}</span>`;
					if (typeof m.link === 'string' && SAFE_HREF_RE.test(m.link))
						frag = `<a href="${escapeHtml(m.link)}">${frag}</a>`;
				}
				hStr += frag;
			}
		}
		pos = end;
	}
	return { plain: pStr, html: hStr };
};

const serializeBlockSubtree = (editor: Editor, id: BlockId): BlockSpec | null => {
	const b = editor.doc.block(id);
	if (!b) return null;
	const kids = editor.doc
		.children(id)
		.map((cid) => serializeBlockSubtree(editor, cid))
		.filter((x): x is BlockSpec => x !== null);
	return {
		type: b.type,
		...(Object.keys(b.data).length ? { data: { ...b.data } } : {}),
		...(b.runs.length ? { runs: b.runs.map((r) => ({ ...r })) } : {}),
		...(kids.length ? { children: kids } : {})
	};
};

const cloneSpecWithFreshIds = (
	editor: Editor,
	spec: BlockSpec,
	parentType: string | null = null
): BlockSpec => {
	const rawType = typeof spec?.type === 'string' ? spec.type : editor.defaultBlockType;
	const structuralOnly =
		rawType !== editor.defaultBlockType &&
		[...editor.blocks.values()].some((d) => d.role?.container && d.defaultChild === rawType);
	const allowedHere =
		editor.blocks.has(rawType) &&
		(!structuralOnly ||
			(parentType !== null && editor.blocks.get(parentType)?.defaultChild === rawType));
	const type = allowedHere ? rawType : editor.defaultBlockType;
	const runs = Array.isArray(spec?.runs)
		? spec.runs.flatMap((r): ContentRun[] => {
				if (!r || typeof r !== 'object') return [];
				if ('atom' in r && r.atom) {
					return [
						{
							atom: true,
							id: nextId('a'),
							type: typeof r.type === 'string' ? r.type : '',
							data: r.data && typeof r.data === 'object' ? structuredClone(r.data) : {}
						}
					];
				}
				const text =
					typeof (r as { text?: unknown }).text === 'string' ? (r as { text: string }).text : '';
				const rawMarks = (r as { marks?: Marks }).marks;
				const marks = rawMarks && typeof rawMarks === 'object' ? inheritableMarks(rawMarks) : {};
				if (
					marks.link !== undefined &&
					(typeof marks.link !== 'string' || !SAFE_HREF_RE.test(marks.link))
				) {
					delete marks.link;
				}
				return [Object.keys(marks).length ? { text, marks } : { text }];
			})
		: undefined;
	const children = Array.isArray(spec?.children)
		? spec.children.map((c) => cloneSpecWithFreshIds(editor, c, type))
		: undefined;
	return {
		id: nextId('b'),
		type,
		...(allowedHere && spec.data && typeof spec.data === 'object'
			? { data: structuredClone(spec.data) }
			: {}),
		...(runs?.length ? { runs } : {}),
		...(children?.length ? { children } : {})
	};
};

/** Serialize the current selection to plain text, HTML, and lossless Edytor JSON fragment. */
export const serializeSelection = (
	editor: Editor
): { plain: string; html: string; fragment?: string } | null => {
	const sel = editor.selection;
	if (!sel) return null;
	const isBlocks = sel.kind === 'blocks';
	const r = isBlocks ? null : orderedRange(editor.doc, sel);
	if (!isBlocks && !r) return null;
	const ids = isBlocks
		? pruneMoveIds(sel.ids, (x) => editor.doc.parentOf(x))
		: blocksInRange(editor.doc, r!.start, r!.end);
	const plains: string[] = [];
	const htmls: string[] = [];
	const specs: BlockSpec[] = [];
	for (const id of ids) {
		const b = editor.doc.block(id);
		if (!b) continue;
		const len = editor.doc.lengthOf(id);
		const from = r && id === r.start.block ? r.start.offset : 0;
		const to = r && id === r.end.block ? r.end.offset : len;
		const s = serializeBlockSlice(b, from, to);
		plains.push(s.plain);
		const wrapWhole =
			isBlocks ||
			ids.length > 1 ||
			(from === 0 && to === len && b.type !== editor.defaultBlockType);
		htmls.push(wrapWhole ? wrapBlockHtml(b, s.html) : s.html);
		if (isBlocks) {
			const spec = serializeBlockSubtree(editor, id);
			if (spec) specs.push(spec);
		}
	}
	return {
		plain: plains.join('\n'),
		html: htmls.join(''),
		...(specs.length ? { fragment: JSON.stringify(specs) } : {})
	};
};

const BLOCK_TAGS = new Set('p div h1 h2 h3 h4 h5 h6 li blockquote pre'.split(' '));
const TAG_TO_MARK: Record<string, string> = {
	strong: 'bold',
	b: 'bold',
	em: 'italic',
	i: 'italic',
	s: 'strike',
	del: 'strike',
	strike: 'strike',
	u: 'underline',
	sup: 'superscript',
	sub: 'subscript'
};

const extractStyleColor = (style: string, prop: string): string | null => {
	const v = style.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i'))?.[1]?.trim();
	return v && v.length < 64 && !/[;"'()<>\\]|url\(/i.test(v) ? v : null;
};

/** Parse pasted HTML into simple BlockSpecs with inline marks and inline atoms. */
export const parseHtmlToBlocks = (html: string, defaultType = 'paragraph'): BlockSpec[] => {
	if (typeof DOMParser === 'undefined') return [];
	const doc = new DOMParser().parseFromString(html, 'text/html');
	const parseContainer = (root: Node): BlockSpec[] => {
		const out: BlockSpec[] = [];
		let curRuns: ContentRun[] = [];
		const flush = (type = defaultType, data?: Record<string, unknown>) => {
			if (!curRuns.length) return;
			out.push(
				data && Object.keys(data).length ? { type, data, runs: curRuns } : { type, runs: curRuns }
			);
			curRuns = [];
		};
		const walk = (node: Node, marks: Marks, inPre = false) => {
			if (node.nodeType === 3) {
				const text = node.textContent ?? '';
				if (!text) return;
				if (!inPre && !/\S/.test(text) && /[\r\n]/.test(text)) {
					const pt = node.parentElement?.localName ?? '';
					if (!curRuns.length || /^(?:body|ul|ol|div|blockquote)$/.test(pt)) return;
				}
				curRuns.push(Object.keys(marks).length ? { text, marks: { ...marks } } : { text });
				return;
			}
			if (node.nodeType !== 1) return;
			const el = node as Element;
			const tag = el.localName;
			if (/^(?:script|style|meta)$/.test(tag)) return;

			const atomType = el.getAttribute('data-edytor-atom-type');
			if (atomType) {
				let data: Record<string, unknown> = {};
				try {
					const parsed = JSON.parse(el.getAttribute('data-edytor-atom-data') || '');
					if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
				} catch {
					// Ignore malformed atom JSON
				}
				curRuns.push({ atom: true, id: nextId('a'), type: atomType, data });
				return;
			}

			if (tag === 'br') {
				if (inPre) curRuns.push({ text: '\n' });
				else flush();
				return;
			}
			if (tag === 'table') {
				flush();
				const trs = [...el.querySelectorAll('tr')].filter((tr) => tr.closest('table') === el);
				const cellsOf = (tr: Element) =>
					[...tr.children].filter((c) => /^t[dh]$/.test(c.localName));
				const grid: (Element | null)[][] = [];
				let cols = 0;
				trs.forEach((tr, ri) => {
					const row = (grid[ri] ??= []);
					let ci = 0;
					for (const c of cellsOf(tr)) {
						while (row[ci] !== undefined) ci++;
						const cs = Math.max(1, Number(c.getAttribute('colspan')) || 1);
						const rs = Math.max(1, Number(c.getAttribute('rowspan')) || 1);
						for (let dr = 0; dr < rs; dr++)
							for (let dc = 0; dc < cs; dc++) (grid[ri + dr] ??= [])[ci + dc] = dr || dc ? null : c;
						ci += cs;
					}
					cols = Math.max(cols, row.length);
				});
				const rows = grid.filter((r) => r.length);
				if (rows.length && cols) {
					const fc = cellsOf(trs[0]!);
					const headerRow =
						!!el.querySelector(':scope > thead tr') ||
						(fc.length > 0 && fc.every((c) => c.localName === 'th'));
					out.push({
						type: 'table',
						...(headerRow ? { data: { headerRow: true } } : {}),
						children: rows.map((row) => ({
							type: 'tableRow',
							children: Array.from({ length: cols }, (_, ci) => {
								const runs: ContentRun[] = [];
								if (row[ci]) {
									parseContainer(row[ci]!).forEach((b, i) => {
										if (i) runs.push({ text: '\n' });
										runs.push(...flattenSpecRuns(b));
									});
								}
								return runs.length ? { type: 'tableCell', runs } : { type: 'tableCell' };
							})
						}))
					});
				}
				return;
			}
			if (tag === 'ul' || tag === 'ol') {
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
				} else if (tag === 'blockquote') nextType = 'quote';
				else if (tag === 'pre') {
					nextType = 'code';
					const lang = el.getAttribute('data-language');
					if (lang) data = { language: lang };
				} else if (tag === 'li') {
					const lk = el.getAttribute('data-edytor-list');
					if (lk === 'todo') {
						nextType = 'todo';
						data = { checked: el.getAttribute('data-checked') === 'true' };
					} else
						nextType =
							lk === 'ordered' || el.parentElement?.localName === 'ol' ? 'ordered' : 'bullet';
				}
				const childInPre = tag === 'pre';
				for (const c of el.childNodes) walk(c, childInPre ? {} : marks, childInPre);
				flush(nextType, data);
				return;
			}
			const next: Marks = { ...marks };
			const style = el.getAttribute('style') ?? '';
			const mapped = TAG_TO_MARK[tag];
			if (mapped) next[mapped] = true;
			else if (tag === 'code' && !inPre) next.code = true;
			else if (tag === 'mark') {
				next.highlight =
					extractStyleColor(style, 'background-color') ??
					extractStyleColor(style, 'background') ??
					true;
			} else if (tag === 'a') {
				const href = el.getAttribute('href');
				if (href && SAFE_HREF_RE.test(href)) next.link = href;
			}
			if (style && tag !== 'mark') {
				const fg = extractStyleColor(style, 'color');
				const bg = extractStyleColor(style, 'background-color');
				if (fg) next.textColor = fg;
				if (bg) next.backgroundColor = bg;
			}
			for (const c of el.childNodes) walk(c, next, inPre);
		};
		for (const c of root.childNodes) walk(c, {}, false);
		flush();
		return out;
	};
	return parseContainer(doc.body);
};

const URL_RE = /^https?:\/\/\S+$/i;
const UB = '[\\p{L}\\p{N}_/:]';
const INLINE_MD_RE = new RegExp(
	`(\\*\\*([^*]+)\\*\\*|(?<!${UB})__([^_]+)__(?!${UB})|\\*([^*]+)\\*|(?<!${UB})_([^_]+)_(?!${UB})|\`([^\`]+)\`|~~([^~]+)~~|\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\))`,
	'gu'
);

const parseInlineMarkdown = (text: string): ContentRun[] => {
	const runs: ContentRun[] = [];
	INLINE_MD_RE.lastIndex = 0;
	let last = 0;
	let m: RegExpExecArray | null;
	const mdMarks = ['bold', 'bold', 'italic', 'italic', 'code', 'strike'] as const;
	while ((m = INLINE_MD_RE.exec(text))) {
		if (m.index > last) runs.push({ text: text.slice(last, m.index) });
		if (m[8] !== undefined && m[9] !== undefined) {
			runs.push({ text: m[8], marks: { link: m[9] } });
		} else {
			for (let i = 0; i < mdMarks.length; i++) {
				if (m[i + 2] !== undefined) {
					runs.push({ text: m[i + 2]!, marks: { [mdMarks[i]!]: true } });
					break;
				}
			}
		}
		last = m.index + m[0].length;
	}
	if (last < text.length) runs.push({ text: text.slice(last) });
	return runs;
};

const MD_LINE_RULES: readonly [
	RegExp,
	(m: RegExpMatchArray) => [string, string, Record<string, unknown>?]
][] = [
	[/^(#{1,3})\s+(.*)$/, (m) => ['heading', m[2]!, { level: m[1]!.length }]],
	[
		/^[-*]?\s*\[([ xX])\]\s+(.*)$/,
		(m) => ['todo', m[2]!, { checked: m[1]!.toLowerCase() === 'x' }]
	],
	[/^[-*]\s+(.*)$/, (m) => ['bullet', m[1]!]],
	[/^\d+\.\s+(.*)$/, (m) => ['ordered', m[1]!]],
	[/^>\s+(.*)$/, (m) => ['quote', m[1]!]]
];

const parseMarkdownToBlocks = (plain: string, defaultType: string): BlockSpec[] | null => {
	const lines = plain.replace(/\r\n?/g, '\n').split('\n');
	const out: BlockSpec[] = [];
	let matched = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fence = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
		if (fence) {
			matched = true;
			const codeLines: string[] = [];
			while (++i < lines.length && !/^```\s*$/.test(lines[i]!)) codeLines.push(lines[i]!);
			const codeText = codeLines.join('\n');
			out.push({
				type: 'code',
				data: { language: fence[1] ?? '' },
				runs: codeText ? [{ text: codeText }] : []
			});
			continue;
		}
		if (/^---+\s*$/.test(line)) {
			matched = true;
			out.push({ type: 'divider' });
			continue;
		}
		let type = defaultType;
		let body = line;
		let data: Record<string, unknown> | undefined;
		for (const [re, toSpec] of MD_LINE_RULES) {
			const m = line.match(re);
			if (m) {
				[type, body, data] = toSpec(m);
				matched = true;
				break;
			}
		}
		const runs = body ? parseInlineMarkdown(body) : [];
		if (runs.some((r) => !('atom' in r) && r.marks)) matched = true;
		out.push({ type, ...(data ? { data } : {}), runs });
	}
	return matched ? out : null;
};

const insertSpecsInTx = (
	editor: Editor,
	tx: Tx,
	rawSpecs: readonly BlockSpec[],
	preRange = editor.selection?.kind === 'range' ? orderedRange(tx.doc, editor.selection) : null,
	at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx))
): boolean => {
	const pos = tx.doc.positionOf(at.block);
	const blk = tx.doc.block(at.block);
	const parent = pos ? pos.parent : null;
	const parentType = parent ? (tx.doc.block(parent)?.type ?? null) : null;
	const specs = rawSpecs.map((s) => cloneSpecWithFreshIds(editor, s, parentType));
	const endId = preRange?.end.block;
	const mergedEnd =
		!!endId &&
		endId !== at.block &&
		tx.ops.some((o) => o.op === 'merge' && o.from === endId && o.into === at.block);
	const trailingLen =
		preRange && (endId === at.block || mergedEnd)
			? tx.doc.lengthOf(endId!) - preRange.end.offset
			: 0;
	const willBeEmpty = preRange
		? at.offset === 0 && trailingLen === 0
		: tx.doc.lengthOf(at.block) === 0;
	const isEmptyDefault =
		blk?.type === editor.defaultBlockType && willBeEmpty && tx.doc.children(at.block).length === 0;
	const role = editor.roleOf(blk?.type ?? '');
	if (
		!isEmptyDefault &&
		at.offset > 0 &&
		trailingLen > 0 &&
		!role?.void &&
		!role?.island &&
		!role?.container
	) {
		tx.split(at.block, at.offset);
	}
	const idx = pos
		? pos.index + (isEmptyDefault || (at.offset === 0 && trailingLen > 0) ? 0 : 1)
		: tx.doc.children(null).length;
	const inserted = tx.insert(parent, idx, specs);
	if (isEmptyDefault) tx.remove([at.block], false);
	const lastId = inserted.at(-1);
	if (lastId) {
		const lastRole = editor.roleOf(tx.doc.block(lastId)?.type ?? '');
		tx.select(
			lastRole?.void || lastRole?.container
				? { kind: 'blocks', ids: [lastId] }
				: caret(lastId, tx.doc.lengthOf(lastId))
		);
	}
	return true;
};

const flattenSpecRuns = (spec: BlockSpec): ContentRun[] => {
	const out: ContentRun[] = [];
	const visit = (s: BlockSpec) => {
		if (s.runs?.length) {
			if (out.length) out.push({ text: '\n' });
			out.push(...s.runs);
		}
		for (const c of s.children ?? []) visit(c);
	};
	visit(spec);
	return out;
};

/** Paste plain text, HTML, lossless Edytor fragments, URLs, or files from a DataTransfer. */
export const pasteDataTransfer = (
	editor: Editor,
	dt: DataTransfer,
	opts?: { plainOnly?: boolean }
): boolean => {
	const plainOnly = Boolean(opts?.plainOnly);

	// 1. Pasted files (images, PDFs, etc.)
	if (!plainOnly && dt.files && dt.files.length > 0) {
		const handler = filePasteHandlers.get(editor);
		if (handler && handler(editor, [...dt.files])) return true;
	}

	// 2. Lossless internal Edytor fragment (preserves nested subtrees & block data)
	if (!plainOnly) {
		const rawFrag = dt.getData(EDYTOR_FRAGMENT_MIME);
		if (rawFrag) {
			try {
				const parsedFrag = JSON.parse(rawFrag);
				if (Array.isArray(parsedFrag) && parsedFrag.length > 0) {
					return !!editor.transact((tx) => insertSpecsInTx(editor, tx, parsedFrag as BlockSpec[]));
				}
			} catch {
				// Fall through to HTML/plain paste
			}
		}
	}

	const html = plainOnly ? '' : dt.getData('text/html');
	const uriList = dt.getData('text/uri-list');
	const rawPlain = dt.getData('text/plain');
	const plain =
		rawPlain ||
		uriList
			?.split(/\r?\n/)
			.find((l) => l.trim() && !l.trim().startsWith('#'))
			?.trim() ||
		'';
	const trimmedPlain = plain.trim();

	// 3. Bare URL paste: turn non-collapsed selection into link, OR insert linked text (+ open UrlPasteMenu on empty paragraph)
	const sel = editor.selection;
	const isPlainUrl =
		!plainOnly &&
		URL_RE.test(trimmedPlain) &&
		(!html || html.replace(/<[^>]+>/g, '').trim() === trimmedPlain);

	if (isPlainUrl && sel?.kind === 'range') {
		const r = orderedRange(editor.doc, sel);
		const blk = r ? editor.doc.block(r.start.block) : undefined;
		if (blk && blk.type !== 'code') {
			if (!isCollapsed(sel)) {
				return setMark(editor, 'link', trimmedPlain);
			}
			const wasEmptyDefault =
				blk.type === editor.defaultBlockType &&
				editor.doc.lengthOf(blk.id) === 0 &&
				editor.doc.children(blk.id).length === 0;
			let targetBlockId: BlockId | null = null;
			const ok = !!editor.transact((tx) => {
				const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
				targetBlockId = at.block;
				tx.splice(at.block, at.offset, 0, trimmedPlain, { link: trimmedPlain });
				tx.select(caret(at.block, at.offset + trimmedPlain.length, {}));
				return true;
			});
			if (ok && wasEmptyDefault && targetBlockId) {
				emitUrlPaste(editor, targetBlockId, trimmedPlain);
			}
			return ok;
		}
	}

	const defType = editor.defaultBlockType;
	const parsed = html ? parseHtmlToBlocks(html, defType) : [];
	const inCode = sel?.kind === 'range' && editor.doc.block(sel.anchor.block)?.type === 'code';
	const mdParsed =
		!parsed.length && !plainOnly && !inCode && plain ? parseMarkdownToBlocks(plain, defType) : null;
	const rawLines: BlockSpec[] = parsed.length
		? parsed
		: mdParsed?.length
			? mdParsed
			: plain
				? plain
						.replace(/\r\n?/g, '\n')
						.split('\n')
						.map((text) => ({ type: defType, runs: text ? [{ text }] : [] }))
				: [];
	const lines: BlockSpec[] = rawLines.map((spec) =>
		editor.blocks.has(spec.type)
			? spec
			: { type: defType, runs: spec.children?.length ? flattenSpecRuns(spec) : spec.runs }
	);
	if (!lines.length) return false;
	const spliceRuns = (
		tx: Tx,
		id: BlockId,
		off: number,
		runs: readonly ContentRun[] | undefined,
		strip = false
	): number => {
		for (const r of runs ?? []) {
			if ('atom' in r) {
				if (!strip) {
					tx.splice(id, off, 0, { id: r.id, type: r.type, data: r.data });
					off += 1;
				}
			} else {
				tx.splice(id, off, 0, r.text, strip ? undefined : r.marks);
				off += r.text.length;
			}
		}
		return off;
	};
	return !!editor.transact((tx) => {
		const preRange =
			editor.selection?.kind === 'range' ? orderedRange(tx.doc, editor.selection) : null;
		const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
		const blk = tx.doc.block(at.block);
		const role = blk ? editor.roleOf(blk.type) : undefined;
		const isCode = blk?.type === 'code';

		// Islands (tableCell, code) and void captions never split or insert sibling blocks on paste:
		// join all pasted lines with '\n' inside the single block instead.
		if (role?.island || role?.void) {
			let off = at.offset;
			for (let i = 0; i < lines.length; i++) {
				if (i > 0) tx.splice(at.block, off++, 0, '\n');
				const runs = lines[i]!.children?.length ? flattenSpecRuns(lines[i]!) : lines[i]!.runs;
				off = spliceRuns(tx, at.block, off, runs, isCode);
			}
			tx.select(caret(at.block, off));
			return true;
		}
		if (lines.some((l) => l.children?.length)) {
			return insertSpecsInTx(editor, tx, lines, preRange, at);
		}

		const first = lines[0]!;
		if (
			blk?.type === editor.defaultBlockType &&
			tx.doc.lengthOf(at.block) === 0 &&
			first.type !== editor.defaultBlockType
		) {
			tx.patch(at.block, { type: first.type, ...(first.data ? { data: first.data } : {}) });
		}
		const off = spliceRuns(tx, at.block, at.offset, first.runs);
		if (lines.length === 1) {
			tx.select(caret(at.block, off));
			return true;
		}
		// Multi-block paste: split tail off current block, insert middle lines, merge last line's text before tail
		const last = lines.at(-1)!;
		const hasTrailing = at.offset < tx.doc.lengthOf(at.block);
		const tailId = tx.split(
			at.block,
			off,
			!hasTrailing && last.type ? last.type : editor.defaultBlockType
		);
		if (!hasTrailing && last.data && Object.keys(last.data).length) {
			tx.patch(tailId, { data: last.data });
		}
		const pos = tx.doc.positionOf(at.block);
		const middle = lines.slice(1, -1);
		if (middle.length)
			tx.insert(
				pos ? pos.parent : null,
				pos ? pos.index + 1 : tx.doc.children(null).length,
				middle
			);
		tx.select(caret(tailId, spliceRuns(tx, tailId, 0, last.runs)));
		return true;
	});
};
