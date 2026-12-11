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
import { blockToSpec, clamp0, hasKeys, nextId } from '../core/local.js';
import type { BlockId, BlockSpec, JsonDoc, Marks, Op } from '../core/types.js';

export type { RoomAccess, SuggestedChange, SuggestionRecord };

const FORMAT_ATTR_PREFIX = 'fmt/';
const MAX_BLOCK_DEPTH = 64;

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
	/** Initial access level before the room grants one (defaults to `'write'`). */
	readonly initialAccess?: RoomAccess;
	/** Called whenever the room's granted access level changes. */
	readonly onAccess?: (access: RoomAccess) => void;
	/** Called after a `4410` room re-seed recreates the local session and starts reconnecting. */
	readonly onReseed?: () => void;
	/** Called on a terminal server refusal (any refusal code other than `4410`). */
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
	/** List all suggestion records stored in the document, oldest first. */
	listSuggestions(): readonly SuggestionRecord[];
	/** List all pending CRDT suggestion changes in document order. */
	pendingChanges(): readonly SuggestedChange[];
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

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

const isNonNegInt = (v: unknown): v is number =>
	typeof v === 'number' && Number.isInteger(v) && v >= 0;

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
							'atom' in r
								? {
										kind: 'inline',
										id: r.id ?? nextId('a'),
										type: r.type,
										data: r.data ?? {}
									}
								: {
										kind: 'text',
										text: r.text,
										...(r.marks ? { marks: normalizeMarksForCrdt(r.marks) } : {})
									}
					)
				}
			: {}),
		...(spec.children?.length ? { children: spec.children.map((c) => toCrdtSpec(c, created)) } : {})
	};
};

const validateBlockSpec = (raw: unknown, depth = 0): string | null => {
	if (depth > MAX_BLOCK_DEPTH) return 'Block nesting exceeds maximum depth';
	if (!isPlainObject(raw)) return 'Block spec must be an object';
	if (!isNonEmptyString(raw.type)) return 'Block spec "type" must be a non-empty string';
	if (raw.id !== undefined && !isNonEmptyString(raw.id))
		return 'Block spec "id" must be a non-empty string';
	if (raw.data !== undefined && !isPlainObject(raw.data))
		return 'Block spec "data" must be a plain object';
	if (raw.runs !== undefined) {
		if (!Array.isArray(raw.runs)) return 'Block spec "runs" must be an array';
		for (let i = 0; i < raw.runs.length; i++) {
			const r = raw.runs[i];
			if (!isPlainObject(r)) return `Block run[${i}] must be an object`;
			if (r.atom === true) {
				if (!isNonEmptyString(r.type)) return `Atom run[${i}] "type" must be a non-empty string`;
				if (r.id !== undefined && typeof r.id !== 'string')
					return `Atom run[${i}] "id" must be a string`;
				if (r.data !== undefined && !isPlainObject(r.data))
					return `Atom run[${i}] "data" must be a plain object`;
			} else {
				if (typeof r.text !== 'string') return `Text run[${i}] "text" must be a string`;
				if (r.marks !== undefined && !isPlainObject(r.marks))
					return `Text run[${i}] "marks" must be a plain object`;
			}
		}
	}
	if (raw.children !== undefined) {
		if (!Array.isArray(raw.children)) return 'Block spec "children" must be an array';
		for (let i = 0; i < raw.children.length; i++) {
			const err = validateBlockSpec(raw.children[i], depth + 1);
			if (err) return err;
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
		if (!isNonEmptyString(item.blockId))
			return { ok: false, error: `expect[${i}].blockId must be a non-empty string` };
		if (typeof item.text !== 'string')
			return { ok: false, error: `expect[${i}].text must be a string` };
		list.push({ blockId: item.blockId, text: item.text });
	}
	return { ok: true, list };
};

const validateOp = (raw: unknown, idx: number): string | null => {
	if (!isPlainObject(raw)) return `ops[${idx}] must be an object`;
	if (!isNonEmptyString(raw.op)) return `ops[${idx}].op must be a non-empty string`;
	switch (raw.op) {
		case 'insertText':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isNonNegInt(raw.offset)) return `ops[${idx}].offset must be a non-negative integer`;
			if (typeof raw.text !== 'string') return `ops[${idx}].text must be a string`;
			if (raw.marks !== undefined && !isPlainObject(raw.marks))
				return `ops[${idx}].marks must be a plain object`;
			return null;
		case 'deleteText':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isNonNegInt(raw.offset)) return `ops[${idx}].offset must be a non-negative integer`;
			if (!isNonNegInt(raw.length)) return `ops[${idx}].length must be a non-negative integer`;
			return null;
		case 'replaceText':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isNonNegInt(raw.offset)) return `ops[${idx}].offset must be a non-negative integer`;
			if (!isNonNegInt(raw.length)) return `ops[${idx}].length must be a non-negative integer`;
			if (typeof raw.text !== 'string') return `ops[${idx}].text must be a string`;
			if (raw.marks !== undefined && !isPlainObject(raw.marks))
				return `ops[${idx}].marks must be a plain object`;
			return null;
		case 'formatText':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isNonNegInt(raw.offset)) return `ops[${idx}].offset must be a non-negative integer`;
			if (!isNonNegInt(raw.length)) return `ops[${idx}].length must be a non-negative integer`;
			if (!isPlainObject(raw.marks)) return `ops[${idx}].marks must be a plain object`;
			return null;
		case 'insertBlock': {
			if (raw.parentId !== undefined && raw.parentId !== null && !isNonEmptyString(raw.parentId))
				return `ops[${idx}].parentId must be null or a non-empty string`;
			if (!isNonNegInt(raw.index)) return `ops[${idx}].index must be a non-negative integer`;
			const blockErr = validateBlockSpec(raw.block);
			return blockErr ? `ops[${idx}].block: ${blockErr}` : null;
		}
		case 'deleteBlock':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			return null;
		case 'setBlockType':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isNonEmptyString(raw.type)) return `ops[${idx}].type must be a non-empty string`;
			if (raw.data !== undefined && !isPlainObject(raw.data))
				return `ops[${idx}].data must be a plain object`;
			return null;
		case 'updateBlockData':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isPlainObject(raw.data)) return `ops[${idx}].data must be a plain object`;
			return null;
		case 'splitBlock':
			if (!isNonEmptyString(raw.blockId)) return `ops[${idx}].blockId must be a non-empty string`;
			if (!isNonNegInt(raw.offset)) return `ops[${idx}].offset must be a non-negative integer`;
			if (raw.newId !== undefined && !isNonEmptyString(raw.newId))
				return `ops[${idx}].newId must be a non-empty string`;
			return null;
		case 'mergeBlocks':
			if (!isNonEmptyString(raw.from)) return `ops[${idx}].from must be a non-empty string`;
			if (!isNonEmptyString(raw.into)) return `ops[${idx}].into must be a non-empty string`;
			return null;
		default:
			return `ops[${idx}]: unsupported op "${raw.op}"`;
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

const collectSpecIds = (spec: BlockSpec, out: Set<BlockId>): void => {
	if (spec.id) out.add(spec.id);
	for (const c of spec.children ?? []) collectSpecIds(c, out);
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
	let access: RoomAccess = options.initialAccess ?? 'write';
	let tokenSource = options.token;
	let latestToken = typeof options.token === 'string' ? options.token : undefined;

	const updateListeners = new Set<() => void>();
	if (options.onUpdate) updateListeners.add(options.onUpdate);
	const emitUpdate = () => {
		if (destroyed) return;
		for (const fn of [...updateListeners]) fn();
	};

	const setAccess = (next: RoomAccess) => {
		if (destroyed || next === access) return;
		access = next;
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
				if (session !== sess) return;
				if (reason === READ_ONLY_DENIAL) setAccess('read');
			});
			provider.on('synced', (ok) => {
				if (session !== sess || !ok) return;
				settleReadyOk();
				if (provider!.saved) flushSavedWaiters();
			});
			provider.on('saved', (state) => {
				if (session !== sess) return;
				if (state.saved || state.unsaved === 0) flushSavedWaiters();
			});
			provider.on('expired', () => {
				if (session !== sess || destroyed) return;
				if (typeof tokenSource === 'function') {
					resolveTokenAsync(tokenSource, (t) => {
						if (session === sess) applyTokenToProvider(provider, t);
					});
				}
			});
			provider.on('refused', (refusal) => {
				if (session !== sess || destroyed) return;
				if (refusal.code === CLOSE.reseeded) {
					sess.reseeding = true;
					const next = createSession();
					session = next;
					sess.destroy();
					dialSession(next);
					options.onReseed?.();
					return;
				}
				sess.refusedHandled = true;
				settleReadyErr(refusal);
				rejectSavedWaiters(refusal);
				options.onRefused?.({ code: refusal.code, reason: refusal.reason });
			});
			provider.on('failed', (error) => {
				if (session !== sess || sess.reseeding || sess.refusedHandled) return;
				const err = error instanceof Error ? error : new Error(String(error));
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
				(err) => {
					if (session !== sess || destroyed) return;
					const error = err instanceof Error ? err : new Error(String(err));
					settleReadyErr(error);
					rejectSavedWaiters(error);
				}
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
		expects: readonly AgentExpect[]
	): { ok: true } | { ok: false; blockId: BlockId; error: string } => {
		for (const ex of expects) {
			if (!session.backend.block(ex.blockId)) {
				return {
					ok: false,
					blockId: ex.blockId,
					error: `Expected block "${ex.blockId}" no longer exists`
				};
			}
			const actual = session.backend.textOf(ex.blockId);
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

	const read = (): JsonDoc => (destroyed ? { children: [] } : session.backend.toJSON());

	const readBlock = (blockId: BlockId): BlockSpec | null => {
		if (destroyed || !isNonEmptyString(blockId)) return null;
		return blockToSpec(session.backend, blockId, true);
	};

	const apply = (
		ops: readonly AgentOp[],
		opts?: { expect?: AgentExpect | readonly AgentExpect[] }
	): AgentWriteResult => {
		if (destroyed) return { ok: false, reason: 'destroyed', error: 'Agent peer is destroyed' };
		if (access !== 'write') {
			return {
				ok: false,
				reason: 'readonly',
				error: `Direct write requires "write" access (current: "${access}")`
			};
		}
		const opsErr = validateOps(ops);
		if (opsErr) return { ok: false, reason: 'invalid-input', error: opsErr };
		const expRes = validateExpectInput(opts?.expect);
		if (!expRes.ok) return { ok: false, reason: 'invalid-input', error: expRes.error };
		const expCheck = checkExpects(expRes.list);
		if (!expCheck.ok) {
			return { ok: false, reason: 'stale', blockId: expCheck.blockId, error: expCheck.error };
		}
		if (!ops.length) return { ok: true, changed: [] };

		const { backend } = session;
		const created = new Set<BlockId>();
		const deleted = new Set<BlockId>();
		const isAlive = (id: BlockId): boolean =>
			!deleted.has(id) && (created.has(id) || backend.block(id) !== undefined);
		const txOps: Op[] = [];

		for (const op of ops) {
			switch (op.op) {
				case 'insertText':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					txOps.push({
						op: 'splice',
						block: op.blockId,
						offset: op.offset,
						del: 0,
						ins: op.text,
						...(op.marks ? { marks: op.marks } : {})
					});
					break;
				case 'deleteText':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					txOps.push({
						op: 'splice',
						block: op.blockId,
						offset: op.offset,
						del: op.length
					});
					break;
				case 'replaceText':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					txOps.push({
						op: 'splice',
						block: op.blockId,
						offset: op.offset,
						del: op.length,
						ins: op.text,
						...(op.marks ? { marks: op.marks } : {})
					});
					break;
				case 'formatText':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					txOps.push({
						op: 'format',
						block: op.blockId,
						offset: op.offset,
						len: op.length,
						marks: op.marks
					});
					break;
				case 'insertBlock': {
					const parent = op.parentId ?? null;
					if (parent !== null && !isAlive(parent)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: parent,
							error: `Parent block "${parent}" not found`
						};
					}
					const explicitIds = new Set<BlockId>();
					collectSpecIds(op.block, explicitIds);
					for (const bid of explicitIds) {
						if (isAlive(bid) || session.facade.hasBlock(bid)) {
							return {
								ok: false,
								reason: 'refused',
								blockId: bid,
								error: `Block "${bid}" already exists`
							};
						}
					}
					const withIds = assignSpecIds(op.block, created);
					txOps.push({ op: 'insert', parent, index: op.index, blocks: [withIds] });
					break;
				}
				case 'deleteBlock':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					deleted.add(op.blockId);
					txOps.push({ op: 'remove', ids: [op.blockId] });
					break;
				case 'setBlockType':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					txOps.push({
						op: 'patch',
						target: op.blockId,
						type: op.type,
						...(op.data ? { data: op.data } : {})
					});
					break;
				case 'updateBlockData':
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					txOps.push({ op: 'patch', target: op.blockId, data: op.data });
					break;
				case 'splitBlock': {
					if (!isAlive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					const newId = op.newId ?? nextId('b');
					if (isAlive(newId) || session.facade.hasBlock(newId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: newId,
							error: `Split target block "${newId}" already exists`
						};
					}
					created.add(newId);
					txOps.push({ op: 'split', block: op.blockId, offset: op.offset, newId });
					break;
				}
				case 'mergeBlocks':
					if (!isAlive(op.from)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.from,
							error: `Block "${op.from}" not found`
						};
					}
					if (!isAlive(op.into)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.into,
							error: `Block "${op.into}" not found`
						};
					}
					if (op.from === op.into) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.from,
							error: 'Cannot merge a block into itself'
						};
					}
					deleted.add(op.from);
					txOps.push({ op: 'merge', from: op.from, into: op.into });
					break;
			}
		}

		const report = backend.commit(txOps, 'ai-agent');
		const changed = new Set<BlockId>();
		if (report) {
			for (const id of report.dirty) changed.add(id);
			for (const id of report.removed) changed.add(id);
		}
		return { ok: true, changed: [...changed] };
	};

	const propose = (
		ops: readonly AgentOp[],
		opts?: {
			suggestionId?: string;
			label?: string;
			expect?: AgentExpect | readonly AgentExpect[];
		}
	): AgentProposeResult => {
		if (destroyed) return { ok: false, reason: 'destroyed', error: 'Agent peer is destroyed' };
		if (access !== 'write' && access !== 'suggest') {
			return {
				ok: false,
				reason: 'readonly',
				error: `Proposing requires "write" or "suggest" access (current: "${access}")`
			};
		}
		if (opts?.suggestionId !== undefined && !isNonEmptyString(opts.suggestionId)) {
			return {
				ok: false,
				reason: 'invalid-input',
				error: 'suggestionId must be a non-empty string'
			};
		}
		if (opts?.label !== undefined && typeof opts.label !== 'string') {
			return { ok: false, reason: 'invalid-input', error: 'label must be a string' };
		}
		const opsErr = validateOps(ops);
		if (opsErr) return { ok: false, reason: 'invalid-input', error: opsErr };
		const expRes = validateExpectInput(opts?.expect);
		if (!expRes.ok) return { ok: false, reason: 'invalid-input', error: expRes.error };
		const expCheck = checkExpects(expRes.list);
		if (!expCheck.ok) {
			return { ok: false, reason: 'stale', blockId: expCheck.blockId, error: expCheck.error };
		}

		const { doc, facade, suggest } = session;

		// Validate reusable suggestionId before opening or mutating anything.
		let existingRec: SuggestionRecord | undefined;
		if (opts?.suggestionId !== undefined) {
			const found = suggest.records().find((r) => r.id === opts.suggestionId);
			if (found) {
				if (!suggest.writers.has(found.writer)) {
					return {
						ok: false,
						reason: 'refused',
						error: `Suggestion "${opts.suggestionId}" belongs to another writer`
					};
				}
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
				const rec = recs.find((r) => r.id === ch.suggestion);
				return !!rec && isOwnRecord(rec);
			});
		};

		const isSplitBorn = (id: BlockId): boolean => {
			const s = facade.part.view().own.streamOf(id);
			return !!s && s.home !== id;
		};

		const isOwnCreatedBlock = (id: BlockId): boolean => isOwnPendingBlock(id) && !isSplitBorn(id);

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

		// Pre-validate every op before opening a suggestion record so refused ops never leak empty records.
		const willCreateFresh = new Set<BlockId>();
		const willSplit = new Map<BlockId, BlockId>();
		const willExist = (id: BlockId): boolean => willCreateFresh.has(id) || willSplit.has(id);
		const isTargetLive = (id: BlockId): boolean => willExist(id) || facade.isVisibleBlock(id);
		const canMergePlanned = (from: BlockId, into: BlockId): boolean =>
			willCreateFresh.has(from) ||
			isOwnCreatedBlock(from) ||
			willSplit.get(from) === into ||
			(isOwnPendingBlock(from) && isSplitBorn(from) && into === sourceOf(from));

		const plannedSplits = new Map<number, BlockId>();
		for (let i = 0; i < ops.length; i++) {
			const op = ops[i]!;
			switch (op.op) {
				case 'insertText':
				case 'deleteText':
				case 'replaceText':
				case 'formatText':
					if (!isTargetLive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					break;
				case 'insertBlock': {
					const parent = op.parentId ?? null;
					if (parent !== null) {
						if (!isTargetLive(parent)) {
							return {
								ok: false,
								reason: 'refused',
								blockId: parent,
								error: `Parent block "${parent}" not found`
							};
						}
						if (!willExist(parent) && facade.isVoid(parent)) {
							return {
								ok: false,
								reason: 'refused',
								blockId: parent,
								error: `Cannot insert children under void block "${parent}"`
							};
						}
					}
					const explicitIds = new Set<BlockId>();
					collectSpecIds(op.block, explicitIds);
					for (const bid of explicitIds) {
						if (willExist(bid) || facade.hasBlock(bid)) {
							return {
								ok: false,
								reason: 'refused',
								blockId: bid,
								error: `Block "${bid}" already exists`
							};
						}
					}
					for (const bid of explicitIds) willCreateFresh.add(bid);
					break;
				}
				case 'deleteBlock':
					if (!isTargetLive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					break;
				case 'setBlockType': {
					if (!isTargetLive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					if (!willExist(op.blockId) && !isOwnPendingBlock(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Cannot propose setBlockType on existing non-pending block "${op.blockId}"`
						};
					}
					if (
						(willSplit.has(op.blockId) || isSplitBorn(op.blockId)) &&
						!facade.part.rendersContentOf(op.type)
					) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Cannot retype split-born block "${op.blockId}" to non-content type "${op.type}"`
						};
					}
					break;
				}
				case 'updateBlockData':
					if (!isTargetLive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					if (!willExist(op.blockId) && !isOwnPendingBlock(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Cannot propose updateBlockData on existing non-pending block "${op.blockId}"`
						};
					}
					break;
				case 'splitBlock': {
					if (!isTargetLive(op.blockId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.blockId,
							error: `Block "${op.blockId}" not found`
						};
					}
					if (!willExist(op.blockId)) {
						const type = facade.blockTypeOf(op.blockId);
						if (
							facade.isVoid(op.blockId) ||
							facade.isTableCell(op.blockId) ||
							(type !== undefined && !facade.part.rendersContentOf(type))
						) {
							return {
								ok: false,
								reason: 'refused',
								blockId: op.blockId,
								error: `Block "${op.blockId}" cannot be split`
							};
						}
						if (facade.childrenIds(op.blockId).length > 0) {
							return {
								ok: false,
								reason: 'refused',
								blockId: op.blockId,
								error: `Cannot propose splitBlock on block "${op.blockId}" with children`
							};
						}
					}
					const newId = op.newId ?? nextId('b');
					if (willExist(newId) || facade.hasBlock(newId)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: newId,
							error: `Split target block "${newId}" already exists`
						};
					}
					willSplit.set(newId, op.blockId);
					plannedSplits.set(i, newId);
					break;
				}
				case 'mergeBlocks':
					if (!isTargetLive(op.from)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.from,
							error: `Block "${op.from}" not found`
						};
					}
					if (!isTargetLive(op.into)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.into,
							error: `Block "${op.into}" not found`
						};
					}
					if (op.from === op.into || !canMergePlanned(op.from, op.into)) {
						return {
							ok: false,
							reason: 'refused',
							blockId: op.from,
							error: `Cannot propose mergeBlocks from "${op.from}" into "${op.into}"`
						};
					}
					break;
			}
		}

		// Stamp schema metadata on a brand-new uninitialized doc when writing with full access.
		if (access === 'write' && !facade.isInitialized()) {
			doc.transact(() => stampSchema(doc));
		}

		// Open or reuse the suggestion record (always tagged with `via: 'ai'`).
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

		if (!ops.length) {
			return { ok: true, suggestionId: rec.id, changed: [] };
		}

		// Track proposed-deleted spans within this batch so sequential logical offsets stay aligned.
		const keptSpans = new Map<BlockId, Span[]>();
		const toDisplay = (b: BlockId, off: number, end = false): number => {
			let d = off;
			for (const [st, ln] of keptSpans.get(b) ?? []) {
				if (end ? d > st : d >= st) d += ln;
				else break;
			}
			return d;
		};
		const setSpans = (b: BlockId, raw: Span[]): void => {
			raw.sort((x, y) => x[0] - y[0]);
			const out: Span[] = [];
			for (const [st, ln] of raw) {
				if (ln <= 0) continue;
				const prev = out.at(-1);
				if (prev && prev[0] + prev[1] >= st)
					prev[1] = Math.max(prev[0] + prev[1], st + ln) - prev[0];
				else out.push([st, ln]);
			}
			if (out.length) keptSpans.set(b, out);
			else keptSpans.delete(b);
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

		const changed = new Set<BlockId>();
		let refused: { blockId?: BlockId; error: string } | null = null;

		const runPlan = (p: Prepared, blockId?: BlockId, allowEmpty = false): boolean => {
			if (!('writes' in p)) {
				refused = { ...(blockId ? { blockId } : {}), error: p.reason ?? 'Operation refused' };
				return false;
			}
			if (allowEmpty && !p.writes.length) return true;
			const applied = suggest.apply(rec.id, p, rec.writer);
			if (applied.result.status === 'refused') {
				refused = {
					...(blockId ? { blockId } : {}),
					error: applied.result.reason ?? 'Operation refused in suggest mode'
				};
				return false;
			}
			return true;
		};

		const applyTextSplice = (
			blk: BlockId,
			offset: number,
			delLen: number,
			insText: string,
			marks?: Marks
		): boolean => {
			if (!facade.isVisibleBlock(blk)) {
				refused = { blockId: blk, error: `Block "${blk}" not found` };
				return false;
			}
			const curLen = facade.displayLength(blk);
			const dOff = clamp0(toDisplay(blk, offset), curLen);
			const dEnd =
				delLen > 0 ? Math.max(dOff, clamp0(toDisplay(blk, offset + delLen, true), curLen)) : dOff;
			const del = dEnd - dOff;
			const hasIns = insText.length > 0;
			if (del <= 0 && !hasIns) return true;

			const steps: PlanStep[] = [];
			if (del > 0) {
				steps.push({ op: 'deleteText', id: blk, offset: dOff, length: del });
			}
			if (hasIns) {
				const norm = marks ? normalizeMarksForCrdt(marks) : undefined;
				steps.push({
					op: 'insertText',
					id: blk,
					offset: dOff,
					text: insText,
					...(norm && hasKeys(norm) ? { marks: norm } : {})
				});
			}
			const plan: Plan = {
				ids: [blk],
				writes: steps,
				effect: effectOf(steps),
				version: facade.runsView.version(),
				...(hasIns ? { at: { block: blk, offset: dOff + insText.length } } : {})
			};
			const res = suggest.apply(rec.id, plan, rec.writer);
			if (res.result.status === 'refused') {
				refused = {
					blockId: blk,
					error: res.result.reason ?? 'Text operation refused in suggest mode'
				};
				return false;
			}
			const actualDel = Math.max(0, curLen + insText.length - facade.displayLength(blk));
			updateKept(blk, dOff, del, actualDel, Math.max(0, del - actualDel), insText.length);
			changed.add(blk);
			return true;
		};

		facade.transact(() => {
			for (let i = 0; i < ops.length; i++) {
				if (refused !== null) break;
				const op = ops[i]!;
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
						if (!facade.isVisibleBlock(blk)) {
							refused = { blockId: blk, error: `Block "${blk}" not found` };
							break;
						}
						if (op.length <= 0 || !hasKeys(op.marks)) break;
						const curLen = facade.displayLength(blk);
						const dFrom = clamp0(toDisplay(blk, op.offset), curLen);
						const dLen =
							Math.max(dFrom, clamp0(toDisplay(blk, op.offset + op.length, true), curLen)) - dFrom;
						if (dLen <= 0) break;
						const norm = normalizeMarksForCrdt(op.marks);
						if (!hasKeys(norm)) break;
						const directPlan = facade.prepare.formatRange(blk, dFrom, dLen, norm);
						let formattedDirectly = false;
						if ('writes' in directPlan) {
							formattedDirectly =
								!directPlan.writes.length ||
								suggest.apply(rec.id, directPlan, rec.writer).result.status !== 'refused';
						}
						if (!formattedDirectly) {
							const s: DocAnchor | null = facade.anchorAt(blk, dFrom, 'right');
							const e: DocAnchor | null = facade.anchorAt(blk, dFrom + dLen, 'left');
							const recNode = doc.get(SUGGEST_ROOT).getAttr(rec.id);
							if (!s || !e || !isNodeLike(recNode)) {
								refused = { blockId: blk, error: 'Unable to anchor format suggestion' };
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
						changed.add(blk);
						break;
					}
					case 'insertBlock': {
						const addedIds = new Set<BlockId>();
						const spec = toCrdtSpec(op.block, addedIds);
						const p = facade.prepare.insertBlocks(
							{ parent: op.parentId ?? null, index: op.index },
							[spec]
						);
						if (!runPlan(p, spec.id)) break;
						for (const id of addedIds) changed.add(id);
						break;
					}
					case 'deleteBlock': {
						const p = facade.prepare.deleteBlock(op.blockId, { keepChildren: false });
						if (!runPlan(p, op.blockId)) break;
						changed.add(op.blockId);
						break;
					}
					case 'setBlockType': {
						const typePlan = facade.prepare.setBlockType(op.blockId, op.type);
						if (!runPlan(typePlan, op.blockId, true)) break;
						if (op.data) {
							const dataPlan = facade.prepare.patchData(op.blockId, toDataPatches(op.data));
							if (!runPlan(dataPlan, op.blockId, true)) break;
						}
						changed.add(op.blockId);
						break;
					}
					case 'updateBlockData': {
						const dataPlan = facade.prepare.patchData(op.blockId, toDataPatches(op.data));
						if (!runPlan(dataPlan, op.blockId, true)) break;
						changed.add(op.blockId);
						break;
					}
					case 'splitBlock': {
						if (!facade.isVisibleBlock(op.blockId)) {
							refused = { blockId: op.blockId, error: `Block "${op.blockId}" not found` };
							break;
						}
						const newId = plannedSplits.get(i) ?? op.newId ?? nextId('b');
						const dOff = clamp0(toDisplay(op.blockId, op.offset), facade.displayLength(op.blockId));
						const p = facade.prepare.splitBlock(op.blockId, dOff, newId);
						if (!runPlan(p, op.blockId)) break;
						splitKept(op.blockId, dOff, newId);
						changed.add(op.blockId);
						changed.add(newId);
						break;
					}
					case 'mergeBlocks': {
						const intoLenBefore = facade.isVisibleBlock(op.into)
							? facade.displayLength(op.into)
							: 0;
						const fromSpans = keptSpans.get(op.from);
						const p = facade.prepare.mergeBlocks(op.from, op.into);
						if (!runPlan(p, op.from)) break;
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

		if (refused !== null) {
			const r = refused as { blockId?: BlockId; error: string };
			return {
				ok: false,
				reason: 'refused',
				...(r.blockId ? { blockId: r.blockId } : {}),
				error: r.error
			};
		}

		return { ok: true, suggestionId: rec.id, changed: [...changed] };
	};

	const listSuggestions = (): readonly SuggestionRecord[] =>
		destroyed ? [] : session.suggest.records();

	const pendingChanges = (): readonly SuggestedChange[] =>
		destroyed ? [] : session.suggest.changes();

	const waitForSaved = (timeoutMs = 10_000): Promise<void> => {
		if (!options.url) return Promise.resolve();
		if (destroyed) return Promise.reject(new Error('Agent peer is destroyed'));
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
			return Boolean(!destroyed && session.provider?.wsconnected);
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

const EXPECT_ITEM_SCHEMA = {
	type: 'object',
	properties: {
		blockId: { type: 'string', minLength: 1 },
		text: { type: 'string' }
	},
	required: ['blockId', 'text'],
	additionalProperties: false
} as const;

const EXPECT_SCHEMA = {
	oneOf: [EXPECT_ITEM_SCHEMA, { type: 'array', items: EXPECT_ITEM_SCHEMA }]
} as const;

const BLOCK_SPEC_SCHEMA = {
	type: 'object',
	properties: {
		id: { type: 'string', minLength: 1 },
		type: { type: 'string', minLength: 1 },
		data: { type: 'object', additionalProperties: true },
		runs: {
			type: 'array',
			items: {
				oneOf: [
					{
						type: 'object',
						properties: {
							text: { type: 'string' },
							marks: { type: 'object', additionalProperties: true }
						},
						required: ['text'],
						additionalProperties: false
					},
					{
						type: 'object',
						properties: {
							atom: { const: true },
							id: { type: 'string' },
							type: { type: 'string', minLength: 1 },
							data: { type: 'object', additionalProperties: true }
						},
						required: ['atom', 'type'],
						additionalProperties: false
					}
				]
			}
		},
		children: { type: 'array', items: { type: 'object' } }
	},
	required: ['type'],
	additionalProperties: false
} as const;

const AGENT_OP_SCHEMA = {
	oneOf: [
		{
			type: 'object',
			properties: {
				op: { const: 'insertText' },
				blockId: { type: 'string', minLength: 1 },
				offset: { type: 'integer', minimum: 0 },
				text: { type: 'string' },
				marks: { type: 'object', additionalProperties: true }
			},
			required: ['op', 'blockId', 'offset', 'text'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'deleteText' },
				blockId: { type: 'string', minLength: 1 },
				offset: { type: 'integer', minimum: 0 },
				length: { type: 'integer', minimum: 0 }
			},
			required: ['op', 'blockId', 'offset', 'length'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'replaceText' },
				blockId: { type: 'string', minLength: 1 },
				offset: { type: 'integer', minimum: 0 },
				length: { type: 'integer', minimum: 0 },
				text: { type: 'string' },
				marks: { type: 'object', additionalProperties: true }
			},
			required: ['op', 'blockId', 'offset', 'length', 'text'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'formatText' },
				blockId: { type: 'string', minLength: 1 },
				offset: { type: 'integer', minimum: 0 },
				length: { type: 'integer', minimum: 0 },
				marks: { type: 'object', additionalProperties: true }
			},
			required: ['op', 'blockId', 'offset', 'length', 'marks'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'insertBlock' },
				parentId: { type: ['string', 'null'] },
				index: { type: 'integer', minimum: 0 },
				block: BLOCK_SPEC_SCHEMA
			},
			required: ['op', 'index', 'block'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'deleteBlock' },
				blockId: { type: 'string', minLength: 1 }
			},
			required: ['op', 'blockId'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'setBlockType' },
				blockId: { type: 'string', minLength: 1 },
				type: { type: 'string', minLength: 1 },
				data: { type: 'object', additionalProperties: true }
			},
			required: ['op', 'blockId', 'type'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'updateBlockData' },
				blockId: { type: 'string', minLength: 1 },
				data: { type: 'object', additionalProperties: true }
			},
			required: ['op', 'blockId', 'data'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'splitBlock' },
				blockId: { type: 'string', minLength: 1 },
				offset: { type: 'integer', minimum: 0 },
				newId: { type: 'string', minLength: 1 }
			},
			required: ['op', 'blockId', 'offset'],
			additionalProperties: false
		},
		{
			type: 'object',
			properties: {
				op: { const: 'mergeBlocks' },
				from: { type: 'string', minLength: 1 },
				into: { type: 'string', minLength: 1 }
			},
			required: ['op', 'from', 'into'],
			additionalProperties: false
		}
	]
} as const;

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
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false
		},
		execute: () => peer.read()
	},
	{
		name: 'edytor_read_block',
		description: 'Read a single block (with its runs and subtree) by blockId, or null if absent.',
		inputSchema: {
			type: 'object',
			properties: {
				blockId: { type: 'string', minLength: 1, description: 'ID of the block to read.' }
			},
			required: ['blockId'],
			additionalProperties: false
		},
		execute: (input: unknown) => {
			if (!isPlainObject(input) || !isNonEmptyString(input.blockId)) {
				return {
					ok: false,
					reason: 'invalid-input' as const,
					error: 'Input must be an object with a non-empty string "blockId"'
				};
			}
			return peer.readBlock(input.blockId);
		}
	},
	{
		name: 'edytor_apply',
		description:
			'Apply one or more atomic operations directly to the document (requires write access). Supports optimistic concurrency checks via expect.',
		inputSchema: {
			type: 'object',
			properties: {
				ops: { type: 'array', items: AGENT_OP_SCHEMA },
				expect: EXPECT_SCHEMA
			},
			required: ['ops'],
			additionalProperties: false
		},
		execute: (input: unknown): AgentWriteResult => {
			if (!isPlainObject(input)) {
				return { ok: false, reason: 'invalid-input', error: 'Input must be a JSON object' };
			}
			const opsErr = validateOps(input.ops);
			if (opsErr) return { ok: false, reason: 'invalid-input', error: opsErr };
			const expRes = validateExpectInput(input.expect);
			if (!expRes.ok) return { ok: false, reason: 'invalid-input', error: expRes.error };
			return peer.apply(
				input.ops as readonly AgentOp[],
				input.expect !== undefined ? { expect: expRes.list } : undefined
			);
		}
	},
	{
		name: 'edytor_propose',
		description:
			'Propose one or more operations as a tracked CRDT suggestion attributed to the AI agent (works with both write and suggest access).',
		inputSchema: {
			type: 'object',
			properties: {
				ops: { type: 'array', items: AGENT_OP_SCHEMA },
				suggestionId: {
					type: 'string',
					minLength: 1,
					description: 'Optional existing suggestion ID to append chunks to, or custom ID to open.'
				},
				label: { type: 'string', description: 'Optional human-readable label for the suggestion.' },
				expect: EXPECT_SCHEMA
			},
			required: ['ops'],
			additionalProperties: false
		},
		execute: (input: unknown): AgentProposeResult => {
			if (!isPlainObject(input)) {
				return { ok: false, reason: 'invalid-input', error: 'Input must be a JSON object' };
			}
			const opsErr = validateOps(input.ops);
			if (opsErr) return { ok: false, reason: 'invalid-input', error: opsErr };
			if (input.suggestionId !== undefined && !isNonEmptyString(input.suggestionId)) {
				return {
					ok: false,
					reason: 'invalid-input',
					error: '"suggestionId" must be a non-empty string'
				};
			}
			if (input.label !== undefined && typeof input.label !== 'string') {
				return { ok: false, reason: 'invalid-input', error: '"label" must be a string' };
			}
			const expRes = validateExpectInput(input.expect);
			if (!expRes.ok) return { ok: false, reason: 'invalid-input', error: expRes.error };
			return peer.propose(input.ops as readonly AgentOp[], {
				...(input.suggestionId !== undefined ? { suggestionId: input.suggestionId } : {}),
				...(input.label !== undefined ? { label: input.label } : {}),
				...(input.expect !== undefined ? { expect: expRes.list } : {})
			});
		}
	},
	{
		name: 'edytor_list_suggestions',
		description: 'List all suggestion records currently stored in the document.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false
		},
		execute: () => peer.listSuggestions()
	}
];
