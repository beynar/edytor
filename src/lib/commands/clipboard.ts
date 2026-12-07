import { isStructuralChild } from '../core/editor.js';
import { hasKeys, nextId, pruneMoveIds, sliceRuns } from '../core/local.js';
import {
	blocksInRange,
	caret,
	comparePoint,
	isCollapsed,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type {
	AtomRun,
	BlockId,
	BlockRecord,
	BlockSpec,
	ContentRun,
	Editor,
	Marks,
	Point,
	Tx
} from '../core/types.js';
import {
	deleteRangeInTx,
	deleteSelectionInTx,
	ensureCaretInTx,
	inheritableMarks,
	roleOfBlock,
	setMark
} from './text.js';

export const EDYTOR_FRAGMENT_MIME = 'application/x-edytor-fragment';
const SAFE_HREF = /^(?:https?:|mailto:|\/(?!\/)|#)/i;
const BG = 'background-color';

const filePasteHandlers = new WeakMap<
	Editor,
	(editor: Editor, files: readonly File[]) => boolean
>();
export const registerFilePasteHandler = (
	editor: Editor,
	fn: (editor: Editor, files: readonly File[]) => boolean
): void => {
	filePasteHandlers.set(editor, fn);
};

type UrlPasteListener = (detail: { blockId: BlockId; url: string }) => void;
const urlPasteListeners = new WeakMap<Editor, Set<UrlPasteListener>>();
export const onUrlPaste = (editor: Editor, fn: UrlPasteListener): (() => void) => {
	const set =
		urlPasteListeners.get(editor) ?? urlPasteListeners.set(editor, new Set()).get(editor)!;
	set.add(fn);
	return () => set.delete(fn);
};

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]!);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

const atomText = ({ type, data: d = {} }: AtomRun) =>
	type === 'mention'
		? `@${d.label ?? d.id ?? ''}`
		: type === 'equation'
			? typeof d.tex === 'string'
				? `$${d.tex}$`
				: ''
			: String(d.title ?? d.label ?? '');

const wrapHtml = ({ type: t, data: d }: BlockRecord, inner: string): string => {
	if (t === 'heading') {
		const n = Math.min(3, Math.max(1, +d.level! || 1));
		return `<h${n}>${inner}</h${n}>`;
	}
	if (t === 'quote') return `<blockquote>${inner}</blockquote>`;
	if (t === 'code')
		return `<pre data-language="${esc(str(d.language))}"><code>${inner}</code></pre>`;
	if (t === 'bullet' || t === 'ordered' || t === 'todo') {
		return `<li data-edytor-list="${t}"${t === 'todo' ? ` data-checked="${!!d.checked}"` : ''}>${inner}</li>`;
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

const sliceToHtmlPlain = (b: BlockRecord, from: number, to: number) => {
	let plain = '';
	let html = '';
	for (const r of sliceRuns(b.runs, from, to)) {
		if ('atom' in r) {
			const label = atomText(r);
			plain += label;
			html += `<span data-edytor-atom-type="${esc(r.type)}" data-edytor-atom-data="${esc(JSON.stringify(r.data ?? {}))}">${esc(label)}</span>`;
		} else {
			plain += r.text;
			let f = esc(r.text);
			const m = r.marks;
			if (m) {
				for (const [k, t] of MARK_TAGS) if (m[k]) f = `<${t}>${f}</${t}>`;
				if (m.highlight)
					f = `<mark${typeof m.highlight === 'string' ? ` style="background:${esc(m.highlight)}"` : ''}>${f}</mark>`;
				const fg = str(m.textColor) || str(m.color);
				const bg = str(m.backgroundColor);
				const st = [fg && `color:${esc(fg)}`, bg && `${BG}:${esc(bg)}`].filter(Boolean);
				if (st.length) f = `<span style="${st.join(';')}">${f}</span>`;
				const href = str(m.link);
				if (href && SAFE_HREF.test(href)) f = `<a href="${esc(href)}">${f}</a>`;
			}
			html += f;
		}
	}
	return { plain, html };
};

const blockToSpec = (editor: Editor, id: BlockId): BlockSpec | null => {
	const b = editor.doc.block(id);
	if (!b) return null;
	const kids = editor.doc
		.children(id)
		.map((c) => blockToSpec(editor, c))
		.filter(Boolean) as BlockSpec[];
	return {
		type: b.type,
		...(hasKeys(b.data) ? { data: { ...b.data } } : {}),
		...(b.runs.length ? { runs: b.runs.map((r) => ({ ...r })) } : {}),
		...(kids.length ? { children: kids } : {})
	};
};

const cloneSpec = (
	editor: Editor,
	spec: BlockSpec,
	parentType: string | null = null
): BlockSpec => {
	const raw = str(spec?.type) || editor.defaultBlockType;
	const ok =
		editor.blocks.has(raw) &&
		(!isStructuralChild(editor, raw) ||
			(parentType !== null && editor.blocks.get(parentType)?.defaultChild === raw));
	const type = ok ? raw : editor.defaultBlockType;
	const runs = Array.isArray(spec?.runs)
		? spec.runs.flatMap((r): ContentRun[] => {
				if (!r || typeof r !== 'object') return [];
				if ('atom' in r && r.atom) {
					return [
						{
							atom: true,
							id: nextId('a'),
							type: str(r.type),
							data: r.data && typeof r.data === 'object' ? structuredClone(r.data) : {}
						}
					];
				}
				const text = str((r as { text?: unknown }).text);
				const rm = (r as { marks?: Marks }).marks;
				const marks = rm && typeof rm === 'object' ? inheritableMarks(rm) : {};
				if (marks.link !== undefined && !SAFE_HREF.test(str(marks.link))) delete marks.link;
				return [hasKeys(marks) ? { text, marks } : { text }];
			})
		: undefined;
	const children = Array.isArray(spec?.children)
		? spec.children.map((c) => cloneSpec(editor, c, type))
		: undefined;
	return {
		id: nextId('b'),
		type,
		...(ok && spec.data && typeof spec.data === 'object'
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
	const { doc, selection: sel } = editor;
	if (!sel) return null;
	const isBlk = sel.kind === 'blocks';
	const r = isBlk ? null : orderedRange(doc, sel);
	if (!isBlk && !r) return null;
	const ids = isBlk
		? pruneMoveIds(sel.ids, (x) => doc.parentOf(x))
		: blocksInRange(doc, r!.start, r!.end);
	const plains: string[] = [];
	const htmls: string[] = [];
	const specs: BlockSpec[] = [];
	for (const id of ids) {
		const b = doc.block(id);
		if (!b) continue;
		const len = doc.lengthOf(id);
		const from = r && id === r.start.block ? r.start.offset : 0;
		const to = r && id === r.end.block ? r.end.offset : len;
		const s = sliceToHtmlPlain(b, from, to);
		plains.push(s.plain);
		htmls.push(
			isBlk || ids.length > 1 || (!from && to === len && b.type !== editor.defaultBlockType)
				? wrapHtml(b, s.html)
				: s.html
		);
		if (isBlk) {
			const sp = blockToSpec(editor, id);
			if (sp) specs.push(sp);
		}
	}
	return {
		plain: plains.join('\n'),
		html: htmls.join(''),
		...(specs.length ? { fragment: JSON.stringify(specs) } : {})
	};
};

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

const styleColor = (style: string, prop: string): string | null => {
	const v = style.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i'))?.[1]?.trim();
	return v && v.length < 64 && !/[;"'()<>\\]|url\(/i.test(v) ? v : null;
};

const flattenRuns = (spec: BlockSpec): ContentRun[] => {
	const out: ContentRun[] = [];
	const visit = (s: BlockSpec) => {
		if (s.runs?.length) (out.length && out.push({ text: '\n' }), out.push(...s.runs));
		for (const c of s.children ?? []) visit(c);
	};
	visit(spec);
	return out;
};

/** Parse pasted HTML into simple BlockSpecs with inline marks and inline atoms. */
export const parseHtmlToBlocks = (html: string, defaultType = 'paragraph'): BlockSpec[] => {
	if (typeof DOMParser === 'undefined') return [];
	const ga = (e: Element, k: string) => e.getAttribute(k);
	const parse = (root: Node): BlockSpec[] => {
		const out: BlockSpec[] = [];
		let cur: ContentRun[] = [];
		const flush = (type = defaultType, data?: Record<string, unknown>) => {
			if (cur.length)
				(out.push(hasKeys(data) ? { type, data, runs: cur } : { type, runs: cur }), (cur = []));
		};
		const walk = (node: Node, marks: Marks, pre = false) => {
			if (node.nodeType === 3) {
				const text = node.textContent ?? '';
				if (
					text &&
					(pre ||
						/\S/.test(text) ||
						!/[\r\n]/.test(text) ||
						(cur.length &&
							!/^(?:body|ul|ol|div|blockquote)$/.test(node.parentElement?.localName ?? '')))
				) {
					cur.push(hasKeys(marks) ? { text, marks: { ...marks } } : { text });
				}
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
					const p = JSON.parse(ga(el, 'data-edytor-atom-data') || '');
					if (p && typeof p === 'object') data = p as Record<string, unknown>;
				} catch {
					// Ignore malformed atom JSON
				}
				return void cur.push({ atom: true, id: nextId('a'), type: atomType, data });
			}
			if (tag === 'br') return pre ? void cur.push({ text: '\n' }) : flush();
			if (tag === 'table') {
				flush();
				const trs = [...el.querySelectorAll('tr')].filter((tr) => tr.closest('table') === el);
				const cells = (tr: Element) => [...tr.children].filter((c) => /^t[dh]$/.test(c.localName));
				const grid: (Element | null)[][] = [];
				let cols = 0;
				trs.forEach((tr, ri) => {
					const row = (grid[ri] ??= []);
					let ci = 0;
					for (const c of cells(tr)) {
						while (row[ci] !== undefined) ci++;
						const cs = Math.max(1, +ga(c, 'colspan')! || 1);
						const rs = Math.max(1, +ga(c, 'rowspan')! || 1);
						for (let dr = 0; dr < rs; dr++)
							for (let dc = 0; dc < cs; dc++) (grid[ri + dr] ??= [])[ci + dc] = dr || dc ? null : c;
						ci += cs;
					}
					cols = Math.max(cols, row.length);
				});
				const rows = grid.filter((r) => r.length);
				if (rows.length && cols) {
					const fc = cells(trs[0]!);
					const hdr =
						!!el.querySelector(':scope > thead tr') ||
						(!!fc.length && fc.every((c) => c.localName === 'th'));
					out.push({
						type: 'table',
						...(hdr ? { data: { headerRow: true } } : {}),
						children: rows.map((row) => ({
							type: 'tableRow',
							children: Array.from({ length: cols }, (_, ci) => {
								const runs = row[ci]
									? parse(row[ci]!).flatMap((b, i) =>
											i ? [{ text: '\n' }, ...flattenRuns(b)] : flattenRuns(b)
										)
									: [];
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
			if (/^(?:p|div|h[1-6]|li|blockquote|pre)$/.test(tag)) {
				flush();
				let type = defaultType;
				let data: Record<string, unknown> | undefined;
				if (tag[0] === 'h') ((type = 'heading'), (data = { level: Math.min(3, +tag[1]! || 1) }));
				else if (tag === 'blockquote') type = 'quote';
				else if (tag === 'pre')
					((type = 'code'),
						ga(el, 'data-language') && (data = { language: ga(el, 'data-language') }));
				else if (tag === 'li') {
					const lk = ga(el, 'data-edytor-list');
					if (lk === 'todo')
						((type = 'todo'), (data = { checked: ga(el, 'data-checked') === 'true' }));
					else
						type = lk === 'ordered' || el.parentElement?.localName === 'ol' ? 'ordered' : 'bullet';
				}
				for (const c of el.childNodes) walk(c, tag === 'pre' ? {} : marks, tag === 'pre');
				return flush(type, data);
			}
			const next: Marks = { ...marks };
			const style = ga(el, 'style') ?? '';
			const mapped = TAG_TO_MARK[tag];
			if (mapped) next[mapped] = true;
			else if (tag === 'code' && !pre) next.code = true;
			else if (tag === 'mark')
				next.highlight = styleColor(style, BG) ?? styleColor(style, 'background') ?? true;
			else if (tag === 'a') {
				const href = ga(el, 'href');
				if (href && SAFE_HREF.test(href)) next.link = href;
			}
			if (style && tag !== 'mark') {
				const fg = styleColor(style, 'color');
				const bg = styleColor(style, BG);
				if (fg) next.textColor = fg;
				if (bg) next.backgroundColor = bg;
			}
			for (const c of el.childNodes) walk(c, next, pre);
		};
		for (const c of root.childNodes) walk(c, {});
		flush();
		return out;
	};
	return parse(new DOMParser().parseFromString(html, 'text/html').body);
};

const URL_RE = /^https?:\/\/\S+$/i;
const UB = '[\\p{L}\\p{N}_/:]';
const INLINE_MD = new RegExp(
	`(\\*\\*([^*]+)\\*\\*|(?<!${UB})__([^_]+)__(?!${UB})|\\*([^*]+)\\*|(?<!${UB})_([^_]+)_(?!${UB})|\`([^\`]+)\`|~~([^~]+)~~|\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\))`,
	'gu'
);
const MD_MARKS = ['bold', 'bold', 'italic', 'italic', 'code', 'strike'] as const;
const MD_LINES: readonly [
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

const parseMarkdown = (plain: string, defaultType: string): BlockSpec[] | null => {
	const lines = plain.replace(/\r\n?/g, '\n').split('\n');
	const out: BlockSpec[] = [];
	let hit = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fence = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
		if (fence) {
			hit = true;
			const code: string[] = [];
			while (++i < lines.length && !/^```\s*$/.test(lines[i]!)) code.push(lines[i]!);
			const text = code.join('\n');
			out.push({ type: 'code', data: { language: fence[1] ?? '' }, runs: text ? [{ text }] : [] });
			continue;
		}
		if (/^---+\s*$/.test(line)) {
			hit = true;
			out.push({ type: 'divider' });
			continue;
		}
		let [type, body, data]: [string, string, Record<string, unknown>?] = [
			defaultType,
			line,
			undefined
		];
		for (const [re, fn] of MD_LINES) {
			const m = line.match(re);
			if (m) {
				[type, body, data] = fn(m);
				hit = true;
				break;
			}
		}
		const runs: ContentRun[] = [];
		if (body) {
			INLINE_MD.lastIndex = 0;
			let last = 0;
			let m: RegExpExecArray | null;
			while ((m = INLINE_MD.exec(body))) {
				if (m.index > last) runs.push({ text: body.slice(last, m.index) });
				if (m[8] !== undefined && m[9] !== undefined)
					runs.push({ text: m[8], marks: { link: m[9] } });
				else {
					const k = MD_MARKS.findIndex((_, j) => m![j + 2] !== undefined);
					if (k >= 0) runs.push({ text: m[k + 2]!, marks: { [MD_MARKS[k]!]: true } });
				}
				hit = true;
				last = m.index + m[0].length;
			}
			if (last < body.length) runs.push({ text: body.slice(last) });
		}
		out.push({ type, ...(data ? { data } : {}), runs });
	}
	return hit ? out : null;
};

const spliceRuns = (
	tx: Tx,
	id: BlockId,
	off: number,
	runs?: readonly ContentRun[],
	strip = false
): number => {
	for (const r of runs ?? []) {
		if ('atom' in r) {
			if (!strip) tx.splice(id, off++, 0, { id: r.id, type: r.type, data: r.data });
		} else {
			tx.splice(id, off, 0, r.text, strip ? undefined : r.marks);
			off += r.text.length;
		}
	}
	return off;
};

const insertSpecsInTx = (
	editor: Editor,
	tx: Tx,
	rawSpecs: readonly BlockSpec[],
	preRange: { start: Point; end: Point } | null = editor.selection?.kind === 'range'
		? orderedRange(tx.doc, editor.selection)
		: null,
	at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx))
): boolean => {
	const d = tx.doc;
	const pos = d.positionOf(at.block);
	const blk = d.block(at.block);
	const parent = pos?.parent ?? null;
	const specs = rawSpecs.map((s) =>
		cloneSpec(editor, s, parent ? (d.block(parent)?.type ?? null) : null)
	);
	const endId = preRange?.end.block;
	const mergedEnd =
		!!endId &&
		endId !== at.block &&
		tx.ops.some((o) => o.op === 'merge' && o.from === endId && o.into === at.block);
	const trailing =
		preRange && (endId === at.block || mergedEnd) ? d.lengthOf(endId!) - preRange.end.offset : 0;
	const emptyDef =
		blk?.type === editor.defaultBlockType &&
		(preRange ? !at.offset && !trailing : !d.lengthOf(at.block)) &&
		!d.children(at.block).length;
	const role = roleOfBlock(editor, at.block, d);
	if (
		!emptyDef &&
		at.offset > 0 &&
		trailing > 0 &&
		!(role?.void || role?.island || role?.container)
	)
		tx.split(at.block, at.offset);
	const idx = pos
		? pos.index + (emptyDef || (!at.offset && trailing > 0) ? 0 : 1)
		: d.children(null).length;
	const lastId = tx.insert(parent, idx, specs).at(-1);
	if (emptyDef) tx.remove([at.block], false);
	if (lastId) {
		const r = roleOfBlock(editor, lastId, d);
		tx.select(
			r?.void || r?.container
				? { kind: 'blocks', ids: [lastId] }
				: caret(lastId, d.lengthOf(lastId))
		);
	}
	return true;
};

const insertLinesInTx = (
	editor: Editor,
	tx: Tx,
	at: Point,
	lines: readonly BlockSpec[],
	preRange: { start: Point; end: Point } | null,
	selectRange: boolean
): boolean => {
	const d = tx.doc;
	const blk = d.block(at.block);
	const role = blk && editor.roleOf(blk.type);
	const finish = (end: Point) => (
		tx.select(selectRange ? rangeSelection(at, end) : caret(end.block, end.offset)),
		true
	);
	if (role?.island || role?.void) {
		let off = at.offset;
		lines.forEach((l, i) => {
			if (i) tx.splice(at.block, off++, 0, '\n');
			off = spliceRuns(
				tx,
				at.block,
				off,
				l.children?.length ? flattenRuns(l) : l.runs,
				blk?.type === 'code'
			);
		});
		return finish({ block: at.block, offset: off });
	}
	if (lines.some((l) => l.children?.length))
		return insertSpecsInTx(editor, tx, lines, preRange, at);
	const first = lines[0]!;
	if (
		!selectRange &&
		blk?.type === editor.defaultBlockType &&
		!d.lengthOf(at.block) &&
		first.type !== editor.defaultBlockType
	) {
		tx.patch(at.block, { type: first.type, ...(first.data ? { data: first.data } : {}) });
	}
	const off = spliceRuns(tx, at.block, at.offset, first.runs);
	if (lines.length === 1) return finish({ block: at.block, offset: off });
	const last = lines.at(-1)!;
	const tail = off < d.lengthOf(at.block);
	const tailId = tx.split(at.block, off, !tail && last.type ? last.type : editor.defaultBlockType);
	if (!tail && hasKeys(last.data)) tx.patch(tailId, { data: last.data });
	const pos = d.positionOf(at.block);
	const mid = lines.slice(1, -1);
	if (mid.length)
		tx.insert(pos?.parent ?? null, pos ? pos.index + 1 : d.children(null).length, mid);
	return finish({ block: tailId, offset: spliceRuns(tx, tailId, 0, last.runs) });
};

/** Move (or with `copy`, duplicate) a text range to `to` in one atomic undoable transaction, selecting the result. */
export const moveTextRange = (
	editor: Editor,
	start: Point,
	end: Point,
	to: Point,
	copy = false
): boolean => {
	const { doc } = editor;
	if (![start, end, to].every((p) => doc.block(p.block))) return false;
	if (!copy && comparePoint(doc, start, to) <= 0 && comparePoint(doc, to, end) <= 0) return false;
	const lines = blocksInRange(doc, start, end).flatMap((id): BlockSpec[] => {
		const b = doc.block(id);
		if (!b || editor.roleOf(b.type)?.container) return [];
		const sliced = sliceRuns(
			b.runs,
			id === start.block ? start.offset : 0,
			id === end.block ? end.offset : doc.lengthOf(id)
		);
		const runs = copy ? sliced.map((r) => ('atom' in r ? { ...r, id: nextId('a') } : r)) : sliced;
		return [
			{
				type: b.type,
				...(hasKeys(b.data) ? { data: { ...b.data } } : {}),
				...(runs.length ? { runs } : {})
			}
		];
	});
	if (!lines.length || (lines.length === 1 && !lines[0]!.runs?.length)) return false;
	const afterEnd = !copy && to.block === end.block && to.offset > end.offset;
	editor.backend.stopCapturing();
	const ok = !!editor.transact((tx) => {
		if (!copy) deleteRangeInTx(tx, start, end, editor);
		const merged = start.block === end.block || !tx.doc.block(end.block);
		const at = afterEnd
			? {
					block: merged ? start.block : end.block,
					offset: to.offset + (merged ? start.offset : 0) - end.offset
				}
			: to;
		return insertLinesInTx(editor, tx, at, lines, null, true);
	});
	editor.backend.stopCapturing();
	return ok;
};

/** Paste plain text, HTML, lossless Edytor fragments, URLs, or files from a DataTransfer. */
export const pasteDataTransfer = (
	editor: Editor,
	dt: DataTransfer,
	opts?: { plainOnly?: boolean }
): boolean => {
	const plainOnly = Boolean(opts?.plainOnly);
	if (!plainOnly && dt.files?.length && filePasteHandlers.get(editor)?.(editor, [...dt.files]))
		return true;

	const rawFrag = plainOnly ? '' : dt.getData(EDYTOR_FRAGMENT_MIME);
	if (rawFrag) {
		try {
			const parsedFrag = JSON.parse(rawFrag);
			if (Array.isArray(parsedFrag) && parsedFrag.length) {
				return !!editor.transact((tx) => insertSpecsInTx(editor, tx, parsedFrag as BlockSpec[]));
			}
		} catch {
			// Fall through to HTML/plain paste
		}
	}

	const html = plainOnly ? '' : dt.getData('text/html');
	const plain =
		dt.getData('text/plain') ||
		dt
			.getData('text/uri-list')
			.split(/\r?\n/)
			.find((l) => l.trim() && l.trim()[0] !== '#')
			?.trim() ||
		'';
	const trimmed = plain.trim();

	const sel = editor.selection;
	if (
		!plainOnly &&
		URL_RE.test(trimmed) &&
		(!html || html.replace(/<[^>]+>/g, '').trim() === trimmed) &&
		sel?.kind === 'range'
	) {
		const r = orderedRange(editor.doc, sel);
		const blk = r ? editor.doc.block(r.start.block) : undefined;
		if (blk && blk.type !== 'code') {
			if (!isCollapsed(sel)) return setMark(editor, 'link', trimmed);
			const wasEmpty =
				blk.type === editor.defaultBlockType &&
				!editor.doc.lengthOf(blk.id) &&
				!editor.doc.children(blk.id).length;
			let targetId: BlockId | null = null;
			const ok = !!editor.transact((tx) => {
				const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
				targetId = at.block;
				tx.splice(at.block, at.offset, 0, trimmed, { link: trimmed });
				tx.select(caret(at.block, at.offset + trimmed.length, {}));
				return true;
			});
			if (ok && wasEmpty && targetId)
				for (const fn of urlPasteListeners.get(editor) ?? [])
					fn({ blockId: targetId, url: trimmed });
			return ok;
		}
	}

	const defType = editor.defaultBlockType;
	const parsed = html ? parseHtmlToBlocks(html, defType) : [];
	const inCode = sel?.kind === 'range' && editor.doc.block(sel.anchor.block)?.type === 'code';
	const rawLines: BlockSpec[] = parsed.length
		? parsed
		: (!plainOnly && !inCode && plain && parseMarkdown(plain, defType)) ||
			(plain
				? plain
						.replace(/\r\n?/g, '\n')
						.split('\n')
						.map((text) => ({ type: defType, runs: text ? [{ text }] : [] }))
				: []);
	const lines = rawLines.map((s) =>
		editor.blocks.has(s.type)
			? s
			: { type: defType, runs: s.children?.length ? flattenRuns(s) : s.runs }
	);
	if (!lines.length) return false;
	return !!editor.transact((tx) => {
		if (editor.selection?.kind === 'blocks' && editor.selection.ids.length) {
			const p = tx.doc.positionOf(editor.selection.ids[0]!);
			if (p) {
				tx.remove(editor.selection.ids, false);
				const last = tx.insert(p.parent, p.index, lines).at(-1);
				if (last) tx.select(caret(last, tx.doc.lengthOf(last)));
				return true;
			}
		}
		const preRange =
			editor.selection?.kind === 'range' ? orderedRange(tx.doc, editor.selection) : null;
		return insertLinesInTx(
			editor,
			tx,
			ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx)),
			lines,
			preRange,
			false
		);
	});
};
