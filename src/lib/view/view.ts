import {
	EDYTOR_FRAGMENT_MIME,
	pasteDataTransfer,
	serializeSelection
} from '../commands/clipboard.js';
import {
	deleteBackward,
	deleteForward,
	inheritableMarks,
	insertText,
	splitBlock
} from '../commands/text.js';
import { eventChord } from '../core/editor.js';
import { caret, isCollapsed, orderedRange, rangeSelection, samePoint } from '../core/selection.js';
import type { Anchor, BlockId, Editor, Marks, Selection } from '../core/types.js';

const sameEndpoints = (a: Selection, b: Selection): boolean =>
	a?.kind === 'range' &&
	b?.kind === 'range' &&
	samePoint(a.anchor, b.anchor) &&
	samePoint(a.focus, b.focus);
import {
	BLOCK_ATTR,
	CARET_ANCHOR_ATTR,
	elOf,
	isMac,
	readDomSelection,
	readDomText,
	scrollCaretIntoView,
	targetRangeToPoints,
	writeDomSelection
} from './domSelection.js';
import { handleEscape, selectAll, stepHorizontal, stepVertical } from './navigation.js';
import { attachPointer } from './pointer.js';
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

	let composing = false;
	let compBlock: BlockId | null = null;
	let compStartOffset = 0;
	let compAnchor: Anchor | null = null;
	let compStartText = '';
	let compStartMarks: Marks | undefined;
	let compRemoteDirty = false;
	let syncDepth = 0;
	let suppressSelectionChange = false;
	let pastePlainNext = false;
	let pendingNativeInsert: { event: InputEvent; data: string; block: BlockId } | null = null;
	const nativeInsertLive = () =>
		!!pendingNativeInsert && !pendingNativeInsert.event.defaultPrevented;
	const endComp = () => {
		composing = false;
		compBlock = compAnchor = null;
		compStartText = '';
		compStartMarks = undefined;
		compRemoteDirty = false;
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

	const syncDomSelection = () => {
		if (composing) return;
		const active = doc.activeElement;
		const hasHostFocus =
			active === host || (!!active && host.contains(active) && !isNativeControl(active));
		if (!hasHostFocus) {
			if (active && active !== doc.body && active !== doc.documentElement) return;
			const domSel = doc.getSelection();
			if (domSel?.anchorNode && !host.contains(domSel.anchorNode)) return;
		}
		suppressSelectionChange = true;
		try {
			writeDomSelection(host, renderer.contentOf, editor.selection, renderer.caretAnchor);
		} finally {
			mo?.takeRecords();
			suppressSelectionChange = false;
		}
	};

	const syncSel = (next: Selection, emit = false) => {
		if (next && !sameEndpoints(next, editor.selection)) editor.setSelection(next, emit);
	};

	const syncFromDom = () => {
		if (
			composing ||
			suppressSelectionChange ||
			syncDepth > 0 ||
			isNativeControl(doc.activeElement)
		) {
			return;
		}
		const next = readDomSelection(host);
		// Preserve block selections (e.g. void blocks / marquee) if Chrome placed a bogus fallback caret on focus.
		if (editor.selection?.kind === 'blocks' && next?.kind === 'range') {
			if (doc.activeElement === host && isCollapsed(next)) return;
		}
		syncSel(next, true);
	};

	const materializeIfEmpty = (): BlockId | null => {
		if (editor.doc.order().length === 0 && !editor.readonly) {
			editor.transact((tx) => {
				const [first] = tx.insert(null, 0, [{ type: editor.defaultBlockType }]);
				if (first) tx.select(caret(first, 0));
			}, 'materialize');
		}
		return editor.doc.order()[0] ?? null;
	};

	// Lightweight MutationObserver: catches unmanaged DOM drift (spellcheck/autocorrect/browser quirks)
	const mo = new MutationObserver((records) => {
		if (syncDepth > 0 || composing || nativeInsertLive()) return;
		const dirty = new Set<BlockId>();
		for (const rec of records) {
			const el = elOf(rec.target);
			if (!el || el.closest('[data-edytor-control]')) continue;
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
		if (!dirty.size) return;
		const domSelBefore = readDomSelection(host);
		withSync(() => {
			for (const id of dirty) {
				const contentEl = renderer.contentOf(id);
				if (!editor.doc.block(id) || !contentEl || !host.contains(contentEl)) continue;
				const modelText = editor.doc.textOf(id);
				const domText = readDomText(contentEl);
				// Adopt plain browser autocorrect/spellcheck edits cleanly into the model (preserving marks/atoms)
				if (!editor.readonly && domText !== modelText) {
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
							if (domSelBefore) tx.select(domSelBefore);
						}, 'dom-adopt');
					}
				}
				renderer.reconcileBlock(id);
			}
			syncDomSelection();
		});
	});

	const offChange = editor.onChange((change) => {
		if (composing && compBlock) {
			if (change.dirty.has(compBlock) || change.removed.has(compBlock)) compRemoteDirty = true;
			if (
				!editor.doc.block(compBlock) &&
				!(compAnchor && editor.backend.resolveAnchor(compAnchor))
			) {
				endComp();
			}
		}
		withSync(() => {
			renderer.patch(change, composing ? compBlock : null);
			syncDomSelection();
		});
	});

	const offInvalidate = editor.onInvalidate((ids) => {
		withSync(() => {
			for (const id of ids ?? editor.doc.order()) {
				if (!composing || id !== compBlock) renderer.reconcileBlock(id);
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
		const ie = e as InputEvent;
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
		if (isExternalTarget(host, e.target)) return;
		if (editor.readonly) {
			e.preventDefault();
			return;
		}
		if (composing || e.isComposing || e.inputType === 'insertCompositionText') return;

		// Prefer browser's exact target range (Safari/Android autocorrect, swipe-delete, dead keys)
		// unless a block selection is active (in which case Chrome's fallback caret must not clobber it).
		const tr = editor.selection?.kind === 'blocks' ? null : targetRangeToPoints(host, e);
		const trExpanded =
			!!tr && (tr.start.block !== tr.end.block || tr.start.offset !== tr.end.offset);
		if (editor.selection?.kind !== 'blocks') {
			syncSel(tr ? rangeSelection(tr.start, tr.end) : readDomSelection(host));
		}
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
				const dom = content ? doc.getSelection() : null;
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
		} else if (e.inputType === 'deleteByDrag') {
			run(() => {
				if (editor.selection?.kind === 'range' && !isCollapsed(editor.selection))
					deleteBackward(editor);
			});
		} else if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') {
			if (e.dataTransfer) run(() => pasteDataTransfer(editor, e.dataTransfer!));
			else handled = false;
		} else if (trExpanded && e.inputType.startsWith('delete') && e.inputType.includes('Line')) {
			run(() => deleteBackward(editor));
		} else handled = false;
		if (handled) scrollCaretIntoView(host);
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (composing || e.isComposing || e.keyCode === 229 || e.key === 'Process') return;
		// Sync live browser DOM caret before keymap/editing (native Cmd+Left/Right, Home/End,
		// or soft-line ArrowUp/Down can move DOM selection before async selectionchange fires),
		// without clobbering an active block selection.
		if (editor.selection?.kind !== 'blocks') {
			syncSel(readDomSelection(host));
		}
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
		const navHandled =
			(e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.metaKey && (!e.ctrlKey || !isMac)
				? stepHorizontal(
						editor,
						host,
						e.key === 'ArrowLeft' ? -1 : 1,
						e.shiftKey,
						e.altKey || (!isMac && e.ctrlKey)
					)
				: (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey
					? stepVertical(editor, e.key === 'ArrowUp' ? -1 : 1, e.shiftKey, host)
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
		if (chord === 'mod+z' || chord === 'mod+shift+z' || chord === 'mod+y') {
			e.preventDefault();
			if (chord === 'mod+z') editor.undo();
			else editor.redo();
			return;
		}
		// Fallback key handling for environments where beforeinput doesn't fire (e.g. jsdom / synthetic keys)
		if (editor.readonly) return;
		const fallbackOp =
			FALLBACK_KEY_OPS[chord] ??
			(editor.selection?.kind === 'blocks' &&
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
		compStartMarks = sel?.kind === 'range' ? sel.marks : undefined;
		if (sel?.kind === 'blocks' || (sel?.kind === 'range' && !isCollapsed(sel))) {
			deleteBackward(editor);
			materializeIfEmpty();
		}
		const r = orderedRange(editor.doc, editor.selection);
		compBlock = r?.start.block ?? editor.doc.order()[0] ?? null;
		compStartOffset = r?.start.offset ?? 0;
		compStartText = compBlock ? editor.doc.textOf(compBlock) : '';
		compRemoteDirty = false;
		compAnchor = compBlock
			? editor.backend.anchorAt({ block: compBlock, offset: compStartOffset })
			: null;
		composing = true;
		host.setAttribute('data-edytor-composing', 'true');
	};

	const onCompositionUpdate = (e: CompositionEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (editor.readonly) return;
		if (!composing) onCompositionStart(e);
	};

	const onCompositionEnd = (e: CompositionEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (!composing && !compBlock) return;
		const origBlock = compBlock;
		const origOffset = compStartOffset;
		const startText = compStartText;
		const startMarks = compStartMarks;
		const remoteDirty = compRemoteDirty;
		const domText =
			origBlock && renderer.contentOf(origBlock)
				? readDomText(renderer.contentOf(origBlock)!)
				: null;
		const domSel = readDomSelection(host);
		const resolved = compAnchor ? editor.backend.resolveAnchor(compAnchor) : null;
		const targetBlock = resolved?.block ?? origBlock;
		const startOffset = resolved?.offset ?? origOffset;
		endComp();
		// Restore clean model DOM for both the original and resolved block (handles remote split/type change)
		withSync(() => {
			if (origBlock) renderer.reconcileBlock(origBlock);
			if (targetBlock && targetBlock !== origBlock) renderer.reconcileBlock(targetBlock);
			renderer.syncSelectionDecorations();
		});
		if (!targetBlock || !editor.doc.block(targetBlock)) return;
		const committed = e.data ?? '';
		if (committed && !editor.readonly) {
			const diff =
				!remoteDirty && targetBlock === origBlock && domText !== null && domText !== startText
					? minimalTextDiff(startText, domText, origOffset)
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
						startMarks ??
						inheritableMarks(tx.doc.marksAt({ block: targetBlock, offset: diff.prefix }));
					tx.splice(targetBlock, diff.prefix, diff.del, diff.ins || undefined, marks);
					tx.select(caret(targetBlock, caretOff));
				});
			} else {
				editor.setSelection(caret(targetBlock, startOffset, startMarks), false);
				insertText(editor, committed);
			}
			editor.backend.stopCapturing();
			scrollCaretIntoView(host);
		} else {
			editor.setSelection(caret(targetBlock, startOffset, startMarks), false);
		}
		syncDomSelection();
	};

	const adoptDomSel = () => {
		if (editor.selection?.kind !== 'blocks') {
			const domSel = readDomSelection(host);
			if (domSel) editor.setSelection(domSel, false);
		}
	};

	const onCopy = (e: ClipboardEvent): boolean => {
		if (isExternalTarget(host, e.target)) return false;
		adoptDomSel();
		const sel = editor.selection;
		if (!sel || (sel.kind === 'range' && isCollapsed(sel))) return false;
		const data = serializeSelection(editor);
		if (!data || !e.clipboardData) return false;
		e.preventDefault();
		e.clipboardData.setData('text/plain', data.plain);
		e.clipboardData.setData('text/html', data.html);
		if (data.fragment) e.clipboardData.setData(EDYTOR_FRAGMENT_MIME, data.fragment);
		return true;
	};

	const onCut = (e: ClipboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (onCopy(e) && !editor.readonly) deleteBackward(editor);
	};

	const onPaste = (e: ClipboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (composing || editor.readonly || !e.clipboardData) return;
		adoptDomSel();
		e.preventDefault();
		const plainOnly = pastePlainNext;
		pastePlainNext = false;
		pasteDataTransfer(editor, e.clipboardData, { plainOnly });
		scrollCaretIntoView(host);
	};

	const onFocus = () => {
		if (editor.selection?.kind === 'blocks') syncDomSelection();
	};

	const hostEvents: [string, EventListener][] = [
		['beforeinput', onBeforeInput as EventListener],
		['input', onInput as EventListener],
		['keydown', onKeyDown as EventListener],
		['compositionstart', onCompositionStart as EventListener],
		['compositionupdate', onCompositionUpdate as EventListener],
		['compositionend', onCompositionEnd as EventListener],
		['copy', (e) => void onCopy(e as ClipboardEvent)],
		['cut', onCut as EventListener],
		['paste', onPaste as EventListener],
		['focus', onFocus as EventListener]
	];
	doc.addEventListener('selectionchange', onSelectionChange);
	for (const [ev, fn] of hostEvents) host.addEventListener(ev, fn);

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
			mo.disconnect();
			offChange();
			offInvalidate();
			offSel();
			offAny();
			offPointer();
			doc.removeEventListener('selectionchange', onSelectionChange);
			for (const [ev, fn] of hostEvents) host.removeEventListener(ev, fn);
			renderer.destroy();
		}
	};
};
