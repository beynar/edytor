import { entries, isArr, isString, max, min, newMap, newSet } from '../utils/collections.js';
import { getOr } from '../utils.js';
import { cloneJsonSafe, isRecord, sanitizeWireString } from '../utils/json.js';
import {
	ACTOR_PREFIX,
	bindAttribution,
	CLIENT_PREFIX,
	profileOf,
	sanitizeProfile,
	type AttributionController
} from '../crdt/attribution/attribution.js';
import { keySegment, type DataPatch } from '../crdt/data.js';
import { effectOf } from '../crdt/doc/plan.js';
import { stamp as stampSchema } from '../crdt/doc/seed.js';
import {
	suggestionsOf,
	type DocSuggest,
	type SuggestedChange,
	type SuggestionRecord
} from '../crdt/doc/suggest.js';
import type { DocAnchor, Plan, PlanStep, Prepared } from '../crdt/doc/types.js';
import type { DocumentSemanticsConfig } from '../crdt/document.js';
import { bindEdytorDoc, type DocFacade } from '../crdt/edytor-doc.js';
import { Y } from '../crdt/engine.js';
import type { EngineDoc, EngineNode, YDoc } from '../crdt/engine-api.js';
import { keepingReplaced } from '../crdt/incarnations.js';
import { READ_ONLY_DENIAL } from '../crdt/protocols/auth.js';
import { Awareness } from '../crdt/protocols/awareness.js';
import { CLOSE, SyncRefusedError } from '../crdt/providers/room.js';
import {
	bindWebsocketProvider,
	type WebsocketPolyfill,
	type WebsocketProviderApi
} from '../crdt/providers/websocket.js';
import { ATTRIBUTION_ROOT, isNodeLike, SUGGEST_ROOT } from '../crdt/schema.js';
import { defaultSemantics, facadeConfigOf } from '../crdt/semantics.js';
import { asEngineDoc } from '../crdt/structs.js';
import {
	createCrdtBackend,
	normalizeMarksForCrdt,
	toCrdtSpec,
	type CrdtBackend
} from '../crdt/v9/backend.js';
import type { RoomAccess } from '../crdt/v9/sync.js';
import { blockToSpec, clamp0, hasKeys, nextId } from '../core/local.js';
import type { BlockId, BlockSpec, ContentRun, JsonDoc, Marks, Op } from '../core/types.js';

export type { RoomAccess, SuggestedChange, SuggestionRecord };

const FORMAT_ATTR_PREFIX = 'fmt/';
const FORMAT_SETTLED_PREFIX = 'fs/';
const MAX_BLOCK_DEPTH = 64;
const MAX_DATA_DEPTH = 16;

/** Plain JSON-serializable suggestion summary returned by {@link AgentPeer.listSuggestions}. */
export type AgentSuggestion = {
	readonly id: string;
	readonly by: string | undefined;
	readonly via: string | undefined;
	readonly label: string | undefined;
	readonly at: number;
};

/** Plain JSON-serializable pending change returned by {@link AgentPeer.pendingChanges}. */
export type AgentPendingChange = {
	readonly suggestion: string;
	readonly kind: SuggestedChange['kind'] | 'format';
	readonly block: BlockId;
	readonly offset: number;
	readonly length: number;
	readonly text: string;
	readonly marks?: Marks;
	readonly formatId?: string;
};

/** Stable identity of an autonomous agent peer writing or proposing edits. */
export type AgentActor = {
	readonly id: string;
	readonly name?: string;
	readonly color?: string;
};

/** Declarative document operation accepted by {@link AgentPeer.apply} and {@link AgentPeer.propose}. */
export type AgentOp =
	| {
			readonly op: 'insertText';
			readonly blockId: BlockId;
			readonly offset: number;
			readonly text: string;
			readonly marks?: Marks;
	  }
	| {
			readonly op: 'deleteText';
			readonly blockId: BlockId;
			readonly offset: number;
			readonly length: number;
	  }
	| {
			readonly op: 'replaceText';
			readonly blockId: BlockId;
			readonly offset: number;
			readonly length: number;
			readonly text: string;
			readonly marks?: Marks;
	  }
	| {
			readonly op: 'formatText';
			readonly blockId: BlockId;
			readonly offset: number;
			readonly length: number;
			readonly marks: Marks;
	  }
	| {
			readonly op: 'insertBlock';
			readonly parentId?: BlockId | null;
			readonly index: number;
			readonly block: BlockSpec;
	  }
	| {
			readonly op: 'deleteBlock';
			readonly blockId: BlockId;
	  }
	| {
			readonly op: 'setBlockType';
			readonly blockId: BlockId;
			readonly type: string;
			readonly data?: Record<string, unknown>;
	  }
	| {
			readonly op: 'updateBlockData';
			readonly blockId: BlockId;
			readonly data: Record<string, unknown>;
	  }
	| {
			readonly op: 'splitBlock';
			readonly blockId: BlockId;
			readonly offset: number;
			readonly newId?: BlockId;
	  }
	| {
			readonly op: 'mergeBlocks';
			readonly from: BlockId;
			readonly into: BlockId;
	  };

/** Optimistic concurrency assertion verifying a block's current plain text before mutating it. */
export type AgentExpect = {
	readonly blockId: BlockId;
	readonly text: string;
};

/** Failure reason returned by {@link AgentPeer.apply} and {@link AgentPeer.propose}. */
export type AgentFailureReason = 'stale' | 'readonly' | 'refused' | 'destroyed' | 'invalid-input';

/** Outcome of a direct write via {@link AgentPeer.apply}. */
export type AgentWriteResult =
	| { readonly ok: true; readonly changed: readonly BlockId[] }
	| {
			readonly ok: false;
			readonly reason: AgentFailureReason;
			readonly blockId?: BlockId;
			readonly error?: string;
	  };

/** Outcome of a tracked suggestion write via {@link AgentPeer.propose}. */
export type AgentProposeResult =
	| { readonly ok: true; readonly suggestionId: string; readonly changed: readonly BlockId[] }
	| {
			readonly ok: false;
			readonly reason: AgentFailureReason;
			readonly blockId?: BlockId;
			readonly error?: string;
	  };

/** Configuration for {@link createAgentPeer}. */
export type AgentPeerOptions = {
	/** Logical room / document identifier. */
	readonly room: string;
	/** WebSocket server base URL; omit to run headless against a local or passed `ydoc`. */
	readonly url?: string;
	/** Optional external `YDoc` to attach to when `url` is omitted (not destroyed by the peer). */
	readonly ydoc?: YDoc;
	/** Auth token string or async refresher called before dialing and on `4401` expiry. */
	readonly token?: string | (() => string | Promise<string>);
	/** Attribution identity for writes and tracked suggestions produced by this peer. */
	readonly actor: AgentActor;
	/** Extra query parameters sent on every WebSocket dial (merged with `token`). */
	readonly params?: Record<string, string>;
	/** Optional WebSocket constructor override (e.g. for Workers or Node test harnesses). */
	readonly WebSocketPolyfill?: WebsocketPolyfill;
	/** Block structural roles and mark edges (defaults to `defaultSemantics`). */
	readonly semantics?: DocumentSemanticsConfig;
	/** Milliseconds a WebSocket dial may take before timing out. */
	readonly connectTimeout?: number;
	/** Initial access level before the room grants one (defaults to `'read'` when `url` is set, `'write'` offline). */
	readonly initialAccess?: RoomAccess;
	/** Called whenever the room's granted access level changes. */
	readonly onAccess?: (access: RoomAccess) => void;
	/** Called after a `4410` room re-seed recreates the local session and starts reconnecting. */
	readonly onReseed?: () => void;
	/** Called on a terminal server refusal (any refusal code other than `4410`) or permission denial. */
	readonly onRefused?: (refusal: { code: number; reason: string }) => void;
	/** Called whenever the underlying CRDT document updates (locally or remotely). */
	readonly onUpdate?: () => void;
};

/** Headless CRDT peer for AI agents operating in Cloudflare Workers, Node 22+, or browsers. */
export type AgentPeer = {
	/** Resolves once initial sync completes (immediately when no `url` is configured). */
	readonly ready: Promise<void>;
	/** Current effective room access level (`'write' | 'suggest' | 'comment' | 'read'`). */
	readonly access: RoomAccess;
	/** Whether the WebSocket transport is currently open. */
	readonly connected: boolean;
	/** Current active `YDoc` (replaced with a fresh instance after a `4410` room re-seed). */
	readonly ydoc: YDoc;
	/** Read the full document as canonical `JsonDoc`. */
	read(): JsonDoc;
	/** Read a single block (with its runs and subtree) by ID, or `null` if absent. */
	readBlock(blockId: BlockId): BlockSpec | null;
	/** Apply operations atomically to the document (requires `'write'` access). */
	apply(
		ops: readonly AgentOp[],
		opts?: { expect?: AgentExpect | readonly AgentExpect[] }
	): AgentWriteResult;
	/** Propose operations as a tracked CRDT suggestion attributed with `via: 'ai'`. */
	propose(
		ops: readonly AgentOp[],
		opts?: {
			suggestionId?: string;
			label?: string;
			expect?: AgentExpect | readonly AgentExpect[];
		}
	): AgentProposeResult;
	/** List all suggestion records stored in the document as plain JSON-serializable objects, oldest first. */
	listSuggestions(): readonly AgentSuggestion[];
	/** List all pending CRDT suggestion changes (including format proposals) in document order. */
	pendingChanges(): readonly AgentPendingChange[];
	/** Wait until all local updates have been acknowledged as persisted by the room. */
	waitForSaved(timeoutMs?: number): Promise<void>;
	/** Update the auth token string or async refresher for subsequent dials/reconnects. */
	setToken(token?: string | (() => string | Promise<string>)): void;
	/** Subscribe to CRDT document updates; returns an unsubscribe function. */
	onUpdate(fn: () => void): () => void;
	/** Tear down transport, observers, and owned document state. */
	destroy(): void;
};

/** Framework-agnostic, JSON Schema tool descriptor returned by {@link agentTools}. */
export type AgentToolDefinition = {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	execute(input: unknown): Promise<unknown> | unknown;
};

type Span = [start: number, len: number];

type PeerSession = {
	readonly ydoc: YDoc;
	readonly ownsDoc: boolean;
	readonly doc: EngineDoc;
	readonly backend: CrdtBackend;
	readonly facade: DocFacade;
	readonly suggest: DocSuggest;
	readonly attribution: AttributionController;
	readonly awareness: Awareness | null;
	readonly provider: WebsocketProviderApi | null;
	reseeding: boolean;
	refusedHandled: boolean;
	destroy: () => void;
};

type SavedWaiter = {
	resolve: () => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
};

type ProposeCtx = {
	readonly doc: EngineDoc;
	readonly facade: DocFacade;
	readonly suggest: DocSuggest;
	readonly access: RoomAccess;
};

const isNonEmptyString = (v: unknown): v is string => isString(v) && v.length > 0;

const isNonNegInt = (v: unknown): v is number =>
	typeof v === 'number' && Number.isInteger(v) && v >= 0;

const isSurrogateSplit = (text: string, offset: number): boolean =>
	text.codePointAt(offset - 1)! > 65535;

const toErr = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const validateData = (v: unknown, depth = 0): string | null => {
	if (depth > MAX_DATA_DEPTH) return 'Block data exceeds max nesting depth';
	if (v !== null && typeof v === 'object') {
		for (const val of isArr(v) ? v : Object.values(v)) {
			const err = validateData(val, depth + 1);
			if (err) return err;
		}
	}
	return null;
};

const isAtomRun = (r: ContentRun): r is Extract<ContentRun, { atom: true }> =>
	(r as { atom?: unknown }).atom === true;

const toDataPatches = (data: Record<string, unknown>): DataPatch[] =>
	entries(data).map(([k, v]) =>
		v === undefined ? { path: [keySegment(k)] } : { path: [keySegment(k)], value: v }
	);

const ensureWriterBound = (doc: EngineDoc, writer: number, actor: AgentActor): void => {
	const attr = doc.get(ATTRIBUTION_ROOT);
	if (attr.getAttr(CLIENT_PREFIX + writer) !== undefined) return;
	attr.setAttr(CLIENT_PREFIX + writer, actor.id);
	const next = profileOf(actor);
	const stored = sanitizeProfile(attr.getAttr(ACTOR_PREFIX + actor.id));
	if (stored.name !== next.name || stored.color !== next.color) {
		attr.setAttr(ACTOR_PREFIX + actor.id, next);
	}
};

const runAsWriter = <R>(
	facade: DocFacade,
	doc: EngineDoc,
	writer: number,
	fn: (tr: unknown) => R
): R =>
	facade.transact(() =>
		doc.transact((tr: unknown) => {
			const local = doc.clientID;
			if (writer !== local) (tr as { writer?: number }).writer = writer;
			doc.clientID = writer;
			try {
				return fn(tr);
			} finally {
				doc.clientID = local;
			}
		})
	);

const assignSpecIds = (spec: BlockSpec, created?: Set<BlockId>): BlockSpec => {
	const id = spec.id ?? nextId('b');
	created?.add(id);
	return {
		...spec,
		id,
		...(spec.runs?.length && {
			runs: spec.runs.map((r) => (isAtomRun(r) ? r : { ...r, text: sanitizeWireString(r.text) }))
		}),
		...(spec.children?.length && { children: spec.children.map((c) => assignSpecIds(c, created)) })
	};
};

const specPlainText = (spec: BlockSpec): string => {
	let out = '';
	for (const r of spec.runs ?? []) out += isAtomRun(r) ? '\uFFFC' : r.text;
	return out;
};

const displayTextOf = (facade: DocFacade, blk: BlockId): string => {
	let out = '';
	for (const r of facade.runs(blk)) out += r.kind === 'inline' ? '\uFFFC' : r.text;
	return out;
};

const mergeSpans = (raw: Span[]): Span[] => {
	raw.sort((x, y) => x[0] - y[0]);
	const out: Span[] = [];
	for (const [st, ln] of raw) {
		if (ln <= 0) continue;
		const prev = out.at(-1);
		if (prev && prev[0] + prev[1] >= st) prev[1] = max(prev[0] + prev[1], st + ln) - prev[0];
		else out.push([st, ln]);
	}
	return out;
};

const ownPendingDeleteSpans = (suggest: DocSuggest): Map<BlockId, Span[]> => {
	const map = newMap<BlockId, Span[]>();
	if (!suggest.writers.size) return map;
	const ownIds = newSet(
		suggest
			.records()
			.filter((r) => suggest.writers.has(r.writer))
			.map((r) => r.id)
	);
	if (!ownIds.size) return map;
	for (const ch of suggest.changes()) {
		if (ch.kind === 'delete' && ownIds.has(ch.suggestion) && ch.length > 0)
			getOr(map, ch.block, () => []).push([ch.offset, ch.length]);
	}
	for (const [blk, raw] of map) map.set(blk, mergeSpans(raw));
	return map;
};

const stripSpansFromText = (text: string, spans: readonly Span[], base = 0): string => {
	if (!spans.length || !text) return text;
	let out = '',
		cur = 0;
	const end = text.length;
	for (const [s0, ln] of spans) {
		const st = s0 - base;
		if (st >= end) break;
		if (st + ln <= cur) continue;
		if (st > cur) out += text.slice(cur, st);
		cur = min(end, st + ln);
	}
	return cur < end ? out + text.slice(cur) : out;
};

const stripSpansFromRuns = (runs: readonly ContentRun[], spans: readonly Span[]): ContentRun[] => {
	if (!spans.length || !runs.length) return [...runs];
	const out: ContentRun[] = [];
	let pos = 0;
	for (const run of runs) {
		if (isAtomRun(run)) {
			if (stripSpansFromText('x', spans, pos)) out.push(run);
			pos++;
			continue;
		}
		const kept = stripSpansFromText(run.text, spans, pos);
		if (kept) {
			const prev = out.at(-1);
			if (prev && !isAtomRun(prev) && !prev.marks && !run.marks)
				out[out.length - 1] = { text: prev.text + kept };
			else out.push(run.marks ? { text: kept, marks: run.marks } : { text: kept });
		}
		pos += run.text.length;
	}
	return out;
};

const stripSpansFromBlock = (
	spec: BlockSpec,
	spansByBlock: ReadonlyMap<BlockId, readonly Span[]>
): BlockSpec => {
	const spans = spec.id ? spansByBlock.get(spec.id) : undefined;
	const runs =
		spans?.length && spec.runs?.length ? stripSpansFromRuns(spec.runs, spans) : spec.runs;
	const children = spec.children?.length
		? spec.children.map((c) => stripSpansFromBlock(c, spansByBlock))
		: spec.children;
	if (runs === spec.runs && (!children || children.every((c, i) => c === spec.children![i])))
		return spec;
	const out: { runs?: readonly ContentRun[]; children?: readonly BlockSpec[] } & Omit<
		BlockSpec,
		'runs' | 'children'
	> = { ...spec };
	if (runs?.length) out.runs = runs;
	else delete out.runs;
	if (children?.length) out.children = children;
	else delete out.children;
	return out;
};

const isFormatEntry = (
	v: unknown
): v is { readonly s: DocAnchor; readonly e: DocAnchor; readonly m: Record<string, unknown> } =>
	isRecord(v) && isRecord(v.s) && isRecord(v.e) && isRecord(v.m) && hasKeys(v.m);

const fail = (
	reason: AgentFailureReason,
	error: string,
	blockId?: BlockId
): {
	readonly ok: false;
	readonly reason: AgentFailureReason;
	readonly blockId?: BlockId;
	readonly error: string;
} => ({
	ok: false,
	reason,
	...(blockId && { blockId }),
	error
});

const opt =
	(fn: (v: unknown, n: string) => string | null) =>
	(v: unknown, n: string): string | null =>
		v === undefined ? null : fn(v, n);
const req = (ok: boolean, n: string, what: string): string | null =>
	ok ? null : `${n} must be ${what}`;
const reqStr = (v: unknown, n: string): string | null =>
	req(isNonEmptyString(v), n, 'a non-empty string');
const optStr = opt(reqStr);
const reqText = (v: unknown, n: string): string | null => req(isString(v), n, 'a string');
const optText = opt(reqText);
const reqInt = (v: unknown, n: string): string | null =>
	req(isNonNegInt(v), n, 'a non-negative integer');
const reqRec = (v: unknown, n: string): string | null =>
	isRecord(v) ? validateData(v) : `${n} must be a plain object`;
const optRec = opt(reqRec);
const missingBlock = (id: BlockId) => fail('refused', `Block "${id}" not found`, id);
const existsBlock = (id: BlockId) => fail('refused', `Block "${id}" already exists`, id);

const validateBlockSpec = (raw: unknown, depth = 0): string | null => {
	if (depth > MAX_BLOCK_DEPTH) return 'Block nesting exceeds maximum depth';
	if (!isRecord(raw)) return 'Block spec must be an object';
	const err =
		reqStr(raw.type, 'Block type') ?? optStr(raw.id, 'Block id') ?? optRec(raw.data, 'Block data');
	if (err) return err;
	if (raw.runs !== undefined) {
		if (!isArr(raw.runs)) return 'Block runs must be an array';
		for (let i = 0; i < raw.runs.length; i++) {
			const r = raw.runs[i],
				rp = `run[${i}]`;
			if (!isRecord(r)) return `${rp} must be an object`;
			const re =
				'atom' in r
					? ((r.atom !== true ? `${rp}.atom must be true` : null) ??
						reqStr(r.type, `${rp}.type`) ??
						optText(r.id, `${rp}.id`) ??
						optRec(r.data, `${rp}.data`))
					: (reqText(r.text, `${rp}.text`) ?? optRec(r.marks, `${rp}.marks`));
			if (re) return re;
		}
	}
	if (raw.children !== undefined) {
		if (!isArr(raw.children)) return 'Block children must be an array';
		for (const c of raw.children) {
			const ce = validateBlockSpec(c, depth + 1);
			if (ce) return ce;
		}
	}
	return null;
};

const validateExpectInput = (raw: unknown): readonly AgentExpect[] | string => {
	if (raw === undefined) return [];
	const items = isArr(raw) ? raw : [raw];
	const list: AgentExpect[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i],
			ep = `expect[${i}]`;
		if (!isRecord(item)) return `${ep} must be an object`;
		const err = reqStr(item.blockId, `${ep}.blockId`) ?? reqText(item.text, `${ep}.text`);
		if (err) return err;
		list.push({ blockId: item.blockId as BlockId, text: item.text as string });
	}
	return list;
};

const validateProposeOpts = (o?: { suggestionId?: unknown; label?: unknown }): string | null =>
	optStr(o?.suggestionId, 'suggestionId') ?? optText(o?.label, 'label');

// Shared declarative field specs for both runtime validation (`validateOp`) and JSON Schema (`AGENT_OP_SCHEMA`).
// Kind codes: s=req non-empty string, o=opt non-empty string, p=opt/null non-empty string,
// i=req non-neg int, t=req string, R=req record, O=opt record, b=req BlockSpec.
const OP_SPECS: Record<string, string> = {
	insertText: 's:blockId,i:offset,t:text,O:marks',
	deleteText: 's:blockId,i:offset,i:length',
	replaceText: 's:blockId,i:offset,i:length,t:text,O:marks',
	formatText: 's:blockId,i:offset,i:length,R:marks',
	insertBlock: 'p:parentId,i:index,b:block',
	deleteBlock: 's:blockId',
	setBlockType: 's:blockId,s:type,O:data',
	updateBlockData: 's:blockId,R:data',
	splitBlock: 's:blockId,i:offset,o:newId',
	mergeBlocks: 's:from,s:into'
};

const FIELD_VALIDATORS: Record<string, (v: unknown, n: string) => string | null> = {
	s: reqStr,
	o: optStr,
	p: (v, n) => (v === null ? null : optStr(v, n)),
	i: reqInt,
	t: reqText,
	R: reqRec,
	O: optRec,
	b: (v) => validateBlockSpec(v)
};

const validateOp = (raw: unknown, idx: number): string | null => {
	const p = `ops[${idx}]`;
	if (!isRecord(raw)) return `${p} must be an object`;
	if (!isNonEmptyString(raw.op)) return `${p}.op must be a non-empty string`;
	const spec = Object.hasOwn(OP_SPECS, raw.op) ? OP_SPECS[raw.op] : undefined;
	if (!spec) return `${p}: unsupported op "${raw.op}"`;
	for (const part of spec.split(',')) {
		const [kind, field] = part.split(':') as [string, string];
		const err = FIELD_VALIDATORS[kind]!(raw[field], `${p}.${field}`);
		if (err) return err;
	}
	return null;
};

const validateOps = (raw: unknown): string | null => {
	if (!isArr(raw)) return 'ops must be an array';
	for (let i = 0; i < raw.length; i++) {
		const err = validateOp(raw[i], i);
		if (err) return err;
	}
	return null;
};

const collectSpecIds = (spec: BlockSpec, out: Set<BlockId>): BlockId | null => {
	if (spec.id) {
		if (out.has(spec.id)) return spec.id;
		out.add(spec.id);
	}
	for (const c of spec.children ?? []) {
		const dup = collectSpecIds(c, out);
		if (dup !== null) return dup;
	}
	return null;
};

const checkNewSpecIds = (
	spec: BlockSpec,
	exists: (id: BlockId) => boolean
): ReturnType<typeof fail> | null => {
	const ids = newSet<BlockId>();
	const dup = collectSpecIds(spec, ids);
	if (dup !== null) return fail('invalid-input', `Duplicate block id "${dup}"`, dup);
	for (const bid of ids) if (exists(bid)) return existsBlock(bid);
	return null;
};

/**
 * Create a headless CRDT peer for an AI agent.
 *
 * Attaches both a `CrdtBackend` (for reads and direct atomic writes) and an `EdytorDoc` facade
 * with shared suggestions (`via: 'ai'`) onto one `YDoc`, optionally syncing over a WebSocket
 * room with `disableBc: true`, automatic `4401` token refresh, and `4410` room re-seed recovery.
 */
export const createAgentPeer = (options: AgentPeerOptions): AgentPeer => {
	if (!options || !isNonEmptyString(options.room)) {
		throw new TypeError('[edytor/ai/agent] "room" must be a non-empty string');
	}
	if (!options.actor || !isNonEmptyString(options.actor.id)) {
		throw new TypeError('[edytor/ai/agent] "actor.id" must be a non-empty string');
	}

	const actor: AgentActor = {
		id: options.actor.id,
		...(options.actor.name !== undefined && { name: options.actor.name }),
		...(options.actor.color !== undefined && { color: options.actor.color })
	};
	const actorMeta: AgentActor = {
		id: actor.id,
		...(actor.name && { name: actor.name }),
		...(actor.color && { color: actor.color })
	};
	const semantics = options.semantics ?? defaultSemantics;
	const semCfg = facadeConfigOf(semantics);
	const edytorDoc = bindEdytorDoc(Y);
	const attributionBinding = bindAttribution(Y);
	const wsBinding = options.url ? bindWebsocketProvider(Y) : null;

	let destroyed = false;
	let synced = !options.url;
	let terminalRefusal: string | null = null;
	let access: RoomAccess = options.initialAccess ?? (options.url ? 'read' : 'write');
	let tokenSource = options.token;
	let latestToken = isString(options.token) ? options.token : undefined;
	const ownSuggestions = newSet<string>();
	const invalidatedSuggestions = newSet<string>();

	const tableCellTypes = newSet<string>();
	for (const k of semCfg.kinds()) {
		if (semCfg.roleOf(k)?.table) {
			const row = semCfg.defaultChildOf(k);
			const cell = row ? semCfg.defaultChildOf(row) : undefined;
			if (cell) tableCellTypes.add(cell);
		}
	}
	const isVoidType = (type: string | undefined): boolean =>
		type !== undefined && semCfg.roleOf(type)?.void === true;
	const canHoldText = (type: string | undefined): boolean =>
		type !== undefined && semCfg.rendersContent(type);
	const canSplitType = (type: string | undefined): boolean =>
		canHoldText(type) && !isVoidType(type) && !tableCellTypes.has(type!);

	const updateListeners = newSet<() => void>();
	if (options.onUpdate) updateListeners.add(options.onUpdate);
	const emitUpdate = () => {
		if (destroyed) return;
		for (const fn of [...updateListeners]) {
			try {
				fn();
			} catch {
				// Isolate listener errors so other subscribers and CRDT sync proceed.
			}
		}
	};

	const savedWaiters = newSet<SavedWaiter>();
	const settleSavedWaiters = (err?: Error) => {
		for (const w of [...savedWaiters]) {
			savedWaiters.delete(w);
			if (w.timer !== undefined) clearTimeout(w.timer);
			if (err) w.reject(err);
			else w.resolve();
		}
	};

	const setAccess = (next: RoomAccess) => {
		if (destroyed || next === access) return;
		access = next;
		if (next === 'read' || next === 'comment') {
			settleSavedWaiters(new Error(`Access downgraded to "${next}"`));
		}
		options.onAccess?.(next);
	};

	let readySettled = false;
	let resolveReady!: () => void;
	let rejectReady!: (err: Error) => void;
	const ready = new Promise<void>((res, rej) => {
		resolveReady = res;
		rejectReady = rej;
	});
	ready.catch(() => {});

	const settleReady = (err?: unknown) => {
		if (readySettled) return;
		readySettled = true;
		if (err !== undefined) rejectReady(toErr(err));
		else resolveReady();
	};

	const failTerminal = (err: Error, reason: string, refusal?: { code: number; reason: string }) => {
		synced = false;
		terminalRefusal = reason;
		settleReady(err);
		settleSavedWaiters(err);
		if (refusal) options.onRefused?.(refusal);
	};

	const applyTokenToProvider = (provider: WebsocketProviderApi | null, t?: string) => {
		latestToken = t || undefined;
		if (!provider || provider._destroyed) return;
		if (t) provider.params.token = t;
		else delete provider.params.token;
	};

	const resolveTokenAsync = (
		fn: () => string | Promise<string>,
		onVal: (t?: string) => void,
		onErr?: (err: unknown) => void
	) => {
		void Promise.resolve()
			.then(() => fn())
			.then(
				(t) => {
					if (!destroyed) onVal(isString(t) ? t : undefined);
				},
				(err) => {
					if (!destroyed) onErr?.(err);
				}
			);
	};

	const handleTokenFailure = (sess: PeerSession, err: unknown) => {
		if (session !== sess || destroyed) return;
		const error = toErr(err);
		const reason = error.message || 'Token refresh failed';
		sess.provider?.disconnect();
		failTerminal(error, reason, { code: 4401, reason });
	};

	const attachFacade = (doc: EngineDoc) => {
		const facade = edytorDoc.create(doc, { ...semCfg, actor: () => actorMeta });
		const suggest = suggestionsOf(facade);
		const attribution = attributionBinding.attach(doc, { actor: actorMeta });
		return {
			facade,
			suggest,
			attribution,
			dispose: () => {
				attribution.destroy();
				suggest.dispose();
				facade.dispose();
			}
		};
	};

	const createSession = (initialYdoc?: YDoc): PeerSession => {
		const ownsDoc = !initialYdoc;
		const ydoc: YDoc = keepingReplaced(initialYdoc ?? new Y.Doc());
		const doc = asEngineDoc(ydoc);
		const backend = createCrdtBackend({ ydoc, semantics });
		const { facade, suggest, attribution, dispose } = attachFacade(doc);

		const onDocUpdate = () => emitUpdate();
		ydoc.on('update', onDocUpdate);

		let awareness: Awareness | null = null;
		let provider: WebsocketProviderApi | null = null;

		const sess: PeerSession = {
			ydoc,
			ownsDoc,
			doc,
			backend,
			facade,
			suggest,
			attribution,
			awareness: null,
			provider: null,
			reseeding: false,
			refusedHandled: false,
			destroy: () => {
				provider?.destroy();
				awareness?.destroy();
				ydoc.off('update', onDocUpdate);
				dispose();
				backend.destroy();
				if (ownsDoc) ydoc.destroy();
			}
		};

		if (options.url && wsBinding) {
			awareness = new Awareness(ydoc);
			awareness.setLocalStateField('actor', actorMeta);
			if (actor.name || actor.color) {
				awareness.setLocalStateField('user', {
					name: actor.name ?? actor.id,
					...(actor.color && { color: actor.color })
				});
			}

			const params: Record<string, string> = {
				...options.params,
				...(latestToken && { token: latestToken })
			};
			provider = new wsBinding.WebsocketProvider(options.url, options.room, ydoc, {
				awareness,
				...(hasKeys(params) && { params }),
				...(options.WebSocketPolyfill && { WebSocketPolyfill: options.WebSocketPolyfill }),
				...(options.connectTimeout !== undefined && { connectTimeout: options.connectTimeout }),
				disableBc: true,
				connect: false
			});

			(sess as { awareness: Awareness | null }).awareness = awareness;
			(sess as { provider: WebsocketProviderApi | null }).provider = provider;

			const on: WebsocketProviderApi['on'] = ((ev: string, fn: (...a: unknown[]) => void) =>
				(provider!.on as (e: string, cb: (...a: unknown[]) => void) => void)(ev, (...a) => {
					if (session === sess && !destroyed) fn(...a);
				})) as WebsocketProviderApi['on'];

			on('access', setAccess);
			on('permission-denied', (reason) => {
				if (reason === READ_ONLY_DENIAL) setAccess('read');
				settleSavedWaiters(new Error(`Permission denied: ${reason}`));
				options.onRefused?.({ code: 4403, reason });
			});
			on('synced', (ok) => {
				if (!ok) return;
				synced = true;
				settleReady();
				if (provider!.saved) settleSavedWaiters();
			});
			on('saved', (state) => {
				if (state.saved || state.unsaved === 0) settleSavedWaiters();
			});
			on('message-error', (error) => settleSavedWaiters(toErr(error)));
			on('expired', () => {
				if (typeof tokenSource !== 'function') return;
				resolveTokenAsync(
					tokenSource,
					(t) => {
						if (session === sess) applyTokenToProvider(provider, t);
					},
					(err) => handleTokenFailure(sess, err)
				);
			});
			on('refused', (refusal) => {
				if (refusal.code === CLOSE.reseeded) {
					sess.reseeding = true;
					synced = false;
					for (const id of ownSuggestions) invalidatedSuggestions.add(id);
					ownSuggestions.clear();
					const next = createSession();
					session = next;
					sess.destroy();
					dialSession(next);
					options.onReseed?.();
					return;
				}
				sess.refusedHandled = true;
				failTerminal(refusal, refusal.reason || `Refused (${refusal.code})`, {
					code: refusal.code,
					reason: refusal.reason
				});
			});
			on('failed', (error) => {
				if (sess.reseeding || sess.refusedHandled) return;
				const err = toErr(error);
				failTerminal(
					err,
					err.message || 'Sync failed',
					error instanceof SyncRefusedError ? { code: error.code, reason: error.reason } : undefined
				);
			});
		}

		return sess;
	};

	const dialSession = (sess: PeerSession) => {
		const provider = sess.provider;
		if (!provider || destroyed) return;
		if (typeof tokenSource === 'function') {
			resolveTokenAsync(
				tokenSource,
				(t) => {
					if (session !== sess || destroyed || provider._destroyed) return;
					applyTokenToProvider(provider, t);
					provider.connect();
				},
				(err) => handleTokenFailure(sess, err)
			);
		} else {
			applyTokenToProvider(provider, latestToken);
			provider.connect();
		}
	};

	let session = createSession(options.ydoc);
	if (options.url) dialSession(session);
	else settleReady();

	const checkExpects = (expects: readonly AgentExpect[]): ReturnType<typeof fail> | null => {
		if (!expects.length) return null;
		const spansByBlock = ownPendingDeleteSpans(session.suggest);
		for (const { blockId, text } of expects) {
			if (!session.backend.block(blockId))
				return fail('stale', `Expected block "${blockId}" no longer exists`, blockId);
			if (
				stripSpansFromText(session.backend.textOf(blockId), spansByBlock.get(blockId) ?? []) !==
				text
			)
				return fail('stale', `Expected text mismatch on block "${blockId}"`, blockId);
		}
		return null;
	};

	const checkGate = (writeOnly: boolean): ReturnType<typeof fail> | null => {
		if (destroyed) return fail('destroyed', 'Agent peer is destroyed');
		if (terminalRefusal !== null) return fail('refused', terminalRefusal);
		if (options.url && !synced) return fail('readonly', 'Agent peer is not synced with room yet');
		if (writeOnly ? access !== 'write' : access !== 'write' && access !== 'suggest') {
			return fail(
				'readonly',
				writeOnly
					? `Direct write requires "write" access (current: "${access}")`
					: `Proposing requires "write" or "suggest" access (current: "${access}")`
			);
		}
		return null;
	};

	const checkInputs = (
		ops: readonly AgentOp[],
		expect?: AgentExpect | readonly AgentExpect[]
	): ReturnType<typeof fail> | null => {
		const opsErr = validateOps(ops);
		if (opsErr) return fail('invalid-input', opsErr);
		const exp = validateExpectInput(expect);
		return isString(exp) ? fail('invalid-input', exp) : checkExpects(exp);
	};

	const checkTextRange = (
		blk: BlockId,
		type: string | undefined,
		text: string,
		logicalLen: number,
		off: number,
		len: number,
		a: number,
		b: number
	): ReturnType<typeof fail> | null =>
		!canHoldText(type)
			? fail('refused', `Block "${blk}" does not accept text operations`, blk)
			: off > logicalLen || off + len > logicalLen
				? fail('invalid-input', `Offset out of range (length ${logicalLen})`, blk)
				: isSurrogateSplit(text, a) || (b !== a && isSurrogateSplit(text, b))
					? fail('invalid-input', 'Offset splits a UTF-16 surrogate pair', blk)
					: null;

	const checkInsertParent = (
		parent: BlockId | null,
		alive: (id: BlockId) => boolean,
		isVoid: (id: BlockId) => boolean
	): ReturnType<typeof fail> | null =>
		parent === null
			? null
			: !alive(parent)
				? fail('refused', `Parent "${parent}" not found`, parent)
				: isVoid(parent)
					? fail('refused', `Cannot insert under void block "${parent}"`, parent)
					: null;

	const makeSpanTracker = (keptSpans: Map<BlockId, Span[]>) => {
		const setSpans = (b: BlockId, raw: Span[]): void => {
			const out = mergeSpans(raw);
			if (out.length) keptSpans.set(b, out);
			else keptSpans.delete(b);
		};
		const toDisplay = (b: BlockId, off: number, end = false): number => {
			let d = off;
			for (const [st, ln] of keptSpans.get(b) ?? []) {
				if (end ? d > st : d >= st) d += ln;
				else break;
			}
			return d;
		};
		const keptLenOf = (b: BlockId): number => {
			let n = 0;
			for (const [, ln] of keptSpans.get(b) ?? []) n += ln;
			return n;
		};
		const updateKept = (
			b: BlockId,
			dOff: number,
			del: number,
			actDel: number,
			kept: number,
			ins: number
		): void => {
			const spans = keptSpans.get(b);
			if (!spans?.length && kept <= 0) return;
			const delEnd = dOff + del,
				delta = ins - actDel,
				next: Span[] = [];
			for (const s of spans ?? []) {
				const [st, ln] = s,
					sEnd = st + ln;
				if (sEnd <= dOff) next.push(s);
				else if (st >= delEnd) next.push([st + delta, ln]);
				else {
					if (st < dOff) next.push([st, dOff - st]);
					if (sEnd > delEnd) next.push([delEnd + delta, sEnd - delEnd]);
				}
			}
			if (kept > 0) next.push([dOff, kept]);
			setSpans(b, next);
		};
		const splitKept = (from: BlockId, dOff: number, into: BlockId): void => {
			const spans = keptSpans.get(from);
			if (!spans?.length) return;
			const left: Span[] = [],
				right: Span[] = [];
			for (const s of spans) {
				const [st, ln] = s,
					sEnd = st + ln;
				if (sEnd <= dOff) left.push(s);
				else if (st >= dOff) right.push([st - dOff, ln]);
				else {
					left.push([st, dOff - st]);
					right.push([0, sEnd - dOff]);
				}
			}
			setSpans(from, left);
			setSpans(into, right);
		};
		const mergeKept = (from: BlockId, into: BlockId, intoLen: number): void => {
			const fromSpans = keptSpans.get(from);
			keptSpans.delete(from);
			if (fromSpans?.length) {
				setSpans(into, [
					...(keptSpans.get(into) ?? []),
					...fromSpans.map(([st, ln]): Span => [st + intoLen, ln])
				]);
			}
		};
		return { toDisplay, keptLenOf, updateKept, splitKept, mergeKept };
	};

	const read = (): JsonDoc => {
		if (destroyed) return { children: [] };
		const raw = session.backend.toJSON();
		const spans = ownPendingDeleteSpans(session.suggest);
		return spans.size
			? { ...raw, children: raw.children.map((b) => stripSpansFromBlock(b, spans)) }
			: raw;
	};

	const readBlock = (blockId: BlockId): BlockSpec | null => {
		if (destroyed || !isNonEmptyString(blockId)) return null;
		const raw = blockToSpec(session.backend, blockId, true);
		if (!raw) return null;
		const spans = ownPendingDeleteSpans(session.suggest);
		return spans.size ? stripSpansFromBlock(raw, spans) : raw;
	};

	const apply = (
		ops: readonly AgentOp[],
		opts?: { expect?: AgentExpect | readonly AgentExpect[] }
	): AgentWriteResult => {
		const gateErr = checkGate(true) ?? checkInputs(ops, opts?.expect);
		if (gateErr) return gateErr;
		if (!ops.length) return { ok: true, changed: [] };

		const { backend } = session;
		const keptSpans = ownPendingDeleteSpans(session.suggest);
		const { toDisplay, keptLenOf, updateKept, splitKept, mergeKept } = makeSpanTracker(keptSpans);
		const created = newSet<BlockId>();
		const deleted = newSet<BlockId>();
		const simText = newMap<BlockId, string>();
		const simType = newMap<BlockId, string>();
		const simParent = newMap<BlockId, BlockId | null>();
		const simChildren = newMap<BlockId, BlockId[]>();

		const visibleDisplaySegments = (b: BlockId, off: number, len: number): Span[] => {
			if (len <= 0) return [];
			const dStart = toDisplay(b, off),
				dEnd = toDisplay(b, off + len, true),
				spans = keptSpans.get(b);
			if (!spans?.length) return [[dStart, dEnd - dStart]];
			const segs: Span[] = [];
			let cur = dStart;
			for (const [st, ln] of spans) {
				const sEnd = st + ln;
				if (sEnd <= cur) continue;
				if (st >= dEnd) break;
				if (st > cur) segs.push([cur, st - cur]);
				cur = max(cur, sEnd);
			}
			if (cur < dEnd) segs.push([cur, dEnd - cur]);
			return segs;
		};

		const isAlive = (id: BlockId): boolean =>
			!deleted.has(id) && (created.has(id) || backend.block(id) !== undefined);
		const getText = (id: BlockId): string =>
			getOr(simText, id, () => stripSpansFromText(backend.textOf(id), keptSpans.get(id) ?? []));
		const getType = (id: BlockId): string | undefined => simType.get(id) ?? backend.block(id)?.type;
		const getParent = (id: BlockId): BlockId | null =>
			getOr(simParent, id, () => backend.parentOf(id));
		const getChildren = (id: BlockId): readonly BlockId[] =>
			simChildren.get(id) ?? backend.children(id);
		const isDescendant = (node: BlockId, anc: BlockId): boolean => {
			for (let cur: BlockId | null = getParent(node); cur !== null; cur = getParent(cur)) {
				if (cur === anc) return true;
			}
			return false;
		};
		const markDeletedTree = (id: BlockId): void => {
			if (deleted.has(id)) return;
			deleted.add(id);
			keptSpans.delete(id);
			for (const c of getChildren(id)) markDeletedTree(c);
		};
		const registerSpecTree = (spec: BlockSpec, parent: BlockId | null): void => {
			const id = spec.id!,
				kids = spec.children ?? [];
			simText.set(id, specPlainText(spec));
			simType.set(id, spec.type);
			simParent.set(id, parent);
			simChildren.set(
				id,
				kids.map((c) => c.id!)
			);
			if (parent !== null) getOr(simChildren, parent, () => [...backend.children(parent)]).push(id);
			for (const c of kids) registerSpecTree(c, id);
		};
		const checkTextOp = (
			blk: BlockId,
			off: number,
			len: number
		): string | Extract<AgentWriteResult, { ok: false }> => {
			if (!isAlive(blk)) return missingBlock(blk);
			const cur = getText(blk);
			return checkTextRange(blk, getType(blk), cur, cur.length, off, len, off, off + len) ?? cur;
		};

		const txOps: Op[] = [];
		let expectReport = false;

		for (const op of ops) {
			switch (op.op) {
				case 'insertText':
				case 'deleteText':
				case 'replaceText': {
					const del = op.op === 'insertText' ? 0 : op.length;
					const cur = checkTextOp(op.blockId, op.offset, del);
					if (!isString(cur)) return cur;
					const clean = op.op === 'deleteText' ? '' : sanitizeWireString(op.text);
					if (del > 0 || clean.length > 0) {
						simText.set(op.blockId, cur.slice(0, op.offset) + clean + cur.slice(op.offset + del));
						expectReport = true;
					}
					const segs = visibleDisplaySegments(op.blockId, op.offset, del);
					for (let i = segs.length - 1; i >= 0; i--) {
						const [sOff, sLen] = segs[i]!;
						txOps.push({ op: 'splice', block: op.blockId, offset: sOff, del: sLen });
						updateKept(op.blockId, sOff, sLen, sLen, 0, 0);
					}
					if (op.op !== 'deleteText' && clean.length > 0) {
						const insOff = toDisplay(op.blockId, op.offset);
						txOps.push({
							op: 'splice',
							block: op.blockId,
							offset: insOff,
							del: 0,
							ins: clean,
							...(op.marks && { marks: op.marks })
						});
						updateKept(op.blockId, insOff, 0, 0, 0, clean.length);
					}
					break;
				}
				case 'formatText': {
					const cur = checkTextOp(op.blockId, op.offset, op.length);
					if (!isString(cur)) return cur;
					for (const [sOff, sLen] of visibleDisplaySegments(op.blockId, op.offset, op.length)) {
						txOps.push({
							op: 'format',
							block: op.blockId,
							offset: sOff,
							len: sLen,
							marks: op.marks
						});
					}
					break;
				}
				case 'insertBlock': {
					const parent = op.parentId ?? null;
					const err =
						checkInsertParent(parent, isAlive, (id) => isVoidType(getType(id))) ??
						checkNewSpecIds(op.block, (bid) => isAlive(bid) || session.facade.hasBlock(bid));
					if (err) return err;
					const withIds = assignSpecIds(op.block, created);
					registerSpecTree(withIds, parent);
					expectReport = true;
					txOps.push({ op: 'insert', parent, index: op.index, blocks: [withIds] });
					break;
				}
				case 'deleteBlock':
					if (!isAlive(op.blockId)) return missingBlock(op.blockId);
					markDeletedTree(op.blockId);
					expectReport = true;
					txOps.push({ op: 'remove', ids: [op.blockId] });
					break;
				case 'setBlockType':
				case 'updateBlockData':
					if (!isAlive(op.blockId)) return missingBlock(op.blockId);
					if (op.op === 'setBlockType') simType.set(op.blockId, op.type);
					txOps.push({
						op: 'patch',
						target: op.blockId,
						...(op.op === 'setBlockType' && { type: op.type }),
						...(op.data && { data: op.data })
					});
					break;
				case 'splitBlock': {
					if (!isAlive(op.blockId)) return missingBlock(op.blockId);
					const bType = getType(op.blockId);
					if (!canSplitType(bType))
						return fail('refused', `Block "${op.blockId}" cannot be split`, op.blockId);
					const cur = checkTextOp(op.blockId, op.offset, 0);
					if (!isString(cur)) return cur;
					const newId = op.newId ?? nextId('b');
					if (isAlive(newId) || session.facade.hasBlock(newId)) return existsBlock(newId);
					const dOff = toDisplay(op.blockId, op.offset);
					created.add(newId);
					simText.set(op.blockId, cur.slice(0, op.offset));
					simText.set(newId, cur.slice(op.offset));
					simType.set(newId, bType ?? 'paragraph');
					simParent.set(newId, getParent(op.blockId));
					splitKept(op.blockId, dOff, newId);
					expectReport = true;
					txOps.push({ op: 'split', block: op.blockId, offset: dOff, newId });
					break;
				}
				case 'mergeBlocks': {
					if (!isAlive(op.from)) return missingBlock(op.from);
					if (!isAlive(op.into)) return missingBlock(op.into);
					const fromType = getType(op.from),
						intoType = getType(op.into);
					if (
						op.from === op.into ||
						isDescendant(op.into, op.from) ||
						!canHoldText(intoType) ||
						isVoidType(fromType) ||
						isVoidType(intoType)
					) {
						return fail('refused', `Cannot merge "${op.from}" into "${op.into}"`, op.from);
					}
					const intoRawLen = getText(op.into).length + keptLenOf(op.into);
					simText.set(op.into, getText(op.into) + getText(op.from));
					mergeKept(op.from, op.into, intoRawLen);
					const movedKids = getChildren(op.from);
					if (movedKids.length) {
						simChildren.set(op.into, [...getChildren(op.into), ...movedKids]);
						for (const k of movedKids) simParent.set(k, op.into);
					}
					simChildren.set(op.from, []);
					deleted.add(op.from);
					expectReport = true;
					txOps.push({ op: 'merge', from: op.from, into: op.into });
					break;
				}
			}
		}

		const report = backend.commit(txOps, 'ai-agent');
		if (expectReport && !report) return fail('refused', 'Operations were not applied by backend');
		return {
			ok: true,
			changed: report ? [...newSet<BlockId>([...report.dirty, ...report.removed])] : []
		};
	};

	const runProposeBatch = (
		ctx: ProposeCtx,
		ops: readonly AgentOp[],
		opts?: { suggestionId?: string; label?: string }
	): AgentProposeResult => {
		const { doc, facade, suggest, access: curAccess } = ctx;

		let rec: SuggestionRecord | undefined;
		if (opts?.suggestionId !== undefined) {
			const found = suggest.records().find((r) => r.id === opts.suggestionId);
			if (found) {
				if (!suggest.writers.has(found.writer))
					return fail('refused', `Suggestion "${opts.suggestionId}" belongs to another writer`);
				rec = found;
			}
		}

		const isOwnPendingBlock = (blockId: BlockId): boolean => {
			const atBlock = suggest.at(blockId);
			if (!atBlock.length) return false;
			const recs = suggest.records();
			return atBlock.some((ch) => {
				if (ch.kind !== 'block' && ch.kind !== 'split') return false;
				const r = recs.find((x) => x.id === ch.suggestion);
				return !!r && (r.by === actor.id || suggest.writers.has(r.writer));
			});
		};
		const splitStreamOf = (id: BlockId) => {
			const { own } = facade.part.view(),
				s = own.streamOf(id);
			return s && s.home !== id ? { own, s } : undefined;
		};
		const sourceOf = (id: BlockId): BlockId | null | undefined => {
			const hit = splitStreamOf(id);
			if (!hit) return undefined;
			const { own, s } = hit,
				streams = own.streamsIn(s.home);
			for (let i = streams.findIndex((x) => x.block === id) - 1; i >= 0; i--) {
				const owner = own.ownerOf(streams[i]!.block);
				if (isString(owner) && owner !== id && facade.isVisibleBlock(owner)) return owner;
			}
			return null;
		};

		if (curAccess === 'write' && !facade.isInitialized()) doc.transact(() => stampSchema(doc));

		const keptSpans = ownPendingDeleteSpans(suggest);
		if (!rec) {
			const id = suggest.open({
				...(opts?.suggestionId && { id: opts.suggestionId }),
				...(opts?.label && { label: opts.label }),
				via: 'ai'
			});
			rec = suggest.records().find((r) => r.id === id)!;
		}
		const activeRec = rec;
		const { toDisplay, keptLenOf, updateKept, splitKept, mergeKept } = makeSpanTracker(keptSpans);

		const changed = newSet<BlockId>();
		let mutated = false;
		let failure: AgentProposeResult | null = null;
		const setFail = (reason: AgentFailureReason, error: string, blockId?: BlockId): false => {
			failure = fail(reason, error, blockId);
			return false;
		};
		const requireVisible = (blk: BlockId): boolean =>
			facade.isVisibleBlock(blk) || ((failure = missingBlock(blk)), false);

		const runPlan = (p: Prepared, blockId?: BlockId, allowEmpty = false): boolean => {
			if (!('writes' in p)) return setFail('refused', p.reason ?? 'Operation refused', blockId);
			if (allowEmpty && !p.writes.length) return true;
			const applied = suggest.apply(activeRec.id, p, activeRec.writer);
			if (applied.result.status === 'refused')
				return setFail('refused', applied.result.reason ?? 'Operation refused', blockId);
			if (applied.result.status === 'applied') mutated = true;
			return true;
		};

		const resolveCheckedRange = (blk: BlockId, offset: number, len: number) => {
			if (!requireVisible(blk)) return null;
			const text = displayTextOf(facade, blk);
			const dOff = toDisplay(blk, offset);
			const dEnd = len > 0 ? toDisplay(blk, offset + len, true) : dOff;
			const err = checkTextRange(
				blk,
				facade.blockTypeOf(blk),
				text,
				max(0, text.length - keptLenOf(blk)),
				offset,
				len,
				dOff,
				dEnd
			);
			return err ? ((failure = err), null) : { dOff, dEnd, displayLen: text.length };
		};

		const execOp = (op: AgentOp): boolean => {
			switch (op.op) {
				case 'insertText':
				case 'deleteText':
				case 'replaceText': {
					const blk = op.blockId;
					const range = resolveCheckedRange(blk, op.offset, op.op === 'insertText' ? 0 : op.length);
					if (!range) return false;
					const { dOff, dEnd, displayLen } = range;
					const del = dEnd - dOff;
					const cleanText = op.op === 'deleteText' ? '' : sanitizeWireString(op.text);
					const hasIns = cleanText.length > 0;
					if (del <= 0 && !hasIns) return true;

					const steps: PlanStep[] = [];
					if (del > 0) steps.push({ op: 'deleteText', id: blk, offset: dOff, length: del });
					if (hasIns) {
						const norm =
							op.op !== 'deleteText' && op.marks ? normalizeMarksForCrdt(op.marks) : undefined;
						steps.push({
							op: 'insertText',
							id: blk,
							offset: dOff,
							text: cleanText,
							...(norm && hasKeys(norm) && { marks: norm })
						});
					}
					const plan: Plan = {
						ids: [blk],
						writes: steps,
						effect: effectOf(steps),
						version: facade.runsView.version(),
						...(hasIns && { at: { block: blk, offset: dOff + cleanText.length } })
					};
					if (!runPlan(plan, blk)) return false;
					const actualDel = max(0, displayLen + cleanText.length - facade.displayLength(blk));
					updateKept(blk, dOff, del, actualDel, max(0, del - actualDel), cleanText.length);
					mutated = true;
					changed.add(blk);
					return true;
				}
				case 'formatText': {
					const blk = op.blockId;
					const range = resolveCheckedRange(blk, op.offset, op.length);
					if (!range) return false;
					const { dOff: dFrom, dEnd } = range,
						dLen = dEnd - dFrom;
					if (dLen <= 0 || !hasKeys(op.marks)) return true;
					const norm = normalizeMarksForCrdt(op.marks);
					const direct = facade.prepare.formatRange(blk, dFrom, dLen, norm);
					if ('writes' in direct && !direct.writes.length) return true;
					if (
						!('writes' in direct) ||
						suggest.apply(activeRec.id, direct, activeRec.writer).result.status === 'refused'
					) {
						const s = facade.anchorAt(blk, dFrom, 'right'),
							e = facade.anchorAt(blk, dEnd, 'left'),
							recNode = doc.get(SUGGEST_ROOT).getAttr(activeRec.id);
						if (!s || !e || !isNodeLike(recNode))
							return setFail('refused', 'Unable to anchor format suggestion', blk);
						runAsWriter(facade, doc, activeRec.writer, () => {
							ensureWriterBound(doc, activeRec.writer, actor);
							(recNode as EngineNode).setAttr(FORMAT_ATTR_PREFIX + nextId('f'), { s, e, m: norm });
						});
					}
					mutated = true;
					changed.add(blk);
					return true;
				}
				case 'insertBlock': {
					const parent = op.parentId ?? null;
					const err =
						checkInsertParent(parent, facade.isVisibleBlock, facade.isVoid) ??
						checkNewSpecIds(op.block, facade.hasBlock);
					if (err) return ((failure = err), false);
					const addedIds = newSet<BlockId>();
					const spec = toCrdtSpec(assignSpecIds(op.block, addedIds), nextId, true);
					if (!runPlan(facade.prepare.insertBlocks({ parent, index: op.index }, [spec]), spec.id))
						return false;
					for (const id of addedIds) changed.add(id);
					return true;
				}
				case 'deleteBlock':
					if (
						!requireVisible(op.blockId) ||
						!runPlan(facade.prepare.deleteBlock(op.blockId, { keepChildren: false }), op.blockId)
					)
						return false;
					changed.add(op.blockId);
					return true;
				case 'setBlockType':
				case 'updateBlockData': {
					const blk = op.blockId;
					if (!requireVisible(blk)) return false;
					if (!isOwnPendingBlock(blk))
						return setFail('refused', `Cannot propose ${op.op} on non-pending block "${blk}"`, blk);
					if (
						op.op === 'setBlockType' &&
						splitStreamOf(blk) &&
						!facade.part.rendersContentOf(op.type)
					)
						return setFail('refused', `Cannot retype split-born block "${blk}"`, blk);
					const before = mutated;
					if (
						op.op === 'setBlockType' &&
						!runPlan(facade.prepare.setBlockType(blk, op.type), blk, true)
					)
						return false;
					if (op.data && !runPlan(facade.prepare.patchData(blk, toDataPatches(op.data)), blk, true))
						return false;
					if (mutated && !before) changed.add(blk);
					return true;
				}
				case 'splitBlock': {
					const blk = op.blockId;
					const range = resolveCheckedRange(blk, op.offset, 0);
					if (!range) return false;
					if (
						!canSplitType(facade.blockTypeOf(blk)) ||
						facade.isTableCell(blk) ||
						facade.childrenIds(blk).length > 0
					)
						return setFail('refused', `Block "${blk}" cannot be split`, blk);
					const newId = op.newId ?? nextId('b');
					if (facade.hasBlock(newId)) return ((failure = existsBlock(newId)), false);
					if (!runPlan(facade.prepare.splitBlock(blk, range.dOff, newId), blk)) return false;
					splitKept(blk, range.dOff, newId);
					changed.add(blk);
					changed.add(newId);
					return true;
				}
				case 'mergeBlocks': {
					if (!requireVisible(op.from) || !requireVisible(op.into)) return false;
					const src = sourceOf(op.from);
					if (
						op.from === op.into ||
						!isOwnPendingBlock(op.from) ||
						(src !== undefined && op.into !== src)
					)
						return setFail('refused', `Cannot propose mergeBlocks from "${op.from}"`, op.from);
					const intoLenBefore = facade.displayLength(op.into);
					if (!runPlan(facade.prepare.mergeBlocks(op.from, op.into), op.from)) return false;
					mergeKept(op.from, op.into, intoLenBefore);
					changed.add(op.from);
					changed.add(op.into);
					return true;
				}
			}
		};

		facade.transact(() => {
			for (const op of ops) if (!execOp(op)) break;
		});

		if (failure !== null) return failure;
		if (!mutated || changed.size === 0) return fail('refused', 'No-op proposal');
		return { ok: true, suggestionId: activeRec.id, changed: [...changed] };
	};

	const propose = (
		ops: readonly AgentOp[],
		opts?: {
			suggestionId?: string;
			label?: string;
			expect?: AgentExpect | readonly AgentExpect[];
		}
	): AgentProposeResult => {
		const gateErr = checkGate(false);
		if (gateErr) return gateErr;
		if (access === 'suggest' && session.backend.order().length === 0)
			return fail('refused', 'Cannot propose into an unseeded empty room under suggest access');
		const optErr = validateProposeOpts(opts);
		if (optErr) return fail('invalid-input', optErr);
		const inputErr = checkInputs(ops, opts?.expect);
		if (inputErr) return inputErr;
		if (opts?.suggestionId !== undefined && invalidatedSuggestions.has(opts.suggestionId))
			return fail('refused', 'Suggestion id invalidated by room re-seed');
		if (!ops.length) return fail('refused', 'No-op proposal');

		// Atomic dry-run on an isolated scratch copy so refusals/errors/no-ops write zero bytes.
		try {
			const scratchYdoc: YDoc = keepingReplaced(new Y.Doc());
			let scratch: ReturnType<typeof attachFacade> | null = null;
			try {
				Y.applyUpdate(scratchYdoc, Y.encodeStateAsUpdate(session.ydoc));
				const scratchDoc = asEngineDoc(scratchYdoc);
				scratch = attachFacade(scratchDoc);
				for (const w of session.suggest.writers) scratch.suggest.writers.add(w);
				const dry = runProposeBatch(
					{ doc: scratchDoc, facade: scratch.facade, suggest: scratch.suggest, access },
					ops,
					opts
				);
				if (!dry.ok) return dry;
			} finally {
				scratch?.dispose();
				scratchYdoc.destroy();
			}

			const res = runProposeBatch(
				{ doc: session.doc, facade: session.facade, suggest: session.suggest, access },
				ops,
				opts
			);
			if (res.ok) ownSuggestions.add(res.suggestionId);
			return res;
		} catch (err) {
			return fail('refused', errMsg(err));
		}
	};

	const listSuggestions = (): readonly AgentSuggestion[] =>
		destroyed
			? []
			: session.suggest.records().map(({ id, by, via, label, at }) => ({ id, by, via, label, at }));

	const pendingChanges = (): readonly AgentPendingChange[] => {
		if (destroyed) return [];
		const out: AgentPendingChange[] = session.suggest
			.changes()
			.map(({ suggestion, kind, block, offset, length, text }) => ({
				suggestion,
				kind,
				block,
				offset,
				length,
				text
			}));
		const suggestRoot = session.doc.get(SUGGEST_ROOT);
		const order = session.backend.order();
		const orderIdx = newMap<BlockId, number>(order.map((id, i) => [id, i]));
		for (const rec of session.suggest.records()) {
			const rawNode = suggestRoot.getAttr(rec.id);
			if (!isNodeLike(rawNode)) continue;
			const node = rawNode as EngineNode;
			for (const key of node.attrKeys()) {
				if (!key.startsWith(FORMAT_ATTR_PREFIX)) continue;
				const fid = key.slice(FORMAT_ATTR_PREFIX.length);
				const settled = node.getAttr(FORMAT_SETTLED_PREFIX + fid);
				if (settled === 1 || settled === 0) continue;
				const val = node.getAttr(key);
				if (!isFormatEntry(val)) continue;
				const rs = session.facade.resolveAnchor(val.s);
				const re = session.facade.resolveAnchor(val.e);
				if (!rs || !re) continue;
				const si = orderIdx.get(rs.blockId);
				const ei = orderIdx.get(re.blockId);
				if (si === undefined || ei === undefined || si > ei) continue;
				const marks = cloneJsonSafe(val.m) as Marks;
				for (let i = si; i <= ei; i++) {
					const bid = order[i]!;
					const txt = displayTextOf(session.facade, bid);
					const from = i === si ? clamp0(rs.offset, txt.length) : 0;
					const to = i === ei ? clamp0(re.offset, txt.length) : txt.length;
					if (to <= from) continue;
					out.push({
						suggestion: rec.id,
						kind: 'format',
						block: bid,
						offset: from,
						length: to - from,
						text: txt.slice(from, to),
						marks,
						formatId: fid
					});
				}
			}
		}
		out.sort(
			(a, b) => (orderIdx.get(a.block) ?? 0) - (orderIdx.get(b.block) ?? 0) || a.offset - b.offset
		);
		return out;
	};

	const waitForSaved = (timeoutMs = 10_000): Promise<void> => {
		if (!options.url) return Promise.resolve();
		if (destroyed) return Promise.reject(new Error('Agent peer is destroyed'));
		if (terminalRefusal !== null) return Promise.reject(new Error(terminalRefusal));
		const provider = session.provider;
		if (provider?.hasSynced && provider.saved) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const waiter: SavedWaiter = {
				resolve,
				reject,
				timer: Number.isFinite(timeoutMs)
					? setTimeout(
							() => {
								savedWaiters.delete(waiter);
								reject(new Error(`Timed out after ${timeoutMs}ms waiting for updates to be saved`));
							},
							max(0, timeoutMs)
						)
					: undefined
			};
			savedWaiters.add(waiter);
		});
	};

	const setToken = (next?: string | (() => string | Promise<string>)): void => {
		if (destroyed) return;
		tokenSource = next;
		if (typeof next === 'function')
			resolveTokenAsync(next, (t) => applyTokenToProvider(session.provider, t));
		else applyTokenToProvider(session.provider, next);
	};

	const onUpdate = (fn: () => void): (() => void) => {
		if (destroyed) return () => {};
		updateListeners.add(fn);
		return () => void updateListeners.delete(fn);
	};

	const destroy = (): void => {
		if (destroyed) return;
		destroyed = true;
		const err = new Error('Agent peer destroyed');
		settleReady(err);
		settleSavedWaiters(err);
		updateListeners.clear();
		session.destroy();
	};

	return {
		ready,
		get access() {
			return access;
		},
		get connected() {
			return Boolean(!destroyed && terminalRefusal === null && session.provider?.wsconnected);
		},
		get ydoc() {
			return session.ydoc;
		},
		read,
		readBlock,
		apply,
		propose,
		listSuggestions,
		pendingChanges,
		waitForSaved,
		setToken,
		onUpdate,
		destroy
	};
};

// ── JSON Schema descriptors for agentTools() ─────────────────────────────

const S_NE = { type: 'string', minLength: 1 } as const;
const S_STR = { type: 'string' } as const;
const S_INT = { type: 'integer', minimum: 0 } as const;
const S_REC = { type: 'object', additionalProperties: true } as const;
const objSchema = (properties: Record<string, unknown>, required?: readonly string[]) => ({
	type: 'object',
	properties,
	...(required && { required }),
	additionalProperties: false
});
const EMPTY_SCHEMA = objSchema({});

const EXPECT_ITEM_SCHEMA = objSchema({ blockId: S_NE, text: S_STR }, ['blockId', 'text']);
const EXPECT_SCHEMA = {
	oneOf: [EXPECT_ITEM_SCHEMA, { type: 'array', items: EXPECT_ITEM_SCHEMA }]
};
const BLOCK_SPEC_SCHEMA = objSchema(
	{
		id: S_NE,
		type: S_NE,
		data: S_REC,
		runs: {
			type: 'array',
			items: {
				oneOf: [
					objSchema({ text: S_STR, marks: S_REC }, ['text']),
					objSchema({ atom: { const: true }, id: S_STR, type: S_NE, data: S_REC }, ['atom', 'type'])
				]
			}
		},
		children: { type: 'array', items: { type: 'object' } }
	},
	['type']
);
const FIELD_SCHEMAS: Record<string, unknown> = {
	s: S_NE,
	o: S_NE,
	p: { type: ['string', 'null'] },
	i: S_INT,
	t: S_STR,
	R: S_REC,
	O: S_REC,
	b: BLOCK_SPEC_SCHEMA
};

const OPS_PROP = {
	type: 'array',
	items: {
		oneOf: entries(OP_SPECS).map(([name, spec]) => {
			const props: Record<string, unknown> = { op: { const: name } };
			const req = ['op'];
			for (const part of spec.split(',')) {
				const [kind, field] = part.split(':') as [string, string];
				props[field] = FIELD_SCHEMAS[kind];
				if (kind !== 'o' && kind !== 'p' && kind !== 'O') req.push(field);
			}
			return objSchema(props, req);
		})
	}
};

const makeTool = (
	name: string,
	description: string,
	inputSchema: Record<string, unknown>,
	fn: (input: unknown) => unknown
): AgentToolDefinition => ({
	name,
	description,
	inputSchema,
	execute: (input) => {
		try {
			return fn(input);
		} catch (err) {
			return fail('invalid-input', errMsg(err));
		}
	}
});

const runWriteTool = <R>(
	input: unknown,
	isPropose: boolean,
	run: (
		ops: readonly AgentOp[],
		opts?: { expect?: readonly AgentExpect[]; suggestionId?: string; label?: string }
	) => R
): R | ReturnType<typeof fail> => {
	if (!isRecord(input)) return fail('invalid-input', 'Input must be a JSON object');
	const err = validateOps(input.ops) ?? (isPropose ? validateProposeOpts(input) : null);
	if (err) return fail('invalid-input', err);
	const exp = validateExpectInput(input.expect);
	if (isString(exp)) return fail('invalid-input', exp);
	return run(input.ops as readonly AgentOp[], {
		...(input.expect !== undefined && { expect: exp }),
		...(isPropose &&
			input.suggestionId !== undefined && { suggestionId: input.suggestionId as string }),
		...(isPropose && input.label !== undefined && { label: input.label as string })
	});
};

/**
 * Create framework-agnostic JSON Schema tool definitions bound to an {@link AgentPeer}
 * (`edytor_read`, `edytor_read_block`, `edytor_apply`, `edytor_propose`, `edytor_list_suggestions`).
 * Compatible with MCP servers, OpenAI/Anthropic function calling, and the Vercel AI SDK with zero SDK dependencies.
 */
export const agentTools = (peer: AgentPeer): AgentToolDefinition[] => [
	makeTool(
		'edytor_read',
		'Read the full Edytor document as canonical JSON (block IDs, types, data, inline runs, and nested children).',
		EMPTY_SCHEMA,
		() => peer.read()
	),
	makeTool(
		'edytor_read_block',
		'Read a single block (with its runs and subtree) by blockId, or null if absent.',
		objSchema({ blockId: { ...S_NE, description: 'ID of the block to read.' } }, ['blockId']),
		(input) =>
			isRecord(input) && isNonEmptyString(input.blockId)
				? peer.readBlock(input.blockId)
				: fail('invalid-input', 'Input must be an object with a non-empty string "blockId"')
	),
	makeTool(
		'edytor_apply',
		'Apply one or more atomic operations directly to the document (requires write access). Supports optimistic concurrency checks via expect.',
		objSchema({ ops: OPS_PROP, expect: EXPECT_SCHEMA }, ['ops']),
		(input) => runWriteTool(input, false, (ops, opts) => peer.apply(ops, opts))
	),
	makeTool(
		'edytor_propose',
		'Propose one or more operations as a tracked CRDT suggestion attributed to the AI agent (works with both write and suggest access).',
		objSchema(
			{
				ops: OPS_PROP,
				suggestionId: {
					...S_NE,
					description: 'Optional existing suggestion ID to append chunks to, or custom ID to open.'
				},
				label: { ...S_STR, description: 'Optional human-readable label for the suggestion.' },
				expect: EXPECT_SCHEMA
			},
			['ops']
		),
		(input) => runWriteTool(input, true, (ops, opts) => peer.propose(ops, opts))
	),
	makeTool(
		'edytor_list_suggestions',
		'List all suggestion records currently stored in the document.',
		EMPTY_SCHEMA,
		() => peer.listSuggestions()
	)
];
