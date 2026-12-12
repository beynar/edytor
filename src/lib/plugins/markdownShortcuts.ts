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

const BLOCK_RULES: readonly BlockRule[] = [
	[/^(#{1,3})$/, 'heading', headingData],
	[/^>>$/, 'toggle', () => ({ open: true })],
	[/^>$/, 'quote'],
	[/^[-*]$/, 'bullet'],
	[/^\d+\.$/, 'ordered'],
	[/^\[([ xX]?)\]$/, 'todo', todoData],
	[/^```([\w-]*)$/, 'code', codeData, 1],
	[/^---$/, 'divider', undefined, 3]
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

const tryBlockRule = (
	tx: Tx,
	op: TextInsertOp | Extract<Op, { op: 'split' }>,
	beforeText: string,
	defaultType: string
): boolean => {
	const { block, offset } = op,
		isEnter = op.op === 'split',
		line = isEnter
			? offset === beforeText.length
				? beforeText
				: ''
			: op.ins.endsWith(' ')
				? (beforeText.slice(0, offset) + op.ins).slice(0, -1)
				: '',
		atEnd = isEnter || beforeText.length <= offset;
	if (!line) return false;
	for (const [re, type, dataFn, flags = 0] of isEnter ? BLOCK_RULES.slice(6) : BLOCK_RULES) {
		const m = line.match(re);
		if (m && !(flags & 1 && !atEnd)) {
			const pos = flags & 2 ? tx.doc.positionOf(block) : null;
			if (isEnter && flags & 2 && !pos) return false;
			return rewrite(tx, () => {
				if (offset) tx.splice(block, 0, offset);
				tx.patch(block, { type, data: dataFn?.(m) });
				return caret(
					pos
						? tx.insert(pos.parent, pos.index + 1, [
								{ ...(isEnter && op.newId ? { id: op.newId } : {}), type: defaultType }
							])[0]!
						: block,
					0
				);
			});
		}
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

	const before = beforeText.slice(0, offset),
		upToCaret = before + ins,
		lastChar = ins.at(-1)!;

	if (hasEquationAtom && lastChar === '$') {
		const m = upToCaret.match(/\$\$([^$\n]+)\$\$$/),
			tex = m?.[1]?.trim();
		if (m && tex) {
			const at = m.index!;
			return rewrite(
				tx,
				() => (
					tx.splice(block, at, Math.max(0, offset - at), { type: 'equation', data: { tex } }),
					caret(block, at + 1)
				)
			);
		}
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
	[/^(#{1,3})\s+/, 'heading', headingData],
	[/^[-*]?\s*\[([ xX])\]\s+/, 'todo', todoData],
	[/^[-*]\s+/, 'bullet'],
	[/^\d+\.\s+/, 'ordered'],
	[/^>\s+/, 'quote']
];

const parseMarkdown = (plain: string, defaultType: string): BlockSpec[] | null => {
	const lines = plain.split(/\r\n?|\n/),
		out: BlockSpec[] = [];
	let hit = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!,
			fence = line.match(/^```([\w-]*)\s*$/);
		if (fence) {
			hit = true;
			const code: string[] = [];
			while (++i < lines.length && !/^```\s*$/.test(lines[i]!)) code.push(lines[i]!);
			const text = code.join('\n');
			out.push({ type: 'code', data: codeData(fence), runs: text ? [{ text }] : [] });
			continue;
		}
		if (/^---+\s*$/.test(line)) {
			((hit = true), out.push({ type: 'divider' }));
			continue;
		}
		let type = defaultType,
			body = line,
			data: Record<string, unknown> | undefined;
		for (const [re, t, dataFn] of MD_LINES) {
			const m = line.match(re);
			if (m) {
				((type = t), (body = line.slice(m[0].length)), (data = dataFn?.(m)), (hit = true));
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

			const [rawOp] = tx.ops.length === 1 ? tx.ops : [],
				insOp =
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
				bId = rawOp?.op === 'split' ? rawOp.block : insOp?.block,
				ok =
					!!bId &&
					d.block(bId)?.type === defType &&
					(portsOf(editor).review as { canRetype?(id: string): boolean } | undefined)?.canRetype?.(
						bId
					) !== false,
				beforeText = bId ? d.textOf(bId) : '';
			const hit =
				(ok &&
					tryBlockRule(
						tx,
						rawOp as TextInsertOp | Extract<Op, { op: 'split' }>,
						beforeText,
						defType
					)) ||
				(insOp && tryInline(tx, insOp, beforeText, editor.atoms.has('equation')));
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
