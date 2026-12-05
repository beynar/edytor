/**
 * The marks of an insertion: ONE rule for
 * every path that inserts text — typing, soft break, IME commit, native
 * adoption, plain paste, programmatic `insertText`. Yjs v14 inserts
 * unformatted text unless every mark is named, so the editor always decides.
 *
 * explicit (the caller's own marks) → a replaced range's common marks →
 * pending marks (a caret fact, values kept) → the neighbour before, else
 * after → each mark record's edge policy, which reads the admitted
 * edge side and never the DOM.
 */
import type { Edytor } from '$lib/edytor.svelte.js';
import { selectedTextSpans } from '$lib/selection/visibility.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { Attempt } from '../attempt.js';
import { jsonEquals as same, type JSONText, type SerializableContent } from '$lib/utils/json.js';

/**
 * At a collapsed caret, whether the DOM point lay inside the mark
 * elements rendering the character before it. Admitted by the DOM-point
 * interpreter; `undefined` (no DOM point, no mark before) reads as inside.
 */
export type EdgeSide = 'inside' | 'outside';
/**
 * Whether a mark grows at its edges — always, never, or by the admitted
 * side (trailing edge). The document reads the same value for where a
 * concurrent insert at a mark's ends lands.
 */
export type { MarkEdge } from '$lib/crdt/text/marks.js';
export type Marks = Record<string, SerializableContent>;
/** Marks staged at a caret for the next insertion: the full set, values kept (`null` = off). */
export type PendingMarks = Record<string, SerializableContent | null>;

/** `marks` without its unset (`null` / `undefined`) entries. */
export const activeMarks = (marks?: PendingMarks | Record<string, unknown> | null): Marks =>
	Object.fromEntries(Object.entries(marks ?? {}).filter(([, value]) => value != null)) as Marks;

/** The marks every non-empty part carries with one value. */
const commonMarks = (parts: JSONText[]): Marks => {
	const [first, ...rest] = parts.filter((part) => part.text.length > 0);
	return Object.fromEntries(
		Object.entries(activeMarks(first?.marks)).filter(([mark, value]) =>
			rest.every((part) => same(part.marks?.[mark], value))
		)
	);
};

/** The side the selection admitted for a caret at `text`/`offset`, if it sits there. */
export const admittedSide = (text: Text, offset: number): EdgeSide | undefined => {
	const { selection } = text.edytor;
	const { startText, yStart } = selection.textRange();
	return selection.projection.isCollapsed && startText === text && yStart === offset
		? selection.edge
		: undefined;
};

export const marksForInsertion = (
	text: Text,
	offset: number,
	{
		replaced,
		side = admittedSide(text, offset),
		pending
	}: { replaced?: JSONText[]; side?: EdgeSide; pending?: PendingMarks } = {}
): Marks => {
	if (replaced) return commonMarks(replaced);
	if (pending) return activeMarks(pending);
	const at = (start: number) =>
		start >= 0 && start < text.length
			? activeMarks(text.getMarksAtRange(start, start + 1)[0]?.marks)
			: {};
	const before = at(offset - 1);
	const after = at(offset);
	const fromBefore = Object.keys(before).length > 0;
	const [base, other] = fromBefore ? [before, after] : [after, before];
	return Object.fromEntries(
		Object.entries(base).filter(([mark, value]) => {
			const edge = text.edytor.marks.get(mark)?.edge ?? 'inclusive';
			if (edge === 'inclusive' || same(other[mark], value)) return true;
			// At an edge: an exclusive mark stops; a side-dependent one grows at
			// its leading edge and at its trailing edge only from inside.
			return edge === 'side-dependent' && (!fromBefore || side !== 'outside');
		})
	);
};

/**
 * The marks of text inserted at an attempt's selection, read before it
 * is replaced: typing, a soft break, a plain paste, an IME's first preview.
 */
export const insertionMarks = (edytor: Edytor, snapshot: Attempt): Marks => {
	const { startText, yStart, isCollapsed } = snapshot;
	if (!startText || edytor.selection.selectedBlocks.size > 0) return {};
	const texts = snapshot.texts.length ? snapshot.texts : [startText];
	const replaced = selectedTextSpans(edytor, { ...snapshot, texts }, { replace: true }).flatMap(
		({ text, start, end }) => text.getMarksAtRange(start, end)
	);
	return marksForInsertion(startText, yStart, {
		replaced: isCollapsed ? undefined : replaced,
		side: snapshot.edge,
		pending: edytor.selection.pending
	});
};

/**
 * The marks of text a view inserts at offset `offset` of block `id` with
 * none named (`edytor.insertText(id, offset, text)`): the caret's pending
 * marks when it sits there, else the neighbours' (`marksForInsertion`).
 */
export const insertionMarksAt = (edytor: Edytor, id: string, offset: number): Marks => {
	const at = edytor.idToBlock.get(id)?.textAtOffset(offset);
	if (!at) return {};
	const { caret, pending } = edytor.selection;
	const here = caret?.block.id === id && caret.offset === offset;
	return marksForInsertion(at.text, at.offset, { pending: here ? pending : undefined });
};
