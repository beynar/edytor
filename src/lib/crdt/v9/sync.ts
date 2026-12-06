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
};

export type SyncHandle = {
	readonly awareness: Awareness;
	destroy(): void;
};

/**
 * Connect a v9 CRDT backend to WebSocket + IndexedDB + Awareness:
 * passes auth `token` via `params`, loads IndexedDB before dialing WebSocket, disables BroadcastChannel
 * alongside IndexedDB, and handles room re-seed close code `4410`.
 */
export const connectSync = (backend: CrdtBackend, options: SyncOptions): SyncHandle => {
	const awareness = new Awareness(backend.ydoc);
	if (options.user) awareness.setLocalStateField('user', options.user);

	let idb: { destroy(): Promise<void> } | null = null;
	let ws: { connect(): void; destroy(): void; _destroyed?: boolean } | null = null;
	let destroyed = false;
	let failed = false;
	let syncedFired = false;

	const finishSync = () => {
		if (destroyed || failed || syncedFired) return;
		syncedFired = true;
		options.onSynced?.();
	};

	const start = (resolvedToken?: string) => {
		if (destroyed) return;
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
				...(resolvedToken ? { params: { token: resolvedToken } } : {}),
				disableBc: useIdb,
				connect: !useIdb
			});
			ws = provider;
			provider.on('synced', (ok) => {
				if (ok) finishSync();
			});
			provider.on('failed', () => {
				failed = true;
			});
			provider.on('refused', ({ code }) => {
				failed = true;
				if (code === 4410 && idbApi) {
					void idb?.destroy();
					void idbApi.clearDocument(persistName);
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

	if (typeof options.token === 'function') {
		void Promise.resolve(options.token()).then(start, () => {
			failed = true;
		});
	} else {
		start(options.token);
	}

	return {
		awareness,
		destroy() {
			destroyed = true;
			ws?.destroy();
			void idb?.destroy();
			awareness.destroy();
		}
	};
};
