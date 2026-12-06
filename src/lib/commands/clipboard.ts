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
				if (m) {
					for (const [k, t] of [
						['code', 'code'],
						['bold', 'strong'],
						['italic', 'em'],
						['strike', 's'],
						['underline', 'u'],
						['superscript', 'sup'],
						['subscript', 'sub']
					] as const) {
						if (m[k]) frag = `<${t}>${frag}</${t}>`;
					}
					if (m.highlight) {
						const hc =
							typeof m.highlight === 'string'
								? ` style="background:${escapeHtml(m.highlight)}"`
								: '';
						frag = `<mark${hc}>${frag}</mark>`;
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
		? spec.runs
				.filter((r) => r && typeof r === 'object')
				.map((r): ContentRun => {
					if ('atom' in r && r.atom) {
						return {
							atom: true,
							id: nextId('a'),
							type: typeof r.type === 'string' ? r.type : '',
							data: r.data && typeof r.data === 'object' ? structuredClone(r.data) : {}
						};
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
					return Object.keys(marks).length ? { text, marks } : { text };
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
	if (sel.kind === 'blocks') {
		const plains: string[] = [];
		const htmls: string[] = [];
		const specs: BlockSpec[] = [];
		for (const id of pruneMoveIds(sel.ids, (x) => editor.doc.parentOf(x))) {
			const b = editor.doc.block(id);
			if (!b) continue;
			const s = serializeBlockSlice(b, 0, editor.doc.lengthOf(id));
			plains.push(s.plain);
			htmls.push(wrapBlockHtml(b, s.html));
			const spec = serializeBlockSubtree(editor, id);
			if (spec) specs.push(spec);
		}
		return {
			plain: plains.join('\n'),
			html: htmls.join(''),
			fragment: specs.length ? JSON.stringify(specs) : undefined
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
				if (curRuns.length === 0 || /^(?:body|ul|ol|div|blockquote)$/.test(parentTag)) return;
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
		const mapped = TAG_TO_MARK[tag];
		if (mapped) next[mapped] = true;
		else if (tag === 'code' && !inPre) next.code = true;
		else if (tag === 'mark') {
			const style = el.getAttribute('style') ?? '';
			next.highlight =
				extractStyleColor(style, 'background-color') ??
				extractStyleColor(style, 'background') ??
				true;
		} else if (tag === 'a') {
			const href = el.getAttribute('href');
			if (href && SAFE_HREF_RE.test(href)) next.link = href;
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

const parseInlineMarkdown = (text: string): ContentRun[] => {
	const runs: ContentRun[] = [];
	const re =
		/(\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`|~~([^~]+)~~|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
	let last = 0;
	let m: RegExpExecArray | null;
	const mdMarks = ['bold', 'italic', 'code', 'strike'] as const;
	while ((m = re.exec(text))) {
		if (m.index > last) runs.push({ text: text.slice(last, m.index) });
		if (m[6] !== undefined && m[7] !== undefined) {
			runs.push({ text: m[6], marks: { link: m[7] } });
		} else {
			for (let i = 0; i < 4; i++) {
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
			i++;
			while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
				codeLines.push(lines[i]!);
				i++;
			}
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
		const mdLine = (t: string, body: string, data?: Record<string, unknown>) => {
			if (t !== defaultType) matched = true;
			const runs = body ? parseInlineMarkdown(body) : [];
			if (runs.some((r) => !('atom' in r) && r.marks)) matched = true;
			out.push({ type: t, ...(data ? { data } : {}), runs });
		};
		let m: RegExpMatchArray | null;
		if ((m = line.match(/^(#{1,3})\s+(.*)$/))) mdLine('heading', m[2]!, { level: m[1]!.length });
		else if ((m = line.match(/^[-*]?\s*\[([ xX])\]\s+(.*)$/)))
			mdLine('todo', m[2]!, { checked: m[1]!.toLowerCase() === 'x' });
		else if ((m = line.match(/^[-*]\s+(.*)$/))) mdLine('bullet', m[1]!);
		else if ((m = line.match(/^\d+\.\s+(.*)$/))) mdLine('ordered', m[1]!);
		else if ((m = line.match(/^>\s+(.*)$/))) mdLine('quote', m[1]!);
		else mdLine(defaultType, line);
	}
	return matched ? out : null;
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
					return !!editor.transact((tx) => {
						const preRange =
							editor.selection?.kind === 'range' ? orderedRange(tx.doc, editor.selection) : null;
						const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
						const pos = tx.doc.positionOf(at.block);
						const blk = tx.doc.block(at.block);
						const parent = pos ? pos.parent : null;
						const parentType = parent ? (tx.doc.block(parent)?.type ?? null) : null;
						const specs = parsedFrag.map((s) =>
							cloneSpecWithFreshIds(editor, s as BlockSpec, parentType)
						);
						const mergedEnd =
							!!preRange &&
							preRange.end.block !== at.block &&
							tx.ops.some(
								(o) => o.op === 'merge' && o.from === preRange.end.block && o.into === at.block
							);
						const trailingLen = !preRange
							? 0
							: preRange.end.block === at.block
								? tx.doc.lengthOf(at.block) - preRange.end.offset
								: mergedEnd
									? tx.doc.lengthOf(preRange.end.block) - preRange.end.offset
									: 0;
						const willBeEmpty = preRange
							? at.offset === 0 && trailingLen === 0
							: tx.doc.lengthOf(at.block) === 0;
						const isEmptyDefault =
							blk?.type === editor.defaultBlockType &&
							willBeEmpty &&
							tx.doc.children(at.block).length === 0;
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
						const idx = pos ? pos.index + (isEmptyDefault ? 0 : 1) : tx.doc.children(null).length;
						const inserted = tx.insert(parent, idx, specs);
						if (isEmptyDefault) tx.remove([at.block], false);
						const lastId = inserted.at(-1);
						if (lastId) {
							const role = editor.roleOf(tx.doc.block(lastId)?.type ?? '');
							tx.select(
								role?.void || role?.container
									? { kind: 'blocks', ids: [lastId] }
									: caret(lastId, tx.doc.lengthOf(lastId))
							);
						}
						return true;
					});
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
		editor.blocks.has(spec.type) ? spec : { ...spec, type: defType, data: undefined }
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
				off = spliceRuns(tx, at.block, off, lines[i]!.runs, isCode);
			}
			tx.select(caret(at.block, off));
			return true;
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
