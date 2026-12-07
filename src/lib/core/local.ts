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

export const pruneMoveIds = (
	ids: readonly BlockId[],
	parentOf: (id: BlockId) => BlockId | null
): BlockId[] => {
	const raw = [...new Set(ids)];
	const set = new Set(raw);
	return raw.filter((id) => {
		for (let p = parentOf(id); p !== null; p = parentOf(p)) if (set.has(p)) return false;
		return true;
	});
};

let uid = 0;
export const nextId = (prefix = 'b'): string =>
	`${prefix}_${Date.now().toString(36)}_${(++uid).toString(36)}`;

export const cleanMarks = (m?: Marks): Marks | undefined => {
	if (!m) return undefined;
	let out: Marks | undefined;
	for (const k of Object.keys(m)) {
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
		if ('atom' in r) {
			out.push(r);
			continue;
		}
		if (!r.text) continue;
		const marks = cleanMarks(r.marks);
		const prev = out.at(-1);
		if (prev && !('atom' in prev) && sameMarks(prev.marks, marks)) {
			out[out.length - 1] = marks
				? { text: prev.text + r.text, marks }
				: { text: prev.text + r.text };
		} else {
			out.push(marks ? { text: r.text, marks } : { text: r.text });
		}
	}
	return out;
};

const runLen = (r: ContentRun): number => ('atom' in r ? 1 : r.text.length);
const runsLen = (runs: readonly ContentRun[]): number => runs.reduce((n, r) => n + runLen(r), 0);
const runsText = (runs: readonly ContentRun[]): string =>
	runs.map((r) => ('atom' in r ? '\uFFFC' : r.text)).join('');
const clamp = (n: number, max: number): number => (n < 0 ? 0 : n > max ? max : n);
const applyPatch = (target: Record<string, unknown>, patch: Record<string, unknown>) => {
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) delete target[k];
		else target[k] = structuredClone(v);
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
		pos = end;
		if (pos >= to) break;
	}
	return normalizeRuns(out);
};

const runBounds = (
	runs: readonly ContentRun[],
	offset: number,
	len: number
): [number, number, number] => {
	const total = runsLen(runs);
	const a = clamp(offset, total);
	return [a, Math.max(a, clamp(a + len, total)), total];
};

const spliceRuns = (
	runs: readonly ContentRun[],
	offset: number,
	del: number,
	insert: readonly ContentRun[]
): ContentRun[] => {
	const [at, end, total] = runBounds(runs, offset, del);
	return normalizeRuns([...sliceRuns(runs, 0, at), ...insert, ...sliceRuns(runs, end, total)]);
};

const formatRuns = (
	runs: readonly ContentRun[],
	offset: number,
	len: number,
	marks: Marks
): ContentRun[] => {
	if (len <= 0) return [...runs];
	const [a, b, total] = runBounds(runs, offset, len);
	const mid = sliceRuns(runs, a, b).map((r) => {
		if ('atom' in r) return r;
		const merged = cleanMarks({ ...r.marks, ...marks });
		return merged
			? ({ text: r.text, marks: merged } satisfies TextRun)
			: ({ text: r.text } satisfies TextRun);
	});
	return normalizeRuns([...sliceRuns(runs, 0, a), ...mid, ...sliceRuns(runs, b, total)]);
};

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

const cloneNode = (n: Node): Node => ({
	id: n.id,
	type: n.type,
	parent: n.parent,
	data: structuredClone(n.data),
	runs: n.runs.map((r) =>
		'atom' in r
			? { ...r, data: r.data ? structuredClone(r.data) : undefined }
			: r.marks
				? { text: r.text, marks: { ...r.marks } }
				: { text: r.text }
	),
	children: [...n.children]
});

export type LocalBackendOptions = {
	initial?: JsonDoc;
	captureTimeout?: number;
};

/**
 * First-principles local document backend (~4 KB min):
 * stores blocks in one flat Map + lazy DFS order cache + simple snapshot-delta undo stack.
 */
export const createLocalBackend = (options: LocalBackendOptions = {}): DocBackend => {
	const nodes = new Map<BlockId, Node>();
	const anchors = new Set<{ block: BlockId; offset: number }>();
	let roots: BlockId[] = [];
	let docData: Record<string, unknown> = {};
	let version = 0;

	type OrderCache = { ids: BlockId[]; idx: Map<BlockId, number> };
	let orderCache: OrderCache | null = null;

	const getOrder = (): OrderCache => {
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

	const kidsOf = (parent: BlockId | null): BlockId[] =>
		parent === null ? roots : (nodes.get(parent)?.children ?? []);

	const setKids = (parent: BlockId | null, next: BlockId[]) => {
		if (parent === null) roots = next;
		else {
			const n = nodes.get(parent);
			if (n) n.children = next;
		}
	};

	const listeners = new Set<(change: ChangeReport) => void>();

	// Undo / Redo stack using lightweight per-step node snapshots
	type HistoryEntry = { time: number; steps: [Snapshot, Snapshot][]; sel?: HistorySelSlot };
	const undoStack: HistoryEntry[] = [];
	const redoStack: HistoryEntry[] = [];
	const captureTimeout = options.captureTimeout ?? 500;
	let sealed = true;
	let lastOrigin: unknown = undefined;

	const makeRecord = (n: Node): BlockRecord => ({
		id: n.id,
		type: n.type,
		parent: n.parent,
		data: { ...n.data },
		runs: n.runs
	});

	const createSpec = (spec: BlockSpec, parent: BlockId | null): BlockId => {
		const id = spec.id ?? nextId('b');
		const node: Node = {
			id,
			type: spec.type,
			parent,
			data: spec.data ? structuredClone(spec.data) : {},
			runs: normalizeRuns(spec.runs ?? []),
			children: []
		};
		nodes.set(id, node);
		if (spec.children?.length) {
			for (const c of spec.children) node.children.push(createSpec(c, id));
		}
		return id;
	};

	const collectSubtree = (id: BlockId, out: BlockId[] = []): BlockId[] => {
		const n = nodes.get(id);
		if (!n) return out;
		out.push(id);
		for (const c of n.children) collectSubtree(c, out);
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

	const applySnapshot = (
		snap: Snapshot,
		dirty: Set<BlockId>,
		orderChanged: Set<BlockId | null>,
		removed: Set<BlockId>
	): boolean => {
		let dataChanged = false;
		if (snap.docData) {
			docData = structuredClone(snap.docData);
			dataChanged = true;
		}
		if (snap.roots) {
			roots = [...snap.roots];
			orderChanged.add(null);
		}
		for (const [id, val] of snap.nodes) {
			if (val === null) {
				nodes.delete(id);
				removed.add(id);
			} else {
				const prev = nodes.get(id);
				const cloned = cloneNode(val);
				nodes.set(id, cloned);
				dirty.add(id);
				if (!prev || prev.children.join() !== cloned.children.join()) orderChanged.add(id);
			}
		}
		if (orderChanged.size || removed.size) orderCache = null;
		version++;
		return dataChanged;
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

		const touchNode = (id: BlockId) => {
			if (!beforeNodes.has(id)) {
				const cur = nodes.get(id);
				beforeNodes.set(id, cur ? cloneNode(cur) : null);
			}
		};
		const touchKids = (p: BlockId | null) => {
			if (p === null) beforeRoots ??= [...roots];
			else touchNode(p);
			orderChanged.add(p);
		};
		const reparent = (children: readonly BlockId[], nextParent: BlockId | null) => {
			for (const c of children) {
				touchNode(c);
				nodes.get(c)!.parent = nextParent;
				dirty.add(c);
			}
		};

		for (const op of ops) {
			switch (op.op) {
				case 'splice': {
					const n = nodes.get(op.block);
					if (!n) break;
					touchNode(n.id);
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
											data: op.ins.data ? structuredClone(op.ins.data) : undefined
										} satisfies AtomRun
									];
					n.runs = spliceRuns(n.runs, op.offset, op.del, ins);
					const insLen = ins.reduce((s, r) => s + runLen(r), 0);
					const end = op.offset + op.del;
					for (const a of anchors) {
						if (a.block === n.id) {
							if (a.offset >= end) a.offset += insLen - op.del;
							else if (a.offset > op.offset) a.offset = op.offset + insLen;
						}
					}
					dirty.add(n.id);
					break;
				}
				case 'format': {
					const n = nodes.get(op.block);
					if (!n) break;
					touchNode(n.id);
					n.runs = formatRuns(n.runs, op.offset, op.len, op.marks);
					dirty.add(n.id);
					break;
				}
				case 'insert': {
					if (!op.blocks.length) break;
					if (op.parent !== null && !nodes.has(op.parent)) break;
					touchKids(op.parent);
					const inserted: BlockId[] = [];
					for (const spec of op.blocks) {
						const id = createSpec(spec, op.parent);
						for (const sid of collectSubtree(id)) {
							beforeNodes.set(sid, null);
							dirty.add(sid);
						}
						inserted.push(id);
					}
					const kids = [...kidsOf(op.parent)];
					kids.splice(clamp(op.index, kids.length), 0, ...inserted);
					setKids(op.parent, kids);
					break;
				}
				case 'remove': {
					const set = new Set(op.ids.filter((id) => nodes.has(id)));
					if (!set.size) break;
					const depthOf = (id: BlockId) => {
						let d = 0;
						for (let p = nodes.get(id)?.parent ?? null; p !== null; p = nodes.get(p)?.parent ?? null) d++;
						return d;
					};
					const orderedIds = op.promote ? [...set].sort((a, b) => depthOf(b) - depthOf(a)) : [...set];
					for (const id of orderedIds) {
						const n = nodes.get(id);
						if (!n) continue;
						const p = n.parent;
						touchKids(p);
						const kids = [...kidsOf(p)];
						const idx = kids.indexOf(id);
						const deleteIds = (list: readonly BlockId[]) => {
							for (const sid of list) {
								touchNode(sid);
								nodes.delete(sid);
								removed.add(sid);
							}
						};
						if (op.promote && n.children.length) {
							const promoted = n.children.filter((c) => !set.has(c));
							reparent(promoted, p);
							if (idx >= 0) kids.splice(idx, 1, ...promoted);
							setKids(p, kids);
							deleteIds([id]);
						} else {
							if (idx >= 0) kids.splice(idx, 1);
							setKids(p, kids);
							deleteIds(collectSubtree(id));
						}
					}
					break;
				}
				case 'move': {
					const ids = pruneMoveIds(
						op.ids.filter((id) => nodes.has(id)),
						(id) => nodes.get(id)?.parent ?? null
					);
					if (!ids.length) break;
					if (op.parent !== null && !nodes.has(op.parent)) break;
					let cur: BlockId | null = op.parent;
					while (cur && !ids.includes(cur)) cur = nodes.get(cur)?.parent ?? null;
					if (cur) break;
					let destIndex = op.index;
					const moving = new Set(ids);
					for (const id of ids) {
						const oldP = nodes.get(id)!.parent;
						touchKids(oldP);
						const oldKids = [...kidsOf(oldP)];
						const at = oldKids.indexOf(id);
						if (at >= 0) {
							if (oldP === op.parent && at < destIndex) destIndex--;
							oldKids.splice(at, 1);
							setKids(oldP, oldKids);
						}
						reparent([id], op.parent);
					}
					touchKids(op.parent);
					const nextKids = kidsOf(op.parent).filter((c) => !moving.has(c));
					nextKids.splice(clamp(destIndex, nextKids.length), 0, ...ids);
					setKids(op.parent, nextKids);
					break;
				}
				case 'patch': {
					if (op.target === null) {
						if (op.data) {
							beforeData ??= structuredClone(docData);
							applyPatch(docData, op.data);
							dataChanged = true;
						}
						break;
					}
					const n = nodes.get(op.target);
					if (!n) break;
					touchNode(n.id);
					if (op.type !== undefined) n.type = op.type;
					if (op.data) applyPatch((n.data = { ...n.data }), op.data);
					dirty.add(n.id);
					break;
				}
				case 'split': {
					const n = nodes.get(op.block);
					if (!n) break;
					touchNode(n.id);
					touchKids(n.parent);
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
					const siblings = [...kidsOf(n.parent)];
					const pos = siblings.indexOf(n.id);
					siblings.splice(pos >= 0 ? pos + 1 : siblings.length, 0, op.newId);
					setKids(n.parent, siblings);
					dirty.add(n.id);
					dirty.add(op.newId);
					break;
				}
				case 'merge': {
					const from = nodes.get(op.from);
					const into = nodes.get(op.into);
					if (!from || !into || from.id === into.id) break;
					touchNode(into.id);
					touchNode(from.id);
					touchKids(from.parent);
					into.runs = normalizeRuns([...into.runs, ...from.runs]);
					const oldSiblings = kidsOf(from.parent);
					const fromIdx = oldSiblings.indexOf(from.id);
					const rest = oldSiblings.filter((c) => c !== from.id);
					if (from.children.length) {
						touchKids(into.id);
						reparent(from.children, into.id);
						if (from.parent === into.id && fromIdx >= 0) {
							rest.splice(fromIdx, 0, ...from.children);
						} else {
							into.children.push(...from.children);
						}
					}
					setKids(from.parent, rest);
					nodes.delete(from.id);
					dirty.add(into.id);
					removed.add(from.id);
					break;
				}
			}
		}

		if (!dirty.size && !orderChanged.size && !removed.size && !dataChanged) return null;

		const afterNodes = new Map<BlockId, Node | null>();
		for (const id of beforeNodes.keys()) {
			const cur = nodes.get(id);
			afterNodes.set(id, cur ? cloneNode(cur) : null);
		}
		const makeSnap = (
			nMap: Map<BlockId, Node | null>,
			r?: BlockId[],
			d?: Record<string, unknown>
		): Snapshot => ({
			nodes: nMap,
			...(r ? { roots: r } : {}),
			...(d ? { docData: d } : {})
		});
		const beforeSnap = makeSnap(beforeNodes, beforeRoots, beforeData);
		const afterSnap = makeSnap(
			afterNodes,
			beforeRoots ? [...roots] : undefined,
			beforeData ? structuredClone(docData) : undefined
		);

		if (!UNTRACKED_ORIGIN.test(String(origin))) {
			const now = Date.now();
			const top = undoStack.at(-1);
			const h = historyHooks.get(backend);
			const hasSplit = ops.some((o) => o.op === 'split');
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
			if (hasSplit) sealed = true;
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
		docData = doc.data ? structuredClone(doc.data) : {};
		for (const spec of doc.children) roots.push(createSpec(spec, null));
		orderCache = null;
		undoStack.length = 0;
		redoStack.length = 0;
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
		const steps = dir === 0 ? [...entry.steps].reverse() : entry.steps;
		for (const pair of steps) {
			if (applySnapshot(pair[dir], dirty, orderChanged, removed)) dataChanged = true;
		}
		to.push(entry);
		const h = historyHooks.get(backend);
		if (h) h.restored = dir === 0 ? entry.sel?.before : entry.sel?.after;
		return emit('history', dirty, orderChanged, removed, dataChanged, true);
	};

	const toSpec = (id: BlockId): BlockSpec => {
		const n = nodes.get(id)!;
		return {
			id: n.id,
			type: n.type,
			...(Object.keys(n.data).length ? { data: structuredClone(n.data) } : {}),
			...(n.runs.length ? { runs: n.runs.map((r) => ({ ...r })) } : {}),
			...(n.children.length ? { children: n.children.map(toSpec) } : {})
		};
	};

	const backend: DocBackend = {
		get version() {
			return version;
		},
		docData: () => docData,
		children: (parent) => kidsOf(parent),
		block: (id) => {
			const n = nodes.get(id);
			return n && makeRecord(n);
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
			const n = nodes.get(p.block);
			if (!n || !n.runs.length) return {};
			const target = Math.max(0, p.offset - 1);
			let pos = 0;
			for (const r of n.runs) {
				const len = runLen(r);
				if (target < pos + len) return 'atom' in r ? {} : { ...(r.marks ?? {}) };
				pos += len;
			}
			const last = n.runs.at(-1);
			return last && !('atom' in last) ? { ...(last.marks ?? {}) } : {};
		},
		toJSON: (): JsonDoc => ({
			...(Object.keys(docData).length ? { data: structuredClone(docData) } : {}),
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
		onChange: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			listeners.clear();
			anchors.clear();
		}
	};

	return backend;
};
