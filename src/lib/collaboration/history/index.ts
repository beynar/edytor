export {
	createHistoryClient,
	HistoryRequestError,
	type HistoryClient,
	type HistoryClientOptions,
	type HistoryRestoreResult,
	type HistoryUndoResult,
	type HistoryVersion
} from './client.js';
export { versionDiff, type VersionChange, type VersionDiff } from './diff.js';
