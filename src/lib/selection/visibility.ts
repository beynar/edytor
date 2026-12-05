import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { TextRange } from './selection.svelte.js';
import { Text } from '$lib/text/text.svelte.js';
import { getOr } from '$lib/utils.js';

/** Content hidden by view state: a collapsed toggle's body, a `hidden` subtree. */
export const HIDDEN = '[hidden], details:not([open]) > :not(summary)';

/**
 * Whether `block` sits in a collapsed toggle's body or a `hidden` subtree.
 * With `removed`, whether it stays hidden once those blocks are deleted: a
 * deleted closed toggle's children take its place, shown.
 */
export const hidden = (block: Block, removed?: ReadonlySet<Block>): boolean => {
	const hider = block.node?.closest(HIDDEN);
	if (!hider || !removed?.size) return !!hider;
	const cause = hider.matches('[hidden]') ? hider : hider.parentElement!;
	let owner: Block | undefined = block;
	while (owner && !owner.node?.contains(cause)) owner = owner.parent;
	return !owner || !removed.has(owner) || hidden(owner, removed);
};

/**
 * The nearest block before or after `block` in document order that is not
 * hidden: before the block after a collapsed toggle comes its header; after
 * its header, the block after it. `removed` blocks are skipped, and read as
 * gone (see {@link hidden}).
 */
export const shown = (
	block: Block,
	step: 'blockBefore' | 'blockAfter',
	{
		sealed,
		removed,
		skipLayout
	}: { sealed?: boolean; removed?: ReadonlySet<Block>; skipLayout?: boolean } = {}
) => {
	const { facade } = block.edytor;
	const policy = sealed ? { sealed } : undefined;
	let next = block.edytor[step](block, policy);
	while (
		next &&
		(removed?.has(next) ||
			hidden(next, removed) ||
			(skipLayout && (facade.isLayout(next.id) || facade.isLayoutItem(next.id))))
	)
		next = block.edytor[step](next, policy);
	return next;
};

/**
 * Whether `block` is a container's header whose body shows (`body.enter`):
 * it has children, it is an open `<details>` (a toggle), or its kind's body
 * shows even empty (`body`: a callout). Enter at its end opens a first
 * child and a paste there leads its body (`flow.header`); a closed
 * `<details>` never, whatever its kind.
 */
export const bodyShows = (block: Block): boolean => {
	const { container, body } = block.definition;
	const open = (block.node as HTMLDetailsElement | undefined)?.open;
	return Boolean(container && open !== false && (block.hasChildren || open === true || body));
};

/**
 * What the view knows that the document does not, for the document's range
 * and flow ops: what it hides (`del.range.hidden-body`: a closed toggle's
 * body is not in a range, and a split of its header leaves it there,
 * `flow.split`; with `removed`, whether a block stays hidden once those
 * blocks go), a list's flat item kind (`itemKind`: a pasted numbered
 * item landing in an `ordered-list` is its item), and a container's
 * header whose body shows (`header`: a paste at its end leads its body, as
 * Enter opens a first child), or `'closed'` for any closed `<details>`.
 */
export const viewOf = (edytor: Edytor) => {
	const cache = new WeakMap<ReadonlySet<string>, Set<Block>>();
	const ofIds = (ids: ReadonlySet<string>) =>
		getOr(cache, ids, () => new Set([...ids].flatMap((id) => edytor.idToBlock.get(id) ?? [])));
	return {
		hidden: (id: string, removed?: ReadonlySet<string>) => {
			const b = edytor.idToBlock.get(id);
			return !!b && hidden(b, removed && ofIds(removed));
		},
		itemKind: (parent: string) => edytor.idToBlock.get(parent)?.definition.itemKind,
		header: (id: string) => {
			const b = edytor.idToBlock.get(id);
			if ((b?.node as HTMLDetailsElement | undefined)?.open === false) return 'closed' as const;
			return !!b && bodyShows(b);
		}
	};
};

/**
 * The blocks a block selection (or `blocks`) acts on, in document order:
 * its members, a selected block that shows only its children (a list its
 * items, a code block its lines) with its whole subtree, as its highlight
 * shows (`sel.blocks.exact`). Delete, cut, copy, paste and typing
 * over it, Turn into, marks and the toolbar read it; marks skip the hidden
 * part of that subtree ({@link rangeCovers}). The blocks as clicked are
 * `selection.selectedBlocks`: a grip-selected list is one block to a menu.
 */
export const selectedMembers = (
	edytor: Edytor,
	blocks: Iterable<Block> = edytor.selection.selectedBlocks
): Block[] => {
	const members = new Set<Block>();
	const add = (b: Block, whole: boolean) => {
		members.add(b);
		if (whole || (!b.rendersContent && !edytor.facade.isVoid(b.id)))
			for (const c of b.children) add(c, true);
	};
	for (const b of blocks) add(b, false);
	return [...members].sort(edytor.compareBlocks);
};

/**
 * Whether a text range covers `block` (`del.range.hidden-body`): a block the
 * view shows does; a hidden one exactly when deleting the range deletes it —
 * with the range member that hides it, any member but the head, and the head
 * too when the range starts at its start (it dies with the range). A
 * replacement (`replace`) keeps the head and its body. The live block
 * selection covers exactly its members (`sel.blocks.exact`; a list
 * or a code block with its subtree, {@link selectedMembers}), never a
 * closed toggle's hidden body: its delete keeps that body, and marks on a
 * selected list leave it as it is. Copy, cut, delete, marks and the
 * toolbar share this one answer.
 */
export const rangeCovers = (edytor: Edytor, snapshot?: TextRange, { replace = false } = {}) => {
	const { selection } = edytor;
	if (!snapshot && selection.value.kind === 'blocks') {
		const members = new Set(selectedMembers(edytor));
		return (b: Block) => members.has(b) && (selection.selectedBlocks.has(b) || !hidden(b));
	}
	const range = snapshot ?? selection.textRange();
	const members = new Set(range.texts.map((t) => t.parent));
	const head = range.startText?.parent;
	const headDies = !replace && range.startText?.segStart === 0 && range.yStart === 0;
	return (b: Block) => {
		if (!hidden(b)) return true;
		let h = b.parent;
		while (h && hidden(h)) h = h.parent;
		return !!h && members.has(h) && (h !== head || headDies);
	};
};

/**
 * The selected span of each text a range covers ({@link rangeCovers}), in
 * document order, so marks, the toolbar's state and the marks typing over a
 * range inherits (`replace`) reach what the range's delete would.
 */
export const selectedTextSpans = (
	edytor: Edytor,
	snapshot?: TextRange,
	options: { replace?: boolean } = {}
) => {
	const covers = rangeCovers(edytor, snapshot, options);
	const range = snapshot ?? edytor.selection.textRange();
	const texts =
		!snapshot && edytor.selection.value.kind === 'blocks'
			? selectedMembers(edytor).flatMap((b) =>
					b.rendersContent ? b.content.filter((p) => p instanceof Text) : []
				)
			: range.texts;
	return texts.flatMap((text) =>
		covers(text.parent)
			? [
					{
						text,
						start: text === range.startText ? range.yStart : 0,
						end: text === range.endText ? range.yEnd : text.length
					}
				]
			: []
	);
};
