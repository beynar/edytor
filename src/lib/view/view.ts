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
	toggleMark
} from '../commands/text.js';
import { eventChord, isMacPlatform } from '../core/editor.js';
import { beforeTransactHooks, textDiff } from '../core/local.js';
import { caret, isCollapsed, orderedRange, rangeSelection, samePoint } from '../core/selection.js';
import type { Anchor, BlockId, Editor, Marks, Point, Selection } from '../core/types.js';
import {
	bindEvents,
	BLOCK_ATTR,
	blockElOf,
	blockIdOf,
	CARET_ANCHOR_ATTR,
	elOf,
	firstTargetRange,
	getSelectionFor,
	readDomSelection,
	readDomText,
	scrollCaretIntoView,
	staticRangeToPoints,
	targetRangeToPoints,
	writeDomSelection
} from './domSelection.js';
import { handleEscape, selectAll, stepEdge, stepHorizontal, stepVertical } from './navigation.js';
import { attachPointer, caretPointFromEvent } from './pointer.js';
import { createRenderer } from './render.js';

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

const isExternalTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (isNativeControl(target) || isNativeControl(host.ownerDocument.activeElement)) return true;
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

const toggleList = (ed: Editor, target: string) => {
	const id = ed.selection?.kind === 'range' ? ed.selection.anchor.block : ed.selection?.ids[0];
	if (id && ed.blocks.has(target)) {
		ed.transact((tx) =>
			tx.patch(id, { type: tx.doc.block(id)?.type === target ? ed.defaultBlockType : target })
		);
	}
};

// Returns `false` when the inputType should NOT scroll (prevented no-op or unhandled)
const INPUT_OPS: Record<string, (ed: Editor, e: InputEvent) => boolean | void> = {
	insertParagraph: (ed) => void splitBlock(ed),
	insertLineBreak: (ed) => void lineBreak(ed),
	deleteContentBackward: (ed) => void deleteBackward(ed),
	deleteByCut: (ed) => void deleteBackward(ed),
	deleteWordBackward: (ed) => void deleteBackward(ed, 'word'),
	deleteContentForward: (ed) => void deleteForward(ed),
	deleteWordForward: (ed) => void deleteForward(ed, 'word'),
	historyUndo: (ed) => void ed.undo(),
	historyRedo: (ed) => void ed.redo(),
	insertLink: (ed, e) => void (e.data && setMark(ed, 'link', e.data)),
	insertOrderedList: (ed) => toggleList(ed, 'ordered'),
	insertUnorderedList: (ed) => toggleList(ed, 'bullet'),
	insertHorizontalRule: (ed) => {
		if (!ed.blocks.has('divider')) return;
		const id =
			ed.selection?.kind === 'range' ? ed.selection.anchor.block : ed.selection?.ids.at(-1);
		const pos = id ? ed.doc.positionOf(id) : undefined;
		ed.transact((tx) => {
			const [hr] = tx.insert(pos?.parent ?? null, pos ? pos.index + 1 : 0, [{ type: 'divider' }]);
			if (hr) tx.select({ kind: 'blocks', ids: [hr] });
		});
	},
	insertTranspose: (ed, e) => (e.data ? void insertText(ed, e.data) : false),
	insertFromYank: (ed, e) => (e.data ? void insertText(ed, e.data) : false)
};

const FALLBACK_KEY_OPS: Record<string, (ed: Editor) => unknown> = {
	enter: splitBlock,
	'shift+enter': lineBreak,
	backspace: deleteBackward,
	delete: deleteForward
};

/**
 * Imperative browser view (zero framework dependency):
 * owns contentEditable host, input/IME/navigation/pointer/clipboard/selection events, and DOM repair.
 */
export const createView = (editor: Editor, host: HTMLElement): ViewHandle => {
	for (const [k, v] of [
		['role', 'textbox'],
		['aria-multiline', 'true'],
		['data-edytor', '']
	] as const) {
		host.setAttribute(k, v);
	}

	const doc = host.ownerDocument;
	const renderer = createRenderer(editor, host);

	let comp: {
		block: BlockId | null;
		off: number;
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
	let lastProjected: Selection = null;
	let lastCompEnd = 0;
	let lastCompCaret: Point | null = null;
	let ignorePostCompEnter = false;
	let pendingNativeInsert: { event: InputEvent; data: string; block: BlockId } | null = null;
	let pendingBrowserEdit: {
		block: BlockId;
		selBefore?: Selection;
		from?: number;
		to?: number;
		data?: string;
		separateUndo?: boolean;
	} | null = null;

	const activeEl = () => {
		const root = host.getRootNode?.() as Document | ShadowRoot;
		return (root && 'activeElement' in root ? root.activeElement : null) ?? doc.activeElement;
	};
	const hasHostFocus = () => {
		const a = activeEl();
		return a === host || (!!a && host.contains(a) && !isNativeControl(a));
	};
	const hostDomSel = () => {
		const s = getSelectionFor(host);
		return s?.anchorNode && host.contains(s.anchorNode) ? s : null;
	};
	const endComp = () => ((comp = null), host.removeAttribute('data-edytor-composing'));
	const withSync = (fn: () => void) => {
		syncDepth++;
		try {
			fn();
		} finally {
			mo.takeRecords();
			syncDepth--;
		}
	};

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
				const m = editor.doc.marksAt(next.anchor);
				if (m.link) {
					const clean = inheritableMarks(m);
					delete clean.link;
					shaped = caret(next.anchor.block, next.anchor.offset, clean);
				}
			}
		}
		if (
			!sameEndpoints(shaped, editor.selection) ||
			(shaped?.kind === 'range' &&
				editor.selection?.kind === 'range' &&
				shaped.marks !== undefined &&
				editor.selection.marks === undefined)
		) {
			editor.setSelection(shaped, emit);
		}
	};
	const adoptDomSel = (fallback?: Selection) => {
		if (editor.selection?.kind !== 'blocks') syncSel(fallback ?? readDomSelection(host));
	};

	const adoptPendingRace = () => {
		if (comp || syncDepth > 0 || !hasHostFocus() || editor.selection?.kind === 'blocks') return;
		const live = readDomSelection(host);
		if (live && lastProjected && !sameEndpoints(live, lastProjected)) {
			lastProjected = live;
			editor.setSelection(live, false);
		}
	};
	const txHooks =
		beforeTransactHooks.get(editor) ?? beforeTransactHooks.set(editor, new Set()).get(editor)!;
	txHooks.add(adoptPendingRace);

	const materializeIfEmpty = () => {
		if (!editor.doc.order().length && !editor.readonly) {
			editor.transact((tx) => insertDefaultInTx(editor, tx, null, 0), 'materialize');
		}
	};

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
		if (opts?.separateUndo) editor.backend.stopCapturing();
		if (opts?.selBefore) editor.setSelection(opts.selBefore, false);
		const marks =
			opts?.marks ??
			inheritableMarks(editor.doc.marksAt({ block: id, offset: diff.prefix + (diff.del ? 1 : 0) }));
		editor.transact((tx) => {
			tx.splice(id, diff.prefix, diff.del, diff.ins || undefined, marks);
			const nextSel = opts?.sel ? opts.sel(diff, marks) : caret(id, diff.prefix + diff.ins.length);
			if (nextSel) tx.select(nextSel);
		}, opts?.origin ?? 'dom-adopt');
		if (opts?.separateUndo) editor.backend.stopCapturing();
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
		for (const rec of records) {
			const el = elOf(rec.target);
			if (!el || el.closest('[data-edytor-control]')) continue;
			if (
				rec.type === 'childList' &&
				[...rec.removedNodes].some(
					(r) => r.nodeType === 1 && (r as Element).hasAttribute(BLOCK_ATTR)
				)
			) {
				rebuild = true;
			}
			const id = blockIdOf(host, el);
			const def = id ? editor.blocks.get(editor.doc.block(id)?.type ?? '') : undefined;
			if (!id || !def || def.role?.container) continue;
			if (def.role?.void && (!def.hasCaption || !renderer.contentOf(id)?.contains(rec.target)))
				continue;
			dirty.add(id);
		}
		if (!dirty.size && !rebuild) return;
		const domSelBefore = readDomSelection(host);
		withSync(() => {
			if (rebuild) renderer.renderAll();
			for (const id of dirty) {
				if (!editor.doc.block(id)) continue;
				const contentEl = renderer.contentOf(id);
				const modelText = editor.doc.textOf(id);
				const connected = !!contentEl && host.contains(contentEl);
				let domText = modelText;
				if (!connected) {
					const bEl = blockElOf(host, id);
					if (!bEl) {
						renderer.renderAll();
						continue;
					}
					const stray = [...bEl.childNodes].filter(
						(n) => !(n.nodeType === 1 && (n as Element).hasAttribute('data-edytor-children'))
					);
					if (stray.length)
						domText = stray
							.map((n) =>
								n.nodeType === 1 ? readDomText(n as HTMLElement) : (n.textContent ?? '')
							)
							.join('');
				} else domText = readDomText(contentEl);
				if (!(modelText && domText === modelText + modelText)) {
					adoptTextDiff(id, modelText, domText, {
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
			if (
				!editor.doc.block(comp.block) &&
				!(comp.anchor && editor.backend.resolveAnchor(comp.anchor))
			)
				endComp();
		}
		withSync(() => (renderer.patch(change, comp?.block ?? null), syncDomSelection()));
	});
	const offInvalidate = editor.onInvalidate((ids) =>
		withSync(() => {
			for (const id of ids ?? editor.doc.order())
				if (id !== comp?.block) renderer.reconcileBlock(id);
			syncDomSelection();
		})
	);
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
		const p = pendingNativeInsert;
		const be = pendingBrowserEdit;
		pendingNativeInsert = pendingBrowserEdit = null;
		const ie = e as InputEvent;
		if (ie.inputType === 'historyUndo') return void editor.undo();
		if (ie.inputType === 'historyRedo') return void editor.redo();
		if (ie.inputType === 'insertFromComposition' && comp) {
			return onCompositionEnd({
				target: e.target,
				data: ie.data ?? ''
			} as unknown as CompositionEvent);
		}
		if (!comp && ie.inputType === 'insertCompositionText' && Date.now() - lastCompEnd < 100) {
			const id = blockIdOf(host, e.target);
			if (id && editor.doc.block(id))
				withSync(() => (renderer.reconcileBlock(id), syncDomSelection()));
			return;
		}
		if (be && !editor.readonly && editor.doc.block(be.block)) {
			withSync(() => {
				const modelText = editor.doc.textOf(be.block);
				if (be.from !== undefined && be.to !== undefined && be.data !== undefined) {
					const nextText = modelText.slice(0, be.from) + be.data + modelText.slice(be.to);
					adoptTextDiff(be.block, modelText, nextText, {
						maxPrefix: be.from,
						marks: inheritableMarks(editor.doc.marksAt({ block: be.block, offset: be.from + 1 })),
						sel: () => caret(be.block, be.from! + be.data!.length)
					});
				} else {
					const cEl = renderer.contentOf(be.block);
					if (cEl) adoptTextDiff(be.block, modelText, readDomText(cEl), be);
				}
				renderer.reconcileBlock(be.block);
				syncDomSelection();
			});
			return;
		}
		if (!p || p.event.defaultPrevented || ie.inputType !== 'insertText' || ie.data !== p.data)
			return;
		mo.takeRecords();
		if (!insertText(editor, p.data)) (renderer.reconcileBlock(p.block), syncDomSelection());
	};

	const onBeforeInput = (e: InputEvent) => {
		pendingNativeInsert = pendingBrowserEdit = null;
		if (isExternalTarget(host, e.target)) return;
		if (editor.readonly) return e.preventDefault();
		const type = e.inputType;
		if (comp && type === 'insertFromComposition') {
			e.preventDefault();
			return onCompositionEnd({
				target: e.target,
				data: e.data ?? ''
			} as unknown as CompositionEvent);
		}
		if (comp && type === 'insertCompositionText') {
			if (!comp.seenTarget) {
				const pts = targetRangeToPoints(host, e);
				if (pts) {
					Object.assign(comp, {
						seenTarget: true,
						block: pts.start.block,
						off: pts.start.offset,
						text: editor.doc.textOf(pts.start.block),
						anchor: editor.backend.anchorAt(pts.start)
					});
				}
			}
			return;
		}
		if (comp || e.isComposing || type === 'insertCompositionText') return;
		if (!e.cancelable) {
			const sel = editor.selection;
			const r = sel?.kind === 'range' ? orderedRange(editor.doc, sel) : null;
			if (r && r.start.block === r.end.block) {
				const data = e.data ?? e.dataTransfer?.getData('text/plain') ?? undefined;
				pendingBrowserEdit = {
					block: r.start.block,
					selBefore: sel!,
					...(r.start.offset !== r.end.offset &&
					type === 'insertReplacementText' &&
					data !== undefined
						? { from: r.start.offset, to: r.end.offset, data }
						: { separateUndo: type.startsWith('delete') })
				};
			}
			return;
		}

		const rawTr = firstTargetRange(e);
		if (rawTr && (!host.contains(rawTr.startContainer) || !host.contains(rawTr.endContainer)))
			return e.preventDefault();
		const rawPts = editor.selection?.kind === 'blocks' ? null : staticRangeToPoints(host, rawTr);
		const tr =
			rawPts &&
			!(
				/^deleteWord/.test(type) &&
				rawPts.start.block === rawPts.end.block &&
				editor.doc
					.textOf(rawPts.start.block)
					.slice(rawPts.start.offset, rawPts.end.offset)
					.includes('\uFFFC')
			)
				? rawPts
				: null;
		const trExpanded = !!tr && !samePoint(tr.start, tr.end);
		adoptDomSel(tr ? rangeSelection(tr.start, tr.end) : null);
		if (!editor.selection && editor.doc.order().length > 0) return e.preventDefault();

		let handled = true;
		const op = INPUT_OPS[type];
		if (op) {
			e.preventDefault();
			if (op(editor, e) === false) handled = false;
		} else if (type === 'insertText' || type === 'insertReplacementText') {
			const data = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
			if (data === '\t' && type === 'insertText' && runKeymap('tab', e)) return e.preventDefault();
			const sel = editor.selection;
			if (
				type === 'insertReplacementText' &&
				e.data !== null &&
				!trExpanded &&
				sel?.kind === 'range' &&
				isCollapsed(sel)
			) {
				pendingBrowserEdit = { block: sel.anchor.block, selBefore: sel };
				return;
			}
			if (data) {
				const blk =
					e.isTrusted &&
					type === 'insertText' &&
					!trExpanded &&
					!/[\r\n]/.test(data) &&
					sel?.kind === 'range' &&
					isCollapsed(sel) &&
					sel.marks === undefined
						? editor.doc.block(sel.anchor.block)
						: null;
				const content =
					blk && !editor.blocks.get(blk.type)?.decorateRuns ? renderer.contentOf(blk.id) : null;
				const dom = content ? getSelectionFor(host) : null;
				if (
					dom?.isCollapsed &&
					dom.anchorNode?.nodeType === 3 &&
					content!.contains(dom.anchorNode) &&
					!dom.anchorNode.parentElement?.hasAttribute(CARET_ANCHOR_ATTR) &&
					(dom.anchorOffset > 0 || (sel?.kind === 'range' && !sel.anchor.offset))
				) {
					pendingNativeInsert = { event: e, data, block: blk!.id };
					return;
				}
				e.preventDefault();
				insertText(editor, data);
			} else if (type === 'insertReplacementText' && trExpanded)
				(e.preventDefault(), deleteBackward(editor));
			else handled = false;
		} else if (type === 'insertFromPaste' || type === 'insertFromDrop') {
			if (e.dataTransfer) (e.preventDefault(), pasteDataTransfer(editor, e.dataTransfer));
			else handled = false;
		} else if (type.startsWith('delete') && (trExpanded || type === 'deleteByDrag')) {
			e.preventDefault();
			if (trExpanded || (editor.selection?.kind === 'range' && !isCollapsed(editor.selection)))
				deleteBackward(editor);
		} else if (/^(?:format|indent|outdent)/.test(type)) {
			e.preventDefault();
			const m = type.slice(6).toLowerCase().replace('strikethrough', 'strike');
			if (m === 'remove') clearMarks(editor);
			else if (m === 'fontcolor' || m === 'backcolor') {
				const k = (
					m === 'fontcolor'
						? ['textColor', 'color']
						: ['highlight', 'background', 'backgroundColor']
				).find((n) => editor.marks.has(n));
				if (k) setMark(editor, k, e.data || null);
			} else if (editor.marks.has(m)) toggleMark(editor, m);
			else handled = false;
		} else handled = false;
		if (handled) scrollCaretIntoView(host);
	};

	const runMacEmacs = (chord: string): boolean => {
		const s = editor.selection;
		const col = s?.kind === 'range' && isCollapsed(s);
		const k = chord[5];
		if ((k === 'a' || k === 'e') && s?.kind === 'range') {
			return (
				editor.setSelection(
					caret(s.anchor.block, k === 'a' ? 0 : editor.doc.lengthOf(s.anchor.block))
				),
				true
			);
		}
		if (k === 'b' || k === 'f')
			return col && stepHorizontal(editor, host, k === 'b' ? -1 : 1, false);
		if (editor.readonly) return false;
		if (k === 'd' || k === 'h') return (k === 'd' ? deleteForward : deleteBackward)(editor);
		if (!col || (k !== 'k' && k !== 'o')) return false;
		const { block, offset } = s.anchor;
		const len = editor.doc.lengthOf(block);
		if (k === 'k' && offset >= len) return deleteForward(editor);
		editor.transact(
			(tx) => (
				tx.splice(block, offset, k === 'k' ? len - offset : 0, k === 'o' ? '\n' : undefined),
				tx.select(caret(block, offset))
			)
		);
		return true;
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (
			isExternalTarget(host, e.target) ||
			comp ||
			e.isComposing ||
			e.keyCode === 229 ||
			e.key === 'Process'
		)
			return;
		if (ignorePostCompEnter) {
			ignorePostCompEnter = false;
			if (e.key === 'Enter' && Date.now() - lastCompEnd < 100) return e.preventDefault();
		}
		adoptDomSel();
		const chord = eventChord(e);
		if (!chord) return;
		if (chord === 'mod+shift+v') pastePlainNext = true;
		else if (!/^(?:Shift|Meta|Control|Alt)$/.test(e.key)) pastePlainNext = false;
		if (runKeymap(chord, e)) return e.preventDefault();

		const mac = isMacPlatform();
		const noMod = !e.metaKey && !e.ctrlKey && !e.altKey;
		const k = e.key;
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
					: /^(?:Home|End|PageUp|PageDown)$/.test(k) && noMod
						? stepEdge(editor, k as 'Home' | 'End' | 'PageUp' | 'PageDown', e.shiftKey)
						: mac && e.ctrlKey && !e.metaKey && !e.altKey && runMacEmacs(chord);
		if (nav) return (e.preventDefault(), scrollCaretIntoView(host));
		if (
			(chord === 'mod+a' && selectAll(editor)) ||
			(chord === 'escape' && handleEscape(editor, host))
		)
			return e.preventDefault();
		if (chord === 'mod+z' || chord === 'mod+shift+z' || (!mac && chord === 'mod+y')) {
			return (e.preventDefault(), void (chord === 'mod+z' ? editor.undo() : editor.redo()));
		}
		if (editor.readonly) return;
		const isBlk = editor.selection?.kind === 'blocks';
		const op =
			FALLBACK_KEY_OPS[chord] ??
			(isBlk && (k === 'Backspace' || k === 'Delete')
				? k === 'Backspace'
					? deleteBackward
					: deleteForward
				: isBlk && k.length === 1 && noMod
					? (ed: Editor) => insertText(ed, k)
					: undefined);
		if (op) (e.preventDefault(), op(editor), scrollCaretIntoView(host));
	};

	const onCompositionStart = (e: CompositionEvent) => {
		if (isExternalTarget(host, e.target) || editor.readonly) return;
		if (!editor.doc.order().length) materializeIfEmpty();
		else adoptDomSel();
		const sel = editor.selection;
		let marks = sel?.kind === 'range' ? sel.marks : undefined;
		if (sel?.kind === 'blocks' && sel.ids.length) {
			editor.transact((tx) =>
				tx.select(caret(replaceBlocksInTx(editor, tx, sel.ids, false).block, 0))
			);
			marks = {};
		} else if (sel?.kind === 'range' && !isCollapsed(sel)) {
			const r0 = orderedRange(editor.doc, sel);
			if (
				r0 &&
				JSON.stringify(
					editor.doc.marksAt({ block: r0.start.block, offset: r0.start.offset + 1 })
				) !== JSON.stringify(editor.doc.marksAt(r0.end))
			) {
				marks = {};
			}
			deleteBackward(editor);
			materializeIfEmpty();
		}
		const r = orderedRange(editor.doc, editor.selection);
		const block = r?.start.block ?? editor.doc.order()[0] ?? null;
		const off = r?.start.offset ?? 0;
		comp = {
			block,
			off,
			text: block ? editor.doc.textOf(block) : '',
			marks,
			dirty: false,
			anchor: block ? editor.backend.anchorAt({ block, offset: off }) : null
		};
		host.setAttribute('data-edytor-composing', 'true');
	};

	const onCompositionEnd = (e: CompositionEvent) => {
		if (isExternalTarget(host, e.target) || !comp) return;
		const c = comp;
		const domText =
			c.block && renderer.contentOf(c.block) ? readDomText(renderer.contentOf(c.block)!) : null;
		const domSel = readDomSelection(host);
		const resolved = c.anchor ? editor.backend.resolveAnchor(c.anchor) : null;
		const targetBlock = resolved?.block ?? c.block;
		const startOffset = resolved?.offset ?? c.off;
		endComp();
		withSync(() => {
			if (c.block) renderer.reconcileBlock(c.block);
			if (targetBlock && targetBlock !== c.block) renderer.reconcileBlock(targetBlock);
			renderer.syncSelectionDecorations();
		});
		if (!targetBlock || !editor.doc.block(targetBlock)) return;
		const committed = e.data ?? '';
		if (committed && !editor.readonly) {
			const usedDiff =
				!c.dirty &&
				targetBlock === c.block &&
				domText !== null &&
				adoptTextDiff(targetBlock, c.text, domText, {
					maxPrefix: c.off,
					origin: 'local',
					marks: c.marks,
					separateUndo: true,
					sel: (diff) => {
						const fb = diff.prefix + diff.ins.length;
						return caret(
							targetBlock,
							domSel?.kind === 'range' &&
								domSel.focus.block === targetBlock &&
								domSel.focus.offset >= fb
								? domSel.focus.offset
								: fb
						);
					}
				});
			if (!usedDiff) {
				editor.backend.stopCapturing();
				editor.setSelection(caret(targetBlock, startOffset, c.marks), false);
				insertText(editor, committed);
				editor.backend.stopCapturing();
			}
			scrollCaretIntoView(host);
		} else editor.setSelection(caret(targetBlock, startOffset, c.marks), false);
		lastCompEnd = Date.now();
		lastCompCaret = editor.selection?.kind === 'range' ? editor.selection.focus : null;
		ignorePostCompEnter = true;
		syncDomSelection();
	};

	const writeTransfer = (
		dt: DataTransfer,
		d: { plain: string; html: string; fragment?: string }
	) => {
		dt.setData('text/plain', d.plain);
		dt.setData('text/html', d.html);
		if (d.fragment) dt.setData(EDYTOR_FRAGMENT_MIME, d.fragment);
	};

	const onCopy = (e: ClipboardEvent): boolean => {
		if (isExternalTarget(host, e.target)) return false;
		adoptDomSel();
		const sel = editor.selection;
		const data =
			sel && (sel.kind === 'blocks' || !isCollapsed(sel)) && e.clipboardData
				? serializeSelection(editor)
				: null;
		if (!data) return false;
		e.preventDefault();
		writeTransfer(e.clipboardData!, data);
		return true;
	};

	const blocked = (t: EventTarget | null) => editor.readonly || !!comp || isExternalTarget(host, t);
	let textDrag: { start: Point; end: Point } | null = null;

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
					!isExternalTarget(host, e.target) &&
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
				e.preventDefault();
				const plainOnly = pastePlainNext;
				pastePlainNext = false;
				pasteDataTransfer(editor, e.clipboardData, { plainOnly });
				scrollCaretIntoView(host);
			}) as EventListener
		],
		[
			'dragstart',
			((e: DragEvent) => {
				textDrag = null;
				if (
					comp ||
					isExternalTarget(host, e.target) ||
					elOf(e.target)?.closest('[data-edytor-drag-handle],[draggable="true"]')
				)
					return;
				adoptDomSel();
				const sel = editor.selection;
				const r = sel?.kind === 'range' && !isCollapsed(sel) ? orderedRange(editor.doc, sel) : null;
				if (!r) return;
				const data = serializeSelection(editor);
				if (data && e.dataTransfer) {
					writeTransfer(e.dataTransfer, data);
					e.dataTransfer.effectAllowed = editor.readonly ? 'copy' : 'copyMove';
				}
				textDrag = r;
			}) as EventListener
		],
		[
			'dragover',
			((e: DragEvent) => {
				if (!textDrag || blocked(e.target)) return;
				e.preventDefault();
				if (e.dataTransfer) e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move';
			}) as EventListener
		],
		[
			'drop',
			((e: DragEvent) => {
				const drag = textDrag;
				if (!drag) return;
				textDrag = null;
				e.preventDefault();
				e.stopPropagation();
				if (blocked(e.target)) return;
				const to = caretPointFromEvent(host, e);
				if (to && moveTextRange(editor, drag.start, drag.end, to, e.altKey))
					scrollCaretIntoView(host);
			}) as EventListener
		],
		['pointerdown', () => (pointerFocusing = true)],
		[
			'focus',
			() => {
				const fromPointer = pointerFocusing;
				pointerFocusing = false;
				if (!editor.selection) return;
				const domSel = hostDomSel();
				const domPt = readDomSelection(host);
				const atZero =
					!domPt ||
					(domPt.kind === 'range' &&
						isCollapsed(domPt) &&
						domPt.anchor.block === editor.doc.order()[0] &&
						!domPt.anchor.offset);
				if (
					(!fromPointer && atZero) ||
					editor.selection.kind === 'blocks' ||
					!domSel ||
					(!isCollapsed(editor.selection) && domSel.isCollapsed)
				) {
					syncDomSelection();
				}
			}
		],
		[
			'blur',
			(e: Event) => {
				pointerFocusing = false;
				if (comp) {
					const b = comp.block;
					endComp();
					if (b) withSync(() => renderer.reconcileBlock(b));
				}
				const rel = (e as FocusEvent).relatedTarget;
				if (rel instanceof Node && !host.contains(rel)) {
					writeDomSelection(host, renderer.contentOf, null);
				}
			}
		]
	]);

	const offDoc = bindEvents(doc, [
		[
			'selectionchange',
			() => {
				pendingNativeInsert = null;
				if (comp || suppressSelectionChange || syncDepth > 0 || isNativeControl(doc.activeElement))
					return;
				const next = readDomSelection(host);
				if (
					lastCompCaret &&
					Date.now() - lastCompEnd < 60 &&
					next?.kind === 'range' &&
					isCollapsed(next) &&
					!samePoint(next.anchor, lastCompCaret)
				) {
					return syncDomSelection();
				}
				if (
					editor.selection?.kind === 'blocks' &&
					next?.kind === 'range' &&
					doc.activeElement === host &&
					isCollapsed(next)
				)
					return;
				if (next) lastProjected = next;
				syncSel(next, true);
			}
		],
		[
			'keydown',
			((e: KeyboardEvent) => e.target === doc && hasHostFocus() && onKeyDown(e)) as EventListener
		],
		['dragend', () => (textDrag = null)]
	]);

	return {
		host,
		renderer,
		focus() {
			if (!editor.selection) {
				const first = editor.doc.order()[0];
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
		}
	};
};
