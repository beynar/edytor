import { isArr, isString, keys, max, min, newMap, newSet } from '../utils/collections.js';
import { blockOf, childrenOf } from './access.js';
import type {
	Anchor,
	BlockId,
	BlockRecord,
	BlockSpec,
	ChangeReport,
	ContentRun,
	DocBackend,
	JsonDoc,
	Marks,
	Op,
	Point,
	Selection
} from './types.js';

export type SavedSel = {
	sel: Selection;
	readonly a?: Anchor | null;
	readonly f?: Anchor | null;
	readonly remoteSeq?: number;
};
export type HistorySelSlot = { before?: SavedSel; after?: SavedSel };
export type HistoryHook = { before?: SavedSel; last?: HistorySelSlot; restored?: SavedSel };

const PORTS = Symbol();
const portMaps = new WeakMap<object, Record<string, unknown>>();
export const portsOf = (target: object): Record<string, unknown> => {
	const m =
		(target as { [PORTS]?: () => Record<string, unknown> })[PORTS]?.() ?? portMaps.get(target);
	if (m) return m;
	const map: Record<string, unknown> = {};
	try {
		Object.defineProperty(target, PORTS, { value: () => map });
	} catch {
		portMaps.set(target, map);
	}
	return map;
};
// Reserve redo while a provisional edit is visible. On cancellation, isolate
// its step so a CRDT replay that finds nothing left cannot pop an older edit.
const snapConflicts = (c: Snapshot, s: Snapshot, skip?: (k: BlockId) => boolean) =>
	!!(
		(!skip && c[1] && s[1]) ||
		(c[2] && s[2]) ||
		[...s[0].keys()].some((k) => !skip?.(k) && c[0].has(k))
	);
export type PreviewHandle = readonly [
	step: object,
	update: (write: () => boolean) => boolean,
	finish: (cancel: boolean | 'discard', allowOverlap?: boolean) => boolean,
	intervened: () => boolean
];
export const withOnWritten = <T>(
	ports: Record<string, unknown>,
	onVer: (ver: number, prev?: (ver: number) => void) => void,
	fn: () => T
): T => {
	const prev = ports.onWritten as ((ver: number) => void) | undefined,
		wrap = (ver: number) => onVer(ver, prev);
	ports.onWritten = wrap;
	try {
		return fn();
	} finally {
		if (ports.onWritten === wrap) ports.onWritten = prev;
	}
};

export const addListener =
	<T>(set: Set<T>) =>
	(fn: T) => (set.add(fn), () => set.delete(fn));

export const beginPreview = (
	backend: DocBackend,
	write: () => boolean,
	revoke: () => void,
	onCancel: () => void,
	onReady?: (handle: PreviewHandle) => void
): PreviewHandle | undefined => {
	const ports = portsOf(backend),
		[undo, redo, limit, release, syncClaims] = ports.draft as [
			unknown[],
			unknown[],
			number,
			((items: unknown[]) => void)?,
			((
				step: unknown,
				other: unknown[],
				redo: unknown[],
				confirm?: boolean | 'discard'
			) => (() => void) | void)?
		],
		stop = () => backend.stopCapturing(),
		len = () => undo.length,
		top = () => undo.at(-1),
		pull = (a: unknown[], n = INF) => a.splice(0, n),
		rel = (items: unknown[]) => release?.(items),
		restoreRedo = (keep: boolean, items: unknown[]) => (keep ? redo.push(...items) : rel(items)),
		addUndo = (front: 0 | 1, items: unknown[]) => (
			undo[front ? 'unshift' : 'push'](...items),
			len() > limit && rel(pull(undo, len() - limit))
		),
		sameUndo = (n: number, t: unknown) => len() === n && top() === t,
		snap = () => [len(), top(), pull(redo), pull(undo, +(len() === limit))] as const,
		[baseLen, baseTop, saved, oldest] = snap();
	let step: unknown,
		writeDepth = 0,
		done: boolean | undefined,
		hadAfter: boolean | undefined;
	const pendingUndo: (0 | 1)[] = [],
		hasUndoAfter = () => !sameUndo(baseLen, baseTop),
		clearUndo = () => ports.previewUndo === onUndo && (ports.previewUndo = undefined),
		sealDone = () => ((ports.seal = ports.sealed = undefined), addUndo(1, pull(oldest))),
		claimStep = (s?: unknown) =>
			!step && (s = ports.sealed) && ((step = handle[0] = s as object), sealDone(), 1),
		conflicts = (e: unknown) =>
			!backend.isCrdt && snapConflicts((step as HistoryEntry)[1], (e as HistoryEntry)[1]),
		intervened = () => (hadAfter ||= hasUndoAfter() || redo.length > 0),
		finish = (cancel: boolean | 'discard', allowOverlap?: boolean) => {
			if (done) return true;
			if (!cancel && pendingUndo.length) {
				const f = pendingUndo.shift();
				cancel = true;
				if (f) pendingUndo.unshift(1);
			}
			done = true;
			clearUndo();
			if (cancel === 'discard') return (syncClaims?.(step, [], [], 'discard'), rel(saved), true);
			const hasAfter = intervened(),
				after = undo.slice(undo.indexOf(baseTop) + 1);
			if (!cancel) {
				syncClaims?.(step, after, [], true);
				return (rel([...saved, ...pull(redo)]), addUndo(0, [step]), stop(), true);
			}
			if (!allowOverlap && after.some(conflicts)) return (rel(saved), false);
			const savedRedo = hasAfter ? pull(redo) : saved,
				other = pull(undo),
				post = syncClaims?.(step, other, hasAfter ? savedRedo : [], false);
			undo.push(step);
			ports.resolveSel = hasAfter;
			try {
				revoke();
			} finally {
				ports.resolveSel = false;
				const during = pull(undo).filter((x) => x !== step);
				rel(pull(redo));
				post?.();
				addUndo(0, [...other, ...during]);
				if (hasAfter) rel(saved);
				restoreRedo(!during.length, savedRedo);
			}
			return true;
		},
		onUndo = (force?: boolean): boolean | undefined => {
			if (writeDepth) return (pendingUndo.push(force ? 1 : 0), true);
			if (force || !hasUndoAfter()) return (onCancel(), true);
			hadAfter = true;
			if (conflicts(top())) onCancel();
		},
		drainUndo = () => {
			while (!writeDepth && pendingUndo.length) {
				const force = pendingUndo.shift();
				if (done || !onUndo(!!force) || force) revoke();
			}
		},
		withDepth = <T>(fn: () => T, fin: () => void): T => {
			writeDepth++;
			try {
				return fn();
			} finally {
				writeDepth--;
				fin();
			}
		},
		update = (fn: () => boolean) => {
			if (done) return false;
			const [preLen, preTop, curRedo, extraOld] = snap();
			ports.coalesce = step;
			const ok = withDepth(fn, () => {
				ports.coalesce = undefined;
				addUndo(1, extraOld);
				restoreRedo(sameUndo(preLen, preTop), curRedo);
				stop();
			});
			drainUndo();
			return ok;
		},
		handle: [object, typeof update, typeof finish, typeof intervened] = [
			null as unknown as object,
			update,
			finish,
			intervened
		];
	ports.seal = true;
	ports.sealed = undefined;
	ports.previewUndo = onUndo;
	withDepth(
		() =>
			withOnWritten(
				ports,
				(ver, prev) => {
					if (claimStep()) onReady?.(handle);
					prev?.(ver);
				},
				() => write() && claimStep()
			),
		() => {
			sealDone();
			if (!step) (clearUndo(), restoreRedo(!hasUndoAfter(), saved));
		}
	);
	if (step) {
		if (!done) stop();
		drainUndo();
		if (!done) return handle;
	}
};
/* @__NO_SIDE_EFFECTS__ */
export const portSetter =
	<T>(key: string) =>
	(editor: object, val: T): void => {
		portsOf(editor)[key] = val;
	};

// 0 = other, 1 = format, [2|3|4, block, offset] = ins | del | atom
export type UndoStepTrack = 0 | 1 | readonly [2 | 3 | 4, BlockId, number];

const INF = Infinity;
const OP_SPLICE = 'splice' as const;
const OP_FORMAT = 'format' as const;
const OP_SPLIT = 'split' as const;
const OP_MERGE = 'merge' as const;
const OP_MOVE = 'move' as const;
const OP_PATCH = 'patch' as const;
const OP_REMOVE = 'remove' as const;
const ORIGIN_HISTORY = 'history' as const;
const ORIGIN_SEED = 'seed' as const;
export const now = () => Date.now();

export const trackableStep = (ops: readonly Op[]): UndoStepTrack => {
	const o = ops[0];
	if (o) {
		if (ops.every((x) => x.op === OP_FORMAT)) return 1;
		if (!ops[1] && o.op === OP_SPLICE) {
			const { block, offset, del, ins } = o;
			if (del > 0 && ins == null) return [3, block, offset];
			if (!del && ins != null)
				return isString(ins)
					? ins.includes('\n')
						? 0
						: [2, block, offset + ins.length]
					: [4, block, offset + 1];
		}
	}
	return 0;
};

export const canCoalesce = (
	prev: UndoStepTrack | null,
	ops: readonly Op[]
): UndoStepTrack | null => {
	const next = prev !== null && prev !== 1 ? trackableStep(ops) : 1;
	if (next === 1) return null;
	if (!isArr(prev) || !isArr(next)) return next;
	const [p0, p1, p2] = prev,
		{ offset, del } = ops[0] as Extract<Op, { op: 'splice' }>;
	return p1 === next[1] &&
		((next[0] === 2 && p0 !== 4 && offset === p2) ||
			(next[0] === 3 && (offset + del === p2 ? p0 >= 3 : p0 === 3 && offset === p2)))
		? next
		: null;
};

export const UNTRACKED_ORIGIN =
	/^(seed|history|remote|materialize|media-upload|find-reveal|comments|v8-migrate)$/;

export const lowerCase = (s: string) => s.toLowerCase();
export const stringify = JSON.stringify;
export const str = (v: unknown): string => (isString(v) ? v : '');
export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';
export const isAtom = (r: ContentRun): r is Extract<ContentRun, { atom: true }> => 'atom' in r;

export const hasKeys = (o?: Record<string, unknown>): boolean => !!o && keys(o).length > 0;

export const blockToSpec = (
	doc: Pick<DocBackend, 'block' | 'children'>,
	id: BlockId,
	keepId?: boolean,
	freshAtoms?: boolean,
	detached?: boolean
): BlockSpec | null => {
	const b = blockOf(doc, id);
	if (!b) return null;
	const { type, data, runs: rawRuns } = b,
		copy = <T>(v: T) => (detached ? v : clone(v)),
		runs = rawRuns[0] ? (copy(rawRuns) as ContentRun[]) : undefined,
		children = childrenOf(doc, id).map((c) => blockToSpec(doc, c, keepId, freshAtoms, detached)!);
	if (runs && freshAtoms)
		for (const r of runs) if (isAtom(r)) (r as { id: string }).id = nextId('a');
	return {
		...(keepId && { id }),
		type,
		...(hasKeys(data) && { data: copy(data) }),
		...(runs && { runs }),
		...(children[0] && { children })
	};
};

export const isSurrSplit = (s: string, p: number): boolean => s.codePointAt(p - 1)! > 65535;

export const textDiff = (before: string, after: string, maxPrefix = INF) => {
	const bl = before.length,
		al = after.length,
		minLen = min(bl, al),
		cap = min(minLen, maxPrefix);
	let prefix = 0,
		suffix = 0;
	while (prefix < cap && before[prefix] === after[prefix]) prefix++;
	if (isSurrSplit(before, prefix)) prefix--;
	while (suffix < minLen - prefix && before[bl - 1 - suffix] === after[al - 1 - suffix]) suffix++;
	if (isSurrSplit(before, bl - suffix)) suffix--;
	return { prefix, suffix, del: bl - prefix - suffix, ins: after.slice(prefix, al - suffix) };
};

export const hasAncestor = (
	doc: { parentOf(id: BlockId): BlockId | null },
	start: BlockId | null,
	match: (id: BlockId, parent: BlockId | null) => boolean
) => {
	for (let p: BlockId | null; start; start = p)
		if (match(start, (p = doc.parentOf(start)))) return true;
	return false;
};

export const pruneMoveIds = (
	ids: readonly BlockId[],
	parentOf: (id: BlockId) => BlockId | null
): BlockId[] => {
	const set = newSet(ids),
		doc = { parentOf };
	return [...set].filter((id) => !hasAncestor(doc, parentOf(id), (p) => set.has(p)));
};

let uid = 0;
export const nextId = (prefix = 'b'): string =>
	`${prefix}_${now().toString(36)}_${(++uid).toString(36)}`;

export const cleanMarks = (m?: Marks): Marks | undefined => {
	let out: Marks | undefined;
	for (const k in m) {
		const v = m[k];
		if (v != null && v !== false) (out ??= {})[k] = v;
	}
	return out;
};

export const eq = (a: unknown, b: unknown): boolean => {
	if (a === b) return true;
	if (!isObj(a) || !isObj(b) || isArr(a) !== isArr(b)) return false;
	const ka = keys(a);
	return (
		ka.length === keys(b).length &&
		ka.every(
			(k) => k in b && eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
		)
	);
};

export const sameMarks = (a?: Marks, b?: Marks): boolean =>
	a === b || eq(cleanMarks(a), cleanMarks(b));

export const normalizeRuns = (runs: readonly ContentRun[]): ContentRun[] => {
	const out: ContentRun[] = [];
	for (const r of runs) {
		if (isAtom(r)) out.push(r);
		else if (r.text) {
			const text = r.text,
				marks = cleanMarks(r.marks),
				prev = out.at(-1);
			// Text records in out are fresh. Only atoms are shared with the caller.
			if (prev && !isAtom(prev) && eq(prev.marks, marks)) (prev as { text: string }).text += text;
			else out.push({ text, ...(marks && { marks }) });
		}
	}
	return out;
};

export const runLen = (r: ContentRun): number => (isAtom(r) ? 1 : r.text.length);
export const runsText = (runs: readonly ContentRun[]): string =>
	runs.map((r) => (isAtom(r) ? '\uFFFC' : r.text)).join('');
export const runsLen = (runs: readonly ContentRun[]): number => runsText(runs).length;
export const clamp0 = (n: number, max: number): number => (n < 0 ? 0 : n > max ? max : n);
export const clone = <T>(v: T): T => structuredClone(v);
const applyPatch = (t: Record<string, unknown>, p?: Record<string, unknown>) => {
	let out: Record<string, unknown> | undefined;
	for (const k in p) {
		const v = p[k],
			del = v === undefined;
		if (del ? k in t : !eq(t[k], v)) {
			out ??= { ...t };
			if (del) delete out[k];
			else out[k] = clone(v);
		}
	}
	return out;
};

export const sliceRuns = (runs: readonly ContentRun[], from: number, to: number): ContentRun[] => {
	const out: ContentRun[] = [];
	let pos = 0;
	if (from < to)
		for (const r of runs) {
			const end = pos + runLen(r);
			if (end > from)
				out.push(
					isAtom(r) ? r : { text: r.text.slice(max(0, from - pos), to - pos), marks: r.marks }
				);
			if ((pos = end) >= to) break;
		}
	return normalizeRuns(out);
};

const editRuns = (
	runs: readonly ContentRun[],
	offset: number,
	len: number,
	ins: readonly ContentRun[] = []
) =>
	normalizeRuns([
		...sliceRuns(runs, 0, (offset = max(0, offset))),
		...ins,
		...sliceRuns(runs, offset + len, INF)
	]);

const formatRuns = (
	runs: readonly ContentRun[],
	offset: number,
	len: number,
	marks: Marks
): ContentRun[] =>
	editRuns(
		runs,
		(offset = max(0, offset)),
		len,
		sliceRuns(runs, offset, offset + len).map(
			(r): ContentRun => (isAtom(r) ? r : { text: r.text, marks: { ...r.marks, ...marks } })
		)
	);

type Node = [
	type: string,
	parent: BlockId | null,
	data: Record<string, unknown>,
	runs: ContentRun[],
	children: BlockId[]
];

type Snapshot = [
	nodes: Map<BlockId, Node | null>,
	roots?: BlockId[],
	docData?: Record<string, unknown>
];
type HistoryEntry = [time: number, snapshot: Snapshot, sel?: HistorySelSlot];

export type LocalBackendOptions = {
	initial?: JsonDoc;
	captureTimeout?: number;
	historyLimit?: number;
};

/**
 * First-principles local document backend:
 * flat `Map<BlockId, Node>` + child ID arrays + lightweight snapshot undo/redo.
 */
export const createLocalBackend = (options: LocalBackendOptions = {}): DocBackend => {
	const { initial, captureTimeout = 500, historyLimit = 200 } = options,
		nodes = newMap<BlockId, Node>(),
		nodeOf = (id: BlockId) => nodes.get(id),
		has = (id: BlockId) => nodes.has(id),
		parentOf = (id: BlockId) => nodeOf(id)?.[1] ?? null;
	type LocalAnchor = [block: BlockId, offset: number, lost?: boolean];
	const anchors = newSet<LocalAnchor>();
	let roots: BlockId[] = [];
	let docData: Record<string, unknown> = {};
	let version = 0;

	let orderCache: [BlockId[], Map<BlockId, number>] | null = null;
	const getOrder = () => {
		if (orderCache) return orderCache;
		const ids: BlockId[] = [],
			idx = newMap<BlockId, number>(),
			walk = (list: readonly BlockId[]) => {
				for (const id of list) {
					const n = nodeOf(id);
					if (n) (idx.set(id, ids.push(id) - 1), walk(n[4]));
				}
			};
		walk(roots);
		return (orderCache = [ids, idx]);
	};

	const kidsOf = (p: BlockId | null): BlockId[] => (p === null ? roots : (nodeOf(p)?.[4] ?? []));
	const listeners = newSet<(change: ChangeReport) => void>();
	const undoStack: HistoryEntry[] = [];
	const redoStack: HistoryEntry[] = [];

	let lastOrigin: unknown;
	let lastTrack: UndoStepTrack | null = null;

	const createSpec = (
		spec: BlockSpec,
		parent: BlockId | null,
		onNew?: (id: BlockId) => void,
		runs = normalizeRuns(spec.runs ?? []),
		id = spec.id ?? nextId()
	): BlockId => (
		onNew?.(id),
		nodes.set(id, [
			spec.type,
			parent,
			spec.data ? clone(spec.data) : {},
			runs,
			spec.children?.map((c) => createSpec(c, id, onNew)) ?? []
		]),
		id
	);

	const emit = (
		origin: unknown,
		dirty: ReadonlySet<BlockId>,
		orderChanged: ReadonlySet<BlockId | null>,
		removed: ReadonlySet<BlockId>,
		dataChanged: boolean,
		history?: boolean,
		fireWritten?: boolean
	): ChangeReport => {
		if (orderChanged.size || removed.size) orderCache = null;
		version++;
		const cb = fireWritten && (session.onWritten as ((ver: number) => void) | undefined);
		if (cb) (delete session.onWritten, cb(version));
		const report: ChangeReport = {
			version,
			local: true,
			...(history && { history }),
			origin,
			dirty,
			orderChanged,
			removed,
			dataChanged
		};
		for (const fn of listeners) fn(report);
		return report;
	};

	// [ch, marks, side, ins, del, fks?]
	type TrackUnit = [
		string | Extract<ContentRun, { atom: true }>,
		Marks | undefined,
		0 | 1,
		number,
		number,
		[number, Marks | undefined][]?
	];
	// [step, id, join, u, k, t, f, c?]
	type PreviewTrack = [
		step: HistoryEntry,
		id: BlockId,
		join: Point | undefined,
		u: TrackUnit[],
		k: number,
		t: [HistoryEntry, number, Set<BlockId>, boolean][],
		f: [BlockId, number, number, number?, 1?][],
		c?: boolean
	];
	const snapNode = (m: Map<BlockId, Node | null>, id: BlockId, src = nodeOf(id)) => (
		!m.has(id) && src && m.set(id, clone(src)),
		m.get(id)
	);
	const rmItem = <T>(a: T[] | undefined, x: T, rep?: T, i = a ? a.indexOf(x) : -1) =>
		i >= 0 && (rep && !a!.includes(rep) ? (a![i] = rep) : a!.splice(i, 1));
	const snapKids = (s: Snapshot, p: BlockId | null) => (p === null ? s[1] : s[0].get(p)?.[4]);
	const rmSnap = (
		s: Snapshot,
		id: BlockId,
		rep?: BlockId,
		p?: BlockId | null,
		n = s[0].get(id)
	) => ((p = n ? n[1] : p) !== undefined && rmItem(snapKids(s, p), id, rep), n && s[0].delete(id));
	const mkNode = (n: Node, runs: ContentRun[], kids = n[4].slice()): Node => [
		n[0],
		n[1],
		clone(n[2]),
		runs,
		kids
	];
	const setRuns = (
		m: Map<BlockId, Node | null>,
		k: BlockId,
		r: ContentRun[],
		fb?: Node | null,
		n = m.get(k)
	) => (n ? (n[3] = r) : m.set(k, mkNode(fb!, r)));
	let curPv: PreviewTrack | undefined;
	const pvCleared = newSet<BlockId>();
	const liveFrag = (f: PreviewTrack[6][number], at = INF, d = f[3]) =>
		f[2] < at && (!d || (d < 0 ? !!f[4] && at < INF : d >= at));
	const liveFrags = () => curPv![6].filter((f) => !f[3]).map((f) => f[0]);
	const pvConflicts = (s: Snapshot) =>
		snapConflicts(curPv![0][1], s) || liveFrags().some((k) => s[0].has(k));
	const fragIdx = (id?: BlockId | null, at = INF) =>
		curPv![6].findIndex((x) => x[0] === id && liveFrag(x, at));
	const hasFrag = (id?: BlockId | null) => fragIdx(id) >= 0;
	const trackFrag = (from: BlockId, into: BlockId, move?: boolean) => {
		if (move && curPv![1] === from) curPv![1] = into;
		for (const r of curPv![5])
			if (move ? r[2].delete(from) : r[2].has(from)) (r[2].add(into), snapNode(r[0][1][0], into));
	};
	const toUnits = (
		runs: readonly ContentRun[],
		side: 0 | 1 = 0,
		ins = 0,
		del = 0,
		out: TrackUnit[] = []
	): TrackUnit[] => {
		for (const r of runs) {
			const a = isAtom(r),
				m = a ? undefined : cleanMarks(r.marks);
			for (const c of a ? [r] : r.text.split('')) out.push([c, m, side, ins, del]);
		}
		return out;
	};
	const nextFrag = (idx: number, at = INF) =>
		curPv![6].find((x, j) => j > idx && x[2] < at && (liveFrag(x, at) || x[4]));
	const fragRange = (idx: number, at = INF): [number, number] => [
		curPv![6][idx]![1],
		nextFrag(idx, at)?.[1] ?? curPv![3].length
	];
	const renderPv = (side: 0 | 1, beforeStep = INF, fid?: BlockId): ContentRun[] => {
		const stream = curPv![3],
			fi = side ? 0 : fragIdx(fid ?? curPv![1], beforeStep);
		if (!side && fi < 0) return [];
		const [from, to] = side ? [0, stream.length] : fragRange(fi, beforeStep),
			out: ContentRun[] = [];
		for (let i = from; i < to; i++) {
			const [ch, um, sd, ins, del, fks] = stream[i]!;
			if (
				sd === side &&
				ins !== -3 &&
				ins < beforeStep &&
				(!del || del === -3 || del >= beforeStep)
			) {
				const fm = fks?.find((f) => f[0] >= beforeStep);
				out.push(isString(ch) ? { text: ch, marks: fm ? fm[1] : um } : ch);
			}
		}
		return normalizeRuns(out);
	};
	const syncTracked = (
		[[, [m]], stepK, s0, s1]: readonly [HistoryEntry, number, Iterable<BlockId>, boolean],
		skipId?: BlockId,
		fb?: Node | null
	) => {
		const join = curPv![2];
		for (const fid of s0) {
			const n = fid !== skipId && m.get(fid);
			if (n) n[3] = renderPv(0, stepK, fid);
		}
		if (s1 && join) {
			const k = join.block;
			if (m.get(k) || fb) setRuns(m, k, renderPv(1, stepK), fb);
		}
	};
	const findAfter = (list: BlockId[], from: number, target: BlockId[]) => {
		let p = -1;
		while (from < list.length && (p = target.indexOf(list[from++]!)) < 0);
		return p;
	};
	const spliceAt = <T>(list: T[], idx: number, item: T) =>
		list.splice(idx < 0 ? list.length : idx, 0, item);
	const mergeIds = (
		snapshot: Map<BlockId, Node | null>,
		parentId: BlockId | null,
		was: BlockId[],
		live: BlockId[]
	) => {
		const own = (x: BlockId) => snapshot.get(x)?.[1] === parentId,
			out = live.filter((x) => !snapshot.has(x) || own(x));
		was.forEach((x, i) => {
			if (own(x) && !out.includes(x)) {
				let k = findAfter(was, i + 1, out);
				for (let j = i; j-- && k < 0; ) if ((k = out.indexOf(was[j]!)) >= 0) k++;
				spliceAt(out, k, x);
			}
		});
		return out;
	};
	const mergeSnap = (
		snap: Snapshot,
		liveRoots: BlockId[],
		getCur: (k: BlockId) => Node | null | undefined,
		keepRuns: (k: BlockId) => boolean,
		dropped?: Set<BlockId>
	) => {
		const [m] = snap;
		if (snap[1]) snap[1] = mergeIds(m, null, snap[1], liveRoots);
		for (const [k, n] of m)
			if (n) {
				const cur = getCur(k);
				if (cur) n[4] = mergeIds(m, k, n[4], cur[4]);
				if (!keepRuns(k))
					if (cur) n[3] = cur[3];
					else if (dropped && !snapKids(snap, n[1])?.includes(k)) (m.delete(k), dropped.add(k));
			}
	};
	const patchNode = (
		m: Map<BlockId, Node | null>,
		op: Extract<Op, { op: 'patch' }>,
		n = m.get(op.target!)
	) => n && (op.type && (n[0] = op.type), (n[2] = applyPatch(n[2], op.data) ?? n[2]));
	const spliceIns = (
		ins: string | { id?: string; type: string; data?: Record<string, unknown> } | undefined,
		marks?: Marks
	): ContentRun[] =>
		!ins
			? []
			: [
					isString(ins)
						? { text: ins, marks }
						: {
								atom: true,
								id: ins.id ?? nextId('a'),
								type: ins.type,
								data: ins.data && clone(ins.data)
							}
				];
	const commit = (
		ops: readonly Op[],
		origin: unknown = 'local',
		next?: (applied: readonly Op[]) => readonly Op[]
	): ChangeReport | null => {
		if (!ops[0]) return null;
		const activePv =
			curPv && origin !== ORIGIN_HISTORY && origin !== ORIGIN_SEED ? curPv : undefined;
		const dirty = newSet<BlockId>(),
			orderChanged = newSet<BlockId | null>(),
			removed = newSet<BlockId>();
		let dataChanged = false;

		const beforeNodes = newMap<BlockId, Node | null>();
		let beforeRoots: BlockId[] | undefined;
		let beforeData: Record<string, unknown> | undefined;

		const mod = (id: BlockId, n = nodeOf(id)) => (
			n && (snapNode(beforeNodes, id), dirty.add(id)),
			n
		);
		// Copy on write keeps the previous list available to history and readers.
		const editKids = (p: BlockId | null, n?: Node) => (
			orderChanged.add(p),
			(orderCache = null),
			p === null
				? ((beforeRoots ??= roots), (roots = roots.slice()))
				: (snapNode(beforeNodes, p), ((n = nodeOf(p)!)[4] = n[4].slice()))
		);
		const dropFrom = (
			p: BlockId | null,
			id: BlockId,
			rep: readonly BlockId[] = [],
			idx = kidsOf(p).indexOf(id)
		) => (idx >= 0 && editKids(p).splice(idx, 1, ...rep), idx);
		const spliceKids = (p: BlockId | null, idx: number, ids: readonly BlockId[], k = editKids(p)) =>
			k.splice(clamp0(idx, k.length), 0, ...ids);
		const reparent = (children: readonly BlockId[], parent: BlockId | null) => {
			for (const id of children) mod(id)![1] = parent;
		};
		const addNew = (sid: BlockId) => (beforeNodes.set(sid, null), dirty.add(sid)),
			dropNode = (sid: BlockId) => (
				snapNode(beforeNodes, sid),
				nodes.delete(sid),
				removed.add(sid)
			),
			dropTree = (sid: BlockId) => {
				const cur = nodeOf(sid);
				if (cur) (dropNode(sid), cur[4].forEach(dropTree));
			},
			shiftAnchors = (block: BlockId, fn: (a: LocalAnchor) => void) => {
				for (const a of anchors) if (a[0] === block) fn(a);
			};

		const appliedAll: Op[] = [],
			mergeSrc = newMap<Op, [ContentRun[], ContentRun[]]>(),
			splitSrc = newMap<BlockId, BlockId>();
		let batch: readonly Op[] = ops;
		for (let pass = 0; batch[0] && pass < 8; pass++) {
			for (let op of batch) {
				switch (op.op) {
					case OP_SPLICE: {
						const { block, ins } = op,
							cur = nodeOf(block);
						if (cur) {
							const total = runsLen(cur[3]),
								off = clamp0(op.offset, total),
								del = clamp0(op.del, total - off);
							if (del || ins) {
								const insRuns = spliceIns(ins, op.marks),
									insLen = runsLen(insRuns);
								if (ins && !isString(ins) && !ins.id)
									op = { ...op, ins: insRuns[0] as Extract<ContentRun, { atom: true }> };
								mod(block)![3] = editRuns(cur[3], off, del, insRuns);
								shiftAnchors(block, (a) => {
									if (a[1] > off) {
										if (a[1] <= off + del) a[2] = true;
										a[1] = max(a[1] - del, off) + insLen;
									}
								});
							}
						}
						break;
					}
					case OP_FORMAT: {
						const { block, offset, len } = op,
							cur = len > 0 && nodeOf(block);
						if (cur && offset < runsLen(cur[3]))
							mod(block)![3] = formatRuns(cur[3], offset, len, op.marks);
						break;
					}
					case 'insert': {
						const { parent, blocks: specs } = op;
						if (specs[0] && (!parent || has(parent)))
							spliceKids(
								parent,
								op.index,
								specs.map((spec) => createSpec(spec, parent, addNew))
							);
						break;
					}
					case OP_REMOVE: {
						const set = newSet(op.ids.filter(has)),
							ord = set.size && op.promote ? getOrder()[1] : null;
						for (const id of ord ? [...set].sort((a, b) => ord.get(b)! - ord.get(a)!) : set) {
							const n = nodeOf(id);
							if (n) {
								const promoted = ord ? n[4].filter((c) => !set.has(c)) : [];
								(dropFrom(n[1], id, promoted), reparent(promoted, n[1]));
								(ord ? dropNode : dropTree)(id);
							}
						}
						break;
					}
					case OP_MOVE: {
						let { parent, index: dest } = op;
						const ids = pruneMoveIds(op.ids.filter(has), parentOf);
						if (
							ids[0] &&
							(!parent || has(parent)) &&
							!hasAncestor(backend, parent, (c) => ids.includes(c))
						) {
							for (const id of ids) {
								const oldP = parentOf(id),
									at = dropFrom(oldP, id);
								if (at >= 0 && oldP === parent && at < dest) dest--;
							}
							(reparent(ids, parent), spliceKids(parent, dest, ids));
						}
						break;
					}
					case OP_PATCH: {
						const { target, data } = op;
						if (target === null) {
							const nd = applyPatch(docData, data);
							if (nd) ((beforeData ??= docData), (docData = nd), (dataChanged = true));
						} else {
							const cur = nodeOf(target);
							if (cur) {
								const nd = applyPatch(cur[2], data),
									type = op.type ?? cur[0];
								if (nd || type !== cur[0]) (mod(target), (cur[0] = type), nd && (cur[2] = nd));
							}
						}
						break;
					}
					case OP_SPLIT: {
						const { block, newId } = op,
							n = mod(block);
						if (n) {
							const [t, p, , r] = n,
								at = clamp0(op.offset, runsLen(r));
							createSpec({ id: newId, type: op.type ?? t }, p, addNew, sliceRuns(r, at, INF));
							n[3] = sliceRuns(r, 0, at);
							splitSrc.set(newId, block);
							shiftAnchors(block, (a) => a[1] > at && ((a[0] = newId), (a[1] -= at)));
							spliceKids(p, kidsOf(p).indexOf(block) + 1, [newId]);
						}
						break;
					}
					case OP_MERGE: {
						const { from: fid, into: iid } = op,
							from = nodeOf(fid),
							into = nodeOf(iid);
						if (from && into && !hasAncestor(backend, iid, (c) => c === fid)) {
							const [, fp, , fr, fc] = from,
								ir = into[3],
								intoPrevLen = runsLen(ir),
								sameParent = fp === iid;
							mergeSrc.set(op, [fr, ir]);
							mod(iid)![3] = normalizeRuns([...ir, ...fr]);
							shiftAnchors(fid, (a) => ((a[0] = iid), (a[1] += intoPrevLen)));
							dropFrom(fp, fid, sameParent ? fc : []);
							if (fc[0]) (reparent(fc, iid), !sameParent && spliceKids(iid, INF, fc));
							dropNode(fid);
						}
					}
				}
				appliedAll.push(op);
			}
			if (!next) break;
			batch = next(batch);
		}
		if (next && batch[0]) console.warn('[edytor] normalize cap');

		if (!dirty.size && !orderChanged.size && !removed.size && !dataChanged) return null;

		const rmPvSnap = (id: BlockId, rep?: BlockId) =>
				rmSnap(curPv![0][1], id, rep, beforeNodes.get(id)?.[1]),
			dieFrag = (idx: number, who: number, f = curPv![6][idx]!) => ((f[3] = who), (f[4] = 1)),
			markRec = (rec: PreviewTrack[5][number] | undefined, s: 0 | 1, id: BlockId) =>
				rec && (s ? (rec[3] = true) : rec[2].add(id)),
			markUnit = (rec: PreviewTrack[5][number] | undefined, u: TrackUnit, id: BlockId) =>
				u[3] !== -3 && markRec(rec, u[2], id),
			applyStreamOp = (op: Op, who: number, rec?: PreviewTrack[5][number]): boolean | undefined => {
				const [, , join, stream, , , frags] = curPv!,
					kind = op.op,
					blk = kind === OP_MERGE ? op.into : (op as { block?: BlockId }).block,
					fi = fragIdx(blk),
					isRem = who === -9,
					notPv = who !== -3,
					tag = isRem ? 0 : who,
					spliceUnits = (pos: number, ins: TrackUnit[], from = fi) => {
						const n = ins.length;
						for (let i = 0; i < n; i += 4096) stream.splice(pos + i, 0, ...ins.slice(i, i + 4096));
						for (let j = from + 1; j < frags.length; j++)
							if (frags[j]![1] >= pos) frags[j]![1] += n;
					},
					insertUnits = (
						pos: number,
						runs: readonly ContentRun[] | undefined,
						side: 0 | 1,
						from = fi
					) => runs && spliceUnits(pos, toUnits(runs, side, tag), from);
				if (kind === OP_MERGE) {
					const { from, into } = op,
						ffi = fragIdx(from),
						mergeRuns = (side: 0 | 1) =>
							mergeSrc.get(op)?.[side] ?? beforeNodes.get(side ? into : from)?.[3],
						retireFrag = (rep?: BlockId) =>
							rec
								? (rep && curPv![1] === from && (curPv![1] = rep),
									rec[2].add(from),
									rmPvSnap(from, rep))
								: isRem && trackFrag(from, into, true),
						copyFragUnits = (): TrackUnit[] => {
							const copies: TrackUnit[] = [];
							for (let [i, fhi] = fragRange(ffi); i < fhi; i++) {
								const u = stream[i]!,
									[ch, um, sd, ins, del, fks] = u;
								if ((isRem ? del !== -9 : !del || del === -3) && (!sd || del !== -3)) {
									copies.push([ch, um, sd, rec && ins !== -3 ? who : ins, del, clone(fks)]);
									u[4] = who;
								}
							}
							dieFrag(ffi, who);
							return copies;
						};
					if (fi < 0) {
						if (ffi < 0 || (!rec && !isRem)) return;
						const mr = mergeRuns(1),
							ff = frags[ffi]!;
						if (rec)
							spliceUnits(
								stream.length,
								[...toUnits(mr ?? [], 0, who), ...copyFragUnits()],
								frags.push([into, stream.length, who])
							);
						else (insertUnits(ff[1], mr, 0, ffi), (ff[0] = into));
						retireFrag(into);
					} else {
						const [, hi] = fragRange(fi),
							next = nextFrag(fi);
						if (next?.[0] === from && liveFrag(next)) {
							next[3] = who;
							retireFrag();
						} else if (notPv && ffi >= 0) {
							spliceUnits(hi, copyFragUnits());
							retireFrag(curPv![1] === from ? into : undefined);
						} else if (notPv) insertUnits(hi, mergeRuns(0), 0);
						markRec(rec, 0, into);
					}
					return true;
				}
				if (fi < 0) return;
				const [lo, hi] = fragRange(fi),
					mark = (s: 0 | 1) => markRec(rec, s, blk!),
					live: number[] = [];
				for (let i = lo; i < hi; i++) if (!stream[i]![4]) live.push(i);
				const ll = live.length,
					off = clamp0((op as { offset: number }).offset, ll),
					deadCut = frags[fi + 1];
				let pos = live[off] ?? (deadCut?.[3] && (live.at(-1) ?? -1) < deadCut[1] ? deadCut[1] : hi);
				if (kind === OP_SPLIT) {
					if (!off) pos = lo;
					const { newId } = op;
					spliceAt(
						frags,
						frags.findIndex((x, j) => j > fi && x[1] >= pos),
						[newId, pos, tag]
					);
					if (isRem) trackFrag(blk!, newId);
					else if (frags[fi]![2] < who) mark(0);
				} else if (kind === OP_SPLICE) {
					const del = clamp0(op.del, ll - off),
						insRuns = spliceIns(op.ins, op.marks);
					if (!del && !insRuns[0]) return;
					const prev = stream[live[off - 1]!];
					for (let i = 0; i < del; i++) {
						const u = stream[live[off + i]!]!;
						u[4] = who;
						markUnit(rec, u, blk!);
					}
					if (insRuns[0]) {
						const after = prev?.[3] === -3 || prev?.[2],
							side: 0 | 1 =
								join && notPv && (after || (!prev && stream[live[off]!]?.[2] !== 0)) ? 1 : 0;
						if (notPv) {
							let u: TrackUnit;
							if (!after && !side) while (pos > lo && stream[pos - 1]![4] === -3) pos--;
							else
								while (pos < hi && ((u = stream[pos]!)[4] === -3 || (side && u[3] === -3 && u[4])))
									pos++;
							mark(side);
						}
						insertUnits(pos, insRuns, side);
					}
				} else if (kind === OP_FORMAT && op.len > 0) {
					const merge = (m?: Marks) => cleanMarks({ ...m, ...op.marks });
					for (const i of live.slice(off, off + op.len)) {
						const u = stream[i]!;
						if (isString(u[0])) {
							if (rec) {
								const fks = (u[5] ??= []);
								if (fks.at(-1)?.[0] !== who) fks.push([who, u[1]]);
								markUnit(rec, u, blk!);
							} else if (isRem && u[5]) for (const f of u[5]) f[1] = merge(f[1]);
							u[1] = merge(u[1]);
						}
					}
				} else return;
				return true;
			},
			killFrag = (fid: BlockId, who: number, rec?: PreviewTrack[5][number]) => {
				const [, id, , stream] = curPv!,
					fi = fragIdx(fid);
				if (fi < 0) return;
				for (let [i, hi] = fragRange(fi); i < hi; i++) {
					const u = stream[i]!;
					if (!u[4] || (who === -9 && u[4] === -3)) ((u[4] = who), markUnit(rec, u, fid));
				}
				dieFrag(fi, who);
				const rep = fid === id ? liveFrags()[0] : undefined;
				if (rec) (rmPvSnap(fid, rep), fid !== id && rec[2].add(fid));
				if (rep) curPv![1] = rep;
				return true;
			};
		let fireWritten: boolean | undefined;
		if (!UNTRACKED_ORIGIN.test(String(origin))) {
			const t = now(),
				h = session.hist as HistoryHook | undefined,
				sealing = session.seal,
				coalesce = session.coalesce as HistoryEntry | undefined,
				mkEntry = (): HistoryEntry => [
					t,
					[beforeNodes, beforeRoots, beforeData],
					h && { before: h.before }
				],
				mergeEntry = (target: HistoryEntry, b = target[1]) => (
					(target[0] = t),
					beforeNodes.forEach((n, k) => b[0].has(k) || b[0].set(k, n)),
					(b[1] ??= beforeRoots),
					(b[2] ??= beforeData),
					target
				);
			session.seal = session.coalesce = undefined;
			let entry: HistoryEntry | undefined;
			if (sealing || coalesce) {
				entry = coalesce ? mergeEntry(coalesce) : (session.sealed = mkEntry());
				if (coalesce && curPv) {
					mergeSnap(
						coalesce[1],
						beforeRoots ?? roots,
						(k) => beforeNodes.get(k) ?? nodeOf(k),
						(k) => k === curPv![1] || hasFrag(k) || pvCleared.has(k)
					);
					syncTracked([coalesce, INF, liveFrags(), !!(curPv[2] && !has(curPv[2].block))]);
					for (const op of appliedAll) applyStreamOp(op, -3);
				}
				fireWritten = true;
				((lastOrigin = undefined), (lastTrack = null));
			} else {
				entry = undoStack.at(-1);
				const nextTrack = canCoalesce(lastTrack, ops),
					isNew =
						!entry || t - entry[0] > captureTimeout || origin !== lastOrigin || nextTrack === null,
					hadKeys = !isNew && activePv ? newSet(entry![1][0].keys()) : null;
				if (isNew) {
					undoStack.push((entry = mkEntry()));
					if (undoStack.length > historyLimit) undoStack.shift();
				} else mergeEntry(entry!);
				lastOrigin = origin;
				lastTrack = ops.some((o) => o.op === OP_SPLIT) ? null : (nextTrack ?? trackableStep(ops));
				redoStack.length = 0;
				if (activePv) {
					const [[, sSnap], id, join, , pvK, tList, frags] = activePv,
						eSnap = entry![1],
						[es] = eSnap;
					if (pvConflicts(eSnap)) {
						const [ss] = sSnap,
							qb = join?.block,
							had = (k: BlockId) => hadKeys?.has(k),
							inS = (k?: BlockId | null) => ss.has(k as BlockId),
							isOther = (k?: BlockId | null) => !!k && k !== id && k !== qb && !hasFrag(k),
							repOrig = (cid: BlockId, p = ss.get(cid)?.[1]) => (p !== id && inS(p) ? p : null),
							safe =
								!activePv[7] &&
								(() => {
									const liveF = liveFrags(),
										idxOf = (x: BlockId) => liveF.indexOf(x),
										movedIds: BlockId[] = [],
										mergedF = newSet<BlockId>(),
										isCont = (k?: BlockId | null) =>
											isOther(k) && !pvCleared.has(k!) && !!ss.get(k!) && has(k!),
										bad = (k?: BlockId | null) => inS(k) && !isCont(k),
										idFi = fragIdx(id),
										idR = idFi >= 0 && fragRange(idFi);
									let idEmptied = !!idR && idR[0] === idR[1];
									for (const o of appliedAll) {
										const k = o.op,
											blk = (o as { block?: BlockId }).block;
										if (k === OP_MOVE) {
											if (o.ids.some((c) => inS(c) && !hasFrag(c) && !repOrig(c))) return false;
											movedIds.push(...o.ids);
										} else if (k === OP_SPLIT) {
											const fi = idxOf(blk!);
											if (fi >= 0) {
												if (blk === id && !o.offset) idEmptied = true;
												liveF.splice(fi + 1, 0, o.newId);
											} else if (bad(blk)) return false;
										} else if (k === OP_MERGE) {
											const { from, into } = o,
												fi = idxOf(into),
												ffi = idxOf(from);
											if (into === id) idEmptied = false;
											if (ffi >= 0 && (fi >= 0 || !inS(into)))
												(mergedF.add(from), liveF.splice(ffi, 1));
											else if (inS(from) || hasFrag(from) || (fi < 0 && bad(into))) return false;
										} else if (k === OP_REMOVE) {
											for (const r of o.ids) rmItem(liveF, r);
										} else if (k === OP_SPLICE && blk === id && o.ins) idEmptied = false;
									}
									return (
										![...removed].some(
											(x) =>
												!mergedF.has(x) &&
												inS(x) &&
												!(x === id ? !!liveF[0] && idEmptied : hasFrag(x))
										) &&
										!snapConflicts(
											sSnap,
											eSnap,
											(k) => k === qb || hasFrag(k) || movedIds.includes(k) || isCont(k)
										)
									);
								})();
						const mergeKids = (k: BlockId, n: Node, en = es.get(k)) =>
							en && (en[4] = mergeIds(ss, k, n[4], en[4]));
						if (sSnap[1] && eSnap[1]) eSnap[1] = mergeIds(ss, null, sSnap[1], eSnap[1]);
						if (!safe) {
							activePv[7] = true;
							for (const [k, n] of ss)
								if (n)
									if (k === id || k === qb) {
										if (!had(k)) es.set(k, mkNode(n, renderPv(+(k !== id) as 0 | 1, pvK)));
									} else mergeKids(k, n) || snapNode(es, k, n);
							const rmId = removed.has(id);
							for (const fid of liveFrags())
								if (fid !== id) {
									const cur = es.get(fid),
										live = nodeOf(fid);
									if (cur ? !had(fid) : rmId && live) setRuns(es, fid, renderPv(0, pvK, fid), live);
								}
						} else {
							let rec = tList.find((x) => x[0] === entry);
							if (!rec) tList.push((rec = [entry!, activePv[4]++, newSet<BlockId>(), false]));
							const [, stepK, s0] = rec,
								movedKids = newSet<BlockId>(),
								sq = ss.get(qb!),
								markFrag = (k?: BlockId | null) => hasFrag(k) && s0.add(k!);
							for (const op of appliedAll) {
								const k = op.op;
								if (k === OP_PATCH) {
									patchNode(ss, op);
									markFrag(op.target);
								} else if (k === OP_MOVE) {
									const p = op.parent;
									markFrag(p);
									for (const cid of op.ids) {
										let origP: BlockId | null | undefined;
										if (markFrag(cid)) {
											const sn = ss.get(cid);
											if (sn && sn[1] !== p) (rmItem(snapKids(sSnap, sn[1]), cid), (sn[1] = p));
										} else if ((origP = repOrig(cid))) {
											movedKids.add(cid);
											const ek = es.get(cid);
											snapNode(es, origP, ss.get(origP)!);
											if (origP === qb) rec[3] = true;
											if (ek) ek[1] = origP;
											rmSnap(sSnap, cid);
										}
									}
								} else if (k === OP_REMOVE) for (const rid of removed) killFrag(rid, stepK, rec);
								else applyStreamOp(op, stepK, rec);
							}
							for (const f of frags) {
								const fid = f[0],
									isId = fid === id;
								if (liveFrag(f, stepK)) {
									const bn = beforeNodes.get(fid);
									if (
										bn &&
										!eq(isId ? bn[4].filter((c) => !movedKids.has(c)) : bn[4], nodeOf(fid)?.[4])
									)
										s0.add(fid);
									const inE = es.has(fid);
									if (!had(fid) && (isId || inE)) {
										if (!s0.has(fid) && f[3] !== stepK && (join || !inE)) es.delete(fid);
										else if (!isId) s0.add(fid);
										else {
											const src = bn ?? ss.get(id);
											if (src)
												es.set(
													id,
													mkNode(
														src,
														renderPv(0, stepK, fid),
														src[4].filter((c) => !movedKids.has(c) && !sq?.[4].includes(c))
													)
												);
										}
									}
								}
							}
							for (const [k, sn] of ss) if (sn && isOther(k)) mergeKids(k, sn);
							syncTracked(rec, had(id) ? undefined : id, sq);
						}
					}
				}
			}
			if (h) h.last = entry![2];
		} else if (undoStack[0] || redoStack[0] || activePv) {
			const snaps = [...undoStack, ...redoStack, ...(activePv ? [activePv[0]] : [])].map(
					(e) => e[1]
				),
				insertInList = (s: Snapshot, dst: BlockId | null, cid: BlockId, after?: BlockId) => {
					const list = snapKids(s, dst);
					if (!list) return;
					rmItem(list, cid);
					let k = after ? list.indexOf(after) : -1,
						live: BlockId[];
					spliceAt(
						list,
						k >= 0 ? k + 1 : findAfter((live = kidsOf(dst)), live.indexOf(cid) + 1, list),
						cid
					);
				},
				dropChildAll = (x: BlockId, keep?: BlockId | null) => {
					const rm = keep === undefined;
					for (const s of snaps) {
						const [m, r] = s;
						if (rm) m.delete(x);
						for (const [k, n] of m)
							if (n) {
								if (rm && n[1] === x) insertInList(s, (n[1] = parentOf(k)), k);
								if (k !== keep) rmItem(n[4], x);
							}
						if (keep !== null) rmItem(r, x);
					}
				};
			let trackedSet: Set<Snapshot> | undefined, killedFrag: boolean | undefined;
			if (activePv) {
				const tList = activePv[5];
				let ch: boolean | undefined;
				for (const op of appliedAll) ch = applyStreamOp(op, -9) || ch;
				for (const rid of removed) killedFrag = killFrag(rid, -9) || killedFrag;
				if (tList[0]) {
					trackedSet = newSet(tList.map((x) => x[0][1]));
					if (ch || killedFrag) for (const r of tList) syncTracked(r);
				}
			}
			if (orderChanged.size)
				for (const [id, before] of beforeNodes) {
					const live = nodeOf(id);
					if (live && before?.[1] !== live[1]) {
						const dst = live[1],
							src = !before ? splitSrc.get(id) : undefined;
						if (before) dropChildAll(id, dst);
						for (const s of snaps) {
							const n = s[0].get(id);
							if (before && n) n[1] = dst;
							if (n !== null) insertInList(s, dst, id, src);
						}
					}
				}
			for (const rid of removed) dropChildAll(rid);
			if (
				killedFrag &&
				trackedSet &&
				activePv![2] &&
				!activePv![3].some((u) => u[2] && (!u[4] || u[4] === -3))
			)
				dropChildAll(activePv![2].block);
			for (const op of appliedAll) {
				const k = op.op;
				if (k === OP_MOVE && orderChanged.size) {
					const p = op.parent,
						moved = op.ids.filter((cid) => nodeOf(cid)?.[1] === p);
					for (const s of snaps) {
						const list = snapKids(s, p),
							keep = list && moved.filter((cid) => s[0].get(cid) !== null && list.includes(cid));
						if (keep) {
							keep.forEach((cid) => rmItem(list, cid));
							for (let i = keep.length; i--; ) insertInList(s, p, keep[i]!);
						}
					}
				} else if (k === OP_PATCH) for (const s of snaps) patchNode(s[0], op);
				else if (k === OP_FORMAT && op.len > 0) {
					const { block, offset, len } = op,
						cur = nodeOf(block),
						slice = (n: Node) => runsText(n[3]).slice(offset, offset + len),
						seg = cur && slice(cur);
					if (seg?.length === len) {
						const skip = trackedSet && hasFrag(block);
						for (const s of snaps) {
							const n = !(skip && trackedSet!.has(s)) && s[0].get(block);
							if (n && slice(n) === seg) n[3] = formatRuns(n[3], offset, len, op.marks);
						}
					}
				}
			}
		}

		return emit(origin, dirty, orderChanged, removed, dataChanged, false, fireWritten);
	};

	const seed = (doc: JsonDoc) => {
		nodes.clear();
		docData = doc.data ? clone(doc.data) : {};
		roots = doc.children.map((spec) => createSpec(spec, null));
		undoStack.length = redoStack.length = 0;

		lastOrigin = undefined;
		lastTrack = null;
		const dirty = newSet(nodes.keys());
		emit(ORIGIN_SEED, dirty, newSet([null, ...dirty]), newSet(), true);
	};

	if (initial) seed(initial);

	const runHistory = (
		from: HistoryEntry[],
		to: HistoryEntry[],
		dir: 0 | 1
	): ChangeReport | null => {
		const entry = from.pop();
		if (!entry) return null;

		lastTrack = null;
		const dirty = newSet<BlockId>(),
			orderChanged = newSet<BlockId | null>(),
			removed = newSet<BlockId>(),
			snap = entry[1],
			[sNodes, sRoots, sData] = snap;
		if (sData) ((snap[2] = docData), (docData = sData));
		if (sRoots) ((snap[1] = roots), (roots = sRoots), orderChanged.add(null));
		for (const [id, val] of sNodes) {
			const prev = nodeOf(id);
			sNodes.set(id, prev ?? null);
			if (!val) (nodes.delete(id), removed.add(id));
			else {
				(nodes.set(id, val), dirty.add(id));
				if (!eq(prev?.[4], val[4])) orderChanged.add(id);
			}
		}
		if (orderChanged.size || removed.size) {
			for (const [id, n] of nodes) {
				if (n[1] && !has(n[1])) ((n[1] = null), dirty.add(id), orderChanged.add(null));
				const cyc = [id];
				let cur = n[1];
				while (cur && !cyc.includes(cur)) (cyc.push(cur), (cur = parentOf(cur)));
				if (cur) {
					const brk =
							cyc
								.slice(cyc.indexOf(cur))
								.find((x) => sNodes.has(x) && parentOf(x) !== sNodes.get(x)?.[1]) ?? cur,
						bn = nodeOf(brk)!,
						fb = sNodes.get(brk)?.[1];
					(dirty.add(brk),
						orderChanged.add(bn[1]),
						orderChanged.add((bn[1] = has(fb as BlockId) && !cyc.includes(fb!) ? fb! : null)));
				}
			}
			const setKids = (p: BlockId | null, next: BlockId[]) => (
					p === null ? (roots = next) : (nodeOf(p)![4] = next),
					orderChanged.add(p)
				),
				seen = newSet<BlockId>(),
				cleanKids = (
					p: BlockId | null,
					list = kidsOf(p),
					out = list.filter((c) => nodeOf(c)?.[1] === p && !seen.has(c) && !!seen.add(c))
				) => out.length !== list.length && setKids(p, out);
			cleanKids(null);
			for (const [id] of nodes) cleanKids(id);
			for (const [id, n] of nodes) if (!seen.has(id)) setKids(n[1], [...kidsOf(n[1]), id]);
		}
		to.push(entry);
		const h = session.hist as HistoryHook | undefined;
		if (h) h.restored = entry[2]?.[dir ? 'after' : 'before'];
		return emit(ORIGIN_HISTORY, dirty, orderChanged, removed, !!sData, true);
	};

	const runsOf = (id: BlockId) => nodeOf(id)?.[3] ?? [],
		lenOf = (id: BlockId) => runsLen(runsOf(id));
	const backend: DocBackend = {
		get version() {
			return version;
		},
		docData: () => docData,
		children: kidsOf,
		block: (id, n = nodeOf(id)): BlockRecord | undefined =>
			n && { id, type: n[0], parent: n[1], data: { ...n[2] }, runs: n[3] },
		order: () => getOrder()[0],
		indexOf: (id) => getOrder()[1].get(id) ?? -1,
		parentOf,
		positionOf: (id, n = nodeOf(id), index = n ? kidsOf(n[1]).indexOf(id) : -1) =>
			index < 0 ? undefined : { parent: n![1], index },
		lengthOf: lenOf,
		textOf: (id) => runsText(runsOf(id)),
		marksAt: (p: Point): Marks => {
			let pos = 0;
			const runs = runsOf(p.block);
			return {
				...(
					(runs.find((r) => p.offset - 1 < (pos += runLen(r))) ?? runs.at(-1)) as {
						marks?: Marks;
					}
				)?.marks
			};
		},
		toJSON: (): JsonDoc => ({
			...(hasKeys(docData) && { data: clone(docData) }),
			children: roots.map((id) => blockToSpec(backend, id, true)!)
		}),
		commit,
		seed,
		canUndo: () => !!undoStack[0],
		canRedo: () => !!redoStack[0],
		undo: () => {
			const top = undoStack.at(-1);
			if (curPv && top && pvConflicts(top[1])) {
				(session.previewUndo as ((f?: boolean) => void) | undefined)?.(true);
				if (curPv) return null;
			}
			return runHistory(undoStack, redoStack, 0);
		},
		redo: () => runHistory(redoStack, undoStack, 1),
		stopCapturing: () => (lastTrack = null),
		anchorAt: (p: Point, a: LocalAnchor = [p.block, p.offset]): Anchor => (anchors.add(a), a),
		resolveAnchor: (a: Anchor, b = (a as LocalAnchor)?.[0]): Point | null =>
			b && has(b) ? { block: b, offset: min((a as LocalAnchor)[1], lenOf(b)) } : null,
		onChange: addListener(listeners),
		destroy: () => (listeners.clear(), anchors.clear())
	};
	const session = portsOf(backend);
	// Without history there is no provisional step to revoke on cancel.
	if (historyLimit > 0) session.draft = [undoStack, redoStack, historyLimit];
	session.pv = [
		(
			stepObj: object,
			id: BlockId,
			stepO: number,
			stepE: number,
			at: number,
			draftLen: number,
			join?: Point
		) => {
			const ss = (stepObj as HistoryEntry)[1][0],
				sn = ss.get(id);
			if (sn === undefined) return;
			const sr = sn?.[3] ?? [],
				jb = join?.block,
				sq = jb && ss.get(jb),
				s = +(!!sq && !has(jb)) as 0 | 1,
				sl = (r: ContentRun[], a: number, b: number, sd?: 0 | 1, ins?: number, del?: number) =>
					toUnits(sliceRuns(r, a, b), sd, ins, del),
				u: TrackUnit[] = [
					...sl(sr, 0, stepO),
					...sl(sr, stepO, sq ? INF : stepE, 0, 0, -3),
					...(sq ? [] : [...sl(runsOf(id), at, at + draftLen, 0, -3), ...sl(sr, stepE, INF)])
				],
				frags: PreviewTrack[6] = [[id, 0, 0]];
			if (sq) {
				const jo = join!.offset;
				if (!s) frags.push([jb, u.length, 0]);
				u.push(...sl(sq[3], 0, jo, s, 0, -3), ...sl(sq[3], jo, INF, s));
			}
			pvCleared.clear();
			for (const [k, n] of ss)
				if (n && k !== id && k !== jb && has(k) && !eq(n[3], runsOf(k))) pvCleared.add(k);
			return (curPv = [
				stepObj as HistoryEntry,
				id,
				s ? join : undefined,
				u,
				1,
				[],
				frags
			] as PreviewTrack);
		},
		// A foreign splice in a draft must survive local undo. Reconstruct the
		// preimage from surviving draft units instead of restoring stale text.
		(
			id: BlockId,
			at: number,
			units: Point[],
			stepObj: object,
			stateO: number,
			end?: Point,
			stateRuns?: ContentRun[]
		): boolean => {
			const entry = stepObj as HistoryEntry,
				[, snap, slot] = entry,
				[snapshot] = snap,
				liveId = has(id);
			const saved = liveId ? snapNode(snapshot, id) : (rmSnap(snap, id), undefined),
				useStream = curPv?.[0] === entry && liveId && hasFrag(id),
				dropped = newSet<BlockId>(),
				unitBlocks = newSet(units.map((p) => p.block));
			mergeSnap(
				snap,
				roots,
				nodeOf,
				(k) => k === id || unitBlocks.has(k) || (useStream && hasFrag(k)) || pvCleared.has(k),
				dropped
			);
			const eb = end?.block,
				tail = eb && !has(eb) && snapshot.get(eb),
				strip = (b: BlockId) =>
					units.reduceRight(
						(out, u) => (u.block === b ? editRuns(out, u.offset - 1, 1) : out),
						runsOf(b)
					);
			if (useStream)
				for (const fid of liveFrags())
					if (fid === id || has(fid)) {
						const r = renderPv(0, INF, fid);
						if (snapshot.get(fid) === null) {
							const cur = nodeOf(fid);
							if (cur && (r[0] || cur[4][0])) {
								snapshot.set(fid, mkNode(cur, r));
								const p = cur[1],
									pk = snapKids(snap, p);
								if (pk && !pk.includes(fid)) {
									const merged = mergeIds(snapshot, p, pk, kidsOf(p));
									p === null ? (snap[1] = merged) : (snapshot.get(p)![4] = merged);
								}
							}
							for (const [[, es]] of curPv![5]) {
								const en = es[0].get(fid);
								if (en && !en[3][0] && !en[4][0]) {
									es[0].set(fid, null);
									if (en[1] === null) es[1] ??= (snap[1] ?? roots).filter((x) => x !== fid);
								}
							}
						} else {
							const fn = snapNode(snapshot, fid);
							if (fn) fn[3] = r;
						}
					}
			if (useStream || saved)
				for (const b of unitBlocks) {
					const sn = !(useStream ? hasFrag(b) : b === id) && snapNode(snapshot, b);
					if (sn) sn[3] = strip(b);
				}
			if (useStream) {
				if (tail) tail[3] = renderPv(1);
			} else if (saved) {
				const runs = strip(id);
				if (tail) {
					saved[3] = editRuns(saved[3], 0, stateO, sliceRuns(runs, 0, at));
					tail[3] = editRuns(tail[3], end.offset, INF, sliceRuns(runs, at, INF));
				} else saved[3] = editRuns(runs, at, 0, stateRuns);
			}
			// Local history stores offsets. Move both ends with the draft seam.
			const shift = (p: Point, b = p.block) =>
				b === id || dropped.has(b)
					? { block: id, offset: at + (b === id ? p.offset - stateO : 0) }
					: p;
			for (const side of [slot?.before, slot?.after]) {
				const sel = side?.sel;
				if (sel?.kind === 'range')
					side!.sel = { ...sel, anchor: shift(sel.anchor), focus: shift(sel.focus) };
			}
			return true;
		},
		(pv?: PreviewTrack) => curPv === pv && ((curPv = undefined), pvCleared.clear())
	];
	session.anchors = anchors;

	return backend;
};
