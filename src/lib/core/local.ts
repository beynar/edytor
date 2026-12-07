import type {
	Anchor,
	AtomRun,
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

export type HistorySelSlot = { before?: Selection; after?: Selection };
export const historyHooks = new WeakMap<
	object,
	{ before?: Selection; last?: HistorySelSlot; restored?: Selection }
>();
export const beforeTransactHooks = new WeakMap<object, Set<() => void>>();

export const UNTRACKED_ORIGIN =
	/^(?:seed|history|remote|materialize|media-upload|find-reveal|comments|v8-migrate)$/;

export const hasKeys = (o?: Record<string, unknown>): boolean => !!o && Object.keys(o).length > 0;

export const textDiff = (before: string, after: string, maxPrefix = before.length) => {
	let prefix = 0;
	const minLen = Math.min(before.length, after.length);
	const cap = Math.min(minLen, maxPrefix);
	while (prefix < cap && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	const maxSuffix = minLen - prefix;
	while (
		suffix < maxSuffix &&
		before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
	) {
		suffix++;
	}
	return {
		prefix,
		suffix,
		del: before.length - prefix - suffix,
		ins: after.slice(prefix, after.length - suffix)
	};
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
		if (v !== undefined && v !== null && v !== false) (out ??= {})[k] = v;
	}
	return out;
};

export const sameMarks = (a?: Marks, b?: Marks): boolean => {
	if (a === b) return true;
	const ca = cleanMarks(a);
	const cb = cleanMarks(b);
	if (!ca || !cb) return ca === cb;
	const ka = Object.keys(ca);
	return ka.length === Object.keys(cb).length && ka.every((k) => ca[k] === cb[k]);
};

export const normalizeRuns = (runs: readonly ContentRun[]): ContentRun[] => {
	const out: ContentRun[] = [];
	for (const r of runs) {
		if ('atom' in r) out.push(r);
		else if (r.text) {
			const marks = cleanMarks(r.marks);
			const prev = out.at(-1);
			if (prev && !('atom' in prev) && sameMarks(prev.marks, marks)) {
				out[out.length - 1] = marks
					? { text: prev.text + r.text, marks }
					: { text: prev.text + r.text };
			} else out.push(marks ? { text: r.text, marks } : { text: r.text });
		}
	}
	return out;
};

const runLen = (r: ContentRun): number => ('atom' in r ? 1 : r.text.length);
const runsLen = (runs: readonly ContentRun[]): number => runs.reduce((n, r) => n + runLen(r), 0);
const runsText = (runs: readonly ContentRun[]): string =>
	runs.map((r) => ('atom' in r ? '\uFFFC' : r.text)).join('');
const clamp = (n: number, max: number): number => (n < 0 ? 0 : n > max ? max : n);
const clone = <T>(v: T): T => structuredClone(v);
const applyPatch = (target: Record<string, unknown>, patch: Record<string, unknown>) => {
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) delete target[k];
		else target[k] = clone(v);
	}
};

export const sliceRuns = (runs: readonly ContentRun[], from: number, to: number): ContentRun[] => {
	if (from >= to) return [];
	const out: ContentRun[] = [];
	let pos = 0;
	for (const r of runs) {
		const len = runLen(r);
		const end = pos + len;
		if (end > from && pos < to) {
			if ('atom' in r) out.push(r);
			else {
				const s = r.text.slice(Math.max(0, from - pos), Math.min(len, to - pos));
				if (s) out.push(r.marks ? { text: s, marks: { ...r.marks } } : { text: s });
			}
		}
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
	const a = clamp(offset, total);
	const b = Math.max(a, clamp(a + len, total));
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
				sliceRuns(runs, a, b).map((r): ContentRun => {
					if ('atom' in r) return r;
					const merged = cleanMarks({ ...r.marks, ...marks });
					return merged ? ({ text: r.text, marks: merged } satisfies TextRun) : { text: r.text };
				})
			);

type Node = {
	id: BlockId;
	type: string;
	parent: BlockId | null;
	data: Record<string, unknown>;
	runs: ContentRun[];
	children: BlockId[];
};

type Snapshot = {
	nodes: Map<BlockId, Node | null>;
	roots?: BlockId[];
	docData?: Record<string, unknown>;
};

export type LocalBackendOptions = {
	initial?: JsonDoc;
	captureTimeout?: number;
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

	let orderCache: { ids: BlockId[]; idx: Map<BlockId, number> } | null = null;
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
		return (orderCache = { ids, idx });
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
	type HistoryEntry = { time: number; steps: [Snapshot, Snapshot][]; sel?: HistorySelSlot };
	const undoStack: HistoryEntry[] = [];
	const redoStack: HistoryEntry[] = [];
	const captureTimeout = options.captureTimeout ?? 500;
	let sealed = true;
	let lastOrigin: unknown;

	const createSpec = (spec: BlockSpec, parent: BlockId | null): BlockId => {
		const id = spec.id ?? nextId('b');
		const node: Node = {
			id,
			type: spec.type,
			parent,
			data: spec.data ? clone(spec.data) : {},
			runs: normalizeRuns(spec.runs ?? []),
			children: []
		};
		nodes.set(id, node);
		for (const c of spec.children ?? []) node.children.push(createSpec(c, id));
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

	const commit = (ops: readonly Op[], origin: unknown = 'local'): ChangeReport | null => {
		if (!ops.length) return null;
		const dirty = new Set<BlockId>();
		const orderChanged = new Set<BlockId | null>();
		const removed = new Set<BlockId>();
		let dataChanged = false;

		const beforeNodes = new Map<BlockId, Node | null>();
		let beforeRoots: BlockId[] | undefined;
		let beforeData: Record<string, unknown> | undefined;

		const touch = (id: BlockId) => {
			if (!beforeNodes.has(id)) {
				const cur = nodes.get(id);
				beforeNodes.set(id, cur ? clone(cur) : null);
			}
		};
		const editKids = (p: BlockId | null, fn: (kids: BlockId[]) => BlockId[] | void) => {
			if (p === null) beforeRoots ??= [...roots];
			else touch(p);
			orderChanged.add(p);
			const next = [...kidsOf(p)];
			setKids(p, fn(next) ?? next);
		};
		const reparent = (children: readonly BlockId[], nextParent: BlockId | null) => {
			for (const c of children) (touch(c), (nodes.get(c)!.parent = nextParent), dirty.add(c));
		};
		const delNodes = (list: readonly BlockId[]) => {
			for (const sid of list) (touch(sid), nodes.delete(sid), removed.add(sid));
		};

		for (const op of ops) {
			if (op.op === 'splice') {
				const n = nodes.get(op.block);
				if (!n) continue;
				touch(n.id);
				const ins: ContentRun[] =
					op.ins === undefined
						? []
						: typeof op.ins === 'string'
							? [{ text: op.ins, marks: cleanMarks(op.marks) }]
							: [
									{
										atom: true,
										id: op.ins.id ?? nextId('a'),
										type: op.ins.type,
										data: op.ins.data ? clone(op.ins.data) : undefined
									} satisfies AtomRun
								];
				n.runs = editRuns(n.runs, op.offset, op.del, () => ins);
				const insLen = runsLen(ins);
				const end = op.offset + op.del;
				for (const a of anchors) {
					if (a.block === n.id) {
						if (a.offset >= end) a.offset += insLen - op.del;
						else if (a.offset > op.offset) a.offset = op.offset + insLen;
					}
				}
				dirty.add(n.id);
			} else if (op.op === 'format') {
				const n = nodes.get(op.block);
				if (!n) continue;
				touch(n.id);
				n.runs = formatRuns(n.runs, op.offset, op.len, op.marks);
				dirty.add(n.id);
			} else if (op.op === 'insert') {
				if (!op.blocks.length || (op.parent !== null && !nodes.has(op.parent))) continue;
				editKids(op.parent, (kids) => {
					const inserted = op.blocks.map((spec) => {
						const id = createSpec(spec, op.parent);
						for (const sid of collectSubtree(id)) (beforeNodes.set(sid, null), dirty.add(sid));
						return id;
					});
					kids.splice(clamp(op.index, kids.length), 0, ...inserted);
				});
			} else if (op.op === 'remove') {
				const set = new Set(op.ids.filter((id) => nodes.has(id)));
				if (!set.size) continue;
				const depth = (id: BlockId) => {
					let d = 0;
					for (let p = nodes.get(id)?.parent ?? null; p !== null; p = nodes.get(p)?.parent ?? null)
						d++;
					return d;
				};
				const ordered = op.promote ? [...set].sort((a, b) => depth(b) - depth(a)) : [...set];
				for (const id of ordered) {
					const n = nodes.get(id);
					if (!n) continue;
					const promoted = op.promote ? n.children.filter((c) => !set.has(c)) : [];
					editKids(n.parent, (kids) => {
						const idx = kids.indexOf(id);
						if (idx >= 0) kids.splice(idx, 1, ...promoted);
					});
					if (promoted.length) reparent(promoted, n.parent);
					delNodes(op.promote ? [id] : collectSubtree(id));
				}
			} else if (op.op === 'move') {
				const ids = pruneMoveIds(
					op.ids.filter((id) => nodes.has(id)),
					(id) => nodes.get(id)?.parent ?? null
				);
				if (!ids.length || (op.parent !== null && !nodes.has(op.parent))) continue;
				let cur: BlockId | null = op.parent;
				while (cur && !ids.includes(cur)) cur = nodes.get(cur)?.parent ?? null;
				if (cur) continue;
				let dest = op.index;
				const moving = new Set(ids);
				for (const id of ids) {
					const oldP = nodes.get(id)!.parent;
					editKids(oldP, (kids) => {
						const at = kids.indexOf(id);
						if (at >= 0) {
							if (oldP === op.parent && at < dest) dest--;
							kids.splice(at, 1);
						}
					});
					reparent([id], op.parent);
				}
				editKids(op.parent, (kids) => {
					const next = kids.filter((c) => !moving.has(c));
					next.splice(clamp(dest, next.length), 0, ...ids);
					return next;
				});
			} else if (op.op === 'patch') {
				if (op.target === null) {
					if (op.data)
						((beforeData ??= clone(docData)), applyPatch(docData, op.data), (dataChanged = true));
				} else {
					const n = nodes.get(op.target);
					if (!n) continue;
					touch(n.id);
					if (op.type !== undefined) n.type = op.type;
					if (op.data) applyPatch((n.data = { ...n.data }), op.data);
					dirty.add(n.id);
				}
			} else if (op.op === 'split') {
				const n = nodes.get(op.block);
				if (!n) continue;
				touch(n.id);
				const total = runsLen(n.runs);
				const at = clamp(op.offset, total);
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
				editKids(n.parent, (kids) => {
					const pos = kids.indexOf(n.id);
					kids.splice(pos >= 0 ? pos + 1 : kids.length, 0, op.newId);
				});
				dirty.add(n.id).add(op.newId);
			} else if (op.op === 'merge') {
				const from = nodes.get(op.from);
				const into = nodes.get(op.into);
				if (!from || !into || from.id === into.id) continue;
				touch(into.id);
				touch(from.id);
				into.runs = normalizeRuns([...into.runs, ...from.runs]);
				let fromIdx = -1;
				editKids(from.parent, (kids) => {
					fromIdx = kids.indexOf(from.id);
					const rest = kids.filter((c) => c !== from.id);
					if (from.children.length && from.parent === into.id && fromIdx >= 0)
						rest.splice(fromIdx, 0, ...from.children);
					return rest;
				});
				if (from.children.length) {
					reparent(from.children, into.id);
					if (from.parent !== into.id)
						editKids(into.id, (kids) => void kids.push(...from.children));
				}
				nodes.delete(from.id);
				removed.add(from.id);
				dirty.add(into.id);
			}
		}

		if (!dirty.size && !orderChanged.size && !removed.size && !dataChanged) return null;

		const afterNodes = new Map<BlockId, Node | null>();
		for (const id of beforeNodes.keys()) {
			const cur = nodes.get(id);
			afterNodes.set(id, cur ? clone(cur) : null);
		}
		const beforeSnap: Snapshot = {
			nodes: beforeNodes,
			...(beforeRoots ? { roots: beforeRoots } : {}),
			...(beforeData ? { docData: beforeData } : {})
		};
		const afterSnap: Snapshot = {
			nodes: afterNodes,
			...(beforeRoots ? { roots: [...roots] } : {}),
			...(beforeData ? { docData: clone(docData) } : {})
		};

		if (!UNTRACKED_ORIGIN.test(String(origin))) {
			const now = Date.now();
			const top = undoStack.at(-1);
			const h = historyHooks.get(backend);
			if (
				!sealed &&
				top &&
				now - top.time <= captureTimeout &&
				(origin === lastOrigin || origin === 'columns-normalize')
			) {
				top.steps.push([beforeSnap, afterSnap]);
				top.time = now;
				if (h) h.last = top.sel;
			} else {
				const sel: HistorySelSlot | undefined = h ? { before: h.before } : undefined;
				if (h) h.last = sel;
				undoStack.push({ time: now, steps: [[beforeSnap, afterSnap]], sel });
				sealed = false;
			}
			if (ops.some((o) => o.op === 'split')) sealed = true;
			if (origin !== 'columns-normalize') lastOrigin = origin;
			redoStack.length = 0;
		} else {
			for (const snap of [...undoStack, ...redoStack].flatMap((e) => e.steps.flat())) {
				for (const op of ops) {
					if (op.op === 'patch' && op.target !== null && op.data) {
						const sn = snap.nodes.get(op.target);
						if (sn) applyPatch(sn.data, op.data);
					} else if (op.op === 'format' && op.len > 0) {
						const sn = snap.nodes.get(op.block);
						const cur = nodes.get(op.block);
						if (sn && cur) {
							const seg = runsText(cur.runs).slice(op.offset, op.offset + op.len);
							if (
								seg.length === op.len &&
								runsText(sn.runs).slice(op.offset, op.offset + op.len) === seg
							) {
								sn.runs = formatRuns(sn.runs, op.offset, op.len, op.marks);
							}
						}
					}
				}
			}
		}

		if (orderChanged.size || removed.size) orderCache = null;
		version++;
		return emit(origin, dirty, orderChanged, removed, dataChanged);
	};

	const seed = (doc: JsonDoc) => {
		nodes.clear();
		roots = [];
		docData = doc.data ? clone(doc.data) : {};
		for (const spec of doc.children) roots.push(createSpec(spec, null));
		orderCache = null;
		undoStack.length = redoStack.length = 0;
		sealed = true;
		lastOrigin = undefined;
		version++;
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
		const dirty = new Set<BlockId>();
		const orderChanged = new Set<BlockId | null>();
		const removed = new Set<BlockId>();
		let dataChanged = false;
		for (const pair of dir ? entry.steps : [...entry.steps].reverse()) {
			const snap = pair[dir];
			if (snap.docData) ((docData = clone(snap.docData)), (dataChanged = true));
			if (snap.roots) ((roots = [...snap.roots]), orderChanged.add(null));
			for (const [id, val] of snap.nodes) {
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
		if (orderChanged.size || removed.size) orderCache = null;
		version++;
		to.push(entry);
		const h = historyHooks.get(backend);
		if (h) h.restored = dir ? entry.sel?.after : entry.sel?.before;
		return emit('history', dirty, orderChanged, removed, dataChanged, true);
	};

	const toSpec = (id: BlockId): BlockSpec => {
		const n = nodes.get(id)!;
		return {
			id: n.id,
			type: n.type,
			...(hasKeys(n.data) ? { data: clone(n.data) } : {}),
			...(n.runs.length ? { runs: n.runs.map((r) => ({ ...r })) } : {}),
			...(n.children.length ? { children: n.children.map(toSpec) } : {})
		};
	};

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
		order: () => getOrder().ids,
		indexOf: (id) => getOrder().idx.get(id) ?? -1,
		parentOf: (id) => nodes.get(id)?.parent ?? null,
		positionOf: (id) => {
			const n = nodes.get(id);
			const index = n ? kidsOf(n.parent).indexOf(id) : -1;
			return index < 0 ? undefined : { parent: n!.parent, index };
		},
		lengthOf: (id) => runsLen(nodes.get(id)?.runs ?? []),
		textOf: (id) => runsText(nodes.get(id)?.runs ?? []),
		marksAt: (p: Point): Marks => {
			const runs = nodes.get(p.block)?.runs;
			if (!runs?.length) return {};
			const target = Math.max(0, p.offset - 1);
			let pos = 0;
			for (const r of runs) {
				const len = runLen(r);
				if (target < pos + len) return 'atom' in r ? {} : { ...r.marks };
				pos += len;
			}
			const last = runs.at(-1);
			return last && !('atom' in last) ? { ...last.marks } : {};
		},
		toJSON: (): JsonDoc => ({
			...(hasKeys(docData) ? { data: clone(docData) } : {}),
			children: roots.map(toSpec)
		}),
		commit,
		seed,
		canUndo: () => undoStack.length > 0,
		canRedo: () => redoStack.length > 0,
		undo: () => runHistory(undoStack, redoStack, 0),
		redo: () => runHistory(redoStack, undoStack, 1),
		stopCapturing: () => {
			sealed = true;
		},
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

	return backend;
};
