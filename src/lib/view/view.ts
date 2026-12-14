import { keys, max, newSet } from '../utils/collections.js';
import {
	blockDef,
	selectionOf,
	blockIndex,
	blockOf,
	blockOrder,
	blockText,
	marksAtPoint
} from '../core/access.js';
import {
	moveTextRange,
	pasteDataTransfer,
	serializeSelection,
	spliceRuns,
	writeSelectionToTransfer
} from '../commands/clipboard.js';
import {
	clearMarks,
	deleteBackward,
	deleteForward,
	deleteSelectionInTx,
	ensureCaretInTx,
	inheritableMarks,
	insertDefaultInTx,
	insertText,
	removedIds,
	replaceBlocksInTx,
	setMark,
	splitBlock,
	stepGrapheme,
	stepLineEdge,
	stopCap,
	toggleMark,
	type DeleteUnit
} from '../commands/text.js';
import {
	PREVIEW,
	type PreviewTx,
	eventChord,
	isEditableDef,
	historyAction,
	isCompKey,
	isMacPlatform,
	isReadonly
} from '../core/editor.js';
import {
	addListener,
	lowerCase,
	now,
	UNTRACKED_ORIGIN,
	beginPreview,
	type PreviewHandle,
	eq,
	hasAncestor,
	isObj,
	portsOf,
	sameMarks,
	sliceRuns,
	textDiff,
	withOnWritten
} from '../core/local.js';
import {
	blocksInRange,
	caret,
	selectCaret,
	isBlocks,
	isCaret,
	isExpanded,
	isRange,
	orderedRange,
	rangeSelection,
	samePoint,
	point
} from '../core/selection.js';
import type {
	Anchor,
	BlockId,
	BlockRecord,
	Editor,
	Marks,
	Op,
	Point,
	Selection,
	Tx
} from '../core/types.js';
import {
	isTextNode,
	isElementNode,
	contains,
	closest,
	closestAttr,
	defPrev,
	docOf,
	firstOf,
	focusNoScroll,
	kidsOf,
	parentOf,
	prevent,
	stopEv,
	textOfNode,
	uaMatches
} from '../utils/dom.js';
import {
	activeElOf,
	ATOM_ATTR,
	bindEvents,
	BLOCK_ATTR,
	blockElOf,
	blockIdOf,
	CARET_ANCHOR_ATTR,
	CHILDREN_ATTR,
	CONTENT_ATTR,
	CONTROL_ATTR,
	edAttr,
	elOf,
	EMPTY_ATTR,
	firstTargetRange,
	getSelectionFor,
	hasAttr,
	hostAttr,
	isBr,
	isCe,
	isDocRoot,
	qsAttr,
	rangeAt,
	setDomRange,
	readDomSelection,
	readDomText,
	scrollCaretIntoView,
	staticRangeToPoints,
	voidBlockIdOf,
	writeDomSelection
} from './domSelection.js';
import {
	edgeSel,
	handleEscape,
	selectAll,
	stepEdge,
	stepHorizontal,
	stepVertical
} from './navigation.js';
import { attachPointer, caretPointFromEvent } from './pointer.js';
import { applyAttrs, attr, createRenderer, runAll } from './render.js';

export type ViewHandle = {
	readonly host: HTMLElement;
	readonly renderer: ReturnType<typeof createRenderer>;
	focus(): void;
	destroy(): void;
};

const sameEndpoints = (a: Selection, b: Selection): boolean =>
	isRange(a) && isRange(b) && samePoint(a.anchor, b.anchor) && samePoint(a.focus, b.focus);

const isNativeControl = (t: EventTarget | null) =>
	closest(t, `input,textarea,select,option,[${CONTROL_ATTR}]`);

const CE = 'contenteditable';
const PLAIN = 'text/plain';
const HTML = 'text/html';
const OBJ = '\uFFFC';
const COMP_ATTR = edAttr('composing');
const INS_TEXT = 'insertText';
const INS_PARA = 'insertParagraph';
const INS_COMP = 'insertCompositionText';
const INS_FROM = 'insertFromComposition';

type InputOp = (ed: Editor, e: InputEvent) => boolean | void;
export const registerInputOps = (editor: Editor, ops: Record<string, InputOp>): void => {
	const p = portsOf(editor);
	p.inOps = { ...(p.inOps as Record<string, InputOp> | undefined), ...ops };
};

/**
 * Imperative browser view (zero framework dependency):
 * owns contentEditable host, input/IME/navigation/pointer/clipboard/selection events, and DOM repair.
 */
export const createView = (editor: Editor, host: HTMLElement): ViewHandle => {
	const { doc: d, backend } = editor,
		setSelection = (s: Selection, emit?: boolean) =>
			(editor.setSelection as (sel: Selection, emit?: boolean) => void)(s, emit),
		transact = <R = void>(fn: (tx: Tx) => R, origin?: unknown) => editor.transact(fn, origin);
	const isCrdt = backend.isCrdt;
	const getBlock = (id: BlockId | null | false | undefined) =>
		(id && blockOf(d, id)) as BlockRecord | undefined;
	const textOf = (id?: BlockId | null) => (id ? blockText(d, id) : '');
	const marksAt = (p: Point) => marksAtPoint(d, p);
	const selection = () => selectionOf(editor);
	const isBlkSel = () => isBlocks(selection());
	const locked = () => isReadonly(editor);
	const inHost = (n: Node | null | undefined) => contains(host, n);
	const firstId = () => blockOrder(d)[0];
	const hostAttrs: Record<string, string> = {
		role: 'textbox',
		'aria-multiline': 'true',
		'data-edytor': ''
	};
	if (!hasAttr(host, 'translate')) hostAttrs.translate = 'no';
	applyAttrs(host, hostAttrs);

	const doc = docOf(host);
	const renderer = createRenderer(editor, host);
	const { contentOf, caretAnchor, renderAll, syncSelectionDecorations } = renderer;
	const del = (back = true, u?: DeleteUnit) => (back ? deleteBackward : deleteForward)(editor, u);
	const insData: InputOp = (_, e) => insertText(editor, e.data!);
	const inputOps: Record<string, InputOp> = {
		[INS_PARA]: () => splitBlock(editor),
		insertLineBreak: () => insertText(editor, '\n'),
		deleteContent: () => del(false),
		deleteByCut: () => del(),
		historyUndo: () => editor.undo(),
		historyRedo: () => editor.redo(),
		insertLink: (_, e) => void (e.data && setMark(editor, 'link', e.data)),
		insertTranspose: insData,
		insertFromYank: insData
	};
	const done = (e: Event) => (prevent(e), scrollCaretIntoView(host));
	const editableDef = (id: BlockId | null, def = blockDef(editor, getBlock(id)?.type)) =>
		def && isEditableDef(def) && def;
	const ext = (t: EventTarget | null) => {
		if (isNativeControl(t) || isNativeControl(activeElOf(host))) return true;
		const ce = hostAttr(host, t, CE);
		return ce && ce !== host && !hasAttr(ce, CONTENT_ATTR) && isCe(ce);
	};
	const extEv = (e: Event) => ext(e.target);

	const anchorAt = (p?: Point | null | false) => p && backend.anchorAt(p);
	const resolve = (a: Anchor | null | undefined | false) =>
		(a && backend.resolveAnchor(a)) as Point | null | undefined;
	let comp = 0;
	let compSeq = 0;
	let cBlock: BlockId | null | undefined;
	let cO!: number;
	let cE!: number;
	let cAnchor: Anchor | null | undefined | false;
	let cText!: string;
	let cMarks: Marks | undefined;
	let cDirty: unknown;
	let cS!: boolean;
	let cCross!: boolean;
	let cRange: Selection | false | undefined;
	let cEnd: Anchor | null | undefined | false;
	let cRuns: ReturnType<typeof sliceRuns> | undefined;
	let cJoin: Point | false | undefined;
	let cStep: object | undefined;
	let cStale: Set<BlockId> | false | undefined;
	let cMoved: (() => unknown) | undefined;
	let cPreview: string | null | undefined;
	let cPaired!: boolean;
	let cLive: Anchor[] | undefined;
	let cShown: string | undefined;
	let cFinish: PreviewHandle | null | undefined;
	let cPin: ParentNode | null | undefined;
	let cPv: readonly unknown[] | undefined;
	let syncDepth = 0;
	let suppressSelectionChange: boolean | undefined;
	let pastePlainNext: boolean | undefined;
	let pointerFocusing: boolean | undefined;
	let touchBlocksDown: boolean | undefined;
	let ctxMenu: boolean | undefined;
	let lastProjected: Selection | undefined;
	let lastCompEnd: number | undefined;
	let snapGuard: [Point, number, boolean] | null | false | undefined;
	let lastBackDown: number | undefined;
	let ignorePostCompEnter: boolean | undefined;
	let pendingNativeInsert: [InputEvent, string, BlockId] | null | undefined;
	let pendingEdit: [() => void, boolean, ReturnType<typeof setTimeout>] | null | undefined;
	let didNativeCopy: boolean | undefined;

	const recent = (t?: number) => now() - t! < 100;
	const rec = (id: BlockId | null | false | undefined) => {
		if (getBlock(id)) renderer.reconcileBlock(id as BlockId);
	};
	const clearPending = () => {
		if (pendingEdit) (clearTimeout(pendingEdit[2]), (pendingEdit = null));
	};
	const armPending = (fn: () => void, repair: boolean, exp?: (() => void) | '' | false) => {
		clearPending();
		pendingEdit = [
			fn,
			repair,
			setTimeout(
				() => {
					if (pendingEdit?.[0] === fn) (clearPending(), exp && exp());
				},
				exp ? 0 : 80
			)
		];
	};
	const isMixedMarks = ({ start: s, end }: { start: Point; end: Point }) =>
		!sameMarks(marksAt(point(s.block, s.offset + 1)), marksAt(end));

	const hasHostFocus = (a = activeElOf(host)) => a === host || (inHost(a) && !isNativeControl(a));
	const hostDomSel = (s = getSelectionFor(host)) =>
		(inHost(s?.anchorNode) && s) as globalThis.Selection | null;
	const session = portsOf(backend);
	const edPorts = portsOf(editor);
	const pvPort = session.pv as
		| [
				attach: (
					step: object,
					id: BlockId,
					stepO: number,
					stepE: number,
					at: number,
					n: number,
					join?: Point | false
				) => readonly unknown[],
				rebase: (
					b: BlockId,
					n: number,
					u: Point[],
					step?: object,
					o?: number,
					join?: Point | false,
					runs?: ReturnType<typeof sliceRuns>
				) => boolean,
				drop: (pv?: readonly unknown[]) => void
		  ]
		| undefined;
	const anchors = session.anchors as Set<Anchor> | undefined;
	const free = (list?: readonly (Anchor | null | undefined | false)[]) => {
		if (anchors && list) for (const a of list) anchors.delete(a!);
	};
	const anchorPt = () => resolve(cAnchor) || point(cBlock!, cO);
	const liveAt = (units: Point[]) => {
		const { block, offset } = anchorPt();
		return [block, units[0]?.block === block ? units[0]!.offset - 1 : offset] as const;
	};
	const quietSel = (s: Selection) => setSelection(s, false);
	const maybeRebase = (b: BlockId, at: number, u: Point[], force?: boolean) => {
		if (
			cStep &&
			(force || cDirty || cFinish?.[3]()) &&
			pvPort?.[1](b, at, u, cStep, cO, cJoin, cRuns)
		)
			cO = at;
	};
	const attachPreview = (block: BlockId, at: number, n: number, stepO = cO, stepE = cE) => {
		if (cStep && !cPv) cPv = pvPort?.[0](cStep, block, stepO, stepE, at, n, cJoin);
	};
	const vers = [0, 0];
	const withWritten = <T>(slot: 0 | 1, cb: () => void, fn: () => T): T => {
		const prevVer = vers[slot]!;
		try {
			return withOnWritten(session, (ver) => ((vers[slot] = ver), cb()), fn);
		} finally {
			vers[slot] = prevVer;
		}
	};
	const bindFinish = (h?: PreviewHandle, cid = comp) => (
		comp && comp === cid && h && ((cFinish = h), (cStep = h[0])),
		h
	);
	const resetComp = () => {
		cBlock =
			cAnchor =
			cEnd =
			cRange =
			cPin =
			cPreview =
			cLive =
			cFinish =
			cPv =
			cStep =
			cJoin =
			cStale =
			cRuns =
			cMoved =
			cShown =
			cMarks =
				undefined;
	};
	const caretPt = (p: Point, m?: Marks) => rangeSelection(p, p, m);
	const setSpan = (
		b: BlockId | null,
		o: number,
		e: number,
		cross: boolean,
		spanned: boolean,
		range: Selection | false,
		endPt?: Point | null | false
	) => {
		free([cAnchor, cEnd]);
		cBlock = b;
		cO = o;
		cE = e;
		cCross = cross;
		cS = spanned;
		cRange = range;
		cEnd = anchorAt(endPt);
		cRuns = e > o ? sliceRuns(getBlock(b)!.runs, o, e) : undefined;
		cText = textOf(b);
		cAnchor = anchorAt((b && point(b, o)) as Point | false);
	};
	const startPreview = (fn: () => boolean, onReady?: (h: PreviewHandle) => void) =>
		beginPreview(backend, fn, edPorts.revoke as () => void, () => endComp(true), onReady);
	const previewTx = (fn: (tx: PreviewTx) => unknown, final?: boolean, alive?: () => boolean) =>
		!!transact(
			(tx) => (((tx as PreviewTx)[PREVIEW] = { final: !!final, alive }), fn(tx as PreviewTx))
		);
	const hasObj = (t: string, a: number, b: number) => t.slice(a, b).includes(OBJ);
	const addStale = (id: BlockId) => (cStale ||= newSet()).add(id);
	const noteHost = (next: BlockId, reWatch = true) => {
		if (next === cBlock) return;
		if (cBlock) addStale(cBlock);
		cBlock = next;
		if (reWatch) cMoved = watchBlock(next);
	};
	const repairStale = (
		b: BlockId | null | undefined,
		stale?: Iterable<BlockId> | false,
		skip?: BlockId | null,
		...extra: (BlockId | null | false | undefined)[]
	) => {
		for (const id of newSet([b, ...(stale || []), ...extra])) if (id !== skip) rec(id);
	};
	const endComp = (cancel?: boolean, discard?: boolean) => {
		if (!comp) return;
		const live = cLive,
			fin = cFinish,
			pv = cPv,
			runs = cRuns,
			units = discard ? [] : liveUnits(live),
			fallbackAt = !discard && (live || cStep) && liveAt(units);
		if (fallbackAt && (cancel || !live)) maybeRebase(...fallbackAt, units, cancel);
		pvPort?.[2](pv);
		free([cAnchor, cEnd, ...(live ?? [])]);
		comp = 0;
		resetComp();
		if (!fin?.[2](discard ? 'discard' : !!cancel, !!pv && !pv[7]) && units[0]) {
			const [block, at] = fallbackAt as readonly [BlockId, number],
				ops: Op[] = [],
				shim = {
					splice: (b: BlockId, offset: number, del: number, ins?: unknown, marks?: Marks) =>
						ops.push({ op: 'splice', block: b, offset, del, ins: ins as never, marks })
				};
			dropUnits(shim, units);
			const endOff = spliceRuns(shim as never, block, at, runs);
			backend.commit(ops, 'history');
			quietSel(caret(block, endOff));
		}
		attr(host, COMP_ATTR);
	};
	const readBlockDom = (id: BlockId | null | undefined, el = contentOf(id!)) =>
		el && readDomText(el);
	const flushMo = () => mo.takeRecords();
	const withSync = (fn: () => void, syncSel = true) => {
		syncDepth++;
		try {
			fn();
			if (syncSel) syncDomSelection();
		} finally {
			flushMo();
			syncDepth--;
		}
	};
	const syncRec = (id: BlockId | null | undefined, syncSel?: boolean) =>
		withSync(() => rec(id), syncSel);

	const syncDomSelection = () => {
		let an: Node | null | undefined;
		if (
			(comp && !vers[0]) ||
			(!hasHostFocus() &&
				(!isDocRoot(doc, activeElOf(host)) ||
					((an = getSelectionFor(host)?.anchorNode) && !inHost(an))))
		)
			return;
		suppressSelectionChange = true;
		try {
			const hadAnchor = qsAttr(host, CARET_ANCHOR_ATTR),
				cur = selection();
			writeDomSelection(host, contentOf, cur, caretAnchor);
			lastProjected = cur;
			if (hadAnchor || qsAttr(host, CARET_ANCHOR_ATTR)) flushMo();
		} finally {
			suppressSelectionChange = false;
		}
	};

	const syncSel = (next: Selection, emit = false) => {
		if (!next) return;
		const s = isCaret(next) && hostDomSel();
		if (s && !closest(s.anchorNode, 'a')) {
			const { anchor } = next as Extract<Selection, { kind: 'range' }>,
				m = marksAt(anchor);
			if (m.link) {
				const clean = inheritableMarks(m);
				delete clean.link;
				next = caretPt(anchor, clean);
			}
		}
		const cur = selection();
		if (
			!sameEndpoints(next, cur) ||
			((next as Extract<Selection, { kind: 'range' }>).marks &&
				!(cur as Extract<Selection, { kind: 'range' }>).marks)
		)
			setSelection(next, emit);
	};
	const adoptDomSel = (next = readDomSelection(host)) => {
		if (!isBlkSel() || isExpanded(next)) syncSel(next);
	};

	const adoptPendingRace = () => {
		if (comp || syncDepth || !hasHostFocus() || isBlkSel()) return;
		const live = readDomSelection(host);
		if (live && lastProjected && !sameEndpoints(live, lastProjected))
			((lastProjected = live), quietSel(live));
	};
	const spliceCaret = (tx: Tx, b: BlockId, o: number, del: number, text: string, marks?: Marks) => (
		tx.splice(b, o, del, text, marks),
		selectCaret(tx, b, o + text.length)
	);

	const spliceTx = (
		id: BlockId,
		off: number,
		del: number,
		nextSel?: Selection | number,
		ins?: string,
		marks?: Marks,
		origin?: string
	) =>
		!!transact((tx) => {
			tx.splice(id, off, del, ins || undefined, marks);
			if (nextSel != null) tx.select(isObj(nextSel) ? nextSel : caret(id, nextSel));
			return true;
		}, origin);

	const adoptTextDiff = (
		id: BlockId,
		modelText: string,
		domText: string | null | undefined,
		local?: boolean,
		sl?:
			| ((endOff: number, marks: Marks, diff: ReturnType<typeof textDiff>) => Selection | undefined)
			| false,
		mk?: Marks | false,
		mp?: number,
		range?: Selection | false,
		su?: boolean,
		sb?: Selection
	): -1 | 0 | 1 => {
		if (locked() || domText == null || domText === modelText) return 0;
		const diff = textDiff(modelText, domText, mp),
			{ prefix, del, ins } = diff;
		if ((!ins && range) || ins.includes(OBJ)) return 0;
		if (su) stopCap(editor);
		if (sb) quietSel(sb);
		const marks = mk || inheritableMarks(marksAt(point(id, prefix + +!!del))),
			endOff = prefix + ins.length,
			ok = spliceTx(
				id,
				prefix,
				del,
				sl ? sl(endOff, marks, diff) : endOff,
				ins,
				marks,
				local ? 'local' : 'dom-adopt'
			);
		if (su) stopCap(editor);
		return ok ? 1 : -1;
	};

	const mo = new MutationObserver((records) => {
		if (syncDepth || comp || (pendingNativeInsert && !defPrev(pendingNativeInsert[0]))) return;
		if (pendingEdit?.[1]) return pendingEdit[0]();
		const dirty = newSet<BlockId>();
		let rebuild: boolean | undefined;
		const isEmpty = !firstId(),
			isBlock = (r: Element) => hasAttr(r, BLOCK_ATTR),
			hasEl = (nl: NodeList, fn: (e: Element) => boolean) =>
				[...nl].some((n) => isElementNode(n) && fn(n));
		for (const rec of records) {
			const rt = rec.target,
				el = elOf(rt);
			if (!el || closestAttr(el, CONTROL_ATTR) || closestAttr(el, ATOM_ATTR)) continue;
			if (
				isEmpty ||
				hasEl(rec.removedNodes, isBlock) ||
				(rt === host && hasEl(rec.addedNodes, (r) => !isBlock(r) && !hasAttr(r, EMPTY_ATTR)))
			) {
				rebuild = true;
				if (isEmpty) break;
			}
			const id = blockIdOf(host, el),
				def = editableDef(id);
			if (!def) continue;
			const cEl = contentOf(id!),
				m = def.mount;
			if (((def.role?.void || m) && !contains(cEl, rt)) || (m && !inHost(cEl))) continue;
			dirty.add(id!);
		}
		if (!dirty.size && !rebuild) return;
		const domSelBefore = readDomSelection(host);
		withSync(() => {
			if (rebuild) renderAll();
			for (const id of dirty) {
				if (!getBlock(id)) continue;
				const contentEl = contentOf(id),
					modelText = textOf(id),
					connected = inHost(contentEl);
				let domText = connected ? readDomText(contentEl) : '';
				if (!connected) {
					const bEl = blockElOf(host, id);
					if (!bEl) {
						renderAll();
						continue;
					}
					for (const n of kidsOf(bEl))
						if (!isElementNode(n) || !hasAttr(n, CHILDREN_ATTR))
							domText += readDomText(n as HTMLElement);
					domText ||= modelText;
				}
				if (!modelText || domText !== modelText + modelText) {
					const s = selection();
					adoptTextDiff(
						id,
						modelText,
						domText,
						false,
						(endOff, marks, { del, ins }) => {
							const out = connected ? domSelBefore : caret(id, endOff);
							return del && !ins && isCaret(out) ? caretPt(out.anchor, marks) : out;
						},
						isCaret(s) && s.anchor.block === id && s.marks
					);
				}
				rec(id);
			}
		});
	});

	// A late IME confirmation can replace the forced selection only while
	// the peer has left that block alone. Never overwrite a foreign insertion.
	let forcedBlock: BlockId | null | undefined;
	const abandon = (revokeCrdt?: boolean) => {
		const had = comp,
			b = cBlock,
			stale = cStale;
		endComp(revokeCrdt, !revokeCrdt && !!b && !getBlock(b));
		if (had) withSync(() => repairStale(b, stale), false);
		stopCap(editor);
		setSelection(null);
		host.blur();
	};
	const offs: (() => void)[] = [
		clearPending,
		addListener((edPorts.beforeTx ??= newSet()) as Set<() => void>)(adoptPendingRace),
		editor.onChange((change) => {
			const { dirty, orderChanged, removed, origin, version, local, history } = change,
				isPrep = version === vers[0],
				touched = (id: BlockId) => dirty.has(id) || removed.has(id);
			if (forcedBlock && touched(forcedBlock)) {
				forcedBlock = null;
				if (!local || origin === 'remote') abandon();
			}
			// History can remove the draft without invalidating local anchors.
			// A delayed compositionend must not overwrite the preceding unit.
			if (history && cBlock && !isCrdt && touched(cBlock)) {
				const lost = !getBlock(cBlock);
				endComp(lost, !lost);
			}
			if (cBlock && !isPrep && version !== vers[1]) {
				const lostHost = !getBlock(cBlock),
					anc = resolve(cAnchor),
					curBlock =
						anc?.block ??
						(lostHost && (liveUnits(cLive)[0]?.block ?? getBlock(cPv?.[1] as BlockId)?.id));
				if (curBlock && curBlock !== cBlock) {
					noteHost(curBlock, !lostHost);
					if (lostHost && !anc) (free([cAnchor]), (cAnchor = anchorAt(point(curBlock, 0))));
					cDirty = true;
				}
				const hit = lostHost || touched(cBlock) || (cStale && [...cStale].some(touched));
				cDirty ||= hit;
				// Undo or a readonly transition may revoke the draft before another input.
				if (
					(hit || dirty.size || orderChanged.size || removed.size) &&
					(cLive || cStep) &&
					pvPort &&
					UNTRACKED_ORIGIN.test(String(origin))
				)
					publish();
				// Losing both the host and its anchor leaves no IME target. Otherwise
				// Blink can deliver the final insertText to the first surviving block.
				if (!editableDef(cBlock))
					abandon(
						isCrdt || !!getBlock(cBlock) || !(cPv?.[7] || (cPv?.[5] as unknown[] | undefined)?.[0])
					);
				else if (cPreview && (lostHost || cMoved?.())) {
					// Wait for the remote transaction and the renderer to finish. A
					// native compositionend in the meantime already owns the commit.
					const cid = comp;
					queueMicrotask(() => comp === cid && cPreview && finishComp(cPreview, false, true, true));
				}
			}
			withSync(() => renderer.patch(change, isPrep ? null : cBlock));
		}),
		editor.onInvalidate((ids) => {
			adoptPendingRace();
			withSync(() => repairStale(null, ids ?? blockOrder(d), cBlock));
		}),
		editor.onSelection(
			() => ((forcedBlock = null), syncSelectionDecorations(), syncDomSelection())
		),
		editor.subscribe(renderer.syncReadonly),
		attachPointer(editor, host, contentOf)
	];

	renderAll();
	mo.observe(host, { childList: true, subtree: true, characterData: true });

	const runKeymap = (chord: string, e: Event): boolean => {
		const list = editor.keymap.get(chord);
		if (list)
			for (let i = list.length; i--; )
				if (list[i]!(editor, e as KeyboardEvent) === true) return true;
		return false;
	};
	const onInput = (e: InputEvent) => {
		if (extEv(e)) return;
		const p = pendingNativeInsert,
			be = pendingEdit?.[0],
			{ inputType: it, data } = e;
		pendingNativeInsert = null;
		clearPending();
		const histOp = !be && it.startsWith('history') && inputOps[it];
		if (histOp) return (histOp(editor, e), scrollCaretIntoView(host));
		// Some IMEs create a sibling instead of writing into the parked node.
		// Retire only the unused marker. Leave the composing node in place.
		if (
			cPin &&
			textOfNode(cPin) === '\u200B' &&
			parentOf(hostDomSel()?.focusNode) === parentOf(cPin)
		)
			caretAnchor.clear();
		if (it === INS_COMP) {
			if (comp) {
				cPreview = data;
				if (cPaired && data && cBlock && !locked()) publish(data);
			} else if (recent(lastCompEnd)) {
				const id = blockIdOf(host, e.target);
				if (getBlock(id)) syncRec(id);
				return;
			}
		} else if (it === INS_FROM && comp) return finishComp(data);
		if (be && !locked()) return be();
		if (p && !defPrev(p[0]) && it === INS_TEXT && data === p[1]) {
			flushMo();
			if (!insertText(editor, data)) syncRec(p[2]);
		}
	};

	const dtOf = (e: { dataTransfer?: DataTransfer | null; clipboardData?: DataTransfer | null }) =>
		e.dataTransfer ?? e.clipboardData;
	const onBeforeInput = (e: InputEvent) => {
		pendingNativeInsert = null;
		clearPending();
		const { cancelable: cancel, data, inputType: type } = e;
		if (extEv(e)) return;
		if (locked()) return prevent(e);
		if (comp) {
			if (type === INS_COMP || type === INS_FROM) {
				cPaired = true;
				const pts = staticRangeToPoints(host, firstTargetRange(e));
				if (pts) {
					const { start, end } = pts,
						{ block: b, offset: o } = start;
					if (!cS && !cDirty) {
						noteHost(b);
						const cross = b !== end.block,
							eo = cross ? o : max(o, end.offset),
							spanned = cross || eo > o;
						setSpan(b, o, eo, cross, true, spanned && rangeSelection(start, end), spanned && end);
					}
					blocksInRange(d, start, end).forEach(addStale);
				}
				if (type === INS_FROM && cancel) (prevent(e), finishComp(data, false, true));
			}
			return;
		}
		if (type === INS_COMP || e.isComposing) return;
		const backAsPara = type === INS_PARA && recent(lastBackDown);
		lastBackDown = 0;

		const delM = backAsPara
				? ['', 'C', 'B']
				: /^delete(Content|Word|(?:Soft|Hard)Line)(Back|For)ward$/.exec(type),
			u0 = delM?.[1]![0],
			sel0 = selection(),
			dt = dtOf(e),
			dataText = data ?? dt?.getData(PLAIN) ?? '';
		let trExp: boolean | undefined,
			sel = sel0;
		if (cancel) {
			const rawTr = firstTargetRange(e);
			let nextSel: Selection | undefined;
			if (rawTr) {
				const ec = rawTr.endContainer;
				if (!inHost(rawTr.startContainer) || !inHost(ec)) return prevent(e);
				// Firefox may widen a text selection to a host child boundary
				// immediately before a divider. Keep the live text endpoints there.
				const tr =
					!isBlkSel() &&
					!(type === INS_TEXT && ec === host && isExpanded(sel0)) &&
					staticRangeToPoints(host, rawTr);
				if (tr) {
					const { start, end } = tr,
						sb = start.block;
					if (!(u0 === 'W' && sb === end.block && hasObj(textOf(sb), start.offset, end.offset)))
						trExp = isExpanded((nextSel = rangeSelection(start, end)));
				}
			}
			adoptDomSel(nextSel);
			if (!(sel = selection()) && firstId()) return prevent(e);
		}

		const r = orderedRange(d, sel),
			rs = r?.start,
			id0 = rs?.block,
			so = rs?.offset ?? 0,
			col = isCaret(sel),
			expOrBlk = !!sel && !col,
			op = inputOps[type] ?? (edPorts.inOps as Record<string, InputOp> | undefined)?.[type],
			isRep = type === 'insertReplacementText',
			isIns = type === INS_TEXT || isRep,
			finish = (ok = true) => {
				if (ok) scrollCaretIntoView(host);
				if (cancel) prevent(e);
				else {
					const s1 = selection(),
						id1 = isRange(s1) && s1.anchor.block;
					armPending(() => withSync(() => (renderAll(), rec(id0), id1 !== id0 && rec(id1))), true);
				}
			},
			adoptLocal = (mt0?: string | false) =>
				id0 &&
				armPending(
					() =>
						getBlock(id0) &&
						withSync(
							() => (
								adoptTextDiff(
									id0,
									textOf(id0),
									readBlockDom(id0),
									isIns && !cancel,
									false,
									false,
									so,
									false,
									!isIns,
									sel!
								),
								rec(id0)
							)
						),
					false,
					mt0 && (() => readBlockDom(id0) === mt0 && (del(), scrollCaretIntoView(host)))
				);

		if (delM) {
			const back = delM[2]![0] === 'B',
				isChar = u0 === 'C',
				isAnd = back && uaMatches(/Android/),
				txt = textOf(id0),
				ch = txt[so - +back];
			if (!cancel && !backAsPara && isChar && !expOrBlk && (!r || (ch && ch !== OBJ)))
				return adoptLocal(isAnd && txt);
			del(back, isChar ? 'char' : u0 === 'W' ? 'word' : 'line');
			let a0: Point, a1: Selection, p1: Point;
			if (
				isAnd &&
				isCaret(sel0) &&
				!(a0 = sel0.anchor).offset &&
				isCaret((a1 = selection())) &&
				(p1 = a1.anchor).block !== a0.block
			)
				snapGuard = [p1, now() + 250, true];
			return finish();
		}
		if (type === 'deleteEntireSoftLine') {
			if (!col) return (del(), finish());
			const t = textOf(id0!),
				f = so ? t.lastIndexOf('\n', so - 1) + 1 : 0,
				len = (t.indexOf('\n', so) + 1 || t.length + 1) - 1 - f;
			return (len && spliceTx(id0!, f, len, f), finish(!!len));
		}
		if (op) return finish(op(editor, e) !== false);
		if (isIns) {
			if (cancel && dataText === '\t' && !isRep && runKeymap('tab', e)) return prevent(e);
			if (cancel ? isRep && data != null && !trExp && col : !expOrBlk) return adoptLocal();
			if (dataText) {
				let dom: globalThis.Selection | null | false, an: Node | null;
				if (
					cancel &&
					col &&
					e.isTrusted &&
					!isRep &&
					!trExp &&
					!/[\r\n]/.test(dataText) &&
					!(sel as { marks?: Marks }).marks &&
					(dom = hostDomSel()) &&
					dom.isCollapsed &&
					getBlock(id0) &&
					!renderer.isDecorated(id0!) &&
					isTextNode((an = dom.anchorNode)) &&
					contains(contentOf(id0!), an) &&
					!hasAttr(parentOf(an) as Element, CARET_ANCHOR_ATTR) &&
					(dom.anchorOffset || !so)
				)
					return (pendingNativeInsert = [e, dataText, id0!]);
				return (
					insertText(editor, dataText, !cancel && r && isMixedMarks(r) ? {} : undefined),
					finish()
				);
			}
			if (isRep && (trExp || !cancel)) return (del(), finish());
			return cancel && prevent(e);
		}
		if (/^insertFrom(Paste|Drop)$/.test(type) && dt)
			return (pasteDataTransfer(editor, dt), finish());
		if (type.startsWith('delete') && (trExp || (cancel ? type === 'deleteByDrag' : expOrBlk)))
			return ((trExp || expOrBlk) && del(), finish());
		if (cancel && /^(format|(in|out)dent)/.test(type)) {
			const m = lowerCase(type.slice(6)).replace('strikethrough', 'strike'),
				has = (n: string) => editor.marks.has(n),
				k = {
					fontcolor: ['textColor', 'color'],
					backcolor: ['highlight', 'background', 'backgroundColor']
				}[m]?.find(has);
			finish(
				m === 'remove'
					? clearMarks(editor)
					: k
						? setMark(editor, k, data || null)
						: has(m) && toggleMark(editor, m)
			);
		}
	};

	const runMacEmacs = (chord: string): boolean => {
		if (chord[6]) return false;
		const k = chord[5]!,
			has = (cs: string) => cs.includes(k),
			s = selection(),
			col = isCaret(s),
			r = has('ae') && orderedRange(d, s);
		if (r) {
			const a = k === 'a';
			return (stopCap(editor), setSelection(edgeSel(editor, (a ? r.start : r.end).block, a)), true);
		}
		const dir = has('bp') ? -1 : 1;
		if (has('bf')) return col && stepHorizontal(editor, host, dir, false);
		if (has('np')) return stepVertical(editor, dir, false, host);
		if (locked()) return false;
		if (has('dh')) return del(k !== 'd');
		if (!col || !has('tko')) return false;
		const { block, offset } = s.anchor,
			text = textOf(block);
		if (k === 't') {
			const end = stepGrapheme(text, offset, 1),
				pos = stepGrapheme(text, end, -1),
				start = stepGrapheme(text, pos, -1);
			if (pos && !/[\n\uFFFC]/.test(text.slice(start, end)))
				spliceTx(
					block,
					start,
					end - start,
					end,
					text.slice(pos, end) + text.slice(start, pos),
					inheritableMarks(marksAt(point(block, pos)))
				);
			return true;
		}
		const isK = k === 'k';
		if (isK && offset >= text.length) return del(false);
		return (
			spliceTx(
				block,
				offset,
				isK ? stepLineEdge(text, offset, 1) - offset : 0,
				offset,
				isK ? '' : '\n'
			),
			true
		);
	};

	const onKeyDown = (e: KeyboardEvent) => {
		const { key: k, shiftKey: sh, altKey: alt, ctrlKey: ct, metaKey: mt } = e,
			isBack = k === 'Backspace',
			isDel = k === 'Delete',
			isEnter = k === 'Enter';
		if (extEv(e) || isCompKey(e)) return;
		if (comp) {
			if (!((isBack || isDel) && isBlkSel())) return;
			const b = cBlock;
			(endComp(), b && syncRec(b, false));
		}
		snapGuard = null;
		clearPending();
		if (ignorePostCompEnter) {
			ignorePostCompEnter = false;
			if (
				(isEnter || (isBack && hostDomSel()?.isCollapsed && uaMatches(/WebKit/, /Chrom|Edg/))) &&
				recent(lastCompEnd)
			)
				return prevent(e);
		}
		adoptDomSel();
		const wasCtx = ctxMenu;
		ctxMenu = false;
		const chord = eventChord(e);
		if (!chord) return;
		if (!/^(Shift|Meta|Control|Alt)$/.test(k)) pastePlainNext = chord === 'mod+shift+v';
		if (runKeymap(chord, e)) return done(e);

		const mac = isMacPlatform(),
			plain = !mt && !alt,
			noMod = plain && !ct,
			noMacCtrl = !(mac && ct),
			arrow = k.startsWith('Arrow') && k[5],
			ud = /[UD]/.test(arrow as string),
			dir = /[LU]/.test(arrow as string) ? -1 : 1;
		if (
			arrow && !ud
				? !mt && noMacCtrl && stepHorizontal(editor, host, dir, sh, alt || (!mac && ct))
				: ud && noMod
					? stepVertical(editor, dir, sh, host)
					: (ud ? !alt && noMacCtrl : noMod && /^(Home|End|Page(Up|Down))$/.test(k))
						? stepEdge(editor, /[HU]/.test(k), ud || k[0] === 'P', sh)
						: mac && ct && plain && runMacEmacs(chord)
		)
			return done(e);
		if (
			(chord === 'mod+a' && selectAll(editor)) ||
			(chord === 'escape' && !wasCtx && handleEscape(editor, host))
		)
			return prevent(e);
		const isBlk = isBlkSel();
		if (isBlk && /^mod\+[cx]$/.test(chord)) {
			didNativeCopy = false;
			const snap = serializeSelection(editor);
			return (
				snap &&
				queueMicrotask(() => {
					if (!didNativeCopy) {
						doc.defaultView?.navigator?.clipboard?.writeText?.(snap.plain).catch(() => {});
						if (chord[4] === 'x' && !locked()) del();
					}
				})
			);
		}
		const history = historyAction(chord);
		if (history) return (editor[history](), done(e));
		if (locked()) return;
		if (!isBlk && noMod && !sh && (isBack || isEnter) && uaMatches(/Android|iPad|Mobile/i))
			return (lastBackDown = isBack ? now() : 0);
		if (
			noMod && isEnter
				? (sh ? insertText(editor, '\n') : splitBlock(editor), true)
				: (isBack || isDel) && (isBlk || (noMod && (isBack || !sh)))
					? (del(isBack), true)
					: isBlk && noMod && !k[1] && (insertText(editor, k), true)
		)
			done(e);
	};

	const watchBlock = (b: BlockId | null) => {
		const orig = getBlock(b);
		if (!orig) return;
		const { type, parent } = orig,
			ord = blockOrder(d),
			i = blockIndex(d, b!),
			prev = ord[i - 1],
			next = ord[i + 1];
		return () => {
			const cur = getBlock(b),
				j = blockIndex(d, b!);
			let ni: number;
			return (
				cur?.type !== type ||
				cur.parent !== parent ||
				(prev && blockIndex(d, prev) > j) ||
				(next && (ni = blockIndex(d, next)) >= 0 && ni < j)
			);
		};
	};
	const onCompositionStart = (e: CompositionEvent) => {
		if (extEv(e) || locked()) return;
		(flushMo(), clearPending(), stopCap(editor), (forcedBlock = snapGuard = null));
		if (firstId()) adoptDomSel();
		else transact((tx) => insertDefaultInTx(editor, tx, null, 0), 'materialize');
		const sel = selection(),
			blk = isBlocks(sel);
		let join: Point | false | undefined,
			prepPt: Point | undefined,
			prepCut: [number, number] | false | undefined,
			marks = isRange(sel) ? sel.marks : undefined,
			prepFn: ((tx: PreviewTx) => Point) | undefined,
			r0: { start: Point; end: Point } | undefined;
		if (blk) {
			marks = {};
			prepFn = (tx) => replaceBlocksInTx(editor, tx, sel.ids, false);
		} else if (isExpanded(sel)) {
			r0 = orderedRange(d, sel)!;
			if (isMixedMarks(r0)) marks = {};
			if (r0.start.block !== r0.end.block) {
				prepFn = (tx) => {
					const { start: cs, end: ce } = orderedRange(d, selection()) ?? r0!,
						{ ops } = tx,
						eb = ce.block,
						pt = deleteSelectionInTx(editor, tx),
						rm = removedIds(tx),
						gone = (id: BlockId | null) => hasAncestor(backend, id, (cur) => rm.has(cur)),
						pb = pt?.block;
					if (pb && !gone(pb)) {
						join =
							eb !== pb &&
							(!gone(eb) || ops.some((o) => (o as { from?: BlockId }).from === eb)) &&
							ce;
						prepCut = pb === cs.block ? [cs.offset, Infinity] : pb === eb && [0, ce.offset];
						return pt;
					}
					join = prepCut = false;
					return ensureCaretInTx(editor, tx, pt);
				};
			}
		}
		const stale = prepFn && newSet(blk ? sel.ids : blocksInRange(d, r0!.start, r0!.end)),
			makeComp = (step?: object, cross?: boolean) => {
				resetComp();
				cDirty = cPaired = false;
				comp = ++compSeq;
				const r =
						!cross && getBlock(prepPt?.block)
							? { start: prepPt!, end: prepPt! }
							: orderedRange(d, selection()),
					rs = r?.start,
					re = r?.end,
					rb = rs?.block,
					b = (getBlock(rb) ? rb! : blk ? sel.ids[0] : firstId()) ?? null,
					o = rs?.offset ?? 0,
					end = r && rb === re!.block ? re!.offset : o,
					spanned = end > o || !!cross || !!step;
				cJoin = join;
				cStep = step;
				cStale = stale;
				cMarks = marks;
				cMoved = watchBlock(b);
				setSpan(b, o, end, !!cross, spanned, spanned && sel, end > o ? re! : cross && r0?.end);
				if (b) attachPreview(b, o, 0, ...(prepCut || []));
			};
		let finish: PreviewHandle | undefined, ranPrep: boolean | undefined;
		if (prepFn && session.draft) {
			finish = withWritten(
				0,
				() => (
					(ranPrep = true),
					makeComp(finish?.[0] ?? (session.sealed as object | undefined)),
					bindFinish(finish)
				),
				() =>
					startPreview(
						() =>
							previewTx(
								(tx) => ((prepPt = prepFn!(tx)), selectCaret(tx, prepPt.block, prepPt.offset)),
								true
							),
						(h) => (finish = h)
					)
			);
			if (ranPrep && (!finish || !comp)) return;
		}
		if (!ranPrep) makeComp(finish?.[0], !!prepFn && !finish);
		bindFinish(finish);
		const native = hostDomSel();
		if (native && cBlock && !cCross) {
			const content = contentOf(cBlock),
				fc = firstOf(content);
			if (!cText && isBr(fc)) {
				const node = caretAnchor.place(content!, fc);
				((cPin = parentOf(node)), setDomRange(native, rangeAt(node, 1)));
			} else if (hasObj(cText, cO, cE) && contains(content, native.focusNode))
				native.deleteFromDocument();
		}
		attr(host, COMP_ATTR, 'true');
	};

	const liveUnits = (live: Anchor[] = []) =>
		live.flatMap((a) => {
			const p = resolve(a);
			return p?.offset && (isCrdt ? eq(a, anchorAt(p)) : !(a as [unknown, unknown, boolean?])[2])
				? p
				: [];
		});
	const dropUnits = (
		tx: { splice: (b: BlockId, o: number, d: number) => void },
		units: Point[]
	) => {
		for (let i = units.length; i--; ) tx.splice(units[i]!.block, units[i]!.offset - 1, 1);
	};
	const publish = (
		text?: string,
		final?: boolean,
		track?: ((id: BlockId, at: number, n: number, drop?: readonly Point[] | false) => void) | null
	) => {
		if (!session.draft || cCross || (text && !cDirty && !track && !final && cShown === text))
			return;
		if (text === '') return false;
		const cid = comp,
			alive = () => comp === cid,
			live = cLive,
			units = liveUnits(live),
			[block, at] = liveAt(units);
		noteHost(block, false);
		maybeRebase(block, at, units, !text);
		if (!text) return;
		if (!live) {
			if (cDirty || hasObj(cText, cO, cE)) return;
			if (cE > cO) cRuns ??= sliceRuns(getBlock(block)!.runs, cO, cE);
		}
		const marks = live
			? marksAt(point(block, at + 1))
			: (cMarks ?? inheritableMarks(marksAt(point(block, at + +(cE > cO)))));
		let curB!: BlockId, curAt!: number, curN!: number;
		const len = text.length,
			write = () =>
				previewTx(
					(tx) => {
						if (!alive()) return false;
						const u = liveUnits(live);
						[curB, curAt] = liveAt(u);
						const endP = !live && resolve(cEnd);
						let n = (curN = live
							? u.length
							: endP && endP.block === curB
								? max(0, endP.offset - curAt)
								: 0);
						const split = u.some((p, i) => p.block !== curB || p.offset !== curAt + i + 1);
						if (split) (dropUnits(tx, u), (n = 0));
						track?.(curB, curAt, n, split && u);
						return spliceCaret(tx, curB, curAt, n, text, marks);
					},
					final,
					alive
				);
		const fin = cFinish,
			fl = fin && live,
			bind = (h?: PreviewHandle) => bindFinish(h, cid);
		let written: boolean | undefined;
		const syncLive = () => {
			if (!alive()) return;
			written = true;
			free(live);
			cLive = Array.from({ length: len }, (_, i) => anchorAt(point(curB, curAt + i + 1))!);
			((cShown = text), (cDirty = false), (cS = true));
			const endOff = curAt + curN;
			if (!live) ((cO = curAt), (cE = endOff));
			cStep ||= session.sealed as object | undefined;
			attachPreview(curB, curAt, len, curAt, endOff);
		};
		return withWritten(1, syncLive, () => {
			const ok = fin ? fin[1](write) : !!bind(startPreview(write, bind));
			if (!alive()) return false;
			if (!ok) return !fl;
			if (!(fl && final) && !written) syncLive();
		});
	};
	const finishComp = (
		raw: string | null | undefined,
		blur?: boolean,
		preferData?: boolean,
		forced?: boolean
	) => {
		const committed = raw ?? '';
		let reselect: (() => void) | null | undefined;
		const track = forced
			? (id: BlockId, at: number, n: number, drop?: readonly Point[] | false) => {
					let before = textOf(id);
					const cutStr = (b: BlockId, a: number, k: number) =>
						b === id && (before = before.slice(0, a) + before.slice(a + k));
					drop ? dropUnits({ splice: cutStr }, drop as Point[]) : n && cutStr(id, at, n);
					reselect = () => {
						const { prefix, ins } = textDiff(before, textOf(id), at);
						if (ins)
							(setSelection(rangeSelection(point(id, prefix), point(id, prefix + ins.length))),
								(forcedBlock = id));
					};
				}
			: null;
		const b = cBlock,
			o = cO,
			m = cMarks,
			range = cRange as Selection,
			ro = locked(),
			p = anchorPt(),
			{ block: targetBlock, offset: startOffset } = p,
			doBlur = (hb: BlockId | null | undefined, st?: Set<BlockId> | false, fn?: () => void) =>
				withSync(() => (fn?.(), stopCap(editor), repairStale(hb, st, null, targetBlock)), false),
			cid = comp,
			alive = () => comp === cid;
		if (cLive) {
			const cancel = ro || publish(committed, true, track) === false,
				b1 = cBlock,
				st1 = cStale;
			if (!alive()) return;
			if (cancel) reselect = null;
			endComp(cancel);
			if (cancel && !ro && committed && isBlocks(range))
				(quietSel(range), insertText(editor, committed, m));
			if (blur) return doBlur(b1, st1);
			withSync(() => repairStale(b1, st1));
		} else {
			const stale = cStale,
				runs = cRuns,
				end = resolve(cEnd),
				domText = readBlockDom(b),
				rawSel = !blur && readDomSelection(host),
				domRange = isRange(rawSel as Selection)
					? (rawSel as Extract<Selection, { kind: 'range' }>)
					: null,
				df = domRange?.focus,
				changed = !ro && !cDirty && domText != null && domText !== cText,
				sameDom = changed && targetBlock === b,
				domIns = sameDom && textDiff(cText, domText!, o).ins,
				willCommit =
					!ro &&
					(committed ||
						(blur ? !cFinish || changed : sameDom && domText!.length < cText.length && !domIns)),
				allowOverlap = !cPv?.[7],
				baseSel = cCross
					? isRange(range)
						? rangeSelection(p, end || range.focus)
						: range || null
					: caretPt(p, m);
			let deferred: typeof cFinish,
				blocked: boolean | undefined,
				defPv: typeof cPv,
				defAnc: typeof cAnchor;
			const endDef = (cancel: boolean) => {
				if (deferred) {
					pvPort?.[2](defPv);
					free([defAnc]);
					deferred[2](cancel, allowOverlap);
				}
			};
			if (willCommit && cFinish) {
				blocked = !previewTx(() => true, true, alive);
				if (!alive()) return;
				if (!blocked) {
					maybeRebase(targetBlock, startOffset, [], false);
					deferred = cFinish;
					defPv = cPv;
					defAnc = cAnchor;
					cFinish = cPv = cAnchor = undefined;
				}
			}
			const delLen = cE - o,
				hasDel = delLen > 0,
				endOff = startOffset + delLen,
				endPt = point(targetBlock, endOff),
				commitAnc = () => {
					if (deferred)
						return previewTx((tx) => {
							const { block: tb, offset: to } = resolve(defAnc) ?? p;
							if (!getBlock(tb)) return false;
							track?.(tb, to, 0);
							return spliceCaret(tx, tb, to, 0, committed, m);
						}, true);
					const replace =
						!cCross &&
						hasDel &&
						(!cDirty ||
							(samePoint(end, endPt) &&
								eq(runs, sliceRuns(getBlock(targetBlock)!.runs, startOffset, endOff))));
					quietSel(replace ? (!cDirty && range) || rangeSelection(p, endPt) : baseSel);
					track?.(targetBlock, startOffset, replace ? delLen : 0);
					return insertText(editor, committed, m);
				},
				tryAdopt = () =>
					adoptTextDiff(
						targetBlock,
						cText,
						domText!,
						true,
						df?.block === targetBlock && ((endOff) => caret(targetBlock, max(endOff, df.offset))),
						m,
						o,
						range
					);
			const hadStep = !!cStep;
			endComp(!willCommit || blocked);
			if (blocked && !selection() && range) quietSel(range);
			const hasTarget = getBlock(targetBlock),
				commitNonLive = () => {
					if (blocked) {
						const bt = committed || domIns;
						return bt ? insertText(editor, bt, m) : blur;
					}
					const fn = () => {
						if (blur)
							return !cCross && changed && !(committed && hasDel)
								? tryAdopt() > 0
								: committed && (cCross || (hasTarget && !(cDirty && hasObj(cText, o, cE))))
									? commitAnc()
									: !cCross && !deferred;
						const adopted =
							!(committed && (preferData || !cText || hasDel || cCross)) && sameDom
								? tryAdopt()
								: 0;
						return adopted > 0 || (!adopted && !!committed && commitAnc());
					};
					return deferred ? deferred[1](fn) : fn();
				};
			if (blur) return doBlur(b, stale, () => willCommit && endDef(!commitNonLive()));
			withSync(() => {
				// Let the first run adopt the parked text node before reconciliation.
				repairStale(
					b,
					stale,
					blocked || cCross || cText || !committed || cDirty || ro ? null : b,
					targetBlock,
					domRange?.anchor.block,
					df?.block
				);
				syncSelectionDecorations();
			}, false);
			if (!blocked && !hasTarget) return endDef(true);
			if (willCommit) {
				const ok = commitNonLive();
				endDef(!ok);
				if (!ok) syncRec(targetBlock, false);
				scrollCaretIntoView(host);
			} else if (!hadStep || !selection()) quietSel(baseSel);
		}
		reselect?.();
		stopCap(editor);
		lastCompEnd = now();
		const current = selection();
		snapGuard = isRange(current) && [current.focus, lastCompEnd + 60, false];
		ignorePostCompEnter = true;
		syncDomSelection();
	};
	const onCopy = (e: ClipboardEvent) => {
		if (extEv(e)) return false;
		didNativeCopy = true;
		adoptDomSel();
		const sel = selection();
		return sel && !isCaret(sel) && writeSelectionToTransfer(editor, dtOf(e)) && (prevent(e), true);
	};

	const blocked = (e: Event) => locked() || comp || extEv(e);
	let textDrag: { start: Point; end: Point } | null | undefined;
	let internalDrag: boolean | undefined;
	const clearDrag = () => ((textDrag = null), (internalDrag = false));
	const canExtDrop = (
		e: DragEvent,
		dt?: DataTransfer | null,
		t = !internalDrag && !defPrev(e) && dt?.types && newSet(dt.types)
	) => t && !t.has('application/x-v9-blocks') && !t.has('Files') && (t.has(HTML) || t.has(PLAIN));

	offs.push(
		bindEvents(host, {
			beforeinput: onBeforeInput as EventListener,
			input: onInput as EventListener,
			keydown: onKeyDown as EventListener,
			compositionstart: onCompositionStart as EventListener,

			compositionupdate: ((e: CompositionEvent) => !comp && onCompositionStart(e)) as EventListener,
			compositionend: ((e: CompositionEvent) =>
				!extEv(e) && comp && finishComp(e.data)) as EventListener,
			copy: onCopy as unknown as EventListener,

			cut: ((e: ClipboardEvent) => onCopy(e) && !locked() && del()) as unknown as EventListener,
			paste: ((e: ClipboardEvent) => {
				const dt = dtOf(e);
				if (blocked(e) || !dt) return;
				adoptDomSel();
				const plainOnly = pastePlainNext;
				pastePlainNext = false;
				pasteDataTransfer(editor, dt, { plainOnly });
				done(e);
			}) as EventListener,
			dragstart: ((e: DragEvent) => {
				textDrag = null;
				internalDrag = true;
				const t = e.target;
				if (comp || ext(t) || closest(t, `[${edAttr('drag-handle')}],[draggable="true"]`)) return;
				adoptDomSel();
				const sel = selection();
				if (!isExpanded(sel)) return;
				const dt = dtOf(e);
				if (writeSelectionToTransfer(editor, dt))
					dt!.effectAllowed = locked() ? 'copy' : 'copyMove';
				textDrag = orderedRange(d, sel);
			}) as EventListener,
			dragover: ((e: DragEvent) => {
				const dt = dtOf(e);
				if (!blocked(e) && (textDrag || canExtDrop(e, dt))) {
					prevent(e);
					if (dt) dt.dropEffect = textDrag && !e.altKey ? 'move' : 'copy';
				}
			}) as EventListener,
			drop: ((e: DragEvent) => {
				const drag = textDrag,
					dt = dtOf(e),
					okDrop = drag || canExtDrop(e, dt);
				clearDrag();
				if (!okDrop) return;
				stopEv(e);
				if (blocked(e)) return;
				const to = caretPointFromEvent(host, e);
				if (
					drag
						? to && moveTextRange(editor, drag.start, drag.end, to, e.altKey)
						: (to && setSelection(caretPt(to)), pasteDataTransfer(editor, dt!))
				)
					scrollCaretIntoView(host);
			}) as EventListener,
			contextmenu: () => ((ctxMenu = true), adoptDomSel()),

			pointerdown: ((e: PointerEvent) => {
				ctxMenu = false;
				snapGuard = null;
				touchBlocksDown = e.pointerType === 'touch' && isBlkSel() && !defPrev(e);
				clearPending();
				if (comp) {
					const el = elOf(e.target);
					if (closestAttr(el, ATOM_ATTR) || voidBlockIdOf(host, el)) finishComp(cPreview, true);
				}
			}) as EventListener,
			mousedown: (e: Event) => (pointerFocusing = !defPrev(e)),

			click: (e: Event) => {
				if (touchBlocksDown && !defPrev(e) && isBlkSel() && !extEv(e)) {
					const next = readDomSelection(host);
					if (isRange(next)) syncSel(next, true);
				}
				touchBlocksDown = false;
			},
			focus: () => {
				if (pointerFocusing) return (pointerFocusing = false);
				const sel = selection();
				// A native press owns its new caret. Reprojecting an old block
				// selection here clears Firefox's click before pointerup can read it.
				if (!sel) return;
				const dom = hostDomSel(),
					domPt = !isBlocks(sel) && dom && readDomSelection(host);
				if (
					!domPt ||
					(isCaret(domPt) && samePoint(domPt.anchor, point(firstId()!, 0))) ||
					(isExpanded(sel) && dom!.isCollapsed)
				)
					syncDomSelection();
			},
			blur: (e: Event) => {
				pointerFocusing = touchBlocksDown = false;
				if (comp) finishComp(cPreview, true);
				const rel = (e as FocusEvent).relatedTarget;
				if (rel instanceof Node && !inHost(rel)) writeDomSelection(host, contentOf, null);
			}
		}),
		bindEvents(doc, {
			selectionchange: () => {
				pendingNativeInsert = null;
				const ae = activeElOf(host);
				if (comp || suppressSelectionChange || syncDepth || pendingEdit || ext(ae)) return;
				const next = readDomSelection(host),
					cur = selection();
				if (!next)
					return (
						locked() &&
						isRange(cur) &&
						!getSelectionFor(host)?.rangeCount &&
						((lastProjected = null), setSelection(null))
					);
				const col = isCaret(next),
					sg = snapGuard;
				if (col && sg && now() < sg[1]) {
					const { block, offset } = next.anchor,
						[pt] = sg;
					if (block === pt.block && (sg[2] ? offset === pt.offset + 1 : offset !== pt.offset))
						return syncDomSelection();
				}
				if (
					isBlocks(cur) &&
					ae === host &&
					(col || (isBlocks(next) && cur.ids.includes(next.ids[0]!)))
				)
					return;
				lastProjected = next;
				syncSel(next, true);
			},
			keydown: ((e: KeyboardEvent) =>
				e.target === doc && hasHostFocus() && onKeyDown(e)) as EventListener,
			mouseup: () => (pointerFocusing = false),
			dragend: clearDrag
		})
	);

	return {
		host,
		renderer,
		focus() {
			const first = !selection() && firstId();
			if (first) setSelection(caret(first, 0));
			focusNoScroll(host);
			syncDomSelection();
		},
		destroy() {
			if (comp) (endComp(), stopCap(editor));
			runAll(offs);
			mo.disconnect();
			renderer.destroy();
			for (const k of [CE, 'aria-readonly', COMP_ATTR, ...keys(hostAttrs)]) attr(host, k);
		}
	};
};
