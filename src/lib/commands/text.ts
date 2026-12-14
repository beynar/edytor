import { isString, newSet } from '../utils/collections.js';
import {
	blockDef,
	defaultTypeOf,
	edDoc,
	selectionOf,
	setSelOf,
	marksAtPoint,
	roleFor,
	runCommand,
	blockIndex,
	blockLength,
	blockOf,
	blockOrder,
	blockPosition,
	blockText,
	childrenOf,
	parentOfBlock
} from '../core/access.js';
import { isEditableDef } from '../core/editor.js';
import {
	hasAncestor,
	hasKeys,
	isAtom,
	portSetter,
	portsOf,
	sameMarks,
	sliceRuns
} from '../core/local.js';
import {
	blocksInRange,
	blocksSelection,
	selectCaret,
	isBlocks,
	isCaret,
	isRange,
	orderedRange,
	rangeSelection,
	unhangRange,
	point
} from '../core/selection.js';
import type {
	AtomSpec,
	BlockId,
	BlockRecord,
	BlockRole,
	DocBackend,
	DocView,
	Editor,
	Marks,
	Point,
	Selection,
	Tx
} from '../core/types.js';

export const stopCap = (ed: Editor) => ed.backend.stopCapturing();
export const runIsolated = (editor: Editor, fn: (tx: Tx) => unknown): boolean => {
	stopCap(editor);
	const ok = runCommand(editor, fn);
	stopCap(editor);
	return ok;
};
export const isAtomRun = isAtom;
export const isSpecialRole = (r?: BlockRole, island?: boolean): boolean =>
	!!(r?.void || r?.container || (island && r?.island));
export const spanBounds = (
	r: { start: Point; end: Point } | null,
	id: BlockId,
	endDefault: number
): [number, number] => [
	r?.start.block === id ? r.start.offset : 0,
	r?.end.block === id ? r.end.offset : endDefault
];
export const isEmptyLeaf = (doc: DocView, id: BlockId): boolean =>
	!blockLength(doc, id) && !childrenOf(doc, id)[0];
export const txRm = (tx: Tx, ids: readonly BlockId[], promote?: boolean) => tx.remove(ids, promote);

export type DeleteUnit = 'char' | 'word' | 'line' | 'block';

export const findAncestor = (
	doc: DocView,
	id: BlockId,
	pred: (id: BlockId, b: BlockRecord | undefined) => boolean
): BlockId | null => {
	while ((id = parentOfBlock(doc, id)!)) if (pred(id, blockOf(doc, id))) return id;
	return null;
};

export const isDescendantOf = (doc: DocView, id: BlockId, ancestor: BlockId): boolean =>
	!!findAncestor(doc, id, (cur) => cur === ancestor);

export const blockType = (doc: DocView, id?: BlockId | null) =>
	id ? blockOf(doc, id)?.type : undefined;

export const roleOfBlock = (editor: Editor, id?: BlockId | null, doc: DocView = edDoc(editor)) =>
	roleFor(editor, blockType(doc, id)!);

export const isContainer = (editor: Editor, doc: DocView, id: BlockId | null): boolean =>
	!!roleOfBlock(editor, id, doc)?.container;

export const isVoidBlock = (
	editor: Editor,
	id: BlockId | null,
	doc: DocView = edDoc(editor)
): boolean => !!roleOfBlock(editor, id, doc)?.void;

const isEditable = (editor: Editor, doc: DocView, id: BlockId): boolean =>
	isEditableDef(blockDef(editor, blockType(doc, id)));

/** Outdent `id` inside `tx`: moves following siblings under `id` (preserving document order), then lifts `id` after its parent. */
export const outdentInTx = (editor: Editor, tx: Tx, id: BlockId): boolean => {
	const d = tx.doc,
		pos = blockPosition(d, id),
		parent = pos?.parent,
		pPos = parent && blockPosition(d, parent);
	if (!pPos || !editor.canPlace([id], pPos.parent)) return false;
	const following = childrenOf(d, parent).slice(pos.index + 1);
	if (editor.canPlace(following, id)) tx.move(following, id, childrenOf(d, id).length);
	return (tx.move([id], pPos.parent, pPos.index + 1), true);
};

export const isHiddenInToggle = (doc: DocView, id: BlockId): boolean =>
	!!findAncestor(doc, id, (_, b) => b?.type === 'toggle' && !b.data.open);

const isStop = (editor: Editor, doc: DocView, id: BlockId): boolean =>
	!isContainer(editor, doc, id) && !isHiddenInToggle(doc, id);

export const skipNonStops = (
	editor: Editor,
	ord: readonly BlockId[],
	from: number,
	dir: -1 | 1,
	doc: DocView = edDoc(editor)
): number => {
	while (ord[from] && !isStop(editor, doc, ord[from]!)) from += dir;
	return from;
};

export const unhangEditorRange = (
	editor: Editor,
	r: { start: Point; end: Point },
	doc: DocView = edDoc(editor)
): { start: Point; end: Point } => unhangRange(doc, r, (id) => isStop(editor, doc, id));

export type ShellDeletePort = {
	edgeShell(
		editor: Editor,
		doc: DocView,
		id: BlockId,
		otherId: BlockId,
		atEdge: boolean,
		dir: -1 | 1
	): BlockId | null;
	midAction(
		editor: Editor,
		doc: DocView,
		id: BlockId,
		lastId: BlockId,
		removed: ReadonlySet<BlockId>,
		ancLast: boolean
	): 'clear' | 'skip' | null;
	crossTable(
		editor: Editor,
		doc: DocView,
		curId: BlockId,
		adjId: BlockId
	): { curTable: BlockId | null; cross: boolean };
};
export const registerShellDelete = portSetter<ShellDeletePort>('shellDel');
const getShellDel = (editor?: Editor) =>
	editor && (portsOf(editor).shellDel as ShellDeletePort | undefined);
export const removedIds = (tx: Tx) =>
	newSet(
		tx.ops.flatMap((o) =>
			o.op === 'remove'
				? o.ids
				: (o as { from?: BlockId }).from
					? [(o as { from: BlockId }).from]
					: []
		)
	);

/** Delete an arbitrary single- or multi-block range inside a transaction, returning the landing point. */
export const deleteRangeInTx = (tx: Tx, start: Point, end: Point, editor?: Editor): Point => {
	const d = tx.doc,
		{ block: sb, offset: so } = start,
		eo = end.offset,
		del = (id: BlockId, from: number, n = blockLength(d, id) - from) =>
			n > 0 && (!editor || isEditable(editor, d, id)) && tx.splice(id, from, n);
	if (sb === end.block) return (del(sb, so, eo - so), start);
	const spanned = blocksInRange(d, start, end);
	if (!spanned[0]) return start;
	const firstId = spanned.shift()!,
		lastId = spanned.pop()!,
		lastType = blockType(d, lastId),
		lastRole = editor && roleFor(editor, lastType!),
		atEnd = eo >= blockLength(d, lastId),
		shell = getShellDel(editor),
		removed = newSet<BlockId>(),
		has = (id: BlockId) => removed.has(id),
		edge = (
			a: BlockId,
			b: BlockId,
			atEdge: boolean,
			dir: -1 | 1,
			from: number,
			len?: number,
			sh = shell?.edgeShell(editor!, d, a, b, atEdge, dir)
		) => (sh ? removed.add(sh) : del(a, from, len), sh),
		leadingShell = edge(firstId, lastId, !so, -1, so),
		trailingShell = edge(lastId, firstId, atEnd, 1, 0, eo);
	if (!trailingShell && atEnd && (lastRole?.island || lastRole?.void) && lastType !== 'tableCell')
		removed.add(lastId);

	for (const id of spanned) {
		if (hasAncestor(d as DocBackend, id, has) || isDescendantOf(d, firstId, id)) continue;
		const ancLast = isDescendantOf(d, lastId, id);
		let act: 'clear' | 'skip' | null | undefined;
		if (
			(ancLast && !trailingShell) ||
			(act = shell?.midAction(editor!, d, id, lastId, removed, ancLast)) === 'clear'
		)
			del(id, 0);
		else if (act !== 'skip') removed.add(id);
	}

	if (removed.size) txRm(tx, [...removed]);
	if (!trailingShell) {
		if (leadingShell) return has(lastId) ? start : point(lastId, 0);
		const kids = childrenOf(d, firstId);
		if (!so && isDescendantOf(d, lastId, firstId)) {
			const fp = blockPosition(d, firstId)!,
				lifted = kids.filter((c) => !has(c) && c !== lastId);
			if (lifted[0]) tx.move(lifted, fp.parent, fp.index + 1);
		}
		const ancCont = (id: BlockId) => findAncestor(d, id, (c) => isContainer(editor!, d, c)),
			firstType = blockType(d, firstId);
		if (
			!editor ||
			(ancCont(firstId) === ancCont(lastId) &&
				!isSpecialRole(roleFor(editor, firstType!), true) &&
				!isSpecialRole(lastRole, true))
		) {
			if (
				!so &&
				!blockLength(d, firstId) &&
				kids.every(has) &&
				parentOfBlock(d, firstId) === parentOfBlock(d, lastId) &&
				firstType !== lastType
			)
				return (txRm(tx, [firstId]), point(lastId, 0));
			tx.merge(lastId, firstId);
		}
	}
	return start;
};

const canPromote = (editor: Editor, doc: DocView, ids: readonly BlockId[]) =>
	ids.every((id) => !isContainer(editor, doc, id));

/** Delete the current selection (range or blocks), returning the resulting caret point. */
export const deleteSelectionInTx = (editor: Editor, tx: Tx, unhang?: boolean): Point | null => {
	const sel = selectionOf(editor);
	if (!sel) return null;
	const d = tx.doc;
	if (isBlocks(sel)) {
		const ids = sel.ids,
			set = newSet(ids),
			has = (id: BlockId) => set.has(id),
			promote = canPromote(editor, d, ids);
		let prev: BlockId | undefined, next: BlockId | undefined, seen: boolean | undefined;
		for (const id of blockOrder(d))
			if (has(id)) seen = true;
			else if (!isContainer(editor, d, id) && (promote || !findAncestor(d, id, has)))
				seen ? (next ??= id) : (prev = id);
		txRm(tx, ids, promote);
		return prev ? point(prev, blockLength(d, prev)) : next ? point(next, 0) : null;
	}
	let r: { start: Point; end: Point } = orderedRange(d, sel)!;
	if (unhang) r = unhangEditorRange(editor, r);
	return deleteRangeInTx(tx, r.start, r.end, editor);
};

const insertOne = (
	editor: Editor,
	tx: Tx,
	pos?: { parent: BlockId | null; index: number } | null,
	delta = 0,
	type = defaultTypeOf(editor)
) => tx.insert(pos?.parent ?? null, pos ? pos.index + delta : 0, [{ type }])[0];

/** Ensure a valid editable insertion point inside `tx`, creating a fresh default block if needed. */
export const ensureCaretInTx = (editor: Editor, tx: Tx, pt: Point | null): Point => {
	const d = tx.doc,
		editable = (id: BlockId) => isEditable(editor, d, id),
		rm = removedIds(tx),
		gone = (id?: BlockId | null) => !!id && hasAncestor(d, id, (c) => rm.has(c)),
		b = pt?.block,
		isGone = gone(b);
	if (b && !isGone && editable(b)) return pt!;
	let topId: BlockId | undefined;
	if (isGone) hasAncestor(d, b!, (id, p) => rm.has(id) && !gone(p) && !!(topId = id));
	const slotId = topId || (!isGone && isVoidBlock(editor, b ?? null, d) && b),
		pos = slotId ? blockPosition(d, slotId) : undefined;
	return point(
		(!pos &&
			!isBlocks(selectionOf(editor)) &&
			blockOrder(d).find((id) => !gone(id) && editable(id))) ||
			insertOne(editor, tx, pos, +!topId)!,
		0
	);
};

export const NON_INHERIT_MARK = /^(suggestion|comment(:|$))/;
export const clearMarksPatch = (editor: Editor): Marks => {
	const out: Marks = {};
	for (const [k] of editor.marks) if (!NON_INHERIT_MARK.test(k)) out[k] = null;
	return out;
};
export const inheritableMarks = (marks?: Marks | null): Marks => {
	const out: Marks = {};
	for (const k in marks) if (marks[k] && !NON_INHERIT_MARK.test(k)) out[k] = marks[k];
	return out;
};

const caretCarriedMarks = (
	marks?: Marks | null,
	out = inheritableMarks(marks)
): Marks | undefined => (delete out.link, delete out.code, hasKeys(out) ? out : undefined);

const eachSpan = (
	doc: DocView,
	ids: readonly BlockId[],
	r: { start: Point; end: Point } | null,
	visit: (id: BlockId, from: number, len: number) => boolean | void
) => {
	for (const id of ids) {
		const [from, to] = spanBounds(r, id, blockLength(doc, id));
		if (to > from && visit(id, from, to - from) === true) return;
	}
};

const marksInsideRange = (doc: DocView, r: { start: Point; end: Point }): Marks => {
	let pt = r.start;
	eachSpan(doc, blocksInRange(doc, pt, r.end), r, (id, from) => ((pt = point(id, from + 1)), true));
	return inheritableMarks(marksAtPoint(doc, pt));
};

/** Insert a fresh block at `(parent, index)` inside `tx` and place the caret at offset 0. */
export const insertDefaultInTx = (
	editor: Editor,
	tx: Tx,
	parent: BlockId | null,
	index: number,
	type?: string
): BlockId | undefined => {
	const id = insertOne(editor, tx, { parent, index }, 0, type);
	if (id) selectCaret(tx, id);
	return id;
};

/** Replace a block selection in place with a fresh default block at the first selected slot. */
export const replaceBlocksInTx = (
	editor: Editor,
	tx: Tx,
	ids: readonly BlockId[],
	promote?: boolean
): Point => {
	const d = tx.doc,
		sorted = [...ids].sort((a, b) => blockIndex(d, a) - blockIndex(d, b));
	txRm(tx, sorted, promote ?? canPromote(editor, d, sorted));
	return point(
		insertOne(
			editor,
			tx,
			(sorted[0] && blockPosition(d, sorted[0])) as
				| { parent: BlockId | null; index: number }
				| undefined
		)!,
		0
	);
};

const sampleActiveMarks = (doc: DocView, sel: Selection): Marks | undefined =>
	isRange(sel) ? (sel.marks ?? marksInsideRange(doc, orderedRange(doc, sel)!)) : undefined;

const insertAtSel = (editor: Editor, ins: string | AtomSpec, marks?: Marks): boolean =>
	runCommand(editor, (tx) => {
		const sel = selectionOf(editor),
			{ block, offset } = isBlocks(sel)
				? replaceBlocksInTx(editor, tx, sel.ids)
				: ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx)),
			isTxt = isString(ins),
			raw = marks ?? sampleActiveMarks(tx.doc, sel) ?? {};
		tx.splice(block, offset, 0, ins, !marks && ins === '\n' ? (caretCarriedMarks(raw) ?? {}) : raw);
		return selectCaret(
			tx,
			block,
			offset + (isTxt ? ins.length : 1),
			(!isTxt && ((sel as { marks?: Marks })?.marks ?? caretCarriedMarks(raw))) as Marks | undefined
		);
	});

/** Insert plain text at the current selection (replacing any expanded range), respecting pending/active marks. */
export const insertText = (editor: Editor, text: string, marks?: Marks): boolean =>
	!!text && insertAtSel(editor, text, marks);

/** Insert an inline atom (length 1 '\uFFFC') at the current selection, preserving active/pending marks. */
export const insertAtom: (editor: Editor, atom: AtomSpec) => boolean = insertAtSel;

const applyMark = (editor: Editor, name: string, value: unknown, toggle?: boolean): boolean => {
	const doc = edDoc(editor),
		sel = selectionOf(editor);
	if (!sel) return false;
	const match = (m?: Marks) => (value === true ? !!m?.[name] : m?.[name] === value);
	if (isCaret(sel)) {
		const cur: Marks = name ? { ...sampleActiveMarks(doc, sel) } : {},
			a = sel.anchor;
		if (name) (toggle && match(cur)) || !value ? delete cur[name] : (cur[name] = value);
		return (setSelOf(editor, rangeSelection(a, a, cur)), true);
	}
	const r = orderedRange(doc, sel),
		ids = (
			r ? blocksInRange(doc, r.start, r.end) : (sel as Extract<Selection, { kind: 'blocks' }>).ids
		).filter((id) => blockType(doc, id) !== 'code' && isEditable(editor, doc, id));
	if (toggle) {
		// bit 0: seen any, bit 1: missing on any, bit 2: seen non-ws, bit 3: missing on non-ws
		let f = 0;
		eachSpan(doc, ids, r, (id, from, len) => {
			for (const run of sliceRuns(blockOf(doc, id)!.runs, from, from + len))
				if (!isAtomRun(run)) f |= (match(run.marks) ? 1 : 3) * (/\S/.test(run.text) ? 5 : 1);
		});
		if ((f >> 2 || f) === 1) value = null;
	}
	const patch: Marks = name ? { [name]: value } : clearMarksPatch(editor);
	return runCommand(
		editor,
		(tx) => (eachSpan(doc, ids, r, (id, from, len) => tx.format(id, from, len, patch)), tx.ops[0])
	);
};

/** Toggle or set a mark over the current range or blocks selection (or stage pending marks when collapsed). */
export const toggleMark = (editor: Editor, name: string, value: unknown = true): boolean =>
	applyMark(editor, name, value, true);
/** Explicitly set a mark value (or pass `null` to clear; empty `name` clears all inheritable marks) across the selection. */
export const setMark: (editor: Editor, name: string, value: unknown) => boolean = applyMark;
export const clearMarks = (editor: Editor): boolean => applyMark(editor, '', null);

export type TextRulesPort = {
	resetData?: Record<string, Record<string, undefined>>;
	split?: (
		editor: Editor,
		tx: Tx,
		at: Point,
		blk: BlockRecord,
		len: number,
		nextType: string | undefined,
		keepMarks: Marks | undefined
	) => boolean | { type: string; data?: Record<string, unknown> };
	backIsland?: (editor: Editor, tx: Tx, p: Point, blk: BlockRecord) => boolean;
	canMergeForward?: (tx: Tx, p: Point, blk: BlockRecord) => boolean;
};
export const registerTextRules = portSetter<TextRulesPort>('textRules');
const getTextRules = (editor: Editor) => portsOf(editor).textRules as TextRulesPort | undefined;
export const resetDataOf = (editor: Editor, type: string) =>
	getTextRules(editor)?.resetData?.[type];

/** Split the block at the current selection (Enter). */
export const splitBlock = (editor: Editor, nextType?: string): boolean => {
	stopCap(editor);
	return runCommand(editor, (tx) => {
		const d = tx.doc,
			def = defaultTypeOf(editor),
			prevSel = selectionOf(editor);
		if (isBlocks(prevSel)) {
			const pos = blockPosition(d, prevSel.ids.at(-1)!);
			return pos && selectCaret(tx, insertOne(editor, tx, pos, 1, nextType)!);
		}
		const raw = deleteSelectionInTx(editor, tx),
			at = raw && ensureCaretInTx(editor, tx, raw),
			blk = at && blockOf(d, at.block);
		if (!at) return;
		if (!blk) return selectCaret(tx, at.block);
		const { block: id, offset } = at,
			{ type: bt, data: bd } = blk;
		if (roleFor(editor, bt)?.island)
			return (tx.splice(id, offset, 0, '\n'), selectCaret(tx, id, offset + 1));
		const len = blockLength(d, id),
			keepMarks = caretCarriedMarks((prevSel as { marks?: Marks }).marks),
			ruleRes = getTextRules(editor)?.split?.(editor, tx, at!, blk, len, nextType, keepMarks);
		if (ruleRes === true) return true;
		if (!nextType) {
			const hasKids = childrenOf(d, id)[0];
			if (len && !offset && hasKids)
				return (insertOne(editor, tx, blockPosition(d, id)), selectCaret(tx, id, 0, keepMarks));
			const parent = !len && bt === def && !hasKids && parentOfBlock(d, id);
			if (
				parent &&
				!isContainer(editor, d, parent) &&
				childrenOf(d, parent).at(-1) === id &&
				outdentInTx(editor, tx, id)
			)
				return selectCaret(tx, id);
		}
		const type =
				nextType ?? (ruleRes as { type?: string } | undefined)?.type ?? (offset === len ? def : bt),
			newId = tx.split(id, offset, type),
			data = ruleRes ? ruleRes.data : type === bt && hasKeys(bd) && bd;
		if (data) tx.patch(newId, { data });
		return selectCaret(tx, newId, 0, keepMarks);
	});
};

const segOf = (granularity: 'grapheme' | 'word') => new Intl.Segmenter(undefined, { granularity });
const graphemeSeg = segOf('grapheme');
const wordSeg = segOf('word');
const segEdge = (s: Intl.SegmentData | undefined, back: boolean, fb?: number) =>
	s ? s.index + (back ? 0 : s.segment.length) : fb!;
const mkStep =
	(
		fn: (str: string, offset: number, dir: -1 | 1, back: boolean, lim: number, at: number) => number
	) =>
	(str: string, offset: number, dir: -1 | 1): number => {
		const back = dir < 0,
			lim = back ? 0 : str.length;
		return (offset - lim) * dir >= 0 ? lim : fn(str, offset, dir, back, lim, offset - +back);
	};

export const stepGrapheme = mkStep((str, offset, dir, back, lim, at) =>
	str[at] === '\uFFFC' ? offset + dir : segEdge(graphemeSeg.segment(str).containing(at), back, lim)
);

export const stepLineEdge = mkStep((str, _o, _d, back, lim, at) => {
	const nl = str[back ? 'lastIndexOf' : 'indexOf']('\n', at);
	return nl < 0 ? lim : nl + +(back !== (nl === at));
});

export const stepWord = mkStep((str, offset, dir, back) => {
	const edge = stepLineEdge(str, offset, dir),
		trimmed = str
			.slice(back ? edge : offset, back ? offset : edge)
			[back ? 'trimEnd' : 'trimStart'](),
		n = trimmed.length;
	if (!n) return edge;
	const base = edge - (back ? 0 : n),
		at = back ? n - 1 : 0;
	if (trimmed[at] === '\uFFFC') return base + at + +!back;
	const segs = wordSeg.segment(trimmed),
		get = (s?: Intl.SegmentData) => segs.containing(s ? segEdge(s, back) - +back : at),
		a = get()!,
		b = a.isWordLike && get(a),
		c = (b && /['\u2019]/.test(b.segment) && get(b)) as Intl.SegmentData | undefined;
	return base + segEdge(c?.isWordLike ? c : a, back);
});

const selectCarried = (
	tx: Tx,
	pt: Point,
	raw?: Marks | null,
	d = tx.doc,
	m = caretCarriedMarks(raw)
): true =>
	selectCaret(
		tx,
		pt.block,
		pt.offset,
		(m &&
			(!blockLength(d, pt.block) || !sameMarks(caretCarriedMarks(marksAtPoint(d, pt)), m)) &&
			m) as Marks | undefined
	);

const mkDel =
	(dir: -1 | 1) =>
	(editor: Editor, unit?: DeleteUnit): boolean => {
		const sel = selectionOf(editor);
		if (!sel) return false;
		const p = isCaret(sel) && sel.anchor,
			back = dir < 0,
			inBlock = p && (back ? p.offset : p.offset < blockLength(edDoc(editor), p.block));
		if (p && !inBlock) stopCap(editor);
		return runCommand(editor, (tx) => {
			const d = tx.doc;
			if (!p) {
				const r = orderedRange(d, sel),
					at = deleteSelectionInTx(editor, tx),
					b = at?.block;
				if (b)
					!isEditable(editor, d, b) && isVoidBlock(editor, b)
						? tx.select(blocksSelection([b]))
						: selectCarried(tx, at, r && marksInsideRange(d, r));
				return true;
			}
			const { block, offset } = p;
			if (inBlock) {
				const text = blockText(d, block),
					edge = (
						{ block: () => (back ? 0 : text.length), line: stepLineEdge, word: stepWord }[
							unit as 'block' | 'line' | 'word'
						] ?? stepGrapheme
					)(text, offset, dir),
					from = back ? edge : offset;
				tx.splice(block, from, (edge - offset) * dir);
				return selectCarried(tx, point(block, from), marksAtPoint(d, point(block, from + 1)));
			}
			const blk = blockOf(d, block),
				bt = blk?.type,
				role = roleFor(editor, bt!),
				rules = getTextRules(editor);
			if (!bt || role?.void) return;
			if (role?.island) return back && rules?.backIsland?.(editor, tx, p, blk!);
			if (back) {
				const def = defaultTypeOf(editor),
					parent = parentOfBlock(d, block);
				if (
					parent &&
					!isContainer(editor, d, parent) &&
					(bt !== def || (blockType(d, parent) !== def && !blockPosition(d, block)!.index)) &&
					outdentInTx(editor, tx, block)
				)
					return selectCaret(tx, block);
				if (bt !== def) return (tx.patch(block, { type: def, data: rules?.resetData?.[bt] }), true);
			} else if (rules?.canMergeForward?.(tx, p, blk!) === false) return;
			const ord = blockOrder(d),
				adjId = ord[skipNonStops(editor, ord, blockIndex(d, block) + dir, dir)];
			if (!adjId) return;
			const adjType = blockType(d, adjId)!,
				adjRole = roleFor(editor, adjType),
				adjIsl = adjRole?.island,
				{ curTable, cross: crossTable } =
					getShellDel(editor)?.crossTable(editor, d, block, adjId) ?? {},
				rmCur =
					isEmptyLeaf(d, block) &&
					((crossTable && !curTable) || adjIsl || (!back && bt !== adjType));
			if (!rmCur) {
				if (crossTable || adjIsl) return;
				if (adjRole?.void) return (txRm(tx, [adjId]), true);
			}
			const intoId = rmCur || back ? adjId : block;
			rmCur ? txRm(tx, [block]) : tx.merge(back ? block : adjId, intoId);
			return selectCaret(tx, intoId, back ? blockLength(d, intoId) : offset);
		});
	};

/** Delete backward (Backspace): deletes range/blocks, 1 grapheme/word/line/block, or merges into previous block. */
export const deleteBackward = mkDel(-1);

/** Delete forward (Delete): deletes range/blocks, 1 grapheme/word/line/block, or merges next block into current. */
export const deleteForward = mkDel(1);
