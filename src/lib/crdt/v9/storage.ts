import { generationDbName } from '../protocols/envelope.js';
import { deleteContainer } from '../providers/container.js';

export type SyncStorage = {
	/** A stable account and organisation identifier. Never include a ticket. */
	storageNamespace: string;
	room: string;
	url?: string;
};

const prefix = (namespace: string) => {
	if (!namespace?.trim()) throw new TypeError('Missing storageNamespace');
	return 'scope:' + JSON.stringify(namespace) + ':';
};

export const storageName = ({ storageNamespace, room, url }: SyncStorage) =>
	prefix(storageNamespace) + JSON.stringify([url?.replace(/\/+$/, '') ?? '', room]);

/** Delete a scoped local copy after closing sessions. Waits for any blocking connections. */
export const clearDocument = (storage: SyncStorage, onBlocked?: () => void) =>
	deleteContainer(generationDbName(storageName(storage)), onBlocked);

/** Delete this generation's local copies for exactly one account and organisation. */
export const clearNamespace = async (storageNamespace: string, onBlocked?: () => void) => {
	const start = generationDbName(prefix(storageNamespace));
	const databases = await indexedDB.databases();
	await Promise.all(
		databases.map(({ name }) => name?.startsWith(start) && deleteContainer(name, onBlocked))
	);
};
