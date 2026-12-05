import { Y } from '../../lib/crdt/engine.js';
import { bindIndexeddbProvider } from '../../lib/crdt/providers/indexeddb.js';
import { bindWebsocketProvider } from '../../lib/crdt/providers/websocket.js';
import { Awareness } from '../../lib/crdt/protocols/awareness.js';
import type { CrdtBackend } from './backend.js';

export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './presence.js';

export type SyncOptions = {
	room: string;
	url: string;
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
	const { WebsocketProvider } = bindWebsocketProvider(Y);

	const idb =
		options.offline !== false ? new IndexeddbPersistence(options.room, backend.ydoc) : null;
	const ws = new WebsocketProvider(options.url, options.room, backend.ydoc, {
		awareness,
		...(options.token ? { token: options.token } : {})
	});

	return {
		awareness,
		destroy() {
			ws.destroy();
			void idb?.destroy();
			awareness.destroy();
		}
	};
};
