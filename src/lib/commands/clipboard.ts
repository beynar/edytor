import { isStructuralChild } from '../core/editor.js';
import { blockToSpec, hasKeys, nextId, portsOf, pruneMoveIds, sliceRuns } from '../core/local.js';
import {
	blocksInRange,
	blocksSelection,
	caret,
	comparePoint,
	isCollapsed,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type {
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
	setMark,
	unhangEditorRange
} from './text.js';

export const EDYTOR_FRAGMENT_MIME = 'application/x-edytor-fragment';
const SAFE_HREF = /^(?:https?:|mailto:|\/(?!\/)|#)/i;

export const registerFilePasteHandler = (
	editor: Editor,
	fn: (editor: Editor, files: readonly File[]) => boolean
): void => {
	portsOf(editor).filePaste = fn;
};

export type TableClipboardPort = {
	paste(
		editor: Editor,
		tx: Tx,
		blockId: BlockId,
		rawSpecs: readonly BlockSpec[],
		isComplex: boolean
	): boolean;
	serialize(
		editor: Editor,
		ids: readonly BlockId[],
		sliceId: (id: BlockId) => { plain: string; html: string }
	): { plain: string; html: string } | null;
};
export const registerTableClipboard = (editor: Editor, port: TableClipboardPort): void => {
	portsOf(editor).tblClip = port;
};

export const registerPlainPasteParser = (
	editor: Editor,
	fn: (plain: string, defaultType: string) => BlockSpec[] | null
): void => {
	portsOf(editor).plainParse = fn;
};

type UrlPasteListener = (detail: { blockId: BlockId; url: string }) => void;
export const onUrlPaste = (editor: Editor, fn: UrlPasteListener): (() => void) => {
	const p = portsOf(editor);
	const set =
		(p.urlPaste as Set<UrlPasteListener> | undefined) ??
		((p.urlPaste = new Set<UrlPasteListener>()) as Set<UrlPasteListener>);
	set.add(fn);
	return () => set.delete(fn);
};

export type HtmlCodecPort = {
	parse(html: string, defaultType: string): BlockSpec[];
	wrap(b: BlockRecord, inner: string): string;
	slice(b: BlockRecord, from: number, to: number): { plain: string; html: string };
};
export const registerHtmlCodec = (editor: Editor, codec: HtmlCodecPort): void => {
	portsOf(editor).html = codec;
};

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]!);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

export const flattenRuns = (spec: BlockSpec): ContentRun[] => {
	const out: ContentRun[] = [];
	const visit = (s: BlockSpec) => {
		if (s.runs?.length) (out.length && out.push({ text: '\n' }), out.push(...s.runs));
		for (const c of s.children ?? []) visit(c);
	};
	visit(spec);
	return out;
};

const plainSlice = (b: BlockRecord, from: number, to: number) => {
	const plain = sliceRuns(b.runs, from, to)
		.map((r) => ('atom' in r ? String(r.data?.title ?? r.data?.label ?? '') : r.text))
		.join('');
	return { plain, html: escHtml(plain) };
};

export const cloneSpec = (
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
				if (!obj(r)) return [];
				if (r.atom)
					return [
						{
							atom: true,
							id: nextId('a'),
							type: str(r.type),
							data: obj(r.data) ? structuredClone(r.data) : {}
						}
					];
				const marks = obj(r.marks) ? inheritableMarks(r.marks as Marks) : {};
				if (marks.link !== undefined && !SAFE_HREF.test(str(marks.link))) delete marks.link;
				const text = str(r.text);
				return [hasKeys(marks) ? { text, marks } : { text }];
			})
		: undefined;
	const children = Array.isArray(spec?.children)
		? spec.children.map((c) => cloneSpec(editor, c, type))
		: undefined;
	return {
		id: nextId('b'),
		type,
		...(ok && obj(spec.data) ? { data: structuredClone(spec.data) } : {}),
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
	const r = isBlk ? null : unhangEditorRange(editor, orderedRange(doc, sel)!, doc);
	const ids = isBlk
		? pruneMoveIds(sel.ids, (x) => doc.parentOf(x))
		: blocksInRange(doc, r!.start, r!.end);
	const ports = portsOf(editor);
	const codec = ports.html as HtmlCodecPort | undefined;
	const sliceId = (id: BlockId) => {
		const b = doc.block(id)!;
		const len = doc.lengthOf(id);
		const from = r && id === r.start.block ? r.start.offset : 0;
		const to = r && id === r.end.block ? r.end.offset : len;
		return { b, len, from, to, ...(codec ? codec.slice(b, from, to) : plainSlice(b, from, to)) };
	};
	const tblSer =
		!isBlk && (ports.tblClip as TableClipboardPort | undefined)?.serialize(editor, ids, sliceId);
	if (tblSer) return tblSer;

	const plains: string[] = [];
	const htmls: string[] = [];
	const specs: BlockSpec[] = [];
	for (const id of ids) {
		if (!doc.block(id)) continue;
		const s = sliceId(id);
		plains.push(s.plain);
		htmls.push(
			isBlk || ids.length > 1 || (!s.from && s.to === s.len && s.b.type !== editor.defaultBlockType)
				? codec
					? codec.wrap(s.b, s.html)
					: `<p>${s.html}</p>`
				: s.html
		);
		if (isBlk) {
			const sp = blockToSpec(doc, id);
			if (sp) specs.push(sp);
		}
	}
	return {
		plain: plains.join('\n'),
		html: htmls.join(''),
		...(specs.length ? { fragment: JSON.stringify(specs) } : {})
	};
};

const URL_RE = /^https?:\/\/\S+$/i;

export const spliceRuns = (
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

export const selectTail = (
	editor: Editor,
	tx: Tx,
	lastId?: BlockId,
	splitTailId?: BlockId | null
) => {
	if (!lastId) return;
	const r = roleOfBlock(editor, lastId, tx.doc);
	tx.select(
		r?.void && splitTailId
			? caret(splitTailId, 0)
			: r?.void || r?.container
				? blocksSelection([lastId])
				: caret(lastId, tx.doc.lengthOf(lastId))
	);
};

const insertPastedInTx = (
	editor: Editor,
	tx: Tx,
	rawSpecs: readonly BlockSpec[],
	opts: { asBlocks?: boolean; selectRange?: boolean; at?: Point } = {}
): boolean => {
	const d = tx.doc;
	const def = editor.defaultBlockType;
	const sel = editor.selection;
	const cloneFor = (p: BlockId | null) => {
		const pt = p ? (d.block(p)?.type ?? null) : null;
		return rawSpecs.map((s) => cloneSpec(editor, s, pt));
	};
	if (!opts.at && !opts.selectRange && sel?.kind === 'blocks' && sel.ids.length) {
		const p = d.positionOf(sel.ids[0]!);
		if (p)
			return (
				tx.remove(sel.ids, false),
				selectTail(
					editor,
					tx,
					tx.insert(p.parent, p.index, opts.asBlocks ? cloneFor(p.parent) : rawSpecs).at(-1)
				),
				true
			);
	}
	const preRange =
		!opts.at && sel?.kind === 'range' ? unhangEditorRange(editor, orderedRange(d, sel)!, d) : null;
	const at = opts.at ?? ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx, true));
	const blk = d.block(at.block);
	const role = blk && editor.roleOf(blk.type);
	const isComplex =
		!!opts.asBlocks ||
		rawSpecs.some(
			(s) => s.children?.length || editor.roleOf(s.type)?.void || editor.roleOf(s.type)?.container
		);

	if (
		(portsOf(editor).tblClip as TableClipboardPort | undefined)?.paste(
			editor,
			tx,
			at.block,
			rawSpecs,
			isComplex
		)
	)
		return true;

	const finish = (end: Point) => (
		tx.select(opts.selectRange ? rangeSelection(at, end) : caret(end.block, end.offset)),
		true
	);
	if (role?.island || (role?.void && editor.blocks.get(blk!.type)?.hasCaption)) {
		let off = at.offset;
		rawSpecs.forEach((l, i) => {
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
	const pos = d.positionOf(at.block);
	const atLen = d.lengthOf(at.block);
	const parent = pos?.parent ?? null;
	if (isComplex || role?.void) {
		const endId = preRange?.end.block;
		const mergedEnd =
			!!endId &&
			endId !== at.block &&
			tx.ops.some((o) => o.op === 'merge' && o.from === endId && o.into === at.block);
		const trailing =
			preRange && (endId === at.block || mergedEnd) ? d.lengthOf(endId!) - preRange.end.offset : 0;
		const emptyDef =
			blk?.type === def &&
			(preRange ? !at.offset && !trailing : !atLen) &&
			!d.children(at.block).length;
		const splitTailId =
			!emptyDef && at.offset > 0 && trailing > 0 && !role?.void
				? tx.split(at.block, at.offset)
				: null;
		const idx = pos
			? pos.index + +!(emptyDef || (!at.offset && trailing > 0))
			: d.children(null).length;
		const lastId = tx.insert(parent, idx, cloneFor(parent)).at(-1);
		if (emptyDef) tx.remove([at.block], false);
		return (selectTail(editor, tx, lastId, splitTailId), true);
	}

	const first = rawSpecs[0]!;
	if (
		!opts.selectRange &&
		blk?.type === def &&
		!at.offset &&
		first.type !== def &&
		(!atLen || rawSpecs.length > 1)
	)
		tx.patch(at.block, { type: first.type, ...(first.data ? { data: first.data } : {}) });
	const off = spliceRuns(tx, at.block, at.offset, first.runs);
	if (rawSpecs.length === 1) return finish({ block: at.block, offset: off });
	const last = rawSpecs.at(-1)!;
	const tail = off < atLen;
	const tailId = tx.split(at.block, off, !tail && last.type ? last.type : def);
	if (!tail && hasKeys(last.data)) tx.patch(tailId, { data: last.data });
	const mid = rawSpecs.slice(1, -1);
	if (mid.length) tx.insert(parent, pos ? pos.index + 1 : d.children(null).length, mid);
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
	const norm = unhangEditorRange(editor, { start, end }, doc);
	if (!copy && comparePoint(doc, norm.start, to) <= 0 && comparePoint(doc, to, norm.end) <= 0)
		return false;
	const lines = blocksInRange(doc, norm.start, norm.end).flatMap((id): BlockSpec[] => {
		const b = doc.block(id);
		if (!b || editor.roleOf(b.type)?.container) return [];
		const sliced = sliceRuns(
			b.runs,
			id === norm.start.block ? norm.start.offset : 0,
			id === norm.end.block ? norm.end.offset : doc.lengthOf(id)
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
	const afterEnd = !copy && to.block === norm.end.block && to.offset > norm.end.offset;
	editor.backend.stopCapturing();
	const ok = !!editor.transact((tx) => {
		if (!copy) deleteRangeInTx(tx, norm.start, norm.end, editor);
		const merged = norm.start.block === norm.end.block || !tx.doc.block(norm.end.block);
		const at = afterEnd
			? {
					block: merged ? norm.start.block : norm.end.block,
					offset: to.offset + (merged ? norm.start.offset : 0) - norm.end.offset
				}
			: to;
		return insertPastedInTx(editor, tx, lines, { at, selectRange: true });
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
	const ports = portsOf(editor);
	const plainOnly = Boolean(opts?.plainOnly);
	if (
		!plainOnly &&
		dt.files?.length &&
		(ports.filePaste as ((e: Editor, f: readonly File[]) => boolean) | undefined)?.(editor, [
			...dt.files
		])
	)
		return true;

	const rawFrag = plainOnly ? '' : dt.getData(EDYTOR_FRAGMENT_MIME);
	if (rawFrag) {
		try {
			const parsedFrag = JSON.parse(rawFrag);
			if (Array.isArray(parsedFrag) && parsedFrag.length)
				return !!editor.transact((tx) =>
					insertPastedInTx(editor, tx, parsedFrag as BlockSpec[], { asBlocks: true })
				);
		} catch {
			/* fall through */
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
	const { doc, selection: sel, defaultBlockType: defType } = editor;
	if (
		!plainOnly &&
		URL_RE.test(trimmed) &&
		(!html || html.replace(/<[^>]+>/g, '').trim() === trimmed) &&
		sel?.kind === 'range'
	) {
		const r = orderedRange(doc, sel);
		const blk = r ? doc.block(r.start.block) : undefined;
		if (blk && blk.type !== 'code') {
			if (!isCollapsed(sel)) return setMark(editor, 'link', trimmed);
			const wasEmpty =
				blk.type === defType && !doc.lengthOf(blk.id) && !doc.children(blk.id).length;
			const targetId = editor.transact((tx) => {
				const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx, true));
				tx.splice(at.block, at.offset, 0, trimmed, { link: trimmed });
				tx.select(caret(at.block, at.offset + trimmed.length, {}));
				return at.block;
			});
			if (wasEmpty && targetId)
				for (const fn of (ports.urlPaste as Set<UrlPasteListener> | undefined) ?? [])
					fn({ blockId: targetId, url: trimmed });
			return !!targetId;
		}
	}

	const parsed = html
		? ((ports.html as HtmlCodecPort | undefined)?.parse(html, defType) ?? [])
		: [];
	const fallbackText =
		!parsed.length && !plain && html && typeof DOMParser !== 'undefined'
			? (new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '')
			: plain;
	const inCode = sel?.kind === 'range' && doc.block(sel.anchor.block)?.type === 'code';
	const rawLines: BlockSpec[] = parsed.length
		? parsed
		: (!plainOnly &&
				!inCode &&
				fallbackText &&
				(ports.plainParse as ((p: string, d: string) => BlockSpec[] | null) | undefined)?.(
					fallbackText,
					defType
				)) ||
			(fallbackText
				? fallbackText
						.replace(/\r\n?/g, '\n')
						.split('\n')
						.map((text) => ({ type: defType, runs: text ? [{ text }] : [] }))
				: []);
	const lines = rawLines.map((s) =>
		editor.blocks.has(s.type)
			? s
			: { type: defType, runs: s.children?.length ? flattenRuns(s) : s.runs }
	);
	return !!lines.length && !!editor.transact((tx) => insertPastedInTx(editor, tx, lines));
};
