import { id as genId } from '../../utils.js';
import { sanitizeSpec } from '../../utils/json.js';
import type { BlockId, BlockSpec } from '../placement/model.js';
import type { FlowLine } from '../flow.js';
import { REFUSED, ref } from './plan.js';
import type { PlanStep, Prepared } from './types.js';
import type { OpsHost, RolePreds, LayoutOpsHelpers, LayoutOps } from './ops.js';

export const layoutOps = (c: OpsHost & RolePreds, h: LayoutOpsHelpers): LayoutOps => {
	const {
		roles,
		blockTypeOf,
		childrenIds,
		positionOf,
		ancestorsOf,
		isIsland,
		isLines,
		insideIsland,
		itemKindOf,
		isLayout,
		isLayoutItem,
		holdsLayout,
		insideItem,
		live
	} = c;
	const {
		isContainer,
		parentOf,
		fits,
		fitsIn,
		canPlace,
		plan,
		insertAt,
		moveTo,
		settle,
		landing,
		deleting,
		emptied
	} = h;

	const layoutKind = (kind?: string): string | undefined => {
		if (kind !== undefined) return roles.of(kind).layout === undefined ? undefined : kind;
		const kinds = roles.declared().layouts;
		return kinds.length === 1 ? kinds[0] : undefined;
	};
	const blank = (type: string): BlockSpec => sanitizeSpec({ id: genId('b'), type, data: {} });

	const besideAt = (target: BlockId, kind?: string): BlockId => {
		let at = ref(target);
		if (isLayout(at) || isLayoutItem(at)) return at;
		for (
			let p = parentOf(at);
			p !== null && !isLayoutItem(p) && (isContainer(p) || isLines(p));
			p = parentOf(p)
		)
			at = p;
		const parent = parentOf(at);
		if (parent === null || isLayoutItem(parent)) return at;
		const wrap = layoutKind(kind);
		if (
			wrap &&
			fits(parent, wrap) &&
			!insideItem(parent) &&
			!isIsland(parent) &&
			!insideIsland(parent)
		)
			return at;
		for (let up: BlockId | null = parent; up !== null && !isLayoutItem(up); up = parentOf(up))
			at = up;
		return at;
	};

	const placeBeside = (
		ids: readonly BlockId[],
		target: BlockId,
		side: 'left' | 'right',
		kind?: string
	): Prepared => {
		const moved = ids.map(ref);
		target = ref(target);
		if (
			(side !== 'left' && side !== 'right') ||
			!canPlace(moved) ||
			!live(target) ||
			[target, ...ancestorsOf(target)].some((a) => moved.includes(a)) ||
			moved.some((id) => isLayoutItem(id) || holdsLayout(id))
		)
			return REFUSED;
		const right = side === 'right';
		const at = besideAt(target, kind && ref(kind));
		let layout: BlockId | null = null;
		let index = 0;
		if (isLayout(at)) [layout, index] = [at, right ? childrenIds(at).length : 0];
		else {
			const item = isLayoutItem(at) ? at : parentOf(at);
			if (item !== null) {
				const pos = positionOf(item)!;
				[layout, index] = [pos.parent!, pos.index + (right ? 1 : 0)];
			}
		}
		const wrap = layout === null ? layoutKind(kind && ref(kind)) : blockTypeOf(layout);
		const item = wrap === undefined ? undefined : roles.of(wrap).layout;
		if (!wrap || !item || moved.some((id) => !fitsIn(item, blockTypeOf(id)))) return REFUSED;
		if (layout !== null && (isIsland(layout) || insideIsland(layout))) return REFUSED;
		const fresh = blank(item);
		if (layout !== null)
			return plan(
				moved,
				emptied(
					moved,
					[...insertAt(layout, index, [fresh]), ...moveTo(moved, fresh.id, 0)],
					new Set([fresh.id, ...landing(layout)])
				)
			);
		const pos = positionOf(at)!;
		const host = blank(item);
		const wrapper = { ...blank(wrap), children: right ? [host, fresh] : [fresh, host] };
		return plan(
			moved,
			emptied(
				moved,
				[
					...insertAt(pos.parent, pos.index, [wrapper]),
					...moveTo([at], host.id, 0),
					...moveTo(moved, fresh.id, 0)
				],
				new Set([wrapper.id, host.id, fresh.id, ...landing(pos.parent)])
			)
		);
	};

	const wrapInLayout = (
		ids: readonly BlockId[],
		kind?: string,
		columns: number = ids.length
	): Prepared => {
		const blocks = ids.map(ref);
		if (
			!Number.isInteger(columns) ||
			columns < 2 ||
			!blocks.length ||
			columns < blocks.length ||
			!canPlace(blocks)
		)
			return REFUSED;
		const parent = parentOf(blocks[0]!);
		if (blocks.some((id) => parentOf(id) !== parent || isLayoutItem(id) || holdsLayout(id)))
			return REFUSED;
		const wrap = layoutKind(kind && ref(kind));
		const item = wrap === undefined ? undefined : roles.of(wrap).layout;
		if (!wrap || !item || !fits(parent, wrap)) return REFUSED;
		if (parent !== null && (insideItem(parent) || isIsland(parent) || insideIsland(parent)))
			return REFUSED;
		if (blocks.some((id) => !fitsIn(item, blockTypeOf(id)))) return REFUSED;
		const fill = roles.of(item).child;
		if (columns > blocks.length && !fitsIn(item, fill)) return REFUSED;
		const ordered = blocks.toSorted((a, b) => positionOf(a)!.index - positionOf(b)!.index);
		const items = Array.from({ length: columns }, (_, i) =>
			i < ordered.length ? blank(item) : { ...blank(item), children: [blank(fill)] }
		);
		const wrapper = { ...blank(wrap), children: items };
		const writes: PlanStep[] = [
			...insertAt(parent, positionOf(ordered[0]!)!.index, [wrapper]),
			...ordered.flatMap((id, i) => moveTo([id], items[i]!.id, 0))
		];
		return plan(
			[wrapper.id],
			emptied(
				ordered,
				writes,
				new Set([wrapper.id, ...items.map((it) => it.id), ...landing(parent)])
			)
		);
	};

	const dissolving = (
		gone: ReadonlySet<BlockId>,
		leaving: readonly BlockId[],
		writes: readonly PlanStep[]
	): PlanStep[] => {
		const away = new Set([...gone, ...leaving]);
		const layouts = new Set<BlockId>();
		for (const id of away) {
			const p = parentOf(id);
			if (p !== null && isLayout(p)) layouts.add(p);
		}
		const out: PlanStep[] = [];
		for (const layout of layouts) {
			if (gone.has(layout) || ancestorsOf(layout).some((a) => gone.has(a))) continue;
			const item = itemKindOf(layout)!;
			let arriving = 0;
			for (const w of writes)
				if (w.op === 'moveBlocks' && w.parent === layout)
					arriving += w.ids.filter((id) => blockTypeOf(id) === item).length;
				else if (w.op === 'insertBlocks' && w.parent === layout)
					arriving += w.specs.filter((s) => s.type === item).length;
			const items = childrenIds(layout).filter((id) => !away.has(id) && blockTypeOf(id) === item);
			if (items.length + arriving > 1) continue;
			const last = items[0];
			if (!last) out.push(deleting(layout, [layout]));
			else {
				const ids = childrenIds(last).filter((id) => !away.has(id));
				out.push(...settle(last, ids, parentOf(layout)), deleting(layout, [layout, last]));
			}
		}
		return out;
	};

	const unwrapLayout = (l: FlowLine): FlowLine[] => {
		const item = l.type ? roles.of(l.type).layout : undefined;
		return item === undefined
			? [l.children ? { ...l, children: l.children.flatMap(unwrapLayout) as BlockSpec[] } : l]
			: (l.children ?? []).flatMap((kid) =>
					kid.type === item ? (kid.children ?? []).flatMap(unwrapLayout) : unwrapLayout(kid)
				);
	};

	return { besideAt, placeBeside, wrapInLayout, dissolving, unwrapLayout };
};

export type LocalLayoutExt = {
	ops: typeof layoutOps;
	shownItems: (
		id: BlockId,
		getBlock: (id: BlockId) => { t: string; c: BlockId[] } | undefined,
		layoutOf: (t: string) => string | undefined,
		childrenIds: (id: BlockId) => BlockId[]
	) => BlockId[];
	expand: (
		ids: readonly BlockId[],
		getBlock: (id: BlockId) => { t: string; c: BlockId[] } | undefined,
		layoutOf: (t: string) => string | undefined,
		childrenIds: (id: BlockId) => BlockId[]
	) => BlockId[];
};

const shownItems: LocalLayoutExt['shownItems'] = (id, getBlock, layoutOf, childrenIds) => {
	const b = getBlock(id);
	const item = b && layoutOf(b.t);
	return item ? b.c.filter((cid) => getBlock(cid)?.t === item && childrenIds(cid).length > 0) : [];
};

export const localLayoutExt: LocalLayoutExt = {
	ops: layoutOps,
	shownItems,
	expand: (ids, getBlock, layoutOf, childrenIds) =>
		ids.flatMap((cid) => {
			const cb = getBlock(cid);
			if (!cb) return [];
			if (layoutOf(cb.t) === undefined) return [cid];
			const items = shownItems(cid, getBlock, layoutOf, childrenIds);
			return items.length >= 2 ? [cid] : items.length === 1 ? childrenIds(items[0]!) : [];
		})
};

/** Attach layout ops & display rules to a local document (no-op on CRDT documents). */
export const installLocalLayout = (document: unknown) => {
	(document as { _installLayout?: (ext: LocalLayoutExt) => void })?._installLayout?.(
		localLayoutExt
	);
};
