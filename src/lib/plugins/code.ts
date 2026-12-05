import { insertText } from '../commands/text.js';
import { caret, isCollapsed } from '../core/selection.js';
import type { BlockDef, BlockId, Editor, Plugin } from '../core/types.js';

const CODE_BLOCK_DEF: BlockDef = {
	tag: 'pre',
	role: { island: true },
	attrs: (b) => ({ 'data-language': String(b.data.language ?? '') })
};

const activeCodeBlockId = (editor: Editor): BlockId | null => {
	const sel = editor.selection;
	if (sel?.kind !== 'range' || sel.anchor.block !== sel.focus.block) return null;
	return editor.doc.block(sel.anchor.block)?.type === 'code' ? sel.anchor.block : null;
};

/** Update the language attribute on a `code` block. */
export const setCodeLanguage = (editor: Editor, blockId: BlockId, language: string): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(blockId)?.type !== 'code') return false;
		tx.patch(blockId, { data: { language } });
		return true;
	});

/**
 * Code block plugin:
 * - Registers `code` (`<pre data-language="...">`, `role: { island: true }`).
 * - `Enter` inserts `\n`, `Mod+Enter` exits into a new paragraph below, `Tab` inserts `'  '`,
 *   and `Backspace` at offset 0 of an empty code block resets it to `paragraph`.
 */
export const codePlugin = (): Plugin => (editor) => {
	// Upgrade bare `code` definition registered by an earlier plugin (e.g. richTextPlugin)
	// while preserving user-provided overrides with custom `attrs` or `mount`.
	const existing = editor.blocks.get('code');
	if (existing && !existing.attrs && !existing.mount) {
		editor.blocks.set('code', CODE_BLOCK_DEF);
	}

	return {
		blocks: { code: CODE_BLOCK_DEF },
		keymap: {
			enter: (ed) => {
				if (!activeCodeBlockId(ed)) return false;
				return insertText(ed, '\n');
			},
			'mod+enter': (ed) => {
				const id = activeCodeBlockId(ed);
				if (!id) return false;
				return !!ed.transact((tx) => {
					const pos = tx.doc.positionOf(id);
					if (!pos) return false;
					const [newId] = tx.insert(pos.parent, pos.index + 1, [{ type: ed.defaultBlockType }]);
					if (newId) tx.select(caret(newId, 0));
					return true;
				});
			},
			tab: (ed) => {
				if (!activeCodeBlockId(ed)) return false;
				return insertText(ed, '  ');
			},
			backspace: (ed) => {
				const id = activeCodeBlockId(ed);
				const sel = ed.selection;
				if (!id || sel?.kind !== 'range' || !isCollapsed(sel) || sel.anchor.offset !== 0) {
					return false;
				}
				if (ed.doc.lengthOf(id) === 0) {
					ed.transact((tx) => {
						tx.patch(id, { type: ed.defaultBlockType, data: { language: undefined } });
						tx.select(caret(id, 0));
					});
				}
				return true;
			}
		}
	};
};
