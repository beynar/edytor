import { registerPlainPasteParser } from '../commands/clipboard.js';
import { portsOf } from '../core/local.js';
import { caret, isCollapsed, samePoint } from '../core/selection.js';
import type { BlockSpec, ContentRun, Marks, Op, Plugin, Tx } from '../core/types.js';
import { stopCap } from './dom.js';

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

const rewrite = (tx: Tx, fn: () => ReturnType<typeof caret>): true => {
	tx.ops.length = 0;
	tx.selection = fn();
	tx.origin = MARKDOWN_SHORTCUT_ORIGIN;
	return true;
};

const omitMark = (marks: Marks | undefined, mark: string): Marks => {
	const m: Marks = { ...marks };
	delete m[mark];
	return m;
};

type TextInsertOp = Extract<Op, { op: 'splice' }> & { ins: string };

const replaceBlock = (
	tx: Tx,
	block: string,
	del: number,
	type: string,
	data?: Record<string, unknown>,
	after?: string | 1,
	defaultType?: string
): true => {
	const pos = after ? tx.doc.positionOf(block) : null;
	return rewrite(tx, () => {
		if (del) tx.splice(block, 0, del);
		tx.patch(block, { type, data });
		const id =
			pos && defaultType
				? tx.insert(pos.parent, pos.index + 1, [
						{ ...(typeof after === 'string' ? { id: after } : {}), type: defaultType }
					])[0]!
				: block;
		return caret(id, 0);
	});
};

const tryEnterBlockRule = (
	tx: Tx,
	op: Extract<Op, { op: 'split' }>,
	defaultType: string
): boolean => {
	const { block, offset } = op,
		d = tx.doc,
		text = d.textOf(block);
	if (offset !== text.length) return false;
	if (text === '---')
		return (
			!!d.positionOf(block) &&
			replaceBlock(tx, block, 3, 'divider', undefined, op.newId, defaultType)
		);
	const m = text.match(/^```([\w-]*)$/);
	return !!m && replaceBlock(tx, block, text.length, 'code', codeData(m));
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
				flags & 2 ? 1 : undefined,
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
	const { block, offset, ins } = op,
		d = tx.doc,
		blk = d.block(block),
		marksAt = (at: number) => d.marksAt({ block, offset: at }),
		clearMark = (at: number, m: string) => omitMark(at ? marksAt(at) : undefined, m);
	if (!blk || blk.type === 'code' || op.marks?.code || (offset && marksAt(offset).code))
		return null;

	const before = beforeText.slice(0, offset);
	const upToCaret = before + ins;

	if (hasEquationAtom && ins.endsWith('$')) {
		const m = upToCaret.match(/\$\$([^$\n]+)\$\$$/);
		const tex = m?.[1]?.trim();
		if (m && tex)
			return rewrite(
				tx,
				() => (
					tx.splice(block, m.index!, Math.max(0, offset - m.index!), {
						type: 'equation',
						data: { tex }
					}),
					caret(block, m.index! + 1)
				)
			);
	}

	if (ins === ' ') {
		const rawUrl = before.match(/(?:^|\s)(https?:\/\/[^\s<>()]+)$/)?.[1];
		const url = rawUrl?.replace(/[.,;:!?]+$/, '');
		if (url && url.length > 11) {
			const urlStart = offset - rawUrl!.length;
			if (!marksAt(urlStart + 1).link) {
				const baseMarks = clearMark(urlStart, 'link');
				return rewrite(
					tx,
					() => (
						tx.format(block, urlStart, url.length, { link: url }),
						tx.splice(block, offset, 0, ' ', baseMarks),
						caret(block, offset + 1, baseMarks)
					)
				);
			}
		}
		return null;
	}

	const lastChar = ins.at(-1)!;
	for (const [trigger, pattern, len, mark] of INLINE_SPECS) {
		const m = trigger === lastChar ? upToCaret.match(pattern) : null;
		if (!m || (mark !== 'code' && !m[1]!.trim())) continue;
		const inner = m[1]!,
			matchStart = m.index!,
			diff = len - ins.length,
			landingOffset = matchStart + inner.length;
		rewrite(tx, () => {
			if (diff > 0) tx.splice(block, offset - diff, diff);
			else if (diff < 0) (tx.push(op), tx.splice(block, offset - diff, len));
			tx.splice(block, matchStart, len);
			tx.format(block, matchStart, inner.length, { [mark]: true });
			return caret(block, landingOffset, clearMark(matchStart, mark));
		});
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
		INLINE_MD.lastIndex = 0;
		let last = 0,
			m: RegExpExecArray | null;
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
			if (tx.origin === MARKDOWN_SHORTCUT_ORIGIN || tx.origin === 'dom-adopt') {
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
			)
				tx.ops[0] = { ...insOp, marks: omitMark(insOp.marks, pendingClear.mark) };
			pendingClear = null;

			const defType = editor.defaultBlockType,
				d = tx.doc,
				bId = insOp ? insOp.block : rawOp?.op === 'split' ? rawOp.block : null,
				ok =
					!!bId &&
					d.block(bId)?.type === defType &&
					(portsOf(editor).review as { canRetype?(id: string): boolean } | undefined)?.canRetype?.(
						bId
					) !== false;
			let hit: PendingMarkClear | boolean | null = null;
			if (insOp) {
				const beforeText = d.textOf(bId!);
				hit =
					(ok && trySpaceBlockRule(tx, insOp, defType, beforeText)) ||
					tryInline(tx, insOp, beforeText, editor.atoms.has('equation'));
			} else if (ok) {
				hit = tryEnterBlockRule(tx, rawOp as Extract<Op, { op: 'split' }>, defType);
			}
			if (hit) {
				if (hit !== true) pendingClear = hit;
				stopCap(editor);
			}
		},
		onChange: (c) => {
			if (c.origin === MARKDOWN_SHORTCUT_ORIGIN) stopCap(editor);
		},
		onDestroy: offSel
	};
};
