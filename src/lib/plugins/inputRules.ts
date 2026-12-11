import type { BlockId, Editor, Plugin, Tx } from '../core/types.js';

export type InputRule = {
	/** Regex matched against text up to the insertion point (usually anchored with `$`). */
	readonly match: RegExp;
	/** Handler invoked inside `onBeforeCommit` when `match` hits; return `false` to decline. */
	readonly handler: (ctx: {
		editor: Editor;
		tx: Tx;
		blockId: BlockId;
		match: RegExpMatchArray;
		from: number;
		to: number;
	}) => boolean | void;
	/** Optional block types this rule applies to (defaults to all non-code blocks). */
	readonly blockTypes?: readonly string[];
};

/**
 * Declarative regex input-rules plugin: tests each rule during `onBeforeCommit`
 * on single-block text insertions and stops at the first rule that handles it.
 */
export const inputRulesPlugin =
	(rules: readonly InputRule[]): Plugin =>
	(editor) => ({
		onBeforeCommit: (tx) => {
			if (tx.ops.length !== 1) return;
			const op = tx.ops[0]!;
			if (op.op !== 'splice' || op.del !== 0 || typeof op.ins !== 'string' || !op.ins.length)
				return;
			const block = tx.doc.block(op.block);
			if (!block) return;
			const text = tx.doc.textOf(op.block).slice(0, op.offset) + op.ins;
			const to = op.offset + op.ins.length;
			for (const rule of rules) {
				if (rule.blockTypes ? !rule.blockTypes.includes(block.type) : block.type === 'code')
					continue;
				if (rule.match.global || rule.match.sticky) rule.match.lastIndex = 0;
				const match = rule.match.exec(text);
				if (!match) continue;
				if (rule.handler({ editor, tx, blockId: op.block, match, from: match.index, to }) !== false)
					return;
			}
		}
	});
