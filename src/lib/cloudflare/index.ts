/**
 * `edytor/cloudflare` — the Durable Object room for one edytor document
 * and the host Worker's authorizing router. Worker-only (imports
 * `cloudflare:workers`); built on the Worker-safe CRDT entry. Documented in
 * the site's `server/` section (room, authorization, extending, protocol).
 */
export {
	DocumentRoom,
	AttachedDocument,
	attachRoom,
	SOCKET_TAG,
	closedSocket,
	type AttachRoomOptions,
	type CommentOptions,
	DEFAULT_COMPACT_AFTER,
	DEFAULT_MAX_ROW_BYTES,
	DEFAULT_SAVE_AFTER,
	DEFAULT_MAX_DOCUMENT_BYTES,
	DEFAULT_DOCUMENT_WARNING,
	DEFAULT_MAX_INBOUND_FRAME_BYTES,
	DEFAULT_MAX_BUFFERED_BYTES,
	DEFAULT_MAX_UPDATES_PER_SECOND,
	DEFAULT_MAX_PRESENCE_BYTES,
	DEFAULT_MAX_PRESENCE_PER_SECOND,
	DEFAULT_MAX_PRESENCE_FANOUT,
	DEFAULT_MAX_COMMENT_BYTES,
	DEFAULT_MAX_COMMENT_REQUESTS_PER_SECOND,
	DEFAULT_RESEED_FORCE,
	DEFAULT_RESEED_GAIN,
	DEFAULT_RESEED_GRACE_DAYS,
	DEFAULT_RESEED_IDLE,
	MAX_REFUSALS,
	MAX_WAITING_DELETES,
	ROOM_ORIGIN,
	RESTORE_ORIGIN,
	PURGE_ORIGIN,
	IDENTITY_HEADERS,
	PROBE_HEADER,
	noTimers,
	type Attachment,
	type DocumentRoomEnv,
	type LoadedDocument,
	type Refusal,
	type ReplicaOwner,
	type SavedDocument,
	type SocketIdentity,
	type StoredRecord,
	type FrameValidation,
	type ValidatedBlock,
	type RoomMetrics,
	type RoomLogEntry,
	type ReseedOptions,
	type RestoreResult,
	type Timing
} from './DocumentRoom.js';

export {
	DEFAULT_RETENTION_DAYS,
	HISTORY_MAX_VALUE_BYTES,
	R2_HISTORY_MAX_VALUE_BYTES,
	ROOM_HISTORY_MAX_BYTES,
	ROOM_HISTORY_MAX_VALUE_BYTES,
	kvHistory,
	r2History,
	roomHistory,
	type HistoryEntry,
	type HistoryMetadata,
	type HistoryOptions,
	type HistoryRoomStorage,
	type HistoryStore,
	type HistoryStoreFactory,
	type HistoryStoreRecord,
	type KVLike,
	type R2BucketLike
} from './history.js';
export type { JsonDoc } from '../crdt/v9/json.js';
export { type PurgeReport } from '../crdt/purge.js';
export {
	COMMENT_ROW_BYTES,
	COMMENT_STATUS,
	MAX_COMMENT_LENGTH,
	MAX_COMMENTS_PER_THREAD,
	MAX_THREADS,
	commentAnchors,
	commentBytes,
	decideComment,
	type ThreadComment,
	type CommentActor,
	type CommentChange,
	type CommentOutcome,
	type CommentRefusal,
	type CommentRequest,
	type CommentRun,
	type CommentSnapshot,
	type CommentThread
} from '../crdt/protocols/comments.js';
export { lockedBlocks, type LockOptions } from './locks.js';
export {
	moveBlocksBetweenRooms,
	forwardLateEdits,
	DEFAULT_MOVE_GRACE_DAYS,
	type CommitResult,
	type ExportedBlocks,
	type ImportReceipt,
	type ImportRequest,
	type LateEdit,
	type LateEditBatch,
	type MoveDestination,
	type MovedState,
	type MoveNamespace,
	type MoveRoom
} from './move.js';
export {
	routeDocumentSocket,
	routeDocumentHistory,
	routeDocumentComments,
	requestedReplica,
	type AuthorizeDocumentSocket,
	type ExpiredCredential,
	type DocumentNamespace,
	type DocumentAccessLevel,
	type DocumentIdentity,
	type RouteDocumentOptions
} from './routeDocumentSocket.js';
