import { id as genId } from '../../utils.js';
import {
	isRecord,
	jsonEquals,
	sanitizeContentItem,
	sanitizeSpec,
	sanitizeWireJson,
	type JSONBlock,
	type JSONInlineBlock,
	type JSONText
} from '../../utils/json.js';
import type { DataPatch, DataWrite } from '../data.js';
import type {
	BlockId,
	BlockSpec,
	ContentItem,
	Destination,
	InlineSpec,
	SplitTail
} from '../placement/model.js';
import type { DisplayRoles } from '../text/runs.js';
import { REFUSED, effectOf, ref, refused } from './plan.js';
import type { DataTarget, JsonObj, Plan, PlanStep, Prepared } from './types.js';
import type { DocPosition, RangeView } from '../rangeDelete.js';
import {
	placedEnd,
	lengthOf,
	type Flow,
	type FlowLine,
	type FlowTarget,
	type FlowView
} from '../flow.js';

export type LayoutOps = {
	besideAt: (target: BlockId, kind?: string) => BlockId;
	placeBeside: (
		ids: readonly BlockId[],
		target: BlockId,
		side: 'left' | 'right',
		kind?: string
	) => Prepared;
	wrapInLayout: (ids: readonly BlockId[], kind?: string, columns?: number) => Prepared;
	dissolving: (
		gone: ReadonlySet<BlockId>,
		leaving: readonly BlockId[],
		writes: readonly PlanStep[]
	) => PlanStep[];
	unwrapLayout: (l: FlowLine) => FlowLine[];
};
export type LayoutOpsHelpers = {
	isContainer: (id: BlockId) => boolean;
	parentOf: (id: BlockId) => BlockId | null;
	fits: (parent: BlockId | null, kind: string | undefined) => boolean;
	fitsIn: (parentType: string, kind: string | undefined) => boolean;
	canPlace: (
		ids: readonly BlockId[],
		parent?: BlockId | null,
		kindOf?: (id: BlockId) => string | undefined
	) => boolean;
	plan: (ids: readonly BlockId[], writes: PlanStep[], at?: DocPosition) => Plan;
	insertAt: (
		parent: BlockId | null,
		index: number,
		specs: BlockSpec[],
		split?: BlockId
	) => PlanStep[];
	moveTo: (
		ids: BlockId[],
		parent: BlockId | null,
		index: number,
		side?: 0 | 1,
		at?: BlockId,
		part?: number
	) => PlanStep[];
	settle: (from: BlockId | null, kids: readonly BlockId[], parent: BlockId | null) => PlanStep[];
	landing: (parent: BlockId | null) => Set<BlockId | null>;
	deleting: (id: BlockId, removes: BlockId[]) => PlanStep;
	emptied: (
		leaving: readonly BlockId[],
		writes: PlanStep[],
		kept?: ReadonlySet<BlockId | null>
	) => PlanStep[];
};
export type TableOps = {
	inTables: (s: DocPosition, e: DocPosition, view: RangeView) => Prepared;
	unbare: (l: FlowLine, holder: 'table' | 'row' | null) => FlowLine[];
};
export type TableOpsHelpers = {
	parentOf: (id: BlockId) => BlockId | null;
	plan: (ids: readonly BlockId[], writes: PlanStep[], at?: DocPosition) => Plan;
	cutText: (id: BlockId, offset: number, length: number) => PlanStep[];
	remove: (id: BlockId, kept?: readonly BlockId[]) => PlanStep;
	dissolving: (
		gone: ReadonlySet<BlockId>,
		leaving: readonly BlockId[],
		writes: readonly PlanStep[]
	) => PlanStep[];
};

export const rolePreds = (
	roles: DisplayRoles,
	blockTypeOf: (id: BlockId) => string | undefined,
	parentOf: (id: BlockId) => BlockId | null,
	ancestorsOf: (id: BlockId) => BlockId[],
	childrenIds: (parent: BlockId | null) => BlockId[]
) => {
	const kindOf = (id: BlockId) => {
		const t = blockTypeOf(id);
		return t === undefined ? undefined : roles.of(t);
	};
	const has = (k: 'childless' | 'island' | 'line' | 'layout' | 'table') => (id: BlockId) =>
		!!kindOf(id)?.[k];
	const isVoid = has('childless');
	const isIsland = has('island');
	const isLines = has('line');
	const islandOf = (id: BlockId) => ancestorsOf(id).find(isIsland) ?? null;
	const insideIsland = (id: BlockId) => islandOf(id) !== null;
	const isLine = (id: BlockId) => {
		const p = parentOf(id);
		return p != null && isLines(p);
	};
	const childOf =
		(prop: 'layout' | 'table') =>
		(id: BlockId): boolean => {
			const p = parentOf(id);
			return p != null && blockTypeOf(id) === kindOf(p)?.[prop];
		};
	const itemKindOf = (id: BlockId) => kindOf(id)?.layout;
	const isLayout = has('layout');
	const isLayoutItem = childOf('layout');
	const holdsLayout = (id: BlockId): boolean => isLayout(id) || childrenIds(id).some(holdsLayout);
	const insideItem = (id: BlockId) => isLayoutItem(id) || ancestorsOf(id).some(isLayoutItem);
	const isTable = has('table');
	const decl =
		(prop: 'rows' | 'cells') =>
		(t: string | undefined): boolean =>
			t !== undefined && roles.declared()[prop].has(t);
	const isRowKind = decl('rows');
	const isCellKind = decl('cells');
	const isTableRow = childOf('table');
	const isTableCell = (id: BlockId) => {
		const row = parentOf(id);
		return row != null && isTableRow(row) && blockTypeOf(id) === kindOf(row)!.child;
	};
	const tableOf = (id: BlockId): BlockId | null =>
		isTable(id)
			? id
			: isTableRow(id)
				? parentOf(id)
				: isTableCell(id)
					? parentOf(parentOf(id)!)
					: null;
	return {
		kindOf,
		isVoid,
		isIsland,
		isLines,
		islandOf,
		insideIsland,
		isLine,
		itemKindOf,
		isLayout,
		isLayoutItem,
		holdsLayout,
		insideItem,
		isTable,
		isRowKind,
		isCellKind,
		isTableRow,
		isTableCell,
		tableOf
	};
};
export type RolePreds = ReturnType<typeof rolePreds>;

export type OpsHost = {
	layoutOps?: () => ((c: OpsHost & RolePreds, h: LayoutOpsHelpers) => LayoutOps) | null;
	tableOps?: () => ((c: OpsHost & RolePreds, h: TableOpsHelpers) => TableOps) | null;
	roles: DisplayRoles;
	version: () => number;
	orderInfo: () => { ids: readonly BlockId[]; at: ReadonlyMap<BlockId, number> };
	displayType: (id: BlockId) => string | undefined;
	storedType: (id: BlockId) => string | undefined;
	hasBlock: (id: BlockId) => boolean;
	collides: (specs: readonly BlockSpec[]) => boolean;
	isSelfOrDescendant: (desc: BlockId, anc: BlockId) => boolean;
	displaysOf: (id: BlockId) => readonly BlockId[];
	rawDataOf: (id: BlockId) => JsonObj | undefined;
	planData: (
		id: BlockId | undefined,
		inlineId: string | undefined,
		patches: DataPatch[]
	) => DataWrite[] | null;
	blockTypeOf: (id: BlockId) => string | undefined;
	blockDataOf: (id: BlockId) => JsonObj | undefined;
	childrenIds: (parent: BlockId | null) => BlockId[];
	positionOf: (id: BlockId) => Destination | null;
	parentOf?: (id: BlockId) => BlockId | null;
	ancestorsOf: (id: BlockId) => BlockId[];
	next: (id: BlockId) => BlockId | null;
	previous: (id: BlockId) => BlockId | null;
	displayLength: (id: BlockId) => number;
	contentItems: (id: BlockId) => ContentItem[];
	live: (id: BlockId) => boolean;
	contentTarget: (id: BlockId) => boolean;
};

/**
 * A record's order among the records standing at one block, for the
 * engine's sort of two records at one origin: what a split
 * of a list around a block writes there — a new head list holding the items
 * before it (`head`), new blocks placed after the items before it, which
 * stay (`kept`), a head holding those items and the block (`with`), the
 * block itself leaving (`self`), new blocks after it (`after`) — in the
 * order every serial run of the gestures gives (`del.merge.container`).
 */
export const PART = { head: 0, kept: 1, with: 2, self: 3, after: 4 } as const;
/** An inline atom to insert: its id is minted when it names none. */
export type NewInline = Omit<InlineSpec, 'id'> & { id?: string };

/** The prepared ops of one facade over its reads. */
export const docOps = (c: OpsHost) => {
	const {
		roles,
		collides,
		blockTypeOf,
		childrenIds,
		positionOf,
		ancestorsOf,
		displayLength,
		live,
		contentTarget
	} = c;
	const parentOf = c.parentOf ?? ((id: BlockId): BlockId | null => positionOf(id)?.parent ?? null);
	const rp = rolePreds(roles, blockTypeOf, parentOf, ancestorsOf, childrenIds);
	const { isVoid, isIsland, isLines, islandOf, insideIsland, insideItem, isCellKind } = rp;
	const chainOf = (id: BlockId | null): BlockId[] => (id === null ? [] : [id, ...ancestorsOf(id)]);
	const specIds = (list: readonly BlockSpec[]) => list.map((s) => s.id);

	const isContainer = (id: BlockId): boolean => roles.of(blockTypeOf(id) ?? '').container;
	const rendersContent = (id: BlockId): boolean => roles.of(blockTypeOf(id) ?? '').rendersContent;
	const defaultChild = (parent: BlockId | null): string =>
		roles.of(parent === null ? null : (blockTypeOf(parent) ?? null)).child;
	const kindToCopy = (id: BlockId): string => blockTypeOf(id) ?? defaultChild(parentOf(id));

	const fitsIn = (parentType: string, kind: string | undefined): boolean => {
		const { container, child: item } = roles.of(parentType);
		if (!container || item === defaultChild(null) || kind === item) return true;
		const k = kind === undefined ? undefined : roles.of(kind);
		return k?.container === true && k.child === item && roles.of(item).rendersContent;
	};
	const fits = (parent: BlockId | null, kind: string | undefined): boolean =>
		parent == null ||
		fitsIn(blockTypeOf(ref(parent)) ?? '', kind === undefined ? undefined : ref(kind));
	const fitted = (parent: BlockId | null, kind: string | undefined): string | undefined => {
		if (fits(parent, kind) || (kind !== undefined && kind !== defaultChild(null))) return kind;
		const item = defaultChild(parent);
		return roles.of(item).rendersContent ? item : kind;
	};
	const emptiable = (id: BlockId): boolean => isContainer(id) && displayLength(id) === 0;

	const canPlace = (
		ids: readonly BlockId[],
		parent?: BlockId | null,
		kindOf: (id: BlockId) => string | undefined = blockTypeOf
	): boolean => {
		const list = ids.map(ref);
		if (!list.length || new Set(list).size !== list.length) return false;
		const to = parent == null ? parent : ref(parent);
		for (const id of list) {
			if (!live(id) || insideIsland(id) || isCellKind(blockTypeOf(id))) return false;
			if (to !== undefined && rp.isRowKind(blockTypeOf(id)) && (to === null || parentOf(id) !== to))
				return false;
		}
		if (to == null) return true;
		if (!live(to) || isVoid(to)) return false;
		if (!list.every((id) => parentOf(id) === to || fits(to, kindOf(id)))) return false;
		if (insideItem(to) && list.some(rp.holdsLayout)) return false;
		return !chainOf(to).some((a) => isIsland(a) || list.includes(a));
	};

	const nestParent = (ids: readonly BlockId[], parent: BlockId): BlockId => {
		const list = ids.map(ref);
		let at = ref(parent);
		while (!list.every((id) => fits(at, blockTypeOf(id)))) {
			const last = childrenIds(at).at(-1);
			if (last === undefined) break;
			at = last;
		}
		return at;
	};

	const canMerge = (fromId: BlockId, intoId: BlockId): boolean => {
		fromId = ref(fromId);
		intoId = ref(intoId);
		if (
			fromId === intoId ||
			!live(fromId) ||
			!live(intoId) ||
			isVoid(fromId) ||
			isVoid(intoId) ||
			isCellKind(blockTypeOf(fromId)) ||
			isCellKind(blockTypeOf(intoId)) ||
			!rendersContent(intoId) ||
			!(rendersContent(fromId) || isIsland(fromId))
		)
			return false;
		const islandFrom = islandOf(fromId);
		return intoId === islandFrom || (islandFrom === islandOf(intoId) && !isIsland(intoId));
	};

	// ── step writers ─────────────────────────────────────────────
	const plan = (ids: readonly BlockId[], writes: PlanStep[], at?: DocPosition): Plan => ({
		ids,
		writes,
		effect: effectOf(writes),
		version: c.version(),
		...(at && { at })
	});
	const cutText = (id: BlockId, offset: number, length: number): PlanStep[] =>
		length > 0 ? [{ op: 'deleteText', id, offset, length }] : [];
	const insertAt = (
		parent: BlockId | null,
		index: number,
		specs: BlockSpec[],
		split?: BlockId
	): PlanStep[] =>
		specs.length
			? [{ op: 'insertBlocks', parent, index, specs, ...(split !== undefined && { split }) }]
			: [];
	const setType = (id: BlockId, value: string): PlanStep[] =>
		c.storedType(id) === value && (c.displayType(id) ?? value) === value
			? []
			: [{ op: 'setBlockType', id, type: value }];
	const moveTo = (
		ids: BlockId[],
		parent: BlockId | null,
		index: number,
		side: 0 | 1 = 0,
		at?: BlockId,
		part?: number
	): PlanStep[] =>
		ids.length
			? [
					{
						op: 'moveBlocks',
						ids,
						parent,
						index,
						...(side === 1 && { side }),
						...(at !== undefined && { at }),
						...(part !== undefined && { part })
					},
					...ids.flatMap((id) => {
						const shown = c.displayType(id);
						return shown === undefined ? [] : setType(id, shown);
					})
				]
			: [];
	const leavingIsland = (island: BlockId, kind: string | undefined, to: string) =>
		roles.of(to).rendersContent || (kind !== undefined && !roles.of(kind).rendersContent)
			? to
			: isLines(island)
				? defaultChild(null)
				: kind;
	const settledKind = (
		from: BlockId | null,
		kid: BlockId,
		parent: BlockId | null
	): string | undefined => {
		let kind = blockTypeOf(kid);
		if (from !== null && isIsland(from)) kind = leavingIsland(from, kind, defaultChild(parent));
		else if (from !== null && isContainer(from) && kind === defaultChild(from)) {
			const to = defaultChild(parent);
			if (
				!(
					kind !== defaultChild(null) &&
					chainOf(parent).some((a) => isContainer(a) && defaultChild(a) === kind)
				) &&
				roles.of(to).rendersContent
			)
				kind = to;
		}
		return fitted(parent, kind);
	};
	const settle = (
		from: BlockId | null,
		kids: readonly BlockId[],
		parent: BlockId | null
	): PlanStep[] =>
		kids.flatMap((kid) => {
			const kind = settledKind(from, kid, parent);
			return kind === undefined || kind === blockTypeOf(kid) ? [] : setType(kid, kind);
		});
	const landing = (parent: BlockId | null): Set<BlockId | null> => new Set(chainOf(parent));
	const deleting = (id: BlockId, removes: BlockId[]): PlanStep => ({
		op: 'deleteBlock',
		id,
		marks: [...new Set(removes.flatMap(c.displaysOf))],
		removes
	});
	const remove = (id: BlockId, kept: readonly BlockId[] = []): PlanStep => {
		const removes: BlockId[] = [];
		const skip = new Set(kept);
		const walk = (b: BlockId): void => {
			removes.push(b);
			for (const kid of childrenIds(b)) if (!skip.has(kid)) walk(kid);
		};
		walk(id);
		return deleting(id, removes);
	};
	const memoExt = <H, T>(
		get: (() => ((host: OpsHost & RolePreds, h: H) => T) | null) | undefined,
		helpers: H
	) => {
		let fac: ((host: OpsHost & RolePreds, h: H) => T) | null = null;
		let inst: T | null = null;
		return (): T | null => {
			const f = get?.() ?? null;
			if (f !== fac) {
				fac = f;
				inst = f ? f({ ...c, ...rp }, helpers) : null;
			}
			return inst;
		};
	};
	const dissolving: LayoutOps['dissolving'] = (g, l, w) => getLayout()?.dissolving(g, l, w) ?? [];
	const emptyingAll = (
		from: readonly (BlockId | null)[],
		leaving: readonly BlockId[],
		writes: readonly PlanStep[],
		kept: ReadonlySet<BlockId | null> = new Set(),
		removed: readonly BlockId[] = []
	): PlanStep[] => {
		const gone = new Set<BlockId>(leaving);
		const tops: BlockId[] = [];
		const deepest = [...new Set(from)]
			.filter((x): x is BlockId => x !== null)
			.sort((a, b) => ancestorsOf(b).length - ancestorsOf(a).length);
		for (const start of deepest) {
			let top: BlockId | null = null;
			for (
				let cur: BlockId | null = start;
				cur !== null && !gone.has(cur) && !kept.has(cur) && emptiable(cur);
				cur = parentOf(cur)
			) {
				if (!childrenIds(cur).every((kid) => gone.has(kid))) break;
				gone.add((top = cur));
			}
			if (top !== null) tops.push(top);
		}
		const roots = tops.filter((t) => !ancestorsOf(t).some((a) => tops.includes(a)));
		const steps = [...writes, ...roots.map((t) => remove(t, leaving))];
		for (const id of removed) gone.add(id);
		return [...steps, ...dissolving(gone, leaving, steps)];
	};
	const emptied = (
		leaving: readonly BlockId[],
		writes: PlanStep[],
		kept?: ReadonlySet<BlockId | null>
	): PlanStep[] => emptyingAll(leaving.map(parentOf), leaving, writes, kept);
	const getLayout = memoExt(c.layoutOps, {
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
	});
	const getTable = memoExt(c.tableOps, { parentOf, plan, cutText, remove, dissolving });
	const mergeStep = (from: BlockId, into: BlockId): PlanStep => ({
		op: 'mergeBlocks',
		from,
		into,
		at: displayLength(into),
		length: displayLength(from)
	});
	const clamp = (id: BlockId, offset: number, length = 0): [number, number] => {
		const total = displayLength(id);
		const at = Math.max(0, Math.min(offset, total));
		return [at, Math.min(total, at + Math.max(0, length))];
	};
	const spans = (id: BlockId) => {
		let end = 0;
		return c.contentItems(id).map((item) => {
			const at = end;
			end += item.kind === 'text' ? item.text.length : 1;
			return { item, at, end };
		});
	};
	const atomOf = (id: BlockId, atom: string) =>
		live(id) ? spans(id).find(({ item }) => item.kind === 'inline' && item.id === atom) : undefined;
	const textIn = (id: BlockId, at: number, end: number) =>
		spans(id).flatMap((s) => (s.item.kind === 'text' && s.at < end && s.end > at ? [s.item] : []));
	const writeContent = (
		writes: PlanStep[],
		id: BlockId,
		at: number,
		items: readonly ContentItem[] = []
	): number => {
		for (const item of items)
			if (item.kind === 'inline') writes.push({ op: 'insertInline', id, offset: at++, atom: item });
			else if (item.text) {
				writes.push({ op: 'insertText', id, offset: at, text: item.text, marks: item.marks });
				at += item.text.length;
			}
		return at;
	};

	// ── placement ops ────────────────────────────────────────────
	const insertBlocks = (dest: Destination, specs: readonly (BlockSpec | JSONBlock)[]): Prepared => {
		const parent = ref(dest.parent);
		const clean = specs.map((spec) => sanitizeSpec(spec));
		if (parent !== null && (isVoid(parent) || rp.isLine(parent))) return REFUSED;
		if (!clean.length) return plan([], []);
		return (parent !== null && !live(parent)) || collides(clean)
			? REFUSED
			: plan(specIds(clean), insertAt(parent, dest.index, clean));
	};

	const moveBlocks = (ids: readonly BlockId[], dest: Destination): Prepared => {
		const moved = ids.map(ref);
		const parent = ref(dest.parent);
		if (!moved.length) return plan([], []);
		return canPlace(moved, parent)
			? plan(
					moved,
					emptied(moved, moveTo(moved, parent, dest.index), new Set([...moved, ...landing(parent)]))
				)
			: REFUSED;
	};

	const landingOf = (id: BlockId, kind: string, after = false) => {
		id = ref(id);
		kind = ref(kind);
		const levels: BlockId[] = [];
		let parent = parentOf(id);
		const own = !after && blockTypeOf(id) === kind;
		for (; !own && parent !== null && !fits(parent, kind); parent = parentOf(parent))
			levels.push(parent);
		return { parent, levels };
	};

	const splitOut = (
		ids: readonly BlockId[],
		levels: readonly BlockId[],
		specs: BlockSpec[],
		keep: boolean,
		retype: readonly PlanStep[] = []
	): Plan => {
		const moved = keep ? [] : [...ids];
		const placed = [...moved, ...specIds(specs)];
		const last = ids.at(-1)!;
		const { parent, index } = positionOf(levels.at(-1) ?? last)!;
		if (!levels.length) return plan(placed, [...insertAt(parent, index + 1, specs), ...retype]);
		const heads: { spec: BlockSpec; kids: BlockId[]; inner?: BlockSpec }[] = [];
		let outside = false;
		let head: BlockSpec | undefined;
		let nextBlock: BlockId | undefined;
		let child = last;
		for (const level of levels) {
			const kids = childrenIds(level);
			const at = kids.indexOf(child);
			const lead: BlockId[] = kids
				.slice(0, at + ((keep && child === last) || outside ? 1 : 0))
				.filter((k) => !moved.includes(k));
			nextBlock ??= kids[at + 1];
			if ((lead.length || head) && nextBlock !== undefined) {
				const spec: BlockSpec = {
					id: genId('b'),
					type: kindToCopy(level),
					data: c.blockDataOf(level) ?? {}
				};
				heads.push({ spec, kids: lead, inner: head });
				head = spec;
				outside = false;
			} else {
				head = undefined;
				outside = lead.length > 0;
			}
			child = level;
		}
		const place = (who: BlockId[], at: BlockId, part: number) =>
			moveTo(who, parent, index + (outside ? 1 : 0), outside ? 0 : 1, at, part);
		const kids0 = childrenIds(levels[0]!);
		const home = kids0.indexOf(last) + 1;
		const [stands, part] = keep && !outside ? [nextBlock!, PART.kept] : [last, PART.after];
		const runs: BlockId[][] = [];
		for (const id of moved) {
			const run = runs.at(-1);
			if (run && kids0.indexOf(run.at(-1)!) + 1 === kids0.indexOf(id)) run.push(id);
			else runs.push([id]);
		}
		const writes: PlanStep[] = [
			...insertAt(levels[0]!, home, specs),
			...(head ? insertAt(levels[0]!, home, [head]) : []),
			...place(specIds(specs), stands, part),
			...runs.reverse().flatMap((run) => place(run, run[0]!, PART.self)),
			...(head ? place([head.id], moved[0] ?? last, keep ? PART.with : PART.head) : [])
		];
		for (const { spec, kids, inner } of heads.reverse())
			writes.push(
				...moveTo(kids, spec.id, 0),
				...(inner ? insertAt(spec.id, kids.length, [inner]) : [])
			);
		writes.push(...retype);
		return plan(placed, emptyingAll([levels[0]!], moved, writes, landing(parent)));
	};

	const unNestBlocks = (ids: readonly BlockId[]): Prepared => {
		const moved = ids.map(ref);
		const last = moved.at(-1);
		const pos = last === undefined ? null : positionOf(last);
		const ppos = pos?.parent != null ? positionOf(pos.parent) : null;
		if (!ppos || moved.some((id) => parentOf(id) !== pos!.parent)) return REFUSED;
		const from = pos!.parent!;
		if (!canPlace(moved, ppos.parent, (id) => settledKind(from, id, ppos.parent))) return REFUSED;
		const retype = settle(from, moved, ppos.parent);
		if (isContainer(from)) return splitOut(moved, [from], [], false, retype);
		const after = childrenIds(from).slice(pos!.index + 1);
		const writes = [...moveTo(moved, ppos.parent, ppos.index + 1), ...retype];
		if (
			after.length &&
			!isVoid(last!) &&
			!isIsland(last!) &&
			after.every((id) => fits(last!, blockTypeOf(id)))
		)
			writes.push(...moveTo(after, last!, Infinity));
		return plan(moved, writes);
	};

	const liftOut = (
		id: BlockId,
		kind: string,
		{ keep = false, after = [] }: { keep?: boolean; after?: readonly BlockSpec[] } = {}
	): Prepared => {
		id = ref(id);
		kind = ref(kind);
		const specs = after.map(sanitizeSpec);
		const { parent, levels } = landingOf(id, kind, keep);
		return !positionOf(id) || collides(specs) || !canPlace([id], parent, () => kind)
			? REFUSED
			: splitOut([id], levels, specs, keep);
	};

	const duplicateBlock = (
		id: BlockId,
		freshId: (oldId: string, kind: 'block' | 'inline') => string = (_, kind) =>
			genId(kind === 'block' ? 'b' : 'i')
	): Prepared => {
		id = ref(id);
		const pos = positionOf(id);
		if (!pos) return REFUSED;
		const clone = (b: BlockId): BlockSpec | null => {
			const fresh = freshId(b, 'block');
			if (typeof fresh !== 'string') return null;
			const children = childrenIds(b).map(clone);
			if (children.includes(null)) return null;
			const data = c.blockDataOf(b);
			return {
				id: fresh,
				type: kindToCopy(b),
				...(data !== undefined && { data }),
				content: c.contentItems(b).map((item) => {
					if (item.kind !== 'inline') return item;
					const atom = freshId(item.id, 'inline');
					return { ...item, id: typeof atom === 'string' ? atom : genId('i') };
				}),
				children: children as BlockSpec[]
			};
		};
		const copy = clone(id);
		return copy ? insertBlocks({ parent: pos.parent, index: pos.index + 1 }, [copy]) : REFUSED;
	};

	// ── layout ops ───────────────────────────────────────────────
	const besideAt: LayoutOps['besideAt'] = (t, k) => getLayout()?.besideAt(t, k) ?? ref(t);
	const placeBeside: LayoutOps['placeBeside'] = (...a) => getLayout()?.placeBeside(...a) ?? REFUSED;
	const wrapInLayout: LayoutOps['wrapInLayout'] = (...a) =>
		getLayout()?.wrapInLayout(...a) ?? REFUSED;

	// ── split and merge ──────────────────────────────────────────
	const splitBlock = (id: BlockId, offset: number, newId: BlockId, tail?: SplitTail): Prepared => {
		id = ref(id);
		const born = ref(newId);
		const pos = positionOf(id);
		if (
			!pos ||
			isVoid(id) ||
			!rendersContent(id) ||
			!contentTarget(id) ||
			isCellKind(blockTypeOf(id)) ||
			born.includes('\u0000') ||
			c.hasBlock(born)
		)
			return REFUSED;
		const [at] = clamp(id, offset);
		const type = tail?.type ? ref(tail.type) : kindToCopy(id);
		const t = { type, data: tail ? tail.data && sanitizeWireJson(tail.data) : c.rawDataOf(id) };
		return plan(
			[born],
			[
				{
					op: 'splitBlock',
					id,
					offset: at,
					length: displayLength(id) - at,
					newId: born,
					tail: t,
					parent: pos.parent,
					index: pos.index + 1
				},
				...moveTo(childrenIds(id), born, 0)
			]
		);
	};

	const mergeBlocks = (fromId: BlockId, intoId: BlockId): Prepared => {
		const from = ref(fromId);
		const into = ref(intoId);
		if (!canMerge(from, into) || !contentTarget(into) || c.isSelfOrDescendant(into, from))
			return REFUSED;
		return plan(
			[into],
			emptied(
				[from],
				[mergeStep(from, into), ...settle(from, childrenIds(from), into)],
				landing(into)
			)
		);
	};

	const mergeUnnesting = (from: BlockId, into: BlockId): Prepared => {
		const pos = canMerge(from, into) ? positionOf(from) : null;
		if (!pos || !contentTarget(into)) return REFUSED;
		const kids = childrenIds(from);
		return plan(
			[into],
			[
				...moveTo(kids, pos.parent, pos.index + 1),
				...settle(from, kids, pos.parent),
				mergeStep(from, into)
			]
		);
	};

	const mergeEmptying = (
		from: BlockId | null,
		into: BlockId | null,
		container: BlockId | null
	): Prepared => {
		const out = from && into ? mergeUnnesting(from, into) : REFUSED;
		return 'writes' in out && container && !childrenIds(from!).length
			? plan(out.ids, emptyingAll([container], [from!], out.writes))
			: out;
	};

	const gone = (id: BlockId, container: BlockId): Prepared => {
		const writes = emptyingAll([container], [], []);
		return writes.length ? plan([id], writes) : REFUSED;
	};

	const mergeBackward = (id: BlockId): Prepared => {
		id = ref(id);
		const prev = c.previous(id);
		if (prev === null)
			return !childrenIds(id).length && !displayLength(id) ? mergeForward(id) : REFUSED;
		if (isContainer(prev) && !childrenIds(prev).length) return gone(id, prev);
		if (prev === parentOf(id)) {
			if (rp.isLayoutItem(prev)) {
				const layout = parentOf(prev)!;
				let into = c.previous(prev);
				if (into === layout) into = c.previous(layout);
				return mergeEmptying(id, into, prev);
			}
			if (isContainer(prev) && !insideIsland(prev)) {
				const slot = positionOf(prev)!;
				if (!fits(slot.parent, settledKind(prev, id, slot.parent))) return REFUSED;
				return plan(
					[id],
					emptyingAll(
						[prev],
						[id],
						[...moveTo([id], slot.parent, slot.index, 1), ...settle(prev, [id], slot.parent)],
						landing(slot.parent)
					)
				);
			}
		}
		return mergeUnnesting(id, prev);
	};

	const mergeForward = (id: BlockId): Prepared => {
		id = ref(id);
		let after = c.next(id);
		while (after !== null && isContainer(after)) {
			const first = childrenIds(after)[0];
			if (first === undefined) return gone(id, after);
			after = first;
		}
		return mergeEmptying(after, id, after && parentOf(after));
	};

	// ── block deletion ───────────────────────────────────────────
	const deleteBlocks = (
		ids: readonly BlockId[],
		subtree = false,
		filled?: BlockId | null
	): Prepared => {
		const set = new Set(ids.map(ref));
		if ([...set].some((id) => !live(id))) return REFUSED;
		const whole = (id: BlockId): void => {
			for (const kid of childrenIds(id)) (set.add(kid), whole(kid));
		};
		for (const id of [...set]) {
			if (subtree || rp.isTable(id) || rp.isTableRow(id)) whole(id);
			else if (rp.isLayout(id))
				for (const kid of childrenIds(id)) if (rp.isLayoutItem(kid)) set.add(kid);
		}
		const roots = [...set].filter((id) => !set.has(parentOf(id)!));
		const promoting = new Set<BlockId>();
		const members: BlockId[] = [];
		const writes = roots.flatMap((root) => {
			const parent = parentOf(root);
			const chunk: BlockId[] = [];
			const kept: { id: BlockId; from: BlockId }[] = [];
			const walk = (b: BlockId): void => {
				chunk.push(b);
				for (const kid of childrenIds(b))
					if (set.has(kid)) walk(kid);
					else kept.push({ id: kid, from: b });
			};
			walk(root);
			members.push(...chunk);
			if (kept.length) promoting.add(root);
			const item = parent === null ? undefined : rp.itemKindOf(parent);
			return [
				...kept.flatMap((k) =>
					settle(
						k.from,
						[k.id],
						item !== undefined && blockTypeOf(k.id) !== item ? parentOf(parent!) : parent
					)
				),
				deleting(root, chunk)
			];
		});
		const leaving = roots.filter((r) => !promoting.has(r));
		return plan(
			roots,
			emptyingAll(
				leaving.map(parentOf),
				leaving,
				writes,
				filled === undefined ? undefined : new Set([filled]),
				members
			)
		);
	};

	// ── meta and content ops ─────────────────────────────────────
	const dataSteps = (
		id: BlockId | undefined,
		inlineId: string | undefined,
		patches: DataPatch[]
	): PlanStep[] | null => {
		const writes = c.planData(id, inlineId, patches);
		if (writes === null) return null;
		if (!writes.length) return [];
		const offset = inlineId === undefined ? undefined : atomOf(id!, inlineId)?.at;
		return [
			{
				op: 'patchData',
				...(id !== undefined && { id }),
				...(inlineId !== undefined && { inlineId, offset }),
				ops: patches,
				writes
			}
		];
	};
	const leafSets = (data: unknown, current: unknown): DataPatch[] => {
		const out: DataPatch[] = [];
		const walk = (v: unknown, at: unknown, path: string[]): void => {
			if (isRecord(v) && Object.keys(v).length && (!path.length || isRecord(at)))
				for (const [k, x] of Object.entries(v))
					walk(x, isRecord(at) ? at[k] : undefined, [...path, k]);
			else if (path.length) out.push({ path, value: v });
		};
		walk(sanitizeWireJson(data), current, []);
		return out;
	};
	const retypeSteps = (id: BlockId, type: string): PlanStep[] => {
		const pos = positionOf(id);
		const steps = setType(id, type);
		const moved = childrenIds(id);
		const to = roles.of(type);
		if (isLines(id) && !to.island && !to.childless)
			return [
				...steps,
				...moved.flatMap((k) => {
					const kind = leavingIsland(id, blockTypeOf(k), to.child);
					return kind === undefined ? [] : setType(k, kind);
				})
			];
		return !to.childless || !moved.length || !pos
			? steps
			: [...steps, ...settle(id, moved, pos.parent)];
	};
	const setBlockType = (id: BlockId, type: string): Prepared => (
		(id = ref(id)),
		live(id) ? plan([id], retypeSteps(id, ref(type))) : REFUSED
	);
	const patchData = (target: DataTarget, patches: readonly DataPatch[]): Prepared => {
		if (
			!Array.isArray(patches) ||
			!patches.every(
				(p) =>
					Array.isArray(p?.path) &&
					p.path.every((k: unknown) => typeof k === 'string') &&
					(p.path.length > 0 || p.value === undefined || isRecord(p.value))
			)
		)
			return REFUSED;
		const clean = patches.map(({ path, value, splice, order }) =>
			sanitizeWireJson({
				path,
				...(value !== undefined && { value }),
				...(splice !== undefined && { splice }),
				...(order !== undefined && { order })
			})
		);
		const id =
			target === null ? undefined : ref(typeof target === 'string' ? target : target.block);
		const inlineId = typeof target === 'object' && target ? ref(target.atom) : undefined;
		if (inlineId !== undefined ? !atomOf(id!, inlineId) : id !== undefined && !live(id))
			return REFUSED;
		const steps = dataSteps(id, inlineId, clean);
		return steps ? plan(id === undefined ? [] : [id], steps) : REFUSED;
	};
	const setBlock = (
		id: BlockId,
		value: {
			type?: string;
			data?: Record<string, unknown>;
			content?: (ContentItem | JSONText | JSONInlineBlock)[];
			children?: (BlockSpec | JSONBlock)[];
		}
	): Prepared => {
		id = ref(id);
		const content = value.content?.map(sanitizeContentItem);
		const children = value.children?.map((child) => sanitizeSpec(child));
		if (!live(id) || (content !== undefined && !contentTarget(id))) return REFUSED;
		const type = value.type === undefined ? undefined : ref(value.type);
		if (children?.length && (type === undefined ? isVoid(id) : roles.of(type).childless))
			return REFUSED;
		if (children !== undefined && collides(children)) return refused('id-collision');
		const data =
			value.data === undefined
				? []
				: dataSteps(id, undefined, leafSets(value.data, c.blockDataOf(id)));
		if (!data) return REFUSED;
		const writes: PlanStep[] = [
			...(type === undefined
				? []
				: children === undefined
					? retypeSteps(id, type)
					: setType(id, type)),
			...data
		];
		if (content !== undefined) {
			writes.push(...cutText(id, 0, displayLength(id)));
			writeContent(writes, id, 0, content);
		}
		if (children !== undefined) {
			for (const kid of childrenIds(id)) writes.push(remove(kid));
			writes.push(...insertAt(id, 0, children));
		}
		return plan([id], writes);
	};

	const onContent = (id: BlockId, fn: (id: BlockId) => PlanStep[]): Prepared => (
		(id = ref(id)),
		contentTarget(id) ? plan([id], fn(id)) : REFUSED
	);
	const insertText = (
		id: BlockId,
		offset: number,
		text: string,
		marks?: Record<string, unknown>
	): Prepared =>
		onContent(id, (bid) => {
			const clean = ref(text);
			return clean
				? [
						{
							op: 'insertText',
							id: bid,
							offset: clamp(bid, offset)[0],
							text: clean,
							marks: marks && sanitizeWireJson(marks)
						}
					]
				: [];
		});
	const deleteText = (id: BlockId, offset: number, length: number): Prepared =>
		onContent(id, (bid) => {
			const [at, end] = clamp(bid, offset, length);
			return cutText(bid, at, end - at);
		});
	const formatRange = (
		id: BlockId,
		offset: number,
		length: number,
		marks: Record<string, unknown>
	): Prepared =>
		onContent(id, (bid) => {
			const clean = sanitizeWireJson(marks);
			const [at, end] = clamp(bid, offset, length);
			const differs = textIn(bid, at, end).some((item) =>
				Object.keys(clean).some((k) => !jsonEquals(item.marks?.[k] ?? null, clean[k] ?? null))
			);
			return differs
				? [{ op: 'formatRange', id: bid, offset: at, length: end - at, marks: clean }]
				: [];
		});
	const clearMarks = (id: BlockId, offset: number, length: number): Prepared => {
		const clears: JsonObj = {};
		for (const item of textIn(ref(id), offset, offset + length))
			for (const k of Object.keys(item.marks ?? {})) clears[k] = null;
		return formatRange(id, offset, length, clears);
	};
	const insertInline = (id: BlockId, offset: number, atom: NewInline): Prepared =>
		onContent(id, (bid) => [
			{
				op: 'insertInline',
				id: bid,
				offset: clamp(bid, offset)[0],
				atom: sanitizeContentItem(atom) as InlineSpec
			}
		]);
	const removeInline = (id: BlockId, inlineId: string): Prepared => {
		id = ref(id);
		inlineId = ref(inlineId);
		const atom = atomOf(id, inlineId);
		return atom ? plan([id], [{ op: 'removeInline', id, offset: atom.at, inlineId }]) : REFUSED;
	};

	// ── range deletion ───────────────────────────────────────────
	const delRange = (
		from: DocPosition,
		to: DocPosition,
		view: RangeView,
		keepHead: boolean,
		headSpent = false
	): Prepared => {
		const holds = (id: BlockId) => contentTarget(id) && rendersContent(id);
		const [sb, eb] = [ref(from.block), ref(to.block)];
		if (!holds(sb) || !holds(eb)) return REFUSED;
		let s: DocPosition = { block: sb, offset: clamp(sb, from.offset)[0] };
		let e: DocPosition = { block: eb, offset: clamp(eb, to.offset)[0] };
		const { ids, at } = c.orderInfo();
		let [atS, atE] = [at.get(sb)!, at.get(eb)!];
		if (atS > atE || (sb === eb && s.offset > e.offset)) [s, e, atS, atE] = [e, s, atE, atS];
		const [S, E] = [s.block, e.block];
		if (S === E) return plan([S], cutText(S, s.offset, e.offset - s.offset), s);
		if (rp.isTableCell(S) || rp.isTableCell(E)) return getTable()?.inTables(s, e, view) ?? REFUSED;

		const chain = ancestorsOf(E);
		const headDies = !keepHead && s.offset === 0;
		const goneHead = new Set(headDies || headSpent ? [S] : []);
		const between = ids.slice(atS + 1, atE).filter((id) => !view.hidden?.(id, goneHead));
		const lenE = displayLength(E);
		const tailDies = e.offset === lenE;
		const merges = !headDies && !tailDies && canMerge(E, S);
		const tailGone = tailDies || merges;

		const partial = chain.filter(
			(a) => (a === (headDies ? S : null) || between.includes(a)) && !isContainer(a)
		);
		const top = partial.at(-1);
		const sealed = top !== undefined && chain.slice(0, chain.indexOf(top) + 1).some(isIsland);
		const spared = new Set(sealed ? chain : []);
		const doomed = new Set(between.filter((id) => !spared.has(id) && !chain.includes(id)));
		if (!sealed) partial.forEach((a) => doomed.add(a));
		if (headDies && !spared.has(S)) doomed.add(S);
		if (tailDies) doomed.add(E);

		const home = sealed || top === undefined ? (tailGone ? E : undefined) : top;
		const rescued = home === undefined ? [] : tailGone ? childrenIds(E) : [E];
		for (let cur = E; home !== undefined && cur !== home; cur = parentOf(cur)!) {
			const sibs = childrenIds(parentOf(cur));
			rescued.push(...sibs.slice(sibs.indexOf(cur) + 1));
		}
		const dest = home === undefined || !rescued.length ? null : positionOf(home)!;

		const gone = (id: BlockId) => doomed.has(id) || (merges && id === E);
		const dies = (id: BlockId) => emptiable(id) || (isIsland(id) && !rendersContent(id));
		for (const id of [...doomed, ...(merges ? [E] : [])])
			for (
				let cur = parentOf(id);
				cur !== null &&
				!gone(cur) &&
				dies(cur) &&
				cur !== dest?.parent &&
				childrenIds(cur).every(gone);
				cur = parentOf(cur)
			)
				doomed.add(cur);
		const island = islandOf(S);
		if (
			!keepHead &&
			island !== null &&
			isLines(island) &&
			doomed.has(island) &&
			chain.includes(island)
		)
			return delRange(from, to, view, true, headDies);

		const writes: PlanStep[] = [];
		if (!doomed.has(S)) writes.push(...cutText(S, s.offset, displayLength(S) - s.offset));
		if (!gone(E)) writes.push(...cutText(E, 0, e.offset));
		if (dest) {
			writes.push(...moveTo(rescued, dest.parent, dest.index + 1));
			for (const id of rescued) writes.push(...settle(parentOf(id), [id], dest.parent));
		}
		if (merges)
			writes.push(
				{ op: 'mergeBlocks', from: E, into: S, at: s.offset, length: lenE },
				...cutText(S, s.offset, e.offset)
			);
		const kept = [...rescued, ...(merges ? [E] : [])];
		for (const id of doomed) if (!doomed.has(parentOf(id)!)) writes.push(remove(id, kept));
		const allGone = new Set(doomed);
		if (merges) allGone.add(E);
		writes.push(...dissolving(allGone, rescued, writes));

		let caret: DocPosition | null = null;
		if (!doomed.has(S)) caret = s;
		else if (!gone(E)) caret = { block: E, offset: 0 };
		else {
			const survives = (id: BlockId | null): boolean =>
				id === null || rescued.includes(id) || (!gone(id) && survives(parentOf(id)));
			const shown = (id: BlockId) => survives(id) && holds(id) && !view.hidden?.(id, allGone);
			const prev = ids.slice(0, atE).findLast(shown);
			if (prev !== undefined) caret = { block: prev, offset: displayLength(prev) };
			else {
				const after = ids.slice(atE + 1).find(shown);
				if (after !== undefined) caret = { block: after, offset: 0 };
			}
		}
		return caret ? plan([caret.block], writes, caret) : delRange(from, to, view, true, headDies);
	};

	// ── flow placement ───────────────────────────────────────────
	const plainLine = (l: FlowLine): FlowLine[] => [
		...(!l.type || roles.of(l.type).rendersContent ? [{ id: l.id, content: l.content }] : []),
		...(l.children ?? []).flatMap(plainLine)
	];
	const endOf = placedEnd(roles.of);
	const endOfList = (list: readonly BlockSpec[]) => (list.length ? endOf(list.at(-1)!) : undefined);

	const insertFlow = (target: FlowTarget, flow: Flow, view: FlowView = {}): Prepared => {
		const tbl = getTable();
		let lines: FlowLine[] = flow.lines.flatMap((l) => {
			const s = sanitizeSpec({ ...l, type: l.type ?? '' });
			const line: FlowLine = { ...s, type: s.type || undefined };
			return tbl ? tbl.unbare(line, null) : [line];
		});
		if (!lines.length) return plan([], []);
		const unwrap = (at: BlockId | null) => {
			const lay = at !== null && insideItem(at) && getLayout();
			if (lay) lines = lines.flatMap(lay.unwrapLayout);
		};
		const fit = (parent: BlockId | null, kind: string | undefined) =>
			fitted(
				parent,
				parent !== null && kind !== undefined && kind === view.itemKind?.(parent)
					? defaultChild(parent)
					: kind
			);
		const specs = (parent: BlockId | null, of: FlowLine[] = lines): BlockSpec[] =>
			of.map((l) => ({ ...l, type: fit(parent, l.type) ?? defaultChild(parent) }));
		const atSlot = (dest: Destination, pre: readonly PlanStep[]): Prepared => {
			const placed = specs(dest.parent);
			const p = insertBlocks(dest, placed);
			const last = lines.at(-1)!;
			return 'writes' in p
				? plan(
						p.ids,
						[...p.writes, ...pre],
						endOfList(placed) ?? { block: last.id, offset: lengthOf(last) }
					)
				: p;
		};
		if ('replace' in target || 'slot' in target) {
			let slot: Destination;
			let pre: readonly PlanStep[] = [];
			if ('slot' in target) slot = target.slot;
			else {
				const at = c.orderInfo().at;
				const first = target.replace
					.filter((id) => at.has(id))
					.sort((a, b) => at.get(a)! - at.get(b)!)[0];
				if (first === undefined) return REFUSED;
				const del = deleteBlocks(target.replace, false, parentOf(first));
				if (!('writes' in del)) return del;
				slot = positionOf(first)!;
				pre = del.writes;
			}
			unwrap(slot.parent);
			if (!lines.length) return plan([], []);
			if (slot.parent !== null && isLines(slot.parent)) {
				const shown = lines.flatMap(plainLine);
				lines = shown.length ? shown : [{ id: lines[0]!.id, content: [] }];
			}
			return atSlot(slot, pre);
		}
		const B = ref(target.block);
		if (!contentTarget(B) || !rendersContent(B)) return REFUSED;
		const len = displayLength(B);
		const [o] = clamp(B, target.offset);
		const { parent, index } = positionOf(B)!;
		unwrap(B);
		const empty = !len && !childrenIds(B).length;
		const inLines = parent !== null && isLines(parent);
		const cell = rp.isTableCell(B);
		if (inLines || cell) lines = lines.flatMap(plainLine);
		const apart = (l: FlowLine, under: BlockId | null) => {
			const kind = l.type && fit(under, l.type);
			const role = kind ? roles.of(kind) : undefined;
			return !!role && (!role.rendersContent || role.childless || role.island);
		};
		const header = view.header?.(B);
		const shut = header === 'closed';
		const inside =
			o === len && !inLines && !flow.whole && header === true && !(empty && apart(lines[0]!, B));
		const home = inside ? B : parent;
		if (!lines.length) return plan([B], [], { block: B, offset: o });
		if (flow.whole && !inLines && !cell)
			return atSlot({ parent, index: index + 1 }, empty ? [remove(B)] : []);
		if (isVoid(B) || cell) {
			const br = { kind: 'text' as const, text: '\n' };
			lines = [
				{
					id: lines[0]!.id,
					content: lines.flatMap((l, i) => [...(i ? [br] : []), ...(l.content ?? [])])
				}
			];
		}
		if (shut && lines[0]!.children?.length && !apart(lines[0]!, home))
			lines = [{ ...lines[0]!, children: undefined }, ...lines[0]!.children!, ...lines.slice(1)];
		const first = lines[0]!;
		const lastLine = lines.at(-1)!;
		const joinsHead = !apart(first, home);
		const joinsTail = lines.length > 1 && !apart(lastLine, home);
		const all = specs(home);
		const placed = all.slice(joinsHead ? 1 : 0, joinsTail ? -1 : undefined);
		const ids = specIds(placed);
		if (collides([...(joinsHead ? (first.children ?? []) : []), ...all.slice(joinsHead ? 1 : 0)]))
			return REFUSED;
		const writes: PlanStep[] = [];
		const kids = (to: BlockId, l?: FlowLine, moved: BlockId[] = []) => {
			const lead = l?.children ?? [];
			writes.push(...insertAt(to, 0, lead));
			if (moved.length)
				writes.push({ op: 'moveBlocks', ids: moved, parent: to, index: lead.length });
		};
		const join = (l: FlowLine, at: number): number => {
			const end = writeContent(writes, B, at, l.content);
			const kind = l.type && fit(parent, l.type);
			if (!len && !header && kind && kind === l.type)
				writes.push(
					...setType(B, kind),
					...(dataSteps(B, undefined, [{ path: [], value: l.data ?? {} }]) ?? [])
				);
			if (!shut) kids(B, l);
			return end;
		};
		const place = (at: number, split?: BlockId) =>
			writes.push(...insertAt(home, at, placed, split));
		const slot = inside ? (joinsHead ? (first.children?.length ?? 0) : 0) : index + 1;
		const end = endOfList(placed);

		if (!joinsHead && !o && !inside) {
			place(index);
			if (joinsTail) {
				const at = join(lastLine, 0);
				const after = shut ? specs(parent, lastLine.children ?? []) : [];
				writes.push(...insertAt(parent, index + placed.length + 1, after));
				return plan(
					[...ids, B, ...specIds(after)],
					writes,
					endOfList(after) ?? { block: B, offset: at }
				);
			}
			return empty && end
				? plan(ids, [...writes, remove(B)], end)
				: plan([...ids, B], writes, end ?? { block: B, offset: 0 });
		}
		const head = joinsHead ? join(first, o) : o;
		if (lines.length === 1 && joinsHead) return plan([B], writes, { block: B, offset: head });
		const moved = inside ? [] : childrenIds(B).filter((id) => !view.hidden?.(id));
		if (!joinsTail && o === len && !moved.length && end) {
			place(slot);
			return plan([B, ...ids], writes, end);
		}
		const T = joinsTail ? lastLine.id : genId('b');
		const lastType = joinsTail && lastLine.type && fit(home, lastLine.type);
		const tail = lastType
			? { type: lastType, data: lastLine.data }
			: (!joinsTail && o === len && !moved.length) || inside
				? { type: defaultChild(home), data: {} }
				: { type: kindToCopy(B), data: c.blockDataOf(B) };
		writes.push({
			op: 'splitBlock',
			id: B,
			offset: head,
			length: len - o,
			newId: T,
			tail,
			parent: home,
			index: slot
		});
		kids(T, joinsTail ? lastLine : undefined, moved);
		place(slot, T);
		return plan(
			[B, ...ids, T],
			writes,
			joinsTail
				? { block: T, offset: writeContent(writes, T, 0, lastLine.content) }
				: (end ?? { block: T, offset: 0 })
		);
	};

	type RangeOp = (from: DocPosition, to: DocPosition, view?: RangeView) => Prepared;
	const rangeOp =
		(keepHead: boolean): RangeOp =>
		(from, to, view = {}) =>
			delRange(from, to, view, keepHead);
	const prepare = {
		insertBlocks,
		moveBlocks,
		unNestBlocks,
		unNestBlock: (id: BlockId): Prepared => unNestBlocks([id]),
		nestBlock: (id: BlockId, parent: BlockId): Prepared => {
			const at = nestParent([ref(id)], ref(parent));
			return moveBlocks([id], { parent: at, index: childrenIds(at).length });
		},
		liftOut,
		duplicateBlock,
		placeBeside,
		wrapInLayout,
		splitBlock,
		mergeBlocks,
		mergeBackward,
		mergeForward,
		deleteBlocks: (ids: readonly BlockId[]): Prepared => deleteBlocks(ids),
		deleteBlock: (id: BlockId, opts: { keepChildren?: boolean } = {}): Prepared =>
			deleteBlocks([id], opts.keepChildren === false),
		setBlockType,
		patchData,
		setBlock,
		insertText,
		deleteText,
		formatRange,
		clearMarks,
		insertInline,
		removeInline,
		insertFlow,
		deleteRange: rangeOp(false),
		replaceRange: rangeOp(true)
	};
	const compose = (...parts: Prepared[]): Prepared =>
		parts.find((p) => !('writes' in p)) ?? {
			...plan(
				(parts as Plan[]).flatMap((p) => p.ids),
				(parts as Plan[]).flatMap((p) => p.writes)
			),
			version: Math.min(...(parts as Plan[]).map((p) => p.version))
		};
	const publicPreds = {
		isVoid,
		isIsland,
		isLines,
		isLayout: rp.isLayout,
		isLayoutItem: rp.isLayoutItem,
		islandOf,
		isTable: rp.isTable,
		isTableRow: rp.isTableRow,
		isTableCell: rp.isTableCell,
		tableOf: rp.tableOf,
		insideIsland
	};
	const api = {
		besideAt,
		canPlace,
		canMerge,
		fits,
		nestParent,
		landingOf,
		compose,
		prepare
	};

	return {
		preds: rp,
		publicPreds,
		api,
		plan,
		defaultChild,
		...api
	};
};

export type DocOps = ReturnType<typeof docOps>;
