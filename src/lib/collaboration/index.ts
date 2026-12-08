export {
	createIndexeddbSync,
	createWebsocketSync,
	clearDocument,
	prefetch,
	lastUpdated,
	documentSnapshot,
	type EdytorSync,
	type EdytorSyncPayload,
	type IndexeddbSyncOptions,
	type WebsocketSync,
	type WebsocketSyncOptions
} from './providers.js';
export {
	createCommentsClient,
	createMemoryCommentsClient,
	CommentRequestError,
	commentAnchors,
	type CommentDocument,
	type CommentFeed,
	type CommentResult,
	type CommentsClient,
	type CommentsClientOptions,
	type MemoryCommentsClient,
	type MemoryCommentsClientOptions,
	type CommentChange,
	type CommentRequest,
	type CommentRun,
	type CommentSnapshot,
	type CommentThread,
	type ThreadComment
} from './comments/index.js';
export {
	createHistoryClient,
	HistoryRequestError,
	versionDiff,
	type HistoryClient,
	type HistoryClientOptions,
	type HistoryRestoreResult,
	type HistoryUndoResult,
	type HistoryVersion,
	type VersionChange,
	type VersionDiff
} from './history/index.js';
