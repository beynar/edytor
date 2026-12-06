import {
	EDYTOR_FRAGMENT_MIME,
	pasteDataTransfer,
	serializeSelection
} from '../commands/clipboard.js';
import { deleteBackward, deleteForward, insertText, splitBlock } from '../commands/text.js';
import { eventChord } from '../core/editor.js';
import { caret, isCollapsed, orderedRange, rangeSelection, samePoint } from '../core/selection.js';
import type { BlockId, Editor, Selection } from '../core/types.js';

const sameEndpoints = (a: Selection, b: Selection): boolean =>
	a?.kind === 'range' &&
	b?.kind === 'range' &&
	samePoint(a.anchor, b.anchor) &&
	samePoint(a.focus, b.focus);
import {
	BLOCK_ATTR,
	CARET_ANCHOR_ATTR,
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

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');

const isNativeControl = (target: EventTarget | null): boolean => {
	if (!(target instanceof Node)) return false;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	return !!el?.closest('input, textarea, select, option, [data-edytor-control]');
};

/**
 * True when an event originates inside a native form control or an unmanaged island
 * (e.g. a custom block widget's `<input>` or nested non-edytor contentEditable).
 */
const isExternalTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (isNativeControl(target) || isNativeControl(host.ownerDocument.activeElement)) return true;
	if (!(target instanceof Node) || target === host) return false;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	if (!el || !host.contains(el)) return false;
	const ce = el.closest('[contenteditable]') as HTMLElement | null;
	if (ce && ce !== host && !ce.hasAttribute('data-edytor-content')) {
		if (ce.getAttribute('contenteditable') === 'true') return true;
	}
	return false;
};

/** Compute minimal prefix/suffix diff between two strings so DOM adoption preserves surrounding marks & atoms. */
const minimalTextDiff = (before: string, after: string) => {
	let prefix = 0;
	const minLen = Math.min(before.length, after.length);
	while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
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

/**
 * Imperative browser view (~4-5 KB min, zero framework dependency):
 * owns contentEditable host, input/IME/navigation/pointer/clipboard/selection events, and DOM repair.
 */
export const createView = (editor: Editor, host: HTMLElement): ViewHandle => {
	host.setAttribute('role', 'textbox');
	host.setAttribute('aria-multiline', 'true');
	host.setAttribute('data-edytor', '');

	const renderer = createRenderer(editor, host);

	let composing = false;
	let compBlock: BlockId | null = null;
	let compStartOffset = 0;
	let syncing = false;
	let suppressSelectionChange = false;
	let pastePlainNext = false;
	let pendingNativeInsert: { data: string; block: BlockId } | null = null;

	const syncDomSelection = () => {
		if (composing) return;
		const active = host.ownerDocument.activeElement;
		const externalFocus =
			!!active &&
			active !== host.ownerDocument.body &&
			active !== host.ownerDocument.documentElement &&
			active !== host &&
			(!host.contains(active) || isNativeControl(active));
		if (externalFocus) return;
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
		if (composing || suppressSelectionChange || syncing) return;
		if (isNativeControl(host.ownerDocument.activeElement)) return;
		const next = readDomSelection(host);
		// Preserve block selections (e.g. void blocks / marquee) if Chrome placed a bogus fallback caret on focus.
		if (editor.selection?.kind === 'blocks' && next?.kind === 'range') {
			const active = host.ownerDocument.activeElement;
			if (active === host && isCollapsed(next)) return;
		}
		syncSel(next, true);
	};

	const materializeIfEmpty = (): BlockId | null => {
		if (editor.doc.order().length === 0 && !editor.readonly) {
			editor.transact((tx) => {
				const first = tx.doc.order()[0];
				if (first) tx.select(caret(first, 0));
			}, 'materialize');
		}
		return editor.doc.order()[0] ?? null;
	};

	// Lightweight MutationObserver: catches unmanaged DOM drift (spellcheck/autocorrect/browser quirks)
	const mo = new MutationObserver((records) => {
		if (syncing || composing || pendingNativeInsert) return;
		const dirty = new Set<BlockId>();
		for (const rec of records) {
			const node = rec.target;
			const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
			const blockEl = el?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
			const id = blockEl?.getAttribute(BLOCK_ATTR);
			if (!id) continue;
			// For void blocks with captions (e.g. custom Svelte widget islands), ignore mutations
			// outside the managed `[data-edytor-content]` caption slot.
			const blk = editor.doc.block(id);
			const def = blk ? editor.blocks.get(blk.type) : undefined;
			if (def?.role?.void) {
				const contentEl = renderer.contentOf(id);
				if (!def.hasCaption || !contentEl || !contentEl.contains(node)) continue;
			}
			dirty.add(id);
		}
		if (!dirty.size) return;
		syncing = true;
		try {
			for (const id of dirty) {
				const blk = editor.doc.block(id);
				const def = blk ? editor.blocks.get(blk.type) : undefined;
				if (!blk || def?.role?.container || (def?.role?.void && !def?.hasCaption)) continue;
				const contentEl = renderer.contentOf(id);
				if (!contentEl || !host.contains(contentEl)) continue;
				const modelText = editor.doc.textOf(id);
				const domText = readDomText(contentEl);
				// Adopt plain browser autocorrect/spellcheck edits cleanly into the model (preserving marks/atoms)
				if (!editor.readonly && domText !== modelText) {
					const diff = minimalTextDiff(modelText, domText);
					if (!diff.ins.includes('\uFFFC')) {
						const marks = editor.doc.marksAt({
							block: id,
							offset: diff.del > 0 ? diff.prefix + 1 : diff.prefix
						});
						editor.transact((tx) => {
							tx.splice(id, diff.prefix, diff.del, diff.ins || undefined, marks);
						}, 'dom-adopt');
					}
				}
				renderer.reconcileBlock(id);
			}
			syncDomSelection();
		} finally {
			mo.takeRecords();
			syncing = false;
		}
	});

	const offChange = editor.onChange((change) => {
		syncing = true;
		try {
			renderer.patch(change);
			syncDomSelection();
		} finally {
			mo.takeRecords();
			syncing = false;
		}
	});

	const offInvalidate = editor.onInvalidate((ids) => {
		syncing = true;
		try {
			const targets = ids ?? editor.doc.order();
			for (const id of targets) renderer.reconcileBlock(id);
			syncDomSelection();
		} finally {
			mo.takeRecords();
			syncing = false;
		}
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
		if (pendingNativeInsert) return;
		syncFromDom();
	};

	const onInput = () => {
		const p = pendingNativeInsert;
		if (!p) return;
		pendingNativeInsert = null;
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
		switch (e.inputType) {
			case 'insertText':
			case 'insertReplacementText': {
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
					const dom = content ? host.ownerDocument.getSelection() : null;
					if (
						dom?.isCollapsed &&
						dom.anchorNode?.nodeType === 3 &&
						content!.contains(dom.anchorNode) &&
						!dom.anchorNode.parentElement?.hasAttribute(CARET_ANCHOR_ATTR) &&
						(dom.anchorOffset > 0 || (sel!.kind === 'range' && sel!.anchor.offset === 0))
					) {
						const token = { data, block: blk!.id };
						pendingNativeInsert = token;
						setTimeout(() => {
							if (pendingNativeInsert === token) pendingNativeInsert = null;
						}, 0);
						return;
					}
					run(() => insertText(editor, data));
				} else if (e.inputType === 'insertReplacementText' && trExpanded) {
					run(() => deleteBackward(editor));
				} else handled = false;
				break;
			}
			case 'insertParagraph':
				run(() => splitBlock(editor));
				break;
			case 'insertLineBreak':
				run(() => insertText(editor, '\n'));
				break;
			case 'deleteContentBackward':
			case 'deleteByCut':
				run(() => deleteBackward(editor, 'char'));
				break;
			case 'deleteWordBackward':
				run(() => deleteBackward(editor, 'word'));
				break;
			case 'deleteContentForward':
				run(() => deleteForward(editor, 'char'));
				break;
			case 'deleteWordForward':
				run(() => deleteForward(editor, 'word'));
				break;
			case 'historyUndo':
				run(() => editor.undo());
				break;
			case 'historyRedo':
				run(() => editor.redo());
				break;
			case 'insertFromPaste':
			case 'insertFromDrop':
				if (e.dataTransfer) run(() => pasteDataTransfer(editor, e.dataTransfer!));
				else handled = false;
				break;
			default:
				if (trExpanded && e.inputType.startsWith('delete') && e.inputType.includes('Line')) {
					run(() => deleteBackward(editor));
				} else handled = false;
		}
		if (handled) scrollCaretIntoView(host);
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		if (composing || e.isComposing) return;
		// Sync live browser DOM caret before keymap/editing (native Cmd+Left/Right, Home/End,
		// or soft-line ArrowUp/Down can move DOM selection before async selectionchange fires),
		// without clobbering an active block selection.
		if (editor.selection?.kind !== 'blocks') {
			syncSel(readDomSelection(host));
		}
		const chord = eventChord(e);
		if (chord === 'mod+shift+v') {
			pastePlainNext = true;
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
		if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			if (!e.metaKey && (!e.ctrlKey || !isMac)) {
				const dir = e.key === 'ArrowLeft' ? -1 : 1;
				const word = e.altKey || (!isMac && e.ctrlKey);
				if (stepHorizontal(editor, host, dir, e.shiftKey, word)) {
					e.preventDefault();
					scrollCaretIntoView(host);
					return;
				}
			}
		}
		if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
			if (!e.metaKey && !e.ctrlKey && !e.altKey) {
				const dir = e.key === 'ArrowUp' ? -1 : 1;
				if (stepVertical(editor, dir, e.shiftKey, host)) {
					e.preventDefault();
					scrollCaretIntoView(host);
					return;
				}
			}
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
		const fallback: Record<string, () => unknown> = {
			enter: () => splitBlock(editor),
			'shift+enter': () => insertText(editor, '\n'),
			backspace: () => deleteBackward(editor, 'char'),
			delete: () => deleteForward(editor, 'char')
		};
		if (fallback[chord]) {
			e.preventDefault();
			fallback[chord]!();
			scrollCaretIntoView(host);
		}
	};

	const onCompositionStart = (e: CompositionEvent) => {
		if (isExternalTarget(host, e.target) || editor.readonly) return;
		if (editor.doc.order().length === 0) materializeIfEmpty();
		else adoptDomSel();
		const sel = editor.selection;
		if (sel?.kind === 'blocks' || (sel?.kind === 'range' && !isCollapsed(sel))) {
			deleteBackward(editor);
			if (editor.doc.order().length === 0) materializeIfEmpty();
		}
		const r = orderedRange(editor.doc, editor.selection);
		compBlock = r?.start.block ?? editor.doc.order()[0] ?? null;
		compStartOffset = r?.start.offset ?? 0;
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
		composing = false;
		host.removeAttribute('data-edytor-composing');
		const committed = e.data ?? '';
		const targetBlock = compBlock;
		const startOffset = compStartOffset;
		compBlock = null;
		if (!targetBlock || !editor.doc.block(targetBlock)) return;
		syncing = true;
		try {
			// Restore clean model DOM first, then commit the composed text cleanly through transact()
			renderer.reconcileBlock(targetBlock);
		} finally {
			mo.takeRecords();
			syncing = false;
		}
		if (committed && !editor.readonly) {
			editor.backend.stopCapturing();
			editor.setSelection(caret(targetBlock, startOffset), false);
			insertText(editor, committed);
			editor.backend.stopCapturing();
			syncDomSelection();
			scrollCaretIntoView(host);
		} else {
			editor.setSelection(caret(targetBlock, startOffset), false);
			syncDomSelection();
		}
	};

	const adoptDomSel = () => {
		if (editor.selection?.kind !== 'blocks') {
			const domSel = readDomSelection(host);
			if (domSel) editor.setSelection(domSel, false);
		}
	};

	const onCopy = (e: ClipboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		adoptDomSel();
		const sel = editor.selection;
		if (!sel || (sel.kind === 'range' && isCollapsed(sel))) return;
		const data = serializeSelection(editor);
		if (!data || !e.clipboardData) return;
		e.preventDefault();
		e.clipboardData.setData('text/plain', data.plain);
		e.clipboardData.setData('text/html', data.html);
		if (data.fragment) e.clipboardData.setData(EDYTOR_FRAGMENT_MIME, data.fragment);
	};

	const onCut = (e: ClipboardEvent) => {
		if (isExternalTarget(host, e.target)) return;
		adoptDomSel();
		const sel = editor.selection;
		if (!sel || (sel.kind === 'range' && isCollapsed(sel))) return;
		onCopy(e);
		if (!editor.readonly) deleteBackward(editor);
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

	const doc = host.ownerDocument;
	const hostEvents: [string, EventListener][] = [
		['beforeinput', onBeforeInput as EventListener],
		['input', onInput as EventListener],
		['keydown', onKeyDown as EventListener],
		['compositionstart', onCompositionStart as EventListener],
		['compositionupdate', onCompositionUpdate as EventListener],
		['compositionend', onCompositionEnd as EventListener],
		['copy', onCopy as EventListener],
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
