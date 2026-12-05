export { createCrdtBackend, type CrdtBackend, type CrdtBackendOptions } from './crdt/backend.js';
export { connectSync, type SyncHandle, type SyncOptions } from './crdt/sync.js';
export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './crdt/presence.js';
export { mountRemoteCarets, type RemoteCaretsHandle } from './view/remoteCarets.js';
