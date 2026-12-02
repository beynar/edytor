import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { TextRange } from './selection.svelte.js';
import { Text } from '$lib/text/text.svelte.js';
import { getOr } from '$lib/utils.js';

export const HIDDEN = '[hidden], details:not([open]) > :not(summary)';

export const hidden = (block: Block, removed?: ReadonlySet<Block>): boolean => {
	const hider = block.node?.closest(HIDDEN);
	if (!hider || !removed?.size) return !!hider;
	const cause = hider.matches('[hidden]') ? hider : hider.parentElement!;
	let owner: Block | undefined = block;
	while (owner && !owner.node?.contains(cause)) owner = owner.parent;
	return !owner || !removed.has(owner) || hidden(owner, removed);
};

export const shown = (
	block: Block,
	step: 'blockBefore' | 'blockAfter',
	{ sealed, removed }: { sealed?: boolean; removed?: ReadonlySet<Block> } = {}
) => {
	const policy = sealed ? { sealed } : undefined;
	let next = block.edytor[step](block, policy);
	while (next && (removed?.has(next) || hidden(next, removed)))
		next = block.edytor[step](next, policy);
	return next;
};

export const bodyShows = (block: Block): boolean => {
	const { container, body } = block.definition;
	const open = (block.node as HTMLDetailsElement | undefined)?.open;
	return Boolean(container && open !== false && (block.hasChildren || open === true || body));
};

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
