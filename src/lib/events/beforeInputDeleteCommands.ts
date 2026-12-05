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

const boundaryOf = (value: string, at: number, unit: 'char' | 'word', back: boolean) =>
	(unit === 'word'
		? back
			? getPreviousWordStartOffset
			: getNextWordEndOffset
		: back
			? getPreviousGraphemeStart
			: getNextGraphemeEnd)(value, at);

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
		const at = edytor.selection.textRange().yStart;
		const to = boundaryOf(text.stringContent, at, 'char', back);
		const [start, end] = back ? [to, at] : [at, to];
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

const deleteEdge = (edytor: Edytor, snapshot: Attempt, back: boolean) => {
	const { startText, yStart, projection } = snapshot;
	const block = startText?.parent;
	if (!block) return;
	if (
		!back &&
		(edytor.composition.covers(startText, yStart) ||
			(projection.isAtEndOfBlock && block.definition.void))
	)
		return edytor.selection.selectText(startText, yStart);
	if (!(back ? projection.isAtStartOfBlock : projection.isAtEndOfBlock))
		return deleteInText(
			edytor,
			startText,
			yStart,
			back,
			back ? projection.isAtStartOfText : projection.isAtEndOfText
		);
	const { facade, root, selection } = edytor;
	const parent = block.parent;
	let skipLayout = false;
	if (back) {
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
			return selection.selectText(startText, 0);
		const island = edytor.idToBlock.get(selection.projection.islandRoot ?? '');
		const inCol = !!parent && !parent.isRoot && facade.isLayoutItem(parent.id);
		const last = !!at && at.index === facade.childrenIds(at.parent).length - 1;
		if (parent !== root && last && !island && !inCol) {
			if (edytor.unNestBlock(block.id).status === 'applied')
				selection.selectText(block.firstText, 0);
			return;
		}
		if (island && island.children.length === 1)
			return selection.select(blockSelection([island.id]));
		if (island && block.index === 0) return;
		skipLayout = inCol && block.index === 0;
	}
	const neighbor = shown(block, back ? 'blockBefore' : 'blockAfter', { skipLayout });
	let closest = back ? block.closestPreviousBlock : block.closestNextBlock;
	if (skipLayout)
		while (closest && (facade.isLayout(closest.id) || facade.isLayoutItem(closest.id)))
			closest = closest.closestPreviousBlock;
	if (neighbor?.definition.void) return selection.select(blockSelection([neighbor.id]));
	const caretText = back ? neighbor?.lastText : startText;
	const caretOffset = back ? caretText?.length : yStart;
	if (neighbor === closest) edytor[back ? 'mergeBackward' : 'mergeForward'](block.id);
	else if (neighbor) {
		let from = back ? block : neighbor;
		if (!back) while (from.isContainer && from.children[0]) from = from.children[0];
		mergeIntoHeader(edytor, from, back ? neighbor : block, back);
	}
	if (caretOffset !== undefined) caretAt(edytor, caretText, caretOffset);
	else if (back && neighbor === parent) caretAt(edytor, block.firstText, 0);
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
	if (unit === 'char') return deleteEdge(edytor, snapshot, back);
	const block = text.parent;
	const cur = text.segStart + yStart;
	const to =
		unit === 'word'
			? text.segStart + boundaryOf(text.stringContent, yStart, 'word', back)
			: unit === 'line'
				? edytor.facade.displayLength(block.id)
				: lineBoundary(edytor, block.id, cur, back, unit === 'soft');
	const [from, end] = unit === 'line' ? [0, to] : back ? [to, cur] : [cur, to];
	if (unit !== 'line' && from === end) return deleteEdge(edytor, snapshot, back);
	edytor.deleteText(block.id, from, end - from);
	edytor.selection.selectAt({ block: block.id, offset: from });
};
