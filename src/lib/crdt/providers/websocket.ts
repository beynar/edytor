import * as decoding from '../bin.js';
import * as encoding from '../bin.js';
import { Awareness, removeAwarenessStates } from '../protocols/awareness.js';
import { IsolatedObservable } from '../protocols/observable.js';
import {
	messagePermissionDenied,
	messageAccess,
	messageEpoch,
	messageReadOnly,
	READ_ONLY_DENIAL,
	SUGGEST_ONLY_DENIAL,
	readAuthMessage
} from '../protocols/auth.js';
import { bindSync, type IdSet, type SyncProtocol } from '../protocols/sync.js';
import {
	readCommentsMessage,
	writeCommentsSubscribe,
	type CommentMessage
} from '../protocols/comments.js';
import { frame } from '../protocols/envelope.js';
import {
	assertRoomId,
	beginDestroy,
	bindRoomProtocol,
	tabs,
	chunkFrame,
	CLOSE,
	createChunkReader,
	emitFailed,
	fault,
	initLifecycle,
	isRefusal,
	unknownType,
	LOCAL_PRESENCE_LOSS,
	markSynced,
	messageAuth,
	messageChunk,
	messageComments,
	messageRebase,
	messageSaved,
	messageSync,
	MAX_FRAME_BYTES,
	SyncRefusedError,
	type LifecycleHost,
	type ProtocolMismatch,
	type RoomMessageHandler,
	type SchemaMismatchDetail
} from './room.js';
import type { EngineApi, YDoc } from '../engine-api.js';
import { asEngineDoc } from '../structs.js';
import { ATTRIBUTION_ROOT, EPOCH_ROOT } from '../schema.js';
import { ATTRIBUTION_ORIGIN, writerOf } from '../attribution/attribution.js';

const messageReconnectTimeout = 30000;
/** Silence after which the socket is sent one text `ping` (a room auto-answers `pong`). */
const messagePingTimeout = 15000;
/** Consecutive dials that never synced before the backoff cap starts to grow. */
const unreachableAfter = 8;
/** The backoff cap an unreachable room grows to. */
const unreachableBackoffTime = 30000;
/** A dial that has neither opened nor failed after this long is closed like a failed one. */
const defaultConnectTimeout = 10000;
const seedBand = 2 ** 26;

export type WebsocketProviderEvents = {
	status: (event: { status: 'connected' | 'disconnected' | 'connecting' }) => void;
	/** What the room says this connection's user may do, as it joins (and at a change in place). */
	access: (access: 'write' | 'suggest' | 'comment' | 'read', provider: unknown) => void;
	synced: (state: boolean) => void;
	'connection-close': (event: CloseEvent | null, provider: unknown) => void;
	'connection-error': (event: Event, provider: unknown) => void;
	'protocol-mismatch': (mismatch: ProtocolMismatch, provider: unknown) => void;
	/**
	 * Fired when a v14-tagged frame could not be decoded (truncated/corrupt
	 * frame or an unknown message type), or when a sync payload failed to
	 * apply. The frame is dropped, never applied. Also mirrors inbound
	 * refusals so the error channel sees every failure mode.
	 */
	'message-error': (error: unknown, provider: unknown) => void;
	/** A received update wrote a foreign schema stamp and was refused (SchemaMismatchDetail). */
	'schema-mismatch': (detail: SchemaMismatchDetail, provider: unknown) => void;
	/**
	 * The count of local updates the room has not yet acknowledged as
	 * persisted changed (store-before-ack: a `messageSaved` frame carries
	 * the room's state vector after it stored what it holds).
	 */
	saved: (state: { saved: boolean; unsaved: number }, provider: unknown) => void;
	/** Server refused access — the auth reply carried a denial reason. */
	'permission-denied': (reason: string, provider: unknown) => void;
	/**
	 * The server closed the socket with a refusal code (`1008`, `4xxx`):
	 * the provider stopped dialing. Fired once, synced before or not.
	 */
	refused: (refusal: SyncRefusedError, provider: unknown) => void;
	/**
	 * The server closed the socket with `4401`: the credentials expired.
	 * Put a fresh token in `params` before the redial, due in `nextRetryMs`
	 * (`attempts`: dials in a row that never synced, as for `unreachable`).
	 */
	expired: (
		state: { reason: string; attempts: number; nextRetryMs: number },
		provider: unknown
	) => void;
	/**
	 * A dial ended before its connection synced (refused upgrade, dropped
	 * handshake, server down, not open within `connectTimeout`): `attempts`
	 * in a row, the next in `nextRetryMs`. Also a room fault (`1011`) after
	 * a sync: `attempts` counts the faults since the room last stored every
	 * local update.
	 */
	unreachable: (state: { attempts: number; nextRetryMs: number }, provider: unknown) => void;
	/**
	 * Terminal sync failure: the provider never synced —
	 * destroyed before any handshake completed, refused, or the server
	 * denied permission. Emitted at most once; never once `hasSynced`, never
	 * on a transient (reconnectable) disconnect.
	 */
	failed: (error: unknown, provider: unknown) => void;
};

export type WebsocketPolyfill = {
	new (url: string): WebSocket;
	prototype: WebSocket;
	readonly OPEN: number;
};

export type WebsocketProviderOptions = {
	connect?: boolean;
	awareness?: Awareness;
	/** Query parameters (auth tokens), read at every dial. */
	params?: Record<string, string>;
	WebSocketPolyfill?: WebsocketPolyfill;
	createSocket?: (url: string) => WebSocket;
	/**
	 * Re-send a Step1 every `resyncInterval` ms on the live socket (off by
	 * default): heals frames a test harness drops; the join rule needs no timer.
	 */
	resyncInterval?: number;
	/** Max reconnect backoff (exponential backoff is used). */
	maxBackoffTime?: number;
	/**
	 * ms a dial may take to open before it is closed like a failed one
	 * (default 10 000; `Infinity` waits for as long as the browser does).
	 */
	connectTimeout?: number;
	/** Opt out of cross-tab sync over the BroadcastChannel (on by default). */
	disableBc?: boolean;
	/**
	 * Largest frame sent whole (default 32 MiB, Cloudflare's WebSocket
	 * message limit): a larger one — a reconnect's backlog, a big paste —
	 * goes out as a chunk sequence the room reassembles.
	 */
	maxFrameBytes?: number;
};

export type WebsocketProviderApi = InstanceType<
	ReturnType<typeof createWebsocketBinding>['WebsocketProvider']
>;

const createWebsocketBinding = (Y: EngineApi) => {
	const syncProtocol: SyncProtocol = bindSync(Y);
	type Provider = WebsocketProvider;

	const sendOn = (provider: Provider, ws: WebSocket, buf: Uint8Array | string) => {
		if (typeof buf === 'string') return ws.send(buf);
		for (const piece of chunkFrame(buf, provider.maxFrameBytes)) ws.send(piece);
	};
	const send = (provider: Provider, buf: Uint8Array | string) => {
		const ws = provider.ws;
		if (provider.wsconnected && ws && ws.readyState === ws.OPEN) sendOn(provider, ws, buf);
	};
	const toTabs = (provider: Provider, buf: Uint8Array) => {
		if (provider.bcconnected) tabs.publish(provider.bcChannel, buf, provider);
	};
	const broadcast = (provider: Provider, buf: Uint8Array) => {
		send(provider, buf);
		toTabs(provider, buf);
	};

	const room = bindRoomProtocol<Provider>(syncProtocol, {
		docName: (p) => p.roomname,
		roomChannel: (p) => p.bcChannel,
		broadcast,
		tabOrigin: (p) => p._fromTab,
		handlers: {
			[messageAuth]: (_encoder, decoder, provider) => {
				const authType = readAuthMessage(
					decoder,
					provider.doc,
					(_ydoc, reason) => {
						const readOnly = reason === READ_ONLY_DENIAL;
						// Revoke write access before clearing pending writes. A denial is not a save.
						provider.emit('permission-denied', [reason, provider]);
						if (readOnly) provider._writes.deny();
						if (!readOnly && reason !== SUGGEST_ONLY_DENIAL)
							emitFailed(provider, new Error(`permission denied: ${reason}`));
					},
					() => {
						provider._access = 'read';
						provider.emit('access', ['read', provider]);
						provider._writes.deny();
					},
					(access) => {
						provider._access = access as 'write' | 'suggest' | 'comment' | 'read';
						if (access === 'write' || access === 'suggest') provider._writes.allow();
						provider.emit('access', [access as 'read', provider]);
					},
					() => {
						provider._rebasing = true;
						send(
							provider,
							frame(messageRebase, (e) =>
								encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(provider.doc))
							)
						);
					}
				);
				if (
					authType !== messagePermissionDenied &&
					authType !== messageReadOnly &&
					authType !== messageAccess &&
					authType !== messageEpoch
				)
					unknownType(provider, 'auth', authType);
			}
		},
		heard: (p) => {
			p.wsUnsuccessfulReconnects = 0;
			p.synced = true;
		}
	});

	type Watcher = { room: string; channel: string | null; listener: (m: CommentMessage) => void };
	const watchers = new Set<Watcher>();
	const providers = new Set<Provider>();
	const subscribeFrame = (on: boolean) =>
		frame(messageComments, (e) => writeCommentsSubscribe(e, on));
	const hears = (w: Watcher, p: Provider) =>
		w.room === p.roomname && (w.channel === null || w.channel === p.bcChannel);
	const listenersOf = (p: Provider) =>
		[...watchers].filter((w) => hears(w, p)).map((w) => w.listener);
	const providersFor = (w: Watcher) => [...providers].filter((p) => hears(w, p));

	room.messageHandlers[messageComments] = (_e, decoder, provider) => {
		const msg = readCommentsMessage(decoder);
		for (const listener of listenersOf(provider)) {
			try {
				listener(msg);
			} catch (error) {
				console.error(error);
			}
		}
	};
	const watchComments = (
		server: string | null,
		roomName: string,
		listener: (message: CommentMessage) => void
	): (() => void) => {
		const w: Watcher = {
			room: roomName,
			channel: server === null ? null : `${server.replace(/\/+$/, '')}/${roomName}`,
			listener
		};
		const fresh = providersFor(w).filter((p) => !listenersOf(p).length);
		watchers.add(w);
		for (const p of fresh) send(p, subscribeFrame(true));
		return () => {
			if (!watchers.delete(w)) return;
			for (const p of providersFor(w)) if (!listenersOf(p).length) send(p, subscribeFrame(false));
		};
	};

	room.messageHandlers[messageSaved] = (_e, decoder, provider) => {
		const { stateVector, deletes } = syncProtocol.readSaved(decoder);
		provider._writes.acknowledge(stateVector, deletes);
	};
	const syncHandler = room.messageHandlers[messageSync];
	room.messageHandlers[messageSync] = (encoder, decoder, provider, emitSynced) => {
		if (emitSynced && decoding.peekVarUint(decoder) === syncProtocol.messageYjsSyncStep1)
			provider._writes.allow();
		return syncHandler(encoder, decoder, provider, emitSynced);
	};
	room.messageHandlers[messageChunk] = (_e, decoder, provider, emitSynced) => {
		const whole = provider._chunks(decoder);
		if (whole) room.readMessage(provider, whole, emitSynced, (buf) => send(provider, buf));
	};

	type StateVector = Map<number, number>;
	type Unsaved = { sv: StateVector; deletes: IdSet };
	const contentState = (doc: YDoc): StateVector => {
		const dict = doc.share.get(ATTRIBUTION_ROOT);
		const sv: StateVector = new Map();
		for (const [client, structs] of doc.store.clients)
			for (let i = structs.length - 1; i >= 0; i--) {
				const s = structs[i];
				if (s instanceof Y.Item && s.parent === dict) continue;
				sv.set(client, s.id.clock + s.length);
				break;
			}
		return sv;
	};
	const written = (doc: YDoc, { structs }: ReturnType<typeof Y.decodeUpdate>): StateVector => {
		const dict = doc.share.get(ATTRIBUTION_ROOT);
		const sv: StateVector = new Map();
		for (const s of structs) {
			if (s instanceof Y.Skip) continue;
			const { client, clock } = s.id;
			const stored = doc.store.clients.get(client);
			const end = stored?.at(-1);
			const item =
				stored && end && clock < end.id.clock + end.length
					? stored[Y.findIndexSS(stored, clock)]
					: null;
			if (item instanceof Y.Item && item.parent === dict) continue;
			sv.set(client, Math.max(sv.get(client) ?? 0, clock + s.length));
		}
		return sv;
	};
	const covers = (acked: StateVector, sv: StateVector) =>
		[...sv].every(([c, k]) => (acked.get(c) ?? 0) >= k);
	const actorOf = (doc: YDoc, client: number) =>
		doc.share.has(ATTRIBUTION_ROOT)
			? asEngineDoc(doc).get(ATTRIBUTION_ROOT).getAttr(`c/${client}`)
			: undefined;

	class OwnWrites {
		pending: Unsaved[] = [];
		acked: StateVector = new Map();
		readOnly = false;
		faults = 0;
		fault(): number {
			return ++this.faults;
		}
		constructor(
			readonly doc: YDoc,
			readonly changed: (unsaved: number) => void
		) {}
		trackDocument(): void {
			this.track(contentState(this.doc), this.doc.store.ds);
		}
		track(sv: StateVector, deletes: IdSet): void {
			if (this.readOnly) return;
			const actor = writerOf(asEngineDoc(this.doc));
			const mine: StateVector = new Map();
			for (const [c, k] of sv)
				if (
					actor === undefined ||
					c === this.doc.clientID ||
					c < seedBand ||
					actorOf(this.doc, c) === actor
				)
					mine.set(c, k);
			if (mine.size < sv.size) deletes = Y.createIdSet();
			if (covers(this.acked, mine) && deletes.isEmpty()) return;
			this.pending.push({ sv: mine, deletes });
			this.changed(this.pending.length);
		}
		acknowledge(sv: Uint8Array, deletes: IdSet | null = null): void {
			this.acked = Y.decodeStateVector(sv);
			const before = this.pending.length;
			this.pending = this.pending.filter((e) => {
				if (deletes && !e.deletes.isEmpty()) e.deletes = Y.diffIdSet(e.deletes, deletes);
				return !(covers(this.acked, e.sv) && e.deletes.isEmpty());
			});
			if (!this.pending.length) this.faults = 0;
			if (this.pending.length !== before) this.changed(this.pending.length);
		}
		deny(): void {
			this.readOnly = true;
			this.faults = 0;
			if (this.pending.length) {
				this.pending = [];
				this.changed(0);
			}
		}
		allow(): void {
			if (!this.readOnly) return;
			this.readOnly = false;
			this.trackDocument();
		}
	}

	const reconnectDelay = (p: Provider) => {
		const n = p.wsUnsuccessfulReconnects + p._writes.faults;
		const cap =
			n > unreachableAfter
				? Math.max(
						p.maxBackoffTime,
						Math.min(unreachableBackoffTime, p.maxBackoffTime * 2 ** (n - unreachableAfter))
					)
				: p.maxBackoffTime;
		return Math.min(2 ** n * 100, cap);
	};

	const closeWebsocketConnection = (
		provider: Provider,
		ws: WebSocket,
		event: CloseEvent | null
	) => {
		if (ws !== provider.ws) return;
		clearTimeout(provider._connectTimer);
		provider.emit('connection-close', [event, provider]);
		provider.ws = null;
		ws.close();
		const heard = provider.synced;
		if (provider.wsconnected) {
			provider.wsconnected = provider.synced = false;
			const peers = [...provider.awareness.getStates().keys()].filter(
				(c) => c !== provider.doc.clientID
			);
			removeAwarenessStates(provider.awareness, peers, LOCAL_PRESENCE_LOSS);
			for (const c of peers) provider.awareness.meta.delete(c);
			provider.emit('status', [{ status: 'disconnected' }]);
		}
		if (event?.code === CLOSE.reseeded && provider.unsaved > 0 && !provider._rebasing) {
			provider._rebasing = true;
			return setupWS(provider);
		}
		if (event && isRefusal(event.code)) {
			provider.shouldConnect = false;
			const refusal = new SyncRefusedError(event.code, event.reason);
			provider.emit('refused', [refusal, provider]);
			emitFailed(provider, refusal);
			return;
		}
		if (!provider.shouldConnect) return;
		const isFault = heard && event?.code === CLOSE.fault;
		if (!heard) provider.wsUnsuccessfulReconnects++;
		const faults = isFault ? provider._writes.fault() : 0;
		const nextRetryMs = reconnectDelay(provider);
		const attempts = provider.wsUnsuccessfulReconnects;
		if (event?.code === CLOSE.expired)
			provider.emit('expired', [{ reason: event.reason, attempts, nextRetryMs }, provider]);
		else if (!heard || isFault)
			provider.emit('unreachable', [
				{ attempts: isFault ? faults : attempts, nextRetryMs },
				provider
			]);
		setTimeout(setupWS, nextRetryMs, provider);
	};

	const setupWS = (provider: Provider) => {
		if (!provider.shouldConnect || provider.ws !== null) return;
		let ws: WebSocket;
		try {
			ws = provider.createSocket
				? provider.createSocket(provider.url)
				: new provider._WS(provider.url);
		} catch {
			// A rejected URL or subprotocol fails before a socket can emit events.
			// Keep the session usable for explicit reconnect with new credentials.
			provider.shouldConnect = false;
			provider.emit('status', [{ status: 'disconnected' }]);
			provider.emit('connection-error', [new Event('error'), provider]);
			return;
		}
		ws.binaryType = 'arraybuffer';
		provider.ws = ws;
		provider.wsconnected = provider.synced = false;
		provider._chunks = createChunkReader();
		if (Number.isFinite(provider.connectTimeout))
			provider._connectTimer = setTimeout(() => {
				if (!provider.wsconnected) closeWebsocketConnection(provider, ws, null);
			}, provider.connectTimeout);
		ws.onmessage = (event) => {
			if (provider.ws !== ws) return;
			provider.wsLastMessageReceived = Date.now();
			if (event.data === 'pong') return;
			try {
				room.readMessage(provider, new Uint8Array(event.data as ArrayBuffer), true, (buf) =>
					sendOn(provider, ws, buf)
				);
			} catch (error) {
				fault(provider, error);
			}
		};
		ws.onerror = (event) => provider.emit('connection-error', [event, provider]);
		ws.onclose = (event) => closeWebsocketConnection(provider, ws, event);
		ws.onopen = () => {
			if (provider.ws !== ws) return;
			clearTimeout(provider._connectTimer);
			provider.wsLastMessageReceived = Date.now();
			provider.wsconnected = true;
			provider.emit('status', [{ status: 'connected' }]);
			for (const buf of room.hello(provider)) sendOn(provider, ws, buf);
			if (listenersOf(provider).length) sendOn(provider, ws, subscribeFrame(true));
		};
		provider.emit('status', [{ status: 'connecting' }]);
	};

	class WebsocketProvider extends IsolatedObservable<WebsocketProviderEvents> {
		serverUrl: string;
		roomname: string;
		doc: YDoc;
		awareness: Awareness;
		params: Record<string, string>;
		maxBackoffTime: number;
		connectTimeout: number;
		maxFrameBytes: number;
		_WS: WebsocketPolyfill;
		createSocket?: WebsocketProviderOptions['createSocket'];
		shouldConnect: boolean;
		ws: WebSocket | null = null;
		wsconnected = false;
		bcChannel: string;
		bcconnected = false;
		disableBc: boolean;
		_bcSubscriber!: (data: ArrayBuffer | Uint8Array, origin: unknown) => void;
		_fromTab = {};
		_access: 'write' | 'suggest' | 'comment' | 'read' = 'write';
		wsUnsuccessfulReconnects = 0;
		wsLastMessageReceived = 0;
		wsLastPingSent = 0;
		_synced = false;
		_chunks = createChunkReader();
		_writes: OwnWrites;
		/** @internal */
		_rebasing = false;
		messageHandlers: Record<number, RoomMessageHandler<WebsocketProvider>> = room.messageHandlers;
		hasSynced!: boolean;
		whenSynced!: Promise<unknown>;
		_destroyed!: boolean;
		_failedEmitted?: boolean;
		_settleSynced!: LifecycleHost['_settleSynced'];
		_leave!: () => void;
		_resync: ReturnType<typeof setInterval> | undefined;
		_connectTimer: ReturnType<typeof setTimeout> | undefined;
		_checkInterval: ReturnType<typeof setInterval>;
		/** @internal */
		_unlisten!: () => void;

		constructor(
			serverUrl: string,
			roomname: string,
			doc: YDoc,
			{
				connect = true,
				createSocket,
				awareness = new Awareness(doc),
				params = {},
				WebSocketPolyfill = globalThis.WebSocket as unknown as WebsocketPolyfill,
				resyncInterval = 0,
				maxBackoffTime = 2500,
				connectTimeout = defaultConnectTimeout,
				disableBc = false,
				maxFrameBytes = MAX_FRAME_BYTES
			}: WebsocketProviderOptions = {}
		) {
			assertRoomId(roomname);
			super();
			this.serverUrl = serverUrl.replace(/\/+$/, '');
			this.roomname = roomname;
			this.bcChannel = `${this.serverUrl}/${roomname}`;
			this.disableBc = disableBc;
			this.doc = doc;
			this.awareness = awareness;
			this.params = params;
			this.maxBackoffTime = maxBackoffTime;
			this.connectTimeout = connectTimeout;
			this.maxFrameBytes =
				Number.isInteger(maxFrameBytes) && maxFrameBytes > 64 ? maxFrameBytes : MAX_FRAME_BYTES;
			this._WS = WebSocketPolyfill;
			this.createSocket = createSocket;
			this.shouldConnect = connect;
			initLifecycle(
				this,
				() => this.destroy(),
				() => room.depart(this)
			);
			if (resyncInterval > 0)
				this._resync = setInterval(() => send(this, room.step1(this)), resyncInterval);
			providers.add(this);
			this._writes = new OwnWrites(doc, (unsaved) =>
				this.emit('saved', [{ saved: !unsaved, unsaved }, this])
			);
			this._writes.trackDocument();
			this._unlisten = room.listen(this, (update, origin, _doc, tr) => {
				if (origin === this) return;
				const heard = origin === this._fromTab;
				if (!this.readOnly && this._access !== 'suggest')
					room.broadcastUpdate(this, update, heard ? send : broadcast);
				else if (!heard)
					room.broadcastUpdate(
						this,
						update,
						tr?.local !== false && origin !== ATTRIBUTION_ORIGIN ? broadcast : toTabs
					);
				else return;
				if (origin === ATTRIBUTION_ORIGIN || (this._access === 'suggest' && tr?.local === false))
					return;
				const decoded = Y.decodeUpdate(update);
				this._writes.track(written(this.doc, decoded), decoded.ds);
			});
			this._checkInterval = setInterval(() => {
				if (!this.wsconnected) return;
				const now = Date.now();
				const silence = now - this.wsLastMessageReceived;
				if (messageReconnectTimeout < silence)
					closeWebsocketConnection(this, this.ws as WebSocket, null);
				else if (
					messagePingTimeout <= silence &&
					this.wsLastPingSent <= this.wsLastMessageReceived
				) {
					this.wsLastPingSent = now;
					send(this, 'ping');
				}
			}, messageReconnectTimeout / 10);
			if (connect) this.connect();
		}

		get url(): string {
			const epoch = this.doc.store.clients.size
				? String(asEngineDoc(this.doc).get(EPOCH_ROOT).getAttr('n') ?? 0)
				: 'new';
			const query: Record<string, string> = {
				replica: String(this.doc.clientID),
				epoch,
				...this.params
			};
			query.epoch = epoch;
			return `${this.serverUrl}/${encodeURIComponent(this.roomname)}?${new URLSearchParams(query)}`;
		}
		get unsaved(): number {
			return this._writes.pending.length;
		}
		get saved(): boolean {
			return this.unsaved === 0;
		}
		get readOnly(): boolean {
			return this._writes.readOnly;
		}
		get synced(): boolean {
			return this._synced;
		}
		set synced(state: boolean) {
			if (this._synced !== state) {
				this._synced = state;
				if (state) markSynced(this);
				this.emit('synced', [state]);
			}
		}

		destroy(): void {
			if (!beginDestroy(this, `WebsocketProvider "${this.roomname}"`)) return;
			clearInterval(this._resync);
			clearInterval(this._checkInterval);
			providers.delete(this);
			this.disconnect();
			this._unlisten();
			super.destroy();
		}

		disconnect(): void {
			this.shouldConnect = false;
			if (this.ws !== null || this.bcconnected) room.disconnectBc(this);
			if (this.ws !== null) closeWebsocketConnection(this, this.ws, null);
		}

		connect(): void {
			this.shouldConnect = true;
			if (!this.wsconnected && this.ws === null) {
				setupWS(this);
				if (this.shouldConnect && !this.disableBc) room.connectBc(this);
			}
		}
	}

	return { WebsocketProvider, watchComments };
};

const boundWs = new WeakMap<EngineApi, ReturnType<typeof createWebsocketBinding>>();

/**
 * Bind the websocket provider to the vendored v14 engine module (memoized per engine instance so
 * all callers sharing an engine share one provider/comments watcher registry).
 */
export const bindWebsocketProvider = (Y: EngineApi): ReturnType<typeof createWebsocketBinding> => {
	let bound = boundWs.get(Y);
	if (!bound) boundWs.set(Y, (bound = createWebsocketBinding(Y)));
	return bound;
};
