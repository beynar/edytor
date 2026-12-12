import {
	EDYTOR_FRAGMENT_MIME,
	moveTextRange,
	pasteDataTransfer,
	serializeSelection
} from '../commands/clipboard.js';
import {
	clearMarks,
	deleteBackward,
	deleteForward,
	inheritableMarks,
	insertDefaultInTx,
	insertText,
	replaceBlocksInTx,
	setMark,
	splitBlock,
	toggleMark,
	type DeleteUnit
} from '../commands/text.js';
import { eventChord, isCompKey, isMacPlatform } from '../core/editor.js';
import { portsOf, sameMarks, textDiff } from '../core/local.js';
import {
	caret,
	isBlocks,
	isCollapsed,
	isRange,
	orderedRange,
	rangeSelection,
	samePoint
} from '../core/selection.js';
import type { Anchor, BlockId, Editor, Marks, Point, Selection } from '../core/types.js';
import { stopEv, uaMatches } from '../utils/dom.js';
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
	ga,
	getSelectionFor,
	hasAttr,
	isInEditableCaption,
	readDomSelection,
	readDomText,
	scrollCaretIntoView,
	staticRangeToPoints,
	targetRangeToPoints,
	writeDomSelection
} from './domSelection.js';
import { handleEscape, selectAll, stepEdge, stepHorizontal, stepVertical } from './navigation.js';
import { attachPointer, caretPointFromEvent } from './pointer.js';
import { applyAttrs, attr, createRenderer } from './render.js';

export type ViewHandle = {
	readonly host: HTMLElement;
	readonly renderer: ReturnType<typeof createRenderer>;
	focus(): void;
	destroy(): void;
};

const sameEndpoints = (a: Selection, b: Selection): boolean =>
	isRange(a) && isRange(b) && samePoint(a.anchor, b.anchor) && samePoint(a.focus, b.focus);

const isNativeControl = (t: EventTarget | null): boolean =>
	!!elOf(t)?.closest(`input,textarea,select,option,[${CONTROL_ATTR}]`);

const CE = 'contenteditable';
const PLAIN = 'text/plain';
const isExternalTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (isNativeControl(target) || isNativeControl(activeElOf(host))) return true;
	if (target === host) return false;
	const el = elOf(target);
	const ce = el && host.contains(el) ? el.closest(`[${CE}]`) : null;
	return !!ce && ce !== host && !hasAttr(ce, CONTENT_ATTR) && ga(ce, CE) === 'true';
};

const lineBreak = (ed: Editor) => insertText(ed, '\n');

type InputOp = (ed: Editor, e: InputEvent) => boolean | void;
export const registerInputOps = (editor: Editor, ops: Record<string, InputOp>): void => {
	const p = portsOf(editor);
	p.inOps = { ...(p.inOps as Record<string, InputOp> | undefined), ...ops };
};

const DEL_UNITS: Record<string, DeleteUnit> = { Word: 'word', SoftLine: 'line', HardLine: 'line' };

const delBack: InputOp = (ed) => deleteBackward(ed);
const insData: InputOp = (ed, e) => !!e.data && insertText(ed, e.data);
const INPUT_OPS: Record<string, InputOp> = {
	insertParagraph: (ed) => splitBlock(ed),
	insertLineBreak: lineBreak,
	deleteContent: (ed) => deleteForward(ed),
	deleteByCut: delBack,
	historyUndo: (ed) => ed.undo(),
	historyRedo: (ed) => ed.redo(),
	insertLink: (ed, e) => void (e.data && setMark(ed, 'link', e.data)),
	insertTranspose: insData,
	insertFromYank: insData
};

const FALLBACK_KEY_OPS: Record<string, (ed: Editor) => unknown> = {
	enter: splitBlock,
	'shift+enter': lineBreak,
	backspace: deleteBackward,
	'shift+backspace': deleteBackward,
	delete: deleteForward
};

/**
 * Imperative browser view (zero framework dependency):
 * owns contentEditable host, input/IME/navigation/pointer/clipboard/selection events, and DOM repair.
 */
export const createView = (editor: Editor, host: HTMLElement): ViewHandle => {
	const { doc: d, backend } = editor;
	const addedTranslate = !hasAttr(host, 'translate');
	applyAttrs(host, {
		role: 'textbox',
		'aria-multiline': 'true',
		'data-edytor': '',
		...(addedTranslate ? { translate: 'no' } : {})
	});

	const doc = host.ownerDocument;
	const renderer = createRenderer(editor, host);
	const scroll = () => scrollCaretIntoView(host);
	const done = (e: Event) => (e.preventDefault(), scroll());
	const ext = (t: EventTarget | null) => isExternalTarget(host, t);

	let comp: {
		b: BlockId | null;
		o: number;
		e: number;
		a: Anchor | null;
		t: string;
		m?: Marks;
		d: boolean;
		s?: boolean;
	} | null = null;
	let syncDepth = 0;
	let suppressSelectionChange = false;
	let pastePlainNext = false;
	let pointerFocusing = false;
	let touchBlocksDown = false;
	let ctxMenu = false;
	let lastProjected: Selection = null;
	let lastCompEnd = 0;
	let snapGuard: [Point, number, number, boolean] | null = null;
	let lastBackDown = 0;
	let ignorePostCompEnter = false;
	let pendingNativeInsert: [InputEvent, string, BlockId] | null = null;
	let pendingEdit: [() => void, boolean, ReturnType<typeof setTimeout>] | null = null;
	let didNativeCopy = false;

	const now = Date.now;
	const lineEnd = (t: string, o: number) => {
		const n = t.indexOf('\n', o);
		return n < 0 ? t.length : n;
	};
	const rec = (id: BlockId | null) => {
		if (id && d.block(id)) renderer.reconcileBlock(id);
	};
	const clearPending = () => {
		if (pendingEdit) (clearTimeout(pendingEdit[2]), (pendingEdit = null));
	};
	const armPending = (fn: () => void, repair = false, ms = 80, exp?: () => void) => {
		clearPending();
		pendingEdit = [
			fn,
			repair,
			setTimeout(() => {
				if (pendingEdit?.[0] === fn) (clearPending(), exp?.());
			}, ms)
		];
	};
	const isMixedMarks = (r: { start: Point; end: Point }) =>
		!sameMarks(d.marksAt({ block: r.start.block, offset: r.start.offset + 1 }), d.marksAt(r.end));

	const activeEl = () => activeElOf(host);
	const isCol = (s: Selection): s is Extract<Selection, { kind: 'range' }> =>
		isRange(s) && isCollapsed(s);
	const isExp = (s: Selection) => isRange(s) && !isCollapsed(s);
	const hasHostFocus = () => {
		const a = activeEl();
		return a === host || (!!a && host.contains(a) && !isNativeControl(a));
	};
	const hostDomSel = () => {
		const s = getSelectionFor(host);
		return s?.anchorNode && host.contains(s.anchorNode) ? s : null;
	};
	const endComp = () => {
		if (comp?.a) (portsOf(backend).anchors as Set<Anchor> | undefined)?.delete(comp.a);
		comp = null;
		attr(host, edAttr('composing'));
	};
	const readBlockDom = (id: BlockId | null) => {
		const c = id ? renderer.contentOf(id) : undefined;
		return c ? readDomText(c) : null;
	};
	const withSync = (fn: () => void, syncSel = true) => {
		syncDepth++;
		try {
			fn();
			if (syncSel) syncDomSelection();
		} finally {
			mo.takeRecords();
			syncDepth--;
		}
	};

	const hasCaretAnchor = () => !!host.querySelector(`[${CARET_ANCHOR_ATTR}]`);
	const syncDomSelection = () => {
		if (comp) return;
		const active = activeEl();
		if (!hasHostFocus()) {
			if (active && active !== doc.body && active !== doc.documentElement) return;
			const domSel = getSelectionFor(host);
			if (domSel?.anchorNode && !host.contains(domSel.anchorNode)) return;
		}
		suppressSelectionChange = true;
		try {
			const hadAnchor = hasCaretAnchor();
			writeDomSelection(host, renderer.contentOf, editor.selection, renderer.caretAnchor);
			lastProjected = editor.selection;
			if (hadAnchor || hasCaretAnchor()) mo?.takeRecords();
		} finally {
			suppressSelectionChange = false;
		}
	};

	const syncSel = (next: Selection, emit = false) => {
		if (!next) return;
		let shaped: Selection = next;
		if (isCol(next) && next.marks === undefined) {
			const s = hostDomSel();
			if (s && !elOf(s.anchorNode)?.closest('a')) {
				const m = d.marksAt(next.anchor);
				if (m.link) {
					const clean = inheritableMarks(m);
					delete clean.link;
					shaped = caret(next.anchor.block, next.anchor.offset, clean);
				}
			}
		}
		const cur = editor.selection;
		if (
			!sameEndpoints(shaped, cur) ||
			(isRange(shaped) && isRange(cur) && shaped.marks !== undefined && cur.marks === undefined)
		)
			editor.setSelection(shaped, emit);
	};
	const adoptDomSel = (fallback?: Selection) => {
		const next = fallback ?? readDomSelection(host);
		if (!isBlocks(editor.selection) || isExp(next)) syncSel(next);
	};

	const adoptPendingRace = () => {
		if (comp || syncDepth > 0 || !hasHostFocus() || isBlocks(editor.selection)) return;
		const live = readDomSelection(host);
		if (live && lastProjected && !sameEndpoints(live, lastProjected))
			((lastProjected = live), editor.setSelection(live, false));
	};
	const txHooks = (portsOf(editor).beforeTx ??= new Set()) as Set<() => void>;
	txHooks.add(adoptPendingRace);

	const materializeIfEmpty = () => {
		if (!d.order().length && !editor.readonly)
			editor.transact((tx) => insertDefaultInTx(editor, tx, null, 0), 'materialize');
	};

	const spliceTx = (
		id: BlockId,
		off: number,
		del: number,
		ins: string | undefined,
		marks: Marks | undefined,
		nextSel: Selection | undefined,
		origin?: string
	) =>
		editor.transact((tx) => {
			tx.splice(id, off, del, ins || undefined, marks);
			if (nextSel) tx.select(nextSel);
		}, origin);

	const adoptTextDiff = (
		id: BlockId,
		modelText: string,
		domText: string,
		o?: {
			mp?: number;
			og?: string;
			mk?: Marks;
			su?: boolean;
			sb?: Selection;
			sl?: (diff: ReturnType<typeof textDiff>, marks: Marks) => Selection | undefined;
		}
	): boolean => {
		if (editor.readonly || domText === modelText) return false;
		const diff = textDiff(modelText, domText, o?.mp);
		if (diff.ins.includes('\uFFFC') || (!diff.del && !diff.ins)) return false;
		if (o?.su) backend.stopCapturing();
		if (o?.sb) editor.setSelection(o.sb, false);
		const marks =
			o?.mk ?? inheritableMarks(d.marksAt({ block: id, offset: diff.prefix + +!!diff.del }));
		spliceTx(
			id,
			diff.prefix,
			diff.del,
			diff.ins,
			marks,
			o?.sl ? o.sl(diff, marks) : caret(id, diff.prefix + diff.ins.length),
			o?.og ?? 'dom-adopt'
		);
		if (o?.su) backend.stopCapturing();
		return true;
	};

	const mo = new MutationObserver((records) => {
		if (syncDepth > 0 || comp || (pendingNativeInsert && !pendingNativeInsert[0].defaultPrevented))
			return;
		if (pendingEdit?.[1]) return pendingEdit[0]();
		const dirty = new Set<BlockId>();
		let rebuild = false;
		const isEmpty = !d.order().length;
		const hasEl = (nl: NodeList, fn: (e: Element) => boolean) =>
			[...nl].some((n) => n.nodeType === 1 && fn(n as Element));
		for (const rec of records) {
			const el = elOf(rec.target);
			if (!el || el.closest(`[${CONTROL_ATTR}],[${ATOM_ATTR}]`)) continue;
			if (isEmpty) {
				rebuild = true;
				continue;
			}
			if (
				rec.type === 'childList' &&
				(hasEl(rec.removedNodes, (r) => hasAttr(r, BLOCK_ATTR)) ||
					(rec.target === host &&
						hasEl(rec.addedNodes, (r) => !hasAttr(r, BLOCK_ATTR) && !hasAttr(r, EMPTY_ATTR))))
			)
				rebuild = true;
			const id = blockIdOf(host, el);
			const def = id ? editor.blocks.get(d.block(id)?.type ?? '') : undefined;
			if (!id || !def || def.role?.container) continue;
			const cEl = renderer.contentOf(id);
			if (def.role?.void && (!def.hasCaption || !cEl?.contains(rec.target))) continue;
			if (
				def.mount &&
				(!cEl || !host.contains(cEl) || (!cEl.contains(rec.target) && rec.target !== cEl))
			)
				continue;
			dirty.add(id);
		}
		if (!dirty.size && !rebuild) return;
		const domSelBefore = readDomSelection(host);
		withSync(() => {
			if (rebuild) renderer.renderAll();
			for (const id of dirty) {
				if (!d.block(id)) continue;
				const contentEl = renderer.contentOf(id);
				const modelText = d.textOf(id);
				const connected = !!contentEl && host.contains(contentEl);
				let domText = modelText;
				if (!connected) {
					const bEl = blockElOf(host, id);
					if (!bEl) {
						renderer.renderAll();
						continue;
					}
					let s = '';
					for (const n of bEl.childNodes)
						if (n.nodeType !== 1 || !hasAttr(n as Element, CHILDREN_ATTR))
							s += n.nodeType === 1 ? readDomText(n as HTMLElement) : (n.textContent ?? '');
					if (s) domText = s;
				} else domText = readDomText(contentEl);
				if (!(modelText && domText === modelText + modelText)) {
					const s = editor.selection;
					adoptTextDiff(id, modelText, domText, {
						mk: isCol(s) && s.anchor.block === id ? s.marks : undefined,
						sl: (diff, marks) => {
							const out = connected ? domSelBefore : caret(id, diff.prefix + diff.ins.length);
							return out && diff.del && !diff.ins && isCol(out)
								? caret(out.anchor.block, out.anchor.offset, marks)
								: out;
						}
					});
				}
				rec(id);
			}
		});
	});

	const offChange = editor.onChange((change) => {
		if (comp?.b) {
			if (change.dirty.has(comp.b) || change.removed.has(comp.b)) comp.d = true;
			if (!d.block(comp.b) && !(comp.a && backend.resolveAnchor(comp.a))) endComp();
		}
		withSync(() => renderer.patch(change, comp?.b ?? null));
	});
	const offInvalidate = editor.onInvalidate((ids) => {
		adoptPendingRace();
		withSync(() => {
			for (const id of ids ?? d.order()) if (id !== comp?.b) rec(id);
		});
	});
	const offSel = editor.onSelection(
		() => (renderer.syncSelectionDecorations(), syncDomSelection())
	);
	const offAny = editor.subscribe(() => renderer.syncReadonly());

	renderer.renderAll();
	mo.observe(host, { childList: true, subtree: true, characterData: true });
	const offPointer = attachPointer(editor, host, renderer.contentOf);

	const runKeymap = (chord: string, e: Event): boolean => {
		const list = editor.keymap.get(chord);
		for (let i = (list?.length ?? 0) - 1; i >= 0; i--)
			if (list![i]!(editor, e as KeyboardEvent) === true) return true;
		return false;
	};
	const onInput = (e: Event) => {
		if (ext(e.target)) return;
		const p = pendingNativeInsert;
		const be = pendingEdit?.[0];
		pendingNativeInsert = null;
		clearPending();
		const ie = e as InputEvent;
		const it = ie.inputType;
		if (!be && (it === 'historyUndo' || it === 'historyRedo'))
			return (INPUT_OPS[it]!(editor, ie), scroll());
		if (it === 'insertFromComposition' && comp)
			return onCompositionEnd(ie as unknown as CompositionEvent);
		if (!comp && it === 'insertCompositionText' && now() - lastCompEnd < 100) {
			const id = blockIdOf(host, e.target);
			return void (id && d.block(id) && withSync(() => rec(id)));
		}
		if (be && !editor.readonly) return be();
		if (p && !p[0].defaultPrevented && it === 'insertText' && ie.data === p[1]) {
			mo.takeRecords();
			if (!insertText(editor, p[1])) withSync(() => rec(p[2]));
		}
	};

	const onBeforeInput = (e: InputEvent) => {
		pendingNativeInsert = null;
		clearPending();
		if (ext(e.target)) return;
		if (editor.readonly) return e.preventDefault();
		let type = e.inputType;
		const isFrom = type === 'insertFromComposition';
		if (comp && (isFrom || type === 'insertCompositionText')) {
			const pts = !comp.s ? targetRangeToPoints(host, e) : null;
			if (pts) {
				const s = pts.start;
				Object.assign(comp, {
					s: true,
					b: s.block,
					o: s.offset,
					e: s.block === pts.end.block ? pts.end.offset : s.offset,
					t: d.textOf(s.block),
					a: backend.anchorAt(s)
				});
			}
			if (isFrom && e.cancelable)
				(e.preventDefault(), onCompositionEnd(e as unknown as CompositionEvent, true));
			return;
		}
		if (comp || e.isComposing || type === 'insertCompositionText') return;
		const backAsPara = type === 'insertParagraph' && now() - lastBackDown < 100;
		if (backAsPara) type = 'deleteContentBackward';
		lastBackDown = 0;

		const cancel = e.cancelable;
		const sel0 = editor.selection;
		const dt = e.dataTransfer;
		const dataText = e.data ?? dt?.getData(PLAIN) ?? '';
		let trExp = false;
		if (cancel) {
			const rawTr = firstTargetRange(e);
			if (rawTr && (!host.contains(rawTr.startContainer) || !host.contains(rawTr.endContainer)))
				return e.preventDefault();
			const rawPts = isBlocks(sel0) ? null : staticRangeToPoints(host, rawTr);
			const tr =
				rawPts &&
				!(
					type.startsWith('deleteWord') &&
					rawPts.start.block === rawPts.end.block &&
					d
						.textOf(rawPts.start.block)
						.slice(rawPts.start.offset, rawPts.end.offset)
						.includes('\uFFFC')
				)
					? rawPts
					: null;
			trExp = !!tr && !samePoint(tr.start, tr.end);
			adoptDomSel(tr ? rangeSelection(tr.start, tr.end) : null);
		}
		const sel = editor.selection;
		if (cancel && !sel && d.order().length) return e.preventDefault();

		const r = isRange(sel) ? orderedRange(d, sel) : null;
		const id0 = r?.start.block ?? null;
		const expOrBlk = isBlocks(sel) || isExp(sel);
		const delM = /^delete(Content|Word|SoftLine|HardLine)(Backward|Forward)$/.exec(type);
		const op =
			INPUT_OPS[type] ?? (portsOf(editor).inOps as Record<string, InputOp> | undefined)?.[type];
		const isIns = type === 'insertText' || type === 'insertReplacementText';
		const isDel = type.startsWith('delete');
		const finish = (ok = true) => {
			if (cancel) return ok ? done(e) : e.preventDefault();
			if (ok) scroll();
			const id1 = isRange(editor.selection) ? editor.selection.anchor.block : null;
			armPending(
				() => withSync(() => (renderer.renderAll(), rec(id0), id1 !== id0 && rec(id1))),
				true
			);
		};
		const adoptLocal = (andBack = false, mt0?: string) => {
			if (!id0 || r!.start.block !== r!.end.block) return;
			armPending(
				() =>
					d.block(id0) &&
					withSync(() => {
						const t = readBlockDom(id0);
						if (t !== null)
							adoptTextDiff(id0, d.textOf(id0), t, {
								mp: r!.start.offset,
								sb: sel!,
								og: isIns && !cancel ? 'local' : undefined,
								su: isDel
							});
						rec(id0);
					}),
				false,
				andBack ? 0 : 80,
				andBack
					? () => {
							if (d.block(id0) && readBlockDom(id0) === mt0) (deleteBackward(editor), scroll());
						}
					: undefined
			);
		};

		if (delM) {
			const back = delM[2] === 'Backward';
			const isAnd = uaMatches(/Android/);
			const txt = id0 ? d.textOf(id0) : '';
			if (
				!cancel &&
				!backAsPara &&
				delM[1] === 'Content' &&
				!expOrBlk &&
				(!r ||
					((back ? r.start.offset > 0 : r.end.offset < txt.length) &&
						txt[back ? r.start.offset - 1 : r.start.offset] !== '\uFFFC'))
			)
				return adoptLocal(back && isAnd, txt);
			const prev = isCol(sel0) ? sel0.anchor : null;
			(back ? deleteBackward : deleteForward)(editor, DEL_UNITS[delM[1]!] ?? 'char');
			const next = editor.selection;
			if (back && prev && !prev.offset && isCol(next) && next.anchor.block !== prev.block && isAnd)
				snapGuard = [next.anchor, now(), 250, true];
			return finish();
		}
		if (type === 'deleteEntireSoftLine') {
			if (!isCol(sel)) return (deleteBackward(editor), finish());
			const { block: b, offset: o } = sel.anchor;
			const t = d.textOf(b);
			const f = o ? t.lastIndexOf('\n', o - 1) + 1 : 0;
			const len = lineEnd(t, o) - f;
			return (len > 0 && spliceTx(b, f, len, undefined, undefined, caret(b, f)), finish(len > 0));
		}
		if (op) return finish(op(editor, e) !== false);
		if (isIns) {
			if (cancel && dataText === '\t' && type === 'insertText' && runKeymap('tab', e))
				return e.preventDefault();
			const isRep = type === 'insertReplacementText';
			const col = isCol(sel);
			if ((!cancel && !expOrBlk) || (cancel && isRep && e.data !== null && !trExp && col))
				return adoptLocal();
			if (dataText) {
				if (cancel && col) {
					const bid = sel.anchor.block;
					const content =
						e.isTrusted &&
						!isRep &&
						!trExp &&
						!/[\r\n]/.test(dataText) &&
						sel.marks === undefined &&
						d.block(bid) &&
						!renderer.isDecorated(bid)
							? renderer.contentOf(bid)
							: null;
					const dom = content ? getSelectionFor(host) : null;
					if (
						dom?.isCollapsed &&
						dom.anchorNode?.nodeType === 3 &&
						content!.contains(dom.anchorNode) &&
						!dom.anchorNode.parentElement?.hasAttribute(CARET_ANCHOR_ATTR) &&
						(dom.anchorOffset > 0 || !sel.anchor.offset)
					)
						return void (pendingNativeInsert = [e, dataText, bid]);
				}
				return (
					insertText(
						editor,
						dataText,
						!cancel && r && isExp(sel) && isMixedMarks(r) ? {} : undefined
					),
					finish()
				);
			}
			if (isRep && (trExp || (!cancel && expOrBlk))) return (deleteBackward(editor), finish());
			return;
		}
		if ((type === 'insertFromPaste' || type === 'insertFromDrop') && dt)
			return (pasteDataTransfer(editor, dt), finish());
		if (isDel && (trExp || (cancel ? type === 'deleteByDrag' : expOrBlk)))
			return ((trExp || expOrBlk) && deleteBackward(editor), finish());
		if (cancel && /^(?:format|indent|outdent)/.test(type)) {
			const m = type.slice(6).toLowerCase().replace('strikethrough', 'strike');
			const k =
				m === 'fontcolor' || m === 'backcolor'
					? (m[0] === 'f'
							? ['textColor', 'color']
							: ['highlight', 'background', 'backgroundColor']
						).find((n) => editor.marks.has(n))
					: '';
			finish(
				m === 'remove'
					? (clearMarks(editor), true)
					: k
						? (setMark(editor, k, e.data || null), true)
						: editor.marks.has(m) && (toggleMark(editor, m), true)
			);
		}
	};

	const runMacEmacs = (chord: string): boolean => {
		const k = chord.slice(5);
		if (k.length !== 1) return false;
		const s = editor.selection;
		const col = isCol(s);
		if ('ae'.includes(k) && isRange(s)) {
			const r = orderedRange(d, s)!;
			const a = k === 'a';
			const pt = a ? r.start : r.end;
			return (
				backend.stopCapturing(),
				editor.setSelection(caret(pt.block, a ? 0 : d.lengthOf(pt.block))),
				true
			);
		}
		const dir = 'bp'.includes(k) ? -1 : 1;
		if ('bf'.includes(k)) return col && stepHorizontal(editor, host, dir, false);
		if ('np'.includes(k)) return stepVertical(editor, dir, false, host);
		if (editor.readonly) return false;
		if ('dh'.includes(k)) return (k === 'd' ? deleteForward : deleteBackward)(editor);
		if (!col || !'tko'.includes(k)) return false;
		const { block, offset } = s.anchor;
		const text = d.textOf(block);
		if (k === 't') {
			const pos = offset >= text.length ? offset - 1 : offset;
			if (pos > 0 && pos < text.length && !/[\n\uFFFC]/.test(text.slice(pos - 1, pos + 1)))
				spliceTx(
					block,
					pos - 1,
					2,
					text[pos]! + text[pos - 1]!,
					inheritableMarks(d.marksAt({ block, offset: pos })),
					caret(block, pos + 1)
				);
			return true;
		}
		if (k === 'k' && offset >= text.length) return deleteForward(editor);
		const end = lineEnd(text, offset);
		const del = k === 'k' ? (end === offset ? 1 : end - offset) : 0;
		spliceTx(block, offset, del, k === 'o' ? '\n' : undefined, undefined, caret(block, offset));
		return true;
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (ext(e.target)) return;
		const k = e.key;
		const isCompEvt = isCompKey(e);
		if (comp && !isCompEvt) {
			if ((k === 'Backspace' || k === 'Delete') && isBlocks(editor.selection)) {
				const b = comp.b;
				endComp();
				if (b) withSync(() => rec(b), false);
			} else return;
		}
		if (comp || isCompEvt) return;
		snapGuard = null;
		clearPending();
		if (ignorePostCompEnter) {
			ignorePostCompEnter = false;
			if (
				(k === 'Enter' ||
					(k === 'Backspace' && hostDomSel()?.isCollapsed && uaMatches(/WebKit/, /Chrom|Edg/))) &&
				now() - lastCompEnd < 100
			)
				return e.preventDefault();
		}
		adoptDomSel();
		const wasCtx = ctxMenu;
		ctxMenu = false;
		const chord = eventChord(e);
		if (!chord) return;
		if (chord === 'mod+shift+v') pastePlainNext = true;
		else if (!/^(?:Shift|Meta|Control|Alt)$/.test(k)) pastePlainNext = false;
		if (runKeymap(chord, e)) return done(e);

		const mac = isMacPlatform();
		const noMod = !e.metaKey && !e.ctrlKey && !e.altKey;
		const edge =
			noMod && /^(?:Home|End|Page(?:Up|Down))$/.test(k)
				? k
				: /^mod\+(?:shift\+)?arrow(up|down)$/.test(chord)
					? `Page${k.slice(5)}`
					: '';
		const nav =
			(k === 'ArrowLeft' || k === 'ArrowRight') && !e.metaKey && (!e.ctrlKey || !mac)
				? stepHorizontal(
						editor,
						host,
						k === 'ArrowLeft' ? -1 : 1,
						e.shiftKey,
						e.altKey || (!mac && e.ctrlKey)
					)
				: (k === 'ArrowUp' || k === 'ArrowDown') && noMod
					? stepVertical(editor, k === 'ArrowUp' ? -1 : 1, e.shiftKey, host)
					: edge
						? stepEdge(editor, edge as 'Home' | 'End' | 'PageUp' | 'PageDown', e.shiftKey)
						: mac && e.ctrlKey && !e.metaKey && !e.altKey && runMacEmacs(chord);
		if (nav) return done(e);
		if (
			(chord === 'mod+a' && selectAll(editor)) ||
			(chord === 'escape' && !wasCtx && handleEscape(editor, host))
		)
			return e.preventDefault();
		const isBlk = isBlocks(editor.selection);
		if (isBlk && (chord === 'mod+c' || chord === 'mod+x')) {
			didNativeCopy = false;
			const snap = serializeSelection(editor);
			return queueMicrotask(() => {
				if (didNativeCopy || !snap) return;
				void doc.defaultView?.navigator?.clipboard?.writeText?.(snap.plain).catch(() => {});
				if (chord === 'mod+x' && !editor.readonly) deleteBackward(editor);
			});
		}
		if (chord === 'mod+z' || chord === 'mod+shift+z' || (!mac && chord === 'mod+y'))
			return (chord === 'mod+z' ? editor.undo() : editor.redo(), done(e));
		if (editor.readonly) return;
		if (!isBlk && chord === 'backspace' && uaMatches(/Android|iPad|Mobile/i))
			return void (lastBackDown = now());
		const op =
			FALLBACK_KEY_OPS[isBlk && /^(?:Back|Del)/.test(k) ? k.toLowerCase() : chord] ??
			(isBlk && k.length === 1 && noMod ? (ed: Editor) => insertText(ed, k) : undefined);
		if (op) (op(editor), done(e));
	};

	const onCompositionStart = (e: CompositionEvent) => {
		if (ext(e.target) || editor.readonly) return;
		mo.takeRecords();
		snapGuard = null;
		clearPending();
		if (!d.order().length) materializeIfEmpty();
		else adoptDomSel();
		const sel = editor.selection;
		let marks = isRange(sel) ? sel.marks : undefined;
		if (isBlocks(sel) && sel.ids.length) {
			editor.transact((tx) =>
				tx.select(caret(replaceBlocksInTx(editor, tx, sel.ids, false).block, 0))
			);
			marks = {};
		} else if (isExp(sel)) {
			const r0 = orderedRange(d, sel);
			if (r0 && isMixedMarks(r0)) marks = {};
			deleteBackward(editor);
			materializeIfEmpty();
		}
		const r = orderedRange(d, editor.selection);
		const b = r?.start.block ?? d.order()[0] ?? null;
		const o = r?.start.offset ?? 0;
		comp = {
			b,
			o,
			e: o,
			t: b ? d.textOf(b) : '',
			m: marks,
			d: false,
			a: b ? backend.anchorAt({ block: b, offset: o }) : null
		};
		attr(host, edAttr('composing'), 'true');
	};

	const adoptCompDom = (
		c: NonNullable<typeof comp>,
		id: BlockId,
		domText: string,
		sl?: (diff: ReturnType<typeof textDiff>) => Selection | undefined
	) =>
		adoptTextDiff(id, c.t, domText, {
			mp: c.o,
			og: 'local',
			mk: c.m,
			su: true,
			sl
		});

	const onCompositionEnd = (e: CompositionEvent, preferData = false) => {
		if (ext(e.target) || !comp) return;
		const c = comp;
		const domText = readBlockDom(c.b);
		const domSel = readDomSelection(host);
		const resolved = c.a ? backend.resolveAnchor(c.a) : null;
		const targetBlock = resolved?.block ?? c.b;
		const startOffset = resolved?.offset ?? c.o;
		endComp();
		withSync(() => {
			rec(c.b);
			if (targetBlock !== c.b) rec(targetBlock);
			renderer.syncSelectionDecorations();
		}, false);
		if (!targetBlock || !d.block(targetBlock)) return;
		const committed = e.data ?? '';
		const sameDom =
			!editor.readonly && !c.d && targetBlock === c.b && domText !== null && domText !== c.t;
		const emptyDel =
			!committed && sameDom && domText!.length < c.t.length && !textDiff(c.t, domText!, c.o).ins;
		if ((committed || emptyDel) && !editor.readonly) {
			const usedDiff =
				!(preferData && committed) &&
				sameDom &&
				adoptCompDom(c, targetBlock, domText!, (diff) => {
					const fb = diff.prefix + diff.ins.length;
					return caret(
						targetBlock,
						isRange(domSel) && domSel.focus.block === targetBlock && domSel.focus.offset >= fb
							? domSel.focus.offset
							: fb
					);
				});
			if (!usedDiff && committed) {
				const del = !c.d && targetBlock === c.b && c.e > c.o ? c.e - c.o : 0;
				backend.stopCapturing();
				editor.setSelection(
					del
						? rangeSelection(
								{ block: targetBlock, offset: startOffset },
								{ block: targetBlock, offset: startOffset + del }
							)
						: caret(targetBlock, startOffset, c.m),
					false
				);
				insertText(editor, committed, c.m);
				backend.stopCapturing();
			}
			scroll();
		} else editor.setSelection(caret(targetBlock, startOffset, c.m), false);
		lastCompEnd = now();
		snapGuard = isRange(editor.selection) ? [editor.selection.focus, lastCompEnd, 60, false] : null;
		ignorePostCompEnter = true;
		syncDomSelection();
	};

	const writeSelectionTransfer = (dt: DataTransfer | null): boolean => {
		const data = dt && serializeSelection(editor);
		if (!data) return false;
		dt.setData(PLAIN, data.plain);
		dt.setData('text/html', data.html);
		if (data.fragment) dt.setData(EDYTOR_FRAGMENT_MIME, data.fragment);
		return true;
	};

	const onCopy = (e: ClipboardEvent): boolean => {
		if (ext(e.target)) return false;
		didNativeCopy = true;
		adoptDomSel();
		const sel = editor.selection;
		return (
			(isBlocks(sel) || isExp(sel)) &&
			writeSelectionTransfer(e.clipboardData) &&
			(e.preventDefault(), true)
		);
	};

	const blocked = (t: EventTarget | null) => editor.readonly || !!comp || ext(t);
	let textDrag: { start: Point; end: Point } | null = null;
	let internalDrag = false;
	const clearDrag = () => ((textDrag = null), (internalDrag = false));
	const isExtDrop = (dt: DataTransfer | null) => {
		const t = [...(dt?.types ?? [])];
		const has = (k: string) => t.includes(k);
		return !has('application/x-v9-blocks') && !has('Files') && (has('text/html') || has(PLAIN));
	};
	const flushComp = () => {
		if (!comp) return;
		const c = comp;
		const dt = readBlockDom(c.b);
		endComp();
		if (c.b)
			withSync(() => {
				if (!c.d && dt !== null && dt !== c.t) adoptCompDom(c, c.b!, dt);
				rec(c.b);
			}, false);
	};

	const offHost = bindEvents(host, [
		['beforeinput', onBeforeInput as EventListener],
		['input', onInput],
		['keydown', onKeyDown as EventListener],
		['compositionstart', onCompositionStart as EventListener],
		[
			'compositionupdate',
			((e: CompositionEvent) => !blocked(e.target) && onCompositionStart(e)) as EventListener
		],
		['compositionend', onCompositionEnd as EventListener],
		['copy', onCopy as unknown as EventListener],
		[
			'cut',
			((e: ClipboardEvent) =>
				void (onCopy(e) && !editor.readonly && deleteBackward(editor))) as EventListener
		],
		[
			'paste',
			((e: ClipboardEvent) => {
				if (blocked(e.target) || !e.clipboardData) return;
				adoptDomSel();
				const plainOnly = pastePlainNext;
				pastePlainNext = false;
				pasteDataTransfer(editor, e.clipboardData, { plainOnly });
				done(e);
			}) as EventListener
		],
		[
			'dragstart',
			((e: DragEvent) => {
				textDrag = null;
				internalDrag = true;
				if (
					comp ||
					ext(e.target) ||
					elOf(e.target)?.closest(`[${edAttr('drag-handle')}],[draggable="true"]`)
				)
					return;
				adoptDomSel();
				const sel = editor.selection;
				const r = isExp(sel) ? orderedRange(d, sel) : null;
				if (!r) return;
				const dt = e.dataTransfer;
				if (writeSelectionTransfer(dt)) dt!.effectAllowed = editor.readonly ? 'copy' : 'copyMove';
				textDrag = r;
			}) as EventListener
		],
		[
			'dragover',
			((e: DragEvent) => {
				const dt = e.dataTransfer;
				if (blocked(e.target)) return;
				if (textDrag || (!internalDrag && !e.defaultPrevented && isExtDrop(dt))) {
					e.preventDefault();
					if (dt) dt.dropEffect = textDrag && !e.altKey ? 'move' : 'copy';
				}
			}) as EventListener
		],
		[
			'drop',
			((e: DragEvent) => {
				const drag = textDrag;
				const wasInt = internalDrag;
				const dt = e.dataTransfer;
				clearDrag();
				if (!drag && (wasInt || e.defaultPrevented || !isExtDrop(dt))) return;
				stopEv(e);
				if (blocked(e.target)) return;
				const to = caretPointFromEvent(host, e);
				const ok = drag
					? !!to && moveTextRange(editor, drag.start, drag.end, to, e.altKey)
					: (to && editor.setSelection(caret(to.block, to.offset)),
						!!dt && pasteDataTransfer(editor, dt));
				if (ok) scroll();
			}) as EventListener
		],
		['contextmenu', () => ((ctxMenu = true), adoptDomSel())],
		[
			'pointerdown',
			((e: PointerEvent) => {
				ctxMenu = false;
				snapGuard = null;
				touchBlocksDown =
					e.pointerType === 'touch' && isBlocks(editor.selection) && !e.defaultPrevented;
				clearPending();
				const el = comp ? elOf(e.target) : null;
				if (
					el &&
					(el.closest(`[${ATOM_ATTR}]`) ||
						(ga(el.closest(`[${BLOCK_ATTR}]`), CE) === 'false' &&
							!isInEditableCaption(host, e.target)))
				)
					flushComp();
			}) as EventListener
		],
		['mousedown', (e: Event) => void (pointerFocusing = !e.defaultPrevented)],
		[
			'click',
			(e: Event) => {
				if (
					touchBlocksDown &&
					!e.defaultPrevented &&
					isBlocks(editor.selection) &&
					!ext(e.target)
				) {
					const next = readDomSelection(host);
					if (isRange(next)) syncSel(next, true);
				}
				touchBlocksDown = false;
			}
		],
		[
			'focus',
			() => {
				const fromPointer = pointerFocusing;
				pointerFocusing = false;
				const sel = editor.selection;
				if (!sel) return;
				const domSel = hostDomSel();
				const domPt = readDomSelection(host);
				const atZero =
					!domPt || (isCol(domPt) && domPt.anchor.block === d.order()[0] && !domPt.anchor.offset);
				if (
					isBlocks(sel) ||
					(!fromPointer && (!domSel || atZero || (!isCollapsed(sel) && domSel.isCollapsed)))
				)
					syncDomSelection();
			}
		],
		[
			'blur',
			(e: Event) => {
				pointerFocusing = false;
				touchBlocksDown = false;
				flushComp();
				const rel = (e as FocusEvent).relatedTarget;
				if (rel instanceof Node && !host.contains(rel))
					writeDomSelection(host, renderer.contentOf, null);
			}
		]
	]);

	const offDoc = bindEvents(doc, [
		[
			'selectionchange',
			() => {
				pendingNativeInsert = null;
				if (comp || suppressSelectionChange || syncDepth > 0 || pendingEdit || ext(activeEl()))
					return;
				const next = readDomSelection(host);
				const cur = editor.selection;
				if (!next) {
					if (editor.readonly && isRange(cur) && !getSelectionFor(host)?.rangeCount)
						((lastProjected = null), editor.setSelection(null));
					return;
				}
				const col = isCol(next);
				if (
					col &&
					snapGuard &&
					now() - snapGuard[1] < snapGuard[2] &&
					next.anchor.block === snapGuard[0].block &&
					(snapGuard[3]
						? next.anchor.offset === snapGuard[0].offset + 1
						: !samePoint(next.anchor, snapGuard[0]))
				)
					return syncDomSelection();
				if (
					isBlocks(cur) &&
					activeEl() === host &&
					(col || (isBlocks(next) && cur.ids.includes(next.ids[0]!)))
				)
					return;
				lastProjected = next;
				syncSel(next, true);
			}
		],
		[
			'keydown',
			((e: KeyboardEvent) => e.target === doc && hasHostFocus() && onKeyDown(e)) as EventListener
		],
		['mouseup', () => void (pointerFocusing = false)],
		['dragend', clearDrag]
	]);

	return {
		host,
		renderer,
		focus() {
			const first = !editor.selection && d.order()[0];
			if (first) editor.setSelection(caret(first, 0));
			host.focus({ preventScroll: true });
			syncDomSelection();
		},
		destroy() {
			clearPending();
			txHooks.delete(adoptPendingRace);
			mo.disconnect();
			offChange();
			offInvalidate();
			offSel();
			offAny();
			offPointer();
			offHost();
			offDoc();
			renderer.destroy();
			for (const k of `${CE} role aria-multiline aria-readonly data-edytor ${edAttr('composing')}`.split(
				' '
			))
				attr(host, k);
			if (addedTranslate) attr(host, 'translate');
		}
	};
};
