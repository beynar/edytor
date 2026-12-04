import type { EngineNode } from './engine-api.js';
import { DATA_LEAF_PREFIX } from './schema.js';
import { hash32 } from './rand.js';
import { canonKey, jsonEquals } from '../utils/json.js';
import {
	entriesOf,
	isDataSlot,
	placeAfter,
	removeUnit,
	triples,
	type DataSlot,
	type Entry
} from './placement/slots.js';
import { asEngineDoc, firstItem } from './structs.js';
import { getOr } from '../utils.js';

type JsonObj = Record<string, unknown>;

/**
 * One data edit at `path` (object keys and array indexes from the data's
 * root): `splice` takes `Array.prototype.splice`'s arguments and `order`
 * the array's current indexes in their new order; else it sets `value`, or
 * deletes the key or removes the item when there is none.
 */
export type DataPatch = {
	readonly path: readonly string[];
	readonly value?: unknown;
	readonly splice?: readonly [start: number, deleteCount?: number, ...items: unknown[]];
	readonly order?: readonly number[];
};

/** An attr write a patch plans: the key and its value, `undefined` to delete it. */
export type LeafWrite = readonly [key: string, value: unknown];
/**
 * A sequence write a patch plans (`placement/slots.ts`): new items' slots
 * after item `after` (`null`: first) of the array at `path`, a move of items
 * there, or the removal of items' slots.
 */
export type SlotWrite =
	| { seq: 'insert'; path: string; after: string | null; ids: string[] }
	| { seq: 'move'; path: string; after: string | null; ids: string[] }
	| { seq: 'remove'; path: string; ids: string[] };
/** One write a data patch plans. */
export type DataWrite = LeafWrite | SlotWrite;

export const isObject = (v: unknown): v is JsonObj =>
	v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A path of the data as a tree: its leaf (`v`), its segments' subtrees, its
 * items in order (`items`, when it is an array) and, among them, those whose
 * slot is not written yet (`unslotted`: derived from a closed leaf).
 */
type Tree = {
	p: string;
	v?: unknown;
	k: Map<string, Tree>;
	items?: string[];
	unslotted?: Set<string>;
};
type Entry_ = { id?: string; keep?: boolean; value?: unknown };
type EditCtx = { rand?: () => number; client: number; out?: SlotWrite[] };

const tree = (p = '', v?: unknown): Tree => ({ p, v, k: new Map() });
const kid = (t: Tree, s: string): Tree => getOr(t.k, s, () => tree(t.p ? `${t.p}/${s}` : s));
const enc = (k: string) => k.replace(/~/g, '~0').replace(/\//g, '~1');
const dec = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');
export const itemish = (s: string) => /^~[a-z]/.test(s);
/**
 * Key `k` as a patch path segment: a leading `~` as `~0` (RFC 6901), so a
 * key spelled like an item id (`~abc`) never names one.
 */
export const keySegment = (k: string) => (k.startsWith('~') ? `~0${k.slice(1)}` : k);
/** The object key a path segment names (`keySegment`'s inverse). */
export const segmentKey = (s: string) => (s.startsWith('~0') ? `~${s.slice(2)}` : s);
const index = (k: string) => (/^(0|[1-9]\d*)$/.test(k) ? Number(k) : -1);
/** `t`'s live items in order. */
const itemsOf = (t: Tree): string[] => t.items ?? [];
const isArr = (t: Tree) => Array.isArray(t.v) || itemsOf(t).length > 0;
/** The item `seg` names among `items`: by its id (`~…`) or by its index. */
const itemAt = (items: string[], seg: string): string | undefined =>
	itemish(seg) ? items.find((i) => i === seg) : items[index(seg)];

/** Whether `t` holds a non-empty object or array as one leaf (no subtree under it). */
const closed = (t: Tree): boolean =>
	t.k.size === 0 &&
	itemsOf(t).length === 0 &&
	t.v !== null &&
	typeof t.v === 'object' &&
	Object.keys(t.v).length > 0;

/** `t` with a container leaf's value as its subtree: its keys, or derived items (slotless until written). */
const open = (t: Tree): Tree => {
	if (closed(t)) {
		const value = t.v;
		t.v = undefined;
		assign(DERIVED, t, value);
		if (t.items) t.unslotted = new Set(t.items);
	}
	return t;
};

/** The JSON `t` reads as (`undefined` for nothing): a fresh value. */
const valueOf = (t: Tree): unknown => {
	if (closed(t)) return valueOf(open(tree(t.p, t.v)));
	const items = itemsOf(t);
	if (items.length) return items.map((id) => valueOf(t.k.get(id) ?? tree()) ?? null);
	const keys: [string, unknown][] = [];
	for (const [s, c] of t.k) {
		if (itemish(s)) continue;
		const v = valueOf(c);
		if (v !== undefined) keys.push([dec(s), v]);
	}
	// Own properties only: a `__proto__` key (a peer's too) is data, never a prototype.
	return keys.length ? Object.fromEntries(keys) : t.v;
};

/** The ordered item ids per array path, read from the owner's sequence (the first live slot of an id counts). */
type Slots = Map<string, string[]>;
const treeOf = (leaves: Map<string, unknown>, slots: Slots): Tree => {
	const root = tree();
	for (const [key, v] of [...leaves].sort(([a], [b]) => (a < b ? -1 : 1)))
		key.slice(DATA_LEAF_PREFIX.length).split('/').reduce(kid, root).v = v;
	for (const [p, ids] of slots) (p ? p.split('/').reduce(kid, root) : root).items = ids;
	return root;
};
const leavesFrom = (t: Tree, prefix = DATA_LEAF_PREFIX, out = new Map<string, unknown>()) => {
	for (const [s, c] of t.k) {
		if (c.v !== undefined) out.set(prefix + s, c.v);
		leavesFrom(c, `${prefix}${s}/`, out);
	}
	return out;
};

/**
 * Past this many candidate pairs (equal elements of the two middles),
 * `common` pairs nothing between the prefix and the suffix.
 */
const PAIRS_BOUND = 1 << 18;
/**
 * A common subsequence of `a` and `b`, as index pairs, in time and memory
 * linear in their lengths: the common prefix and suffix, then
 * between them a longest common subsequence (Hunt–Szymanski: the candidate
 * pairs, each element of `b` against the equal ones of `a`, read as a
 * longest increasing run, `O(r log n)` for `r` pairs), exact while there
 * are at most `PAIRS_BOUND` candidates (always when `a`'s middle values are
 * distinct, as `order`'s ids are); past it nothing between them pairs, so
 * `arrange` pairs those items by position.
 */
export const common = (a: readonly string[], b: readonly string[]): [number, number][] => {
	let n = a.length;
	let m = b.length;
	let start = 0;
	while (start < n && start < m && a[start] === b[start]) start++;
	while (n > start && m > start && a[n - 1] === b[m - 1]) (n--, m--);
	const out: [number, number][] = [];
	for (let k = 0; k < start; k++) out.push([k, k]);
	const at = new Map<string, number[]>();
	for (let i = n - 1; i >= start; i--) getOr(at, a[i]!, () => []).push(i);
	let pairs = 0;
	for (let j = start; j < m; j++) pairs += at.get(b[j]!)?.length ?? 0;
	if (pairs <= PAIRS_BOUND) {
		const ends: number[] = [];
		const last: number[] = [];
		const is = new Int32Array(pairs);
		const js = new Int32Array(pairs);
		const prev = new Int32Array(pairs);
		let p = 0;
		for (let j = start; j < m; j++) {
			for (const i of at.get(b[j]!) ?? []) {
				let lo = 0;
				let hi = ends.length;
				while (lo < hi) {
					const h = (lo + hi) >> 1;
					if (ends[h]! < i) lo = h + 1;
					else hi = h;
				}
				is[p] = i;
				js[p] = j;
				prev[p] = lo ? last[lo - 1]! : -1;
				ends[lo] = i;
				last[lo] = p++;
			}
		}
		const run: [number, number][] = [];
		for (let q = ends.length ? last[ends.length - 1]! : -1; q >= 0; q = prev[q]!)
			run.push([is[q]!, js[q]!]);
		for (let k = run.length - 1; k >= 0; k--) out.push(run[k]!);
	}
	for (let k = 0; n + k < a.length; k++) out.push([n + k, m + k]);
	return out;
};

/** New items holding `values`. */
const added = (values: unknown[]): Entry_[] => values.map((value) => ({ value }));
const DERIVED: EditCtx = { client: 0 };

const fresh = (ctx: EditCtx, t: Tree, i: number): string => {
	for (;;) {
		const id = ctx.rand
			? `~${Math.floor(36 ** 7 * (10 + 26 * ctx.rand())).toString(36)}`
			: `~l${i++}.${ctx.client.toString(36)}`;
		if (!t.k.has(id) && !itemsOf(t).includes(id)) return id;
	}
};

const remove = (ctx: EditCtx, t: Tree, id: string): void => {
	const item = t.k.get(id);
	if (item) drop(ctx, item);
	t.k.delete(id);
	if (t.items) t.items = t.items.filter((x) => x !== id);
	if (!t.unslotted?.delete(id)) ctx.out?.push({ seq: 'remove', path: t.p, ids: [id] });
};

const drop = (ctx: EditCtx, t: Tree): void => {
	for (const id of itemsOf(t)) remove(ctx, t, id);
	for (const c of t.k.values()) drop(ctx, c);
};

const lay = (ctx: EditCtx, t: Tree, entries: Entry_[]): void => {
	const ids: string[] = [];
	let after: string | null = null;
	let run: SlotWrite | null = null;
	for (let p = 0; p < entries.length; p++) {
		const e = entries[p]!;
		let id = e.id;
		let seq: 'insert' | 'move' | null = null;
		if (id === undefined) {
			id = fresh(ctx, t, p);
			assign(ctx, kid(t, id), e.value);
			seq = 'insert';
		} else if (t.unslotted?.delete(id)) seq = 'insert';
		else if (!e.keep) seq = 'move';
		ids.push(id);
		if (seq && ctx.out) {
			if (run !== null && run.seq === seq) run.ids.push(id);
			else ctx.out.push((run = { seq, path: t.p, after, ids: [id] }));
		} else run = null;
		after = id;
	}
	t.items = ids;
};

const assign = (ctx: EditCtx, t: Tree, value: unknown): void => {
	if (Array.isArray(value) && itemsOf(open(t)).length) {
		const old = itemsOf(t);
		const was = old.map((id) => canonKey(valueOf(t.k.get(id) ?? tree()) ?? null));
		const entries: Entry_[] = [];
		let i = 0;
		let j = 0;
		for (const [mi, mj] of [...common(was, value.map(canonKey)), [old.length, value.length]]) {
			for (let n = 0; n < Math.max(mi - i, mj - j); n++) {
				const o = i + n < mi ? old[i + n] : undefined;
				if (j + n >= mj) remove(ctx, t, o!);
				else if (o === undefined) entries.push({ value: value[j + n] });
				else {
					entries.push({ id: o, keep: true });
					assign(ctx, kid(t, o), value[j + n]);
				}
			}
			if (mi < old.length) entries.push({ id: old[mi]!, keep: true });
			i = mi + 1;
			j = mj + 1;
		}
		t.v = [];
		return lay(ctx, t, entries);
	}
	const object = isObject(value) && Object.keys(value).length > 0;
	for (const id of itemsOf(t)) remove(ctx, t, id);
	for (const [s, c] of [...t.k])
		if (!object || itemish(s) || !Object.hasOwn(value, dec(s))) {
			drop(ctx, c);
			t.k.delete(s);
		}
	t.v = object ? undefined : Array.isArray(value) ? [] : value;
	if (object) for (const [k, v] of Object.entries(value)) assign(ctx, kid(t, enc(k)), v);
	if (Array.isArray(value)) lay({ client: hash32(canonKey(value)), out: ctx.out }, t, added(value));
};

const walk = (t: Tree | undefined, path: readonly string[], create?: boolean): Tree | undefined => {
	for (const k of path) {
		if (!t) return;
		if (isArr(open(t))) {
			const item = itemAt(itemsOf(t), k);
			t = item === undefined ? undefined : create ? kid(t, item) : t.k.get(item);
		} else if (itemish(k)) return;
		else {
			if (create) t.v = undefined;
			const s = enc(segmentKey(k));
			t = create ? kid(t, s) : t.k.get(s);
		}
	}
	return t && open(t);
};

const applyOne = (ctx: EditCtx, root: Tree, { path, value, splice, order }: DataPatch): boolean => {
	const at = walk(root, splice || order ? path : path.slice(0, -1), true);
	if (!at) return false;
	const items = isArr(at) ? itemsOf(at) : undefined;
	const list: Entry_[] = items?.map((id) => ({ id, keep: true })) ?? [];
	const k = path.at(-1);
	if (order) {
		const ids = Array.isArray(order) ? order.map((i) => list[i]?.id) : [];
		if (
			!items ||
			ids.length !== list.length ||
			new Set(ids).size !== list.length ||
			ids.includes(undefined)
		)
			return false;
		const kept = new Set(
			common(
				list.map((e) => e.id!),
				ids as string[]
			).map(([, p]) => p)
		);
		list.splice(0, list.length, ...ids.map((id, p) => ({ id, keep: kept.has(p) })));
	} else if (splice) {
		const [start, count, ...values] = Array.isArray(splice) ? splice : [];
		if (!items || !Number.isInteger(start) || (splice.length > 1 && !Number.isInteger(count)))
			return false;
		const removed =
			splice.length > 1 ? list.splice(start!, count!, ...added(values)) : list.splice(start!);
		for (const e of removed) remove(ctx, at, e.id!);
	} else if (k === undefined) {
		assign(ctx, root, isObject(value) ? value : {});
		return true;
	} else if (!items) {
		if (itemish(k)) return false;
		const s = enc(segmentKey(k));
		if (value !== undefined) assign(ctx, walk(at, [k], true)!, value);
		else {
			const gone = at.k.get(s);
			if (gone) drop(ctx, gone);
			if (at.k.delete(s) && at !== root && valueOf(at) === undefined) at.v = {};
		}
		return true;
	} else {
		const i = itemish(k) ? list.findIndex((e) => e.id === k) : index(k);
		if (i < 0) return false;
		if (value === undefined) list.splice(i, 1).forEach((e) => remove(ctx, at, e.id!));
		else if (i < list.length) assign(ctx, kid(at, list[i]!.id!), value);
		else list.push(...added([...Array(i - list.length).fill(null), value]));
	}
	at.v = [];
	lay(ctx, at, list);
	return true;
};

const leavesOf = (node: EngineNode): Map<string, unknown> => {
	const out = new Map<string, unknown>();
	for (const key of node.attrKeys())
		if (key.startsWith(DATA_LEAF_PREFIX)) out.set(key, node.getAttr(key));
	return out;
};

/** The data slots of `node`'s sequence as displayed: per array path, its item ids in order (an id once), and each id's entries. */
const slotsOf = (node: EngineNode): { slots: Slots; entries: Map<string, Entry[]> } => {
	const slots: Slots = new Map();
	const entries = new Map<string, Entry[]>();
	if (node.doc == null) return { slots, entries };
	for (const e of entriesOf(asEngineDoc(node.doc as never), node)) {
		if (!isDataSlot(e.value)) continue;
		const { p, i } = e.value;
		const key = `${p}\u0000${i}`;
		const list = entries.get(key);
		if (list) list.push(e);
		else {
			entries.set(key, [e]);
			getOr(slots, p, () => []).push(i);
		}
	}
	return { slots, entries };
};

const readNode = (node?: EngineNode) => {
	const now = node ? leavesOf(node) : new Map<string, unknown>();
	const { slots } = node ? slotsOf(node) : { slots: new Map() as Slots };
	return { now, slots, root: treeOf(now, slots) };
};

/** A new node's data, as the writes that give it (its leaves and its arrays' slots). */
export const dataWrites = (data: unknown): DataWrite[] => {
	if (!isObject(data)) return [];
	let any = false;
	for (const _ in data) {
		any = true;
		break;
	}
	if (!any) return [];
	const t = tree();
	const out: SlotWrite[] = [];
	assign({ client: 0, out }, t, data);
	return [...leavesFrom(t), ...out];
};

/** A path of the data as a leaf key (`d/` and its pointer). */
export const leafKey = (path: readonly string[]): string =>
	DATA_LEAF_PREFIX + path.map(enc).join('/');

/** A path of the data as a slot's `p` (its pointer without `d/`). */
const slotPath = (key: string): string => key.slice(DATA_LEAF_PREFIX.length);

/**
 * The leaves of `root` with every atomic path (`data.atomic`: a leaf key a
 * kind declares) holding one leaf: the value of everything at and under it.
 */
const collapse = (root: Tree, atomic: readonly string[]) => {
	for (const key of atomic) {
		let t: Tree | undefined = root;
		for (const s of slotPath(key).split('/')) t = t?.k.get(s);
		if (!t || (t.k.size === 0 && itemsOf(t).length === 0)) continue;
		t.v = valueOf(t);
		t.k.clear();
		t.items = t.unslotted = undefined;
	}
	return leavesFrom(root);
};

/** Whether `path` (a slot's `p`) lies at or under one of the atomic leaf keys. */
const underAtomic = (path: string, atomic: readonly string[]): boolean =>
	atomic.some((key) => {
		const a = slotPath(key);
		return path === a || path.startsWith(`${a}/`);
	});

/** `node`'s data (`undefined` when it has none). */
export const readData = (node: EngineNode): JsonObj | undefined => {
	let hasLeaf = false;
	for (const key of node.attrKeys())
		if (key.startsWith(DATA_LEAF_PREFIX)) {
			hasLeaf = true;
			break;
		}
	if (!hasLeaf && firstItem(node) === null) return undefined;
	return valueOf(readNode(node).root) as JsonObj | undefined;
};

/**
 * The ids of the items of the array at `path` (keys, item indexes or ids)
 * in `node`'s data, in order; `[]` where no array is.
 */
export const itemIds = (node: EngineNode, path: readonly string[]): string[] =>
	itemsOf(walk(readNode(node).root, path) ?? tree());

/**
 * `node`'s data as it reads once `patches` are applied (nothing written),
 * with the ids of the array items at a path (`itemIds`): an item a patch
 * makes has no slot yet (`''`), so a later patch names it by index.
 * `null` when a patch fits no value.
 */
export const previewData = (
	node: EngineNode | undefined,
	patches: readonly DataPatch[]
): { data: JsonObj; ids: (path: readonly string[]) => string[] } | null => {
	const { slots, root } = readNode(node);
	if (!patches.every((p) => applyOne(DERIVED, root, p))) return null;
	const known = new Set([...slots.values()].flat());
	return {
		data: (valueOf(root) as JsonObj | undefined) ?? {},
		ids: (path) => itemsOf(walk(root, path) ?? tree()).map((id) => (known.has(id) ? id : ''))
	};
};

/** `data` with `patches` applied in order, as a fresh value (a root patch replaces it); `null` when one fits no value. */
export const applyPatch = (data: JsonObj, patches: readonly DataPatch[]): JsonObj | null => {
	const root = tree();
	assign(DERIVED, root, data);
	if (!patches.every((p) => applyOne(DERIVED, root, p))) return null;
	return (valueOf(root) as JsonObj | undefined) ?? {};
};

/**
 * The writes that give `node` the data `patches` make of its own (new
 * items get ids from `rand`), or `null` when a patch fits no value there:
 * only the leaves of the keys and items a patch touches change, so a
 * concurrent edit of another key or item is kept, and only the slots of
 * the items it makes, moves or removes. An atomic path is written as one
 * leaf and the leaves and slots under it are dropped. An unchanged value
 * writes nothing.
 */
export const patchWrites = (
	node: EngineNode,
	patches: readonly DataPatch[],
	client = 0,
	rand?: () => number,
	atomic: readonly string[] = []
): DataWrite[] | null => {
	const { now, root } = readNode(node);
	const before = valueOf(root);
	const seq: SlotWrite[] = [];
	const ctx: EditCtx = { rand, client, out: seq };
	if (!patches.every((p) => applyOne(ctx, root, p))) return null;
	if (jsonEquals(before, valueOf(root))) return [];
	const want = collapse(root, atomic);
	const leaves: LeafWrite[] = [];
	for (const key of new Set([...now.keys(), ...want.keys()]))
		if (!jsonEquals(now.get(key), want.get(key))) leaves.push([key, want.get(key)]);
	return [...leaves, ...seq.filter((w) => !underAtomic(w.path, atomic))];
};

/**
 * Write `writes` on `node`: its attrs, and its arrays' slots in its one
 * sequence (`placement/slots.ts`). On a detached node (a block or atom being
 * created) the slots are appended in order; on an integrated one each write
 * goes after the item it names, read from the sequence as it stands.
 */
export const writeData = (node: EngineNode, writes: Iterable<DataWrite>): void => {
	let appended = 0;
	for (const w of writes) {
		if (Array.isArray(w)) {
			const [key, value] = w as LeafWrite;
			if (value === undefined) node.deleteAttr(key);
			else node.setAttr(key, value);
			continue;
		}
		const { seq, path, ids } = w as SlotWrite;
		const payloads = ids.map((i): DataSlot => ({ p: path, i }));
		if (node.doc == null) {
			if (seq === 'insert') {
				node.insert(appended, payloads);
				appended += payloads.length;
			}
			continue;
		}
		const doc = asEngineDoc(node.doc as never);
		const { slots, entries } = slotsOf(node);
		const of = (id: string | undefined): Entry[] => entries.get(`${path}\u0000${id}`) ?? [];
		if (seq === 'remove') {
			for (const id of ids) for (const e of of(id)) removeUnit(doc, e.unit);
			continue;
		}
		const { after } = w as SlotWrite & { after: string | null };
		placeAfter(
			doc,
			node,
			after === null ? null : (of(after)[0] ?? null),
			after === null ? (of(slots.get(path)?.[0])[0] ?? null) : null,
			seq === 'insert' ? payloads : null,
			seq === 'move'
				? triples(
						ids.flatMap((id) =>
							of(id)
								.slice(0, 1)
								.map((e) => e.unit)
						)
					)
				: null
		);
	}
};
