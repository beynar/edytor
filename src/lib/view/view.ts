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
import { eventChord, isMacPlatform } from '../core/editor.js';
import { portsOf, sameMarks, textDiff } from '../core/local.js';
import { caret, isCollapsed, orderedRange, rangeSelection, samePoint } from '../core/selection.js';
import type { Anchor, BlockId, Editor, Marks, Point, Selection } from '../core/types.js';
import { stopEv } from '../utils/dom.js';
import {
	ATOM_ATTR,
	bindEvents,
	BLOCK_ATTR,
	blockElOf,
	blockIdOf,
	CARET_ANCHOR_ATTR,
	elOf,
	firstTargetRange,
	getSelectionFor,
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
import { applyAttrs, createRenderer } from './render.js';

export type ViewHandle = {
	readonly host: HTMLElement;
	readonly renderer: ReturnType<typeof createRenderer>;
	focus(): void;
	destroy(): void;
};

const sameEndpoints = (a: Selection, b: Selection): boolean =>
	a?.kind === 'range' &&
	b?.kind === 'range' &&
	samePoint(a.anchor, b.anchor) &&
	samePoint(a.focus, b.focus);

const isNativeControl = (t: EventTarget | null): boolean =>
	!!elOf(t)?.closest('input,textarea,select,option,[data-edytor-control]');

const activeElOf = (host: HTMLElement): Element | null => {
	const root = host.getRootNode?.() as Document | ShadowRoot;
	return (
		(root && 'activeElement' in root ? root.activeElement : null) ??
		host.ownerDocument.activeElement
	);
};

const isExternalTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (isNativeControl(target) || isNativeControl(activeElOf(host))) return true;
	if (target === host) return false;
	const el = elOf(target);
	const ce = el && host.contains(el) ? el.closest('[contenteditable]') : null;
	return (
		!!ce &&
		ce !== host &&
		!ce.hasAttribute('data-edytor-content') &&
		ce.getAttribute('contenteditable') === 'true'
	);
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
	deleteContent: delBack,
	deleteByCut: delBack,
	deleteEntireSoftLine: (ed) => deleteBackward(ed, 'block'),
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
	const addedTranslate = !host.hasAttribute('translate');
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
		block: BlockId | null;
		off: number;
		endOff: number;
		anchor: Anchor | null;
		text: string;
		marks?: Marks;
		dirty: boolean;
		seenTarget?: boolean;
	} | null = null;
	let syncDepth = 0;
	let suppressSelectionChange = false;
	let pastePlainNext = false;
	let pointerFocusing = false;
	let ctxMenu = false;
	let lastProjected: Selection = null;
	let lastCompEnd = 0;
	let lastCompCaret: Point | null = null;
	let ignorePostCompEnter = false;
	let pendingNativeInsert: { event: InputEvent; data: string; block: BlockId } | null = null;
	let pendingBrowserEdit: (() => void) | null = null;
	let didNativeCopy = false;

	const activeEl = () => activeElOf(host);
	const isCol = (s: Selection): s is Extract<Selection, { kind: 'range' }> =>
		s?.kind === 'range' && isCollapsed(s);
	const hasHostFocus = () => {
		const a = activeEl();
		return a === host || (!!a && host.contains(a) && !isNativeControl(a));
	};
	const hostDomSel = () => {
		const s = getSelectionFor(host);
		return s?.anchorNode && host.contains(s.anchorNode) ? s : null;
	};
	const endComp = () => ((comp = null), host.removeAttribute('data-edytor-composing'));
	const readBlockDom = (id: BlockId | null) => {
		const c = id ? renderer.contentOf(id) : undefined;
		return c ? readDomText(c) : null;
	};
	const withSync = (fn: () => void) => {
		syncDepth++;
		try {
			fn();
		} finally {
			mo.takeRecords();
			syncDepth--;
		}
	};
	const reconcileSync = (id: BlockId) =>
		withSync(() => (renderer.reconcileBlock(id), syncDomSelection()));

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
			const hadAnchor = !!host.querySelector(`[${CARET_ANCHOR_ATTR}]`);
			writeDomSelection(host, renderer.contentOf, editor.selection, renderer.caretAnchor);
			lastProjected = editor.selection;
			if (hadAnchor || host.querySelector(`[${CARET_ANCHOR_ATTR}]`)) mo?.takeRecords();
		} finally {
			suppressSelectionChange = false;
		}
	};

	const syncSel = (next: Selection, emit = false) => {
		if (!next) return;
		let shaped: Selection = next;
		if (next.kind === 'range' && isCollapsed(next) && next.marks === undefined) {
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
			(shaped?.kind === 'range' &&
				cur?.kind === 'range' &&
				shaped.marks !== undefined &&
				cur.marks === undefined)
		)
			editor.setSelection(shaped, emit);
	};
	const adoptDomSel = (fallback?: Selection) => {
		const next = fallback ?? readDomSelection(host);
		if (editor.selection?.kind !== 'blocks' || (next?.kind === 'range' && !isCollapsed(next)))
			syncSel(next);
	};

	const adoptPendingRace = () => {
		if (comp || syncDepth > 0 || !hasHostFocus() || editor.selection?.kind === 'blocks') return;
		const live = readDomSelection(host);
		if (live && lastProjected && !sameEndpoints(live, lastProjected)) {
			lastProjected = live;
			editor.setSelection(live, false);
		}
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
		opts?: {
			maxPrefix?: number;
			origin?: string;
			marks?: Marks;
			separateUndo?: boolean;
			selBefore?: Selection;
			sel?: (diff: ReturnType<typeof textDiff>, marks: Marks) => Selection | undefined;
		}
	): boolean => {
		if (editor.readonly || domText === modelText) return false;
		const diff = textDiff(modelText, domText, opts?.maxPrefix);
		if (diff.ins.includes('\uFFFC') || (!diff.del && !diff.ins)) return false;
		if (opts?.separateUndo) backend.stopCapturing();
		if (opts?.selBefore) editor.setSelection(opts.selBefore, false);
		const marks =
			opts?.marks ?? inheritableMarks(d.marksAt({ block: id, offset: diff.prefix + +!!diff.del }));
		spliceTx(
			id,
			diff.prefix,
			diff.del,
			diff.ins,
			marks,
			opts?.sel ? opts.sel(diff, marks) : caret(id, diff.prefix + diff.ins.length),
			opts?.origin ?? 'dom-adopt'
		);
		if (opts?.separateUndo) backend.stopCapturing();
		return true;
	};

	const mo = new MutationObserver((records) => {
		if (
			syncDepth > 0 ||
			comp ||
			(pendingNativeInsert && !pendingNativeInsert.event.defaultPrevented)
		)
			return;
		const dirty = new Set<BlockId>();
		let rebuild = false;
		const isEmpty = !d.order().length;
		const hasEl = (nl: NodeList, fn: (e: Element) => boolean) =>
			[...nl].some((n) => n.nodeType === 1 && fn(n as Element));
		for (const rec of records) {
			const el = elOf(rec.target);
			if (!el || el.closest(`[data-edytor-control],[${ATOM_ATTR}]`)) continue;
			if (isEmpty) {
				rebuild = true;
				continue;
			}
			if (
				rec.type === 'childList' &&
				(hasEl(rec.removedNodes, (r) => r.hasAttribute(BLOCK_ATTR)) ||
					(rec.target === host &&
						hasEl(
							rec.addedNodes,
							(r) => !r.hasAttribute(BLOCK_ATTR) && !r.hasAttribute('data-edytor-empty')
						)))
			)
				rebuild = true;
			const id = blockIdOf(host, el);
			const def = id ? editor.blocks.get(d.block(id)?.type ?? '') : undefined;
			if (!id || !def || def.role?.container) continue;
			const cEl = renderer.contentOf(id);
			if (def.role?.void && (!def.hasCaption || !cEl?.contains(rec.target))) continue;
			if (def.mount && cEl && host.contains(cEl) && !cEl.contains(rec.target) && rec.target !== cEl)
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
					let acc = '';
					let has = false;
					for (const n of bEl.childNodes) {
						if (n.nodeType === 1 && (n as Element).hasAttribute('data-edytor-children')) continue;
						has = true;
						acc += n.nodeType === 1 ? readDomText(n as HTMLElement) : (n.textContent ?? '');
					}
					if (has) domText = acc;
				} else domText = readDomText(contentEl);
				if (!(modelText && domText === modelText + modelText)) {
					const s = editor.selection;
					adoptTextDiff(id, modelText, domText, {
						marks:
							s?.kind === 'range' && isCollapsed(s) && s.anchor.block === id ? s.marks : undefined,
						sel: (diff, marks) => {
							const out = connected ? domSelBefore : caret(id, diff.prefix + diff.ins.length);
							return out && diff.del && !diff.ins && out.kind === 'range' && isCollapsed(out)
								? caret(out.anchor.block, out.anchor.offset, marks)
								: out;
						}
					});
				}
				renderer.reconcileBlock(id);
			}
			syncDomSelection();
		});
	});

	const offChange = editor.onChange((change) => {
		if (comp?.block) {
			if (change.dirty.has(comp.block) || change.removed.has(comp.block)) comp.dirty = true;
			if (!d.block(comp.block) && !(comp.anchor && backend.resolveAnchor(comp.anchor))) endComp();
		}
		withSync(() => (renderer.patch(change, comp?.block ?? null), syncDomSelection()));
	});
	const offInvalidate = editor.onInvalidate((ids) => {
		adoptPendingRace();
		withSync(() => {
			for (const id of ids ?? d.order()) if (id !== comp?.block) renderer.reconcileBlock(id);
			syncDomSelection();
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
	const endCompFromInput = (e: InputEvent, preferData = false) =>
		onCompositionEnd(
			{ target: e.target, data: e.data ?? '' } as unknown as CompositionEvent,
			preferData
		);

	const deferBlock = (id: BlockId, fn: (mt: string) => void) => {
		pendingBrowserEdit = () =>
			d.block(id) &&
			withSync(() => {
				fn(d.textOf(id));
				renderer.reconcileBlock(id);
				syncDomSelection();
			});
	};
	const adoptDom = (id: BlockId, opts?: Parameters<typeof adoptTextDiff>[3]) =>
		deferBlock(id, (mt) => {
			const dt = readBlockDom(id);
			if (dt !== null) adoptTextDiff(id, mt, dt, opts);
		});

	const onInput = (e: Event) => {
		if (ext(e.target)) return;
		const p = pendingNativeInsert;
		const be = pendingBrowserEdit;
		pendingNativeInsert = pendingBrowserEdit = null;
		const ie = e as InputEvent;
		const it = ie.inputType;
		if (it === 'historyUndo' || it === 'historyRedo')
			return (it === 'historyUndo' ? editor.undo() : editor.redo(), scroll());
		if (it === 'insertFromComposition' && comp) return endCompFromInput(ie);
		if (!comp && it === 'insertCompositionText' && Date.now() - lastCompEnd < 100) {
			const id = blockIdOf(host, e.target);
			if (id && d.block(id)) reconcileSync(id);
			return;
		}
		if (be && !editor.readonly) return be();
		if (p && !p.event.defaultPrevented && it === 'insertText' && ie.data === p.data) {
			mo.takeRecords();
			if (!insertText(editor, p.data)) (renderer.reconcileBlock(p.block), syncDomSelection());
		}
	};

	const onBeforeInput = (e: InputEvent) => {
		pendingNativeInsert = pendingBrowserEdit = null;
		if (ext(e.target)) return;
		if (editor.readonly) return e.preventDefault();
		const type = e.inputType;
		const isFrom = type === 'insertFromComposition';
		if (comp && (isFrom || type === 'insertCompositionText')) {
			const pts = !comp.seenTarget ? targetRangeToPoints(host, e) : null;
			if (pts) {
				const s = pts.start;
				Object.assign(comp, {
					seenTarget: true,
					block: s.block,
					off: s.offset,
					endOff: s.block === pts.end.block ? pts.end.offset : s.offset,
					text: d.textOf(s.block),
					anchor: backend.anchorAt(s)
				});
			}
			if (isFrom && e.cancelable) (e.preventDefault(), endCompFromInput(e, true));
			return;
		}
		if (comp || e.isComposing || type === 'insertCompositionText') return;
		const sel0 = editor.selection;
		const dataText = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
		if (!e.cancelable) {
			const r = sel0?.kind === 'range' ? orderedRange(d, sel0) : null;
			const back = type === 'deleteContentBackward';
			if (
				type === 'insertParagraph' ||
				((back || type === 'deleteContentForward') &&
					(sel0?.kind === 'blocks' ||
						(!!r &&
							(r.start.block !== r.end.block ||
								(isCollapsed(sel0!) &&
									(back ? !r.start.offset : r.end.offset >= d.lengthOf(r.end.block)))))))
			) {
				const fn = type === 'insertParagraph' ? splitBlock : back ? deleteBackward : deleteForward;
				pendingBrowserEdit = () => (
					withSync(() => (renderer.renderAll(), sel0 && editor.setSelection(sel0, false))),
					fn(editor),
					scroll()
				);
			} else if (r && r.start.block === r.end.block) {
				const id = r.start.block;
				const origin = /^insert(?:Text|ReplacementText)$/.test(type) ? 'local' : undefined;
				if (
					r.start.offset !== r.end.offset &&
					type === 'insertReplacementText' &&
					(e.data !== null || !!e.dataTransfer)
				)
					deferBlock(id, (mt) => {
						if (mt.slice(r.start.offset, r.end.offset) !== dataText)
							spliceTx(
								id,
								r.start.offset,
								r.end.offset - r.start.offset,
								dataText,
								inheritableMarks(d.marksAt({ block: id, offset: r.start.offset + 1 })),
								caret(id, r.start.offset + dataText.length),
								origin ?? 'dom-adopt'
							);
					});
				else adoptDom(id, { selBefore: sel0!, origin, separateUndo: type.startsWith('delete') });
			}
			return;
		}

		const rawTr = firstTargetRange(e);
		if (rawTr && (!host.contains(rawTr.startContainer) || !host.contains(rawTr.endContainer)))
			return e.preventDefault();
		const rawPts = sel0?.kind === 'blocks' ? null : staticRangeToPoints(host, rawTr);
		const tr =
			rawPts &&
			!(
				/^deleteWord/.test(type) &&
				rawPts.start.block === rawPts.end.block &&
				d
					.textOf(rawPts.start.block)
					.slice(rawPts.start.offset, rawPts.end.offset)
					.includes('\uFFFC')
			)
				? rawPts
				: null;
		const trExp = !!tr && !samePoint(tr.start, tr.end);
		adoptDomSel(tr ? rangeSelection(tr.start, tr.end) : null);
		const sel = editor.selection;
		if (!sel && d.order().length) return e.preventDefault();

		const delM = /^delete(Content|Word|SoftLine|HardLine)(Backward|Forward)$/.exec(type);
		const op =
			INPUT_OPS[type] ?? (portsOf(editor).inOps as Record<string, InputOp> | undefined)?.[type];
		if (delM)
			return (
				(delM[2] === 'Forward' ? deleteForward : deleteBackward)(
					editor,
					DEL_UNITS[delM[1]!] ?? 'char'
				),
				done(e)
			);
		if (op) {
			e.preventDefault();
			if (op(editor, e) !== false) scroll();
			return;
		}
		if (type === 'insertText' || type === 'insertReplacementText') {
			if (dataText === '\t' && type === 'insertText' && runKeymap('tab', e))
				return e.preventDefault();
			const isRep = type === 'insertReplacementText';
			const col = isCol(sel);
			if (isRep && e.data !== null && !trExp && col)
				return adoptDom(sel.anchor.block, { selBefore: sel });
			if (dataText) {
				const blk =
					e.isTrusted &&
					!isRep &&
					!trExp &&
					!/[\r\n]/.test(dataText) &&
					col &&
					sel.marks === undefined
						? d.block(sel.anchor.block)
						: null;
				const content =
					blk && !editor.blocks.get(blk.type)?.decorateRuns ? renderer.contentOf(blk.id) : null;
				const dom = content ? getSelectionFor(host) : null;
				if (
					dom?.isCollapsed &&
					dom.anchorNode?.nodeType === 3 &&
					content!.contains(dom.anchorNode) &&
					!dom.anchorNode.parentElement?.hasAttribute(CARET_ANCHOR_ATTR) &&
					(dom.anchorOffset > 0 || !(sel as { anchor: { offset: number } }).anchor.offset)
				)
					return void (pendingNativeInsert = { event: e, data: dataText, block: blk!.id });
				return (insertText(editor, dataText), done(e));
			}
			if (isRep && trExp) return (deleteBackward(editor), done(e));
			return;
		}
		if ((type === 'insertFromPaste' || type === 'insertFromDrop') && e.dataTransfer)
			return (pasteDataTransfer(editor, e.dataTransfer), done(e));
		if (type.startsWith('delete') && (trExp || type === 'deleteByDrag'))
			return (
				(trExp || (sel?.kind === 'range' && !isCollapsed(sel))) && deleteBackward(editor),
				done(e)
			);
		if (/^(?:format|indent|outdent)/.test(type)) {
			e.preventDefault();
			const m = type.slice(6).toLowerCase().replace('strikethrough', 'strike');
			if (m === 'remove') (clearMarks(editor), scroll());
			else if (m === 'fontcolor' || m === 'backcolor') {
				const k = (
					m[0] === 'f' ? ['textColor', 'color'] : ['highlight', 'background', 'backgroundColor']
				).find((n) => editor.marks.has(n));
				if (k) (setMark(editor, k, e.data || null), scroll());
			} else if (editor.marks.has(m)) (toggleMark(editor, m), scroll());
		}
	};

	const runMacEmacs = (chord: string): boolean => {
		const s = editor.selection;
		const col = isCol(s);
		const k = chord[5];
		if ((k === 'a' || k === 'e') && s?.kind === 'range') {
			const r = orderedRange(d, s)!;
			const pt = k === 'a' ? r.start : r.end;
			return (
				backend.stopCapturing(),
				editor.setSelection(caret(pt.block, k === 'a' ? 0 : d.lengthOf(pt.block))),
				true
			);
		}
		if (k === 'b' || k === 'f')
			return col && stepHorizontal(editor, host, k === 'b' ? -1 : 1, false);
		if (k === 'n' || k === 'p') return stepVertical(editor, k === 'n' ? 1 : -1, false, host);
		if (editor.readonly) return false;
		if (k === 'd' || k === 'h') return (k === 'd' ? deleteForward : deleteBackward)(editor);
		if (!col || !'tko'.includes(k ?? '')) return false;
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
		const nl = text.indexOf('\n', offset);
		const del = k === 'k' ? (nl === offset ? 1 : (nl >= 0 ? nl : text.length) - offset) : 0;
		spliceTx(block, offset, del, k === 'o' ? '\n' : undefined, undefined, caret(block, offset));
		return true;
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (ext(e.target)) return;
		const k = e.key;
		const isCompEvt = e.isComposing || e.keyCode === 229 || k === 'Process';
		if (comp && !isCompEvt) {
			if ((k === 'Backspace' || k === 'Delete') && editor.selection?.kind === 'blocks') {
				const b = comp.block;
				endComp();
				if (b) withSync(() => renderer.reconcileBlock(b));
			} else return;
		}
		if (comp || isCompEvt) return;
		lastCompCaret = null;
		if (ignorePostCompEnter) {
			ignorePostCompEnter = false;
			const ua = navigator.userAgent;
			if (
				(k === 'Enter' ||
					(k === 'Backspace' &&
						hostDomSel()?.isCollapsed &&
						/WebKit/.test(ua) &&
						!/Chrom|Edg/.test(ua))) &&
				Date.now() - lastCompEnd < 100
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
			noMod && /^(?:Home|End|PageUp|PageDown)$/.test(k)
				? k
				: /^mod\+(?:shift\+)?arrow(up|down)$/.test(chord)
					? k[5] === 'U'
						? 'PageUp'
						: 'PageDown'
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
		const isBlk = editor.selection?.kind === 'blocks';
		if (isBlk && (chord === 'mod+c' || chord === 'mod+x')) {
			didNativeCopy = false;
			const isCut = chord === 'mod+x';
			const snap = serializeSelection(editor);
			return queueMicrotask(() => {
				if (didNativeCopy || !snap) return;
				void doc.defaultView?.navigator?.clipboard?.writeText?.(snap.plain).catch(() => {});
				if (isCut && !editor.readonly) deleteBackward(editor);
			});
		}
		if (chord === 'mod+z' || chord === 'mod+shift+z' || (!mac && chord === 'mod+y'))
			return (chord === 'mod+z' ? editor.undo() : editor.redo(), done(e));
		if (editor.readonly) return;
		const op =
			FALLBACK_KEY_OPS[chord] ??
			(isBlk
				? k === 'Backspace'
					? deleteBackward
					: k === 'Delete'
						? deleteForward
						: k.length === 1 && noMod
							? (ed: Editor) => insertText(ed, k)
							: undefined
				: undefined);
		if (op) (op(editor), done(e));
	};

	const onCompositionStart = (e: CompositionEvent) => {
		if (ext(e.target) || editor.readonly) return;
		mo.takeRecords();
		lastCompCaret = null;
		if (!d.order().length) materializeIfEmpty();
		else adoptDomSel();
		const sel = editor.selection;
		let marks = sel?.kind === 'range' ? sel.marks : undefined;
		if (sel?.kind === 'blocks' && sel.ids.length) {
			editor.transact((tx) =>
				tx.select(caret(replaceBlocksInTx(editor, tx, sel.ids, false).block, 0))
			);
			marks = {};
		} else if (sel?.kind === 'range' && !isCollapsed(sel)) {
			const r0 = orderedRange(d, sel);
			if (
				r0 &&
				!sameMarks(
					d.marksAt({ block: r0.start.block, offset: r0.start.offset + 1 }),
					d.marksAt(r0.end)
				)
			)
				marks = {};
			deleteBackward(editor);
			materializeIfEmpty();
		}
		const r = orderedRange(d, editor.selection);
		const block = r?.start.block ?? d.order()[0] ?? null;
		const off = r?.start.offset ?? 0;
		comp = {
			block,
			off,
			endOff: off,
			text: block ? d.textOf(block) : '',
			marks,
			dirty: false,
			anchor: block ? backend.anchorAt({ block, offset: off }) : null
		};
		host.setAttribute('data-edytor-composing', 'true');
	};

	const adoptCompDom = (
		c: NonNullable<typeof comp>,
		id: BlockId,
		domText: string,
		sel?: (diff: ReturnType<typeof textDiff>) => Selection | undefined
	) =>
		adoptTextDiff(id, c.text, domText, {
			maxPrefix: c.off,
			origin: 'local',
			marks: c.marks,
			separateUndo: true,
			sel
		});

	const onCompositionEnd = (e: CompositionEvent, preferData = false) => {
		if (ext(e.target) || !comp) return;
		const c = comp;
		const domText = readBlockDom(c.block);
		const domSel = readDomSelection(host);
		const resolved = c.anchor ? backend.resolveAnchor(c.anchor) : null;
		const targetBlock = resolved?.block ?? c.block;
		const startOffset = resolved?.offset ?? c.off;
		endComp();
		withSync(() => {
			if (c.block) renderer.reconcileBlock(c.block);
			if (targetBlock && targetBlock !== c.block) renderer.reconcileBlock(targetBlock);
			renderer.syncSelectionDecorations();
		});
		if (!targetBlock || !d.block(targetBlock)) return;
		const committed = e.data ?? '';
		const sameDom =
			!editor.readonly &&
			!c.dirty &&
			targetBlock === c.block &&
			domText !== null &&
			domText !== c.text;
		const emptyDel =
			!committed &&
			sameDom &&
			domText!.length < c.text.length &&
			!textDiff(c.text, domText!, c.off).ins;
		if ((committed || emptyDel) && !editor.readonly) {
			const usedDiff =
				!(preferData && committed) &&
				sameDom &&
				adoptCompDom(c, targetBlock, domText!, (diff) => {
					const fb = diff.prefix + diff.ins.length;
					return caret(
						targetBlock,
						domSel?.kind === 'range' &&
							domSel.focus.block === targetBlock &&
							domSel.focus.offset >= fb
							? domSel.focus.offset
							: fb
					);
				});
			if (!usedDiff && committed) {
				const del = !c.dirty && targetBlock === c.block && c.endOff > c.off ? c.endOff - c.off : 0;
				backend.stopCapturing();
				editor.setSelection(
					del
						? rangeSelection(
								{ block: targetBlock, offset: startOffset },
								{ block: targetBlock, offset: startOffset + del }
							)
						: caret(targetBlock, startOffset, c.marks),
					false
				);
				insertText(editor, committed, c.marks);
				backend.stopCapturing();
			}
			scroll();
		} else editor.setSelection(caret(targetBlock, startOffset, c.marks), false);
		lastCompEnd = Date.now();
		lastCompCaret = editor.selection?.kind === 'range' ? editor.selection.focus : null;
		ignorePostCompEnter = true;
		syncDomSelection();
	};

	const writeSelectionTransfer = (dt: DataTransfer | null): boolean => {
		const data = dt && serializeSelection(editor);
		if (!data) return false;
		dt.setData('text/plain', data.plain);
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
			!!sel &&
			(sel.kind === 'blocks' || !isCollapsed(sel)) &&
			writeSelectionTransfer(e.clipboardData) &&
			(e.preventDefault(), true)
		);
	};

	const blocked = (t: EventTarget | null) => editor.readonly || !!comp || ext(t);
	let textDrag: { start: Point; end: Point } | null = null;
	let internalDrag = false;
	const isExtDrop = (dt: DataTransfer | null) => {
		const t = Array.from(dt?.types ?? []);
		return (
			!t.includes('application/x-v9-blocks') &&
			!t.includes('Files') &&
			(t.includes('text/html') || t.includes('text/plain'))
		);
	};
	const flushComp = () => {
		if (!comp) return;
		const c = comp;
		const dt = readBlockDom(c.block);
		endComp();
		if (c.block)
			withSync(() => {
				if (!c.dirty && dt !== null && dt !== c.text) adoptCompDom(c, c.block!, dt);
				renderer.reconcileBlock(c.block!);
			});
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
				void (
					!ext(e.target) &&
					onCopy(e) &&
					!editor.readonly &&
					deleteBackward(editor)
				)) as EventListener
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
					elOf(e.target)?.closest('[data-edytor-drag-handle],[draggable="true"]')
				)
					return;
				adoptDomSel();
				const sel = editor.selection;
				const r = sel?.kind === 'range' && !isCollapsed(sel) ? orderedRange(d, sel) : null;
				if (!r) return;
				if (writeSelectionTransfer(e.dataTransfer))
					e.dataTransfer!.effectAllowed = editor.readonly ? 'copy' : 'copyMove';
				textDrag = r;
			}) as EventListener
		],
		[
			'dragover',
			((e: DragEvent) => {
				if (blocked(e.target)) return;
				if (textDrag || (!internalDrag && !e.defaultPrevented && isExtDrop(e.dataTransfer))) {
					e.preventDefault();
					if (e.dataTransfer) e.dataTransfer.dropEffect = textDrag && !e.altKey ? 'move' : 'copy';
				}
			}) as EventListener
		],
		[
			'drop',
			((e: DragEvent) => {
				const drag = textDrag;
				const wasInt = internalDrag;
				textDrag = null;
				internalDrag = false;
				if (!drag && (wasInt || e.defaultPrevented || !isExtDrop(e.dataTransfer))) return;
				stopEv(e);
				if (blocked(e.target)) return;
				const to = caretPointFromEvent(host, e);
				const ok = drag
					? !!to && moveTextRange(editor, drag.start, drag.end, to, e.altKey)
					: (to && editor.setSelection(caret(to.block, to.offset)),
						!!e.dataTransfer && pasteDataTransfer(editor, e.dataTransfer));
				if (ok) scroll();
			}) as EventListener
		],
		['contextmenu', () => ((ctxMenu = true), adoptDomSel())],
		[
			'pointerdown',
			((e: PointerEvent) => {
				ctxMenu = false;
				pointerFocusing = true;
				lastCompCaret = null;
				const el = comp ? elOf(e.target) : null;
				if (
					el &&
					(el.closest(`[${ATOM_ATTR}]`) ||
						(el.closest(`[${BLOCK_ATTR}]`)?.getAttribute('contenteditable') === 'false' &&
							!isInEditableCaption(host, e.target)))
				)
					flushComp();
			}) as EventListener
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
					(!fromPointer && atZero) ||
					sel.kind === 'blocks' ||
					!domSel ||
					(!isCollapsed(sel) && domSel.isCollapsed)
				)
					syncDomSelection();
			}
		],
		[
			'blur',
			(e: Event) => {
				pointerFocusing = false;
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
				if (comp || suppressSelectionChange || syncDepth > 0 || ext(activeEl())) return;
				const next = readDomSelection(host);
				if (!next) {
					const dom = getSelectionFor(host);
					if (editor.readonly && editor.selection?.kind === 'range' && !dom?.rangeCount)
						((lastProjected = null), editor.setSelection(null));
					return;
				}
				const col = isCol(next);
				if (
					col &&
					lastCompCaret &&
					Date.now() - lastCompEnd < 60 &&
					next.anchor.block === lastCompCaret.block &&
					!samePoint(next.anchor, lastCompCaret)
				)
					return syncDomSelection();
				if (col && editor.selection?.kind === 'blocks' && activeEl() === host) return;
				lastProjected = next;
				syncSel(next, true);
			}
		],
		[
			'keydown',
			((e: KeyboardEvent) => e.target === doc && hasHostFocus() && onKeyDown(e)) as EventListener
		],
		['dragend', () => ((textDrag = null), (internalDrag = false))]
	]);

	return {
		host,
		renderer,
		focus() {
			if (!editor.selection) {
				const first = d.order()[0];
				if (first) editor.setSelection(caret(first, 0));
			}
			host.focus({ preventScroll: true });
			syncDomSelection();
		},
		destroy() {
			txHooks.delete(adoptPendingRace);
			mo.disconnect();
			for (const off of [offChange, offInvalidate, offSel, offAny, offPointer, offHost, offDoc])
				off();
			renderer.destroy();
			for (const k of 'contenteditable role aria-multiline aria-readonly data-edytor data-edytor-composing'.split(
				' '
			))
				host.removeAttribute(k);
			if (addedTranslate) host.removeAttribute('translate');
		}
	};
};
