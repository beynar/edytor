import { registerPlainPasteParser } from '../commands/clipboard.js';
import { nextId, portsOf } from '../core/local.js';
import { caret, isCollapsed, samePoint } from '../core/selection.js';
import type { AtomSpec, BlockSpec, ContentRun, Marks, Op, Plugin, Tx } from '../core/types.js';

export const MARKDOWN_SHORTCUT_ORIGIN = 'markdown-shortcut';

type BlockRule = readonly [
	RegExp,
	string,
	((m: RegExpMatchArray) => Record<string, unknown>)?,
	number?
];
const headingData = (m: RegExpMatchArray) => ({ level: m[1]!.length });
const todoData = (m: RegExpMatchArray) => ({ checked: /x/i.test(m[1]!) });
const codeData = (m: RegExpMatchArray) => ({ language: m[1]! });

const SPACE_RULES: readonly BlockRule[] = [
	[/^(#{1,3}) $/, 'heading', headingData],
	[/^>> $/, 'toggle', () => ({ open: true })],
	[/^> $/, 'quote'],
	[/^[-*] $/, 'bullet'],
	[/^\d+\. $/, 'ordered'],
	[/^\[([ xX]?)\] $/, 'todo', todoData],
	[/^```([\w-]*) $/, 'code', codeData, 1],
	[/^--- $/, 'divider', undefined, 3]
];

const UB = '[\\p{L}\\p{N}_/:]';
const INLINE_SPECS = /* @__PURE__ */ '**bold __bold ~~strike `code *italic _italic'
	.split(' ')
	.map((spec) => {
		const ch = spec[0]!;
		const len = ch === spec[1] ? 2 : 1;
		const isU = ch === '_';
		const esc = ch === '*' ? '\\*' : ch;
		const del = esc.repeat(len);
		const src = `(?<!${isU ? UB : esc})${del}([^${isU ? '_\\n' : esc}]+)${del}`;
		return [
			ch,
			new RegExp(`${src}$`, isU ? 'u' : ''),
			len,
			spec.slice(len),
			isU ? `${src}(?!${UB})` : src
		] as const;
	});

const applyShortcut = (tx: Tx, ops: Op[], selection: ReturnType<typeof caret>): true => {
	tx.ops.splice(0, 1 / 0, ...ops);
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
	const ops: Op[] = [];
	if (del) ops.push({ op: 'splice', block, offset: 0, del });
	ops.push({ op: 'patch', target: block, type, data });
	if (pos && defaultType)
		ops.push({
			op: 'insert',
			parent: pos.parent,
			index: pos.index + 1,
			blocks: [{ id: afterId!, type: defaultType }]
		});
	return applyShortcut(tx, ops, caret(pos ? afterId! : block, 0));
};

const tryEnterBlockRule = (
	tx: Tx,
	op: Extract<Op, { op: 'split' }>,
	defaultType: string
): boolean => {
	const text = tx.doc.textOf(op.block);
	if (op.offset !== text.length) return false;
	if (text === '---')
		return (
			!!tx.doc.positionOf(op.block) &&
			replaceBlock(tx, op.block, 3, 'divider', undefined, op.newId, defaultType)
		);
	const m = text.match(/^```([\w-]*)$/);
	return !!m && replaceBlock(tx, op.block, text.length, 'code', codeData(m));
};

const trySpaceBlockRule = (
	tx: Tx,
	op: TextInsertOp,
	defaultType: string,
	beforeText: string
): boolean => {
	if (!op.ins.endsWith(' ')) return false;
	const prefix = beforeText.slice(0, op.offset) + op.ins;
	for (const [re, type, dataFn, flags = 0] of SPACE_RULES) {
		const m = prefix.match(re);
		if (m && !(flags & 1 && beforeText.length > op.offset))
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
	const { block, offset, ins } = op;
	const blk = tx.doc.block(block);
	const marksAt = (at: number) => tx.doc.marksAt({ block, offset: at });
	if (!blk || blk.type === 'code' || op.marks?.code || (offset && marksAt(offset).code))
		return null;

	const sp = (at: number, del: number, ins?: string | AtomSpec, marks?: Marks): Op => ({
		op: 'splice',
		block,
		offset: at,
		del,
		ins,
		marks
	});
	const fmt = (at: number, len: number, marks: Marks): Op => ({
		op: 'format',
		block,
		offset: at,
		len,
		marks
	});
	const baseWithout = (at: number, mark: string): Marks => {
		const m: Marks = at ? { ...marksAt(at) } : {};
		delete m[mark];
		return m;
	};
	const before = beforeText.slice(0, offset);
	const upToCaret = before + ins;

	if (hasEquationAtom && ins.endsWith('$')) {
		const m = upToCaret.match(/\$\$([^$\n]+)\$\$$/);
		const tex = m?.[1]?.trim();
		if (m && tex)
			return applyShortcut(
				tx,
				[sp(m.index!, Math.max(0, offset - m.index!), { type: 'equation', data: { tex } })],
				caret(block, m.index! + 1)
			);
	}

	if (ins === ' ') {
		const rawUrl = before.match(/(?:^|\s)(https?:\/\/[^\s<>()]+)$/)?.[1];
		const url = rawUrl?.replace(/[.,;:!?]+$/, '');
		if (url && url.length > 11) {
			const urlStart = offset - rawUrl!.length;
			if (!marksAt(urlStart + 1).link) {
				const baseMarks = baseWithout(urlStart, 'link');
				return applyShortcut(
					tx,
					[fmt(urlStart, url.length, { link: url }), sp(offset, 0, ' ', baseMarks)],
					caret(block, offset + 1, baseMarks)
				);
			}
		}
		return null;
	}

	const lastChar = ins.at(-1)!;
	if (!'*`~_'.includes(lastChar)) return null;
	for (const [trigger, pattern, len, mark] of INLINE_SPECS) {
		if (trigger !== lastChar) continue;
		const m = upToCaret.match(pattern);
		if (!m) continue;
		const inner = m[1]!;
		if (mark !== 'code' && !inner.trim()) continue;
		const matchStart = m.index!;
		const diff = len - ins.length;
		const nextOps: Op[] = [
			...(diff > 0 ? [sp(offset - diff, diff)] : diff < 0 ? [op, sp(offset - diff, len)] : []),
			sp(matchStart, len),
			fmt(matchStart, inner.length, { [mark]: true })
		];
		const landingOffset = matchStart + inner.length;
		applyShortcut(tx, nextOps, caret(block, landingOffset, baseWithout(matchStart, mark)));
		return { block, offset: landingOffset, mark };
	}
	return null;
};

const INLINE_MD = /* @__PURE__ */ new RegExp(
	`${INLINE_SPECS.map((s) => s[4]).join('|')}|\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)`,
	'gu'
);
const MD_LINES: readonly BlockRule[] = [
	[/^(#{1,3})\s+(.*)$/, 'heading', headingData],
	[/^[-*]?\s*\[([ xX])\]\s+(.*)$/, 'todo', todoData],
	[/^[-*]\s+(.*)$/, 'bullet'],
	[/^\d+\.\s+(.*)$/, 'ordered'],
	[/^>\s+(.*)$/, 'quote']
];

const parseMarkdown = (plain: string, defaultType: string): BlockSpec[] | null => {
	const lines = plain.split(/\r\n?|\n/);
	const out: BlockSpec[] = [];
	let hit = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fence = line.match(/^```([\w-]*)\s*$/);
		if (fence) {
			hit = true;
			const code: string[] = [];
			while (++i < lines.length && !/^```\s*$/.test(lines[i]!)) code.push(lines[i]!);
			const text = code.join('\n');
			out.push({ type: 'code', data: codeData(fence), runs: text ? [{ text }] : [] });
			continue;
		}
		if (/^---+\s*$/.test(line)) {
			hit = true;
			out.push({ type: 'divider' });
			continue;
		}
		let type = defaultType;
		let body = line;
		let data: Record<string, unknown> | undefined;
		for (const [re, t, dataFn] of MD_LINES) {
			const m = line.match(re);
			if (m) {
				type = t;
				body = m.at(-1)!;
				data = dataFn?.(m);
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
				const k = m[7] ? -1 : INLINE_SPECS.findIndex((_, j) => m![j + 1]);
				runs.push(
					k < 0
						? { text: m[7]!, marks: { link: m[8]! } }
						: { text: m[k + 1]!, marks: { [INLINE_SPECS[k]![3]]: true } }
				);
				hit = true;
				last = m.index + m[0].length;
			}
			if (last < body.length) runs.push({ text: body.slice(last) });
		}
		out.push({ type, data, runs });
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
				rawOp?.op === 'splice' && !rawOp.del && typeof rawOp.ins === 'string' && rawOp.ins
					? (rawOp as TextInsertOp)
					: null;
			if (
				pendingClear &&
				insOp &&
				samePoint(insOp, pendingClear) &&
				insOp.marks &&
				pendingClear.mark in insOp.marks
			) {
				const cleaned: Marks = { ...insOp.marks };
				delete cleaned[pendingClear.mark];
				tx.ops[0] = { ...insOp, marks: cleaned };
			}
			pendingClear = null;

			const defType = editor.defaultBlockType;
			const bId = insOp ? insOp.block : rawOp?.op === 'split' ? rawOp.block : null;
			const ok =
				!!bId &&
				tx.doc.block(bId)?.type === defType &&
				(portsOf(editor).review as { canRetype?(id: string): boolean } | undefined)?.canRetype?.(
					bId
				) !== false;
			let hit: PendingMarkClear | boolean | null = null;
			if (insOp) {
				const beforeText = tx.doc.textOf(bId!);
				hit =
					(ok && trySpaceBlockRule(tx, insOp, defType, beforeText)) ||
					tryInline(tx, insOp, beforeText, editor.atoms.has('equation'));
			} else if (ok) {
				hit = tryEnterBlockRule(tx, rawOp as Extract<Op, { op: 'split' }>, defType);
			}
			if (hit) {
				if (hit !== true) pendingClear = hit;
				editor.backend.stopCapturing();
			}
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
