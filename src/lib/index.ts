/**
 * `edytor` v9 package root — Svelte 5 components + framework-agnostic core,
 * commands, plugins, and CRDT collaboration.
 *
 * Subpath entry points:
 * - `edytor/core`        — framework-agnostic core + commands + view + plugins (0 KB Svelte)
 * - `edytor/svelte`      — `<Edytor />`, `<CollaborativeEdytor />`, `useEdytor`
 * - `edytor/collab`      — v9 CRDT backend + WebSocket/IndexedDB sync + presence + remote carets
 * - `edytor/crdt`        — vendored Yjs v14 engine
 * - `edytor/crdt/edytor` — headless CRDT document API (Node, Cloudflare Workers)
 * - `edytor/migrate`     — idempotent v8 → v9 JSON / backend / YDoc migration (Worker-safe)
 * - `edytor/export`      — HTML / Markdown / MDX export (0 KB Svelte)
 * - `edytor/protocol`    — wire & coordinator protocol vocabulary
 * - `edytor/cloudflare`  — Cloudflare Durable Object room
 */

// ── Svelte 5 Components ────────────────────────────────────────────────
export {
	Edytor,
	CollaborativeEdytor,
	useEdytor,
	type SvelteBlockDef,
	type SvelteMarkDef
} from './svelte/index.js';

// ── Framework-Agnostic Core, Commands, View & Plugins ──────────────────
export * from './core-entry.js';

// ── Collaborative CRDT Backend, Sync & Presence ────────────────────────
export * from './collab-entry.js';

// ── Localization ───────────────────────────────────────────────────────
export { englishLabels, type Labels, type PartialLabels } from './labels.js';

// ── Headless CRDT Document & Collaboration Clients ─────────────────────
export {
	EdytorDocument,
	createDocument,
	loadDocument,
	attachDocument,
	defaultSemantics,
	semanticsOf,
	mergeSemantics,
	SemanticConflictError,
	DocumentNotReadyError,
	DocumentDestroyedError,
	SchemaMismatchError,
	UndecodableUpdateError,
	SyncRefusedError,
	type CreateDocumentOptions,
	type LoadDocumentOptions,
	type DocumentActor,
	type DocumentReadiness,
	type KindSemantics,
	type JSONDoc,
	type JSONBlock,
	type JSONText,
	type JSONInlineBlock,
	type OpResult,
	type Plan,
	type Prepared,
	type DocChange
} from './crdt/index.js';
export {
	createIndexeddbSync,
	createWebsocketSync,
	clearDocument,
	prefetch,
	lastUpdated,
	documentSnapshot,
	createCommentsClient,
	createMemoryCommentsClient,
	CommentRequestError,
	commentAnchors,
	createHistoryClient,
	HistoryRequestError,
	versionDiff,
	type EdytorSync,
	type EdytorSyncPayload,
	type IndexeddbSyncOptions,
	type WebsocketSync,
	type WebsocketSyncOptions,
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
	type ThreadComment,
	type HistoryClient,
	type HistoryClientOptions,
	type HistoryRestoreResult,
	type HistoryUndoResult,
	type HistoryVersion,
	type VersionChange,
	type VersionDiff
} from './collaboration/index.js';
