import { pasteDataTransfer, serializeSelection } from '../commands/clipboard.js';
import { deleteBackward, deleteForward, insertText, splitBlock } from '../commands/text.js';
import { eventChord } from '../core/editor.js';
import { caret, isCollapsed, orderedRange } from '../core/selection.js';
import type { BlockId, Editor } from '../core/types.js';
import { BLOCK_ATTR, readDomSelection, writeDomSelection } from './domSelection.js';
import { createRenderer } from './render.js';

export type ViewHandle = {
	readonly host: HTMLElement;
	readonly renderer: ReturnType<typeof createRenderer>;
	focus(): void;
	destroy(): void;
};

/**
 * Imperative browser view (~3 KB min, zero framework dependency):
 * owns contentEditable host, input/IME/clipboard/selection events, and lightweight DOM repair.
 */
export const createView = (editor: Editor, host: HTMLElement): ViewHandle => {
	host.contentEditable = editor.readonly ? 'false' : 'true';
	host.setAttribute('role', 'textbox');
	host.setAttribute('aria-multiline', 'true');
	host.setAttribute('data-v9-editor', '');

	const renderer = createRenderer(editor, host);
	renderer.renderAll();

	let composing = false;
	let compBlock: BlockId | null = null;
	let compStartOffset = 0;
	let syncing = false;
	let suppressSelectionChange = false;

	const syncDomSelection = () => {
		if (composing) return;
		suppressSelectionChange = true;
		try {
			writeDomSelection(host, renderer.contentOf, editor.selection);
		} finally {
			suppressSelectionChange = false;
		}
	};

	const syncFromDom = () => {
		if (composing || suppressSelectionChange || syncing) return;
		const sel = readDomSelection(host);
		if (sel) editor.setSelection(sel);
	};

	// Lightweight MutationObserver: only catches unmanaged DOM drift (spellcheck/autocorrect/browser quirks)
	const mo = new MutationObserver((records) => {
		if (syncing || composing) return;
		const dirty = new Set<BlockId>();
		for (const rec of records) {
			const node = rec.target;
			const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
			const blockEl = el?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
			const id = blockEl?.getAttribute(BLOCK_ATTR);
			if (id) dirty.add(id);
		}
		if (!dirty.size) return;
		syncing = true;
		try {
			for (const id of dirty) {
				const contentEl = renderer.contentOf(id);
				const modelText = editor.doc.textOf(id);
				const domText = contentEl?.textContent ?? '';
				// Adopt plain browser autocorrect/spellcheck edits cleanly into the model
				if (!editor.readonly && contentEl && domText !== modelText) {
					editor.transact((tx) => {
						tx.splice(id, 0, modelText.length, domText);
					}, 'dom-adopt');
				}
				renderer.reconcileBlock(id);
			}
			syncDomSelection();
		} finally {
			syncing = false;
		}
	});
	mo.observe(host, { childList: true, subtree: true, characterData: true });

	const offChange = editor.onChange((change) => {
		host.contentEditable = editor.readonly ? 'false' : 'true';
		syncing = true;
		try {
			renderer.patch(change);
			syncDomSelection();
		} finally {
			syncing = false;
		}
	});

	const offSel = editor.onSelection(() => {
		syncDomSelection();
	});

	const onSelectionChange = () => {
		syncFromDom();
	};

	const onBeforeInput = (e: InputEvent) => {
		if (editor.readonly) {
			e.preventDefault();
			return;
		}
		if (composing || e.isComposing || e.inputType === 'insertCompositionText') return;

		// Ensure selection matches browser's latest range before mutating
		const domSel = readDomSelection(host);
		if (domSel) editor.setSelection(domSel, false);

		switch (e.inputType) {
			case 'insertText':
			case 'insertReplacementText': {
				const data = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
				if (data) {
					e.preventDefault();
					insertText(editor, data);
				}
				return;
			}
			case 'insertParagraph':
			case 'insertLineBreak': {
				e.preventDefault();
				splitBlock(editor);
				return;
			}
			case 'deleteContentBackward': {
				e.preventDefault();
				deleteBackward(editor, 'char');
				return;
			}
			case 'deleteWordBackward': {
				e.preventDefault();
				deleteBackward(editor, 'word');
				return;
			}
			case 'deleteContentForward': {
				e.preventDefault();
				deleteForward(editor, 'char');
				return;
			}
			case 'deleteWordForward': {
				e.preventDefault();
				deleteForward(editor, 'word');
				return;
			}
			case 'historyUndo': {
				e.preventDefault();
				editor.undo();
				return;
			}
			case 'historyRedo': {
				e.preventDefault();
				editor.redo();
				return;
			}
			case 'insertFromPaste':
			case 'insertFromDrop': {
				if (e.dataTransfer) {
					e.preventDefault();
					pasteDataTransfer(editor, e.dataTransfer);
				}
				return;
			}
			case 'deleteByCut': {
				e.preventDefault();
				deleteBackward(editor);
				return;
			}
		}
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (composing || e.isComposing) return;
		const chord = eventChord(e);
		const handlers = editor.keymap.get(chord);
		if (handlers) {
			for (let i = handlers.length - 1; i >= 0; i--) {
				if (handlers[i]!(editor, e) === true) {
					e.preventDefault();
					return;
				}
			}
		}
		// Built-in undo / redo chords
		if (chord === 'mod+z') {
			e.preventDefault();
			editor.undo();
			return;
		}
		if (chord === 'mod+shift+z' || chord === 'mod+y') {
			e.preventDefault();
			editor.redo();
			return;
		}
		// Fallback key handling for environments where beforeinput doesn't fire (e.g. jsdom / synthetic keys)
		if (editor.readonly) return;
		if (chord === 'enter') {
			e.preventDefault();
			splitBlock(editor);
		} else if (chord === 'backspace') {
			e.preventDefault();
			deleteBackward(editor, 'char');
		} else if (chord === 'delete') {
			e.preventDefault();
			deleteForward(editor, 'char');
		}
	};

	const onCompositionStart = () => {
		const domSel = readDomSelection(host);
		if (domSel) editor.setSelection(domSel, false);
		const sel = editor.selection;
		if (sel?.kind === 'range' && !isCollapsed(sel)) {
			deleteBackward(editor);
		}
		const r = orderedRange(editor.doc, editor.selection);
		compBlock = r?.start.block ?? editor.doc.order()[0] ?? null;
		compStartOffset = r?.start.offset ?? 0;
		composing = true;
	};

	const onCompositionEnd = (e: CompositionEvent) => {
		composing = false;
		const committed = e.data ?? '';
		const targetBlock = compBlock;
		const startOffset = compStartOffset;
		compBlock = null;
		if (!targetBlock) return;
		syncing = true;
		try {
			// Restore clean model DOM first, then commit the composed text cleanly through transact()
			renderer.reconcileBlock(targetBlock);
		} finally {
			syncing = false;
		}
		if (committed) {
			editor.setSelection(caret(targetBlock, startOffset), false);
			insertText(editor, committed);
		} else {
			syncDomSelection();
		}
	};

	const onCopy = (e: ClipboardEvent) => {
		const domSel = readDomSelection(host);
		if (domSel) editor.setSelection(domSel, false);
		const data = serializeSelection(editor);
		if (!data || !e.clipboardData) return;
		e.preventDefault();
		e.clipboardData.setData('text/plain', data.plain);
		e.clipboardData.setData('text/html', data.html);
	};

	const onCut = (e: ClipboardEvent) => {
		onCopy(e);
		if (!editor.readonly) deleteBackward(editor);
	};

	const onPaste = (e: ClipboardEvent) => {
		if (editor.readonly || !e.clipboardData) return;
		const domSel = readDomSelection(host);
		if (domSel) editor.setSelection(domSel, false);
		e.preventDefault();
		pasteDataTransfer(editor, e.clipboardData);
	};

	const doc = host.ownerDocument;
	doc.addEventListener('selectionchange', onSelectionChange);
	host.addEventListener('beforeinput', onBeforeInput);
	host.addEventListener('keydown', onKeyDown);
	host.addEventListener('compositionstart', onCompositionStart);
	host.addEventListener('compositionend', onCompositionEnd);
	host.addEventListener('copy', onCopy);
	host.addEventListener('cut', onCut);
	host.addEventListener('paste', onPaste);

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
			offSel();
			doc.removeEventListener('selectionchange', onSelectionChange);
			host.removeEventListener('beforeinput', onBeforeInput);
			host.removeEventListener('keydown', onKeyDown);
			host.removeEventListener('compositionstart', onCompositionStart);
			host.removeEventListener('compositionend', onCompositionEnd);
			host.removeEventListener('copy', onCopy);
			host.removeEventListener('cut', onCut);
			host.removeEventListener('paste', onPaste);
			renderer.destroy();
		}
	};
};
