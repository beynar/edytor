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
};

export type SyncHandle = {
	readonly awareness: Awareness;
	destroy(): void;
};

/** Connect a v9 CRDT backend to WebSocket + IndexedDB + Awareness (zero extra glue). */
export const connectSync = (backend: CrdtBackend, options: SyncOptions): SyncHandle => {
	const awareness = new Awareness(backend.ydoc);
	if (options.user) awareness.setLocalStateField('user', options.user);

	const { IndexeddbPersistence } = bindIndexeddbProvider(Y);
	const idb =
		options.offline !== false ? new IndexeddbPersistence(options.room, backend.ydoc) : null;
	let ws: { destroy(): void } | null = null;
	if (options.url) {
		const { WebsocketProvider } = bindWebsocketProvider(Y);
		ws = new WebsocketProvider(options.url, options.room, backend.ydoc, {
			awareness,
			...(options.token ? { token: options.token } : {})
		});
	}

	return {
		awareness,
		destroy() {
			ws?.destroy();
			void idb?.destroy();
			awareness.destroy();
		}
	};
};
