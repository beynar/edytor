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
	insertText,
	setMark,
	splitBlock,
	toggleMark
} from '../commands/text.js';
import { eventChord, isMacPlatform } from '../core/editor.js';
import { beforeTransactHooks } from '../core/local.js';
import { caret, isCollapsed, orderedRange, rangeSelection, samePoint } from '../core/selection.js';
import type { Anchor, BlockId, Editor, Marks, Point, Selection } from '../core/types.js';

const sameEndpoints = (a: Selection, b: Selection): boolean =>
	a?.kind === 'range' &&
	b?.kind === 'range' &&
	samePoint(a.anchor, b.anchor) &&
	samePoint(a.focus, b.focus);
import {
	BLOCK_ATTR,
	blockElOf,
	CARET_ANCHOR_ATTR,
	elOf,
	getSelectionFor,
	readDomSelection,
	readDomText,
	scrollCaretIntoView,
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

const isNativeControl = (target: EventTarget | null): boolean =>
	!!elOf(target)?.closest('input, textarea, select, option, [data-edytor-control]');

/**
 * True when an event originates inside a native form control or an unmanaged island
 * (e.g. a custom block widget's `<input>` or nested non-edytor contentEditable).
 */
const isExternalTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (isNativeControl(target) || isNativeControl(host.ownerDocument.activeElement)) return true;
	if (target === host) return false;
	const el = elOf(target);
	if (!el || !host.contains(el)) return false;
	const ce = el.closest('[contenteditable]') as HTMLElement | null;
	return (
		!!ce &&
		ce !== host &&
		!ce.hasAttribute('data-edytor-content') &&
		ce.getAttribute('contenteditable') === 'true'
	);
};

/** Compute minimal prefix/suffix diff between two strings so DOM adoption preserves surrounding marks & atoms. */
const minimalTextDiff = (before: string, after: string, maxPrefix = before.length) => {
	let prefix = 0;
	const minLen = Math.min(before.length, after.length);
	const prefixCap = Math.min(minLen, maxPrefix);
	while (prefix < prefixCap && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	const maxSuffix = minLen - prefix;
	while (
		suffix < maxSuffix &&
		before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
	) {
		suffix++;
	}
	return {
		prefix,
		del: before.length - prefix - suffix,
		ins: after.slice(prefix, after.length - suffix)
	};
};

const lineBreak = (ed: Editor) => insertText(ed, '\n');

const SIMPLE_INPUT_OPS: Record<string, (ed: Editor) => unknown> = {
	insertParagraph: splitBlock,
	insertLineBreak: lineBreak,
	deleteContentBackward: deleteBackward,
	deleteByCut: deleteBackward,
	deleteWordBackward: (ed) => deleteBackward(ed, 'word'),
	deleteContentForward: deleteForward,
	deleteWordForward: (ed) => deleteForward(ed, 'word'),
	historyUndo: (ed) => ed.undo(),
	historyRedo: (ed) => ed.redo()
};

const FALLBACK_KEY_OPS: Record<string, (ed: Editor) => unknown> = {
	enter: splitBlock,
	'shift+enter': lineBreak,
	backspace: deleteBackward,
	delete: deleteForward
};

/**
 * Imperative browser view (~4-5 KB min, zero framework dependency):
 * owns contentEditable host, input/IME/navigation/pointer/clipboard/selection events, and DOM repair.
 */
export const createView = (editor: Editor, host: HTMLElement): ViewHandle => {
	host.setAttribute('role', 'textbox');
	host.setAttribute('aria-multiline', 'true');
	host.setAttribute('data-edytor', '');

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
	const nativeInsertLive = () =>
		!!pendingNativeInsert && !pendingNativeInsert.event.defaultPrevented;
	const endComp = () => {
		comp = null;
		host.removeAttribute('data-edytor-composing');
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

	const hasHostFocus = (): boolean => {
		const root = host.getRootNode?.() as Document | ShadowRoot;
		const active = (root && 'activeElement' in root ? root.activeElement : null) ?? doc.activeElement;
		return active === host || (!!active && host.contains(active) && !isNativeControl(active));
	};

	const syncDomSelection = () => {
		if (comp) return;
		const root = host.getRootNode?.() as Document | ShadowRoot;
		const active = (root && 'activeElement' in root ? root.activeElement : null) ?? doc.activeElement;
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

	const withLinkAffinity = (next: Selection): Selection => {
		if (next?.kind !== 'range' || !isCollapsed(next) || next.marks !== undefined) return next;
		const domSel = getSelectionFor(host);
		const aNode = domSel?.anchorNode;
		if (!aNode || !host.contains(aNode) || elOf(aNode)?.closest('a')) return next;
		const m = editor.doc.marksAt(next.anchor);
		if (!m.link) return next;
		const clean = inheritableMarks(m);
		delete clean.link;
		return caret(next.anchor.block, next.anchor.offset, clean);
	};

	const syncSel = (next: Selection, emit = false) => {
		const shaped = withLinkAffinity(next);
		if (shaped && !sameEndpoints(shaped, editor.selection)) editor.setSelection(shaped, emit);
		else if (
			shaped?.kind === 'range' &&
			editor.selection?.kind === 'range' &&
			shaped.marks !== undefined &&
			editor.selection.marks === undefined
		) {
			editor.setSelection(shaped, emit);
		}
	};
	const adoptDomSel = (fallback?: Selection) => {
		if (editor.selection?.kind !== 'blocks') syncSel(fallback ?? readDomSelection(host));
	};

	const syncFromDom = () => {
		if (comp || suppressSelectionChange || syncDepth > 0 || isNativeControl(doc.activeElement)) {
			return;
		}
		const next = readDomSelection(host);
		// Guard against delayed browser post-compositionend caret snapback
		if (
			lastCompCaret &&
			Date.now() - lastCompEnd < 60 &&
			next?.kind === 'range' &&
			isCollapsed(next) &&
			(next.anchor.block !== lastCompCaret.block || next.anchor.offset !== lastCompCaret.offset)
		) {
			syncDomSelection();
			return;
		}
		// Preserve block selections (e.g. void blocks / marquee) if Chrome placed a bogus fallback caret on focus.
		if (editor.selection?.kind === 'blocks' && next?.kind === 'range') {
			if (doc.activeElement === host && isCollapsed(next)) return;
		}
		if (next) lastProjected = next;
		syncSel(next, true);
	};

	// Adopt a fresh DOM selection (e.g. page script setBaseAndExtent or native ArrowRight) racing a remote/foreign edit
	const adoptPendingRace = () => {
		if (comp || syncDepth > 0 || !hasHostFocus() || editor.selection?.kind === 'blocks') return;
		const live = readDomSelection(host);
		if (live && lastProjected && !sameEndpoints(live, lastProjected)) {
			lastProjected = live;
			editor.setSelection(live, false);
		}
	};
	let txHooks = beforeTransactHooks.get(editor);
	if (!txHooks) beforeTransactHooks.set(editor, (txHooks = new Set()));
	txHooks.add(adoptPendingRace);

	const materializeIfEmpty = (): BlockId | null => {
		if (editor.doc.order().length === 0 && !editor.readonly) {
			editor.transact((tx) => {
				const [first] = tx.insert(null, 0, [{ type: editor.defaultBlockType }]);
				if (first) tx.select(caret(first, 0));
			}, 'materialize');
		}
		return editor.doc.order()[0] ?? null;
	};

	// Lightweight MutationObserver: catches unmanaged DOM drift (spellcheck/autocorrect/browser quirks/removed nodes)
	const mo = new MutationObserver((records) => {
		if (syncDepth > 0 || comp || nativeInsertLive()) return;
		const dirty = new Set<BlockId>();
		let rebuildTree = false;
		for (const rec of records) {
			const el = elOf(rec.target);
			if (!el || el.closest('[data-edytor-control]')) continue;
			if (rec.type === 'childList') {
				for (const rem of rec.removedNodes) {
					if (rem.nodeType === 1 && (rem as HTMLElement).hasAttribute(BLOCK_ATTR)) {
						rebuildTree = true;
					}
				}
			}
			const id = el.closest(`[${BLOCK_ATTR}]`)?.getAttribute(BLOCK_ATTR);
			const blk = id ? editor.doc.block(id) : undefined;
			const def = blk ? editor.blocks.get(blk.type) : undefined;
			if (!id || !blk || def?.role?.container) continue;
			// For void blocks with captions (e.g. custom Svelte widget islands), ignore mutations
			// outside the managed `[data-edytor-content]` caption slot.
			if (def?.role?.void && (!def.hasCaption || !renderer.contentOf(id)?.contains(rec.target))) {
				continue;
			}
			dirty.add(id);
		}
		if (!dirty.size && !rebuildTree) return;
		const domSelBefore = readDomSelection(host);
		withSync(() => {
			if (rebuildTree) renderer.renderAll();
			for (const id of dirty) {
				const contentEl = renderer.contentOf(id);
				if (!editor.doc.block(id)) continue;
				const modelText = editor.doc.textOf(id);
				let domText: string;
				let adoptDisconnected = true;
				if (!contentEl || !host.contains(contentEl)) {
					const bEl = blockElOf(host, id);
					if (!bEl) {
						renderer.renderAll();
						continue;
					}
					const stray = [...bEl.childNodes].filter(
						(n) => !(n.nodeType === 1 && (n as HTMLElement).hasAttribute('data-edytor-children'))
					);
					if (!stray.length) {
						adoptDisconnected = false;
						domText = modelText;
					} else {
						domText = stray
							.map((n) => (n.nodeType === 1 ? readDomText(n as HTMLElement) : (n.textContent ?? '')))
							.join('');
					}
				} else {
					domText = readDomText(contentEl);
				}
				// Discard browser-cloned managed mark DOM (duplicate text) instead of adopting it
				const isClonedDup =
					domText.length === modelText.length * 2 &&
					modelText.length > 0 &&
					domText === modelText + modelText;
				// Adopt plain browser autocorrect/spellcheck edits cleanly into the model (preserving marks/atoms)
				if (adoptDisconnected && !editor.readonly && !isClonedDup && domText !== modelText) {
					const diff = minimalTextDiff(modelText, domText);
					if (!diff.ins.includes('\uFFFC')) {
						const marks = inheritableMarks(
							editor.doc.marksAt({
								block: id,
								offset: diff.del > 0 ? diff.prefix + 1 : diff.prefix
							})
						);
						editor.transact((tx) => {
							tx.splice(id, diff.prefix, diff.del, diff.ins || undefined, marks);
							const selOut =
								!contentEl || !host.contains(contentEl)
									? caret(id, diff.prefix + diff.ins.length)
									: domSelBefore;
							if (selOut) {
								tx.select(
									diff.del > 0 && !diff.ins && selOut.kind === 'range' && isCollapsed(selOut)
										? caret(selOut.anchor.block, selOut.anchor.offset, marks)
										: selOut
								);
							}
						}, 'dom-adopt');
					}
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
			) {
				endComp();
			}
		}
		withSync(() => {
			renderer.patch(change, comp?.block ?? null);
			syncDomSelection();
		});
	});

	const offInvalidate = editor.onInvalidate((ids) => {
		withSync(() => {
			for (const id of ids ?? editor.doc.order()) {
				if (id !== comp?.block) renderer.reconcileBlock(id);
			}
			syncDomSelection();
		});
	});

	const offSel = editor.onSelection(() => {
		renderer.syncSelectionDecorations();
		syncDomSelection();
	});

	const offAny = editor.subscribe(() => {
		renderer.syncReadonly();
	});

	// Render after registering view listeners so renderer.patch always runs before any island onChange.
	renderer.renderAll();
	mo.observe(host, { childList: true, subtree: true, characterData: true });

	const offPointer = attachPointer(editor, host, renderer.contentOf);

	const onSelectionChange = () => {
		pendingNativeInsert = null;
		syncFromDom();
	};

	const onInput = (e: Event) => {
		const p = pendingNativeInsert;
		pendingNativeInsert = null;
		const be = pendingBrowserEdit;
		pendingBrowserEdit = null;
		const ie = e as InputEvent;
		if (ie.inputType === 'historyUndo') return void editor.undo();
		if (ie.inputType === 'historyRedo') return void editor.redo();
		if (ie.inputType === 'insertFromComposition' && comp) {
			onCompositionEnd({ target: e.target, data: ie.data ?? '' } as unknown as CompositionEvent);
			return;
		}
		// Repair stale late composition input after compositionend (do not adopt pre-commit preview)
		if (!comp && ie.inputType === 'insertCompositionText' && Date.now() - lastCompEnd < 100) {
			const id = elOf(e.target)?.closest(`[${BLOCK_ATTR}]`)?.getAttribute(BLOCK_ATTR);
			if (id && editor.doc.block(id)) {
				withSync(() => {
					renderer.reconcileBlock(id);
					syncDomSelection();
				});
			}
			return;
		}
		if (be && !editor.readonly && editor.doc.block(be.block)) {
			withSync(() => {
				if (be.from !== undefined && be.to !== undefined && be.data !== undefined) {
					const marks = inheritableMarks(editor.doc.marksAt({ block: be.block, offset: be.from + 1 }));
					editor.transact((tx) => {
						tx.splice(be.block, be.from!, be.to! - be.from!, be.data || undefined, marks);
						tx.select(caret(be.block, be.from! + be.data!.length));
					}, 'dom-adopt');
				} else {
					const contentEl = renderer.contentOf(be.block);
					const modelText = editor.doc.textOf(be.block);
					const domText = contentEl ? readDomText(contentEl) : modelText;
					if (domText !== modelText) {
						const diff = minimalTextDiff(modelText, domText);
						if (!diff.ins.includes('\uFFFC')) {
							if (be.separateUndo) editor.backend.stopCapturing();
							if (be.selBefore) editor.setSelection(be.selBefore, false);
							const marks = inheritableMarks(
								editor.doc.marksAt({
									block: be.block,
									offset: diff.del > 0 ? diff.prefix + 1 : diff.prefix
								})
							);
							editor.transact((tx) => {
								tx.splice(be.block, diff.prefix, diff.del, diff.ins || undefined, marks);
								tx.select(caret(be.block, diff.prefix + diff.ins.length));
							}, 'dom-adopt');
							if (be.separateUndo) editor.backend.stopCapturing();
						}
					}
				}
				renderer.reconcileBlock(be.block);
				syncDomSelection();
			});
			return;
		}
		if (!p || p.event.defaultPrevented || ie.inputType !== 'insertText' || ie.data !== p.data) {
			return;
		}
		mo.takeRecords();
		if (!insertText(editor, p.data)) {
			renderer.reconcileBlock(p.block);
			syncDomSelection();
		}
	};

	const onBeforeInput = (e: InputEvent) => {
		pendingNativeInsert = null;
		pendingBrowserEdit = null;
		if (isExternalTarget(host, e.target)) return;
		if (editor.readonly) {
			e.preventDefault();
			return;
		}
		if (comp && e.inputType === 'insertFromComposition') {
			e.preventDefault();
			onCompositionEnd({ target: e.target, data: e.data ?? '' } as unknown as CompositionEvent);
			return;
		}
		if (comp && e.inputType === 'insertCompositionText') {
			if (!comp.seenTarget) {
				const pts = targetRangeToPoints(host, e);
				if (pts) {
					comp.seenTarget = true;
					comp.block = pts.start.block;
					comp.off = pts.start.offset;
					comp.text = editor.doc.textOf(pts.start.block);
					comp.anchor = editor.backend.anchorAt(pts.start);
				}
			}
			return;
		}
		if (comp || e.isComposing || e.inputType === 'insertCompositionText') return;
		if (!e.cancelable) {
			const sel = editor.selection;
			if (sel?.kind === 'range') {
				const r = orderedRange(editor.doc, sel);
				if (r && r.start.block === r.end.block) {
					const expanded = r.start.offset !== r.end.offset;
					const data = e.data ?? e.dataTransfer?.getData('text/plain') ?? undefined;
					pendingBrowserEdit = {
						block: r.start.block,
						selBefore: sel,
						...(expanded && e.inputType === 'insertReplacementText' && data !== undefined
							? { from: r.start.offset, to: r.end.offset, data }
							: { separateUndo: e.inputType.startsWith('delete') })
					};
				}
			}
			return;
		}

		// Reject target ranges whose endpoints lie outside `host`
		let rawTr: StaticRange | undefined;
		try {
			rawTr = e.getTargetRanges?.()[0];
		} catch {
			rawTr = undefined;
		}
		if (rawTr && (!host.contains(rawTr.startContainer) || !host.contains(rawTr.endContainer))) {
			e.preventDefault();
			return;
		}

		// Prefer browser's exact target range (Safari/Android autocorrect, swipe-delete, dead keys),
		// except for word/char deletes (which use our own atom-aware stepWord/stepGrapheme) and block selections.
		const rawPts = editor.selection?.kind === 'blocks' ? null : targetRangeToPoints(host, e);
		const tr =
			rawPts &&
			!(
				/^deleteWord(?:Back|For)ward$/.test(e.inputType) &&
				rawPts.start.block === rawPts.end.block &&
				editor.doc.textOf(rawPts.start.block).slice(rawPts.start.offset, rawPts.end.offset).includes('\uFFFC')
			)
				? rawPts
				: null;
		const trExpanded =
			!!tr && (tr.start.block !== tr.end.block || tr.start.offset !== tr.end.offset);
		adoptDomSel(tr ? rangeSelection(tr.start, tr.end) : null);
		// Never mutate block 0 silently when the document is non-empty and no selection is active.
		if (!editor.selection && editor.doc.order().length > 0) {
			e.preventDefault();
			return;
		}

		const run = (fn: () => void) => {
			e.preventDefault();
			fn();
		};
		let handled = true;
		const simpleOp = SIMPLE_INPUT_OPS[e.inputType];
		if (simpleOp) {
			run(() => simpleOp(editor));
		} else if (e.inputType === 'insertText' || e.inputType === 'insertReplacementText') {
			const data = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
			if (data === '\t' && e.inputType === 'insertText') {
				const tabHandlers = editor.keymap.get('tab');
				if (tabHandlers?.length) {
					for (let i = tabHandlers.length - 1; i >= 0; i--) {
						if (tabHandlers[i]!(editor, e as unknown as KeyboardEvent) === true) {
							e.preventDefault();
							return;
						}
					}
				}
			}
			if (
				e.inputType === 'insertReplacementText' &&
				e.data !== null &&
				!trExpanded &&
				editor.selection?.kind === 'range' &&
				isCollapsed(editor.selection)
			) {
				// Defer collapsed native spellcheck/autocorrect replacement to browser + onInput adoption
				pendingBrowserEdit = { block: editor.selection.anchor.block, selBefore: editor.selection };
				return;
			}
			if (data) {
				const sel = editor.selection;
				const blk =
					e.isTrusted &&
					e.inputType === 'insertText' &&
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
					(dom.anchorOffset > 0 || (sel!.kind === 'range' && sel!.anchor.offset === 0))
				) {
					pendingNativeInsert = { event: e, data, block: blk!.id };
					return;
				}
				run(() => insertText(editor, data));
			} else if (e.inputType === 'insertReplacementText' && trExpanded) {
				run(() => deleteBackward(editor));
			} else handled = false;
		} else if (e.inputType === 'insertLink') {
			const href = e.data ?? '';
			if (href) run(() => setMark(editor, 'link', href));
			else e.preventDefault();
		} else if (e.inputType === 'insertOrderedList' || e.inputType === 'insertUnorderedList') {
			const target = e.inputType === 'insertOrderedList' ? 'ordered' : 'bullet';
			const id =
				editor.selection?.kind === 'range' ? editor.selection.anchor.block : editor.selection?.ids[0];
			if (id && editor.blocks.has(target)) {
				run(() =>
					editor.transact((tx) =>
						tx.patch(id, {
							type: tx.doc.block(id)?.type === target ? editor.defaultBlockType : target
						})
					)
				);
			} else e.preventDefault();
		} else if (e.inputType === 'insertHorizontalRule') {
			if (editor.blocks.has('divider')) {
				run(() => {
					const sel = editor.selection;
					const id = sel?.kind === 'range' ? sel.anchor.block : sel?.ids.at(-1);
					const pos = id ? editor.doc.positionOf(id) : undefined;
					editor.transact((tx) => {
						const [hr] = tx.insert(pos?.parent ?? null, pos ? pos.index + 1 : 0, [{ type: 'divider' }]);
						if (hr) tx.select({ kind: 'blocks', ids: [hr] });
					});
				});
			} else e.preventDefault();
		} else if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') {
			if (e.dataTransfer) run(() => pasteDataTransfer(editor, e.dataTransfer!));
			else handled = false;
		} else if (e.inputType === 'insertTranspose' || e.inputType === 'insertFromYank') {
			if (e.data) run(() => insertText(editor, e.data!));
			else {
				e.preventDefault();
				handled = false;
			}
		} else if (e.inputType.startsWith('delete') && (trExpanded || e.inputType === 'deleteByDrag')) {
			run(() => {
				if (trExpanded || (editor.selection?.kind === 'range' && !isCollapsed(editor.selection)))
					deleteBackward(editor);
			});
		} else if (/^(?:format|indent|outdent)/.test(e.inputType)) {
			const m = e.inputType.slice(6).toLowerCase().replace('strikethrough', 'strike');
			if (m === 'remove') run(() => clearMarks(editor));
			else if (m === 'fontcolor' || m === 'backcolor') {
				const k =
					m === 'fontcolor'
						? editor.marks.has('textColor')
							? 'textColor'
							: 'color'
						: editor.marks.has('highlight')
							? 'highlight'
							: editor.marks.has('background')
								? 'background'
								: 'backgroundColor';
				if (editor.marks.has(k)) run(() => setMark(editor, k, e.data || null));
				else e.preventDefault();
			} else if (editor.marks.has(m)) run(() => toggleMark(editor, m));
			else {
				e.preventDefault();
				handled = false;
			}
		} else handled = false;
		if (handled) scrollCaretIntoView(host);
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (comp || e.isComposing || e.keyCode === 229 || e.key === 'Process') return;
		if (ignorePostCompEnter) {
			ignorePostCompEnter = false;
			if (e.key === 'Enter' && Date.now() - lastCompEnd < 100) {
				e.preventDefault();
				return;
			}
		}
		// Sync live browser DOM caret before keymap/editing (native Cmd+Left/Right, Home/End,
		// or soft-line ArrowUp/Down can move DOM selection before async selectionchange fires),
		// without clobbering an active block selection.
		adoptDomSel();
		const chord = eventChord(e);
		if (!chord) return;
		if (chord === 'mod+shift+v') {
			pastePlainNext = true;
		} else if (!['Shift', 'Meta', 'Control', 'Alt'].includes(e.key)) {
			pastePlainNext = false;
		}
		const handlers = editor.keymap.get(chord);
		if (handlers) {
			for (let i = handlers.length - 1; i >= 0; i--) {
				if (handlers[i]!(editor, e) === true) {
					e.preventDefault();
					return;
				}
			}
		}

		// Navigation & selection chords (active in both editable and readonly modes)
		const mac = isMacPlatform();
		const navHandled =
			(e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.metaKey && (!e.ctrlKey || !mac)
				? stepHorizontal(
						editor,
						host,
						e.key === 'ArrowLeft' ? -1 : 1,
						e.shiftKey,
						e.altKey || (!mac && e.ctrlKey)
					)
				: (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey
					? stepVertical(editor, e.key === 'ArrowUp' ? -1 : 1, e.shiftKey, host)
					: (e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown') &&
						  !e.metaKey &&
						  !e.ctrlKey &&
						  !e.altKey
						? stepEdge(editor, e.key, e.shiftKey)
						: mac && e.ctrlKey && !e.metaKey && !e.altKey
							? chord === 'ctrl+a' || chord === 'ctrl+e'
								? (() => {
										const s = editor.selection;
										if (s?.kind !== 'range') return false;
										editor.setSelection(
											caret(s.anchor.block, chord === 'ctrl+a' ? 0 : editor.doc.lengthOf(s.anchor.block))
										);
										return true;
									})()
									: chord === 'ctrl+b'
										? editor.selection?.kind === 'range' &&
											isCollapsed(editor.selection) &&
											stepHorizontal(editor, host, -1, false)
										: chord === 'ctrl+f'
											? editor.selection?.kind === 'range' &&
												isCollapsed(editor.selection) &&
												stepHorizontal(editor, host, 1, false)
											: chord === 'ctrl+d'
												? !editor.readonly && deleteForward(editor)
												: chord === 'ctrl+h'
													? !editor.readonly && deleteBackward(editor)
													: chord === 'ctrl+k'
														? !editor.readonly &&
															(() => {
																const s = editor.selection;
																if (s?.kind !== 'range' || !isCollapsed(s)) return false;
																const len = editor.doc.lengthOf(s.anchor.block);
																if (s.anchor.offset < len) {
																	editor.transact((tx) => {
																		tx.splice(s.anchor.block, s.anchor.offset, len - s.anchor.offset);
																		tx.select(caret(s.anchor.block, s.anchor.offset));
																	});
																	return true;
																}
																return deleteForward(editor);
															})()
														: chord === 'ctrl+o'
															? !editor.readonly &&
																(() => {
																	const s = editor.selection;
																	if (s?.kind !== 'range' || !isCollapsed(s)) return false;
																	editor.transact((tx) => {
																		tx.splice(s.anchor.block, s.anchor.offset, 0, '\n');
																		tx.select(caret(s.anchor.block, s.anchor.offset));
																	});
																	return true;
																})()
															: false
							: false;
		if (navHandled) {
			e.preventDefault();
			scrollCaretIntoView(host);
			return;
		}
		if (
			(chord === 'mod+a' && selectAll(editor)) ||
			(chord === 'escape' && handleEscape(editor, host))
		) {
			e.preventDefault();
			return;
		}
		if (chord === 'mod+z' || chord === 'mod+shift+z' || (!mac && chord === 'mod+y')) {
			e.preventDefault();
			if (chord === 'mod+z') editor.undo();
			else editor.redo();
			return;
		}
		// Fallback key handling for environments where beforeinput doesn't fire (e.g. jsdom / synthetic keys)
		if (editor.readonly) return;
		const fallbackOp =
			FALLBACK_KEY_OPS[chord] ??
			(editor.selection?.kind === 'blocks' && (e.key === 'Backspace' || e.key === 'Delete')
				? e.key === 'Backspace'
					? deleteBackward
					: deleteForward
				: editor.selection?.kind === 'blocks' &&
					  e.key.length === 1 &&
					  !e.metaKey &&
					  !e.ctrlKey &&
					  !e.altKey
					? (ed: Editor) => insertText(ed, e.key)
					: undefined);
		if (fallbackOp) {
			e.preventDefault();
			fallbackOp(editor);
			scrollCaretIntoView(host);
		}
	};

	const onCompositionStart = (e: CompositionEvent) => {
		if (isExternalTarget(host, e.target) || editor.readonly) return;
		if (editor.doc.order().length === 0) materializeIfEmpty();
		else adoptDomSel();
		const sel = editor.selection;
		let marks = sel?.kind === 'range' ? sel.marks : undefined;
		if (sel?.kind === 'blocks' && sel.ids.length) {
			editor.transact((tx) => {
				const firstPos = tx.doc.positionOf(sel.ids[0]!);
				tx.remove(sel.ids, false);
				const [id] = tx.insert(firstPos?.parent ?? null, firstPos?.index ?? 0, [
					{ type: editor.defaultBlockType }
				]);
				if (id) tx.select(caret(id, 0));
			});
			marks = {};
		} else if (sel?.kind === 'range' && !isCollapsed(sel)) {
			const r0 = orderedRange(editor.doc, sel);
			if (r0) {
				const sm = JSON.stringify(editor.doc.marksAt({ block: r0.start.block, offset: r0.start.offset + 1 }));
				const em = JSON.stringify(editor.doc.marksAt(r0.end));
				if (sm !== em) marks = {};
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

	const onCompositionUpdate = (e: CompositionEvent) => {
		if (!blocked(e.target)) onCompositionStart(e);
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
			const diff =
				!c.dirty && targetBlock === c.block && domText !== null && domText !== c.text
					? minimalTextDiff(c.text, domText, c.off)
					: null;
			editor.backend.stopCapturing();
			if (diff && !diff.ins.includes('\uFFFC') && (diff.del > 0 || diff.ins.length > 0)) {
				const fallbackOff = diff.prefix + diff.ins.length;
				const caretOff =
					domSel?.kind === 'range' &&
					domSel.focus.block === targetBlock &&
					domSel.focus.offset >= fallbackOff
						? domSel.focus.offset
						: fallbackOff;
				editor.transact((tx) => {
					const marks =
						c.marks ??
						inheritableMarks(tx.doc.marksAt({ block: targetBlock, offset: diff.prefix }));
					tx.splice(targetBlock, diff.prefix, diff.del, diff.ins || undefined, marks);
					tx.select(caret(targetBlock, caretOff));
				});
			} else {
				editor.setSelection(caret(targetBlock, startOffset, c.marks), false);
				insertText(editor, committed);
			}
			editor.backend.stopCapturing();
			scrollCaretIntoView(host);
		} else {
			editor.setSelection(caret(targetBlock, startOffset, c.marks), false);
		}
		lastCompEnd = Date.now();
		lastCompCaret = editor.selection?.kind === 'range' ? editor.selection.focus : null;
		ignorePostCompEnter = true;
		syncDomSelection();
	};

	const writeTransfer = (
		dt: DataTransfer,
		data: { plain: string; html: string; fragment?: string }
	) => {
		dt.setData('text/plain', data.plain);
		dt.setData('text/html', data.html);
		if (data.fragment) dt.setData(EDYTOR_FRAGMENT_MIME, data.fragment);
	};

	const onCopy = (e: ClipboardEvent): boolean => {
		if (isExternalTarget(host, e.target)) return false;
		adoptDomSel();
		const sel = editor.selection;
		if (!sel || (sel.kind === 'range' && isCollapsed(sel))) return false;
		const data = serializeSelection(editor);
		if (!data || !e.clipboardData) return false;
		e.preventDefault();
		writeTransfer(e.clipboardData, data);
		return true;
	};

	const onCut = (e: ClipboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (onCopy(e) && !editor.readonly) deleteBackward(editor);
	};

	const blocked = (t: EventTarget | null) => editor.readonly || !!comp || isExternalTarget(host, t);

	const onPaste = (e: ClipboardEvent) => {
		if (blocked(e.target) || !e.clipboardData) return;
		adoptDomSel();
		e.preventDefault();
		const plainOnly = pastePlainNext;
		pastePlainNext = false;
		pasteDataTransfer(editor, e.clipboardData, { plainOnly });
		scrollCaretIntoView(host);
	};

	// Native text drag-and-drop: move (or Alt-copy) selected text in one atomic undo step.
	let textDrag: { start: Point; end: Point } | null = null;
	const onDragStart = (e: DragEvent) => {
		textDrag = null;
		if (comp || isExternalTarget(host, e.target)) return;
		if (elOf(e.target)?.closest('[data-edytor-drag-handle], [draggable="true"]')) return;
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
	};
	const onDragOver = (e: DragEvent) => {
		if (!textDrag || blocked(e.target)) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move';
	};
	const onDrop = (e: DragEvent) => {
		const drag = textDrag;
		if (!drag) return;
		textDrag = null;
		e.preventDefault();
		e.stopPropagation();
		if (blocked(e.target)) return;
		const to = caretPointFromEvent(host, e);
		if (to && moveTextRange(editor, drag.start, drag.end, to, e.altKey)) scrollCaretIntoView(host);
	};
	const hostEvents: [string, EventListener][] = [
		['beforeinput', onBeforeInput as EventListener],
		['input', onInput as EventListener],
		['keydown', onKeyDown as EventListener],
		['compositionstart', onCompositionStart as EventListener],
		['compositionupdate', onCompositionUpdate as EventListener],
		['compositionend', onCompositionEnd as EventListener],
		['copy', onCopy as unknown as EventListener],
		['cut', onCut as EventListener],
		['paste', onPaste as EventListener],
		['dragstart', onDragStart as EventListener],
		['dragover', onDragOver as EventListener],
		['drop', onDrop as EventListener],
		[
			'pointerdown',
			() => {
				pointerFocusing = true;
			}
		],
		[
			'focus',
			() => {
				const fromPointer = pointerFocusing;
				pointerFocusing = false;
				if (!editor.selection) return;
				const domSel = getSelectionFor(host);
				const domPt = readDomSelection(host);
				const firstId = editor.doc.order()[0];
				const atFocusZero =
					!domPt ||
					(domPt.kind === 'range' &&
						isCollapsed(domPt) &&
						domPt.anchor.block === firstId &&
						domPt.anchor.offset === 0);
				if (
					(!fromPointer && atFocusZero) ||
					editor.selection.kind === 'blocks' ||
					!domSel?.anchorNode ||
					!host.contains(domSel.anchorNode) ||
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
					const domSel = getSelectionFor(host);
					if (domSel?.anchorNode && host.contains(domSel.anchorNode)) domSel.removeAllRanges();
				}
			}
		]
	];
	const onDocKeyDown = (e: KeyboardEvent) => {
		if (e.target === doc && hasHostFocus()) onKeyDown(e);
	};
	const docEvents: [string, EventListener][] = [
		['selectionchange', onSelectionChange],
		['keydown', onDocKeyDown as EventListener],
		['dragend', () => (textDrag = null)]
	];
	const bind = (add: boolean) => {
		const m = add ? 'addEventListener' : 'removeEventListener';
		for (const [ev, fn] of docEvents) doc[m](ev, fn);
		for (const [ev, fn] of hostEvents) host[m](ev, fn);
	};
	bind(true);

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
			txHooks?.delete(adoptPendingRace);
			mo.disconnect();
			for (const off of [offChange, offInvalidate, offSel, offAny, offPointer]) off();
			bind(false);
			renderer.destroy();
		}
	};
};
