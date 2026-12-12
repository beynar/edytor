import { colorsOfClasses } from './colors.js';
import type { Flow } from '$lib/crdt/flow.js';
import { isTextPart, type JSONContentPart } from './contentRange.js';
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

const walkChildren = (node: Node | null | undefined, fn: (child: ChildNode) => void) => {
	for (let child = node?.firstChild; child; child = child.nextSibling) fn(child);
};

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
	const sides = (['width', 'height'] as const)
		.map((s) =>
			/^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/.exec(
				node.getAttribute(s) ?? (node.hasAttribute('style') ? node.style.getPropertyValue(s) : '')
			)
		)
		.filter(Boolean);
	return sides.length > 0 && sides.every((m) => +m![1]! <= 32);
};

export const tagOf = (
	type: string,
	{ html, element, contentElement }: BlockForms,
	data: Values
) => {
	if (typeof html === 'string') return html;
	if (html) {
		try {
			const tag = /^<([a-z][\w-]*)/i.exec(html({ type, data }, '', ''))?.[1]?.toLowerCase();
			return tag && !GENERIC.test(tag) ? tag : undefined;
		} catch {
			return;
		}
	}
	for (const d of [element, contentElement]) {
		const f = typeof d === 'function' ? d(data) : d;
		const tag = typeof f === 'string' ? f : f?.tag;
		if (tag && !GENERIC.test(tag)) return tag;
	}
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
	const blockParsers: [string, BlockForms][] = [];
	for (const [type, kind] of blocks) {
		if (kind.parse) blockParsers.push([type, kind]);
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
	const atomParsers: [string, AtomForms][] = [];
	if (atoms) for (const [type, a] of atoms) if (a.parse) atomParsers.push([type, a]);
	const claims = new WeakMap<HTMLElement, Claim | null>();
	const kindOf = (el: HTMLElement): Claim | undefined => {
		const hit = claims.get(el);
		if (hit !== undefined) return hit ?? undefined;
		let res: Claim | undefined;
		if (!isGlyph(el)) {
			for (const [type, kind] of blockParsers) {
				const data = kind.parse!(el);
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
	const wraps = (e: HTMLElement) => {
		for (let c = e.firstElementChild; c; c = c.nextElementSibling) if (isBlock(c)) return true;
		return false;
	};
	const text = (line: Line, value: string, m: Values | undefined, pre: boolean) => {
		const before = line.content.at(-1);
		const last = before && isTextPart(before) ? before : undefined;
		if (!pre) {
			value = value.replace(/[ \t\n\f\r]+/g, ' ');
			if (!before || /[ \n]$/.test(last?.text ?? '')) value = value.replace(/^ /, '');
		}
		value = value.replace(/\u00a0/g, ' ');
		if (!value) return;
		if (last && (m ? !!last.marks && jsonEquals(last.marks, m) : last.marks === undefined))
			last.text += value;
		else line.content.push(m ? { text: value, marks: m } : { text: value });
	};
	const inline = (node: Node, at: Cursor, m: Values | undefined, pre: boolean) => {
		if (node.nodeType === 3) return text(at.line(), node.textContent ?? '', m, pre);
		if (!isElement(node)) return;
		const tag = node.localName;
		if (tag === 'img' && isGlyph(node))
			return text(at.line(), node.getAttribute('alt') ?? '', m, pre);
		const claim = kindOf(node);
		if (claim?.kind.void) return at.apart(node, claim);
		for (const [type, a] of atomParsers) {
			const data = a.parse!(node);
			if (data) return void at.line().content.push({ type, data });
		}
		if (SKIP.test(tag)) return;
		if (tag === 'br') return text(at.line(), '\n', m, true);
		let inner = m;
		for (const [name, mk] of marks) {
			const v = mk.parse?.(node) ?? (!mk.attributes && mk.tag === tag ? true : undefined);
			if (v != null && v !== false) {
				if (!inner || inner === m) inner = { ...m };
				inner[name] = v;
			}
		}
		const childPre = pre || tag === 'pre';
		walkChildren(node, (child) => inline(child, at, inner, childPre));
	};
	const end = (line: Line) => {
		const at = line.content.at(-1);
		if (at && isTextPart(at)) {
			at.text = at.text.replace(/ ?\n?$/, '');
			if (!at.text) line.content.pop();
		}
		return line;
	};
	const collector = (make: () => Line, type: string | undefined, keepEmpty: boolean) => {
		const out: Line[] = [];
		let cur: Line | null = keepEmpty ? make() : null;
		let split = false;
		const flush = (keep = false) => {
			if (!cur) return;
			if (!cur.children?.length) delete cur.children;
			end(cur);
			if (keep || cur.content.length || cur.children) out.push(cur);
			cur = null;
		};
		const at: Cursor = {
			line: () => (cur ??= make()),
			apart: (el, c) => {
				split = true;
				flush();
				out.push(...blockOf(el, type, c));
			}
		};
		return { out, at, flush, done: () => (flush(keepEmpty && !split), out) };
	};
	const linesOf = (parent: Node, type: string | undefined): Line[] => {
		const c = collector(() => ({ type, content: [] }), type, false);
		walkChildren(parent, (node) => {
			if (!isBlock(node)) inline(node, c.at, undefined, false);
			else (c.flush(), c.out.push(...blockOf(node, type)));
		});
		return c.done();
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
			let caption: Element | null = null;
			for (let c = el.firstElementChild; c; c = c.nextElementSibling)
				if (c.localName === 'figcaption') {
					caption = c;
					break;
				}
			const at: Cursor = { line: () => line, apart: () => {} };
			walkChildren(caption, (node) => inline(node, at, undefined, false));
			return [end(line)];
		}
		if (claim?.kind.rendersContent === false) {
			const children = linesOf(el, kinds.document.defaultChild(claim.type));
			return [
				{ type: claim.type, data: claim.data, content: [], ...(children.length && { children }) }
			];
		}
		if (!claim && wraps(el)) return linesOf(el, type);
		let data = claim?.data;
		if (el.className) {
			const colors = colorsOfClasses(el);
			if (colors.color || colors.background) data = { ...data, ...colors };
		}
		const lineType = claim?.type ?? type;
		const childType = claim ? kinds.document.defaultChild(claim.type) : type;
		const pre = el.localName === 'pre';
		const c = collector(() => ({ type: lineType, data, content: [] }), type, true);
		const islandFlat = Boolean(claim?.kind.island && !claim.kind.lines);
		let led = false;
		let needNl = false;
		const emitInline = (n: Node, inPre: boolean) => {
			if (n.nodeType === 3 && !inPre && !n.nodeValue?.trim()) {
				if (!needNl) inline(n, c.at, undefined, inPre);
				return;
			}
			if (needNl) {
				const cur = c.at.line();
				if (cur.content.length) text(cur, '\n', undefined, true);
				needNl = false;
			}
			inline(n, c.at, undefined, inPre);
		};
		const flat = (n: Node, inPre: boolean) => {
			if (!isBlock(n)) return emitInline(n, inPre);
			if (c.at.line().content.length) needNl = true;
			const nextPre = inPre || (isElement(n) && n.localName === 'pre');
			walkChildren(n, (child) => flat(child, nextPre));
			if (c.at.line().content.length) needNl = true;
		};
		walkChildren(el, (node) => {
			const nc = isElement(node) ? kindOf(node) : undefined;
			if (nc?.kind.void) c.at.apart(node as HTMLElement, nc);
			else if (!isBlock(node))
				islandFlat ? emitInline(node, pre) : inline(node, c.at, undefined, pre);
			else {
				const cur = c.at.line();
				if (islandFlat) ((led = true), flat(node, pre));
				else if (!led && !cur.content.length && !cur.children?.length && !nc && !wraps(node)) {
					led = true;
					walkChildren(node, (child) => inline(child, c.at, undefined, pre));
				} else (cur.children ??= []).push(...blockOf(node, childType, nc));
			}
		});
		return c.done();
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
