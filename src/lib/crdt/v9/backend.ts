import { Y } from '../engine.js';
import type { EngineDoc, YDoc } from '../engine-api.js';
import { keepingReplaced } from '../incarnations.js';
import { DEL_PREFIX, DOC_DATA_ROOT, SCHEMA, TYPE } from '../schema.js';
import { META_KEY, registryEmpty, SCHEMA_NAME, SCHEMA_VERSION } from '../doc/gate.js';
import {
	blockNodeOf,
	buildInline,
	insertSpecsAt,
	isLiveIn,
	moveBlocksTo,
	ownText,
	view as modelView,
	writeSplit,
	type BlockSpec as CrdtBlockSpec,
	type ChildSlot,
	type ContentItem as CrdtContentItem,
	type ModelView
} from '../placement/model.js';
import {
	anchorAt as textAnchorAt,
	claimInto,
	DEAD,
	deleteRange,
	displayOf,
	formatRangeIn,
	insertIntoText,
	locate,
	ownedLength,
	resolveAnchor as textResolveAnchor
} from '../text/model.js';
import {
	indexOf,
	type ContentRun as CrdtRun,
	type DeclaredKinds,
	type DisplayRoles,
	type IndexReport,
	type KindRole
} from '../text/runs.js';
import { setMarkEdges } from '../text/marks.js';
import { defaultSemantics, facadeConfigOf } from '../semantics.js';
import type { DocumentSemanticsConfig } from '../document.js';
import { getOr } from '../../utils.js';
import { patchWrites, readData, writeData, type DataPatch } from '../data.js';
import { randOf, setDocRand } from '../rand.js';
import { bindBlockAttribution } from '../attribution/block.js';
import { docHistory } from '../doc/history.js';
import type { DocAnchor } from '../doc/types.js';
import { onPageLeave } from '../../utils/pageLeave.js';
import {
	canCoalesce,
	hasKeys,
	portsOf,
	type HistoryHook,
	nextId,
	pruneMoveIds,
	trackableStep,
	UNTRACKED_ORIGIN,
	type HistorySelSlot,
	type UndoStepTrack
} from '../../core/local.js';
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
	Point
} from '../../core/types.js';

export type CrdtBackend = DocBackend & {
	readonly ydoc: YDoc;
	encodeState(): Uint8Array;
	applyUpdate(update: Uint8Array, origin?: unknown): void;
};

export type CrdtBackendOptions = {
	ydoc?: YDoc;
	initial?: JsonDoc;
	defaultType?: string;
	/** Structural roles and mark edges adopted by the CRDT index (defaults to {@link defaultSemantics}). */
	semantics?: DocumentSemanticsConfig;
};

const normalizeMarksForCrdt = (marks: Marks): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(marks)) out[k] = v === false || v === undefined ? null : v;
	return out;
};

const hasAncIn = (
	v: ReturnType<typeof modelView>,
	start: BlockId | null,
	match: (id: BlockId) => boolean
): boolean => {
	for (let cur = start; cur; cur = slotOf(v, cur)?.parent ?? null) if (match(cur)) return true;
	return false;
};

const depthIn = (v: ReturnType<typeof modelView>, id: BlockId): number => {
	let d = 0;
	for (let cur = slotOf(v, id)?.parent ?? null; cur; cur = slotOf(v, cur)?.parent ?? null) d++;
	return d;
};

const slotOf = (
	v: ReturnType<typeof modelView>,
	id: BlockId
): { readonly parent: BlockId | null } | undefined =>
	(
		v as typeof v & { readonly slots: ReadonlyMap<BlockId, { readonly parent: BlockId | null }> }
	).slots.get(id);

const hashSeedWriter = (raw: string): number => {
	let h = 0x811c9dc5;
	for (let i = 0; i < raw.length; i++) h = Math.imul(h ^ raw.charCodeAt(i), 0x01000193);
	return h >>> 6 || 1;
};

const toCrdtSpec = (spec: BlockSpec, mint?: (p: string) => string): CrdtBlockSpec => ({
	id: spec.id ?? (mint ? mint('b') : nextId('b')),
	type: spec.type,
	...(spec.data ? { data: spec.data } : {}),
	...(spec.runs?.length
		? {
				content: spec.runs.map(
					(r): CrdtContentItem =>
						'atom' in r
							? {
									kind: 'inline',
									id: r.id ?? (mint ? mint('a') : nextId('a')),
									type: r.type,
									data: r.data ?? {}
								}
							: { kind: 'text', text: r.text, ...(r.marks ? { marks: r.marks } : {}) }
				)
			}
		: {}),
	...(spec.children?.length ? { children: spec.children.map((c) => toCrdtSpec(c, mint)) } : {})
});

const fromCrdtRun = (r: CrdtRun): ContentRun =>
	r.kind === 'inline'
		? { atom: true, id: r.id, type: r.type, ...(hasKeys(r.data) ? { data: r.data } : {}) }
		: hasKeys(r.marks)
			? { text: r.text, marks: r.marks }
			: { text: r.text };

/**
 * First-principles v9 CRDT backend wired directly onto Edytor's vendored Yjs v14 streams CRDT.
 * Bypasses v8's 25-verb `ops.ts` / `edytor-doc.ts` / `document.ts` while remaining
 * 100% wire-format compatible with Edytor v8 and Cloudflare Durable Object rooms.
 */
export const createCrdtBackend = (options: CrdtBackendOptions = {}): CrdtBackend => {
	const ownsDoc = !options.ydoc;
	const ydoc: YDoc = keepingReplaced(options.ydoc ?? new Y.Doc());
	const doc = ydoc as unknown as EngineDoc;
	const runsView = indexOf(doc);
	const BA = bindBlockAttribution(Y);
	const defaultType = options.defaultType ?? 'paragraph';
	const semantics = options.semantics ?? defaultSemantics;
	const semCfg = facadeConfigOf(semantics);
	setMarkEdges(doc, semCfg.markEdge);

	let disposed = false;
	const stampMeta = (d: EngineDoc) => {
		const meta = d.get(META_KEY);
		if (meta.getAttr(SCHEMA.metaAttrs.version) !== undefined) return;
		meta.setAttr(SCHEMA.metaAttrs.version, SCHEMA_VERSION);
		meta.setAttr(SCHEMA.metaAttrs.schema, SCHEMA_NAME);
	};
	const kindsCache = new Map<string | null, KindRole>();
	let declaredCache: DeclaredKinds | undefined;
	const roles: DisplayRoles = {
		of: (type) =>
			getOr(kindsCache, type, () => {
				const role = type === null ? undefined : semCfg.roleOf(type);
				const own = type === null ? undefined : semCfg.defaultChildOf(type);
				const renders = type === null || semCfg.rendersContent(type);
				return {
					childless: role?.void === true,
					island: role?.island === true,
					container: !renders && !role?.void && !role?.island,
					rendersContent: renders,
					child: own ?? defaultType,
					line: role?.island && role.lines ? own : undefined,
					layout: role?.layout ? own : undefined,
					table: role?.table ? own : undefined
				};
			}),
		declared: () =>
			(declaredCache ??= (() => {
				const names = [...semCfg.kinds()];
				const all = names.map(roles.of);
				const rows = new Map(
					all.flatMap((k) => (k.table ? [[k.table, roles.of(k.table).child]] : []))
				);
				return {
					lines: new Set(all.flatMap((k) => k.line ?? [])),
					layouts: names.filter((t) => roles.of(t).layout !== undefined),
					items: new Set(all.flatMap((k) => k.layout ?? [])),
					rows,
					cells: new Set(rows.values())
				};
			})())
	};
	if (semCfg.kinds().length > 0) runsView.roles(roles);
	const { createUndoManager } = docHistory({
		Y,
		doc,
		runsView,
		roles,
		roleOf: semCfg.roleOf,
		rendersContentOf: semCfg.rendersContent,
		init: () => {},
		write: (fn) => fn(),
		disposed: () => disposed
	});
	const um = createUndoManager({ trackedOrigins: new Set<unknown>([null, 'local']) });
	const offLeave = onPageLeave(() => um.end(), 'write');
	const offUm = um.observe((ev, added) => {
		const h = portsOf(backend).hist as HistoryHook | undefined;
		if (!h) return;
		if (ev.origin === um) {
			const s = um.currStackItem?.meta.get('sel') as HistorySelSlot | undefined;
			if (s) {
				ev.stackItem.meta.set('sel', s);
				h.restored = ev.type === 'redo' ? s.before : s.after;
			}
		} else if (ev.type === 'undo') {
			if (added) {
				const s: HistorySelSlot = { before: h.before };
				ev.stackItem.meta.set('sel', s);
				h.last = s;
			} else {
				h.last = ev.stackItem.meta.get('sel') as HistorySelSlot | undefined;
			}
		}
	});
	const UNSET = Symbol();
	let lastTrackedOrigin: unknown;
	let lastTrack: UndoStepTrack | null = null;
	let commitOrigin: unknown = UNSET;

	let changeVersion = 0;
	const changeListeners = new Set<(c: ChangeReport) => void>();
	const beforeRemoteListeners = new Set<() => void>();

	const onBeforeTx = (tr: { local?: boolean }) => {
		if (!tr.local) for (const fn of beforeRemoteListeners) fn();
	};
	ydoc.on('beforeTransaction', onBeforeTx as never);

	const prevKids = new Map<BlockId, readonly BlockId[]>();
	for (const [p, list] of runsView.view().kids) {
		if (p !== null && list.length)
			prevKids.set(
				p,
				list.map((k) => k.id)
			);
	}

	let inCommit = false;
	const view = () => (inCommit ? runsView.rawView() : runsView.view());
	const moveTo = (
		v: ReturnType<typeof modelView>,
		ids: readonly BlockId[],
		parent: BlockId | null,
		index: number
	) => moveBlocksTo(doc, v, ids, parent, index, 0, 0, null);
	const offReport = runsView.onReport((rep: IndexReport, origin: unknown, local: boolean) => {
		const v = view();
		const dirty = new Set<BlockId>([...rep.meta.keys(), ...rep.content.keys()]);
		const addTree = (b: {
			readonly id: BlockId;
			readonly children: readonly { readonly id: BlockId; readonly children: readonly unknown[] }[];
		}) => {
			dirty.add(b.id);
			for (const c of b.children) addTree(c as typeof b);
		};
		for (const b of rep.added.values()) addTree(b);

		const orderChanged = new Set<BlockId | null>(rep.order.keys());
		const removed = new Set<BlockId>();
		const expandRemoved = (id: BlockId) => {
			removed.add(id);
			for (const cid of prevKids.get(id) ?? []) if (!isLiveIn(v, cid)) expandRemoved(cid);
		};
		for (const id of rep.removed) expandRemoved(id);
		for (const [p, ids] of rep.order) {
			if (p === null) continue;
			if (ids.length) prevKids.set(p, ids);
			else prevKids.delete(p);
		}
		const report: ChangeReport = {
			version: ++changeVersion,
			local,
			history: origin === um,
			origin: commitOrigin !== UNSET ? commitOrigin : origin,
			dirty,
			orderChanged,
			removed,
			dataChanged: rep.data !== undefined
		};
		for (const fn of changeListeners) fn(report);
	});

	const needStream = (id: BlockId, claim = false) => {
		const { own } = view();
		if (claim ? own.streamOf(id) !== undefined : (own.display(id) ?? []).length > 0) return;
		const { from, to } = ownText(doc, id);
		BA.retarget(doc, id, from, to);
	};

	const collectRemoved = (id: BlockId, out: BlockId[]) => {
		out.push(id);
		for (const kid of view().kids.get(id) ?? []) collectRemoved(kid.id, out);
	};

	const applyData = (node: ReturnType<EngineDoc['get']>, data: Record<string, unknown>) => {
		const patches: DataPatch[] = Object.entries(data).map(([key, value]) =>
			value === undefined ? { op: 'del', path: [key] } : { op: 'set', path: [key], value }
		);
		const writes = patchWrites(node, patches, doc.clientID, randOf(doc), []);
		if (writes?.length) writeData(node, writes);
	};

	const captureReport = (step: () => void): ChangeReport | null => {
		let captured: ChangeReport | null = null;
		const cap = (r: ChangeReport) => {
			captured = r;
		};
		changeListeners.add(cap);
		try {
			step();
		} finally {
			changeListeners.delete(cap);
		}
		return captured;
	};

	const runHistory = (fn: () => unknown): ChangeReport | null => {
		lastTrack = null;
		let step: unknown;
		const rep = captureReport(() => {
			step = fn();
		});
		return (
			rep ??
			(step
				? {
						version: ++changeVersion,
						local: true,
						history: true,
						origin: um,
						dirty: new Set(),
						orderChanged: new Set(),
						removed: new Set(),
						dataChanged: false
					}
				: null)
		);
	};

	const commit = (
		ops: readonly Op[],
		origin: unknown = 'local',
		next?: (applied: readonly Op[]) => readonly Op[]
	): ChangeReport | null => {
		if (!ops.length || disposed) return null;
		const isUntracked = origin === um || UNTRACKED_ORIGIN.test(String(origin));
		const nextTrack = canCoalesce(lastTrack, ops);
		const hasSplit = ops.some((o) => o.op === 'split');
		if (!isUntracked && (origin !== lastTrackedOrigin || nextTrack === null)) {
			um.stopCapturing();
		}
		if (!isUntracked) {
			lastTrackedOrigin = origin;
			lastTrack = nextTrack ?? trackableStep(ops);
		}
		const yOrigin = isUntracked ? origin : 'local';
		const report = captureReport(() => {
			const prevOrigin = commitOrigin;
			commitOrigin = origin;
			try {
				doc.transact(() => {
					stampMeta(doc);
					const frame = runsView.track();
					const curHidden = runsView.dissolvedIds();
					const preHidden = curHidden.size ? new Set(curHidden) : null;
					const placeView = (v: ModelView, pass: number): ModelView => {
						if (pass > 0 || !preHidden) return v;
						const kids = {
							get(p: BlockId | null): readonly ChildSlot[] | undefined {
								const raw = v.kids.get(p);
								if (!raw || !raw.some((k) => preHidden.has(k.id))) return raw;
								const out: ChildSlot[] = [];
								const push = (list: readonly ChildSlot[]) => {
									for (const k of list)
										if (preHidden.has(k.id)) push(v.kids.get(k.id) ?? []);
										else out.push(k);
								};
								push(raw);
								return out;
							}
						} as ModelView['kids'];
						return { ...v, kids };
					};
					inCommit = true;
					try {
						let batch: readonly Op[] = ops;
						for (let pass = 0; batch.length && pass < 8; pass++) {
							for (const op of batch) {
								const v = view();
								const { blocks, own } = v;
								switch (op.op) {
									case 'splice': {
										if (!isLiveIn(v, op.block)) break;
										const total = ownedLength(displayOf(op.block, blocks, own, undefined, true)!);
										const off = Math.max(0, Math.min(op.offset, total));
										const del = Math.min(Math.max(0, op.del), total - off);
										const hasIns = op.ins !== undefined && op.ins !== '';
										if (del <= 0 && !hasIns) break;
										if (del > 0) deleteRange(doc, blocks, own, op.block, off, del);
										if (hasIns) {
											needStream(op.block);
											const v2 = view();
											insertIntoText(
												doc,
												v2.blocks,
												v2.own,
												op.block,
												off,
												typeof op.ins === 'string'
													? op.ins
													: buildInline({
															id: op.ins.id ?? nextId('a'),
															type: op.ins.type,
															data: op.ins.data ?? {}
														}),
												typeof op.ins === 'string' && op.marks
													? normalizeMarksForCrdt(op.marks)
													: undefined
											);
										}
										break;
									}
									case 'format': {
										if (!isLiveIn(v, op.block) || op.len <= 0) break;
										const total = ownedLength(displayOf(op.block, blocks, own, undefined, true)!);
										const off = Math.max(0, Math.min(op.offset, total));
										const len = Math.min(op.len, total - off);
										if (len > 0)
											formatRangeIn(
												doc,
												blocks,
												own,
												op.block,
												off,
												len,
												normalizeMarksForCrdt(op.marks)
											);
										break;
									}
									case 'insert': {
										if (!op.blocks.length || (op.parent !== null && !isLiveIn(v, op.parent))) break;
										insertSpecsAt(
											doc,
											placeView(v, pass),
											op.parent,
											op.index,
											op.blocks.map((s) => toCrdtSpec(s)),
											null
										);
										break;
									}
									case 'remove': {
										const delKey = DEL_PREFIX + doc.clientID;
										const live = [...new Set(op.ids.filter((id) => isLiveIn(v, id)))];
										if (!live.length) break;
										const remSet = new Set(live);
										const order = op.promote
											? live.sort((a, b) => depthIn(v, b) - depthIn(v, a))
											: live;
										const markDeleted = (rid: BlockId) => {
											for (const did of view().displays(rid))
												blockNodeOf(doc, did)?.setAttr(delKey, true);
										};
										for (const id of order) {
											if (op.promote) {
												const v2 = view();
												const kids = (v2.kids.get(id) ?? [])
													.map((k) => k.id)
													.filter((k) => !remSet.has(k));
												const pos = slotOf(v2, id);
												if (kids.length && pos) {
													const siblings = v2.kids.get(pos.parent) ?? [];
													const idx = siblings.findIndex((k) => k.id === id);
													moveTo(v2, kids, pos.parent, idx >= 0 ? idx + 1 : siblings.length);
												}
												markDeleted(id);
											} else {
												const all: BlockId[] = [];
												collectRemoved(id, all);
												for (const rid of all) markDeleted(rid);
											}
										}
										break;
									}
									case 'move': {
										const ids = pruneMoveIds(
											op.ids.filter((id) => isLiveIn(v, id)),
											(id) => slotOf(v, id)?.parent ?? null
										);
										if (
											!ids.length ||
											(op.parent !== null && !isLiveIn(v, op.parent)) ||
											hasAncIn(v, op.parent, (c) => ids.includes(c))
										)
											break;
										const pv = placeView(v, pass);
										const siblings = pv.kids.get(op.parent) ?? [];
										const moving = new Set(ids);
										const clamped = Math.max(0, Math.min(op.index, siblings.length));
										let beforeMoving = 0;
										for (let i = 0; i < clamped; i++)
											if (moving.has(siblings[i]!.id)) beforeMoving++;
										moveTo(pv, ids, op.parent, clamped - beforeMoving);
										break;
									}
									case 'patch': {
										const node =
											op.target === null
												? doc.get(DOC_DATA_ROOT)
												: isLiveIn(v, op.target)
													? blockNodeOf(doc, op.target)
													: undefined;
										if (!node) break;
										if (
											op.target !== null &&
											op.type !== undefined &&
											op.type !== node.getAttr(TYPE)
										)
											node.setAttr(TYPE, op.type);
										if (op.data) applyData(node, op.data);
										break;
									}
									case 'split': {
										if (!isLiveIn(v, op.block)) break;
										needStream(op.block);
										const v2 = view();
										const parent = slotOf(v2, op.block)?.parent ?? null;
										const siblings = v2.kids.get(parent) ?? [];
										const posIdx = siblings.findIndex((k) => k.id === op.block);
										writeSplit(
											doc,
											op.block,
											op.offset,
											op.newId,
											{
												type:
													op.type ??
													(blockNodeOf(doc, op.block)?.getAttr(TYPE) as string) ??
													defaultType
											},
											parent,
											posIdx >= 0 ? posIdx + 1 : siblings.length,
											v2
										);
										break;
									}
									case 'merge': {
										if (
											!isLiveIn(v, op.from) ||
											!isLiveIn(v, op.into) ||
											op.from === op.into ||
											hasAncIn(v, slotOf(v, op.into)?.parent ?? null, (c) => c === op.from)
										)
											break;
										needStream(op.into, true);
										const v2 = view();
										const kids = (v2.kids.get(op.from) ?? []).map((k) => k.id);
										if (kids.length) {
											const intoKids = v2.kids.get(op.into) ?? [];
											const fromIdx =
												slotOf(v2, op.from)?.parent === op.into
													? intoKids.findIndex((k) => k.id === op.from)
													: -1;
											moveTo(v2, kids, op.into, fromIdx >= 0 ? fromIdx + 1 : intoKids.length);
										}
										frame.quiet(() => claimInto(view().own, op.from, op.into));
										break;
									}
								}
							}
							if (!next) break;
							batch = next(batch);
						}
						if (next && batch.length) console.warn('[edytor] normalize cap');
					} finally {
						inCommit = false;
						frame.end();
					}
				}, yOrigin);
			} finally {
				commitOrigin = prevOrigin;
			}
		});
		if (!isUntracked && (hasSplit || lastTrack === 1)) {
			um.stopCapturing();
			lastTrack = null;
		}
		return report;
	};

	const seed = (initial: JsonDoc) => {
		if (disposed || !registryEmpty(doc) || runsView.view().order.ids.length > 0) return;
		if (!initial.children.length && !initial.data) return;
		const writer = hashSeedWriter(
			`yjs-v14/${SCHEMA_NAME}@${SCHEMA_VERSION}:${JSON.stringify(initial)}`
		);
		let seq = 0;
		const mint = (p: string) => `${p}${writer.toString(36)}.${seq++}`;
		const specs = initial.children.map((c) => toCrdtSpec(c, mint));
		const writeInto = (target: EngineDoc) => {
			let rank = writer;
			const prevRand = randOf(target);
			setDocRand(target, () => (rank = (Math.imul(rank, 1664525) + 1013904223) >>> 0) / 2 ** 32);
			try {
				stampMeta(target);
				if (specs.length) insertSpecsAt(target, modelView(target), null, 0, specs, null);
				if (initial.data) applyData(target.get(DOC_DATA_ROOT), initial.data);
			} finally {
				setDocRand(target, prevRand);
			}
		};
		if (
			(ydoc as unknown as { store: { clients: Map<number, unknown> } }).store.clients.size === 0
		) {
			const prev = ydoc.clientID;
			ydoc.transact(() => {
				ydoc.clientID = writer;
				try {
					writeInto(doc);
				} finally {
					ydoc.clientID = prev;
				}
			}, 'seed');
		} else {
			const raw = keepingReplaced(new Y.Doc());
			raw.clientID = writer;
			const scratch = raw as unknown as EngineDoc;
			scratch.transact(() => writeInto(scratch));
			Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(raw), 'seed');
		}
		um.clear();
	};

	if (options.initial) seed(options.initial);

	const childrenCache = new WeakMap<readonly { readonly id: BlockId }[], readonly BlockId[]>();
	const EMPTY_IDS: readonly BlockId[] = [];
	const childrenOf = (parent: BlockId | null): readonly BlockId[] => {
		const list = view().kids.get(parent);
		if (!list?.length) return EMPTY_IDS;
		let ids = childrenCache.get(list);
		if (!ids) childrenCache.set(list, (ids = list.map((k) => k.id)));
		return ids;
	};

	const block = (id: BlockId): BlockRecord | undefined => {
		const v = view();
		const rec = v.blocks.get(id);
		if (!rec || !isLiveIn(v, id)) return undefined;
		const slot = slotOf(v, id);
		return {
			id,
			type: runsView.displayType(id) ?? rec.type,
			parent: slot?.parent ?? null,
			data: readData(rec.node) ?? {},
			runs: runsView.runs(id).map(fromCrdtRun)
		};
	};

	const toSpec = (id: BlockId): BlockSpec => {
		const b = block(id)!;
		const kids = childrenOf(id);
		return {
			id: b.id,
			type: b.type,
			...(hasKeys(b.data) ? { data: b.data } : {}),
			...(b.runs.length ? { runs: b.runs } : {}),
			...(kids.length ? { children: kids.map(toSpec) } : {})
		};
	};

	const backend: CrdtBackend = {
		isCrdt: true,
		ydoc,
		get version() {
			return runsView.version();
		},
		docData: () => readData(doc.get(DOC_DATA_ROOT)) ?? {},
		children: childrenOf,
		block,
		order: () => view().order.ids,
		indexOf: (id) => view().order.at.get(id) ?? -1,
		parentOf: (id) => slotOf(view(), id)?.parent ?? null,
		positionOf: (id) => {
			const v = view();
			const s = slotOf(v, id);
			if (!s) return undefined;
			const index = (v.kids.get(s.parent) ?? []).findIndex((k) => k.id === id);
			return index < 0 ? undefined : { parent: s.parent, index };
		},
		lengthOf: (id) => {
			const runs = runsView.runs(id);
			let n = 0;
			for (const r of runs) n += r.kind === 'inline' ? 1 : r.text.length;
			return n;
		},
		textOf: (id) =>
			runsView
				.runs(id)
				.map((r) => (r.kind === 'inline' ? '\uFFFC' : r.text))
				.join(''),
		marksAt: (p: Point): Marks => {
			const runs = runsView.runs(p.block);
			if (!runs.length) return {};
			const target = Math.max(0, p.offset - 1);
			let pos = 0;
			for (const r of runs) {
				const len = r.kind === 'inline' ? 1 : r.text.length;
				if (target < pos + len) return r.kind === 'inline' ? {} : { ...r.marks };
				pos += len;
			}
			const last = runs.at(-1);
			return last && last.kind !== 'inline' ? { ...last.marks } : {};
		},
		toJSON: (): JsonDoc => {
			const data = backend.docData();
			return {
				...(hasKeys(data) ? { data } : {}),
				children: childrenOf(null).map(toSpec)
			};
		},
		commit,
		seed,
		canUndo: () => um.canUndo(),
		canRedo: () => um.canRedo(),
		undo: () => (um.canUndo() ? runHistory(() => um.undo()) : null),
		redo: () => (um.canRedo() ? runHistory(() => um.redo()) : null),
		stopCapturing: () => {
			lastTrack = null;
			um.stopCapturing();
		},
		anchorAt: (p: Point): Anchor | null => {
			const { blocks, own } = runsView.view();
			if (!blocks.has(p.block)) return null;
			const segs = displayOf(p.block, blocks, own, undefined, true)!;
			const hit = locate(segs, Math.max(0, Math.min(p.offset, ownedLength(segs))), 'left');
			if (hit === null) return { b: p.block, a: { i: null, a: -1 } } satisfies DocAnchor;
			return { b: hit.seg.t, a: textAnchorAt(hit.seg.text, hit.idx, -1) } satisfies DocAnchor;
		},
		resolveAnchor: (a: Anchor): Point | null => {
			const anchor = a as DocAnchor | null;
			if (!anchor) return null;
			const v = view();
			const { blocks, own } = v;
			const text = blocks.get(anchor.b)?.content;
			if (text === undefined) {
				return anchor.a.i === null && own.display(anchor.b)?.length === 0
					? { block: anchor.b, offset: 0 }
					: null;
			}
			const i = textResolveAnchor(doc, text, anchor.a);
			if (i === null) return null;
			const s = own.streamAt(anchor.b, i);
			const owner = s === undefined ? DEAD : own.ownerOf(s.block);
			if (typeof owner !== 'string' || !isLiveIn(v, owner)) return null;
			let offset = 0;
			for (const seg of own.display(owner) ?? []) {
				if (seg.block === s!.block && seg.i0 <= i && i <= seg.i1)
					return { block: owner, offset: offset + i - seg.i0 };
				offset += seg.i1 - seg.i0;
			}
			return null;
		},
		onChange: (fn) => (changeListeners.add(fn), () => changeListeners.delete(fn)),
		onBeforeRemote: (fn) => (beforeRemoteListeners.add(fn), () => beforeRemoteListeners.delete(fn)),
		encodeState: () => Y.encodeStateAsUpdate(ydoc),
		applyUpdate: (update, origin) => Y.applyUpdate(ydoc, update, origin),
		destroy: () => {
			disposed = true;
			offLeave();
			offUm();
			um.destroy();
			offReport();
			ydoc.off('beforeTransaction', onBeforeTx as never);
			changeListeners.clear();
			beforeRemoteListeners.clear();
			if (ownsDoc) ydoc.destroy();
		}
	};

	portsOf(backend).semantics = semCfg;
	return backend;
};
