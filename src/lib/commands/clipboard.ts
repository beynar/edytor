import { isArr, newSet } from '../utils/collections.js';
import {
	blockDef,
	defaultTypeOf,
	edDoc,
	selectionOf,
	roleFor,
	runCommand,
	blockLength,
	blockOf,
	blockOrder,
	blockPosition,
	childrenOf,
	parentOfBlock
} from '../core/access.js';
import { isStructuralChild } from '../core/editor.js';
import {
	addListener,
	stringify,
	blockToSpec,
	clone,
	hasKeys,
	isObj,
	nextId,
	portSetter,
	portsOf,
	pruneMoveIds,
	runsLen,
	sliceRuns,
	str
} from '../core/local.js';
import {
	blocksInRange,
	blocksSelection,
	caret,
	comparePoint,
	isBlocks,
	isCollapsed,
	isRange,
	orderedRange,
	rangeSelection,
	selectCaret,
	point
} from '../core/selection.js';
import type {
	BlockId,
	BlockRecord,
	BlockSpec,
	ContentRun,
	DocView,
	Editor,
	Marks,
	Op,
	Point,
	Selection,
	Tx
} from '../core/types.js';
import {
	blockType,
	deleteRangeInTx,
	deleteSelectionInTx,
	ensureCaretInTx,
	inheritableMarks,
	isAtomRun,
	isEmptyLeaf,
	isSpecialRole,
	removedIds,
	runIsolated,
	setMark,
	spanBounds,
	txRm,
	unhangEditorRange
} from './text.js';

export const EDYTOR_FRAGMENT_MIME = 'application/x-edytor-fragment';
const MIME_PLAIN = 'text/plain';
const MIME_HTML = 'text/html';
const FRAG_MIME = EDYTOR_FRAGMENT_MIME;
export const SAFE_HREF = /^(https?:|mailto:|\/(?!\/)|#)/i;
export { isObj };

export const registerFilePasteHandler =
	portSetter<(editor: Editor, files: readonly File[]) => boolean>('filePaste');

export type TableClipboardPort = {
	parsePlain?(text: string): BlockSpec[] | undefined;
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
	): { plain: string; html: string; fragment?: string } | null;
};
export const registerTableClipboard = portSetter<TableClipboardPort>('tblClip');
const getTblClip = (p: Record<string, unknown>) => p.tblClip as TableClipboardPort | undefined;
export const registerPlainPasteParser =
	portSetter<(plain: string, defaultType: string) => BlockSpec[] | null>('plainParse');

type UrlPasteListener = (detail: { blockId: BlockId; url: string }) => void;
export const onUrlPaste = (editor: Editor, fn: UrlPasteListener): (() => void) =>
	addListener((portsOf(editor).urlPaste ??= newSet()) as Set<UrlPasteListener>)(fn);

export type HtmlCodecPort = {
	parse(html: string, defaultType: string): BlockSpec[];
	wrap(b: BlockRecord, inner: string): string;
	slice(b: BlockRecord, from: number, to: number): { plain: string; html: string };
};
export const registerHtmlCodec = portSetter<HtmlCodecPort>('html');

export const escHtml = (s: string) =>
	s.replace(/[&<>"]/g, (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[c]};`);

export const flattenRuns = (spec: BlockSpec, out: ContentRun[] = []): ContentRun[] => (
	spec.runs?.[0] && (out[0] && out.push({ text: '\n' }), out.push(...spec.runs)),
	spec.children?.forEach((c) => flattenRuns(c, out)),
	out
);

const unhangSel = (editor: Editor, doc: DocView, sel: Selection) =>
	unhangEditorRange(editor, orderedRange(doc, sel)!);

export const cloneSpec = (
	editor: Editor,
	spec: BlockSpec,
	parentType?: string | null
): BlockSpec => {
	const { type: rt, runs: sr, children: ch, data } = spec ?? {},
		def = defaultTypeOf(editor),
		raw = str(rt) || def,
		ok =
			blockDef(editor, raw) &&
			(!isStructuralChild(editor, raw) ||
				blockDef(editor, parentType as string)?.defaultChild === raw),
		type = ok ? raw : def,
		runs =
			isArr(sr) &&
			sr.filter(isObj).map((r): ContentRun => {
				if (r.atom)
					return {
						atom: true,
						id: nextId('a'),
						type: str(r.type),
						data: isObj(r.data) ? clone(r.data) : {}
					};
				const marks = inheritableMarks((isObj(r.marks) && r.marks) as Marks);
				if (marks.link && !SAFE_HREF.test(str(marks.link))) delete marks.link;
				return { text: str(r.text), ...(hasKeys(marks) && { marks }) };
			});
	return {
		id: nextId(),
		type,
		...(ok && isObj(data) && { data: clone(data) }),
		...((runs as ContentRun[] | undefined)?.[0] && { runs: runs as ContentRun[] }),
		...(isArr(ch) && ch[0] && { children: ch.map((c) => cloneSpec(editor, c, type)) })
	};
};

/** Serialize the current selection to plain text, HTML, and lossless Edytor JSON fragment. */
export const serializeSelection = (
	editor: Editor
): { plain: string; html: string; fragment?: string } | null => {
	const doc = edDoc(editor),
		sel = selectionOf(editor);
	if (!sel) return null;
	const isBlk = isBlocks(sel),
		r = isBlk ? null : unhangSel(editor, doc, sel),
		ids = isBlk
			? pruneMoveIds(sel.ids, (x) => parentOfBlock(doc, x))
			: blocksInRange(doc, r!.start, r!.end),
		ports = portsOf(editor),
		codec = ports.html as HtmlCodecPort | undefined,
		def = defaultTypeOf(editor),
		sliceId = (id: BlockId) => {
			const b = blockOf(doc, id)!,
				len = blockLength(doc, id),
				[from, to] = spanBounds(r, id, len);
			let plain: string;
			return {
				b,
				w: isBlk || ids[1] || (!from && to === len && b.type !== def),
				...(codec
					? codec.slice(b, from, to)
					: {
							plain: (plain = sliceRuns(b.runs, from, to)
								.map((x) => (isAtomRun(x) ? (x.data?.title ?? x.data?.label) : x.text))
								.join('')),
							html: escHtml(plain)
						})
			};
		};
	let parts: ReturnType<typeof sliceId>[];
	return (
		getTblClip(ports)?.serialize(editor, ids, sliceId) ?? {
			plain: (parts = ids.map(sliceId)).map((s) => s.plain).join('\n'),
			html: parts
				.map(({ b, w, html }) => (w ? (codec?.wrap(b, html) ?? `<p>${html}</p>`) : html))
				.join(''),
			...(isBlk && ids[0] && { fragment: stringify(ids.map((id) => blockToSpec(doc, id)!)) })
		}
	);
};

export const writeSelectionToTransfer = (editor: Editor, dt?: DataTransfer | null): boolean => {
	const data = dt && serializeSelection(editor);
	if (!data) return false;
	dt.setData(MIME_PLAIN, data.plain);
	dt.setData(MIME_HTML, data.html);
	if (data.fragment) dt.setData(FRAG_MIME, data.fragment);
	return true;
};

const hasMerge = (ops: readonly Op[], from: BlockId, into: BlockId) =>
	ops.some(
		(o) => (o as { from?: BlockId }).from === from && (o as { into?: BlockId }).into === into
	);

export const spliceRuns = (
	tx: Tx,
	id: BlockId,
	off: number,
	runs?: readonly ContentRun[],
	strip?: boolean
): number => {
	for (const r of runs ?? []) {
		if (isAtomRun(r)) {
			if (!strip) tx.splice(id, off++, 0, r);
		} else {
			tx.splice(id, off, 0, r.text, strip ? undefined : r.marks);
			off += r.text.length;
		}
	}
	return off;
};

const findInsertOp = (tx: Tx, id: BlockId) =>
	!blockOf(tx.doc, id)
		? (tx.ops.find((o) => o.op === 'insert' && o.blocks.some((b) => b.id === id)) as
				| Extract<Op, { op: 'insert' }>
				| undefined)
		: undefined;

export const selectTail = (
	editor: Editor,
	tx: Tx,
	lastId?: BlockId,
	splitTailId?: BlockId | null
): true => {
	if (lastId) {
		const d = tx.doc,
			spec = findInsertOp(tx, lastId)?.blocks.find((b) => b.id === lastId),
			r = roleFor(editor, (spec?.type ?? blockType(d, lastId))!);
		tx.select(
			r?.void && splitTailId
				? caret(splitTailId, 0)
				: isSpecialRole(r)
					? blocksSelection([lastId])
					: caret(lastId, spec ? runsLen(spec.runs ?? []) : blockLength(d, lastId))
		);
	}
	return true;
};

const insertPastedInTx = (
	editor: Editor,
	tx: Tx,
	rawSpecs: readonly BlockSpec[],
	asBlocks?: boolean,
	optAt?: Point
): boolean => {
	const d = tx.doc,
		def = defaultTypeOf(editor),
		sel = selectionOf(editor),
		ports = portsOf(editor),
		cloneFor = (p: BlockId | null) => rawSpecs.map((s) => cloneSpec(editor, s, blockType(d, p))),
		isComplex =
			asBlocks || rawSpecs.some((s) => s.children?.[0] || isSpecialRole(roleFor(editor, s.type))),
		tblPaste = (id: BlockId) => getTblClip(ports)?.paste(editor, tx, id, rawSpecs, isComplex);
	if (!optAt && isBlocks(sel)) {
		const id0 = blockOrder(d).find((id) => sel.ids.includes(id)) ?? sel.ids[0]!;
		if (tblPaste(id0)) return true;
		const p = blockPosition(d, id0)!;
		return (
			txRm(tx, sel.ids),
			selectTail(
				editor,
				tx,
				tx.insert(p.parent, p.index, asBlocks ? cloneFor(p.parent) : rawSpecs).at(-1)
			)
		);
	}
	const preEnd = !optAt && sel && unhangSel(editor, d, sel).end,
		at = optAt ?? ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx, true));
	let { block: ab, offset: ao } = at;
	const insOp = findInsertOp(tx, ab),
		bt = insOp ? insOp.blocks[0]!.type : blockType(d, ab),
		bDef = blockDef(editor, bt),
		role = bDef?.role,
		isVoid = role?.void;

	if (tblPaste(ab)) return true;

	const finish = (b: BlockId, o: number): true => (
		tx.select(optAt ? rangeSelection(at, point(b, o)) : caret(b, o)),
		true
	);
	if (role?.island || (isVoid && bDef?.hasCaption)) {
		rawSpecs.forEach((l, i) => {
			if (i) tx.splice(ab, ao++, 0, '\n');
			ao = spliceRuns(tx, ab, ao, flattenRuns(l), bt === 'code');
		});
		return finish(ab, ao);
	}
	const pos = blockPosition(d, ab),
		parent = (insOp ?? pos)?.parent ?? null,
		rmSet = pos ? removedIds(tx) : undefined,
		posIdx = insOp
			? insOp.index
			: pos
				? pos.index -
					childrenOf(d, parent)
						.slice(0, pos.index)
						.filter((c) => rmSet!.has(c)).length
				: -1,
		atLen = blockLength(d, ab),
		afterIdx = posIdx < 0 ? childrenOf(d).length : posIdx + 1,
		first = rawSpecs[0]!,
		isDef = bt === def,
		retype = !optAt && isDef && !ao && first.type !== def && (!atLen || rawSpecs[1]);
	if (
		isComplex ||
		isVoid ||
		(retype &&
			(ports.review as { canRetype?(id: string): boolean } | undefined)?.canRetype?.(ab) === false)
	) {
		const endId = preEnd && preEnd.block,
			trailing =
				endId && (endId === ab || hasMerge(tx.ops, endId, ab))
					? blockLength(d, endId) - preEnd.offset
					: 0,
			emptyDef = isDef && (preEnd ? !ao && !trailing : !atLen) && !childrenOf(d, ab)[0],
			splitTailId = (ao && trailing && !isVoid && tx.split(ab, ao)) as BlockId | undefined,
			idx = posIdx >= 0 && (emptyDef || (!ao && trailing)) ? posIdx : afterIdx,
			lastId = tx.insert(parent, idx, cloneFor(parent)).at(-1);
		if (emptyDef) txRm(tx, [ab]);
		return selectTail(editor, tx, lastId, splitTailId);
	}

	if (retype) tx.patch(ab, { type: first.type, data: first.data });
	ao = spliceRuns(tx, ab, ao, first.runs);
	if (!rawSpecs[1]) return finish(ab, ao);
	const last = rawSpecs.at(-1)!,
		atEnd = ao >= atLen,
		tailId = tx.split(ab, ao, (atEnd && last.type) || def);
	if (atEnd && hasKeys(last.data)) tx.patch(tailId, { data: last.data });
	if (rawSpecs[2]) tx.insert(parent, afterIdx, rawSpecs.slice(1, -1));
	return finish(tailId, spliceRuns(tx, tailId, 0, last.runs));
};

/** Move (or with `copy`, duplicate) a text range to `to` in one atomic undoable transaction, selecting the result. */
export const moveTextRange = (
	editor: Editor,
	start: Point,
	end: Point,
	to: Point,
	copy?: boolean
): boolean => {
	const doc = edDoc(editor);
	if (![start, end, to].every((p) => blockOf(doc, p.block))) return false;
	const r = unhangEditorRange(editor, { start, end }),
		{ start: ns, end: ne } = r,
		sb = ns.block,
		{ block: eb, offset: eo } = ne;
	if (!copy && comparePoint(doc, ns, to) <= 0 && comparePoint(doc, to, ne) <= 0) return false;
	const lines = blocksInRange(doc, ns, ne).flatMap((id): BlockSpec[] => {
		const { type, data, runs: br } = blockOf(doc, id)!;
		if (roleFor(editor, type)?.container) return [];
		const sliced = sliceRuns(br, ...spanBounds(r, id, blockLength(doc, id))),
			runs = copy ? sliced.map((x) => (isAtomRun(x) ? { ...x, id: nextId('a') } : x)) : sliced;
		return [{ type, ...(hasKeys(data) && { data }), runs }];
	});
	if (!lines[1] && !lines[0]?.runs?.[0]) return false;
	return runIsolated(editor, (tx) => {
		if (!copy) deleteRangeInTx(tx, ns, ne, editor);
		const merged = sb === eb || hasMerge(tx.ops, eb, sb),
			at =
				!copy && to.block === eb && to.offset > eo
					? point(merged ? sb : eb, to.offset + (merged ? ns.offset : 0) - eo)
					: to;
		return insertPastedInTx(editor, tx, lines, false, at);
	});
};

/** Paste plain text, HTML, lossless Edytor fragments, URLs, or files from a DataTransfer. */
export const pasteDataTransfer = (
	editor: Editor,
	dt: DataTransfer,
	opts?: { plainOnly?: boolean }
): boolean => {
	const ports = portsOf(editor),
		rich = !opts?.plainOnly,
		paste = (specs: readonly BlockSpec[], asBlocks?: boolean) =>
			runCommand(editor, (tx) => insertPastedInTx(editor, tx, specs, asBlocks));
	const files = dt.files;
	if (
		rich &&
		files?.[0] &&
		(ports.filePaste as ((e: Editor, f: readonly File[]) => boolean) | undefined)?.(editor, [
			...files
		])
	)
		return true;

	const get = (t: string) => dt.getData(t),
		rawFrag = rich && get(FRAG_MIME);
	if (rawFrag) {
		try {
			const parsedFrag = JSON.parse(rawFrag);
			if (isArr(parsedFrag) && parsedFrag[0]) return paste(parsedFrag as BlockSpec[], true);
		} catch {
			/* fall through */
		}
	}

	const html = rich && get(MIME_HTML),
		plain = get(MIME_PLAIN) || get('text/uri-list').match(/^\s*([^#\s].*?)\s*$/m)?.[1] || '',
		trimmed = plain.trim(),
		doc = edDoc(editor),
		sel = selectionOf(editor),
		defType = defaultTypeOf(editor);
	if (
		rich &&
		/^https?:\/\/\S+$/i.test(trimmed) &&
		(!html || html.replace(/<[^>]+>/g, '').trim() === trimmed) &&
		isRange(sel)
	) {
		const bt = blockType(doc, orderedRange(doc, sel)!.start.block);
		if (bt && bt !== 'code') {
			if (!isCollapsed(sel)) return setMark(editor, 'link', trimmed);
			const { block: b, offset: o } = sel.anchor,
				wasEmpty = bt === defType && isEmptyLeaf(doc, b),
				ok = runCommand(
					editor,
					(tx) => (
						tx.splice(b, o, 0, trimmed, { link: trimmed }),
						selectCaret(tx, b, o + trimmed.length, {})
					)
				);
			if (wasEmpty && ok)
				(ports.urlPaste as Set<UrlPasteListener> | undefined)?.forEach((fn) =>
					fn({ blockId: b, url: trimmed })
				);
			return ok;
		}
	}

	const codec = ports.html as HtmlCodecPort | undefined,
		parsed = html && codec?.parse(html, defType),
		DP = globalThis.DOMParser,
		fallbackText =
			plain || (!codec && html && DP && new DP().parseFromString(html, MIME_HTML).body.textContent),
		rawLines = (((parsed as BlockSpec[] | undefined)?.[0] && parsed) ||
			(fallbackText &&
				(getTblClip(ports)?.parsePlain?.(fallbackText) ||
					(rich &&
						blockType(doc, (sel as { anchor?: Point } | null)?.anchor?.block) !== 'code' &&
						(ports.plainParse as ((p: string, d: string) => BlockSpec[] | null) | undefined)?.(
							fallbackText,
							defType
						)) ||
					fallbackText
						.split(/\r\n?|\n/)
						.map((text) => ({ type: defType, runs: text ? [{ text }] : [] }))))) as
			| BlockSpec[]
			| false
			| '';
	return (
		!!(rawLines as BlockSpec[])?.[0] &&
		paste(
			(rawLines as BlockSpec[]).map((s) =>
				blockDef(editor, s.type) ? s : { type: defType, runs: flattenRuns(s) }
			)
		)
	);
};
