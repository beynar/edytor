import { nextId } from '../core/local.js';
import { caret } from '../core/selection.js';
import type { Marks, Op, Plugin, Tx } from '../core/types.js';

export const MARKDOWN_SHORTCUT_ORIGIN = 'markdown-shortcut';

type BlockRule = {
	readonly pattern: RegExp;
	readonly type: string;
	readonly data?: (match: RegExpMatchArray) => Record<string, unknown>;
	readonly insertAfter?: boolean;
	readonly wholeLine?: boolean;
};

const SPACE_BLOCK_RULES: readonly BlockRule[] = [
	{ pattern: /^### $/, type: 'heading', data: () => ({ level: 3 }) },
	{ pattern: /^## $/, type: 'heading', data: () => ({ level: 2 }) },
	{ pattern: /^# $/, type: 'heading', data: () => ({ level: 1 }) },
	{ pattern: /^> $/, type: 'quote' },
	{ pattern: /^[-*] $/, type: 'bullet' },
	{ pattern: /^1\. $/, type: 'ordered' },
	{
		pattern: /^\[([ xX]?)\] $/,
		type: 'todo',
		data: (m) => ({ checked: m[1]?.toLowerCase() === 'x' })
	},
	{
		pattern: /^```([a-zA-Z0-9_-]*) $/,
		type: 'code',
		data: (m) => ({ language: m[1] ?? '' }),
		wholeLine: true
	},
	{ pattern: /^--- $/, type: 'divider', insertAfter: true, wholeLine: true }
];

type InlineRule = {
	readonly trigger: string;
	readonly pattern: RegExp;
	readonly openLen: number;
	readonly closeLen: number;
	readonly mark: string;
};

const INLINE_RULES: readonly InlineRule[] = [
	{ trigger: '*', pattern: /(?<!\*)\*\*([^*]+)\*\*$/, openLen: 2, closeLen: 2, mark: 'bold' },
	{ trigger: '~', pattern: /(?<!~)~~([^~]+)~~$/, openLen: 2, closeLen: 2, mark: 'strike' },
	{ trigger: '`', pattern: /(?<!`)`([^`]+)`$/, openLen: 1, closeLen: 1, mark: 'code' },
	{ trigger: '*', pattern: /(?<!\*)\*([^*]+)\*$/, openLen: 1, closeLen: 1, mark: 'italic' }
];

const tryEnterBlockRule = (tx: Tx, defaultType: string): boolean => {
	if (tx.ops.length !== 1) return false;
	const op = tx.ops[0]!;
	if (op.op !== 'split') return false;
	const blk = tx.doc.block(op.block);
	if (!blk || blk.type !== defaultType) return false;
	const text = tx.doc.textOf(op.block);
	if (op.offset !== text.length) return false;

	if (text === '---') {
		const pos = tx.doc.positionOf(op.block);
		if (!pos) return false;
		const nextOps: Op[] = [
			{ op: 'splice', block: op.block, offset: 0, del: text.length },
			{ op: 'patch', target: op.block, type: 'divider' },
			{
				op: 'insert',
				parent: pos.parent,
				index: pos.index + 1,
				blocks: [{ id: op.newId, type: defaultType }]
			}
		];
		tx.ops.splice(0, tx.ops.length, ...nextOps);
		tx.selection = caret(op.newId, 0);
		tx.origin = MARKDOWN_SHORTCUT_ORIGIN;
		return true;
	}

	const codeMatch = text.match(/^```([a-zA-Z0-9_-]*)$/);
	if (codeMatch) {
		const nextOps: Op[] = [
			{ op: 'splice', block: op.block, offset: 0, del: text.length },
			{ op: 'patch', target: op.block, type: 'code', data: { language: codeMatch[1] ?? '' } }
		];
		tx.ops.splice(0, tx.ops.length, ...nextOps);
		tx.selection = caret(op.block, 0);
		tx.origin = MARKDOWN_SHORTCUT_ORIGIN;
		return true;
	}

	return false;
};

const trySpaceBlockRule = (tx: Tx, defaultType: string): boolean => {
	if (tx.ops.length !== 1) return false;
	const op = tx.ops[0]!;
	if (op.op !== 'splice' || op.del !== 0 || typeof op.ins !== 'string' || !op.ins.endsWith(' ')) {
		return false;
	}
	const blk = tx.doc.block(op.block);
	if (!blk || blk.type !== defaultType) return false;

	const beforeText = tx.doc.textOf(op.block);
	const prefix = beforeText.slice(0, op.offset) + op.ins;
	const trailing = beforeText.slice(op.offset);

	for (const rule of SPACE_BLOCK_RULES) {
		const m = prefix.match(rule.pattern);
		if (!m) continue;
		if (rule.wholeLine && trailing.length > 0) continue;

		const nextOps: Op[] = [];
		if (op.offset > 0) {
			nextOps.push({ op: 'splice', block: op.block, offset: 0, del: op.offset });
		}
		const data = rule.data?.(m);
		nextOps.push({
			op: 'patch',
			target: op.block,
			type: rule.type,
			...(data ? { data } : {})
		});

		if (rule.insertAfter) {
			const pos = tx.doc.positionOf(op.block);
			if (pos) {
				const afterId = nextId('b');
				nextOps.push({
					op: 'insert',
					parent: pos.parent,
					index: pos.index + 1,
					blocks: [{ id: afterId, type: defaultType }]
				});
				tx.selection = caret(afterId, 0);
			}
		} else {
			tx.selection = caret(op.block, 0);
		}

		tx.ops.splice(0, tx.ops.length, ...nextOps);
		tx.origin = MARKDOWN_SHORTCUT_ORIGIN;
		return true;
	}
	return false;
};

type PendingMarkClear = {
	readonly block: string;
	readonly offset: number;
	readonly mark: string;
};

const tryInlineRule = (tx: Tx): PendingMarkClear | null => {
	if (tx.ops.length !== 1) return null;
	const op = tx.ops[0]!;
	if (op.op !== 'splice' || op.del !== 0 || typeof op.ins !== 'string' || !op.ins.length) {
		return null;
	}
	const blk = tx.doc.block(op.block);
	if (!blk || blk.type === 'code') return null;

	const lastChar = op.ins[op.ins.length - 1]!;
	if (lastChar !== '*' && lastChar !== '`' && lastChar !== '~') return null;

	const beforeText = tx.doc.textOf(op.block);
	const upToCaret = beforeText.slice(0, op.offset) + op.ins;

	for (const rule of INLINE_RULES) {
		if (rule.trigger !== lastChar) continue;
		const m = upToCaret.match(rule.pattern);
		if (!m || m.index === undefined) continue;
		const inner = m[1]!;
		if (rule.mark !== 'code' && !inner.trim().length) continue;

		const matchStart = m.index;
		const innerLen = inner.length;
		const endOffset = op.offset + op.ins.length;
		const nextOps: Op[] = [];

		if (op.ins.length <= rule.closeLen) {
			// Typed closing delimiter character(s): skip inserting them and delete any preceding closing char
			const remClose = rule.closeLen - op.ins.length;
			if (remClose > 0) {
				nextOps.push({
					op: 'splice',
					block: op.block,
					offset: op.offset - remClose,
					del: remClose
				});
			}
			nextOps.push({
				op: 'splice',
				block: op.block,
				offset: matchStart,
				del: rule.openLen
			});
		} else {
			// Multi-character insertion containing the full pattern: keep insert, then strip delimiters
			nextOps.push(op);
			nextOps.push({
				op: 'splice',
				block: op.block,
				offset: endOffset - rule.closeLen,
				del: rule.closeLen
			});
			nextOps.push({
				op: 'splice',
				block: op.block,
				offset: matchStart,
				del: rule.openLen
			});
		}

		nextOps.push({
			op: 'format',
			block: op.block,
			offset: matchStart,
			len: innerLen,
			marks: { [rule.mark]: true }
		});

		const baseMarks: Marks =
			matchStart > 0 ? { ...tx.doc.marksAt({ block: op.block, offset: matchStart }) } : {};
		delete baseMarks[rule.mark];

		const landingOffset = matchStart + innerLen;
		tx.ops.splice(0, tx.ops.length, ...nextOps);
		tx.selection = caret(op.block, landingOffset, baseMarks);
		tx.origin = MARKDOWN_SHORTCUT_ORIGIN;
		return { block: op.block, offset: landingOffset, mark: rule.mark };
	}

	return null;
};

/**
 * Markdown shortcuts plugin: transforms block prefixes on Space/Enter and inline delimiters
 * (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`) inside `onBeforeCommit`.
 */
export const markdownShortcutsPlugin = (): Plugin => (editor) => {
	let pendingClear: PendingMarkClear | null = null;

	const offSel = editor.onSelection((sel) => {
		if (!pendingClear) return;
		if (
			sel?.kind !== 'range' ||
			sel.anchor.block !== pendingClear.block ||
			sel.anchor.offset !== pendingClear.offset ||
			sel.focus.block !== pendingClear.block ||
			sel.focus.offset !== pendingClear.offset
		) {
			pendingClear = null;
		}
	});

	return {
		onBeforeCommit: (tx) => {
			if (tx.origin === MARKDOWN_SHORTCUT_ORIGIN) return;

			if (pendingClear) {
				const p = pendingClear;
				pendingClear = null;
				if (tx.ops.length === 1) {
					const op = tx.ops[0]!;
					if (
						op.op === 'splice' &&
						op.del === 0 &&
						typeof op.ins === 'string' &&
						op.block === p.block &&
						op.offset === p.offset &&
						op.marks &&
						p.mark in op.marks
					) {
						const cleaned: Marks = { ...op.marks };
						delete cleaned[p.mark];
						tx.ops[0] = { ...op, marks: cleaned };
					}
				}
			}

			if (trySpaceBlockRule(tx, editor.defaultBlockType)) {
				editor.backend.stopCapturing();
				return;
			}
			if (tryEnterBlockRule(tx, editor.defaultBlockType)) {
				editor.backend.stopCapturing();
				return;
			}
			pendingClear = tryInlineRule(tx);
			if (pendingClear) editor.backend.stopCapturing();
		},
		onChange: (change) => {
			if (change.origin === MARKDOWN_SHORTCUT_ORIGIN) {
				editor.backend.stopCapturing();
			}
		},
		onDestroy: () => {
			offSel();
			pendingClear = null;
		}
	};
};
