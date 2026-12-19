import { entries, isString, min, newMap, newSet } from '../../utils/collections.js';
import { Y } from '../engine.js';
import type { EngineDoc, YDoc } from '../engine-api.js';
import { keepingReplaced } from '../incarnations.js';
import {
	CONTENT_NODE,
	DEL_PREFIX,
	DOC_DATA_ROOT,
	INLINE_NODE,
	SCHEMA,
	TEXT_DELETES_ROOT,
	TYPE
} from '../schema.js';
import { META_KEY, registryEmpty, SCHEMA_NAME, SCHEMA_VERSION } from '../doc/gate.js';
import {
	toIds,
	insertDisplay,
	blockNodeOf,
	buildInline,
	insertSpecsAt,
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
	deleteClaims,
	deleteRange,
	displayOf,
	formatRangeIn,
	locate,
	ownedLength,
	resolveAnchor as textResolveAnchor
} from '../text/model.js';
import { clientsOf, engineOps, structAt, walkIdSet } from '../structs.js';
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
import { hash32, randOf, setDocRand } from '../rand.js';
import { bindBlockAttribution } from '../attribution/block.js';
import { docHistory, releaseSteps } from '../doc/history.js';
import type { DocAnchor } from '../doc/types.js';
import { onPageLeave } from '../../utils/pageLeave.js';
import {
	canCoalesce,
	hasKeys,
	portsOf,
	type HistoryHook,
	clamp0,
	blockToSpec,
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

/** @internal */
export const normalizeMarksForCrdt = (marks: Marks): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of entries(marks)) out[k] = v === false || v === undefined ? null : v;
	return out;
};

const kidsIn = (v: ModelView, parent: BlockId | null) => v.kids.get(parent) ?? [];
const parentIn = (v: ReturnType<typeof modelView>, id: BlockId) => slotOf(v, id)?.parent ?? null;
const hasAncIn = (
	v: ReturnType<typeof modelView>,
	start: BlockId | null,
	match: (id: BlockId) => boolean
): boolean => {
	for (let cur = start; cur; cur = parentIn(v, cur)) if (match(cur)) return true;
	return false;
};

const depthIn = (v: ReturnType<typeof modelView>, id: BlockId): number => {
	let d = 0;
	for (let cur = parentIn(v, id); cur; cur = parentIn(v, cur)) d++;
	return d;
};

const slotOf = (
	v: ReturnType<typeof modelView>,
	id: BlockId
): { readonly parent: BlockId | null } | undefined =>
	(
		v as typeof v & { readonly slots: ReadonlyMap<BlockId, { readonly parent: BlockId | null }> }
	).slots.get(id);

// Both index views keep a slot exactly for each live block. Inserting after
// a missing reference appends, including when a merge crosses parents.
const afterBlock = (v: ModelView, parent: BlockId | null, id: BlockId): number => {
	const siblings = kidsIn(v, parent);
	const index = slotOf(v, id)?.parent === parent ? siblings.findIndex((k) => k.id === id) : -1;
	return index < 0 ? siblings.length : index + 1;
};

/** @internal */
export const toCrdtSpec = (
	spec: BlockSpec,
	mint: (p: string) => string = nextId,
	normMarks = false
): CrdtBlockSpec => ({
	id: spec.id ?? mint('b'),
	type: spec.type,
	data: spec.data,
	content: spec.runs?.map(
		(r): CrdtContentItem =>
			'atom' in r
				? { kind: 'inline', id: r.id ?? mint('a'), type: r.type, data: r.data ?? {} }
				: {
						kind: 'text',
						text: r.text,
						marks: normMarks && r.marks ? normalizeMarksForCrdt(r.marks) : r.marks
					}
	),
	children: spec.children?.map((c) => toCrdtSpec(c, mint, normMarks))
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
	const kindsCache = newMap<string | null, KindRole>();
	let declaredCache: DeclaredKinds | undefined;
	const roles: DisplayRoles = {
		of: (type) =>
			getOr(kindsCache, type, () => {
				const role = type === null ? undefined : semCfg.roleOf(type),
					own = type === null ? undefined : semCfg.defaultChildOf(type),
					renders = type === null || semCfg.rendersContent(type);
				return {
					childless: !!role?.void,
					island: !!role?.island,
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
				const names = semCfg.kinds(),
					all = names.map(roles.of),
					rows = newMap(all.flatMap((k) => (k.table ? [[k.table, roles.of(k.table).child]] : [])));
				return {
					lines: newSet(all.flatMap((k) => k.line ?? [])),
					layouts: names.filter((_, i) => all[i]!.layout !== undefined),
					items: newSet(all.flatMap((k) => k.layout ?? [])),
					rows,
					cells: newSet(rows.values())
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
	// An update without a provider origin also has origin null. Only local
	// transactions belong to this session's undo stack, including raw writes.
	const PREVIEW_ORIGIN = Symbol();
	const um = createUndoManager({
		trackedOrigins: newSet<unknown>([null, 'local', PREVIEW_ORIGIN]),
		captureTransaction: (tr) => tr.local !== false
	});
	let previewTarget: (typeof um.undoStack)[number] | null = null;
	let inPreview = false;
	let inCommitTx = 0;
	let flushing = false;
	let ownReport: ChangeReport | null = null;
	const pendingReports: [ChangeReport, boolean][] = [];
	let activePreviewStep: (typeof um.undoStack)[number] | null = null;
	let lastPreviewInserts: (typeof um.undoStack)[number]['inserts'] | null = null;
	const ops = engineOps(Y);
	const structFor = (c: number, k: number) => structAt(Y, clientsOf(doc).get(c) ?? [], k);
	const claimSteps = newSet<(typeof um.undoStack)[number]>();
	const walkContent = (
		set: (typeof um.undoStack)[number]['inserts'],
		key: 'm' | 's',
		fn: (client: number, clock: number, val: BlockId, parent: unknown) => void
	) =>
		walkIdSet(Y, doc, set, (st, from, to) => {
			if (
				st.parentSub !== null ||
				(st.parent as { name?: string } | undefined)?.name !== CONTENT_NODE
			)
				return;
			const c = (st as { content?: { getContent?: () => unknown[] } }).content?.getContent?.();
			if (!c) return;
			for (let k = from, b = st.id.clock; k < to; k++) {
				const v = (c[k - b] as Record<string, unknown> | undefined)?.[key];
				if (isString(v)) fn(st.id.client, k, v, st.parent);
			}
		});
	const walkClaims = (
		set: (typeof um.undoStack)[number]['inserts'],
		fn: (client: number, clock: number, m: BlockId, parent: unknown) => void
	) => walkContent(set, 'm', fn);
	const addStepClaims = (
		target: (typeof um.undoStack)[number],
		items: [number, number, BlockId][],
		addInserts = false
	) => {
		if (!items.length) return;
		const list = (target.meta.get('claims') as [number, number, BlockId][] | undefined) ?? [],
			extra = addInserts ? ops.idSet() : null;
		for (const [c, k, m] of items) {
			const st = structFor(c, k);
			if (st && ops.isItem(st)) ops.keep(st);
			if (!list.some(([ec, ek]) => ec === c && ek === k)) list.push([c, k, m]);
			if (extra && !target.inserts.has(c, k)) extra.add(c, k, 1);
		}
		target.meta.set('claims', list);
		claimSteps.add(target);
		if (extra?.clients.size) target.inserts = mergeIdSets([target.inserts, extra]);
	};
	const recordClaims = (
		target: (typeof um.undoStack)[number],
		src: (typeof um.undoStack)[number],
		seed?: [number, number, BlockId][]
	) => {
		const found: [number, number, BlockId][] = seed ? seed.map((x) => [...x]) : [];
		const reloc = newSet<BlockId>();
		if (!seed)
			walkClaims(src.deletes, (c, k, m) => {
				if (!target.inserts.has(c, k)) reloc.add(m);
			});
		walkClaims(src.inserts, (c, k, m) => {
			if (!reloc.has(m)) found.push([c, k, m]);
		});
		addStepClaims(target, found);
	};
	const onAfterTx = (tr: {
		origin?: unknown;
		insertSet: (typeof um.undoStack)[number]['inserts'];
		deleteSet: (typeof um.undoStack)[number]['deletes'];
	}) => {
		if (!claimSteps.size || !tr.insertSet.clients.size || tr.origin === 'history') return;
		let splitParents: Map<number, Set<unknown>> | undefined,
			undoSplitParents: Map<number, Set<unknown>> | undefined;
		const scanSplits = (set: (typeof um.undoStack)[number]['inserts']) => {
			const map = newMap<number, Set<unknown>>();
			walkContent(set, 's', (c, _, __, p) => getOr(map, c, newSet).add(p));
			return map;
		};
		const splitsOf = (client: number) => (splitParents ??= scanSplits(tr.insertSet)).get(client),
			undoSplitsOf = (client: number) =>
				(undoSplitParents ??= scanSplits(tr.deleteSet)).get(client);
		const isOtherReloc = (c: number, k: number, m: BlockId, ours: Set<string>) => {
			const st = structFor(c, k);
			let mInSt = 0;
			for (const v of st?.content?.arr ?? [])
				if ((v as { m?: unknown } | undefined)?.m === m) mInSt++;
			let cur = st,
				otherHits = 0;
			while (cur?.origin) {
				cur = structFor(cur.origin.client, cur.origin.clock);
				const arr = cur?.content?.arr;
				if (!cur || !arr) break;
				let mark = false;
				for (let j = 0; j < arr.length; j++) {
					const o = arr[j] as { m?: unknown; s?: unknown } | undefined;
					if (isString(o?.s)) mark = true;
					if (!isString(o?.m)) continue;
					mark = true;
					if (o.m !== m) continue;
					const ck = cur.id.clock + j;
					if (ours.has(`${cur.id.client}:${ck}`)) return false;
					if (tr.deleteSet.has(cur.id.client, ck)) otherHits++;
				}
				if (!mark) break;
			}
			return otherHits >= (mInSt || 1);
		};
		for (const step of claimSteps) {
			const inRedo = um.redoStack.includes(step);
			if (
				tr.origin !== um &&
				step !== activePreviewStep &&
				!inRedo &&
				!um.undoStack.includes(step)
			) {
				claimSteps.delete(step);
				continue;
			}
			if (step === um.currStackItem) continue;
			const list = step.meta.get('claims') as [number, number, BlockId][] | undefined;
			if (!list?.length) continue;
			const relocated = newMap<BlockId, Set<string>>(),
				delParents = newMap<BlockId, Set<unknown>>();
			for (const [c, k, m] of list) {
				const st = structFor(c, k);
				if (!st) continue;
				if (tr.deleteSet.has(c, k)) getOr(relocated, m, newSet).add(`${c}:${k}`);
				if (st.deleted) getOr(delParents, m, newSet).add(st.parent);
			}
			if (!delParents.size && !relocated.size) continue;
			const found: [number, number, BlockId][] = [];
			walkClaims(tr.insertSet, (c, k, m, parent) => {
				const ours = relocated.get(m);
				if (
					(ours && splitsOf(c)?.has(parent) && !isOtherReloc(c, k, m, ours)) ||
					(delParents.get(m)?.has(parent) && undoSplitsOf(c)?.has(parent))
				)
					found.push([c, k, m]);
			});
			if (found.length) addStepClaims(step, found, step !== activePreviewStep && !inRedo);
		}
	};
	ydoc.on('afterTransaction', onAfterTx as never);
	const offLeave = onPageLeave(() => um.end(), 'write');
	const dropUndo = (item: (typeof um.undoStack)[number]) => {
		const idx = um.undoStack.indexOf(item);
		if (idx >= 0) um.undoStack.splice(idx, 1);
	};
	const mergeIdSets = Y.mergeIdSets as unknown as <T>(sets: [T, T]) => T;
	const offUm = um.observe((ev, added) => {
		const ports = portsOf(backend),
			h = ports.hist as HistoryHook | undefined,
			si = ev.stackItem;
		if (ev.origin === PREVIEW_ORIGIN) {
			dropUndo(si);
			lastPreviewInserts = si.inserts;
			if (previewTarget) {
				const t = previewTarget;
				previewTarget = null;
				t.inserts = mergeIdSets([t.inserts, si.inserts]);
				t.deletes = mergeIdSets([t.deletes, si.deletes]);
				recordClaims(t, si);
				if (h) h.last = t.meta.get('sel') as HistorySelSlot | undefined;
			} else {
				ports.sealed = activePreviewStep = si;
				si.meta.set('ime', true);
				recordClaims(si, si);
				if (h) si.meta.set('sel', (h.last = { before: h.before }));
			}
			return um.stopCapturing();
		}
		if (inPreview && ev.type === 'undo') um.stopCapturing();
		if (ev.origin === um) {
			const cur = um.currStackItem;
			if (cur) {
				if (cur.meta.get('ime')) si.meta.set('ime', true);
				const cl = cur.meta.get('claims') as [number, number, BlockId][] | undefined;
				if (cl?.length || cur.meta.get('ime')) recordClaims(si, si, cl);
				const s = cur.meta.get('sel') as HistorySelSlot | undefined;
				if (s) {
					si.meta.set('sel', s);
					if (h) h.restored = ev.type === 'redo' ? s.before : s.after;
				}
			}
			return;
		}
		if (ev.type === 'undo') {
			recordClaims(si, si);
			if (h) {
				if (added) si.meta.set('sel', (h.last = { before: h.before }));
				else h.last = si.meta.get('sel') as HistorySelSlot | undefined;
			}
		}
	});
	const UNSET = Symbol();
	let lastTrackedOrigin: unknown;
	let lastTrack: UndoStepTrack | null = null;
	let commitOrigin: unknown = UNSET;

	let changeVersion = 0;
	const changeListeners = newSet<(c: ChangeReport) => void>();
	const beforeRemoteListeners = newSet<() => void>();

	const onBeforeTx = (tr: { local?: boolean }) => {
		if (!tr.local) for (const fn of beforeRemoteListeners) fn();
	};
	ydoc.on('beforeTransaction', onBeforeTx as never);

	const prevKids = newMap<BlockId, readonly BlockId[]>();
	for (const [p, list] of runsView.view().kids) {
		if (p !== null && list.length) prevKids.set(p, toIds(list));
	}

	let inCommit = false;
	const view = () => (inCommit ? runsView.rawView() : runsView.view());
	const moveTo = (
		v: ReturnType<typeof modelView>,
		ids: readonly BlockId[],
		parent: BlockId | null,
		index: number
	) => moveBlocksTo(doc, v, ids, parent, index, 0, 0, null);
	const makeReport = (
		local: boolean,
		origin: unknown,
		dirty: Set<BlockId>,
		orderChanged: Set<BlockId | null>,
		removed: Set<BlockId>,
		dataChanged: boolean
	): ChangeReport => ({
		version: ++changeVersion,
		local,
		history: origin === um,
		origin: local && commitOrigin !== UNSET ? commitOrigin : origin,
		dirty,
		orderChanged,
		removed,
		dataChanged
	});
	const emitReport = (report: ChangeReport) => {
		for (const fn of changeListeners) fn(report);
	};
	const lenOf = (x: ModelView, id: BlockId) =>
		ownedLength(displayOf(id, x.blocks, x.own, undefined, true)!);
	const offReport = runsView.onReport((rep: IndexReport, origin: unknown, local: boolean) => {
		const v = view();
		const dirty = newSet<BlockId>([...rep.meta.keys(), ...rep.content.keys()]);
		const addTree = (b: {
			readonly id: BlockId;
			readonly children: readonly { readonly id: BlockId; readonly children: readonly unknown[] }[];
		}) => {
			dirty.add(b.id);
			for (const c of b.children) addTree(c as typeof b);
		};
		for (const b of rep.added.values()) addTree(b);

		const orderChanged = newSet<BlockId | null>(rep.order.keys());
		const removed = newSet<BlockId>();
		const expandRemoved = (id: BlockId) => {
			removed.add(id);
			for (const cid of prevKids.get(id) ?? []) if (!slotOf(v, cid)) expandRemoved(cid);
		};
		for (const id of rep.removed) expandRemoved(id);
		for (const [p, ids] of rep.order) {
			if (p === null) continue;
			if (ids.length) prevKids.set(p, ids);
			else prevKids.delete(p);
		}
		const report = makeReport(local, origin, dirty, orderChanged, removed, rep.data !== undefined);
		if (inCommitTx > 0 && local) ownReport ??= report;
		pendingReports.push([report, inCommitTx > 0 && inPreview && origin === PREVIEW_ORIGIN]);
		if (
			!inCommitTx &&
			!flushing &&
			!(ydoc as { _transactionCleanups?: unknown[] })._transactionCleanups?.length
		)
			flushReports();
	});

	const needStream = (id: BlockId, claim = false) => {
		const { own } = view();
		if (claim ? own.streamOf(id) !== undefined : (own.display(id) ?? []).length > 0) return;
		const { from, to } = ownText(doc, id);
		BA.retarget(doc, id, from, to);
	};

	// Freeze display ownership before marking the first ancestor. Deleting a
	// row can hide its spans and their claimed streams during the same commit.
	// Claimed source table cells keep their own slot alive (holding only their
	// visible text) when their home row survives, so a concurrent peer edit in
	// a surviving row/col is never lost.
	const collectRemoved = (
		v: ModelView,
		id: BlockId,
		out: Set<BlockId>,
		claimed: [BlockId, BlockId, BlockId][]
	) => {
		out.add(id);
		for (const did of v.displays(id)) {
			if (did === id) continue;
			const home = v.own.cell?.(did) ? v.blocks.get(did)?.home?.parent : null;
			if (home) claimed.push([id, did, home]);
			else out.add(did);
		}
		for (const kid of kidsIn(v, id)) collectRemoved(v, kid.id, out, claimed);
	};

	const applyData = (node: ReturnType<EngineDoc['get']>, data: Record<string, unknown>) => {
		const patches: DataPatch[] = entries(data).map(([key, value]) =>
			value === undefined ? { op: 'del', path: [key] } : { op: 'set', path: [key], value }
		);
		const writes = patchWrites(node, patches, doc.clientID, randOf(doc), []);
		if (writes?.length) writeData(node, writes);
	};

	const captureReport = (step: () => void): ChangeReport | null => {
		const prev = ownReport;
		ownReport = null;
		try {
			step();
			return ownReport;
		} finally {
			ownReport = prev;
		}
	};

	const flushReports = () => {
		if (inCommitTx || flushing || !pendingReports.length) return;
		flushing = true;
		try {
			while (pendingReports.length) {
				const [rep, own] = pendingReports.shift()!;
				if (own) {
					const ports = portsOf(backend),
						cb = ports.onWritten as ((ver: number) => void) | undefined;
					if (cb) (delete ports.onWritten, cb(rep.version));
				}
				emitReport(rep);
			}
		} finally {
			flushing = false;
		}
	};
	ydoc.on('afterAllTransactions', flushReports as never);
	const runHistory = (fn: () => unknown): ChangeReport | null => {
		lastTrack = null;
		let step: unknown;
		const rep = captureReport(() => {
			inCommitTx++;
			try {
				step = fn();
			} finally {
				inCommitTx--;
			}
			flushReports();
		});
		return rep ?? (step ? makeReport(true, um, newSet(), newSet(), newSet(), false) : null);
	};

	const commit = (
		ops: readonly Op[],
		origin: unknown = 'local',
		next?: (applied: readonly Op[]) => readonly Op[]
	): ChangeReport | null => {
		if (!ops.length || disposed) return null;
		const ports = portsOf(backend);
		const isUntracked = origin === um || UNTRACKED_ORIGIN.test(String(origin));
		const sealing = !isUntracked && !!ports.seal;
		const coalescing = !isUntracked
			? (ports.coalesce as (typeof um.undoStack)[number] | undefined)
			: undefined;
		if (sealing) delete ports.seal;
		if (coalescing) delete ports.coalesce;
		const isPreview = sealing || !!coalescing;
		const nextTrack = canCoalesce(lastTrack, ops);
		const hasSplit = ops.some((o) => o.op === 'split');
		if (!isUntracked && (isPreview || origin !== lastTrackedOrigin || nextTrack === null)) {
			um.stopCapturing();
		}
		if (!isUntracked) {
			lastTrackedOrigin = origin;
			lastTrack = isPreview ? null : (nextTrack ?? trackableStep(ops));
		}
		const yOrigin = isUntracked ? origin : isPreview ? PREVIEW_ORIGIN : 'local';
		const report = captureReport(() => {
			const prevOrigin = commitOrigin,
				prevInPreview = inPreview,
				prevTarget = previewTarget;
			commitOrigin = origin;
			inPreview = isPreview;
			previewTarget = isPreview ? (coalescing ?? null) : null;
			inCommitTx++;
			try {
				doc.transact(() => {
					if (coalescing) {
						um.undoStack.push(coalescing);
						um.lastChange = Date.now();
					}
					stampMeta(doc);
					const frame = runsView.track();
					const curHidden = runsView.dissolvedIds();
					const preHidden = curHidden.size ? newSet(curHidden) : null;
					const placeView = (v: ModelView, pass: number): ModelView => {
						if (pass > 0 || !preHidden) return v;
						const kids = {
							get(p: BlockId | null): readonly ChildSlot[] | undefined {
								const raw = v.kids.get(p);
								if (!raw || !raw.some((k) => preHidden.has(k.id))) return raw;
								const out: ChildSlot[] = [];
								const push = (list: readonly ChildSlot[]) => {
									for (const k of list)
										if (preHidden.has(k.id)) push(kidsIn(v, k.id));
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
								const v = view(),
									{ blocks, own } = v;
								switch (op.op) {
									case 'splice': {
										const { block, offset, ins, marks } = op;
										if (!slotOf(v, block)) break;
										const total = lenOf(v, block),
											off = clamp0(offset, total),
											del = clamp0(op.del, total - off),
											hasIns = ins !== undefined && ins !== '';
										if (del <= 0 && !hasIns) break;
										if (del > 0) deleteRange(doc, blocks, own, block, off, del);
										if (hasIns) {
											needStream(block);
											insertDisplay(
												doc,
												view(),
												block,
												off,
												isString(ins)
													? ins
													: buildInline({
															id: ins.id ?? nextId('a'),
															type: ins.type,
															data: ins.data ?? {}
														}),
												isString(ins) && marks ? normalizeMarksForCrdt(marks) : undefined
											);
										}
										break;
									}
									case 'format': {
										const { block, offset, marks } = op;
										if (!slotOf(v, block) || op.len <= 0) break;
										const total = lenOf(v, block),
											off = clamp0(offset, total),
											len = min(op.len, total - off);
										if (len > 0)
											formatRangeIn(
												doc,
												blocks,
												own,
												block,
												off,
												len,
												normalizeMarksForCrdt(marks)
											);
										break;
									}
									case 'insert': {
										const { parent, index, blocks: specs } = op;
										if (!specs.length || (parent !== null && !slotOf(v, parent))) break;
										insertSpecsAt(
											doc,
											placeView(v, pass),
											parent,
											index,
											specs.map((s) => toCrdtSpec(s)),
											null
										);
										break;
									}
									case 'remove': {
										const delKey = DEL_PREFIX + doc.clientID,
											live = [...newSet(op.ids.filter((id) => slotOf(v, id)))];
										if (!live.length) break;
										const markDeleted = (ids: Iterable<BlockId>) => {
											for (const did of ids) blockNodeOf(doc, did)?.setAttr(delKey, true);
										};
										if (!op.promote) {
											const all = newSet<BlockId>(),
												hold = newSet<BlockId>(),
												claimed: [BlockId, BlockId, BlockId][] = [];
											for (const id of live) collectRemoved(v, id, all, claimed);
											for (const [id, did, home] of claimed)
												all.has(home) ? all.add(did) : hold.add(id);
											for (const id of hold) {
												const v2 = view(),
													total = lenOf(v2, id);
												if (total > 0) deleteRange(doc, v2.blocks, v2.own, id, 0, total);
											}
											markDeleted(all);
											break;
										}
										const remSet = newSet(live);
										for (const id of live.sort((a, b) => depthIn(v, b) - depthIn(v, a))) {
											const v2 = view(),
												kids = toIds(kidsIn(v2, id)).filter((k) => !remSet.has(k)),
												pos = slotOf(v2, id);
											if (kids.length && pos)
												moveTo(v2, kids, pos.parent, afterBlock(v2, pos.parent, id));
											markDeleted(view().displays(id));
										}
										break;
									}
									case 'move': {
										const { parent, index } = op,
											ids = pruneMoveIds(
												op.ids.filter((id) => slotOf(v, id)),
												(id) => parentIn(v, id)
											);
										if (
											!ids.length ||
											(parent !== null && !slotOf(v, parent)) ||
											hasAncIn(v, parent, (c) => ids.includes(c))
										)
											break;
										const pv = placeView(v, pass),
											siblings = kidsIn(pv, parent),
											moving = newSet(ids),
											clamped = clamp0(index, siblings.length);
										let beforeMoving = 0;
										for (let i = 0; i < clamped; i++)
											if (moving.has(siblings[i]!.id)) beforeMoving++;
										moveTo(pv, ids, parent, clamped - beforeMoving);
										break;
									}
									case 'patch': {
										const { target, type, data } = op,
											node =
												target === null
													? doc.get(DOC_DATA_ROOT)
													: slotOf(v, target)
														? blockNodeOf(doc, target)
														: undefined;
										if (!node) break;
										if (target !== null && type !== undefined && type !== node.getAttr(TYPE))
											node.setAttr(TYPE, type);
										if (data) applyData(node, data);
										break;
									}
									case 'split': {
										const { block, offset, newId, type } = op;
										if (!slotOf(v, block)) break;
										needStream(block);
										const v2 = view(),
											parent = parentIn(v2, block);
										writeSplit(
											doc,
											block,
											offset,
											newId,
											{
												type:
													type ?? (blockNodeOf(doc, block)?.getAttr(TYPE) as string) ?? defaultType
											},
											parent,
											afterBlock(v2, parent, op.block),
											v2
										);
										break;
									}
									case 'merge': {
										if (
											!slotOf(v, op.from) ||
											!slotOf(v, op.into) ||
											op.from === op.into ||
											hasAncIn(v, parentIn(v, op.into), (c) => c === op.from)
										)
											break;
										needStream(op.into, true);
										const v2 = view();
										const kids = toIds(kidsIn(v2, op.from));
										if (kids.length) {
											moveTo(v2, kids, op.into, afterBlock(v2, op.into, op.from));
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
						if (coalescing) {
							dropUndo(coalescing);
							um.stopCapturing();
						}
					}
				}, yOrigin);
			} finally {
				inCommitTx--;
				commitOrigin = prevOrigin;
				inPreview = prevInPreview;
				previewTarget = prevTarget;
			}
			flushReports();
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
		const writer =
			hash32(`yjs-v14/${SCHEMA_NAME}@${SCHEMA_VERSION}:${JSON.stringify(initial)}`) >>> 6 || 1;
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
		if (!ids) childrenCache.set(list, (ids = toIds(list)));
		return ids;
	};

	const block = (id: BlockId): BlockRecord | undefined => {
		const v = view();
		const rec = v.blocks.get(id);
		const slot = slotOf(v, id);
		if (!rec || !slot) return undefined;
		return {
			id,
			type: runsView.displayType(id) ?? rec.type,
			parent: slot.parent,
			data: readData(rec.node) ?? {},
			runs: runsView.runs(id).map(fromCrdtRun)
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
		parentOf: (id) => parentIn(view(), id),
		positionOf: (id) => {
			const v = view();
			const s = slotOf(v, id);
			if (!s) return undefined;
			const index = kidsIn(v, s.parent).findIndex((k) => k.id === id);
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
			const runs = runsView.runs(p.block),
				target = Math.max(0, p.offset - 1),
				marksOf = (r?: CrdtRun): Marks => (r && r.kind !== 'inline' ? { ...r.marks } : {});
			let pos = 0;
			for (const r of runs) {
				pos += r.kind === 'inline' ? 1 : r.text.length;
				if (target < pos) return marksOf(r);
			}
			return marksOf(runs.at(-1));
		},
		toJSON: (): JsonDoc => {
			const data = backend.docData();
			return {
				...(hasKeys(data) ? { data } : {}),
				children: childrenOf(null).map((id) => blockToSpec(backend, id, true, false, true)!)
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
			const { block, offset } = p,
				{ blocks, own } = runsView.view();
			if (!blocks.has(block)) return null;
			const segs = displayOf(block, blocks, own, undefined, true)!,
				hit = locate(segs, clamp0(offset, ownedLength(segs)), 'left');
			return {
				b: hit ? hit.seg.t : block,
				a: hit ? textAnchorAt(hit.seg.text, hit.idx, -1) : { i: null, a: -1 }
			} satisfies DocAnchor;
		},
		resolveAnchor: (a: Anchor): Point | null => {
			const anchor = a as DocAnchor | null;
			if (!anchor) return null;
			const { b, a: ta } = anchor,
				v = view(),
				{ blocks, own } = v,
				text = blocks.get(b)?.content;
			if (text === undefined)
				return ta.i === null && own.display(b)?.length === 0 ? { block: b, offset: 0 } : null;
			const i = textResolveAnchor(doc, text, ta);
			if (i === null) return null;
			const s = own.streamAt(b, i),
				owner = s === undefined ? DEAD : own.ownerOf(s.block);
			if (!isString(owner) || !slotOf(v, owner)) return null;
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
			ydoc.off('afterTransaction', onAfterTx as never);
			ydoc.off('afterAllTransactions', flushReports as never);
			activePreviewStep = null;
			claimSteps.clear();
			changeListeners.clear();
			beforeRemoteListeners.clear();
			if (ownsDoc) ydoc.destroy();
		}
	};

	const syncClaims = (
		step: (typeof um.undoStack)[number],
		other: (typeof um.undoStack)[number][],
		redo: (typeof um.undoStack)[number][],
		confirm: boolean | 'discard' = false
	) => {
		const finalIns = activePreviewStep === step ? lastPreviewInserts : null;
		if (activePreviewStep === step) activePreviewStep = lastPreviewInserts = null;
		if (confirm === 'discard') return void claimSteps.delete(step);
		if (!confirm) claimSteps.delete(step);
		const revoked = newSet<BlockId>(),
			dropIds = ops.idSet(),
			dropM = newMap<string, BlockId>(),
			live = newMap<string, { m: BlockId; stamp: { c: number; k: number } }>(),
			walkBoth = (
				e: (typeof um.undoStack)[number],
				fn: (client: number, clock: number, m: BlockId) => void
			) => {
				walkClaims(e.deletes, fn);
				walkClaims(e.inserts, fn);
			},
			addLineage = (client: number, clock: number, m: BlockId) => {
				for (let c = client, k = clock; ; ) {
					if (!dropIds.has(c, k)) dropIds.add(c, k, 1);
					if (m) dropM.set(`${c}:${k}`, m);
					const st = structFor(c, k);
					if (!st) break;
					if (!st.deleted) live.set(`${c}:${k}`, { m, stamp: { c, k } });
					if (!st.redone) break;
					k += st.redone.clock - st.id.clock;
					c = st.redone.client;
				}
			},
			noteOrig = (c: number, k: number, m: BlockId) => {
				revoked.add(m);
				addLineage(c, k, m);
			};
		for (const [c, k, m] of (step.meta.get('claims') as [number, number, BlockId][] | undefined) ??
			[])
			noteOrig(c, k, m);
		walkClaims(step.inserts, (c, k, m) => !dropIds.has(c, k) && noteOrig(c, k, m));
		const held: number[] = [],
			holdSet = confirm && finalIns ? ops.diff(step.inserts, finalIns) : step.inserts;
		walkIdSet(Y, doc, holdSet, (st, from, to) => {
			if (
				st.deleted &&
				st.parentSub === null &&
				(st.parent as { name?: string } | undefined)?.name === CONTENT_NODE
			) {
				const content = (st as { content?: { str?: unknown; type?: { name?: string } } }).content;
				if (typeof content?.str === 'string' || content?.type?.name === INLINE_NODE)
					held.push(st.id.client, from, to - from);
			}
		});
		if (revoked.size) {
			const all = [...other, ...redo],
				touched = newSet<(typeof um.undoStack)[number]>();
			for (let changed = true; changed; ) {
				changed = false;
				for (const e of all) {
					let hit = false;
					walkBoth(e, (c, k) => {
						if (dropIds.has(c, k)) hit = true;
					});
					if (!hit) continue;
					touched.add(e);
					walkBoth(e, (c, k, m) => {
						if (!revoked.has(m) || dropIds.has(c, k)) return;
						addLineage(c, k, m);
						changed = true;
					});
				}
			}
			for (const e of touched) {
				e.deletes = ops.diff(e.deletes, dropIds);
				e.inserts = ops.diff(e.inserts, dropIds);
			}
		}
		const extraClaims: [number, number, BlockId][] = [],
			postHeld: number[] = [];
		walkIdSet(Y, doc, dropIds, (st, from, to) => {
			if (!confirm) {
				if (!st.deleted && step.inserts.has(st.id.client, from))
					postHeld.push(st.id.client, from, to - from);
				else held.push(st.id.client, from, to - from);
			} else if (st.deleted)
				for (let k = from; k < to; k++)
					extraClaims.push([st.id.client, k, dropM.get(`${st.id.client}:${k}`) ?? '']);
		});
		const toAct = [...live.values()].filter((x) => !step.inserts.has(x.stamp.c, x.stamp.k)),
			histTx = (fn: () => void) => doc.transact(fn, 'history'),
			hold = (ids: number[]) => doc.get(TEXT_DELETES_ROOT).hold(ids);
		if (confirm) {
			if (extraClaims.length) addStepClaims(step, extraClaims);
			if (toAct.length)
				addStepClaims(
					step,
					toAct.map((x) => [x.stamp.c, x.stamp.k, x.m] as [number, number, BlockId]),
					true
				);
			if (step.meta.get('claims')) claimSteps.add(step);
			if (held.length) histTx(() => hold(held));
		} else {
			if (toAct.length || held.length)
				histTx(() => {
					if (toAct.length) deleteClaims(doc, toAct);
					if (held.length) hold(held);
				});
			if (postHeld.length) return () => histTx(() => hold(postHeld));
		}
	};
	const bp = portsOf(backend);
	bp.draft = [
		um.undoStack,
		um.redoStack,
		um.limit,
		(steps: typeof um.redoStack) => releaseSteps(um, steps),
		syncClaims
	];
	bp.semantics = semCfg;
	return backend;
};
