import { registerPlainPasteParser } from '../commands/clipboard.js';
import { nextId, portsOf } from '../core/local.js';
import { caret, isCollapsed, samePoint } from '../core/selection.js';
import type { BlockSpec, ContentRun, Marks, Op, Plugin, Tx } from '../core/types.js';

export const MARKDOWN_SHORTCUT_ORIGIN = 'markdown-shortcut';

const SPACE_RULES: readonly [
	RegExp,
	string,
	((m: RegExpMatchArray) => Record<string, unknown>)?,
	number?
][] = [
	[/^(#{1,3}) $/, 'heading', (m) => ({ level: m[1]!.length })],
	[/^>> $/, 'toggle', () => ({ open: true })],
	[/^> $/, 'quote'],
	[/^[-*] $/, 'bullet'],
	[/^\d+\. $/, 'ordered'],
	[/^\[([ xX]?)\] $/, 'todo', (m) => ({ checked: m[1]?.toLowerCase() === 'x' })],
	[/^```([a-zA-Z0-9_-]*) $/, 'code', (m) => ({ language: m[1] ?? '' }), 1],
	[/^--- $/, 'divider', undefined, 3]
];

const UB = '[\\p{L}\\p{N}_/:]';
const INLINE_RULES: readonly [string, RegExp, number, string][] =
	'**bold __bold ~~strike `code *italic _italic'.split(' ').map((spec) => {
		const len = spec[0] === spec[1] ? 2 : 1;
		const ch = spec[0]!;
		const esc = ch === '*' ? '\\*' : ch;
		const del = esc.repeat(len);
		const lb = ch === '_' ? UB : esc;
		const body = ch === '_' ? '[^_\\n]' : `[^${esc}]`;
		return [
			ch,
			new RegExp(`(?<!${lb})${del}(${body}+)${del}$`, ch === '_' ? 'u' : ''),
			len,
			spec.slice(len)
		];
	});

const applyShortcut = (tx: Tx, ops: Op[], selection: ReturnType<typeof caret>): true => {
	tx.ops.splice(0, tx.ops.length, ...ops);
	tx.selection = selection;
	tx.origin = MARKDOWN_SHORTCUT_ORIGIN;
	return true;
};

type TextInsertOp = Extract<Op, { op: 'splice' }> & { ins: string };

const replaceBlock = (
	tx: Tx,
	block: string,
	del: number,
	type: string,
	data?: Record<string, unknown>,
	afterId?: string,
	defaultType?: string
): true => {
	const pos = afterId ? tx.doc.positionOf(block) : null;
	const ops: Op[] = [
		...(del ? [{ op: 'splice' as const, block, offset: 0, del }] : []),
		{ op: 'patch', target: block, type, ...(data ? { data } : {}) },
		...(pos && afterId && defaultType
			? [
					{
						op: 'insert' as const,
						parent: pos.parent,
						index: pos.index + 1,
						blocks: [{ id: afterId, type: defaultType }]
					}
				]
			: [])
	];
	return applyShortcut(tx, ops, caret(pos && afterId ? afterId : block, 0));
};

const tryEnterBlockRule = (tx: Tx, defaultType: string): boolean => {
	const op = tx.ops.length === 1 ? tx.ops[0]! : null;
	if (op?.op !== 'split' || tx.doc.block(op.block)?.type !== defaultType) return false;
	const text = tx.doc.textOf(op.block);
	if (op.offset !== text.length) return false;
	if (text === '---')
		return (
			!!tx.doc.positionOf(op.block) &&
			replaceBlock(tx, op.block, 3, 'divider', undefined, op.newId, defaultType)
		);
	const m = text.match(/^```([a-zA-Z0-9_-]*)$/);
	return !!m && replaceBlock(tx, op.block, text.length, 'code', { language: m[1] ?? '' });
};

const trySpaceBlockRule = (
	tx: Tx,
	op: TextInsertOp,
	defaultType: string,
	beforeText: string
): boolean => {
	if (!op.ins.endsWith(' ') || tx.doc.block(op.block)?.type !== defaultType) return false;
	const prefix = beforeText.slice(0, op.offset) + op.ins;
	const hasTail = beforeText.length > op.offset;
	for (const [re, type, dataFn, flags = 0] of SPACE_RULES) {
		const m = prefix.match(re);
		if (!m || (flags & 1 && hasTail)) continue;
		return replaceBlock(
			tx,
			op.block,
			op.offset,
			type,
			dataFn?.(m),
			flags & 2 ? nextId('b') : undefined,
			defaultType
		);
	}
	return false;
};

type PendingMarkClear = { readonly block: string; readonly offset: number; readonly mark: string };

const tryInline = (
	tx: Tx,
	op: TextInsertOp,
	beforeText: string,
	hasEquationAtom: boolean
): PendingMarkClear | true | null => {
	const blk = tx.doc.block(op.block);
	if (
		!blk ||
		blk.type === 'code' ||
		op.marks?.code ||
		(op.offset > 0 && tx.doc.marksAt({ block: op.block, offset: op.offset }).code)
	)
		return null;

	const sp = (
		offset: number,
		del: number,
		ins?: string | { id: string; type: string; data: Record<string, unknown> },
		marks?: Marks
	): Op => ({
		op: 'splice',
		block: op.block,
		offset,
		del,
		...(ins !== undefined ? { ins } : {}),
		...(marks ? { marks } : {})
	});
	const baseWithout = (at: number, mark: string): Marks => {
		const m: Marks = at > 0 ? { ...tx.doc.marksAt({ block: op.block, offset: at }) } : {};
		delete m[mark];
		return m;
	};
	const ins = op.ins;
	const upToCaret = beforeText.slice(0, op.offset) + ins;

	if (hasEquationAtom && ins.endsWith('$')) {
		const m = upToCaret.match(/\$\$([^$\n]+)\$\$$/);
		const tex = m?.[1]?.trim();
		if (m?.index !== undefined && tex) {
			const del = op.offset - m.index;
			return applyShortcut(
				tx,
				[
					...(del > 0 ? [sp(m.index, del)] : []),
					sp(m.index, 0, { id: nextId('a'), type: 'equation', data: { tex } })
				],
				caret(op.block, m.index + 1)
			);
		}
	}

	if (ins === ' ') {
		const m = beforeText.slice(0, op.offset).match(/(?:^|\s)(https?:\/\/[^\s<>()]+)$/);
		const rawUrl = m?.[1];
		const url = rawUrl?.replace(/[.,;:!?]+$/, '');
		if (rawUrl && url && url.length > 11) {
			const urlStart = op.offset - rawUrl.length;
			if (!tx.doc.marksAt({ block: op.block, offset: urlStart + 1 }).link) {
				const baseMarks = baseWithout(urlStart, 'link');
				return applyShortcut(
					tx,
					[
						{
							op: 'format',
							block: op.block,
							offset: urlStart,
							len: url.length,
							marks: { link: url }
						},
						sp(op.offset, 0, ' ', baseMarks)
					],
					caret(op.block, op.offset + 1, baseMarks)
				);
			}
		}
		return null;
	}

	const lastChar = ins[ins.length - 1]!;
	if (!'*`~_'.includes(lastChar)) return null;
	for (const [trigger, pattern, len, mark] of INLINE_RULES) {
		if (trigger !== lastChar) continue;
		const m = upToCaret.match(pattern);
		if (m?.index === undefined) continue;
		const inner = m[1]!;
		if (mark !== 'code' && !inner.trim().length) continue;
		const matchStart = m.index;
		const diff = len - ins.length;
		const nextOps: Op[] =
			diff > 0 ? [sp(op.offset - diff, diff)] : diff < 0 ? [op, sp(op.offset - diff, len)] : [];
		nextOps.push(sp(matchStart, len), {
			op: 'format',
			block: op.block,
			offset: matchStart,
			len: inner.length,
			marks: { [mark]: true }
		});
		const landingOffset = matchStart + inner.length;
		applyShortcut(tx, nextOps, caret(op.block, landingOffset, baseWithout(matchStart, mark)));
		return { block: op.block, offset: landingOffset, mark };
	}
	return null;
};

const INLINE_MD = new RegExp(
	`(\\*\\*([^*]+)\\*\\*|(?<!${UB})__([^_]+)__(?!${UB})|\\*([^*]+)\\*|(?<!${UB})_([^_]+)_(?!${UB})|\`([^\`]+)\`|~~([^~]+)~~|\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\))`,
	'gu'
);
const MD_MARKS = ['bold', 'bold', 'italic', 'italic', 'code', 'strike'] as const;
const MD_LINES: readonly [
	RegExp,
	(m: RegExpMatchArray) => [string, string, Record<string, unknown>?]
][] = [
	[/^(#{1,3})\s+(.*)$/, (m) => ['heading', m[2]!, { level: m[1]!.length }]],
	[
		/^[-*]?\s*\[([ xX])\]\s+(.*)$/,
		(m) => ['todo', m[2]!, { checked: m[1]!.toLowerCase() === 'x' }]
	],
	[/^[-*]\s+(.*)$/, (m) => ['bullet', m[1]!]],
	[/^\d+\.\s+(.*)$/, (m) => ['ordered', m[1]!]],
	[/^>\s+(.*)$/, (m) => ['quote', m[1]!]]
];

const parseMarkdown = (plain: string, defaultType: string): BlockSpec[] | null => {
	const lines = plain.replace(/\r\n?/g, '\n').split('\n');
	const out: BlockSpec[] = [];
	let hit = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fence = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
		if (fence) {
			hit = true;
			const code: string[] = [];
			while (++i < lines.length && !/^```\s*$/.test(lines[i]!)) code.push(lines[i]!);
			const text = code.join('\n');
			out.push({ type: 'code', data: { language: fence[1] ?? '' }, runs: text ? [{ text }] : [] });
			continue;
		}
		if (/^---+\s*$/.test(line)) {
			hit = true;
			out.push({ type: 'divider' });
			continue;
		}
		let [type, body, data]: [string, string, Record<string, unknown>?] = [
			defaultType,
			line,
			undefined
		];
		for (const [re, fn] of MD_LINES) {
			const m = line.match(re);
			if (m) {
				[type, body, data] = fn(m);
				hit = true;
				break;
			}
		}
		const runs: ContentRun[] = [];
		if (body) {
			INLINE_MD.lastIndex = 0;
			let last = 0;
			let m: RegExpExecArray | null;
			while ((m = INLINE_MD.exec(body))) {
				if (m.index > last) runs.push({ text: body.slice(last, m.index) });
				if (m[8] !== undefined) runs.push({ text: m[8], marks: { link: m[9]! } });
				else {
					const k = MD_MARKS.findIndex((_, j) => m![j + 2] !== undefined);
					if (k >= 0) runs.push({ text: m[k + 2]!, marks: { [MD_MARKS[k]!]: true } });
				}
				hit = true;
				last = m.index + m[0].length;
			}
			if (last < body.length) runs.push({ text: body.slice(last) });
		}
		out.push({ type, ...(data ? { data } : {}), runs });
	}
	return hit ? out : null;
};

/**
 * Markdown shortcuts plugin: transforms block prefixes on Space/Enter and inline delimiters
 * (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`) inside `onBeforeCommit`.
 */
export const markdownShortcutsPlugin = (): Plugin => (editor) => {
	registerPlainPasteParser(editor, parseMarkdown);
	let pendingClear: PendingMarkClear | null = null;

	const offSel = editor.onSelection((sel) => {
		if (
			pendingClear &&
			(sel?.kind !== 'range' || !isCollapsed(sel) || !samePoint(sel.anchor, pendingClear))
		)
			pendingClear = null;
	});

	return {
		onBeforeCommit: (tx) => {
			if (
				(portsOf(editor.keymap).sugBridge as { suggesting?: boolean } | undefined)?.suggesting ||
				tx.origin === MARKDOWN_SHORTCUT_ORIGIN ||
				tx.origin === 'dom-adopt'
			) {
				return;
			}

			const rawOp = tx.ops.length === 1 ? tx.ops[0]! : null;
			const insOp =
				rawOp?.op === 'splice' && !rawOp.del && typeof rawOp.ins === 'string' && rawOp.ins.length
					? (rawOp as TextInsertOp)
					: null;
			if (pendingClear) {
				const p = pendingClear;
				pendingClear = null;
				if (
					insOp &&
					insOp.block === p.block &&
					insOp.offset === p.offset &&
					insOp.marks &&
					p.mark in insOp.marks
				) {
					const cleaned: Marks = { ...insOp.marks };
					delete cleaned[p.mark];
					tx.ops[0] = { ...insOp, marks: cleaned };
				}
			}

			if (insOp) {
				const beforeText = tx.doc.textOf(insOp.block);
				if (trySpaceBlockRule(tx, insOp, editor.defaultBlockType, beforeText))
					return editor.backend.stopCapturing();
				const res = tryInline(tx, insOp, beforeText, editor.atoms.has('equation'));
				if (res) {
					if (res !== true) pendingClear = res;
					editor.backend.stopCapturing();
				}
				return;
			}
			if (tryEnterBlockRule(tx, editor.defaultBlockType)) editor.backend.stopCapturing();
		},
		onChange: (c) => {
			if (c.origin === MARKDOWN_SHORTCUT_ORIGIN) editor.backend.stopCapturing();
		},
		onDestroy: () => {
			offSel();
			pendingClear = null;
		}
	};
};
