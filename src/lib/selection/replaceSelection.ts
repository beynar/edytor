import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { OpResult } from '$lib/crdt/edytor-doc.js';
import { id, vetoable } from '$lib/utils.js';
import { blockSelection, noSelection, pointOf } from '$lib/session/selection.js';
import { hidden, selectedMembers, shown } from './visibility.js';

export type SelectionInsertionTarget = { text: Text; offset: number };
export type RangeEndpoints = { startText: Text | null; endText: Text | null; yStart: number; yEnd: number };
export type SelectionReplacementState = RangeEndpoints & { isCollapsed: boolean };

export const caretLeft = (edytor: Edytor, result: OpResult): SelectionInsertionTarget | null => {
	const { startText, yStart } = edytor.selection.textRange();
	return result.status !== 'refused' && startText ? { text: startText, offset: yStart } : null;
};

export const getSelectedBlocksInDocumentOrder = (edytor: Edytor) =>
	[...edytor.selection.selectedBlocks].sort(edytor.compareBlocks);

export const getSelectionBlocks = (edytor: Edytor): Block[] => {
	const { selectedBlocks, projection } = edytor.selection;
	if (selectedBlocks.size) return selectedMembers(edytor);
	const { startText, endText } = edytor.selection.textRange(projection);
	const [start, end] = [startText?.parent, endText?.parent];
	if (projection.isCollapsed) return start ? [start] : [];
	return projection.blocks.flatMap((bid) => {
		const b = edytor.idToBlock.get(bid);
		return b && !hidden(b) && !(b.isContainer && (start?.isChildOf(b) || end?.isChildOf(b))) ? [b] : [];
	});
};

export const shownSelectionBlocks = (edytor: Edytor): Block[] =>
	getSelectionBlocks(edytor).filter((b) => !hidden(b));

export const flipToggles = (blocks: readonly Block[]) => {
	for (const { node } of blocks)
		if (node?.tagName === 'DETAILS') (node as HTMLDetailsElement).open = !(node as HTMLDetailsElement).open;
};

export const liftLayouts = (blocks: Iterable<Block>): Block[] => {
	const all = new Set(blocks);
	for (let changed = true; changed; ) {
		changed = false;
		const layouts = new Set<Block>();
		for (const b of all)
			for (let at = b.parent; at && !at.isRoot; at = at.parent)
				if (at.edytor.facade.isLayoutItem(at.id) && at.parent) layouts.add(at.parent);
		for (const l of layouts) {
			if (all.has(l)) continue;
			const items = l.children;
			if (!items.length || !items.every((it) => it.children.length > 0 && it.children.every((b) => all.has(b))))
				continue;
			for (const b of [...all]) if (b.isChildOf(l)) all.delete(b);
			all.add(l);
			changed = true;
		}
	}
	return [...all];
};

export const acrossColumns = (anchor: Block, focus: Block): Block[] | null => {
	const { edytor } = anchor;
	const { facade } = edytor;
	const cols = (b: Block) => {
		const s = new Set<string>();
		for (let at = b.parent; at && !at.isRoot; at = at.parent)
			if (facade.isLayoutItem(at.id)) s.add(at.id);
		return s;
	};
	const [from, to] = [cols(anchor), cols(focus)];
	if (from.size === to.size && [...from].every((i) => to.has(i))) return null;
	const [first, last] = edytor.compareBlocks(anchor, focus) <= 0 ? [anchor, focus] : [focus, anchor];
	const out: Block[] = [];
	for (let at: Block | null = first; at && edytor.compareBlocks(at, last) <= 0; at = shown(at, 'blockAfter'))
		if (!facade.isLayout(at.id) && !facade.isLayoutItem(at.id)) out.push(at);
	return out;
};

export const holdsBlocks = (selected: Iterable<Block>, blocks: readonly Block[]) => {
	const as = [...selected];
	const held = new Set([...as, ...liftLayouts(as)]);
	return blocks.every((b) => held.has(b));
};

export const outermost = (blocks: Iterable<Block>): Block[] => {
	const all = new Set(liftLayouts(blocks));
	return [...all].filter((b) => {
		for (let p = b.parent; p; p = p.parent) if (all.has(p)) return false;
		return true;
	});
};

export const movable = (blocks: Iterable<Block>): Block[] => {
	const out = new Set<Block>();
	for (let at of blocks) {
		while (at && !at.isRoot && !at.movable) at = at.parent!;
		if (at && !at.isRoot) out.add(at);
	}
	return [...out];
};

export const selectMoved = (edytor: Edytor, moved: Block[], before: Iterable<Block>) => {
	const held = [...before];
	const kept = held.filter((b) => moved.some((r) => b.isChildOf(r)));
	const lifted = new Set(liftLayouts(kept));
	const roots = moved.filter((b) => !lifted.has(b) || held.includes(b));
	edytor.selection.select(blockSelection([...roots, ...kept].map((b) => b.id)));
};

export const reveal = (block: Block) => {
	for (let p = block.parent; p; p = p.parent)
		if (p.node?.tagName === 'DETAILS') (p.node as HTMLDetailsElement).open = true;
};

const deleteRange = (
	edytor: Edytor,
	replace: boolean,
	sel?: RangeEndpoints
): SelectionInsertionTarget | null => {
	const { startText, endText, yStart, yEnd } = sel ?? edytor.selection.textRange();
	if (!startText || !endText) return null;
	const [from, to] = [pointOf(startText, yStart), pointOf(endText, yEnd)];
	const res = replace ? edytor.replaceRange(from, to) : edytor.deleteRange(from, to);
	return res.status === 'refused'
		? res.reason === 'view'
			? null
			: { text: startText, offset: yStart }
		: caretLeft(edytor, res);
};

export const replaceSelectionWithCollapsedTarget = (
	edytor: Edytor,
	range?: SelectionReplacementState
): SelectionInsertionTarget | null => {
	const { startText, yStart } = range ?? edytor.selection.textRange();
	return !startText || (range ?? edytor.selection.projection).isCollapsed
		? startText && { text: startText, offset: yStart }
		: deleteRange(edytor, true, range);
};

export const shownText = (block: Block, edge: 'first' | 'last', whole = false): Text | undefined => {
	if (hidden(block)) return undefined;
	const own = edge === 'first' ? block.firstText : block.lastText;
	if (own && (edge === 'first' || !whole)) return own;
	for (const c of edge === 'first' ? block.children : block.children.toReversed()) {
		const t = shownText(c, edge, true);
		if (t) return t;
	}
	return own;
};

export const selectedBlocksLine = (edytor: Edytor): Text | undefined =>
	getSelectedBlocksInDocumentOrder(edytor)
		.map((b) => shownText(b, 'last'))
		.find(Boolean);

export const caretBeside = (
	block: Block,
	step: 'blockBefore' | 'blockAfter',
	removed?: ReadonlySet<Block>
): SelectionInsertionTarget | null => {
	for (let next = shown(block, step, { removed }); next; next = shown(next, step, { removed })) {
		const text = step === 'blockBefore' ? next.lastText : next.firstText;
		if (text) return { text, offset: step === 'blockBefore' ? text.length : 0 };
	}
	return null;
};

export const selectedBlocksExit = (edytor: Edytor): SelectionInsertionTarget | null => {
	const line = selectedBlocksLine(edytor);
	if (line) return { text: line, offset: line.length };
	const blocks = getSelectedBlocksInDocumentOrder(edytor);
	return blocks.length
		? (caretBeside(blocks.at(-1)!, 'blockAfter') ?? caretBeside(blocks[0]!, 'blockBefore'))
		: null;
};

export const caretAfterBlockDelete = (blocks: readonly Block[]): SelectionInsertionTarget | null => {
	const removed = new Set(blocks);
	const next = caretBeside(blocks[0]!, 'blockAfter', removed);
	let promoted = false;
	for (let up = next?.text.parent.parent; up && !promoted; up = up.parent) promoted = removed.has(up);
	return (
		(promoted ? next : null) ??
		caretBeside(blocks[0]!, 'blockBefore', removed) ??
		caretBeside(blocks.at(-1)!, 'blockAfter', removed)
	);
};

export const keepsSelectedBlocks = (edytor: Edytor, blocks: Block[]) => {
	const kept = edytor.dispatcher.intercept((p) =>
		vetoable((prevent) => p.onDeleteSelectedBlocks?.({ prevent, selectedBlocks: blocks }))
	);
	if (kept) edytor.dispatcher.record({ operation: 'deleteSelectedBlocks', status: 'refused' });
	return kept;
};

const beside = (from: Block, step: 'blockBefore' | 'blockAfter', blocks: readonly Block[]) => {
	const removed = new Set(blocks);
	const found: Block[] = [];
	for (let next = shown(from, step, { removed }); next; next = shown(next, step, { removed })) {
		found.push(next);
		if (!next.isContainer) break;
	}
	return found;
};

export const deleteSelectedBlocks = (
	edytor: Edytor,
	blocks: Block[] = selectedMembers(edytor)
): Text | null => {
	if (!blocks[0]?.parent || keepsSelectedBlocks(edytor, blocks)) return null;
	const what = edytor.announcer.what(outermost(blocks));
	const at = caretAfterBlockDelete(blocks);
	const besides = at
		? []
		: [...beside(blocks[0], 'blockBefore', blocks), ...beside(blocks.at(-1)!, 'blockAfter', blocks)];
	const deleted = edytor.dispatcher.caretIn(at?.text, at?.offset ?? 0, () =>
		edytor.deleteBlocks(blocks.map((b) => b.id))
	);
	if (deleted?.status !== 'applied') return null;
	edytor.announcer.deleted(what);
	if (at) return at.text;
	const virtual = edytor.facade.virtual();
	const text = virtual ? edytor.idToBlock.get(virtual)?.firstText : undefined;
	const survivor = besides.find((b) => b.isInTree);
	if (text) edytor.dispatcher.caretIn(text, 0);
	else if (survivor) edytor.selection.select(blockSelection([survivor.id]));
	return text ?? null;
};

export const deleteSelectedRange = (
	edytor: Edytor,
	payload: { selection?: RangeEndpoints } = {}
) => {
	const at = deleteRange(edytor, false, payload.selection);
	if (at) edytor.selection.selectText(at.text, at.offset);
};

export const replaceSelectionForInsertion = (edytor: Edytor, state?: SelectionReplacementState) => {
	if (!edytor.selection.selectedBlocks.size) return replaceSelectionWithCollapsedTarget(edytor, state);
	const selected = selectedMembers(edytor);
	const parent = selected[0]?.parent;
	if (!parent || keepsSelectedBlocks(edytor, selected)) return null;
	const at = caretLeft(
		edytor,
		edytor.insertFlow(
			{ replace: selected.map((b) => b.id) },
			{ lines: [{ id: id('b'), type: edytor.defaultChild(parent) }] }
		)
	);
	if (!at) return null;
	edytor.selection.select(noSelection);
	return at;
};
