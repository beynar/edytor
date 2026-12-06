import { Y } from '../engine.js';
import { bindIndexeddbProvider } from '../providers/indexeddb.js';
import { bindWebsocketProvider } from '../providers/websocket.js';
import { Awareness } from '../protocols/awareness.js';
import type { CrdtBackend } from './backend.js';

export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './presence.js';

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
};

export type SyncHandle = {
	readonly awareness: Awareness;
	/** Update the auth token (string or async getter) for subsequent reconnects without tearing down the session. */
	setToken(token?: string | (() => string | Promise<string>)): void;
	destroy(): void;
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
	let tokenSource = options.token;
	let latestToken = typeof options.token === 'string' ? options.token : undefined;

	const applyToken = (t?: string) => {
		latestToken = t || undefined;
		if (!ws) return;
		if (t) ws.params.token = t;
		else delete ws.params.token;
	};

	const resolveToken = (
		fn: () => string | Promise<string>,
		onVal: (t?: string) => void,
		onErr?: () => void
	) =>
		void Promise.resolve(fn()).then(
			(t) => {
				if (!destroyed) onVal(t);
			},
			onErr ?? (() => {})
		);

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
		const persistName = options.url
			? `edytor:${options.url.replace(/\/+$/, '')}/${options.room}`
			: options.room;
		const local = idbApi
			? new idbApi.IndexeddbPersistence(persistName, backend.ydoc, {
					awareness,
					...(options.url ? { disableBc: true } : {})
				})
			: null;
		idb = local;

		if (options.url) {
			const { WebsocketProvider } = bindWebsocketProvider(Y);
			const provider = new WebsocketProvider(options.url, options.room, backend.ydoc, {
				awareness,
				...(latestToken ? { params: { token: latestToken } } : {}),
				disableBc: useIdb,
				connect: !useIdb
			});
			ws = provider;
			provider.on('synced', (ok) => {
				if (ok) finishSync();
			});
			provider.on('expired', refreshToken);
			provider.on('failed', () => {
				failed = true;
			});
			provider.on('refused', (refusal) => {
				failed = true;
				options.onRefused?.(refusal);
				if (refusal.code === 4410) {
					void (
						idbApi
							? Promise.resolve(idb?.destroy()).then(() => idbApi.clearDocument(persistName))
							: Promise.resolve()
					).finally(() => {
						if (!destroyed) options.onReseed?.();
					});
				}
			});
			if (local) {
				const dial = () => {
					if (!destroyed && !provider._destroyed) provider.connect();
				};
				local.on('synced', dial);
				local.on('failed', dial);
			}
		} else if (local) {
			local.on('synced', finishSync);
			local.on('failed', () => {
				failed = true;
			});
		} else {
			queueMicrotask(finishSync);
		}
	};

	if (typeof tokenSource === 'function') resolveToken(tokenSource, start, () => (failed = true));
	else start(tokenSource);

	return {
		awareness,
		setToken(next) {
			tokenSource = next;
			if (typeof next === 'function') refreshToken();
			else applyToken(next);
		},
		destroy() {
			destroyed = true;
			ws?.destroy();
			void idb?.destroy();
			awareness.destroy();
		}
	};
};
