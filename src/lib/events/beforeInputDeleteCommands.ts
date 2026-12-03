import type { Edytor } from '$lib/edytor.svelte.js';
import { Text } from '$lib/text/text.svelte.js';
import type { Block } from '$lib/block/block.svelte.js';
import { InlineBlock } from '$lib/block/inlineBlock.svelte.js';
import { deleteSelectedBlocks, deleteSelectedRange } from '$lib/selection/replaceSelection.js';
import { shown, viewOf } from '$lib/selection/visibility.js';
import { blockSelection } from '$lib/session/selection.js';
import { INTENTS, caretAt, type Attempt } from '$lib/session/attempt.js';
import { lineBoundary } from '$lib/session/navigation.js';
import {
	getNextGraphemeEnd,
	getNextWordEndOffset,
	getPreviousGraphemeStart,
	getPreviousWordStartOffset
} from '$lib/text/wordBoundary.js';

/**
 * Merge `from` into a collapsed toggle's header `into`, as the key's merge:
 * one plan that deletes the seam from the header's end to `from`'s start,
 * the hidden body outside it (`del.range.hidden-body`). `from`'s children
 * take its slot, still displayed, and its content joins the header; a veto
 * refuses all of it. Nothing when the document refuses the merge (an island).
 */
const mergeIntoHeader = (edytor: Edytor, from: Block, into: Block, backward: boolean) => {
	const { facade, dispatcher } = edytor;
	const [end, start] = [into.lastText, from.firstText];
	if (!end || !start || !('writes' in facade.prepare.mergeBlocks(from.id, into.id))) return;
	const seam = () =>
		facade.prepare.replaceRange(
			{ block: into.id, offset: end.segStart + end.length },
			{ block: from.id, offset: start.segStart },
			viewOf(edytor)
		);
	dispatcher.plan(
		backward ? 'mergeBackward' : 'mergeForward',
		[backward ? from.id : into.id],
		seam,
		backward ? from : into
	);
};

/**
 * Delete at the caret's text edge, one character inside it: the inline
 * atom beside the edge, else the character, the caret staying at its side.
 */
export const deleteInText = (
	edytor: Edytor,
	text: Text,
	yStart: number,
	back: boolean,
	atEdge: boolean
) => {
	const { content } = text.parent;
	if (!atEdge) {
		const value = text.stringContent;
		const at = edytor.selection.textRange().yStart;
		const [start, end] = back
			? [getPreviousGraphemeStart(value, at), at]
			: [at, getNextGraphemeEnd(value, at)];
		if (end > start) edytor.deleteText(text.parent.id, text.segStart + start, end - start);
		return edytor.selection.selectText(text, back ? start : yStart);
	}
	const idx = content.indexOf(text) + (back ? -1 : 1);
	const before = back ? content.at(idx - 1) : text;
	const offset = back && before instanceof Text ? before.length : yStart;
	const atom = content.at(idx);
	if (atom instanceof InlineBlock) edytor.removeInline(text.parent.id, atom.id);
	if (before instanceof Text) edytor.selection.selectText(before, offset);
};

const deleteContentForward = (edytor: Edytor, snapshot: Attempt) => {
	const { startText, yStart } = snapshot;
	if (!startText) return;
	const cur = startText.parent;
	const keep =
		edytor.composition.covers(startText, yStart) ||
		(snapshot.projection.isAtEndOfBlock && cur.definition.void);
	if (keep || !snapshot.projection.isAtEndOfBlock)
		return keep
			? edytor.selection.selectText(startText, yStart)
			: deleteInText(edytor, startText, yStart, false, snapshot.projection.isAtEndOfText);
	const next = shown(cur, 'blockAfter');
	if (next?.definition.void) return edytor.selection.select(blockSelection([next.id]));
	if (next === cur.closestNextBlock) edytor.mergeForward(cur.id);
	else if (next) {
		let line = next;
		while (line.isContainer && line.children[0]) line = line.children[0];
		mergeIntoHeader(edytor, line, cur, false);
	}
	caretAt(edytor, startText, yStart);
};

const deleteContentBackward = (edytor: Edytor, snapshot: Attempt) => {
	const { startText, yStart } = snapshot;
	const block = startText?.parent;
	if (!block) return;
	if (!snapshot.projection.isAtStartOfBlock)
		return deleteInText(edytor, startText, yStart, true, snapshot.projection.isAtStartOfText);
	const { facade, root } = edytor;
	const parent = block.parent;
	const type = parent && edytor.defaultChild(parent);
	if (
		block.convertible &&
		type &&
		block.type !== type &&
		edytor.kinds.some((r) => r.value.type === block.type)
	) {
		edytor.setBlock(block.id, { type, data: {} });
		return caretAt(edytor, block.firstText, 0);
	}
	const at = facade.positionOf(block.id);
	if (facade.isTableCell(block.id) || (block.isEmpty && at?.parent === null && at.index === 0))
		return edytor.selection.selectText(startText, 0);
	const island = edytor.idToBlock.get(edytor.selection.projection.islandRoot ?? '');
	const inCol = !!parent && !parent.isRoot && facade.isLayoutItem(parent.id);
	const last = !!at && at.index === facade.childrenIds(at.parent).length - 1;
	if (parent !== root && last && !island && !inCol) {
		if (edytor.unNestBlock(block.id).status === 'applied')
			edytor.selection.selectText(block.firstText, 0);
		return;
	}
	if (island && island.children.length === 1)
		return edytor.selection.select(blockSelection([island.id]));
	if (island && block.index === 0) return;
	const structure = (b: Block | null) =>
		inCol && block.index === 0 && !!b && (facade.isLayout(b.id) || facade.isLayoutItem(b.id));
	let prev = shown(block, 'blockBefore');
	let closest = block.closestPreviousBlock;
	while (structure(prev)) prev = shown(prev!, 'blockBefore');
	while (structure(closest)) closest = closest!.closestPreviousBlock;
	if (prev?.definition.void) return edytor.selection.select(blockSelection([prev.id]));
	const prevText = prev?.lastText;
	const offset = prevText?.length;
	if (prev === closest) edytor.mergeBackward(block.id);
	else if (prev) mergeIntoHeader(edytor, block, prev, true);
	if (offset !== undefined) caretAt(edytor, prevText, offset);
	else if (prev === parent) caretAt(edytor, block.firstText, 0);
};

export const runBeforeInputDeleteCommand = (edytor: Edytor, snapshot: Attempt) => {
	edytor.projector.deleted(snapshot);
	const { inputType, startText: text, yStart } = snapshot;
	const { dir, unit } = INTENTS[inputType] ?? {};
	const back = !unit || dir === 'back';
	if (edytor.selection.selectedBlocks.size && !/^delete(ByDrag|ByComposition)$/.test(inputType))
		return deleteSelectedBlocks(edytor);
	if (!snapshot.isCollapsed)
		return void ((back || text) && deleteSelectedRange(edytor, { selection: snapshot }));
	if (!unit || !text) return;
	const byChar = () =>
		back ? deleteContentBackward(edytor, snapshot) : deleteContentForward(edytor, snapshot);
	if (unit === 'char') return byChar();
	const block = text.parent;
	const cur = text.segStart + yStart;
	const to =
		unit === 'word'
			? text.segStart +
				(back ? getPreviousWordStartOffset : getNextWordEndOffset)(text.stringContent, yStart)
			: unit === 'line'
				? edytor.facade.displayLength(block.id)
				: lineBoundary(edytor, block.id, cur, back, unit === 'soft');
	const [from, end] = unit === 'line' ? [0, to] : back ? [to, cur] : [cur, to];
	if (unit !== 'line' && from === end) return byChar();
	edytor.deleteText(block.id, from, end - from);
	edytor.selection.selectAt({ block: block.id, offset: from });
};
