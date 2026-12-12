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
	Selection,
	TextRun
} from './types.js';

export type SavedSel = {
	readonly sel: Selection;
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
/* @__NO_SIDE_EFFECTS__ */
export const portSetter =
	<T>(key: string) =>
	(editor: object, val: T): void => {
		portsOf(editor)[key] = val;
	};

// 0 = other, 1 = format, [2|3|4, block, offset] = ins | del | atom
export type UndoStepTrack = 0 | 1 | readonly [2 | 3 | 4, BlockId, number];

export const trackableStep = (ops: readonly Op[]): UndoStepTrack => {
	if (ops.length && ops.every((o) => o.op === 'format')) return 1;
	const o = ops.length === 1 ? ops[0]! : null;
	if (o?.op === 'splice') {
		if (o.del > 0 && o.ins == null) return [3, o.block, o.offset];
		if (!o.del && o.ins != null)
			return typeof o.ins === 'string'
				? o.ins.includes('\n')
					? 0
					: [2, o.block, o.offset + o.ins.length]
				: [4, o.block, o.offset + 1];
	}
	return 0;
};

export const canCoalesce = (
	prev: UndoStepTrack | null,
	ops: readonly Op[]
): UndoStepTrack | null => {
	if (prev === null || prev === 1) return null;
	const next = trackableStep(ops);
	if (next === 1) return null;
	if (isArr(prev) && isArr(next)) {
		if (prev[1] !== next[1]) return null;
		const { offset, del } = ops[0] as Extract<Op, { op: 'splice' }>;
		const ok =
			(next[0] === 2 && prev[0] !== 4 && offset === prev[2]) ||
			(next[0] === 3 &&
				(offset + del === prev[2] ? prev[0] >= 3 : prev[0] === 3 && offset === prev[2]));
		return ok ? next : null;
	}
	return next;
};

export const UNTRACKED_ORIGIN =
	/^(?:seed|history|remote|materialize|media-upload|find-reveal|comments|v8-migrate)$/;

const ks = Object.keys;
const isArr = Array.isArray;
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const hasKeys = (o?: Record<string, unknown>): boolean => !!o && ks(o).length > 0;

export const blockToSpec = (
	doc: Pick<DocBackend, 'block' | 'children'>,
	id: BlockId,
	keepId = false,
	freshAtoms = false
): BlockSpec | null => {
	const b = doc.block(id);
	if (!b) return null;
	const kids = doc
		.children(id)
		.map((c) => blockToSpec(doc, c, keepId, freshAtoms))
		.filter(Boolean) as BlockSpec[];
	return {
		...(keepId ? { id: b.id } : {}),
		type: b.type,
		...(hasKeys(b.data) ? { data: clone(b.data) } : {}),
		...(b.runs.length
			? {
					runs: b.runs.map((r) =>
						'atom' in r && freshAtoms ? { ...clone(r), id: nextId('a') } : clone(r)
					)
				}
			: {}),
		...(kids.length ? { children: kids } : {})
	};
};

export const isSurrSplit = (s: string, p: number): boolean =>
	p > 0 &&
	p < s.length &&
	(s.charCodeAt(p - 1) & 0xfc00) === 0xd800 &&
	(s.charCodeAt(p) & 0xfc00) === 0xdc00;

export const textDiff = (before: string, after: string, maxPrefix = before.length) => {
	const [bl, al] = [before.length, after.length];
	const minLen = Math.min(bl, al);
	let prefix = 0;
	const cap = Math.min(minLen, maxPrefix);
	while (prefix < cap && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
	if (isSurrSplit(before, prefix)) prefix--;
	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		before.charCodeAt(bl - 1 - suffix) === after.charCodeAt(al - 1 - suffix)
	)
		suffix++;
	if (isSurrSplit(before, bl - suffix)) suffix--;
	return { prefix, suffix, del: bl - prefix - suffix, ins: after.slice(prefix, al - suffix) };
};

export const pruneMoveIds = (
	ids: readonly BlockId[],
	parentOf: (id: BlockId) => BlockId | null
): BlockId[] => {
	const set = new Set(ids);
	return [...set].filter((id) => {
		for (let p = parentOf(id); p !== null; p = parentOf(p)) if (set.has(p)) return false;
		return true;
	});
};

let uid = 0;
export const nextId = (prefix = 'b'): string =>
	`${prefix}_${Date.now().toString(36)}_${(++uid).toString(36)}`;

export const cleanMarks = (m?: Marks): Marks | undefined => {
	let out: Marks | undefined;
	for (const k in m) {
		const v = m[k];
		if (v != null && v !== false) (out ??= {})[k] = v;
	}
	return out;
};

export const eq = (a: unknown, b: unknown): boolean =>
	a === b ||
	(!!a &&
		!!b &&
		typeof a === 'object' &&
		typeof b === 'object' &&
		isArr(a) === isArr(b) &&
		ks(a).length === ks(b).length &&
		ks(a).every(
			(k) => k in b && eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
		));

export const sameMarks = (a?: Marks, b?: Marks): boolean =>
	a === b || eq(cleanMarks(a), cleanMarks(b));

export const normalizeRuns = (runs: readonly ContentRun[]): ContentRun[] => {
	const out: ContentRun[] = [];
	for (const r of runs) {
		if ('atom' in r) out.push(r);
		else if (r.text) {
			const marks = cleanMarks(r.marks);
			const prev = out.at(-1);
			const text =
				(prev && !('atom' in prev) && sameMarks(prev.marks, marks)
					? (out.pop() as TextRun).text
					: '') + r.text;
			out.push(marks ? { text, marks } : { text });
		}
	}
	return out;
};

export const runLen = (r: ContentRun): number => ('atom' in r ? 1 : r.text.length);
export const runsLen = (runs: readonly ContentRun[]): number =>
	runs.reduce((n, r) => n + runLen(r), 0);
export const runsText = (runs: readonly ContentRun[]): string =>
	runs.map((r) => ('atom' in r ? '\uFFFC' : r.text)).join('');
export const clamp0 = (n: number, max: number): number => (n < 0 ? 0 : n > max ? max : n);
export const clone = <T>(v: T): T => structuredClone(v);
const applyPatch = (t: Record<string, unknown>, p: Record<string, unknown>) => {
	let ch = false;
	for (const k in p) {
		const v = p[k];
		if (v === undefined) k in t && (delete t[k], (ch = true));
		else if (!eq(t[k], v)) ((t[k] = clone(v)), (ch = true));
	}
	return ch;
};

export const sliceRuns = (runs: readonly ContentRun[], from: number, to: number): ContentRun[] => {
	if (from >= to) return [];
	const out: ContentRun[] = [];
	let pos = 0;
	for (const r of runs) {
		const len = runLen(r);
		const end = pos + len;
		if (end > from && pos < to)
			out.push(
				'atom' in r
					? r
					: { text: r.text.slice(Math.max(0, from - pos), Math.min(len, to - pos)), marks: r.marks }
			);
		if ((pos = end) >= to) break;
	}
	return normalizeRuns(out);
};

const editRuns = (
	runs: readonly ContentRun[],
	offset: number,
	len: number,
	mid: (a: number, b: number) => readonly ContentRun[]
) => {
	const total = runsLen(runs);
	const a = clamp0(offset, total);
	const b = Math.max(a, clamp0(a + len, total));
	return normalizeRuns([...sliceRuns(runs, 0, a), ...mid(a, b), ...sliceRuns(runs, b, total)]);
};

const formatRuns = (
	runs: readonly ContentRun[],
	offset: number,
	len: number,
	marks: Marks
): ContentRun[] =>
	len <= 0
		? [...runs]
		: editRuns(runs, offset, len, (a, b) =>
				sliceRuns(runs, a, b).map(
					(r): ContentRun => ('atom' in r ? r : { text: r.text, marks: { ...r.marks, ...marks } })
				)
			);

type Node = {
	id: BlockId;
	type: string;
	parent: BlockId | null;
	data: Record<string, unknown>;
	runs: ContentRun[];
	children: BlockId[];
};

type Snapshot = [
	nodes: Map<BlockId, Node | null>,
	roots?: BlockId[],
	docData?: Record<string, unknown>
];
type HistoryEntry = [time: number, steps: [Snapshot, Snapshot][], sel?: HistorySelSlot];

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
	const nodes = new Map<BlockId, Node>();
	const anchors = new Set<{ block: BlockId; offset: number }>();
	let roots: BlockId[] = [];
	let docData: Record<string, unknown> = {};
	let version = 0;

	let orderCache: [BlockId[], Map<BlockId, number>] | null = null;
	const getOrder = () => {
		if (orderCache) return orderCache;
		const ids: BlockId[] = [];
		const idx = new Map<BlockId, number>();
		const walk = (list: readonly BlockId[]) => {
			for (const id of list) {
				const n = nodes.get(id);
				if (!n) continue;
				idx.set(id, ids.length);
				ids.push(id);
				if (n.children.length) walk(n.children);
			}
		};
		walk(roots);
		return (orderCache = [ids, idx]);
	};

	const kidsOf = (p: BlockId | null): BlockId[] =>
		p === null ? roots : (nodes.get(p)?.children ?? []);
	const setKids = (p: BlockId | null, next: BlockId[]) => {
		if (p === null) roots = next;
		else {
			const n = nodes.get(p);
			if (n) n.children = next;
		}
	};

	const listeners = new Set<(change: ChangeReport) => void>();
	const undoStack: HistoryEntry[] = [];
	const redoStack: HistoryEntry[] = [];
	const captureTimeout = options.captureTimeout ?? 500;
	const historyLimit = options.historyLimit ?? 200;
	let sealed = true;
	let lastOrigin: unknown;
	let lastTrack: UndoStepTrack | null = null;

	const createSpec = (
		spec: BlockSpec,
		parent: BlockId | null,
		onNew?: (id: BlockId) => void
	): BlockId => {
		const id = spec.id ?? nextId('b');
		onNew?.(id);
		const node: Node = {
			id,
			type: spec.type,
			parent,
			data: spec.data ? clone(spec.data) : {},
			runs: normalizeRuns(spec.runs ?? []),
			children: []
		};
		nodes.set(id, node);
		node.children = (spec.children ?? []).map((c) => createSpec(c, id, onNew));
		return id;
	};

	const collectSubtree = (id: BlockId, out: BlockId[] = []): BlockId[] => {
		const n = nodes.get(id);
		if (n) {
			out.push(id);
			for (const c of n.children) collectSubtree(c, out);
		}
		return out;
	};

	const emit = (
		origin: unknown,
		dirty: ReadonlySet<BlockId>,
		orderChanged: ReadonlySet<BlockId | null>,
		removed: ReadonlySet<BlockId>,
		dataChanged: boolean,
		history?: boolean
	): ChangeReport => {
		if (orderChanged.size || removed.size) orderCache = null;
		version++;
		const report: ChangeReport = {
			version,
			local: true,
			...(history ? { history } : {}),
			origin,
			dirty,
			orderChanged,
			removed,
			dataChanged
		};
		for (const fn of listeners) fn(report);
		return report;
	};

	const mkSets = (): [Set<BlockId>, Set<BlockId | null>, Set<BlockId>] => [
		new Set(),
		new Set(),
		new Set()
	];

	const commit = (
		ops: readonly Op[],
		origin: unknown = 'local',
		next?: (applied: readonly Op[]) => readonly Op[]
	): ChangeReport | null => {
		if (!ops.length) return null;
		const [dirty, orderChanged, removed] = mkSets();
		let dataChanged = false;

		const beforeNodes = new Map<BlockId, Node | null>();
		let beforeRoots: BlockId[] | undefined;
		let beforeData: Record<string, unknown> | undefined;

		const snapNode = (id: BlockId) => {
			const cur = nodes.get(id);
			return cur ? clone(cur) : null;
		};
		const touch = (id: BlockId) => {
			if (!beforeNodes.has(id)) beforeNodes.set(id, snapNode(id));
		};
		const mod = (id: BlockId) => {
			const n = nodes.get(id);
			if (n) (touch(id), dirty.add(id));
			return n;
		};
		const editKids = (p: BlockId | null, fn: (kids: BlockId[]) => BlockId[] | void) => {
			if (p === null) beforeRoots ??= [...roots];
			else touch(p);
			orderChanged.add(p);
			const next = [...kidsOf(p)];
			setKids(p, fn(next) ?? next);
		};
		const dropFrom = (p: BlockId | null, id: BlockId, rep: readonly BlockId[] = []) => {
			let idx = -1;
			editKids(p, (kids) => {
				idx = kids.indexOf(id);
				if (idx >= 0) kids.splice(idx, 1, ...rep);
			});
			return idx;
		};
		const reparent = (children: readonly BlockId[], nextParent: BlockId | null) => {
			for (const c of children) (touch(c), (nodes.get(c)!.parent = nextParent), dirty.add(c));
		};
		const parentOf = (id: BlockId) => nodes.get(id)?.parent ?? null;
		const hasAnc = (start: BlockId | null, match: (id: BlockId) => boolean) => {
			for (let cur = start; cur; cur = parentOf(cur)) if (match(cur)) return true;
			return false;
		};
		const shiftAnchors = (block: BlockId, fn: (a: { block: BlockId; offset: number }) => void) => {
			for (const a of anchors) if (a.block === block) fn(a);
		};

		const appliedAll: Op[] = [];
		let batch: readonly Op[] = ops;
		for (let pass = 0; batch.length && pass < 8; pass++) {
			for (const op of batch) {
				appliedAll.push(op);
				switch (op.op) {
					case 'splice': {
						const cur = nodes.get(op.block);
						if (!cur) break;
						const total = runsLen(cur.runs),
							off = clamp0(op.offset, total),
							del = clamp0(op.del, total - off),
							insLen = typeof op.ins === 'string' ? op.ins.length : op.ins ? 1 : 0;
						if (!del && !insLen) break;
						mod(op.block);
						const ins: ContentRun[] = !insLen
							? []
							: typeof op.ins === 'string'
								? [{ text: op.ins, marks: cleanMarks(op.marks) }]
								: [
										{
											atom: true,
											id: op.ins!.id ?? nextId('a'),
											type: op.ins!.type,
											data: op.ins!.data ? clone(op.ins!.data) : undefined
										}
									];
						cur.runs = editRuns(cur.runs, off, del, () => ins);
						shiftAnchors(cur.id, (a) => {
							if (a.offset > off)
								a.offset = a.offset >= off + del ? a.offset + insLen - del : off + insLen;
						});
						break;
					}
					case 'format': {
						const cur = op.len > 0 ? nodes.get(op.block) : undefined;
						if (cur && op.offset < runsLen(cur.runs))
							(mod(op.block), (cur.runs = formatRuns(cur.runs, op.offset, op.len, op.marks)));
						break;
					}
					case 'insert': {
						if (!op.blocks.length || (op.parent !== null && !nodes.has(op.parent))) break;
						editKids(op.parent, (kids) => {
							const inserted = op.blocks.map((spec) =>
								createSpec(spec, op.parent, (sid) => (beforeNodes.set(sid, null), dirty.add(sid)))
							);
							kids.splice(clamp0(op.index, kids.length), 0, ...inserted);
						});
						break;
					}
					case 'remove': {
						const set = new Set(op.ids.filter((id) => nodes.has(id)));
						if (!set.size) break;
						const depth = (id: BlockId) => {
							let n = 0;
							for (let p = parentOf(id); p; p = parentOf(p)) n++;
							return n;
						};
						for (const id of op.promote ? [...set].sort((a, b) => depth(b) - depth(a)) : set) {
							const n = nodes.get(id);
							if (!n) continue;
							const promoted = op.promote ? n.children.filter((c) => !set.has(c)) : [];
							dropFrom(n.parent, id, promoted);
							reparent(promoted, n.parent);
							for (const sid of op.promote ? [id] : collectSubtree(id))
								(touch(sid), nodes.delete(sid), removed.add(sid));
						}
						break;
					}
					case 'move': {
						const ids = pruneMoveIds(
							op.ids.filter((id) => nodes.has(id)),
							parentOf
						);
						if (
							!ids.length ||
							(op.parent !== null && !nodes.has(op.parent)) ||
							hasAnc(op.parent, (c) => ids.includes(c))
						)
							break;
						let dest = op.index;
						for (const id of ids) {
							const oldP = nodes.get(id)!.parent;
							const at = dropFrom(oldP, id);
							if (at >= 0 && oldP === op.parent && at < dest) dest--;
						}
						reparent(ids, op.parent);
						editKids(op.parent, (kids) => void kids.splice(clamp0(dest, kids.length), 0, ...ids));
						break;
					}
					case 'patch': {
						if (op.target === null) {
							const prev = op.data && clone(docData);
							if (prev && applyPatch(docData, op.data!))
								((beforeData ??= prev), (dataChanged = true));
						} else {
							const cur = nodes.get(op.target);
							const nd = cur && op.data ? { ...cur.data } : null;
							const d = !!nd && applyPatch(nd, op.data!);
							const t = !!cur && op.type !== undefined && op.type !== cur.type;
							if (d || t) (mod(op.target), t && (cur!.type = op.type!), d && (cur!.data = nd!));
						}
						break;
					}
					case 'split': {
						const n = mod(op.block);
						if (!n) break;
						const total = runsLen(n.runs);
						const at = clamp0(op.offset, total);
						const tail = sliceRuns(n.runs, at, total);
						n.runs = sliceRuns(n.runs, 0, at);
						beforeNodes.set(op.newId, null);
						nodes.set(op.newId, {
							id: op.newId,
							type: op.type ?? n.type,
							parent: n.parent,
							data: {},
							runs: tail,
							children: []
						});
						shiftAnchors(n.id, (a) => a.offset > at && ((a.block = op.newId), (a.offset -= at)));
						editKids(n.parent, (kids) => {
							const pos = kids.indexOf(n.id);
							kids.splice(pos >= 0 ? pos + 1 : kids.length, 0, op.newId);
						});
						dirty.add(op.newId);
						break;
					}
					case 'merge': {
						const from = nodes.get(op.from);
						const into = nodes.get(op.into);
						if (!from || !into || from.id === into.id || hasAnc(into.parent, (c) => c === from.id))
							break;
						const intoPrevLen = runsLen(into.runs);
						mod(into.id);
						touch(from.id);
						into.runs = normalizeRuns([...into.runs, ...from.runs]);
						shiftAnchors(from.id, (a) => ((a.block = into.id), (a.offset += intoPrevLen)));
						dropFrom(from.parent, from.id, from.parent === into.id ? from.children : []);
						if (from.children.length) {
							reparent(from.children, into.id);
							if (from.parent !== into.id)
								editKids(into.id, (kids) => void kids.push(...from.children));
						}
						nodes.delete(from.id);
						removed.add(from.id);
					}
				}
			}
			if (!next) break;
			if (orderChanged.size) orderCache = null;
			batch = next(batch);
		}
		if (next && batch.length) console.warn('[edytor] normalize cap');

		if (!dirty.size && !orderChanged.size && !removed.size && !dataChanged) return null;

		const afterNodes = new Map<BlockId, Node | null>();
		for (const id of beforeNodes.keys()) afterNodes.set(id, snapNode(id));
		const pair: [Snapshot, Snapshot] = [
			[beforeNodes, beforeRoots, beforeData],
			[afterNodes, beforeRoots && [...roots], beforeData && clone(docData)]
		];

		if (!UNTRACKED_ORIGIN.test(String(origin))) {
			const now = Date.now();
			const top = undoStack.at(-1);
			const h = portsOf(backend).hist as HistoryHook | undefined;
			const nextTrack = canCoalesce(lastTrack, ops);
			if (
				!sealed &&
				top &&
				now - top[0] <= captureTimeout &&
				origin === lastOrigin &&
				nextTrack !== null
			) {
				top[1].push(pair);
				top[0] = now;
				if (h) h.last = top[2];
			} else {
				const sel: HistorySelSlot | undefined = h ? { before: h.before } : undefined;
				if (h) h.last = sel;
				undoStack.push([now, [pair], sel]);
				if (undoStack.length > historyLimit) undoStack.splice(0, undoStack.length - historyLimit);
				sealed = false;
			}
			lastOrigin = origin;
			lastTrack = nextTrack ?? trackableStep(ops);
			if (lastTrack === 1 || ops.some((o) => o.op === 'split')) sealed = true;
			redoStack.length = 0;
		} else if (undoStack.length || redoStack.length) {
			const snaps = [...undoStack, ...redoStack].flatMap((e) => e[1].flat());
			for (const op of appliedAll) {
				if (op.op === 'patch' && op.target && op.data) {
					for (const snap of snaps) {
						const sn = snap[0].get(op.target);
						if (sn) applyPatch(sn.data, op.data);
					}
				} else if (op.op === 'format' && op.len > 0) {
					const cur = nodes.get(op.block);
					const slice = (n: Node) => runsText(n.runs).slice(op.offset, op.offset + op.len);
					const seg = cur ? slice(cur) : '';
					if (seg.length === op.len)
						for (const snap of snaps) {
							const sn = snap[0].get(op.block);
							if (sn && slice(sn) === seg)
								sn.runs = formatRuns(sn.runs, op.offset, op.len, op.marks);
						}
				}
			}
		}

		return emit(origin, dirty, orderChanged, removed, dataChanged);
	};

	const seed = (doc: JsonDoc) => {
		nodes.clear();
		docData = doc.data ? clone(doc.data) : {};
		roots = doc.children.map((spec) => createSpec(spec, null));
		undoStack.length = redoStack.length = 0;
		sealed = true;
		lastOrigin = undefined;
		lastTrack = null;
		emit('seed', new Set(nodes.keys()), new Set([null, ...nodes.keys()]), new Set(), true);
	};

	if (options.initial) seed(options.initial);

	const runHistory = (
		from: HistoryEntry[],
		to: HistoryEntry[],
		dir: 0 | 1
	): ChangeReport | null => {
		const entry = from.pop();
		if (!entry) return null;
		sealed = true;
		lastTrack = null;
		const [dirty, orderChanged, removed] = mkSets();
		let dataChanged = false;
		for (const pair of dir ? entry[1] : [...entry[1]].reverse()) {
			const [snNodes, snRoots, snData] = pair[dir];
			if (snData) ((docData = clone(snData)), (dataChanged = true));
			if (snRoots) ((roots = [...snRoots]), orderChanged.add(null));
			for (const [id, val] of snNodes) {
				if (val === null) (nodes.delete(id), removed.add(id));
				else {
					const prev = nodes.get(id);
					const cloned = clone(val);
					nodes.set(id, cloned);
					dirty.add(id);
					if (!prev || prev.children.join() !== cloned.children.join()) orderChanged.add(id);
				}
			}
		}
		to.push(entry);
		const h = portsOf(backend).hist as HistoryHook | undefined;
		if (h) h.restored = dir ? entry[2]?.after : entry[2]?.before;
		return emit('history', dirty, orderChanged, removed, dataChanged, true);
	};

	const runsOf = (id: BlockId) => nodes.get(id)?.runs ?? [];
	const backend: DocBackend = {
		get version() {
			return version;
		},
		docData: () => docData,
		children: kidsOf,
		block: (id): BlockRecord | undefined => {
			const n = nodes.get(id);
			return n && { id: n.id, type: n.type, parent: n.parent, data: { ...n.data }, runs: n.runs };
		},
		order: () => getOrder()[0],
		indexOf: (id) => getOrder()[1].get(id) ?? -1,
		parentOf: (id) => nodes.get(id)?.parent ?? null,
		positionOf: (id) => {
			const n = nodes.get(id);
			const index = n ? kidsOf(n.parent).indexOf(id) : -1;
			return index < 0 ? undefined : { parent: n!.parent, index };
		},
		lengthOf: (id) => runsLen(runsOf(id)),
		textOf: (id) => runsText(runsOf(id)),
		marksAt: (p: Point): Marks => {
			const runs = runsOf(p.block);
			const target = Math.max(0, p.offset - 1);
			let pos = 0;
			const hit = runs.find((r) => target < (pos += runLen(r))) ?? runs.at(-1);
			return hit && !('atom' in hit) ? { ...hit.marks } : {};
		},
		toJSON: (): JsonDoc => ({
			...(hasKeys(docData) ? { data: clone(docData) } : {}),
			children: roots.map((id) => blockToSpec(backend, id, true)!)
		}),
		commit,
		seed,
		canUndo: () => undoStack.length > 0,
		canRedo: () => redoStack.length > 0,
		undo: () => runHistory(undoStack, redoStack, 0),
		redo: () => runHistory(redoStack, undoStack, 1),
		stopCapturing: () => ((sealed = true), (lastTrack = null)),
		anchorAt: (p: Point): Anchor => {
			const a = { block: p.block, offset: p.offset };
			anchors.add(a);
			return a;
		},
		resolveAnchor: (a: Anchor): Point | null => {
			const p = a as Point | null;
			return p && nodes.has(p.block)
				? { block: p.block, offset: Math.min(p.offset, backend.lengthOf(p.block)) }
				: null;
		},
		onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
		destroy: () => (listeners.clear(), anchors.clear())
	};
	portsOf(backend).anchors = anchors;

	return backend;
};
