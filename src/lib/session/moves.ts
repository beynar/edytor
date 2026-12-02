import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';

/**
 * Where a move places the blocks relative to its target: `before`, `after`,
 * `inside` (its last child), or `left`/`right` of it, side by side
 * (`prepare.placeBeside`, `layout.place-beside`: a new column of the layout
 * the target is in, else a new layout wrapping the target).
 */
export type BlockMovePosition = 'before' | 'after' | 'inside' | 'left' | 'right';
/**
 * One relative step: `up`/`down` pass the previous/next sibling, never
 * entering its children, and past the first/last sibling leave the parent
 * (before/after it; a layout's column: the layout, `layout.fits`); `in` =
 * last child of the previous sibling; `out` =
 * after the parent, the siblings after the last moved block becoming its
 * children (the document's outdent, `unNestBlocks`).
 */
export type BlockMoveDirection = 'up' | 'down' | 'in' | 'out';
export type BlockMoveRequest = {
	/** Blocks are placed in this order (a relative step keeps document order). */
	blocks: Block[];
} & ({ target: Block; position: BlockMovePosition } | { direction: BlockMoveDirection });

const isBeside = (p: BlockMovePosition): p is 'left' | 'right' => p === 'left' || p === 'right';
const POSITIONS: readonly BlockMovePosition[] = ['before', 'after', 'inside', 'left', 'right'];

const placement = (edytor: Edytor, req: BlockMoveRequest) => {
	if (!('direction' in req)) return req;
	const blocks = req.blocks.toSorted(edytor.compareBlocks);
	const [first, last] = [blocks[0], blocks.at(-1)!];
	const parent = first?.parent;
	if (!parent || blocks.some((b) => b.parent !== parent)) return null;
	const outer = parent.isRoot ? null : parent;
	const leaves = outer && edytor.facade.isLayoutItem(outer.id) ? outer.parent : outer;
	const beyond = leaves?.isRoot ? null : leaves;
	const step = (
		{
			up: [first.previousBlock ?? beyond, 'before'],
			down: [last.nextBlock ?? beyond, 'after'],
			in: [first.previousBlock, 'inside'],
			out: [outer, 'after']
		} as Record<string, [Block | null | undefined, BlockMovePosition]>
	)[req.direction];
	return step?.[0] ? { blocks, target: step[0], position: step[1] } : null;
};

export const nestsInto = (edytor: Edytor, parent: Block, blocks: readonly Block[] = []) =>
	edytor.allowNesting ||
	parent.isRoot ||
	parent.isContainer ||
	!!parent.definition.container ||
	edytor.facade.isIsland(parent.id) ||
	(blocks.length > 0 && blocks.every((b) => b.parent === parent));

const destination = (edytor: Edytor, req: BlockMoveRequest) => {
	const m = placement(edytor, req);
	if (!m || edytor.readonly || !POSITIONS.includes(m.position)) return null;
	const { blocks, target, position } = m;
	const ids = blocks.map((b) => b.id);
	if (
		target.edytor !== edytor ||
		!target.isInTree ||
		target.isRoot ||
		blocks.some((b) => b.edytor !== edytor || b === target)
	)
		return null;
	if (isBeside(position))
		return 'writes' in edytor.facade.prepare.placeBeside(ids, target.id, position)
			? { blocks, write: () => edytor.placeBeside(ids, target.id, position) }
			: null;
	const parent =
		position === 'inside'
			? (edytor.idToBlock.get(edytor.facade.nestParent(ids, target.id)) ?? target)
			: target.parent;
	if ('direction' in req && req.direction === 'out')
		return 'writes' in edytor.facade.prepare.unNestBlocks(ids)
			? { blocks, write: () => edytor.unNestBlocks(ids) }
			: null;
	const to = parent?.isRoot ? null : parent?.id;
	if (!parent || !nestsInto(edytor, parent, blocks) || !edytor.facade.canPlace(ids, to)) return null;
	const at =
		position === 'inside' ? parent.children.length : target.index + (position === 'after' ? 1 : 0);
	const index = at - blocks.filter((b) => b.parent === parent && b.index < at).length;
	return { blocks, write: () => edytor.moveBlocks(ids, { parent: to!, index }) };
};

const parts = (edytor: Edytor, req: BlockMoveRequest): BlockMoveRequest[] => {
	if (!('direction' in req) || (req.direction !== 'in' && req.direction !== 'out')) return [req];
	const { blocks, direction } = req;
	if (blocks.some((b) => b.parent !== blocks[0]!.parent)) return [req];
	const runs: Block[][] = [];
	for (const b of [...new Set(blocks)].toSorted(edytor.compareBlocks)) {
		const r = runs.at(-1);
		if (r?.at(-1)!.nextBlock === b) r.push(b);
		else runs.push([b]);
	}
	return runs.map((run) => ({ blocks: run, direction }));
};

export const canMove = (edytor: Edytor, request: BlockMoveRequest): boolean =>
	parts(edytor, request).some((p) => destination(edytor, p) !== null);

const place = (edytor: Edytor, req: BlockMoveRequest): Block[] => {
	const m = destination(edytor, req);
	if (!m) {
		edytor.dispatcher.record({
			operation: 'moveBlocks',
			status: req.blocks.length ? 'refused' : 'noop'
		});
		return [];
	}
	return m.write().status === 'applied' ? m.blocks : [];
};

export const move = (edytor: Edytor, request: BlockMoveRequest): Block[] => {
	const runs = parts(edytor, request);
	const moved =
		runs.length > 1
			? edytor.dispatcher
					.each('moveBlocks', runs, (r) => place(edytor, r))
					.flatMap((m) => m ?? [])
			: place(edytor, runs[0] ?? request);
	edytor.announcer.moved(request, moved);
	return moved;
};

/** A new block a drop places (`placeNew`): its kind, and its id when the caller names it. */
export type NewBlock = { type: string; id?: string };

export const canPlaceNew = (
	edytor: Edytor,
	kinds: readonly string[],
	target: Block,
	position: BlockMovePosition
): boolean => {
	const { facade } = edytor;
	if (edytor.readonly || !kinds.length || !target.isInTree || target.isRoot) return false;
	if (!POSITIONS.includes(position) || facade.insideIsland(target.id)) return false;
	if (isBeside(position))
		return [...edytor.blocks.values()].some((d) => d.layout) && !facade.isIsland(target.id);
	const parent = position === 'inside' ? target : target.parent;
	if (!parent || !nestsInto(edytor, parent)) return false;
	const to = parent.isRoot ? null : parent.id;
	return !(to !== null && (facade.isVoid(to) || facade.isIsland(to))) && kinds.every((k) => facade.fits(to, k));
};

export const placeNew = (
	edytor: Edytor,
	blocks: readonly NewBlock[],
	target: Block,
	position: BlockMovePosition
): string[] => {
	if (!canPlaceNew(edytor, blocks.map((b) => b.type), target, position)) return [];
	const beside = isBeside(position);
	const at = beside ? (edytor.idToBlock.get(edytor.facade.besideAt(target.id)) ?? target) : target;
	const parent = position === 'inside' ? target : at.parent;
	const dest =
		position === 'inside'
			? { parent: target.id, index: target.children.length }
			: {
					parent: !parent || parent.isRoot ? null : parent.id,
					index: at.index + (position === 'before' ? 0 : 1)
				};
	return edytor.transact((): string[] => {
		const { ids } = edytor.insertBlocks(
			dest,
			blocks.map((b) => ({ ...b }))
		);
		if (!beside || !ids.length) return [...ids];
		move(edytor, { blocks: ids.flatMap((id) => edytor.idToBlock.get(id) ?? []), target, position });
		return [...ids];
	});
};
