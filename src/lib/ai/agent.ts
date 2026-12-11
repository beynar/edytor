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
import type {
	BlockSpec as CrdtBlockSpec,
	ContentItem as CrdtContentItem
} from '../crdt/placement/model.js';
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
import { createCrdtBackend, type CrdtBackend } from '../crdt/v9/backend.js';
import type { RoomAccess } from '../crdt/v9/sync.js';
import { blockToSpec, hasKeys, nextId } from '../core/local.js';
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

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

const isNonNegInt = (v: unknown): v is number =>
	typeof v === 'number' && Number.isInteger(v) && v >= 0;

const isHighSurr = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLowSurr = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

const isSurrogateSplit = (text: string, offset: number): boolean =>
	offset > 0 &&
	offset < text.length &&
	isHighSurr(text.charCodeAt(offset - 1)) &&
	isLowSurr(text.charCodeAt(offset));

const toWellFormed = (s: string): string => {
	const native = (s as { toWellFormed?: () => string }).toWellFormed;
	if (typeof native === 'function') return native.call(s);
	let out = '';
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (isHighSurr(c)) {
			if (i + 1 < s.length && isLowSurr(s.charCodeAt(i + 1))) {
				out += s[i]! + s[i + 1]!;
				i++;
			} else {
				out += '\uFFFD';
			}
		} else if (isLowSurr(c)) {
			out += '\uFFFD';
		} else {
			out += s[i]!;
		}
	}
	return out;
};

const validateData = (v: unknown, depth = 0): string | null => {
	if (depth > MAX_DATA_DEPTH) return 'Block data exceeds max nesting depth';
	if (v === null || typeof v !== 'object') return null;
	if (Array.isArray(v)) {
		for (let i = 0; i < v.length; i++) {
			const err = validateData(v[i], depth + 1);
			if (err) return err;
		}
		return null;
	}
	for (const val of Object.values(v as Record<string, unknown>)) {
		const err = validateData(val, depth + 1);
		if (err) return err;
	}
	return null;
};

const isAtomRun = (r: ContentRun): r is Extract<ContentRun, { atom: true }> =>
	(r as { atom?: unknown }).atom === true;

const normalizeMarksForCrdt = (marks: Marks): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(marks)) out[k] = v === false || v === undefined ? null : v;
	return out;
};

const toDataPatches = (data: Record<string, unknown>): DataPatch[] =>
	Object.entries(data).map(([k, v]) =>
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
		...(spec.runs?.length
			? {
					runs: spec.runs.map((r) => (isAtomRun(r) ? r : { ...r, text: toWellFormed(r.text) }))
				}
			: {}),
		...(spec.children?.length
			? { children: spec.children.map((c) => assignSpecIds(c, created)) }
			: {})
	};
};

const toCrdtSpec = (spec: BlockSpec, created?: Set<BlockId>): CrdtBlockSpec => {
	const id = spec.id ?? nextId('b');
	created?.add(id);
	return {
		id,
		type: spec.type,
		...(spec.data ? { data: spec.data } : {}),
		...(spec.runs?.length
			? {
					content: spec.runs.map(
						(r): CrdtContentItem =>
							isAtomRun(r)
								? {
										kind: 'inline',
										id: r.id ?? nextId('a'),
										type: r.type,
										data: r.data ?? {}
									}
								: {
										kind: 'text',
										text: toWellFormed(r.text),
										...(r.marks ? { marks: normalizeMarksForCrdt(r.marks) } : {})
									}
					)
				}
			: {}),
		...(spec.children?.length ? { children: spec.children.map((c) => toCrdtSpec(c, created)) } : {})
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
		if (prev && prev[0] + prev[1] >= st) prev[1] = Math.max(prev[0] + prev[1], st + ln) - prev[0];
		else out.push([st, ln]);
	}
	return out;
};

const ownPendingDeleteSpans = (suggest: DocSuggest): Map<BlockId, Span[]> => {
	const map = new Map<BlockId, Span[]>();
	if (suggest.writers.size === 0) return map;
	const ownIds = new Set<string>();
	for (const r of suggest.records()) {
		if (suggest.writers.has(r.writer)) ownIds.add(r.id);
	}
	if (ownIds.size === 0) return map;
	for (const ch of suggest.changes()) {
		if (ch.kind !== 'delete' || !ownIds.has(ch.suggestion) || ch.length <= 0) continue;
		let list = map.get(ch.block);
		if (!list) map.set(ch.block, (list = []));
		list.push([ch.offset, ch.length]);
	}
	for (const [blk, raw] of map) map.set(blk, mergeSpans(raw));
	return map;
};

const stripSpansFromText = (text: string, spans: readonly Span[]): string => {
	if (!spans.length || !text.length) return text;
	let out = '';
	let cur = 0;
	for (const [st, ln] of spans) {
		if (st >= text.length) break;
		if (st > cur) out += text.slice(cur, st);
		cur = Math.min(text.length, st + ln);
	}
	if (cur < text.length) out += text.slice(cur);
	return out;
};

const stripSpansFromRuns = (runs: readonly ContentRun[], spans: readonly Span[]): ContentRun[] => {
	if (!spans.length || !runs.length) return [...runs];
	const out: ContentRun[] = [];
	let pos = 0;
	let si = 0;
	for (const run of runs) {
		const len = isAtomRun(run) ? 1 : run.text.length;
		const end = pos + len;
		while (si < spans.length && spans[si]![0] + spans[si]![1] <= pos) si++;
		if (isAtomRun(run)) {
			const covered =
				si < spans.length && spans[si]![0] <= pos && spans[si]![0] + spans[si]![1] > pos;
			if (!covered) out.push(run);
			pos = end;
			continue;
		}
		let cur = pos;
		let k = si;
		let kept = '';
		while (cur < end) {
			if (k >= spans.length || spans[k]![0] >= end) {
				kept += run.text.slice(cur - pos);
				break;
			}
			const [st, ln] = spans[k]!;
			const sEnd = st + ln;
			if (st > cur) kept += run.text.slice(cur - pos, st - pos);
			cur = Math.min(end, sEnd);
			if (sEnd <= end) k++;
		}
		if (kept.length > 0) {
			const prev = out.at(-1);
			if (prev && !isAtomRun(prev) && !prev.marks && !run.marks) {
				out[out.length - 1] = { text: prev.text + kept };
			} else {
				out.push(run.marks ? { text: kept, marks: run.marks } : { text: kept });
			}
		}
		pos = end;
	}
	return out;
};

const stripSpansFromBlock = (
	spec: BlockSpec,
	spansByBlock: ReadonlyMap<BlockId, readonly Span[]>
): BlockSpec => {
	const spans = spec.id ? spansByBlock.get(spec.id) : undefined;
	const nextRuns =
		spans?.length && spec.runs?.length ? stripSpansFromRuns(spec.runs, spans) : spec.runs;
	const nextChildren = spec.children?.length
		? spec.children.map((c) => stripSpansFromBlock(c, spansByBlock))
		: spec.children;
	if (
		nextRuns === spec.runs &&
		(!nextChildren || nextChildren.every((c, i) => c === spec.children![i]))
	) {
		return spec;
	}
	const rest = { ...spec };
	delete (rest as { runs?: unknown }).runs;
	delete (rest as { children?: unknown }).children;
	return {
		...rest,
		...(nextRuns?.length ? { runs: nextRuns } : {}),
		...(nextChildren?.length ? { children: nextChildren } : {})
	};
};

const clonePlainValue = (v: unknown, depth = 0): unknown => {
	if (depth > MAX_DATA_DEPTH || v === null || typeof v !== 'object') return v;
	if (Array.isArray(v)) return v.map((x) => clonePlainValue(x, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
		if (val !== undefined) out[k] = clonePlainValue(val, depth + 1);
	}
	return out;
};

const isFormatEntry = (
	v: unknown
): v is { readonly s: DocAnchor; readonly e: DocAnchor; readonly m: Record<string, unknown> } =>
	isPlainObject(v) &&
	isPlainObject(v.s) &&
	isPlainObject(v.e) &&
	isPlainObject(v.m) &&
	hasKeys(v.m);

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
	...(blockId ? { blockId } : {}),
	error
});

const reqStr = (v: unknown, n: string): string | null =>
	isNonEmptyString(v) ? null : `${n} must be a non-empty string`;
const reqInt = (v: unknown, n: string): string | null =>
	isNonNegInt(v) ? null : `${n} must be a non-negative integer`;
const optRec = (v: unknown, n: string): string | null =>
	v === undefined ? null : isPlainObject(v) ? validateData(v) : `${n} must be a plain object`;
const reqRec = (v: unknown, n: string): string | null =>
	isPlainObject(v) ? validateData(v) : `${n} must be a plain object`;

const validateBlockSpec = (raw: unknown, depth = 0): string | null => {
	if (depth > MAX_BLOCK_DEPTH) return 'Block nesting exceeds maximum depth';
	if (!isPlainObject(raw)) return 'Block spec must be an object';
	const err =
		reqStr(raw.type, 'Block type') ??
		(raw.id !== undefined ? reqStr(raw.id, 'Block id') : null) ??
		optRec(raw.data, 'Block data');
	if (err) return err;
	if (raw.runs !== undefined) {
		if (!Array.isArray(raw.runs)) return 'Block runs must be an array';
		for (let i = 0; i < raw.runs.length; i++) {
			const r = raw.runs[i];
			if (!isPlainObject(r)) return `run[${i}] must be an object`;
			if ('atom' in r) {
				if (r.atom !== true) return `run[${i}].atom must be true`;
				const ae =
					reqStr(r.type, `run[${i}].type`) ??
					(r.id !== undefined && typeof r.id !== 'string'
						? `run[${i}].id must be a string`
						: null) ??
					optRec(r.data, `run[${i}].data`);
				if (ae) return ae;
			} else {
				if (typeof r.text !== 'string') return `run[${i}].text must be a string`;
				const me = optRec(r.marks, `run[${i}].marks`);
				if (me) return me;
			}
		}
	}
	if (raw.children !== undefined) {
		if (!Array.isArray(raw.children)) return 'Block children must be an array';
		for (let i = 0; i < raw.children.length; i++) {
			const ce = validateBlockSpec(raw.children[i], depth + 1);
			if (ce) return ce;
		}
	}
	return null;
};

const validateExpectInput = (
	raw: unknown
): { ok: true; list: readonly AgentExpect[] } | { ok: false; error: string } => {
	if (raw === undefined) return { ok: true, list: [] };
	const items = Array.isArray(raw) ? raw : [raw];
	const list: AgentExpect[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (!isPlainObject(item)) return { ok: false, error: `expect[${i}] must be an object` };
		const be = reqStr(item.blockId, `expect[${i}].blockId`);
		if (be) return { ok: false, error: be };
		if (typeof item.text !== 'string')
			return { ok: false, error: `expect[${i}].text must be a string` };
		list.push({ blockId: item.blockId as BlockId, text: item.text });
	}
	return { ok: true, list };
};

const validateOp = (raw: unknown, idx: number): string | null => {
	if (!isPlainObject(raw)) return `ops[${idx}] must be an object`;
	const p = `ops[${idx}]`;
	if (!isNonEmptyString(raw.op)) return `${p}.op must be a non-empty string`;
	switch (raw.op) {
		case 'insertText':
			return (
				reqStr(raw.blockId, `${p}.blockId`) ??
				reqInt(raw.offset, `${p}.offset`) ??
				(typeof raw.text !== 'string' ? `${p}.text must be a string` : null) ??
				optRec(raw.marks, `${p}.marks`)
			);
		case 'deleteText':
			return (
				reqStr(raw.blockId, `${p}.blockId`) ??
				reqInt(raw.offset, `${p}.offset`) ??
				reqInt(raw.length, `${p}.length`)
			);
		case 'replaceText':
			return (
				reqStr(raw.blockId, `${p}.blockId`) ??
				reqInt(raw.offset, `${p}.offset`) ??
				reqInt(raw.length, `${p}.length`) ??
				(typeof raw.text !== 'string' ? `${p}.text must be a string` : null) ??
				optRec(raw.marks, `${p}.marks`)
			);
		case 'formatText':
			return (
				reqStr(raw.blockId, `${p}.blockId`) ??
				reqInt(raw.offset, `${p}.offset`) ??
				reqInt(raw.length, `${p}.length`) ??
				reqRec(raw.marks, `${p}.marks`)
			);
		case 'insertBlock':
			return (
				(raw.parentId !== undefined && raw.parentId !== null
					? reqStr(raw.parentId, `${p}.parentId`)
					: null) ??
				reqInt(raw.index, `${p}.index`) ??
				validateBlockSpec(raw.block)
			);
		case 'deleteBlock':
			return reqStr(raw.blockId, `${p}.blockId`);
		case 'setBlockType':
			return (
				reqStr(raw.blockId, `${p}.blockId`) ??
				reqStr(raw.type, `${p}.type`) ??
				optRec(raw.data, `${p}.data`)
			);
		case 'updateBlockData':
			return reqStr(raw.blockId, `${p}.blockId`) ?? reqRec(raw.data, `${p}.data`);
		case 'splitBlock':
			return (
				reqStr(raw.blockId, `${p}.blockId`) ??
				reqInt(raw.offset, `${p}.offset`) ??
				(raw.newId !== undefined ? reqStr(raw.newId, `${p}.newId`) : null)
			);
		case 'mergeBlocks':
			return reqStr(raw.from, `${p}.from`) ?? reqStr(raw.into, `${p}.into`);
		default:
			return `${p}: unsupported op "${raw.op}"`;
	}
};

const validateOps = (raw: unknown): string | null => {
	if (!Array.isArray(raw)) return 'ops must be an array';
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
		...(options.actor.name !== undefined ? { name: options.actor.name } : {}),
		...(options.actor.color !== undefined ? { color: options.actor.color } : {})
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
	let latestToken = typeof options.token === 'string' ? options.token : undefined;
	const ownSuggestions = new Set<string>();
	const invalidatedSuggestions = new Set<string>();

	const tableCellTypes = new Set<string>();
	for (const k of semCfg.kinds()) {
		if (semCfg.roleOf(k)?.table) {
			const row = semCfg.defaultChildOf(k);
			const cell = row ? semCfg.defaultChildOf(row) : undefined;
			if (cell) tableCellTypes.add(cell);
		}
	}
	const canHoldText = (type: string | undefined): boolean =>
		type !== undefined && semCfg.rendersContent(type);
	const canSplitType = (type: string | undefined): boolean =>
		type !== undefined &&
		semCfg.rendersContent(type) &&
		!semCfg.roleOf(type)?.void &&
		!tableCellTypes.has(type);

	const updateListeners = new Set<() => void>();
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

	const savedWaiters = new Set<SavedWaiter>();
	const flushSavedWaiters = () => {
		for (const w of [...savedWaiters]) {
			savedWaiters.delete(w);
			if (w.timer !== undefined) clearTimeout(w.timer);
			w.resolve();
		}
	};
	const rejectSavedWaiters = (err: Error) => {
		for (const w of [...savedWaiters]) {
			savedWaiters.delete(w);
			if (w.timer !== undefined) clearTimeout(w.timer);
			w.reject(err);
		}
	};

	const setAccess = (next: RoomAccess) => {
		if (destroyed || next === access) return;
		access = next;
		if (next === 'read' || next === 'comment') {
			rejectSavedWaiters(new Error(`Access downgraded to "${next}"`));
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

	const settleReadyOk = () => {
		if (readySettled) return;
		readySettled = true;
		resolveReady();
	};
	const settleReadyErr = (err: unknown) => {
		if (readySettled) return;
		readySettled = true;
		rejectReady(err instanceof Error ? err : new Error(String(err)));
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
					if (!destroyed) onVal(typeof t === 'string' ? t : undefined);
				},
				(err) => {
					if (!destroyed) onErr?.(err);
				}
			);
	};

	const handleTokenFailure = (sess: PeerSession, err: unknown) => {
		if (session !== sess || destroyed) return;
		const error = err instanceof Error ? err : new Error(String(err));
		const reason = error.message || 'Token refresh failed';
		terminalRefusal = reason;
		synced = false;
		sess.provider?.disconnect();
		settleReadyErr(error);
		rejectSavedWaiters(error);
		options.onRefused?.({ code: 4401, reason });
	};

	const createSession = (initialYdoc?: YDoc): PeerSession => {
		const ownsDoc = !initialYdoc;
		const ydoc: YDoc = keepingReplaced(initialYdoc ?? new Y.Doc());
		const doc = asEngineDoc(ydoc);
		const backend = createCrdtBackend({ ydoc, semantics });
		const facade = edytorDoc.create(doc, {
			...semCfg,
			actor: () => ({
				id: actor.id,
				...(actor.name ? { name: actor.name } : {}),
				...(actor.color ? { color: actor.color } : {})
			})
		});
		const suggest = suggestionsOf(facade);
		const attribution = attributionBinding.attach(doc, {
			actor: {
				id: actor.id,
				...(actor.name ? { name: actor.name } : {}),
				...(actor.color ? { color: actor.color } : {})
			}
		});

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
				attribution.destroy();
				suggest.dispose();
				facade.dispose();
				backend.destroy();
				if (ownsDoc) ydoc.destroy();
			}
		};

		if (options.url && wsBinding) {
			awareness = new Awareness(ydoc);
			awareness.setLocalStateField('actor', {
				id: actor.id,
				...(actor.name ? { name: actor.name } : {}),
				...(actor.color ? { color: actor.color } : {})
			});
			if (actor.name || actor.color) {
				awareness.setLocalStateField('user', {
					name: actor.name ?? actor.id,
					...(actor.color ? { color: actor.color } : {})
				});
			}

			const params: Record<string, string> = {
				...options.params,
				...(latestToken ? { token: latestToken } : {})
			};
			provider = new wsBinding.WebsocketProvider(options.url, options.room, ydoc, {
				awareness,
				...(Object.keys(params).length ? { params } : {}),
				...(options.WebSocketPolyfill ? { WebSocketPolyfill: options.WebSocketPolyfill } : {}),
				...(options.connectTimeout !== undefined ? { connectTimeout: options.connectTimeout } : {}),
				disableBc: true,
				connect: false
			});

			(sess as { awareness: Awareness | null }).awareness = awareness;
			(sess as { provider: WebsocketProviderApi | null }).provider = provider;

			provider.on('access', (granted) => {
				if (session !== sess) return;
				setAccess(granted);
			});
			provider.on('permission-denied', (reason) => {
				if (session !== sess || destroyed) return;
				if (reason === READ_ONLY_DENIAL) setAccess('read');
				rejectSavedWaiters(new Error(`Permission denied: ${reason}`));
				options.onRefused?.({ code: 4403, reason });
			});
			provider.on('synced', (ok) => {
				if (session !== sess || !ok) return;
				synced = true;
				settleReadyOk();
				if (provider!.saved) flushSavedWaiters();
			});
			provider.on('saved', (state) => {
				if (session !== sess) return;
				if (state.saved || state.unsaved === 0) flushSavedWaiters();
			});
			provider.on('message-error', (error) => {
				if (session !== sess || destroyed) return;
				rejectSavedWaiters(error instanceof Error ? error : new Error(String(error)));
			});
			provider.on('expired', () => {
				if (session !== sess || destroyed) return;
				if (typeof tokenSource === 'function') {
					resolveTokenAsync(
						tokenSource,
						(t) => {
							if (session === sess) applyTokenToProvider(provider, t);
						},
						(err) => handleTokenFailure(sess, err)
					);
				}
			});
			provider.on('refused', (refusal) => {
				if (session !== sess || destroyed) return;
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
				synced = false;
				terminalRefusal = refusal.reason || `Refused (${refusal.code})`;
				settleReadyErr(refusal);
				rejectSavedWaiters(refusal);
				options.onRefused?.({ code: refusal.code, reason: refusal.reason });
			});
			provider.on('failed', (error) => {
				if (session !== sess || sess.reseeding || sess.refusedHandled) return;
				const err = error instanceof Error ? error : new Error(String(error));
				synced = false;
				terminalRefusal = err.message || 'Sync failed';
				settleReadyErr(err);
				rejectSavedWaiters(err);
				if (error instanceof SyncRefusedError) {
					options.onRefused?.({ code: error.code, reason: error.reason });
				}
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
	if (options.url) {
		dialSession(session);
	} else {
		settleReadyOk();
	}

	const checkExpects = (
		expects: readonly AgentExpect[],
		logical: boolean
	): { ok: true } | { ok: false; blockId: BlockId; error: string } => {
		const spansByBlock = logical ? ownPendingDeleteSpans(session.suggest) : null;
		for (const ex of expects) {
			if (!session.backend.block(ex.blockId)) {
				return {
					ok: false,
					blockId: ex.blockId,
					error: `Expected block "${ex.blockId}" no longer exists`
				};
			}
			const raw = session.backend.textOf(ex.blockId);
			const spans = spansByBlock?.get(ex.blockId);
			const actual = spans?.length ? stripSpansFromText(raw, spans) : raw;
			if (actual !== ex.text) {
				return {
					ok: false,
					blockId: ex.blockId,
					error: `Expected text mismatch on block "${ex.blockId}"`
				};
			}
		}
		return { ok: true };
	};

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
			const delEnd = dOff + del;
			const delta = ins - actDel;
			const next: Span[] = [];
			for (const s of spans ?? []) {
				const [st, ln] = s;
				const sEnd = st + ln;
				if (!del) {
					if (st >= dOff) next.push([st + ins, ln]);
					else if (sEnd > dOff) next.push([st, dOff - st], [dOff + ins, sEnd - dOff]);
					else next.push(s);
				} else if (sEnd <= dOff) next.push(s);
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
			const left: Span[] = [];
			const right: Span[] = [];
			for (const s of spans) {
				const [st, ln] = s;
				const sEnd = st + ln;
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
		return { setSpans, toDisplay, keptLenOf, updateKept, splitKept };
	};

	const read = (): JsonDoc => {
		if (destroyed) return { children: [] };
		const raw = session.backend.toJSON();
		const spans = ownPendingDeleteSpans(session.suggest);
		if (spans.size === 0) return raw;
		return { ...raw, children: raw.children.map((b) => stripSpansFromBlock(b, spans)) };
	};

	const readBlock = (blockId: BlockId): BlockSpec | null => {
		if (destroyed || !isNonEmptyString(blockId)) return null;
		const raw = blockToSpec(session.backend, blockId, true);
		if (!raw) return null;
		const spans = ownPendingDeleteSpans(session.suggest);
		return spans.size === 0 ? raw : stripSpansFromBlock(raw, spans);
	};

	const apply = (
		ops: readonly AgentOp[],
		opts?: { expect?: AgentExpect | readonly AgentExpect[] }
	): AgentWriteResult => {
		if (destroyed) return fail('destroyed', 'Agent peer is destroyed');
		if (terminalRefusal !== null) return fail('refused', terminalRefusal);
		if (options.url && !synced) return fail('readonly', 'Agent peer is not synced with room yet');
		if (access !== 'write')
			return fail('readonly', `Direct write requires "write" access (current: "${access}")`);
		const opsErr = validateOps(ops);
		if (opsErr) return fail('invalid-input', opsErr);
		const expRes = validateExpectInput(opts?.expect);
		if (!expRes.ok) return fail('invalid-input', expRes.error);
		const expCheck = checkExpects(expRes.list, true);
		if (!expCheck.ok) return fail('stale', expCheck.error, expCheck.blockId);
		if (!ops.length) return { ok: true, changed: [] };

		const { backend } = session;
		const keptSpans = ownPendingDeleteSpans(session.suggest);
		const { setSpans, toDisplay, keptLenOf, updateKept, splitKept } = makeSpanTracker(keptSpans);
		const created = new Set<BlockId>();
		const deleted = new Set<BlockId>();
		const simText = new Map<BlockId, string>();
		const simType = new Map<BlockId, string>();
		const simParent = new Map<BlockId, BlockId | null>();
		const simChildren = new Map<BlockId, BlockId[]>();

		const visibleDisplaySegments = (b: BlockId, off: number, len: number): Span[] => {
			if (len <= 0) return [];
			const dStart = toDisplay(b, off, false);
			const dEnd = toDisplay(b, off + len, true);
			const spans = keptSpans.get(b);
			if (!spans?.length) return [[dStart, dEnd - dStart]];
			const segs: Span[] = [];
			let cur = dStart;
			for (const [st, ln] of spans) {
				const sEnd = st + ln;
				if (sEnd <= cur) continue;
				if (st >= dEnd) break;
				if (st > cur) segs.push([cur, st - cur]);
				cur = Math.max(cur, sEnd);
			}
			if (cur < dEnd) segs.push([cur, dEnd - cur]);
			return segs;
		};

		const isAlive = (id: BlockId): boolean =>
			!deleted.has(id) && (created.has(id) || backend.block(id) !== undefined);
		const getText = (id: BlockId): string => {
			let t = simText.get(id);
			if (t === undefined) {
				const raw = backend.textOf(id);
				const spans = keptSpans.get(id);
				t = spans?.length ? stripSpansFromText(raw, spans) : raw;
				simText.set(id, t);
			}
			return t;
		};
		const getType = (id: BlockId): string | undefined => {
			if (simType.has(id)) return simType.get(id);
			const t = backend.block(id)?.type;
			if (t !== undefined) simType.set(id, t);
			return t;
		};
		const getParent = (id: BlockId): BlockId | null => {
			if (simParent.has(id)) return simParent.get(id)!;
			const p = backend.parentOf(id);
			simParent.set(id, p);
			return p;
		};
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
			const id = spec.id!;
			simText.set(id, specPlainText(spec));
			simType.set(id, spec.type);
			simParent.set(id, parent);
			simChildren.set(
				id,
				(spec.children ?? []).map((c) => c.id!)
			);
			if (parent !== null) {
				const list = simChildren.get(parent) ?? [...backend.children(parent)];
				list.push(id);
				simChildren.set(parent, list);
			}
			for (const c of spec.children ?? []) registerSpecTree(c, id);
		};
		const checkTextOp = (
			blockId: BlockId,
			offset: number,
			len: number
		): { ok: true; text: string } | Extract<AgentWriteResult, { ok: false }> => {
			if (!isAlive(blockId)) return fail('refused', `Block "${blockId}" not found`, blockId);
			if (!canHoldText(getType(blockId)))
				return fail('refused', `Block "${blockId}" does not accept text operations`, blockId);
			const cur = getText(blockId);
			if (offset > cur.length || offset + len > cur.length)
				return fail('invalid-input', `Offset out of range (length ${cur.length})`, blockId);
			if (isSurrogateSplit(cur, offset) || (len > 0 && isSurrogateSplit(cur, offset + len)))
				return fail('invalid-input', 'Offset splits a UTF-16 surrogate pair', blockId);
			return { ok: true, text: cur };
		};

		const txOps: Op[] = [];
		let expectReport = false;

		for (const op of ops) {
			switch (op.op) {
				case 'insertText':
				case 'deleteText':
				case 'replaceText': {
					const del = op.op === 'insertText' ? 0 : op.length;
					const chk = checkTextOp(op.blockId, op.offset, del);
					if (!chk.ok) return chk;
					const clean = op.op === 'deleteText' ? '' : toWellFormed(op.text);
					if (del > 0 || clean.length > 0) {
						simText.set(
							op.blockId,
							chk.text.slice(0, op.offset) + clean + chk.text.slice(op.offset + del)
						);
						expectReport = true;
					}
					if (!keptSpans.has(op.blockId)) {
						txOps.push({
							op: 'splice',
							block: op.blockId,
							offset: op.offset,
							del,
							...(op.op !== 'deleteText' ? { ins: clean } : {}),
							...(op.op !== 'deleteText' && op.marks ? { marks: op.marks } : {})
						});
					} else {
						const segs = visibleDisplaySegments(op.blockId, op.offset, del);
						for (let i = segs.length - 1; i >= 0; i--) {
							const [sOff, sLen] = segs[i]!;
							txOps.push({ op: 'splice', block: op.blockId, offset: sOff, del: sLen });
							updateKept(op.blockId, sOff, sLen, sLen, 0, 0);
						}
						if (op.op !== 'deleteText' && clean.length > 0) {
							const insOff = toDisplay(op.blockId, op.offset, false);
							txOps.push({
								op: 'splice',
								block: op.blockId,
								offset: insOff,
								del: 0,
								ins: clean,
								...(op.marks ? { marks: op.marks } : {})
							});
							updateKept(op.blockId, insOff, 0, 0, 0, clean.length);
						}
					}
					break;
				}
				case 'formatText': {
					const chk = checkTextOp(op.blockId, op.offset, op.length);
					if (!chk.ok) return chk;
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
					if (parent !== null) {
						if (!isAlive(parent)) return fail('refused', `Parent "${parent}" not found`, parent);
						const pType = getType(parent);
						if (pType !== undefined && semCfg.roleOf(pType)?.void === true)
							return fail('refused', `Cannot insert under void block "${parent}"`, parent);
					}
					const explicitIds = new Set<BlockId>();
					const dup = collectSpecIds(op.block, explicitIds);
					if (dup !== null) return fail('invalid-input', `Duplicate block id "${dup}"`, dup);
					for (const bid of explicitIds) {
						if (isAlive(bid) || session.facade.hasBlock(bid))
							return fail('refused', `Block "${bid}" already exists`, bid);
					}
					const withIds = assignSpecIds(op.block, created);
					registerSpecTree(withIds, parent);
					expectReport = true;
					txOps.push({ op: 'insert', parent, index: op.index, blocks: [withIds] });
					break;
				}
				case 'deleteBlock':
					if (!isAlive(op.blockId))
						return fail('refused', `Block "${op.blockId}" not found`, op.blockId);
					markDeletedTree(op.blockId);
					expectReport = true;
					txOps.push({ op: 'remove', ids: [op.blockId] });
					break;
				case 'setBlockType':
					if (!isAlive(op.blockId))
						return fail('refused', `Block "${op.blockId}" not found`, op.blockId);
					simType.set(op.blockId, op.type);
					txOps.push({
						op: 'patch',
						target: op.blockId,
						type: op.type,
						...(op.data ? { data: op.data } : {})
					});
					break;
				case 'updateBlockData':
					if (!isAlive(op.blockId))
						return fail('refused', `Block "${op.blockId}" not found`, op.blockId);
					txOps.push({ op: 'patch', target: op.blockId, data: op.data });
					break;
				case 'splitBlock': {
					const bType = isAlive(op.blockId) ? getType(op.blockId) : undefined;
					if (!isAlive(op.blockId))
						return fail('refused', `Block "${op.blockId}" not found`, op.blockId);
					if (!canSplitType(bType))
						return fail('refused', `Block "${op.blockId}" cannot be split`, op.blockId);
					const chk = checkTextOp(op.blockId, op.offset, 0);
					if (!chk.ok) return chk;
					const newId = op.newId ?? nextId('b');
					if (isAlive(newId) || session.facade.hasBlock(newId))
						return fail('refused', `Block "${newId}" already exists`, newId);
					const dOff = toDisplay(op.blockId, op.offset, false);
					created.add(newId);
					simText.set(op.blockId, chk.text.slice(0, op.offset));
					simText.set(newId, chk.text.slice(op.offset));
					simType.set(newId, bType ?? 'paragraph');
					simParent.set(newId, getParent(op.blockId));
					splitKept(op.blockId, dOff, newId);
					expectReport = true;
					txOps.push({ op: 'split', block: op.blockId, offset: dOff, newId });
					break;
				}
				case 'mergeBlocks': {
					if (!isAlive(op.from)) return fail('refused', `Block "${op.from}" not found`, op.from);
					if (!isAlive(op.into)) return fail('refused', `Block "${op.into}" not found`, op.into);
					const fromType = getType(op.from);
					const intoType = getType(op.into);
					if (
						op.from === op.into ||
						isDescendant(op.into, op.from) ||
						!canHoldText(intoType) ||
						(fromType !== undefined && semCfg.roleOf(fromType)?.void === true) ||
						(intoType !== undefined && semCfg.roleOf(intoType)?.void === true)
					) {
						return fail('refused', `Cannot merge "${op.from}" into "${op.into}"`, op.from);
					}
					const intoRawLen = getText(op.into).length + keptLenOf(op.into);
					simText.set(op.into, getText(op.into) + getText(op.from));
					const fromSpans = keptSpans.get(op.from);
					if (fromSpans?.length) {
						setSpans(op.into, [
							...(keptSpans.get(op.into) ?? []),
							...fromSpans.map(([st, ln]): Span => [st + intoRawLen, ln])
						]);
					}
					keptSpans.delete(op.from);
					const movedKids = [...getChildren(op.from)];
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
		const changed = new Set<BlockId>();
		if (report) {
			for (const id of report.dirty) changed.add(id);
			for (const id of report.removed) changed.add(id);
		}
		return { ok: true, changed: [...changed] };
	};

	const runProposeBatch = (
		ctx: ProposeCtx,
		ops: readonly AgentOp[],
		opts?: { suggestionId?: string; label?: string }
	): AgentProposeResult => {
		const { doc, facade, suggest, access: curAccess } = ctx;

		let existingRec: SuggestionRecord | undefined;
		if (opts?.suggestionId !== undefined) {
			const found = suggest.records().find((r) => r.id === opts.suggestionId);
			if (found) {
				if (!suggest.writers.has(found.writer))
					return fail('refused', `Suggestion "${opts.suggestionId}" belongs to another writer`);
				existingRec = found;
			}
		}

		const isOwnRecord = (r: SuggestionRecord): boolean =>
			r.by === actor.id || suggest.writers.has(r.writer);
		const isOwnPendingBlock = (blockId: BlockId): boolean => {
			const atBlock = suggest.at(blockId);
			if (!atBlock.length) return false;
			const recs = suggest.records();
			return atBlock.some((ch) => {
				if (ch.kind !== 'block' && ch.kind !== 'split') return false;
				const r = recs.find((x) => x.id === ch.suggestion);
				return !!r && isOwnRecord(r);
			});
		};
		const isSplitBorn = (id: BlockId): boolean => {
			const s = facade.part.view().own.streamOf(id);
			return !!s && s.home !== id;
		};
		const sourceOf = (id: BlockId): BlockId | null | undefined => {
			const { own } = facade.part.view();
			const s = own.streamOf(id);
			if (!s || s.home === id) return undefined;
			const streams = own.streamsIn(s.home);
			for (let i = streams.findIndex((x) => x.block === id) - 1; i >= 0; i--) {
				const owner = own.ownerOf(streams[i]!.block);
				if (typeof owner === 'string' && owner !== id && facade.isVisibleBlock(owner)) return owner;
			}
			return null;
		};

		if (curAccess === 'write' && !facade.isInitialized()) doc.transact(() => stampSchema(doc));

		const keptSpans = ownPendingDeleteSpans(suggest);
		const rec: SuggestionRecord =
			existingRec ??
			(() => {
				const id = suggest.open({
					...(opts?.suggestionId ? { id: opts.suggestionId } : {}),
					...(opts?.label ? { label: opts.label } : {}),
					via: 'ai'
				});
				return suggest.records().find((r) => r.id === id)!;
			})();

		const { setSpans, toDisplay, keptLenOf, updateKept, splitKept } = makeSpanTracker(keptSpans);

		const changed = new Set<BlockId>();
		let mutated = false;
		let failure: AgentProposeResult | null = null;
		const setFail = (reason: AgentFailureReason, error: string, blockId?: BlockId): false => {
			failure = fail(reason, error, blockId);
			return false;
		};

		const runPlan = (p: Prepared, blockId?: BlockId, allowEmpty = false): boolean => {
			if (!('writes' in p)) return setFail('refused', p.reason ?? 'Operation refused', blockId);
			if (allowEmpty && !p.writes.length) return true;
			const applied = suggest.apply(rec.id, p, rec.writer);
			if (applied.result.status === 'refused')
				return setFail('refused', applied.result.reason ?? 'Operation refused', blockId);
			if (applied.result.status === 'applied') mutated = true;
			return true;
		};

		const resolveCheckedRange = (
			blk: BlockId,
			offset: number,
			len: number
		): { dOff: number; dEnd: number; displayLen: number } | null => {
			if (!facade.isVisibleBlock(blk)) {
				setFail('refused', `Block "${blk}" not found`, blk);
				return null;
			}
			if (!canHoldText(facade.blockTypeOf(blk))) {
				setFail('refused', `Block "${blk}" does not accept text operations`, blk);
				return null;
			}
			const displayText = displayTextOf(facade, blk);
			const displayLen = displayText.length;
			const logicalLen = Math.max(0, displayLen - keptLenOf(blk));
			if (offset > logicalLen || offset + len > logicalLen) {
				setFail('invalid-input', `Offset out of range (length ${logicalLen})`, blk);
				return null;
			}
			const dOff = toDisplay(blk, offset);
			const dEnd = len > 0 ? toDisplay(blk, offset + len, true) : dOff;
			if (
				isSurrogateSplit(displayText, dOff) ||
				(dEnd !== dOff && isSurrogateSplit(displayText, dEnd))
			) {
				setFail('invalid-input', 'Offset splits a UTF-16 surrogate pair', blk);
				return null;
			}
			return { dOff, dEnd, displayLen };
		};

		const applyTextSplice = (
			blk: BlockId,
			offset: number,
			delLen: number,
			insText: string,
			marks?: Marks
		): boolean => {
			const range = resolveCheckedRange(blk, offset, delLen);
			if (!range) return false;
			const { dOff, dEnd, displayLen } = range;
			const del = dEnd - dOff;
			const cleanText = toWellFormed(insText);
			const hasIns = cleanText.length > 0;
			if (del <= 0 && !hasIns) return true;

			const steps: PlanStep[] = [];
			if (del > 0) steps.push({ op: 'deleteText', id: blk, offset: dOff, length: del });
			if (hasIns) {
				const norm = marks ? normalizeMarksForCrdt(marks) : undefined;
				steps.push({
					op: 'insertText',
					id: blk,
					offset: dOff,
					text: cleanText,
					...(norm && hasKeys(norm) ? { marks: norm } : {})
				});
			}
			const plan: Plan = {
				ids: [blk],
				writes: steps,
				effect: effectOf(steps),
				version: facade.runsView.version(),
				...(hasIns ? { at: { block: blk, offset: dOff + cleanText.length } } : {})
			};
			const res = suggest.apply(rec.id, plan, rec.writer);
			if (res.result.status === 'refused')
				return setFail('refused', res.result.reason ?? 'Text operation refused', blk);
			const actualDel = Math.max(0, displayLen + cleanText.length - facade.displayLength(blk));
			updateKept(blk, dOff, del, actualDel, Math.max(0, del - actualDel), cleanText.length);
			mutated = true;
			changed.add(blk);
			return true;
		};

		facade.transact(() => {
			for (const op of ops) {
				if (failure !== null) break;
				switch (op.op) {
					case 'insertText':
						applyTextSplice(op.blockId, op.offset, 0, op.text, op.marks);
						break;
					case 'deleteText':
						applyTextSplice(op.blockId, op.offset, op.length, '');
						break;
					case 'replaceText':
						applyTextSplice(op.blockId, op.offset, op.length, op.text, op.marks);
						break;
					case 'formatText': {
						const blk = op.blockId;
						const range = resolveCheckedRange(blk, op.offset, op.length);
						if (!range) break;
						const dFrom = range.dOff;
						const dLen = range.dEnd - dFrom;
						if (dLen <= 0 || !hasKeys(op.marks)) break;
						const norm = normalizeMarksForCrdt(op.marks);
						if (!hasKeys(norm)) break;
						const directPlan = facade.prepare.formatRange(blk, dFrom, dLen, norm);
						let formattedDirectly = false;
						if ('writes' in directPlan) {
							if (!directPlan.writes.length) break;
							formattedDirectly =
								suggest.apply(rec.id, directPlan, rec.writer).result.status !== 'refused';
						}
						if (!formattedDirectly) {
							const s: DocAnchor | null = facade.anchorAt(blk, dFrom, 'right');
							const e: DocAnchor | null = facade.anchorAt(blk, dFrom + dLen, 'left');
							const recNode = doc.get(SUGGEST_ROOT).getAttr(rec.id);
							if (!s || !e || !isNodeLike(recNode)) {
								setFail('refused', 'Unable to anchor format suggestion', blk);
								break;
							}
							runAsWriter(facade, doc, rec.writer, () => {
								ensureWriterBound(doc, rec.writer, actor);
								(recNode as EngineNode).setAttr(FORMAT_ATTR_PREFIX + nextId('f'), {
									s,
									e,
									m: norm
								});
							});
						}
						mutated = true;
						changed.add(blk);
						break;
					}
					case 'insertBlock': {
						const parent = op.parentId ?? null;
						if (parent !== null) {
							if (!facade.isVisibleBlock(parent)) {
								setFail('refused', `Parent "${parent}" not found`, parent);
								break;
							}
							if (facade.isVoid(parent)) {
								setFail('refused', `Cannot insert under void block "${parent}"`, parent);
								break;
							}
						}
						const explicitIds = new Set<BlockId>();
						const dup = collectSpecIds(op.block, explicitIds);
						if (dup !== null) {
							setFail('invalid-input', `Duplicate block id "${dup}"`, dup);
							break;
						}
						let exists: BlockId | null = null;
						for (const bid of explicitIds) {
							if (facade.hasBlock(bid)) {
								exists = bid;
								break;
							}
						}
						if (exists !== null) {
							setFail('refused', `Block "${exists}" already exists`, exists);
							break;
						}
						const addedIds = new Set<BlockId>();
						const spec = toCrdtSpec(op.block, addedIds);
						const p = facade.prepare.insertBlocks({ parent, index: op.index }, [spec]);
						if (!runPlan(p, spec.id)) break;
						for (const id of addedIds) changed.add(id);
						break;
					}
					case 'deleteBlock': {
						if (!facade.isVisibleBlock(op.blockId)) {
							setFail('refused', `Block "${op.blockId}" not found`, op.blockId);
							break;
						}
						const p = facade.prepare.deleteBlock(op.blockId, { keepChildren: false });
						if (!runPlan(p, op.blockId)) break;
						changed.add(op.blockId);
						break;
					}
					case 'setBlockType': {
						const blk = op.blockId;
						if (!facade.isVisibleBlock(blk)) {
							setFail('refused', `Block "${blk}" not found`, blk);
							break;
						}
						if (!isOwnPendingBlock(blk)) {
							setFail('refused', `Cannot propose setBlockType on non-pending block "${blk}"`, blk);
							break;
						}
						if (isSplitBorn(blk) && !facade.part.rendersContentOf(op.type)) {
							setFail('refused', `Cannot retype split-born block "${blk}"`, blk);
							break;
						}
						const before = mutated;
						if (!runPlan(facade.prepare.setBlockType(blk, op.type), blk, true)) break;
						if (
							op.data &&
							!runPlan(facade.prepare.patchData(blk, toDataPatches(op.data)), blk, true)
						)
							break;
						if (mutated && !before) changed.add(blk);
						break;
					}
					case 'updateBlockData': {
						const blk = op.blockId;
						if (!facade.isVisibleBlock(blk)) {
							setFail('refused', `Block "${blk}" not found`, blk);
							break;
						}
						if (!isOwnPendingBlock(blk)) {
							setFail(
								'refused',
								`Cannot propose updateBlockData on non-pending block "${blk}"`,
								blk
							);
							break;
						}
						const before = mutated;
						if (!runPlan(facade.prepare.patchData(blk, toDataPatches(op.data)), blk, true)) break;
						if (mutated && !before) changed.add(blk);
						break;
					}
					case 'splitBlock': {
						const blk = op.blockId;
						const range = resolveCheckedRange(blk, op.offset, 0);
						if (!range) break;
						if (
							!canSplitType(facade.blockTypeOf(blk)) ||
							facade.isVoid(blk) ||
							facade.isTableCell(blk) ||
							facade.childrenIds(blk).length > 0
						) {
							setFail('refused', `Block "${blk}" cannot be split`, blk);
							break;
						}
						const newId = op.newId ?? nextId('b');
						if (facade.hasBlock(newId)) {
							setFail('refused', `Block "${newId}" already exists`, newId);
							break;
						}
						const dOff = range.dOff;
						if (!runPlan(facade.prepare.splitBlock(blk, dOff, newId), blk)) break;
						splitKept(blk, dOff, newId);
						changed.add(blk);
						changed.add(newId);
						break;
					}
					case 'mergeBlocks': {
						if (!facade.isVisibleBlock(op.from)) {
							setFail('refused', `Block "${op.from}" not found`, op.from);
							break;
						}
						if (!facade.isVisibleBlock(op.into)) {
							setFail('refused', `Block "${op.into}" not found`, op.into);
							break;
						}
						const canMerge =
							op.from !== op.into &&
							isOwnPendingBlock(op.from) &&
							(!isSplitBorn(op.from) || op.into === sourceOf(op.from));
						if (!canMerge) {
							setFail('refused', `Cannot propose mergeBlocks from "${op.from}"`, op.from);
							break;
						}
						const intoLenBefore = facade.displayLength(op.into);
						const fromSpans = keptSpans.get(op.from);
						if (!runPlan(facade.prepare.mergeBlocks(op.from, op.into), op.from)) break;
						keptSpans.delete(op.from);
						if (fromSpans?.length) {
							setSpans(op.into, [
								...(keptSpans.get(op.into) ?? []),
								...fromSpans.map(([st, ln]): Span => [st + intoLenBefore, ln])
							]);
						}
						changed.add(op.from);
						changed.add(op.into);
						break;
					}
				}
			}
		});

		if (failure !== null) return failure;
		if (!mutated || changed.size === 0) return fail('refused', 'No-op proposal');
		return { ok: true, suggestionId: rec.id, changed: [...changed] };
	};

	const propose = (
		ops: readonly AgentOp[],
		opts?: {
			suggestionId?: string;
			label?: string;
			expect?: AgentExpect | readonly AgentExpect[];
		}
	): AgentProposeResult => {
		if (destroyed) return fail('destroyed', 'Agent peer is destroyed');
		if (terminalRefusal !== null) return fail('refused', terminalRefusal);
		if (options.url && !synced) return fail('readonly', 'Agent peer is not synced with room yet');
		if (access !== 'write' && access !== 'suggest')
			return fail(
				'readonly',
				`Proposing requires "write" or "suggest" access (current: "${access}")`
			);
		if (access === 'suggest' && session.backend.order().length === 0)
			return fail('refused', 'Cannot propose into an unseeded empty room under suggest access');
		if (opts?.suggestionId !== undefined && !isNonEmptyString(opts.suggestionId))
			return fail('invalid-input', 'suggestionId must be a non-empty string');
		if (opts?.label !== undefined && typeof opts.label !== 'string')
			return fail('invalid-input', 'label must be a string');
		const opsErr = validateOps(ops);
		if (opsErr) return fail('invalid-input', opsErr);
		const expRes = validateExpectInput(opts?.expect);
		if (!expRes.ok) return fail('invalid-input', expRes.error);
		const expCheck = checkExpects(expRes.list, true);
		if (!expCheck.ok) return fail('stale', expCheck.error, expCheck.blockId);
		if (opts?.suggestionId !== undefined && invalidatedSuggestions.has(opts.suggestionId))
			return fail('refused', 'Suggestion id invalidated by room re-seed');
		if (!ops.length) return fail('refused', 'No-op proposal');

		// Atomic dry-run on an isolated scratch copy so refusals/errors/no-ops write zero bytes.
		const actorMeta = {
			id: actor.id,
			...(actor.name ? { name: actor.name } : {}),
			...(actor.color ? { color: actor.color } : {})
		};
		const scratchYdoc: YDoc = keepingReplaced(new Y.Doc());
		let scratchFacade: DocFacade | null = null;
		let scratchSuggest: DocSuggest | null = null;
		let scratchAttr: AttributionController | null = null;
		try {
			Y.applyUpdate(scratchYdoc, Y.encodeStateAsUpdate(session.ydoc));
			const scratchDoc = asEngineDoc(scratchYdoc);
			scratchFacade = edytorDoc.create(scratchDoc, { ...semCfg, actor: () => actorMeta });
			scratchSuggest = suggestionsOf(scratchFacade);
			for (const w of session.suggest.writers) scratchSuggest.writers.add(w);
			scratchAttr = attributionBinding.attach(scratchDoc, { actor: actorMeta });
			const dry = runProposeBatch(
				{ doc: scratchDoc, facade: scratchFacade, suggest: scratchSuggest, access },
				ops,
				opts
			);
			if (!dry.ok) return dry;
		} catch (err) {
			return fail('refused', err instanceof Error ? err.message : String(err));
		} finally {
			scratchAttr?.destroy();
			scratchSuggest?.dispose();
			scratchFacade?.dispose();
			scratchYdoc.destroy();
		}

		try {
			const res = runProposeBatch(
				{ doc: session.doc, facade: session.facade, suggest: session.suggest, access },
				ops,
				opts
			);
			if (res.ok) ownSuggestions.add(res.suggestionId);
			return res;
		} catch (err) {
			return fail('refused', err instanceof Error ? err.message : String(err));
		}
	};

	const listSuggestions = (): readonly AgentSuggestion[] => {
		if (destroyed) return [];
		return session.suggest.records().map((r) => ({
			id: r.id,
			by: r.by,
			via: r.via,
			label: r.label,
			at: r.at
		}));
	};

	const pendingChanges = (): readonly AgentPendingChange[] => {
		if (destroyed) return [];
		const out: AgentPendingChange[] = session.suggest.changes().map((c) => ({
			suggestion: c.suggestion,
			kind: c.kind,
			block: c.block,
			offset: c.offset,
			length: c.length,
			text: c.text
		}));
		const suggestRoot = session.doc.get(SUGGEST_ROOT);
		const order = session.backend.order();
		const orderIdx = new Map<BlockId, number>(order.map((id, i) => [id, i]));
		for (const rec of session.suggest.records()) {
			const node = suggestRoot.getAttr(rec.id);
			if (!isNodeLike(node)) continue;
			for (const key of (node as EngineNode).attrKeys()) {
				if (!key.startsWith(FORMAT_ATTR_PREFIX)) continue;
				const fid = key.slice(FORMAT_ATTR_PREFIX.length);
				const settled = (node as EngineNode).getAttr(FORMAT_SETTLED_PREFIX + fid);
				if (settled === 1 || settled === 0) continue;
				const val = (node as EngineNode).getAttr(key);
				if (!isFormatEntry(val)) continue;
				const rs = session.facade.resolveAnchor(val.s);
				const re = session.facade.resolveAnchor(val.e);
				if (!rs || !re) continue;
				const si = orderIdx.get(rs.blockId);
				const ei = orderIdx.get(re.blockId);
				if (si === undefined || ei === undefined || si > ei) continue;
				const marks = clonePlainValue(val.m) as Marks;
				for (let i = si; i <= ei; i++) {
					const bid = order[i]!;
					const txt = displayTextOf(session.facade, bid);
					const from = i === si ? Math.max(0, Math.min(rs.offset, txt.length)) : 0;
					const to = i === ei ? Math.max(0, Math.min(re.offset, txt.length)) : txt.length;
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
		if (provider && provider.hasSynced && provider.saved) return Promise.resolve();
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
							Math.max(0, timeoutMs)
						)
					: undefined
			};
			savedWaiters.add(waiter);
		});
	};

	const setToken = (next?: string | (() => string | Promise<string>)): void => {
		if (destroyed) return;
		tokenSource = next;
		if (typeof next === 'function') {
			resolveTokenAsync(next, (t) => applyTokenToProvider(session.provider, t));
		} else {
			applyTokenToProvider(session.provider, next);
		}
	};

	const onUpdate = (fn: () => void): (() => void) => {
		if (destroyed) return () => {};
		updateListeners.add(fn);
		return () => {
			updateListeners.delete(fn);
		};
	};

	const destroy = (): void => {
		if (destroyed) return;
		destroyed = true;
		const err = new Error('Agent peer destroyed');
		settleReadyErr(err);
		rejectSavedWaiters(err);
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
	...(required ? { required } : {}),
	additionalProperties: false
});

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
const opSchema = (
	name: string,
	props: Record<string, unknown>,
	req: readonly string[]
): Record<string, unknown> => objSchema({ op: { const: name }, ...props }, ['op', ...req]);

const AGENT_OP_SCHEMA = {
	oneOf: [
		opSchema('insertText', { blockId: S_NE, offset: S_INT, text: S_STR, marks: S_REC }, [
			'blockId',
			'offset',
			'text'
		]),
		opSchema('deleteText', { blockId: S_NE, offset: S_INT, length: S_INT }, [
			'blockId',
			'offset',
			'length'
		]),
		opSchema(
			'replaceText',
			{ blockId: S_NE, offset: S_INT, length: S_INT, text: S_STR, marks: S_REC },
			['blockId', 'offset', 'length', 'text']
		),
		opSchema('formatText', { blockId: S_NE, offset: S_INT, length: S_INT, marks: S_REC }, [
			'blockId',
			'offset',
			'length',
			'marks'
		]),
		opSchema(
			'insertBlock',
			{ parentId: { type: ['string', 'null'] }, index: S_INT, block: BLOCK_SPEC_SCHEMA },
			['index', 'block']
		),
		opSchema('deleteBlock', { blockId: S_NE }, ['blockId']),
		opSchema('setBlockType', { blockId: S_NE, type: S_NE, data: S_REC }, ['blockId', 'type']),
		opSchema('updateBlockData', { blockId: S_NE, data: S_REC }, ['blockId', 'data']),
		opSchema('splitBlock', { blockId: S_NE, offset: S_INT, newId: S_NE }, ['blockId', 'offset']),
		opSchema('mergeBlocks', { from: S_NE, into: S_NE }, ['from', 'into'])
	]
};

const safeExec =
	<R>(fn: (input: unknown) => R) =>
	(
		input: unknown
	): R | { readonly ok: false; readonly reason: 'invalid-input'; readonly error: string } => {
		try {
			return fn(input);
		} catch (err) {
			return fail('invalid-input', err instanceof Error ? err.message : String(err)) as {
				readonly ok: false;
				readonly reason: 'invalid-input';
				readonly error: string;
			};
		}
	};

/**
 * Create framework-agnostic JSON Schema tool definitions bound to an {@link AgentPeer}
 * (`edytor_read`, `edytor_read_block`, `edytor_apply`, `edytor_propose`, `edytor_list_suggestions`).
 * Compatible with MCP servers, OpenAI/Anthropic function calling, and the Vercel AI SDK with zero SDK dependencies.
 */
export const agentTools = (peer: AgentPeer): AgentToolDefinition[] => [
	{
		name: 'edytor_read',
		description:
			'Read the full Edytor document as canonical JSON (block IDs, types, data, inline runs, and nested children).',
		inputSchema: objSchema({}),
		execute: safeExec(() => peer.read())
	},
	{
		name: 'edytor_read_block',
		description: 'Read a single block (with its runs and subtree) by blockId, or null if absent.',
		inputSchema: objSchema({ blockId: { ...S_NE, description: 'ID of the block to read.' } }, [
			'blockId'
		]),
		execute: safeExec((input: unknown) => {
			if (!isPlainObject(input) || !isNonEmptyString(input.blockId)) {
				return fail('invalid-input', 'Input must be an object with a non-empty string "blockId"');
			}
			return peer.readBlock(input.blockId);
		})
	},
	{
		name: 'edytor_apply',
		description:
			'Apply one or more atomic operations directly to the document (requires write access). Supports optimistic concurrency checks via expect.',
		inputSchema: objSchema(
			{ ops: { type: 'array', items: AGENT_OP_SCHEMA }, expect: EXPECT_SCHEMA },
			['ops']
		),
		execute: safeExec((input: unknown): AgentWriteResult => {
			if (!isPlainObject(input)) return fail('invalid-input', 'Input must be a JSON object');
			const opsErr = validateOps(input.ops);
			if (opsErr) return fail('invalid-input', opsErr);
			const expRes = validateExpectInput(input.expect);
			if (!expRes.ok) return fail('invalid-input', expRes.error);
			return peer.apply(
				input.ops as readonly AgentOp[],
				input.expect !== undefined ? { expect: expRes.list } : undefined
			);
		})
	},
	{
		name: 'edytor_propose',
		description:
			'Propose one or more operations as a tracked CRDT suggestion attributed to the AI agent (works with both write and suggest access).',
		inputSchema: objSchema(
			{
				ops: { type: 'array', items: AGENT_OP_SCHEMA },
				suggestionId: {
					...S_NE,
					description: 'Optional existing suggestion ID to append chunks to, or custom ID to open.'
				},
				label: { ...S_STR, description: 'Optional human-readable label for the suggestion.' },
				expect: EXPECT_SCHEMA
			},
			['ops']
		),
		execute: safeExec((input: unknown): AgentProposeResult => {
			if (!isPlainObject(input)) return fail('invalid-input', 'Input must be a JSON object');
			const opsErr = validateOps(input.ops);
			if (opsErr) return fail('invalid-input', opsErr);
			if (input.suggestionId !== undefined && !isNonEmptyString(input.suggestionId))
				return fail('invalid-input', '"suggestionId" must be a non-empty string');
			if (input.label !== undefined && typeof input.label !== 'string')
				return fail('invalid-input', '"label" must be a string');
			const expRes = validateExpectInput(input.expect);
			if (!expRes.ok) return fail('invalid-input', expRes.error);
			return peer.propose(input.ops as readonly AgentOp[], {
				...(input.suggestionId !== undefined ? { suggestionId: input.suggestionId } : {}),
				...(input.label !== undefined ? { label: input.label } : {}),
				...(input.expect !== undefined ? { expect: expRes.list } : {})
			});
		})
	},
	{
		name: 'edytor_list_suggestions',
		description: 'List all suggestion records currently stored in the document.',
		inputSchema: objSchema({}),
		execute: safeExec(() => peer.listSuggestions())
	}
];
