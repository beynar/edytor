// Framework-agnostic Edytor v9 CRDT & Presence (0 KB Svelte)
export { createCrdtBackend, type CrdtBackend, type CrdtBackendOptions } from './crdt/v9/backend.js';
export {
	connectSync,
	applyRoomAccess,
	type SyncHandle,
	type ConnectedSync,
	type SyncStatus,
	type SyncOptions,
	type RoomAccess,
	type ApplyRoomAccessOptions,
	type ReviewAccessTarget,
	type CommentsAccessTarget
} from './crdt/v9/sync.js';
export {
	createPresence,
	type PresenceHandle,
	type PresenceUser,
	type RemotePeer
} from './crdt/v9/presence.js';
export { mountRemoteCarets, type RemoteCaretsHandle } from './view/remoteCarets.js';
export {
	createCommentsClient,
	createMemoryCommentsClient,
	CommentRequestError,
	type CommentsClient,
	type CommentsClientOptions,
	type CommentFeed,
	type CommentResult,
	type MemoryCommentsClient,
	type MemoryCommentsClientOptions,
	type CommentDocument
} from './collaboration/comments/client.js';
export type {
	CommentMessage as ProtocolCommentMessage,
	CommentChange,
	CommentRequest,
	CommentSnapshot,
	CommentThread,
	ThreadComment
} from './crdt/protocols/comments.js';
export { clearDocument, clearNamespace, type SyncStorage } from './crdt/v9/storage.js';
