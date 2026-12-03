import { jsonBlockToSpec, type JSONBlock, type JSONText } from '../utils/json.js';
import type { Flow } from '../crdt/flow.js';

export type TextToBlocksOptions = { markdown?: boolean; type?: string };

const INLINE =
	/\*\*([^*]+)\*\*|`([^`]+)`|\*([^*\s][^*]*)\*|(?<!\w)_([^_\s][^_]*)_(?!\w)|\[([^\]]+)\]\(([^)\s]+)\)/g;
const RULE = /^(-{3,}|\*{3,}|_{3,})$/;

const runs = (text: string): JSONText[] => {
	const out: JSONText[] = [];
	let at = 0;
	for (const m of text.matchAll(INLINE)) {
		if (m.index > at) out.push({ text: text.slice(at, m.index) });
		const [, b, c, s, u, l, h] = m;
		out.push(
			b
				? { text: b, marks: { bold: true } }
				: c
					? { text: c, marks: { code: true } }
					: l
						? { text: l, marks: { link: { href: h! } } }
						: { text: (s ?? u)!, marks: { italic: true } }
		);
		at = m.index + m[0].length;
	}
	if (at < text.length || !out.length) out.push({ text: text.slice(at) });
	return out;
};

const LINES: [RegExp, (m: RegExpExecArray) => Omit<JSONBlock, 'content'> & { text: string }][] = [
	[
		/^(#{1,6})\s+(.*)$/,
		(m) => ({ type: 'heading', data: { level: `h${Math.min(3, m[1]!.length)}` }, text: m[2]! })
	],
	[
		/^(?:[-*+]\s+)?\[([ xX])\]\s+(.*)$/,
		(m) => ({ type: 'todo-item', data: { checked: m[1] !== ' ' }, text: m[2]! })
	],
	[/^[-*+]\s+(.*)$/, (m) => ({ type: 'bulleted-list-item', text: m[1]! })],
	[/^\d+[.)]\s+(.*)$/, (m) => ({ type: 'numbered-list-item', text: m[1]! })],
	[/^>\s?(.*)$/, (m) => ({ type: 'quote', text: m[1]! })]
];

export const lineKind = (line: string): (Omit<JSONBlock, 'content'> & { text: string }) | null => {
	for (const [re, fn] of LINES) {
		const m = re.exec(line);
		if (m) return fn(m);
	}
	return null;
};

export const hasBlockMarkdown = (text: string): boolean =>
	text.split(/\r?\n/).some((raw) => {
		const l = raw.trim();
		return l.startsWith('```') || RULE.test(l) || lineKind(l) !== null;
	});

export const textToBlocks = (
	text: string,
	{ markdown = true, type = 'paragraph' }: TextToBlocksOptions = {}
): JSONBlock[] => {
	if (!markdown)
		return text
			.split(/\r?\n[ \t]*(?:\r?\n[ \t]*)+/)
			.filter((p) => p.trim())
			.map((p) => ({ type, content: [{ text: p }] }));
	const out: JSONBlock[] = [];
	const levels: JSONBlock[] = [];
	let paragraph: string[] | null = null;
	let code: JSONBlock | null = null;
	const close = () => {
		if (paragraph) out.push({ type, content: runs(paragraph.join(' ')) });
		paragraph = null;
	};
	for (const raw of text.split(/\r?\n/)) {
		if (code) {
			if (/^\s*```/.test(raw)) code = null;
			else code.children!.push({ type: 'codeLine', content: [{ text: raw }] });
			continue;
		}
		const line = raw.trim();
		const indent = Math.floor(raw.replace(/\t/g, '  ').search(/\S|$/) / 2);
		const kind = line && lineKind(line);
		if (!kind) levels.length = 0;
		if (line.startsWith('```'))
			(close(), out.push((code = { type: 'code', content: [], children: [] })));
		else if (!line) close();
		else if (RULE.test(line)) (close(), out.push({ type: 'divider', content: [] }));
		else if (!kind) (paragraph ??= []).push(line);
		else {
			close();
			const { text: body, ...rest } = kind;
			const block: JSONBlock = { ...rest, content: runs(body) };
			const isItem = rest.type.endsWith('item');
			const depth = Math.min(indent, levels.length);
			const parent = isItem ? levels[depth - 1] : null;
			if (parent) (parent.children ??= []).push(block);
			else out.push(block);
			levels.length = parent ? depth : 0;
			if (isItem) levels.push(block);
		}
	}
	close();
	return out;
};

/**
 * A pasted `text/plain` as markdown (`paste.markdown`): `null` unless a line
 * holds block markdown (`hasBlockMarkdown`), else the blocks it reads as
 * (`textToBlocks`). A kind the view does not register is a paragraph of its
 * text, its children after it (a divider is dropped); without a paragraph
 * kind, nothing converts.
 */
export const flowOfMarkdown = (
	edytor: { blocks: ReadonlyMap<string, unknown> },
	text: string
): Flow | null => {
	if (!edytor.blocks.has('paragraph') || !hasBlockMarkdown(text)) return null;
	const known = (block: JSONBlock): JSONBlock[] => {
		const children = (block.children ?? []).flatMap(known);
		if (edytor.blocks.has(block.type))
			return [{ ...block, ...(block.children ? { children } : {}) }];
		const own: JSONBlock[] =
			block.type === 'divider' || (!block.content?.length && block.children?.length)
				? []
				: [{ type: 'paragraph', content: block.content ?? [] }];
		return [...own, ...children];
	};
	const blocks = textToBlocks(text).flatMap(known);
	return blocks.length ? { lines: blocks.map((block) => jsonBlockToSpec(block, true)) } : null;
};
