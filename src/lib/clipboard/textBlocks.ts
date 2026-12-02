import type { JSONBlock, JSONText } from '../utils/json.js';

export type TextToBlocksOptions = {
	/** Read markdown (default `true`); `false` keeps every character as text. */
	markdown?: boolean;
	/** The kind of a paragraph (default `paragraph`). */
	type?: string;
};

const INLINE =
	/\*\*([^*]+)\*\*|`([^`]+)`|\*([^*\s][^*]*)\*|(?<!\w)_([^_\s][^_]*)_(?!\w)|\[([^\]]+)\]\(([^)\s]+)\)/g;
/** A line that opens block markdown: a heading, a list or to-do item, a quote, a fence, a divider. */
const BLOCK_LINE = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|(?:-{3,}|\*{3,}|_{3,})\s*$)/;

/** Inline markdown as text runs. */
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

/** Whether `text` holds block markdown (one line of it is enough), as a paste reads it. */
export const hasBlockMarkdown = (text: string): boolean =>
	text.split(/\r?\n/).some((line) => BLOCK_LINE.test(line));

/**
 * One line's kind, data and text, or `null` for a paragraph line: the one
 * reading of a markdown line's block marker (`edytor/export`'s full reader
 * reads its lines with it too).
 */
export const lineKind = (line: string): (Omit<JSONBlock, 'content'> & { text: string }) | null => {
	let m: RegExpExecArray | null;
	if ((m = /^(#{1,6})\s+(.*)$/.exec(line)))
		return { type: 'heading', data: { level: `h${Math.min(3, m[1]!.length)}` }, text: m[2]! };
	if ((m = /^(?:[-*+]\s+)?\[([ xX])\]\s+(.*)$/.exec(line)))
		return { type: 'todo-item', data: { checked: m[1] !== ' ' }, text: m[2]! };
	if ((m = /^[-*+]\s+(.*)$/.exec(line))) return { type: 'bulleted-list-item', text: m[1]! };
	if ((m = /^\d+[.)]\s+(.*)$/.exec(line))) return { type: 'numbered-list-item', text: m[1]! };
	if ((m = /^>\s?(.*)$/.exec(line))) return { type: 'quote', text: m[1]! };
	return null;
};

/** `text` as blocks (see the module comment). */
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
		if (line.startsWith('```')) {
			close();
			out.push((code = { type: 'code', content: [], children: [] }));
		} else if (!line) close();
		else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
			close();
			out.push({ type: 'divider', content: [] });
		} else if (!kind) (paragraph ??= []).push(line);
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
