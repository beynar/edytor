// Framework-agnostic Edytor v9 CRDT & Presence (0 KB Svelte)
export {
	createCrdtBackend,
	type CrdtBackend,
	type CrdtBackendOptions
} from './crdt/v9/backend.js';
export { connectSync, type SyncHandle, type SyncOptions } from './crdt/v9/sync.js';
export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './crdt/v9/presence.js';
export { mountRemoteCarets, type RemoteCaretsHandle } from './view/remoteCarets.js';
