import type { Edytor } from '$lib/edytor.svelte.js';
import { isRecord, type SerializableContent } from '$lib/utils/json.js';
import type { Prepared } from '$lib/crdt/edytor-doc.js';
import type { BlockSpec } from '$lib/crdt/index.js';
import type { Text } from '$lib/text/text.svelte.js';
import { holdsNothing, placing } from '$lib/kinds.js';
import { id } from '$lib/utils.js';
import { marksForInsertion } from '$lib/session/editing/text.js';
import type { Marks } from '$lib/session/selection.js';
import { selectedTextSpans, viewOf } from '$lib/selection/visibility.js';
import { sanitizeCssColorValue, sanitizeLinkHref } from '$lib/utils/sanitize.js';

export { sanitizeCssColorValue, sanitizeLinkHref };

export type RichTextMark =
	| 'bold'
	| 'italic'
	| 'underline'
	| 'code'
	| 'link'
	| 'strike'
	| 'superscript'
	| 'subscript'
	| 'color'
	| 'highlight';

export type RichTextLink = { href: string; target?: string };
export type LinkRun = { start: number; end: number; href: string };

export const pastedLink = (plain: string | undefined | null): string | null => {
	const text = plain?.trim();
	if (!text || /\s/.test(text)) return null;
	try {
		const url = new URL(text);
		return ((url.protocol === 'http:' || url.protocol === 'https:') && url.host) ||
			(url.protocol === 'mailto:' && url.pathname)
			? sanitizeLinkHref(text)
			: null;
	} catch {
		return null;
	}
};

export const typedLink = (before: string): { start: number; href: string } | null => {
	const word = /\S+$/.exec(before)?.[0];
	const url = word?.replace(/[.,;:!?]+$/, '');
	return url && pastedLink(url) === url ? { start: before.length - word!.length, href: url } : null;
};

export const linkAt = (text: Text, index: number): LinkRun | null => {
	if (index < 0) return null;
	let offset = 0;
	let cur = null as LinkRun | null;
	for (const { text: value, marks } of text.value) {
		const l = marks?.link;
		const href = isRecord(l) && typeof l.href === 'string' ? l.href : null;
		const end = offset + value.length;
		if (href && cur?.end === offset && cur.href === href) cur.end = end;
		else {
			if (cur && index >= cur.start && index < cur.end) return cur;
			cur = href ? { start: offset, end, href } : null;
		}
		offset = end;
	}
	return cur && index >= cur.start && index < cur.end ? cur : null;
};

export const openLink = (href: string, view: Window | null = globalThis.window ?? null) => {
	const safe = sanitizeLinkHref(href);
	if (safe) view?.open(safe, '_blank', 'noopener,noreferrer');
};

const markValue = (value: SerializableContent | null | undefined) =>
	value === undefined ? true : value;

export const richTextOperations = (edytor: Edytor) => {
	const selectsBlocks = () => edytor.selection.value.kind === 'blocks';
	const markText = (
		text: Text,
		start: number,
		end: number,
		mark: string,
		value: SerializableContent | null
	) => edytor.formatRange(text.parent.id, text.segStart + start, end - start, { [mark]: value });
	const stage = (next: (marks: Marks) => Marks): boolean => {
		const { selection, dispatcher } = edytor;
		const { startText, yStart } = selection.textRange();
		if (!selection.projection.isCollapsed) return false;
		if (startText && !selectsBlocks()) {
			dispatcher.run('format', () =>
				selection.stage(next(marksForInsertion(startText, yStart, { pending: selection.pending })))
			);
			selection.selectText(startText, yStart);
		}
		return true;
	};
	const format = (mark: string, value: SerializableContent | null | undefined, toggle = false) => {
		const { selection, dispatcher } = edytor;
		const { yStart, yEnd, startText, endText } = selection.textRange();
		const { isCollapsed, isReversed } = selection.projection;
		if (isCollapsed || !startText || !endText) return;
		const spans = selectedTextSpans(edytor).filter(({ start, end }) => end > start);
		const next =
			toggle &&
			spans.every(({ text, start, end }) =>
				text.getMarksAtRange(start, end).every(({ marks }) => marks && mark in marks)
			)
				? null
				: markValue(value);
		dispatcher.each('format', spans, ({ text, start, end }) =>
			markText(text, start, end, mark, next)
		);
		if (!selectsBlocks()) selection.selectText(startText, yStart, endText, yEnd, isReversed);
	};
	return {
		insertDividerAtSelection: () => {
			const { selection, dispatcher, facade } = edytor;
			const { startText, yStart } = selection.textRange();
			const block = startText?.parent;
			if (!block?.convertible || !block.parent || !selection.projection.isCollapsed) return null;
			const parent = block.parent.isRoot ? null : block.parent.id;
			const divider = { id: id('b'), type: 'divider', data: {}, content: [], children: [] };
			const paragraph = { id: id('b'), type: edytor.defaultChild(block.parent) };
			const slot = (after: number, specs: BlockSpec[]) =>
				facade.prepare.insertBlocks({ parent, index: block.index + after }, specs);
			const offset = startText!.segStart + yStart;
			const next = block.parent.children[block.index + 1];
			let caret: string | undefined = paragraph.id;
			let prepare: () => Prepared;
			const empty = holdsNothing(edytor, block);
			if (empty || !facade.fits(parent, 'divider'))
				prepare = () => placing(block, divider, !empty, paragraph.id);
			else if (offset === 0) ((caret = undefined), (prepare = () => slot(0, [divider])));
			else if (offset < facade.displayLength(block.id))
				prepare = () =>
					facade.prepare.insertFlow(
						{ block: block.id, offset },
						{ lines: [{ id: id('b'), content: [] }, divider, { ...paragraph, content: [] }] },
						viewOf(edytor)
					);
			else
				((caret = next?.id ?? paragraph.id),
					(prepare = () => slot(1, next ? [divider] : [divider, paragraph])));
			if (dispatcher.plan('insertDivider', {}, prepare, block).status !== 'applied') return null;
			dispatcher.caretIn(
				caret ? edytor.idToBlock.get(caret)?.firstText : startText,
				caret ? 0 : yStart
			);
			return block;
		},
		removeAllMarksAtRange: () => {
			const { selection, dispatcher } = edytor;
			if (selection.projection.isCollapsed) {
				const { yStart, startText } = selection.textRange();
				if (startText && !selectsBlocks())
					(selection.stage({}), selection.selectText(startText, yStart));
				return;
			}
			dispatcher.each('format', selectedTextSpans(edytor), ({ text, start, end }) => {
				if (end > start) edytor.clearMarks(text.parent.id, text.segStart + start, end - start);
			});
		},
		setLinkAtRange: (link: RichTextLink) => {
			const href = sanitizeLinkHref(link.href);
			if (href !== null) format('link', { href, ...(link.target && { target: link.target }) });
		},
		removeLinkAtRange: () => format('link', null),
		linkText: (text: Text, start: number, end: number, href: string) => {
			const safe = sanitizeLinkHref(href);
			if (safe !== null && end > start)
				edytor.dispatcher.run('autolink', () => markText(text, start, end, 'link', { href: safe }));
		},
		unlinkText: (text: Text, start: number, end: number) => {
			edytor.dispatcher.run('format', () => markText(text, start, end, 'link', null));
		},
		removeMarkAtRange: (mark: RichTextMark) => format(mark, null),
		setMarkValueAtRange: (mark: RichTextMark, value: SerializableContent) => {
			const safe = mark === 'color' || mark === 'highlight' ? sanitizeCssColorValue(value) : value;
			if (safe !== null && !stage((m) => ({ ...m, [mark]: safe }))) format(mark, safe);
		},
		setMarkAtRange: (mark: RichTextMark | (string & {}), value?: SerializableContent) => {
			if (
				!stage(({ [mark]: cur = null, ...rest }) =>
					cur !== null ? rest : { ...rest, [mark]: markValue(value) }
				)
			)
				format(mark, value, true);
		}
	};
};
