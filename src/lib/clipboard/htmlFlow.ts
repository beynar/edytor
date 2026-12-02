import { colorsOfClasses } from '$lib/block/colors.js';
import type { Flow } from '$lib/crdt/flow.js';
import { isTextPart, type JSONContentPart } from '$lib/block/contentRange.js';
import {
	jsonBlockToSpec,
	jsonEquals,
	type JSONBlock,
	type SerializableContent
} from '$lib/utils/json.js';
import type { AtomForms, BlockForms, MarkForms } from './serializeClipboardFragment.js';

/** What HTML import reads: the kind, mark and atom records, and the document's default child. */
export type ImportKinds = {
	readonly blocks: ReadonlyMap<string, BlockForms>;
	readonly marks: ReadonlyMap<string, MarkForms>;
	readonly inlineBlocks?: ReadonlyMap<string, AtomForms>;
	readonly document: { defaultChild: (parent: string | null) => string };
};

/** A `DOMParser` constructor: the browser's, or a server's (`linkedom`, `jsdom`, `happy-dom`). */
export type HtmlParser = new () => {
	parseFromString(html: string, type: 'text/html'): { body: Node | null };
};

/** Element and text nodes by their type, not their realm: a server parser's nodes are not this global's. */
const isElement = (node: Node | null | undefined): node is HTMLElement => node?.nodeType === 1;
type Values = Record<string, SerializableContent>;
type Line = { type?: string; data?: Values; content: JSONContentPart[]; children?: Line[] };
/** A kind claiming an element; `lines`: a container whose default child takes each text line. */
type Claim = { type: string; kind: BlockForms; data: Values; lines?: string };
/**
 * Where inline content goes: the line being read, and how a void kind's
 * element met inside it (an `<img>`, at any depth of inline markup) ends it
 * (`flow.html.void`).
 */
type Cursor = { line: () => Line; apart: (element: HTMLElement, claim: Claim) => void };

/** Never content: their text is code, metadata or form state. */
const SKIP =
	/^(script|style|template|noscript|svg|math|iframe|object|embed|canvas|video|audio|img|input|button|select|textarea|head|title|meta|link|base)$/;
/** HTML's block-level elements: they start a line (a kind's tag does too). */
const BLOCK =
	/^(address|article|aside|blockquote|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)$/;
/** An alt made of emoji only (with their joiners, variation selectors and skin tones). */
const EMOJI_ALT =
	/^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\s]|\u200d|\ufe0f|\u20e3|\p{Emoji_Modifier})+$/u;
/** Tags that carry no meaning of their own: a kind rendering one is not found by it. */
const GENERIC = /^(div|span)$/;

const sizeOf = (img: HTMLElement, side: 'width' | 'height') => {
	const m = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/.exec(
		img.getAttribute(side) ?? img.style.getPropertyValue(side)
	);
	return m ? Number(m[1]) : undefined;
};
/**
 * An inline glyph image (`flow.html.glyph`): an emoji drawn as an image (an
 * emoji-only alt, an `emoji` class or `data-emoji`, as X, Gmail, Slack and
 * WordPress write them), or an image no larger than a glyph (an icon, an
 * email's tracking pixel). It is text, its `alt`, never a block.
 */
const isGlyph = (node: Node): boolean => {
	if (!isElement(node) || node.localName !== 'img') return false;
	const alt = node.getAttribute('alt')?.trim() ?? '';
	if (
		(alt &&
			EMOJI_ALT.test(alt) &&
			/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(alt)) ||
		/emoji/i.test(node.className) ||
		node.hasAttribute('data-emoji')
	)
		return true;
	const sides = [sizeOf(node, 'width'), sizeOf(node, 'height')].filter((n) => n !== undefined);
	return sides.length > 0 && sides.every((n) => n <= 32);
};

/**
 * The tag a kind writes for `data`: its export form's first tag, else its
 * element's, else its content element's. A generic one (`div`, `span`) is
 * none: an export form written as one (a callout's `<div data-edytor-callout>`)
 * is found by its `parse` hook only.
 */
export const tagOf = (type: string, kind: BlockForms, data: Values) => {
	const { html, element, contentElement } = kind;
	if (typeof html === 'string') return html;
	if (html) {
		try {
			const tag = /^<([a-z][\w-]*)/i.exec(html({ type, data }, '', ''))?.[1]?.toLowerCase();
			return tag && !GENERIC.test(tag) ? tag : undefined;
		} catch {
			return undefined;
		}
	}
	for (const d of [element, contentElement]) {
		const f = typeof d === 'function' ? d(data) : d;
		const tag = typeof f === 'string' ? f : f?.tag;
		if (tag && !GENERIC.test(tag)) return tag;
	}
	return undefined;
};

/**
 * External HTML as lines (JSON blocks; a line without a `type` is its
 * parent's default child): `parser` parses (inert: no script
 * runs, nothing loads), and the tag tables are the records inverted — a
 * catalogue kind's tag per preset (a content-less container takes its
 * default child's tag, one child per text line), a value-less mark's
 * `tag`, and each record's `parse` hook first (aliases, sanitized values).
 * A void kind with a `parse` hook (an image, an embed, a video) is found
 * by its hook only, and a void takes only its `figcaption`'s text; an
 * `iframe`, `video` or `audio` no hook claims carries nothing. An atom
 * kind's `parse` hook claims inline elements (an equation's `<math>`): the
 * atom, never its text. Unknown
 * elements degrade to text runs; whitespace collapses as HTML renders it. `null` when the HTML carries nothing (`flow.shape`).
 */
export const linesOfHtml = (
	kinds: ImportKinds,
	html: string | undefined,
	parser: HtmlParser | undefined = globalThis.DOMParser
): JSONBlock[] | null => {
	if (!html || html.length > 8 * 1024 * 1024 || !parser) return null;
	const { blocks, marks } = kinds;
	const atoms = kinds.inlineBlocks;
	const byTag = new Map<string, Claim>();
	for (const [type, kind] of blocks) {
		if (!kind.presets?.length || (kind.void && kind.parse)) continue;
		for (const { data = {} } of kind.presets) {
			const tag = tagOf(type, kind, data);
			if (tag && !byTag.has(tag)) byTag.set(tag, { type, kind, data });
		}
		const child = kind.rendersContent === false ? kind.defaultChild : undefined;
		const tag = child && blocks.has(child) ? tagOf(child, blocks.get(child)!, {}) : undefined;
		if (tag && !byTag.has(tag))
			byTag.set(tag, { type, kind, data: kind.presets[0]!.data ?? {}, lines: child });
	}
	const claims = new WeakMap<HTMLElement, Claim | null>();
	const kindOf = (el: HTMLElement): Claim | undefined => {
		const hit = claims.get(el);
		if (hit !== undefined) return hit ?? undefined;
		let res: Claim | undefined;
		if (!isGlyph(el)) {
			for (const [type, kind] of blocks) {
				const data = kind.parse?.(el);
				if (data) {
					res = { type, kind, data, lines: kind.lines ? kind.defaultChild : undefined };
					break;
				}
			}
			res ??= byTag.get(el.localName);
		}
		claims.set(el, res ?? null);
		return res;
	};
	const isBlock = (node: Node): node is HTMLElement =>
		isElement(node) && (BLOCK.test(node.localName) || kindOf(node) !== undefined);
	const text = (line: Line, value: string, m: Values, pre: boolean) => {
		const before = line.content.at(-1);
		const last = before && isTextPart(before) ? before : undefined;
		if (!pre) {
			value = value.replace(/[ \t\n\f\r]+/g, ' ');
			if (!before || /[ \n]$/.test(last?.text ?? '')) value = value.replace(/^ /, '');
		}
		value = value.replace(/\u00a0/g, ' ');
		if (!value) return;
		if (last && jsonEquals(last.marks ?? {}, m)) last.text += value;
		else line.content.push(Object.keys(m).length ? { text: value, marks: m } : { text: value });
	};
	const inline = (node: Node, at: Cursor, m: Values, pre: boolean) => {
		if (node.nodeType === 3) return text(at.line(), node.textContent ?? '', m, pre);
		if (!isElement(node)) return;
		if (isGlyph(node)) return text(at.line(), node.getAttribute('alt') ?? '', m, pre);
		const claim = kindOf(node);
		if (claim?.kind.void) return at.apart(node, claim);
		if (atoms)
			for (const [type, a] of atoms) {
				const data = a.parse?.(node);
				if (data) return void at.line().content.push({ type, data });
			}
		if (SKIP.test(node.localName)) return;
		if (node.localName === 'br') return text(at.line(), '\n', m, true);
		const inner = { ...m };
		for (const [name, mk] of marks) {
			const v =
				mk.parse?.(node) ?? (!mk.attributes && mk.tag === node.localName ? true : undefined);
			if (v != null && v !== false) inner[name] = v;
		}
		for (const child of node.childNodes) inline(child, at, inner, pre || node.localName === 'pre');
	};
	const end = (line: Line) => {
		const at = line.content.at(-1);
		if (at && isTextPart(at)) {
			at.text = at.text.replace(/ ?\n?$/, '');
			if (!at.text) line.content.pop();
		}
		return line;
	};
	const linesOf = (parent: Node, type: string | undefined): Line[] => {
		const lines: Line[] = [];
		let run: Line | null = null;
		const flush = () => {
			if (run && end(run).content.length) lines.push(run);
			run = null;
		};
		const at: Cursor = {
			line: () => (run ??= { type, content: [] }),
			apart: (el, c) => {
				flush();
				lines.push(...blockOf(el, type, c));
			}
		};
		for (const node of parent.childNodes)
			if (!isBlock(node)) inline(node, at, {}, false);
			else {
				flush();
				lines.push(...blockOf(node, type));
			}
		flush();
		return lines;
	};
	const blockOf = (el: HTMLElement, type: string | undefined, claim = kindOf(el)): Line[] => {
		if (claim?.lines) {
			const children = (el.textContent ?? '')
				.replace(/\r\n?/g, '\n')
				.replace(/\n$/, '')
				.split('\n')
				.map((row) => ({ type: claim.lines, content: row ? [{ text: row }] : [] }));
			return [{ type: claim.type, data: claim.data, content: [], children }];
		}
		if (claim?.kind.void) {
			const line: Line = { type: claim.type, data: claim.data, content: [] };
			const caption = [...el.children].find((c) => c.localName === 'figcaption');
			const at: Cursor = { line: () => line, apart: () => {} };
			for (const node of caption?.childNodes ?? []) inline(node, at, {}, false);
			return [end(line)];
		}
		if (claim?.kind.rendersContent === false) {
			const children = linesOf(el, kinds.document.defaultChild(claim.type));
			return [
				{ type: claim.type, data: claim.data, content: [], ...(children.length && { children }) }
			];
		}
		const wraps = (e: HTMLElement) => [...e.children].some(isBlock);
		if (!claim && wraps(el)) return linesOf(el, type);
		const colors = colorsOfClasses(el);
		const data = Object.keys(colors).length ? { ...claim?.data, ...colors } : claim?.data;
		const line: Line = { type: claim?.type ?? type, data, content: [] };
		const childType = claim ? kinds.document.defaultChild(claim.type) : type;
		const pre = el.localName === 'pre';
		const parts: Line[] = [line];
		const texts = new Set([line]);
		let current = line;
		const at: Cursor = {
			line: () => current,
			apart: (inner, c) => {
				if (claim?.kind.void) return;
				parts.push(...blockOf(inner, type, c));
				parts.push((current = { type: line.type, data: line.data, content: [] }));
				texts.add(current);
			}
		};
		let led = false;
		for (const node of el.childNodes) {
			const nc = isElement(node) ? kindOf(node) : undefined;
			if (nc?.kind.void) at.apart(node as HTMLElement, nc);
			else if (!isBlock(node)) inline(node, at, {}, pre);
			else if (
				!led &&
				!current.content.length &&
				!current.children?.length &&
				!nc &&
				!wraps(node)
			) {
				led = true;
				for (const child of node.childNodes) inline(child, at, {}, pre);
			} else (current.children ??= []).push(...blockOf(node, childType, nc));
		}
		for (const p of texts) if (!p.children?.length) delete p.children;
		return parts.length === 1
			? [end(line)]
			: parts.filter((p) => !texts.has(p) || end(p).content.length > 0 || p.children !== undefined);
	};

	const body = new parser().parseFromString(html, 'text/html').body;
	if (!body) return null;
	const lines = linesOf(body, undefined);
	const carries = (l: Line): boolean =>
		l.content.length > 0 ||
		Boolean(l.children?.some(carries)) ||
		Boolean(l.type && blocks.get(l.type)?.void);
	return lines.some(carries) ? (lines as JSONBlock[]) : null;
};

/** External HTML as a flow (the paste's): {@link linesOfHtml}, with the browser's parser. */
export const flowOfHtml = (kinds: ImportKinds, html: string | undefined): Flow | null => {
	const lines = linesOfHtml(kinds, html);
	return lines ? { lines: lines.map((l) => jsonBlockToSpec(l, true)) } : null;
};
