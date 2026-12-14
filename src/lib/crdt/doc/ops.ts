import { entries, isArr, isString, keys, max, min, newSet } from '../../utils/collections.js';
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

export const rolePreds = <V = never>(
	roles: DisplayRoles,
	blockTypeOf: (id: BlockId) => string | undefined,
	parentOf: (id: BlockId) => BlockId | null,
	ancestorsOf: (id: BlockId, v?: V) => BlockId[],
	childrenIds: (parent: BlockId | null) => BlockId[]
) => {
	const kindOf = (id: BlockId) => {
		const t = blockTypeOf(id);
		return t === undefined ? undefined : roles.of(t);
	};
	const has = (k: 'childless' | 'island' | 'line' | 'layout' | 'table') => (id: BlockId) =>
		!!kindOf(id)?.[k];
	const isIsland = has('island');
	const isLines = has('line');
	const islandOf = (id: BlockId, v?: V) => ancestorsOf(id, v).find(isIsland) ?? null;
	const childOf =
		(prop: 'layout' | 'table') =>
		(id: BlockId): boolean => {
			const p = parentOf(id);
			return p != null && blockTypeOf(id) === kindOf(p)?.[prop];
		};
	const isLayout = has('layout');
	const isLayoutItem = childOf('layout');
	const holdsLayout = (id: BlockId): boolean => isLayout(id) || childrenIds(id).some(holdsLayout);
	const isTable = has('table');
	const decl =
		(prop: 'rows' | 'cells') =>
		(t: string | undefined): boolean =>
			t !== undefined && roles.declared()[prop].has(t);
	const isTableRow = childOf('table');
	const isTableCell = (id: BlockId) => {
		const row = parentOf(id);
		return row != null && isTableRow(row) && blockTypeOf(id) === kindOf(row)!.child;
	};
	return {
		kindOf,
		isVoid: has('childless'),
		isIsland,
		isLines,
		islandOf,
		insideIsland: (id: BlockId, v?: V) => islandOf(id, v) !== null,
		isLine: (id: BlockId) => {
			const p = parentOf(id);
			return p != null && isLines(p);
		},
		itemKindOf: (id: BlockId) => kindOf(id)?.layout,
		isLayout,
		isLayoutItem,
		holdsLayout,
		insideItem: (id: BlockId, v?: V) => isLayoutItem(id) || ancestorsOf(id, v).some(isLayoutItem),
		isTable,
		isRowKind: decl('rows'),
		isCellKind: decl('cells'),
		isTableRow,
		isTableCell,
		tableOf: (id: BlockId): BlockId | null =>
			isTable(id)
				? id
				: isTableRow(id)
					? parentOf(id)
					: isTableCell(id)
						? parentOf(parentOf(id)!)
						: null
	};
};
export type RolePreds<V = any> = ReturnType<typeof rolePreds<V>>;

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
	parentOf: (id: BlockId) => BlockId | null;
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
export const docOps = (c: OpsHost & RolePreds) => {
	const {
		roles,
		orderInfo,
		displayType,
		collides,
		blockTypeOf,
		blockDataOf,
		childrenIds,
		positionOf,
		parentOf,
		ancestorsOf,
		previous,
		displayLength,
		contentItems,
		live,
		contentTarget,
		isVoid,
		isIsland,
		isLines,
		isLine,
		islandOf,
		insideIsland,
		isLayoutItem,
		insideItem,
		isCellKind,
		isTableCell
	} = c;
	const chainOf = (id: BlockId | null): BlockId[] => (id === null ? [] : [id, ...ancestorsOf(id)]);
	const specIds = (list: readonly BlockSpec[]) => list.map((s) => s.id);
	const roleOfId = (id: BlockId) => roles.of(blockTypeOf(id) ?? '');
	const isContainer = (id: BlockId): boolean => roleOfId(id).container;
	const rendersContent = (id: BlockId): boolean => roleOfId(id).rendersContent;
	const holds = (id: BlockId): boolean => contentTarget(id) && rendersContent(id);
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
		if (!list.length || newSet(list).size !== list.length) return false;
		const to = parent == null ? parent : ref(parent);
		for (const id of list) {
			const t = blockTypeOf(id);
			if (
				!live(id) ||
				insideIsland(id) ||
				isCellKind(t) ||
				(to !== undefined && c.isRowKind(t) && (to === null || parentOf(id) !== to))
			)
				return false;
		}
		if (to == null) return true;
		return (
			live(to) &&
			!isVoid(to) &&
			list.every((id) => parentOf(id) === to || fits(to, kindOf(id))) &&
			!(insideItem(to) && list.some(c.holdsLayout)) &&
			!chainOf(to).some((a) => isIsland(a) || list.includes(a))
		);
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
		const ok = (id: BlockId) => live(id) && !isVoid(id) && !isCellKind(blockTypeOf(id));
		if (
			fromId === intoId ||
			!ok(fromId) ||
			!ok(intoId) ||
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
		c.storedType(id) === value && (displayType(id) ?? value) === value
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
						const shown = displayType(id);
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
	const landing = (parent: BlockId | null): Set<BlockId | null> => newSet(chainOf(parent));
	const deleting = (id: BlockId, removes: BlockId[]): PlanStep => ({
		op: 'deleteBlock',
		id,
		marks: [...newSet(removes.flatMap(c.displaysOf))],
		removes
	});
	const remove = (id: BlockId, kept: readonly BlockId[] = []): PlanStep => {
		const removes: BlockId[] = [];
		const skip = newSet(kept);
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
				inst = f ? f(c, helpers) : null;
			}
			return inst;
		};
	};
	const dissolving: LayoutOps['dissolving'] = (g, l, w) => getLayout()?.dissolving(g, l, w) ?? [];
	const emptyingAll = (
		from: readonly (BlockId | null)[],
		leaving: readonly BlockId[],
		writes: readonly PlanStep[],
		kept: ReadonlySet<BlockId | null> = newSet(),
		removed: readonly BlockId[] = []
	): PlanStep[] => {
		const gone = newSet<BlockId>(leaving);
		const tops: BlockId[] = [];
		const deepest = [...newSet(from)]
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
	const isPlan = (p: Prepared): p is Plan => 'writes' in p;
	const insText = (
		id: BlockId,
		offset: number,
		text: string,
		marks?: Record<string, unknown>
	): PlanStep => ({ op: 'insertText', id, offset, text, marks });
	const insInline = (id: BlockId, offset: number, atom: InlineSpec): PlanStep => ({
		op: 'insertInline',
		id,
		offset,
		atom
	});
	const splitStep = (
		id: BlockId,
		offset: number,
		length: number,
		newId: BlockId,
		tail: SplitTail,
		parent: BlockId | null,
		index: number
	): PlanStep => ({ op: 'splitBlock', id, offset, length, newId, tail, parent, index });
	const mergeStep = (
		from: BlockId,
		into: BlockId,
		at = displayLength(into),
		length = displayLength(from)
	): PlanStep => ({ op: 'mergeBlocks', from, into, at, length });
	const clamp = (id: BlockId, offset: number): number => max(0, min(offset, displayLength(id)));
	const spans = (id: BlockId) => {
		let end = 0;
		return contentItems(id).map((item) => {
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
			if (item.kind === 'inline') writes.push(insInline(id, at++, item));
			else if (item.text) {
				writes.push(insText(id, at, item.text, item.marks));
				at += item.text.length;
			}
		return at;
	};

	// ── placement ops ────────────────────────────────────────────
	const insertBlocks = (dest: Destination, specs: readonly (BlockSpec | JSONBlock)[]): Prepared => {
		const parent = ref(dest.parent);
		const clean = specs.map(sanitizeSpec);
		if (parent !== null && (isVoid(parent) || isLine(parent))) return REFUSED;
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
					emptied(moved, moveTo(moved, parent, dest.index), newSet([...moved, ...landing(parent)]))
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
		const sids = specIds(specs);
		const placed = [...moved, ...sids];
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
					data: blockDataOf(level) ?? {}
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
		const lvl0 = levels[0]!;
		const kids0 = childrenIds(lvl0);
		const home = kids0.indexOf(last) + 1;
		const kept = keep && !outside;
		const runs: BlockId[][] = [];
		for (const id of moved) {
			const run = runs.at(-1);
			if (run && kids0.indexOf(run.at(-1)!) + 1 === kids0.indexOf(id)) run.push(id);
			else runs.push([id]);
		}
		const ins0 = (s: BlockSpec[]) => insertAt(lvl0, home, s);
		const writes: PlanStep[] = [
			...ins0(specs),
			...(head ? ins0([head]) : []),
			...place(sids, kept ? nextBlock! : last, kept ? PART.kept : PART.after),
			...runs.reverse().flatMap((run) => place(run, run[0]!, PART.self)),
			...(head ? place([head.id], moved[0] ?? last, keep ? PART.with : PART.head) : [])
		];
		for (const { spec, kids, inner } of heads.reverse())
			writes.push(
				...moveTo(kids, spec.id, 0),
				...(inner ? insertAt(spec.id, kids.length, [inner]) : [])
			);
		writes.push(...retype);
		return plan(placed, emptyingAll([lvl0], moved, writes, landing(parent)));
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

	// ── layout ops ───────────────────────────────────────────────
	const besideAt: LayoutOps['besideAt'] = (t, k) => getLayout()?.besideAt(t, k) ?? ref(t);

	// ── split and merge ──────────────────────────────────────────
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
		return isPlan(out) && container && !childrenIds(from!).length
			? plan(out.ids, emptyingAll([container], [from!], out.writes))
			: out;
	};

	const gone = (id: BlockId, container: BlockId): Prepared => {
		const writes = emptyingAll([container], [], []);
		return writes.length ? plan([id], writes) : REFUSED;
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
		const set = newSet(ids.map(ref));
		const base = [...set];
		if (base.some((id) => !live(id))) return REFUSED;
		const whole = (id: BlockId): void => {
			for (const kid of childrenIds(id)) (set.add(kid), whole(kid));
		};
		for (const id of base) {
			if (subtree || c.isTable(id) || c.isTableRow(id)) whole(id);
			else if (c.isLayout(id))
				for (const kid of childrenIds(id)) if (isLayoutItem(kid)) set.add(kid);
		}
		const roots = [...set].filter((id) => !set.has(parentOf(id)!));
		const leaving: BlockId[] = [];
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
			if (!kept.length) leaving.push(root);
			const item = parent === null ? undefined : c.itemKindOf(parent);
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
		return plan(
			roots,
			emptyingAll(
				leaving.map(parentOf),
				leaving,
				writes,
				filled === undefined ? undefined : newSet([filled]),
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
			if (isRecord(v) && keys(v).length && (!path.length || isRecord(at)))
				for (const [k, x] of entries(v)) walk(x, isRecord(at) ? at[k] : undefined, [...path, k]);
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
			steps.push(
				...moved.flatMap((k) => {
					const kind = leavingIsland(id, blockTypeOf(k), to.child);
					return kind === undefined ? [] : setType(k, kind);
				})
			);
		else if (to.childless && moved.length && pos) steps.push(...settle(id, moved, pos.parent));
		return steps;
	};

	const onContent = (id: BlockId, fn: (id: BlockId) => PlanStep[]): Prepared => (
		(id = ref(id)),
		contentTarget(id) ? plan([id], fn(id)) : REFUSED
	);
	const formatRange = (
		id: BlockId,
		offset: number,
		length: number,
		marks: Record<string, unknown>
	): Prepared =>
		onContent(id, (bid) => {
			const clean = sanitizeWireJson(marks);
			const at = clamp(bid, offset);
			const end = clamp(bid, at + max(0, length));
			const differs = textIn(bid, at, end).some((item) =>
				keys(clean).some((k) => !jsonEquals(item.marks?.[k] ?? null, clean[k] ?? null))
			);
			return differs
				? [{ op: 'formatRange', id: bid, offset: at, length: end - at, marks: clean }]
				: [];
		});

	const atPos = (block: BlockId, offset = 0): DocPosition => ({ block, offset });

	// ── range deletion ───────────────────────────────────────────
	const delRange = (
		from: DocPosition,
		to: DocPosition,
		view: RangeView,
		keepHead: boolean,
		headSpent = false
	): Prepared => {
		const sb = ref(from.block);
		const eb = ref(to.block);
		if (!holds(sb) || !holds(eb)) return REFUSED;
		let s = atPos(sb, clamp(sb, from.offset));
		let e = atPos(eb, clamp(eb, to.offset));
		const { ids, at } = orderInfo();
		let atS = at.get(sb)!;
		let atE = at.get(eb)!;
		if (atS > atE || (sb === eb && s.offset > e.offset)) [s, e, atS, atE] = [e, s, atE, atS];
		const S = s.block;
		const E = e.block;
		if (S === E) return plan([S], cutText(S, s.offset, e.offset - s.offset), s);
		if (isTableCell(S) || isTableCell(E)) return getTable()?.inTables(s, e, view) ?? REFUSED;

		const chain = ancestorsOf(E);
		const chainSet = newSet(chain);
		const headDies = !keepHead && s.offset === 0;
		const goneHead = newSet(headDies || headSpent ? [S] : []);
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
		const doomed = newSet(between.filter((id) => !chainSet.has(id)));
		if (!sealed) for (const a of partial) doomed.add(a);
		if (headDies && !(sealed && chainSet.has(S))) doomed.add(S);
		if (tailDies) doomed.add(E);

		const home = sealed || top === undefined ? (tailGone ? E : undefined) : top;
		const rescued = home === undefined ? [] : tailGone ? childrenIds(E) : [E];
		for (let cur = E; home !== undefined && cur !== home; cur = parentOf(cur)!) {
			const sibs = childrenIds(parentOf(cur));
			rescued.push(...sibs.slice(sibs.indexOf(cur) + 1));
		}
		const dest = home === undefined || !rescued.length ? null : positionOf(home)!;

		const allGone = newSet(doomed);
		if (merges) allGone.add(E);
		const dies = (id: BlockId) => emptiable(id) || (isIsland(id) && !rendersContent(id));
		for (const id of allGone)
			for (
				let cur = parentOf(id);
				cur !== null &&
				!allGone.has(cur) &&
				dies(cur) &&
				cur !== dest?.parent &&
				childrenIds(cur).every((k) => allGone.has(k));
				cur = parentOf(cur)
			)
				(doomed.add(cur), allGone.add(cur));
		const island = islandOf(S);
		if (
			!keepHead &&
			island !== null &&
			isLines(island) &&
			doomed.has(island) &&
			chainSet.has(island)
		)
			return delRange(from, to, view, true, headDies);

		const writes: PlanStep[] = [];
		if (!doomed.has(S)) writes.push(...cutText(S, s.offset, displayLength(S) - s.offset));
		if (!allGone.has(E)) writes.push(...cutText(E, 0, e.offset));
		if (dest) {
			writes.push(...moveTo(rescued, dest.parent, dest.index + 1));
			for (const id of rescued) writes.push(...settle(parentOf(id), [id], dest.parent));
		}
		if (merges) writes.push(mergeStep(E, S, s.offset, lenE), ...cutText(S, s.offset, e.offset));
		const kept = merges ? [...rescued, E] : rescued;
		for (const id of doomed) if (!doomed.has(parentOf(id)!)) writes.push(remove(id, kept));
		writes.push(...dissolving(allGone, rescued, writes));

		let caret: DocPosition | null = !doomed.has(S) ? s : !allGone.has(E) ? atPos(E) : null;
		if (!caret) {
			const survives = (id: BlockId | null): boolean =>
				id === null || rescued.includes(id) || (!allGone.has(id) && survives(parentOf(id)));
			const shown = (id: BlockId) => survives(id) && holds(id) && !view.hidden?.(id, allGone);
			const prev = ids.slice(0, atE).findLast(shown);
			const hit = prev ?? ids.slice(atE + 1).find(shown);
			if (hit !== undefined) caret = atPos(hit, prev !== undefined ? displayLength(prev) : 0);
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
			const at = nestParent([id], parent);
			return moveBlocks([id], { parent: at, index: childrenIds(at).length });
		},
		liftOut: (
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
		},
		duplicateBlock: (
			id: BlockId,
			freshId: (oldId: string, kind: 'block' | 'inline') => string = (_, kind) =>
				genId(kind === 'block' ? 'b' : 'i')
		): Prepared => {
			id = ref(id);
			const pos = positionOf(id);
			if (!pos) return REFUSED;
			const clone = (b: BlockId): BlockSpec | null => {
				const fresh = freshId(b, 'block');
				if (!isString(fresh)) return null;
				const children = childrenIds(b).map(clone);
				if (children.includes(null)) return null;
				const data = blockDataOf(b);
				return {
					id: fresh,
					type: kindToCopy(b),
					...(data !== undefined && { data }),
					content: contentItems(b).map((item) => {
						if (item.kind !== 'inline') return item;
						const atom = freshId(item.id, 'inline');
						return { ...item, id: isString(atom) ? atom : genId('i') };
					}),
					children: children as BlockSpec[]
				};
			};
			const copy = clone(id);
			return copy ? insertBlocks({ parent: pos.parent, index: pos.index + 1 }, [copy]) : REFUSED;
		},
		placeBeside: (
			ids: readonly BlockId[],
			target: BlockId,
			side: 'left' | 'right',
			kind?: string
		): Prepared => getLayout()?.placeBeside(ids, target, side, kind) ?? REFUSED,
		wrapInLayout: (ids: readonly BlockId[], kind?: string, columns?: number): Prepared =>
			getLayout()?.wrapInLayout(ids, kind, columns) ?? REFUSED,
		splitBlock: (id: BlockId, offset: number, newId: BlockId, tail?: SplitTail): Prepared => {
			id = ref(id);
			const born = ref(newId);
			const pos = positionOf(id);
			if (
				!pos ||
				isVoid(id) ||
				!holds(id) ||
				isCellKind(blockTypeOf(id)) ||
				born.includes('\u0000') ||
				c.hasBlock(born)
			)
				return REFUSED;
			const at = clamp(id, offset);
			const type = tail?.type ? ref(tail.type) : kindToCopy(id);
			const t = { type, data: tail ? tail.data && sanitizeWireJson(tail.data) : c.rawDataOf(id) };
			return plan(
				[born],
				[
					splitStep(id, at, displayLength(id) - at, born, t, pos.parent, pos.index + 1),
					...moveTo(childrenIds(id), born, 0)
				]
			);
		},
		mergeBlocks: (fromId: BlockId, intoId: BlockId): Prepared => {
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
		},
		mergeBackward: (id: BlockId): Prepared => {
			id = ref(id);
			const prev = previous(id);
			if (prev === null)
				return !childrenIds(id).length && !displayLength(id) ? mergeForward(id) : REFUSED;
			if (isContainer(prev) && !childrenIds(prev).length) return gone(id, prev);
			if (prev === parentOf(id)) {
				if (isLayoutItem(prev)) {
					const layout = parentOf(prev)!;
					let into = previous(prev);
					if (into === layout) into = previous(layout);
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
		},
		mergeForward,
		deleteBlocks: (ids: readonly BlockId[]): Prepared => deleteBlocks(ids),
		deleteBlock: (id: BlockId, opts: { keepChildren?: boolean } = {}): Prepared =>
			deleteBlocks([id], opts.keepChildren === false),
		setBlockType: (id: BlockId, type: string): Prepared => (
			(id = ref(id)),
			live(id) ? plan([id], retypeSteps(id, ref(type))) : REFUSED
		),
		patchData: (target: DataTarget, patches: readonly DataPatch[]): Prepared => {
			if (
				!isArr(patches) ||
				!patches.every(
					(p) =>
						isArr(p?.path) &&
						p.path.every(isString) &&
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
			const obj = target && typeof target === 'object' ? target : null;
			const id = obj ? ref(obj.block) : isString(target) ? ref(target) : undefined;
			const inlineId = obj ? ref(obj.atom) : undefined;
			if (inlineId !== undefined ? !atomOf(id!, inlineId) : id !== undefined && !live(id))
				return REFUSED;
			const steps = dataSteps(id, inlineId, clean);
			return steps ? plan(id === undefined ? [] : [id], steps) : REFUSED;
		},
		setBlock: (
			id: BlockId,
			value: {
				type?: string;
				data?: Record<string, unknown>;
				content?: (ContentItem | JSONText | JSONInlineBlock)[];
				children?: (BlockSpec | JSONBlock)[];
			}
		): Prepared => {
			id = ref(id);
			const { type: rawType, data: rawData, content: rawContent, children: rawChildren } = value;
			const content = rawContent?.map(sanitizeContentItem);
			const children = rawChildren?.map(sanitizeSpec);
			if (!live(id) || (content !== undefined && !contentTarget(id))) return REFUSED;
			const type = rawType === undefined ? undefined : ref(rawType);
			if (children?.length && (type === undefined ? isVoid(id) : roles.of(type).childless))
				return REFUSED;
			if (children !== undefined && collides(children)) return refused('id-collision');
			const data =
				rawData === undefined ? [] : dataSteps(id, undefined, leafSets(rawData, blockDataOf(id)));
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
		},
		insertText: (
			id: BlockId,
			offset: number,
			text: string,
			marks?: Record<string, unknown>
		): Prepared =>
			onContent(id, (bid) => {
				const clean = ref(text);
				return clean
					? [insText(bid, clamp(bid, offset), clean, marks && sanitizeWireJson(marks))]
					: [];
			}),
		deleteText: (id: BlockId, offset: number, length: number): Prepared =>
			onContent(id, (bid) => {
				const at = clamp(bid, offset);
				return cutText(bid, at, clamp(bid, at + max(0, length)) - at);
			}),
		formatRange,
		clearMarks: (id: BlockId, offset: number, length: number): Prepared => {
			const clears: JsonObj = {};
			for (const item of textIn(ref(id), offset, offset + length))
				for (const k of keys(item.marks ?? {})) clears[k] = null;
			return formatRange(id, offset, length, clears);
		},
		insertInline: (id: BlockId, offset: number, atom: NewInline): Prepared =>
			onContent(id, (bid) => [
				insInline(bid, clamp(bid, offset), sanitizeContentItem(atom) as InlineSpec)
			]),
		removeInline: (id: BlockId, inlineId: string): Prepared => {
			id = ref(id);
			inlineId = ref(inlineId);
			const atom = atomOf(id, inlineId);
			return atom ? plan([id], [{ op: 'removeInline', id, offset: atom.at, inlineId }]) : REFUSED;
		},
		insertFlow: (target: FlowTarget, flow: Flow, view: FlowView = {}): Prepared => {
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
				return isPlan(p)
					? plan(p.ids, [...p.writes, ...pre], endOfList(placed) ?? atPos(last.id, lengthOf(last)))
					: p;
			};
			if ('replace' in target || 'slot' in target) {
				let slot: Destination;
				let pre: readonly PlanStep[] = [];
				if ('slot' in target) slot = target.slot;
				else {
					const at = orderInfo().at;
					const first = target.replace
						.filter((id) => at.has(id))
						.sort((a, b) => at.get(a)! - at.get(b)!)[0];
					if (first === undefined) return REFUSED;
					const del = deleteBlocks(target.replace, false, parentOf(first));
					if (!isPlan(del)) return del;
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
			if (!holds(B)) return REFUSED;
			const len = displayLength(B);
			const o = clamp(B, target.offset);
			const { parent, index } = positionOf(B)!;
			unwrap(B);
			const empty = !len && !childrenIds(B).length;
			const inLines = isLine(B);
			const cell = isTableCell(B);
			if (inLines || cell) lines = lines.flatMap(plainLine);
			if (!lines.length) return plan([B], [], atPos(B, o));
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
			let first = lines[0]!;
			const joinsHead = !apart(first, home);
			if (shut && joinsHead && first.children?.length) {
				const kids0 = first.children;
				lines = [(first = { ...first, children: undefined }), ...kids0, ...lines.slice(1)];
			}
			const lastLine = lines.at(-1)!;
			const joinsTail = lines.length > 1 && !apart(lastLine, home);
			const all = specs(home);
			const rest = joinsHead ? all.slice(1) : all;
			const placed = joinsTail ? rest.slice(0, -1) : rest;
			const ids = specIds(placed);
			if (collides([...(joinsHead ? (first.children ?? []) : []), ...rest])) return REFUSED;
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
					return plan([...ids, B, ...specIds(after)], writes, endOfList(after) ?? atPos(B, at));
				}
				return empty && end
					? plan(ids, [...writes, remove(B)], end)
					: plan([...ids, B], writes, end ?? atPos(B));
			}
			const head = joinsHead ? join(first, o) : o;
			if (lines.length === 1 && joinsHead) return plan([B], writes, atPos(B, head));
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
					: { type: kindToCopy(B), data: blockDataOf(B) };
			writes.push(splitStep(B, head, len - o, T, tail, home, slot));
			kids(T, joinsTail ? lastLine : undefined, moved);
			place(slot, T);
			return plan(
				[B, ...ids, T],
				writes,
				joinsTail ? atPos(T, writeContent(writes, T, 0, lastLine.content)) : (end ?? atPos(T))
			);
		},
		deleteRange: rangeOp(false),
		replaceRange: rangeOp(true)
	};
	const compose = (...parts: Prepared[]): Prepared =>
		parts.find((p) => !isPlan(p)) ?? {
			...plan(
				(parts as Plan[]).flatMap((p) => p.ids),
				(parts as Plan[]).flatMap((p) => p.writes)
			),
			version: min(...(parts as Plan[]).map((p) => p.version))
		};
	return {
		besideAt,
		canPlace,
		canMerge,
		fits,
		nestParent,
		landingOf,
		compose,
		prepare,
		defaultChild
	};
};

export type DocOps = ReturnType<typeof docOps>;
