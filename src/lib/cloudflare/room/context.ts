/**
 * The room's explicit context: what every part of an attached document
 * shares — the Durable Object state, the options, the live document and
 * its facade, the flags of what is running, the counters and diagnostics —
 * and the primitives each part uses (log a refusal, send, broadcast, close
 * a socket). Each part (`storage`, `scheduler`, `admission`, …) is one
 * module under `room/`, wired by `AttachedDocument` (`DocumentRoom.ts`);
 * a part reaches another only through this context.
 */
import { Y } from '../../crdt/engine.js';
import * as E from '../../crdt/protocol.js';
import { CLOSE } from '../../crdt/providers/room.js';
import { asEngineDoc } from '../../crdt/structs.js';
import { suggestionsOf, type SuggestedChange } from '../../crdt/doc/suggest.js';
import { defaultSemantics, facadeConfigOf, semanticsDigest } from '../../crdt/semantics.js';
import { toRuns, withoutMarkSuggestions, type JsonDoc } from '../../crdt/v9/json.js';
import type {
	DocumentSemanticsConfig,
	EdytorDoc,
	JSONBlock,
	JSONDoc,
	YDoc
} from '../../crdt/index.js';
import { jsonEquals } from '../../utils/json.js';
import type {
	AttachRoomOptions,
	AttachedDocument,
	Refusal,
	RoomLogEntry,
	Timing
} from '../DocumentRoom.js';
import { MAX_REFUSALS, ROOM_ORIGIN, SOCKET_TAG, STALE_TAG, noTimers } from './shared.js';
import type { RoomAccess } from './access.js';
import type { Admission } from './admission.js';
import type { RoomComments } from './comments.js';
import type { RoomHistory } from './history.js';
import type { RoomMoves } from './moves.js';
import type { RoomPresence } from './presence.js';
import type { RoomPurge } from './purge.js';
import type { RoomReseed } from './reseed.js';
import type { ReplicaRegistry } from './replicas.js';
import type { Scheduler } from './scheduler.js';
import type { RoomStorage } from './storage.js';
import type { RoomValidation } from './validation.js';

/** The engine API the room is built on (the Worker-safe CRDT entry). */
export const crdt = E.bindCrdt(Y);
export const sync = crdt.sync;

/** A decoded update, and its parts. */
export type Decoded = ReturnType<typeof Y.decodeUpdate>;
export type Struct = Decoded['structs'][number];
export type Item = InstanceType<typeof Y.Item>;

/** A day, in ms: the purge task's period. */
export const DAY = 86_400_000;

/** The 1011 close of a storage fault: the provider redials and resends. */
export const STORAGE_FAILURE = 'storage failure';

/** A positive integer knob (`fallback` otherwise), at most `max`. */
export const knob = (value: unknown, fallback: number, max = fallback) => {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};

export const now = (): number =>
	typeof performance !== 'undefined' && typeof performance.now === 'function'
		? performance.now()
		: Date.now();

const timing = (): Timing => ({ count: 0, totalMs: 0, maxMs: 0, lastMs: 0 });
export const tally = (t: Timing, ms: number) => {
	t.count++;
	t.totalMs += ms;
	t.maxMs = Math.max(t.maxMs, ms);
	t.lastMs = ms;
};

const utf8Encoder = new TextEncoder();
export const encodeJSON = (value: unknown) => utf8Encoder.encode(JSON.stringify(value));

type ContentItem = NonNullable<JSONBlock['content']>[number];
type TextItem = Extract<ContentItem, { text: string }>;

const isTextItem = (item: ContentItem): item is TextItem =>
	typeof item === 'object' && item !== null && 'text' in item && typeof item.text === 'string';

const stripContentSpans = (
	content: ContentItem[],
	rawSpans: Array<[number, number]>
): ContentItem[] => {
	rawSpans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const spans: Array<[number, number]> = [];
	for (const [s, e] of rawSpans) {
		if (e <= s) continue;
		const last = spans[spans.length - 1];
		if (last && s <= last[1]) {
			if (e > last[1]) last[1] = e;
		} else {
			spans.push([s, e]);
		}
	}
	if (spans.length === 0) return content;
	const out: ContentItem[] = [];
	let pos = 0;
	let si = 0;
	const pushText = (text: string, marks: TextItem['marks']) => {
		if (text.length === 0) return;
		const prev = out[out.length - 1];
		if (prev && isTextItem(prev) && jsonEquals(prev.marks ?? null, marks ?? null)) {
			prev.text += text;
		} else {
			out.push(marks !== undefined ? { text, marks } : { text });
		}
	};
	for (const item of content) {
		const isText = isTextItem(item);
		const width = isText ? item.text.length : 1;
		const end = pos + width;
		while (si < spans.length && spans[si][1] <= pos) si++;
		if (si >= spans.length || spans[si][0] >= end) {
			if (isText) pushText(item.text, item.marks);
			else out.push(item);
		} else if (isText) {
			let cur = pos;
			let j = si;
			while (j < spans.length && spans[j][0] < end) {
				const [s, e] = spans[j];
				if (s > cur) pushText(item.text.slice(cur - pos, s - pos), item.marks);
				if (e > cur) cur = e;
				if (cur >= end) break;
				j++;
			}
			if (cur < end) pushText(item.text.slice(cur - pos), item.marks);
		}
		// Atom covered by a span is dropped.
		pos = end;
	}
	return out;
};

/**
 * Project the base JSON (pending suggestions rejected) directly from `toJSON({ suggestions: true })`
 * without cloning `Y.Doc` or building a second `RunView` index. Falls back to `null` (clone path)
 * for `'split'` suggestions or pending blocks holding non-pending children.
 */
const projectBaseJSON = (
	facade: EdytorDoc,
	pending: readonly SuggestedChange[]
): JSONDoc | null => {
	const omitBlocks = new Set<string>();
	const stripSpans = new Map<string, Array<[number, number]>>();
	for (const change of pending) {
		if (change.kind === 'split') return null;
		if (change.kind === 'block') {
			omitBlocks.add(change.block);
		} else if (change.kind === 'insert') {
			let list = stripSpans.get(change.block);
			if (!list) stripSpans.set(change.block, (list = []));
			list.push([change.offset, change.offset + change.length]);
		}
	}
	const raw = facade.toJSON({ suggestions: true });
	if (omitBlocks.size === 0 && stripSpans.size === 0) return raw;
	const allOmitted = (block: JSONBlock): boolean => {
		if (block.id === undefined || !omitBlocks.has(block.id)) return false;
		if (block.children) {
			for (const child of block.children) if (!allOmitted(child)) return false;
		}
		return true;
	};
	const filterBlocks = (blocks: JSONBlock[], depth: number): JSONBlock[] | null => {
		const out: JSONBlock[] = [];
		for (const block of blocks) {
			if (block.id !== undefined && omitBlocks.has(block.id)) {
				// Nested pending blocks inside structural shells (columns/tables) fall back to exact clone so settleShells runs.
				if (depth > 0 || !allOmitted(block)) return null;
				continue;
			}
			const spans = block.id !== undefined ? stripSpans.get(block.id) : undefined;
			let content = block.content;
			if (spans && content && content.length > 0) {
				content = stripContentSpans(content, spans);
			}
			let children = block.children;
			if (children && children.length > 0) {
				const nextChildren = filterBlocks(children, depth + 1);
				if (nextChildren === null) return null;
				children = nextChildren;
			}
			const next: JSONBlock = { type: block.type, id: block.id, data: block.data };
			if (content && content.length > 0) next.content = content;
			if (children && children.length > 0) next.children = children;
			out.push(next);
		}
		return out;
	};
	const children = filterBlocks(raw.children, 0);
	if (children === null) return null;
	return raw.data !== undefined ? { data: raw.data, children } : { children };
};

/** A semantics config as the facade's lookups — own keys only: block types come off the wire. */
const lookups = (semantics: DocumentSemanticsConfig) => facadeConfigOf(semantics);

/** The room's limits, resolved from its options (`AttachedDocument`'s public knobs). */
export type RoomLimits = Readonly<{
	maxRowBytes: number;
	maxFrameBytes: number;
	compactAfter: number;
	saveAfter: number;
	maxDocumentBytes: number;
	documentWarning: number;
	maxInboundFrameBytes: number;
	maxBufferedBytes: number;
	maxUpdatesPerSecond: number;
	maxPresenceBytes: number;
	maxPresencePerSecond: number;
	maxPresenceFanout: number;
}>;

/** The room's SQL tables, named from its `tablePrefix`. */
export type RoomTables = {
	rows: string;
	replicas: string;
	meta: string;
	epochs: string;
	editors: string;
	restore: string;
	moves: string;
	late: string;
	threads: string;
	comments: string;
	cuts: string;
};

/** The room's public diagnostics, kept on the `AttachedDocument` itself. */
export type RoomState = Pick<
	AttachedDocument,
	'failure' | 'presence' | 'refusals' | 'refusalCounts' | 'origin'
>;

/** The counters `metrics()` reads. */
const counters = () => ({
	compaction: { ...timing(), lastBytes: 0 },
	fold: timing(),
	fanOut: { messages: 0, bytes: 0 },
	history: { written: 0, skipped: 0, lastKey: null as string | null },
	purge: {
		runs: 0,
		horizon: null as number | null,
		removed: 0,
		emptied: 0,
		marks: 0,
		records: 0,
		claims: 0,
		merged: 0,
		released: 0,
		suggestions: 0
	},
	since: Date.now()
});

export class RoomContext {
	readonly ctx: DurableObjectState;
	readonly sql: SqlStorage;
	readonly options: AttachRoomOptions;
	readonly limits: RoomLimits;
	readonly tablePrefix: string;
	readonly tables: RoomTables;
	/** The room's clock (`now`). */
	readonly clock: () => number;
	/** The public diagnostics (`failure`, `presence`, `refusals`, `refusalCounts`, `origin`). */
	readonly state: RoomState;
	/** The counters `metrics()` reads. */
	readonly counters = counters();
	/** The live document (`null`: the stored container was refused, or could not be read). */
	live: YDoc | null = null;
	/** A failed append: the live doc holds what storage does not, until it is rebuilt. */
	unstored: unknown = null;
	/** Inside `transact`, its commit included (a nested call is refused but while `fn` runs). */
	transacting = false;
	/** Inside `transact`'s `fn`: a nested call joins the enclosing transaction. */
	running = false;
	/** Inside a client frame's apply, its events included: the frame's handler settles it. */
	handling = false;

	// The parts, wired by `AttachedDocument`.
	storage!: RoomStorage;
	scheduler!: Scheduler;
	admission!: Admission;
	replicas!: ReplicaRegistry;
	validation!: RoomValidation;
	history!: RoomHistory;
	purge!: RoomPurge;
	moves!: RoomMoves;
	presence!: RoomPresence;
	access!: RoomAccess;
	comments!: RoomComments;
	reseed!: RoomReseed;

	#_facade: EdytorDoc | null = null;
	#_lookups: ReturnType<typeof lookups> | null = null;
	#_digest: Record<string, string> | null = null;
	/** Monotonic counter bumped on every live doc mutation or replacement; gates cached SV / full Step2 frames. */
	docVersion = 0;
	#svCache: { doc: YDoc; version: number; bytes: Uint8Array } | null = null;

	constructor(
		ctx: DurableObjectState,
		options: AttachRoomOptions,
		limits: RoomLimits,
		state: RoomState
	) {
		this.ctx = ctx;
		this.options = options;
		this.limits = limits;
		this.state = state;
		this.sql = ctx.storage.sql;
		const prefix = options.tablePrefix ?? 'edytor_';
		if (!/^\w*$/.test(prefix)) throw new Error(`invalid table prefix ${prefix}`);
		this.tablePrefix = prefix;
		this.tables = {
			rows: `${prefix}rows`,
			replicas: `${prefix}replicas`,
			meta: `${prefix}meta`,
			epochs: `${prefix}epochs`,
			editors: `${prefix}editors`,
			restore: `${prefix}restore`,
			moves: `${prefix}moves`,
			late: `${prefix}late`,
			threads: `${prefix}threads`,
			comments: `${prefix}comments`,
			cuts: `${prefix}cuts`
		};
		this.clock = options.now ?? Date.now;
	}

	/** The room's id: its name (`getByName`), else the object's id. */
	get roomId(): string {
		return this.ctx.id.name ?? this.ctx.id.toString();
	}

	// ── The document ─────────────────────────────────────────────────────

	/** The room's block roles, read at first use (a subclass's fields exist by then). */
	get lookups(): ReturnType<typeof lookups> {
		return (this.#_lookups ??= lookups(this.options.semantics ?? defaultSemantics));
	}

	/** The digest of the room's block roles a client's advertised one is compared with. */
	get digest(): Record<string, string> {
		return (this.#_digest ??= semanticsDigest(this.options.semantics ?? defaultSemantics));
	}

	/**
	 * A facade over `doc` obeying the room's block roles (`semantics`), its
	 * shared suggestions built: its `toJSON()` leaves the pending ones out.
	 * With `actor`, its writes are that actor's (a rebase's: `room.reseed.rebase`).
	 */
	facadeOf(doc: YDoc, actor?: { id: string }): EdytorDoc {
		const config = actor ? { ...this.lookups, actor: () => actor } : this.lookups;
		const facade = crdt.doc.create(asEngineDoc(doc), config) as EdytorDoc;
		suggestionsOf(facade);
		return facade;
	}

	/**
	 * The facade over the live document. Read while the room is idle, it
	 * first drops a direct write whose append failed (`heal`).
	 */
	get facade(): EdytorDoc {
		noTimers(() => this.storage.heal());
		return (this.#_facade ??= this.facadeOf(this.requireDoc()));
	}

	/** Dispose of the facade over the live document (a new one is made at the next read). */
	disposeFacade() {
		if (this.#_facade !== null) {
			suggestionsOf(this.#_facade).dispose();
			this.#_facade.dispose();
			this.#_facade = null;
		}
	}

	/** Invalidate cached state vector / full Step2 frames after a live doc mutation or replacement. */
	invalidateDocCaches() {
		this.docVersion++;
		this.#svCache = null;
	}

	/** Encoded state vector of `doc`, cached across reads while `doc` is unchanged and has no skips/pending. */
	encodedSv(doc: YDoc): Uint8Array {
		if (
			this.#svCache !== null &&
			this.#svCache.doc === doc &&
			this.#svCache.version === this.docVersion &&
			doc.store.pendingStructs === null &&
			doc.store.skips.isEmpty()
		) {
			return this.#svCache.bytes;
		}
		const bytes = Y.encodeStateVector(doc);
		if (doc === this.live && doc.store.pendingStructs === null && doc.store.skips.isEmpty()) {
			this.#svCache = { doc, version: this.docVersion, bytes };
		}
		return bytes;
	}

	/** The document as JSON, leaving pending suggestions out without cloning `Y.Doc` when possible. */
	read(): JSONDoc;
	read(options: { schema: 9 }): JsonDoc;
	read(options?: { schema?: 8 }): JSONDoc;
	read(options?: { schema?: 8 | 9 }): JSONDoc | JsonDoc;
	read(options?: { schema?: 8 | 9 }): JSONDoc | JsonDoc {
		noTimers(() => this.storage.heal());
		const facade = this.facade;
		const pending = suggestionsOf(facade).changes();
		const base =
			pending.length === 0
				? facade.toJSON({ suggestions: true })
				: (projectBaseJSON(facade, pending) ?? facade.toJSON());
		return options?.schema === 9 ? withoutMarkSuggestions(toRuns(base)) : base;
	}

	requireDoc(): YDoc {
		if (this.live === null) throw this.state.failure ?? new Error('room has no document');
		return this.live;
	}

	/**
	 * Inside a room `transact` (its commit included), a client frame's apply
	 * or any transaction's events: a write now could not be stored before
	 * it returns, and a failed append belongs to what is being handled.
	 */
	get busy(): boolean {
		return this.transacting || this.handling || (this.live?._transactionCleanups.length ?? 0) > 0;
	}

	/** Run a frame's apply: nothing its listeners do heals it. */
	handle<T>(fn: () => T): T {
		this.handling = true;
		try {
			return fn();
		} finally {
			this.handling = false;
		}
	}

	/** A room transaction (`AttachedDocument.transact`). */
	transact<T>(fn: (facade: EdytorDoc) => T): T {
		if (this.running) return fn(this.facade);
		return noTimers(() => {
			if (this.busy) {
				throw new Error(
					'room transact inside another transaction or its change events: its write could not be stored before it returns; defer it (queueMicrotask)'
				);
			}
			this.storage.heal();
			const doc = this.requireDoc();
			this.history.closeSlotIfPast();
			if (!crdt.doc.isInitialized(asEngineDoc(doc))) this.facade.seed([]);
			let result!: T;
			let thrown = null as { error: unknown } | null;
			this.transacting = true;
			try {
				this.facade.transact(() => {
					this.running = true;
					try {
						result = fn(this.facade);
					} finally {
						this.running = false;
					}
				}, ROOM_ORIGIN);
			} catch (error) {
				thrown = { error };
			} finally {
				this.transacting = false;
			}
			// A failed append outranks fn's error: only the stored rows are kept.
			if (this.unstored !== null) {
				const error = this.unstored;
				this.storage.heal();
				throw error;
			}
			this.storage.compactIfDue();
			if (thrown !== null) throw thrown.error;
			return result;
		});
	}

	// ── Diagnostics ──────────────────────────────────────────────────────

	/** Log a refusal: the newest {@link MAX_REFUSALS} are kept, every reason is counted. */
	note(refusal: Refusal) {
		const { refusals, refusalCounts } = this.state;
		refusals.push(refusal);
		if (refusals.length > MAX_REFUSALS) refusals.shift();
		refusalCounts[refusal.reason] = (refusalCounts[refusal.reason] ?? 0) + 1;
	}

	/** Write one log entry — the `log` option's, `console.log` by default. */
	log(entry: RoomLogEntry) {
		const log = this.options.log;
		if (log === false) return;
		try {
			if (log) log(entry);
			else console.log(JSON.stringify(entry));
		} catch {
			// a log never fails the room
		}
	}

	// ── Sockets ──────────────────────────────────────────────────────────

	/** Send one frame — as chunks when it exceeds `maxFrameBytes` (bounded catch-up). */
	send(ws: WebSocket, bytes: Uint8Array) {
		for (const piece of E.chunkFrame(bytes, this.limits.maxFrameBytes)) ws.send(piece);
	}

	/** The open sockets of the current epoch: what the room relays to (`room.reseed.protocol`). */
	sockets(): WebSocket[] {
		const staleList = this.ctx.getWebSockets(STALE_TAG);
		const all = this.ctx.getWebSockets(SOCKET_TAG);
		if (staleList.length === 0) return all.filter((ws) => ws.readyState === WebSocket.OPEN);
		const stale = new Set(staleList);
		return all.filter((ws) => ws.readyState === WebSocket.OPEN && !stale.has(ws));
	}

	broadcast(bytes: Uint8Array, except: unknown, sockets: WebSocket[] = this.sockets()) {
		const pieces = E.chunkFrame(bytes, this.limits.maxFrameBytes);
		for (const ws of sockets) {
			if (ws === except) continue;
			try {
				for (const piece of pieces) ws.send(piece);
				this.counters.fanOut.messages += pieces.length;
				this.counters.fanOut.bytes += bytes.length;
			} catch {
				// a socket that died mid-broadcast gets its close event
			}
		}
	}

	close(ws: WebSocket, code: number, reason: string) {
		this.admission.forget(ws);
		try {
			ws.close(code, reason);
		} catch {
			// already closing
		}
	}

	/** A refused frame is dropped whole and its socket closed (1008 policy violation). */
	refuse(ws: WebSocket, refusal: Refusal) {
		this.note(refusal);
		this.presence.depart(ws);
		this.close(ws, CLOSE.refused, `refused: ${refusal.reason}`);
	}

	/**
	 * No document to serve: a container that cannot be restored is
	 * refused for good (1008, the provider stops dialing); a failed read of
	 * the rows or an `onLoad` that threw is retried at the next dial (1011,
	 * the provider redials).
	 */
	refuseContainer(ws: WebSocket) {
		if (!this.storage.retryable)
			return this.refuse(ws, { reason: 'container', detail: this.state.failure?.message });
		this.note({ reason: 'container', detail: this.state.failure?.message });
		this.close(ws, CLOSE.fault, 'room unavailable');
	}
}
