import { DEV } from 'esm-env';
import { portsOf } from '../../core/local.js';
import type { Editor } from '../../core/types.js';
import { Y } from '../engine.js';
import { READ_ONLY_DENIAL } from '../protocols/auth.js';
import { Awareness } from '../protocols/awareness.js';
import type { CommentMessage } from '../protocols/comments.js';
import { bindIndexeddbProvider } from '../providers/indexeddb.js';
import { bindWebsocketProvider, type WebsocketPolyfill } from '../providers/websocket.js';
import type { CrdtBackend } from './backend.js';

export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './presence.js';

export type RoomAccess = 'write' | 'suggest' | 'comment' | 'read';

export type SyncOptions = {
	room: string;
	url?: string;
	offline?: boolean;
	token?: string | (() => string | Promise<string>);
	user?: { name: string; color?: string };
	/** Called once after local persistence and (when `url` is given) the room have synced without refusal/failure. */
	onSynced?: () => void;
	/** Called when the server refuses the connection (e.g. auth failure or room re-seed). */
	onRefused?: (refusal: { code: number; reason: string }) => void;
	/** Called after a `4410` room re-seed has cleared local persistence so the caller can recreate the session. */
	onReseed?: () => void;
	/** Optional extra query parameters sent on every WebSocket dial (merged with `token`). */
	params?: Record<string, string>;
	/** Optional WebSocket constructor override (e.g. for Workers/Node tests). */
	WebSocketPolyfill?: WebsocketPolyfill;
	/** Initial access level before the room grants one (defaults to `'write'`; pass `'read'` or `'suggest'` to fail closed before join). */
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
export const connectSync = (backend: CrdtBackend, options: SyncOptions): SyncHandle => {
	const awareness = new Awareness(backend.ydoc);
	if (options.user) awareness.setLocalStateField('user', options.user);

	let idb: { destroy(): Promise<void> } | null = null;
	let ws: {
		params: Record<string, string>;
		connect(): void;
		destroy(): void;
		_destroyed?: boolean;
	} | null = null;
	let destroyed = false;
	let failed = false;
	let syncedFired = false;
	let access: RoomAccess = options.initialAccess ?? 'write';
	const accessListeners = new Set<(access: RoomAccess) => void>();
	const commentUnsubs = new Set<() => void>();
	const server = options.url ? options.url.replace(/\/+$/, '') : null;
	let tokenSource = options.token;
	let latestToken = typeof options.token === 'string' ? options.token : undefined;

	const setAccess = (next: RoomAccess) => {
		if (destroyed || next === access) return;
		access = next;
		options.onAccess?.(next);
		for (const fn of [...accessListeners]) fn(next);
	};

	const applyToken = (t?: string) => {
		latestToken = t || undefined;
		if (!ws) return;
		if (t) ws.params.token = t;
		else delete ws.params.token;
	};

	const markFailed = () => (failed = true);
	const resolveToken = (
		fn: () => string | Promise<string>,
		onVal: (t?: string) => void,
		onErr?: () => void
	) => void Promise.resolve(fn()).then((t) => !destroyed && onVal(t), onErr ?? (() => {}));

	const refreshToken = () => {
		if (typeof tokenSource === 'function') resolveToken(tokenSource, applyToken);
	};

	const finishSync = () => {
		if (destroyed || failed || syncedFired) return;
		syncedFired = true;
		options.onSynced?.();
	};

	const start = (resolvedToken?: string) => {
		if (destroyed) return;
		latestToken = resolvedToken || latestToken;
		const useIdb = options.offline !== false && typeof indexedDB !== 'undefined';
		const idbApi = useIdb ? bindIndexeddbProvider(Y) : null;
		const persistName = server ? `edytor:${server}/${options.room}` : options.room;
		const local = idbApi
			? new idbApi.IndexeddbPersistence(persistName, backend.ydoc, {
					awareness,
					...(options.url ? { disableBc: true } : {})
				})
			: null;
		idb = local;

		if (options.url) {
			const { WebsocketProvider } = bindWebsocketProvider(Y);
			const params: Record<string, string> = {
				...options.params,
				...(latestToken ? { token: latestToken } : {})
			};
			const provider = new WebsocketProvider(options.url, options.room, backend.ydoc, {
				awareness,
				...(Object.keys(params).length ? { params } : {}),
				...(options.WebSocketPolyfill ? { WebSocketPolyfill: options.WebSocketPolyfill } : {}),
				disableBc: useIdb,
				connect: !useIdb
			});
			ws = provider;
			provider.on('synced', (ok) => ok && finishSync());
			provider.on('access', (a) => setAccess(a));
			provider.on('permission-denied', (reason) => {
				if (reason === READ_ONLY_DENIAL) setAccess('read');
			});
			provider.on('expired', refreshToken);
			provider.on('failed', markFailed);
			provider.on('refused', (refusal) => {
				failed = true;
				// Neither transport can retain new edits after a failed local
				// load and a terminal refusal. Leave the unread store untouched.
				if (local && !local.synced) setAccess('read');
				options.onRefused?.(refusal);
				if (refusal.code === 4410 && (!local || local.synced)) {
					void Promise.resolve(
						idbApi && idb?.destroy().then(() => idbApi.clearDocument(persistName))
					).finally(() => !destroyed && options.onReseed?.());
				}
			});
			if (local) {
				const dial = () => !destroyed && !provider._destroyed && provider.connect();
				local.on('synced', dial);
				local.on('failed', dial);
			}
		} else if (local) {
			local.on('synced', finishSync);
			local.on('failed', markFailed);
		} else {
			queueMicrotask(finishSync);
		}
	};

	if (typeof tokenSource === 'function') resolveToken(tokenSource, start, markFailed);
	else start(tokenSource);

	return {
		awareness,
		get access() {
			return access;
		},
		onAccess(fn) {
			if (destroyed) return () => {};
			accessListeners.add(fn);
			return () => {
				accessListeners.delete(fn);
			};
		},
		watchComments(listener) {
			if (destroyed || !server) return () => {};
			const unsub = bindWebsocketProvider(Y).watchComments(server, options.room, listener);
			const stop = () => {
				commentUnsubs.delete(stop);
				unsub();
			};
			commentUnsubs.add(stop);
			return stop;
		},
		setToken(next) {
			tokenSource = next;
			if (typeof next === 'function') refreshToken();
			else applyToken(next);
		},
		destroy() {
			destroyed = true;
			accessListeners.clear();
			for (const stop of [...commentUnsubs]) stop();
			commentUnsubs.clear();
			ws?.destroy();
			void idb?.destroy();
			awareness.destroy();
		}
	};
};
