import { Y } from '../engine.js';
import type { EngineDoc, YDoc } from '../engine-api.js';
import { keepingReplaced } from '../incarnations.js';
import { DEL_PREFIX, DOC_DATA_ROOT, TYPE } from '../schema.js';
import { isInitialized, META_KEY, SCHEMA_NAME, SCHEMA_VERSION } from '../doc/gate.js';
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
	type ContentItem as CrdtContentItem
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
import { indexOf, type ContentRun as CrdtRun, type IndexReport } from '../text/runs.js';
import { patchWrites, readData, writeData, type DataPatch } from '../data.js';
import { randOf } from '../rand.js';
import { bindBlockAttribution } from '../attribution/block.js';
import { docHistory } from '../doc/history.js';
import type { DocAnchor } from '../doc/types.js';
import { nextId } from '../../core/local.js';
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
};

const slotOf = (
	v: ReturnType<typeof modelView>,
	id: BlockId
): { readonly parent: BlockId | null } | undefined =>
	(
		v as typeof v & { readonly slots: ReadonlyMap<BlockId, { readonly parent: BlockId | null }> }
	).slots.get(id);

const toCrdtSpec = (spec: BlockSpec): CrdtBlockSpec => ({
	id: spec.id ?? nextId('b'),
	type: spec.type,
	...(spec.data ? { data: spec.data } : {}),
	...(spec.runs?.length
		? {
				content: spec.runs.map(
					(r): CrdtContentItem =>
						'atom' in r
							? { kind: 'inline', id: r.id, type: r.type, data: r.data ?? {} }
							: { kind: 'text', text: r.text, ...(r.marks ? { marks: r.marks } : {}) }
				)
			}
		: {}),
	...(spec.children?.length ? { children: spec.children.map(toCrdtSpec) } : {})
});

const fromCrdtRun = (r: CrdtRun): ContentRun =>
	r.kind === 'inline'
		? {
				atom: true,
				id: r.id,
				type: r.type,
				...(r.data && Object.keys(r.data).length ? { data: r.data } : {})
			}
		: r.marks && Object.keys(r.marks).length
			? { text: r.text, marks: r.marks }
			: { text: r.text };

const toPatches = (data: Record<string, unknown>): DataPatch[] =>
	Object.entries(data).map(([key, value]) =>
		value === undefined ? { op: 'del', path: [key] } : { op: 'set', path: [key], value }
	);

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

	let disposed = false;
	const stampOnly = (d: EngineDoc) => {
		if (!isInitialized(d)) {
			d.transact(() => d.get(META_KEY).setAttr(SCHEMA_NAME, SCHEMA_VERSION), 'seed');
		}
	};
	const write = <R>(fn: () => R): R => fn();
	const { createUndoManager } = docHistory({
		Y,
		doc,
		runsView,
		roles: {
			of: () => ({
				childless: false,
				island: false,
				container: false,
				rendersContent: true,
				child: defaultType,
				line: undefined,
				layout: undefined,
				table: undefined
			}),
			declared: () => ({
				lines: new Set(),
				layouts: [],
				items: new Set(),
				rows: new Map(),
				cells: new Set()
			})
		},
		roleOf: () => undefined,
		rendersContentOf: () => true,
		init: stampOnly,
		write,
		disposed: () => disposed
	});
	const trackedOrigins = new Set<unknown>([null, 'local']);
	const um = createUndoManager({ trackedOrigins });

	let changeVersion = 0;
	const changeListeners = new Set<(c: ChangeReport) => void>();
	const beforeRemoteListeners = new Set<() => void>();

	const onBeforeTx = (tr: { local?: boolean }) => {
		if (!tr.local) for (const fn of beforeRemoteListeners) fn();
	};
	ydoc.on('beforeTransaction', onBeforeTx as never);

	const offReport = runsView.onReport((rep: IndexReport, origin: unknown, local: boolean) => {
		const dirty = new Set<BlockId>([
			...rep.added.keys(),
			...rep.moved,
			...rep.meta.keys(),
			...rep.content.keys()
		]);
		const orderChanged = new Set<BlockId | null>(rep.order.keys());
		const removed = new Set<BlockId>(rep.removed);
		const report: ChangeReport = {
			version: ++changeVersion,
			local,
			origin,
			dirty,
			orderChanged,
			removed,
			dataChanged: rep.data !== undefined
		};
		for (const fn of changeListeners) fn(report);
	});

	const needStream = (id: BlockId, claim = false) => {
		const { own } = modelView(doc);
		if (claim ? own.streamOf(id) !== undefined : (own.display(id) ?? []).length > 0) return;
		const { from, to } = ownText(doc, id);
		BA.retarget(doc, id, from, to);
	};

	const collectRemoved = (id: BlockId, out: BlockId[]) => {
		out.push(id);
		for (const kid of runsView.view().kids.get(id) ?? []) collectRemoved(kid.id, out);
	};

	const commit = (ops: readonly Op[], origin: unknown = 'local'): ChangeReport | null => {
		if (!ops.length || disposed) return null;
		if (origin !== 'seed' && origin !== 'history' && origin !== 'remote') {
			trackedOrigins.add(origin);
		}
		let captured: ChangeReport | null = null;
		const capture = (r: ChangeReport) => {
			captured = r;
		};
		changeListeners.add(capture);
		try {
			doc.transact(() => {
				const frame = runsView.track();
				try {
					for (const op of ops) {
						const v = modelView(doc);
						const { blocks, own } = v;
						switch (op.op) {
							case 'splice': {
								if (op.del > 0) deleteRange(doc, blocks, own, op.block, op.offset, op.del);
								if (op.ins !== undefined) {
									needStream(op.block);
									const v2 = modelView(doc);
									if (typeof op.ins === 'string') {
										insertIntoText(doc, v2.blocks, v2.own, op.block, op.offset, op.ins, op.marks);
									} else {
										insertIntoText(
											doc,
											v2.blocks,
											v2.own,
											op.block,
											op.offset,
											buildInline({
												id: op.ins.id ?? nextId('a'),
												type: op.ins.type,
												data: op.ins.data ?? {}
											})
										);
									}
								}
								break;
							}
							case 'format': {
								if (op.len > 0)
									formatRangeIn(doc, blocks, own, op.block, op.offset, op.len, op.marks);
								break;
							}
							case 'insert': {
								if (!op.blocks.length) break;
								insertSpecsAt(doc, v, op.parent, op.index, op.blocks.map(toCrdtSpec), null);
								break;
							}
							case 'remove': {
								for (const id of op.ids) {
									if (op.promote) {
										const kids = (v.kids.get(id) ?? []).map((k) => k.id);
										const pos = slotOf(v, id);
										if (kids.length && pos) {
											const siblings = v.kids.get(pos.parent) ?? [];
											const idx = siblings.findIndex((k) => k.id === id);
											moveBlocksTo(
												doc,
												modelView(doc),
												kids,
												pos.parent,
												idx >= 0 ? idx + 1 : siblings.length,
												0,
												0,
												null
											);
										}
										blockNodeOf(doc, id)?.setAttr(DEL_PREFIX + doc.clientID, true);
									} else {
										const all: BlockId[] = [];
										collectRemoved(id, all);
										for (const rid of all)
											blockNodeOf(doc, rid)?.setAttr(DEL_PREFIX + doc.clientID, true);
									}
								}
								break;
							}
							case 'move': {
								if (op.ids.length) {
									const siblings = v.kids.get(op.parent) ?? [];
									const moving = new Set(op.ids);
									const clamped = Math.max(0, Math.min(op.index, siblings.length));
									let beforeMoving = 0;
									for (let i = 0; i < clamped; i++) {
										if (moving.has(siblings[i]!.id)) beforeMoving++;
									}
									moveBlocksTo(doc, v, op.ids, op.parent, clamped - beforeMoving, 0, 0, null);
								}
								break;
							}
							case 'patch': {
								const node =
									op.target === null ? doc.get(DOC_DATA_ROOT) : blockNodeOf(doc, op.target);
								if (!node) break;
								if (op.target !== null && op.type !== undefined) node.setAttr(TYPE, op.type);
								if (op.data) {
									const writes = patchWrites(
										node,
										toPatches(op.data),
										doc.clientID,
										randOf(doc),
										[]
									);
									if (writes?.length) writeData(node, writes);
								}
								break;
							}
							case 'split': {
								needStream(op.block);
								const v2 = modelView(doc);
								const slot = slotOf(v2, op.block);
								const parent = slot ? slot.parent : null;
								const siblings = v2.kids.get(parent) ?? [];
								const posIdx = siblings.findIndex((k) => k.id === op.block);
								const index = posIdx >= 0 ? posIdx + 1 : siblings.length;
								const curType =
									(blockNodeOf(doc, op.block)?.getAttr(TYPE) as string) ?? defaultType;
								writeSplit(
									doc,
									op.block,
									op.offset,
									op.newId,
									{ type: op.type ?? curType },
									parent,
									index
								);
								break;
							}
							case 'merge': {
								needStream(op.into, true);
								const v2 = modelView(doc);
								const kids = (v2.kids.get(op.from) ?? []).map((k) => k.id);
								if (kids.length) {
									const intoKidsLen = v2.kids.get(op.into)?.length ?? 0;
									moveBlocksTo(doc, v2, kids, op.into, intoKidsLen, 0, 0, null);
								}
								frame.quiet(() => claimInto(modelView(doc).own, op.from, op.into));
								break;
							}
						}
					}
				} finally {
					frame.end();
				}
			}, origin);
		} finally {
			changeListeners.delete(capture);
		}
		return captured;
	};

	const seed = (initial: JsonDoc) => {
		if (!initial.children.length) return;
		const mapSpec = (b: BlockSpec): CrdtBlockSpec => toCrdtSpec(b);
		doc.transact(() => {
			stampOnly(doc);
			const specs = initial.children.map(mapSpec);
			insertSpecsAt(doc, modelView(doc), null, 0, specs, null);
			if (initial.data) {
				const node = doc.get(DOC_DATA_ROOT);
				const writes = patchWrites(node, toPatches(initial.data), doc.clientID, randOf(doc), []);
				if (writes?.length) writeData(node, writes);
			}
		}, 'seed');
		um.clear();
	};

	if (options.initial) seed(options.initial);

	const childrenCache = new WeakMap<readonly { readonly id: BlockId }[], readonly BlockId[]>();
	const EMPTY_IDS: readonly BlockId[] = [];
	const childrenOf = (parent: BlockId | null): readonly BlockId[] => {
		const list = runsView.view().kids.get(parent);
		if (!list || list.length === 0) return EMPTY_IDS;
		let ids = childrenCache.get(list);
		if (!ids) {
			ids = list.map((k) => k.id);
			childrenCache.set(list, ids);
		}
		return ids;
	};

	const block = (id: BlockId): BlockRecord | undefined => {
		const v = runsView.view();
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
			...(Object.keys(b.data).length ? { data: b.data } : {}),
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
		order: () => runsView.view().order.ids,
		indexOf: (id) => runsView.view().order.at.get(id) ?? -1,
		parentOf: (id) => slotOf(runsView.view(), id)?.parent ?? null,
		positionOf: (id) => {
			const v = runsView.view();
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
			const data = readData(doc.get(DOC_DATA_ROOT)) ?? {};
			const kids = childrenOf(null);
			return {
				...(Object.keys(data).length ? { data } : {}),
				children: kids.map(toSpec)
			};
		},
		commit,
		seed,
		canUndo: () => um.canUndo(),
		canRedo: () => um.canRedo(),
		undo: () => {
			if (!um.canUndo()) return null;
			let captured: ChangeReport | null = null;
			const cap = (r: ChangeReport) => {
				captured = r;
			};
			changeListeners.add(cap);
			try {
				um.undo();
			} finally {
				changeListeners.delete(cap);
			}
			return captured;
		},
		redo: () => {
			if (!um.canRedo()) return null;
			let captured: ChangeReport | null = null;
			const cap = (r: ChangeReport) => {
				captured = r;
			};
			changeListeners.add(cap);
			try {
				um.redo();
			} finally {
				changeListeners.delete(cap);
			}
			return captured;
		},
		stopCapturing: () => um.stopCapturing(),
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
			const v = runsView.view();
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
		onChange: (fn) => {
			changeListeners.add(fn);
			return () => changeListeners.delete(fn);
		},
		onBeforeRemote: (fn) => {
			beforeRemoteListeners.add(fn);
			return () => beforeRemoteListeners.delete(fn);
		},
		encodeState: () => Y.encodeStateAsUpdate(ydoc),
		applyUpdate: (update, origin) => Y.applyUpdate(ydoc, update, origin),
		destroy: () => {
			disposed = true;
			um.destroy();
			offReport();
			ydoc.off('beforeTransaction', onBeforeTx as never);
			changeListeners.clear();
			beforeRemoteListeners.clear();
			if (ownsDoc) ydoc.destroy();
		}
	};

	return backend;
};
