import { DEV } from 'esm-env';
import { portsOf } from '../../core/local.js';
import type { Editor } from '../../core/types.js';
import { callEach } from '../../utils.js';
import { Y } from '../engine.js';
import { READ_ONLY_DENIAL } from '../protocols/auth.js';
import { Awareness } from '../protocols/awareness.js';
import type { CommentMessage } from '../protocols/comments.js';
import { bindIndexeddbProvider } from '../providers/indexeddb.js';
import { bindWebsocketProvider, type WebsocketPolyfill } from '../providers/websocket.js';
import { storageName } from './storage.js';
import type { CrdtBackend } from './backend.js';

export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './presence.js';

export type RoomAccess = 'write' | 'suggest' | 'comment' | 'read';

export type SyncStatus = {
	readonly connectionState:
		| 'offline'
		| 'connecting'
		| 'connected'
		| 'disconnected'
		| 'refreshing'
		| 'refused';
	readonly persistenceState:
		| 'disabled'
		| 'loading'
		| 'ready'
		| 'saving'
		| 'blocked'
		| 'error'
		| 'clearing';
	readonly localReady: boolean;
	readonly roomSynced: boolean;
	readonly accessConfirmed: RoomAccess | 'pending';
	readonly pendingWrites: number;
	readonly saved: boolean;
	readonly refusal: { code: number; reason: string } | null;
};

export type SyncOptions = {
	/** Scope IndexedDB and local broadcasts to one organisation and account. */
	storageNamespace?: string;
	/** Stable storage server identity across ticket URL changes. */
	storageUrl?: string;
	disableBc?: boolean;
	/** Load local data but wait for reconnect before dialing. */
	paused?: boolean;
	/** Keep the old local copy for manual recovery on a terminal 4410. */
	reseed?: 'clear' | 'preserve';
	/** Pause redials on 4401 until reconnect supplies fresh credentials. */
	onExpired?: () => void;
	onState?: (state: SyncStatus) => void;
	onStorageError?: (error: unknown) => void;

	room: string;
	url?: string;
	offline?: boolean;
	token?: string | (() => string | Promise<string>);
	user?: { name: string; color?: string };
	/** Called once after local load and, with a server, room sync and an access grant. */
	onSynced?: () => void;
	/** Called when the server refuses the connection (e.g. auth failure or room re-seed). */
	onRefused?: (refusal: { code: number; reason: string }) => void;
	/** Called after a `4410` room re-seed has cleared local persistence so the caller can recreate the session. */
	onReseed?: () => void;
	/** Optional extra query parameters sent on every WebSocket dial (merged with `token`). */
	params?: Record<string, string>;
	/** Optional WebSocket constructor override (e.g. for Workers/Node tests). */
	WebSocketPolyfill?: WebsocketPolyfill;
	/** Create a WebSocket per dial. Use for authentication outside the query string. */
	createSocket?: (url: string) => WebSocket;
	/** Access before the first grant. Defaults to read for a room, write for local sessions. */
	initialAccess?: RoomAccess;
	/** Called whenever the room's granted access level changes. */
	onAccess?: (access: RoomAccess) => void;
};

export type SyncHandle = {
	readonly awareness: Awareness;
	readonly access: RoomAccess;
	/** Subscribe to room access changes; returns an unsubscribe function. */
	onAccess(fn: (access: RoomAccess) => void): () => void;
	/** Subscribe to comment messages over the shared WebSocket provider for this room. */
	watchComments(listener: (message: CommentMessage) => void): () => void;
	/** Update the auth token (string or async getter) for subsequent reconnects without tearing down the session. */
	setToken(token?: string | (() => string | Promise<string>)): void;
	destroy(): void;
};

export interface ConnectedSync extends SyncHandle {
	readonly status: SyncStatus;
	/** Wait for the local transaction to commit, rejecting if unavailable. */
	flushLocal(): Promise<void>;
	/** Suspend redials until fresh credentials are installed. */
	pause(): void;
	/** Atomically replace endpoint and query token and dial the same room again. */
	reconnect(credentials?: { url: string; token?: string }): void;
	/** Stop the transport immediately and wait for pending storage writes to finish. */
	destroy(): Promise<void>;
}

export type ReviewAccessTarget = {
	setMode(mode: 'edit' | 'suggest'): void;
	setAccess?(access: RoomAccess): void;
};
export type CommentsAccessTarget = { setAccess?(access: RoomAccess): void };
export type ApplyRoomAccessOptions = {
	review?: ReviewAccessTarget | null;
	comments?: CommentsAccessTarget | null;
	readonly?: boolean;
	onAccess?: (access: RoomAccess) => void;
};

/**
 * Enforce the room's granted access level (`write` | `suggest` | `comment` | `read`) on an editor,
 * its review controller, and its comments controller. Fails closed to `readonly` when `suggest` is
 * granted without `reviewPlugin` mounted.
 */
export const applyRoomAccess = (
	editor: Editor,
	sync: Pick<SyncHandle, 'access' | 'onAccess'>,
	opts: ApplyRoomAccessOptions = {}
): (() => void) => {
	let warnedSuggest = false;
	let forcedSuggest = false;
	const apply = (access: RoomAccess) => {
		portsOf(editor).roomAccess = access;
		const review =
			opts.review !== undefined
				? opts.review
				: (portsOf(editor).review as ReviewAccessTarget | undefined);
		const comments =
			opts.comments !== undefined
				? opts.comments
				: (portsOf(editor).comments as CommentsAccessTarget | undefined);
		const canSuggest = access === 'suggest' && !!review;
		editor.readonly = !!opts.readonly || (access !== 'write' && !canSuggest);
		if (!opts.readonly && access === 'suggest' && !review && DEV && !warnedSuggest) {
			warnedSuggest = true;
			console.warn(
				'[edytor] Room granted "suggest" access without reviewPlugin mounted; failing closed to readonly. Mount reviewPlugin() from "edytor/review" to enable suggesting.'
			);
		}
		review?.setAccess?.(access);
		if (!opts.readonly) {
			if (access === 'write' && forcedSuggest) {
				forcedSuggest = false;
				review?.setMode('edit');
			} else if (canSuggest) {
				forcedSuggest = true;
				review.setMode('suggest');
			}
		}
		comments?.setAccess?.(access);
		opts.onAccess?.(access);
	};
	apply(sync.access);
	return sync.onAccess(apply);
};

/**
 * Connect a v9 CRDT backend to WebSocket + IndexedDB + Awareness:
 * passes auth `token` via `params`, refreshes tokens on `4401 expired`, loads IndexedDB before dialing
 * WebSocket, disables BroadcastChannel alongside IndexedDB, and signals room re-seed (`4410`) after clearing cache.
 */
export const connectSync = (backend: CrdtBackend, options: SyncOptions): ConnectedSync => {
	const strip = (u: string) => u.replace(/\/+$/, '');
	const server = options.url && strip(options.url);
	const store =
		options.offline !== false && typeof indexedDB !== 'undefined' ? bindIndexeddbProvider(Y) : null;
	const name = !store
		? options.room
		: options.storageNamespace !== undefined
			? storageName({
					...options,
					storageNamespace: options.storageNamespace,
					url: options.storageUrl ?? server
				})
			: server
				? `edytor:${server}/${options.room}`
				: options.room;
	const awareness = new Awareness(backend.ydoc);
	if (options.user) awareness.setLocalStateField('user', options.user);
	const listeners = new Set<(access: RoomAccess) => void>();
	const commentUnsubs = new Set<() => void>();
	let destroyed = false,
		synced = false,
		failed = false,
		opening = !!store;
	let access: RoomAccess = options.initialAccess ?? (server ? 'read' : 'write');
	let confirmed: SyncStatus['accessConfirmed'] = server ? 'pending' : access;
	let connection: SyncStatus['connectionState'] = server ? 'connecting' : 'offline';
	let persistence: SyncStatus['persistenceState'] = store ? 'loading' : 'disabled';
	let refusal: SyncStatus['refusal'] = null;
	let clearing: Promise<void> | undefined;
	let tokenSource = options.token;
	let tokenVersion = 0,
		paused = false,
		resolving = false,
		tokenLoaded = false;
	const status = (): SyncStatus => ({
		connectionState: connection,
		persistenceState: persistence,
		accessConfirmed: confirmed,
		localReady: !local || local.synced,
		roomSynced: !!ws?.synced,
		saved: !!ws?.synced && (confirmed === 'write' || confirmed === 'suggest') && ws.saved,
		pendingWrites: ws?.unsaved ?? 0,
		refusal
	});
	const fire = <A extends unknown[]>(fn: ((...a: A) => void) | undefined, ...a: A) => {
		if (!destroyed && fn) callEach('sync', [fn], ...a);
	};
	const notify = () => fire(options.onState, status());
	const storage = (next: SyncStatus['persistenceState']) => {
		persistence = next;
		notify();
	};
	const blocked = () => storage('blocked');
	const fault = (error: unknown) => {
		storage('error');
		fire(options.onStorageError, error);
	};
	const local =
		store &&
		new store.IndexeddbPersistence(name, backend.ydoc, {
			awareness,
			disableBc: !!server || options.disableBc,
			onBlocked: blocked,
			onSaving: (busy) => storage(busy ? 'saving' : 'ready')
		});
	const transport = server ? bindWebsocketProvider(Y) : null;
	const ws = transport
		? new transport.WebsocketProvider(server!, options.room, backend.ydoc, {
				awareness,
				connect: false,
				params: { ...options.params },
				WebSocketPolyfill: options.WebSocketPolyfill,
				createSocket: options.createSocket,
				disableBc: !!store || !!options.storageNamespace || options.disableBc
			})
		: null;
	const grant = (next: RoomAccess | 'pending') => {
		if (destroyed) return;
		const effective = next === 'pending' ? 'read' : next;
		const changed = confirmed !== next || effective !== access;
		confirmed = next;
		access = effective;
		if (changed) {
			fire(options.onAccess, access);
			callEach('sync', listeners, access);
		}
		notify();
		if (ws?.synced) finish();
	};
	const finish = () => {
		if (destroyed || failed || synced || confirmed === 'pending') return;
		synced = true;
		fire(options.onSynced);
	};
	const resolveToken = () => {
		if (!ws || destroyed) return;
		const version = ++tokenVersion;
		const source = tokenSource;
		const apply = (token?: string) => {
			if (!ws || destroyed || version !== tokenVersion) return;
			if (token) ws.params.token = token;
			else delete ws.params.token;
			resolving = false;
			tokenLoaded = true;
			dial();
		};
		if (typeof source !== 'function') return apply(source);
		resolving = true;
		tokenLoaded = false;
		connection = 'refreshing';
		notify();
		void Promise.resolve()
			.then(source)
			.then(apply, () => {
				if (!destroyed && version === tokenVersion) {
					resolving = tokenLoaded = false;
					connection = 'disconnected';
					notify();
				}
			});
	};
	const dial = () => {
		if (!ws || destroyed || opening || paused || resolving || refusal) return;
		if (!tokenLoaded) return resolveToken();
		ws.connect();
	};
	const setToken = (source?: SyncOptions['token']) => {
		tokenSource = source;
		resolving = tokenLoaded = false;
		tokenVersion++;
		if (refusal) return;
		paused = false;
		resolveToken();
	};
	const pause = () => {
		paused = true;
		resolving = false;
		tokenVersion++;
		ws?.disconnect();
		connection = 'refreshing';
		notify();
	};
	if (ws) {
		ws.on('status', ({ status }) => {
			connection = status;
			notify();
		});
		ws.on('connection-close', () => {
			connection = 'disconnected';
			grant('pending');
		});
		ws.on('synced', (ok) => {
			notify();
			if (ok) finish();
		});
		ws.on('saved', notify);
		ws.on('access', grant);
		ws.on('permission-denied', (reason) => {
			if (reason === READ_ONLY_DENIAL) grant('read');
		});
		ws.on('expired', () => {
			if (!options.onExpired && typeof tokenSource !== 'function') return;
			pause();
			if (options.onExpired) fire(options.onExpired);
			else setToken(tokenSource);
		});
		ws.on('failed', () => {
			failed = true;
			grant('pending');
		});
		ws.on('refused', (error) => {
			resolving = false;
			tokenVersion++;
			connection = 'refused';
			refusal = { code: error.code, reason: error.reason };
			if (local && !local.synced) fire(options.onAccess, 'read');
			notify();
			fire(options.onRefused, refusal);
			if (
				destroyed ||
				error.code !== 4410 ||
				options.reseed === 'preserve' ||
				(local && !local.synced)
			)
				return;
			if (local) storage('clearing');
			clearing = Promise.resolve(local?.destroy())
				.then(() => (destroyed ? undefined : store?.clearDocument(name, blocked)))
				.then(() => fire(options.onReseed), fault);
		});
		if (options.paused) pause();
		else if (tokenSource !== undefined) setToken(tokenSource);
		else dial();
	}
	if (local) {
		local.on('message-error', fault);
		local.on('load-error', fault);
		const start = () => {
			opening = false;
			notify();
			if (ws) dial();
			else if (local.synced) finish();
		};
		local.on('synced', start);
		local.on('failed', start);
	} else if (!ws) queueMicrotask(finish);
	return {
		awareness,
		get access() {
			return access;
		},
		get status() {
			return status();
		},
		onAccess(fn) {
			if (!destroyed) listeners.add(fn);
			return () => void listeners.delete(fn);
		},
		watchComments(listener) {
			if (destroyed || !transport || !server) return () => {};
			const unsub = transport.watchComments(server, options.room, listener);
			const stop = () => {
				commentUnsubs.delete(stop);
				unsub();
			};
			commentUnsubs.add(stop);
			return stop;
		},
		setToken,
		pause,
		reconnect(credentials) {
			if (!ws || destroyed || refusal?.code === 4410) return;
			ws.disconnect();
			refusal = null;
			failed = false;
			paused = false;
			if (credentials) {
				ws.serverUrl = strip(credentials.url);
				setToken(credentials.token);
			} else dial();
		},
		async flushLocal() {
			if (!local) throw new Error('No local persistence');
			await local.flush();
		},
		async destroy() {
			destroyed = true;
			listeners.clear();
			for (const stop of commentUnsubs) stop();
			ws?.destroy();
			const closed = local?.destroy();
			awareness.destroy();
			await closed;
			await clearing;
		}
	};
};
