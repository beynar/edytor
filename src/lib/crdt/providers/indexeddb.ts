import * as encoding from '../bin.js';
import { callEach } from '../../utils.js';
import { Awareness } from '../protocols/awareness.js';
import { IsolatedObservable } from '../protocols/observable.js';
import { bindSync, type SyncProtocol } from '../protocols/sync.js';
import { generationDbName } from '../protocols/envelope.js';
import {
	CUSTOM as customStoreName,
	deleteContainer,
	encodeRow,
	lastKey,
	openContainer,
	readRow,
	rtop,
	snapshotRow,
	storesOf,
	UPDATES as updatesStoreName,
	verifyOrStamp
} from './container.js';
import {
	beginDestroy,
	bindRoomProtocol,
	tabs,
	emitFailed,
	fault,
	initLifecycle,
	markSynced,
	quarantined,
	type LifecycleHost,
	type ProtocolMismatch,
	type RoomMessageHandler,
	type SchemaMismatchDetail
} from './room.js';
import type { EngineApi, YDoc } from '../engine-api.js';

export type { ProtocolMismatch, SchemaMismatchDetail };
export const PREFERRED_TRIM_SIZE = 500;

type IdbPersistenceLike = {
	db: IDBDatabase | null;
	name: string;
	doc: YDoc;
	_dbref: number;
	_dbsize: number;
	_destroyed: boolean;
};

export type IndexeddbPersistenceOptions = {
	awareness?: Awareness;
	onBlocked?: () => void;
	onSaving?: (pending: boolean) => void;
	/** Stay off the BroadcastChannel room (no cross-tab sync): storage only. */
	disableBc?: boolean;
};

export type IndexeddbProvider = ReturnType<typeof bindIndexeddbProvider>;
/** Instance type of the bound provider class. */
export type IndexeddbPersistenceApi = InstanceType<IndexeddbProvider['IndexeddbPersistence']>;

/**
 * Bind the IndexedDB persistence provider to the vendored v14 engine module.
 */
export const bindIndexeddbProvider = (Y: EngineApi) => {
	const syncProtocol: SyncProtocol = bindSync(Y);
	const room = bindRoomProtocol<IndexeddbPersistence>(syncProtocol, {
		docName: (p) => p.name,
		roomChannel: (p) => p.dbName,
		broadcast: (p, buf) => p.broadcastMessage(buf)
	});

	// A request may succeed and still be rolled back at commit (e.g. quota).
	const committed = (store: IDBObjectStore) =>
		new Promise<void>((resolve, reject) => {
			const tx = store.transaction;
			tx.oncomplete = () => resolve();
			tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
		});
	const fetchUpdates = async (p: IdbPersistenceLike, db = p.db!): Promise<void> => {
		const [updatesStore, customStore] = storesOf(db, [updatesStoreName, customStoreName]);
		await verifyOrStamp(p.name, updatesStore, customStore);
		const rows = await rtop(updatesStore.getAll(IDBKeyRange.lowerBound(p._dbref, false)));
		const [last, cnt] = await Promise.all([
			lastKey(updatesStore),
			rtop(updatesStore.count()),
			committed(updatesStore)
		]);
		const updates = await Promise.all(rows.map(readRow));
		if (p._destroyed) return;
		Y.transact(
			p.doc,
			() => {
				for (const u of updates) Y.applyUpdate(p.doc, u);
			},
			p,
			false
		);
		// Only applied rows are safe to delete at the next compaction.
		p._dbref = Number(last) + 1;
		p._dbsize = cnt;
	};

	const storeState = async (
		idbPersistence: IdbPersistenceLike,
		forceStore = true
	): Promise<undefined> => {
		await fetchUpdates(idbPersistence);
		if (
			quarantined(idbPersistence.doc) ||
			(!forceStore && idbPersistence._dbsize < PREFERRED_TRIM_SIZE)
		)
			return undefined;
		const below = idbPersistence._dbref;
		const row = await snapshotRow(Y.encodeStateAsUpdate(idbPersistence.doc));
		if (idbPersistence._destroyed) return undefined;
		const [store] = storesOf(idbPersistence.db!, [updatesStoreName]);
		// Requests execute in order and roll back together on any failure.
		store.add(row);
		store.delete(IDBKeyRange.upperBound(below, true));
		const count = store.count();
		await committed(store);
		idbPersistence._dbsize = count.result;
		return undefined;
	};

	const clearDocument = (name: string, blocked?: () => void) =>
		deleteContainer(generationDbName(name), blocked);

	class IndexeddbPersistence extends IsolatedObservable<{
		synced: (provider: IndexeddbPersistence) => void;
		'protocol-mismatch': (mismatch: ProtocolMismatch, provider: IndexeddbPersistence) => void;
		'load-error': (error: unknown, provider: IndexeddbPersistence) => void;
		'message-error': (error: unknown, provider: IndexeddbPersistence) => void;
		'schema-mismatch': (detail: SchemaMismatchDetail, provider: IndexeddbPersistence) => void;
		failed: (error: unknown, provider: IndexeddbPersistence) => void;
	}> {
		doc: YDoc;
		name: string;
		dbName: string;
		_dbref = 0;
		_dbsize = 0;
		db: IDBDatabase | null = null;
		_db: Promise<IDBDatabase>;
		_destroyed!: boolean;
		hasSynced!: boolean;
		whenSynced!: Promise<IndexeddbPersistence>;
		_failedEmitted?: boolean;
		_settleSynced!: LifecycleHost['_settleSynced'];
		_leave!: () => void;
		loadError: unknown = null;
		/** Await the store's transaction commit, including a catch-up snapshot after an abort. */
		flush: () => Promise<void>;
		_storeTimeout = 1000;
		_storeTimeoutId: ReturnType<typeof setTimeout> | null = null;
		/** @internal */
		_unlisten: () => void;
		awareness: Awareness;
		bcconnected = false;
		disableBc: boolean;
		_ownsAwareness: boolean;
		_bcSubscriber!: (data: ArrayBuffer | Uint8Array, origin: unknown) => void;
		get synced(): boolean {
			return this.hasSynced;
		}
		messageHandlers: Record<number, RoomMessageHandler<IndexeddbPersistence>> =
			room.messageHandlers;

		constructor(name: string, doc: YDoc, options: IndexeddbPersistenceOptions = {}) {
			super();
			this.doc = doc;
			this.name = name;
			this.dbName = generationDbName(name);
			this.awareness = options.awareness ?? new Awareness(doc);
			this._ownsAwareness = !options.awareness;
			this.disableBc = !!options.disableBc;
			this._db = openContainer(this.dbName, options.onBlocked);
			const close = this.destroy.bind(this);
			let closed: Promise<void> | undefined;
			this.destroy = () => (closed ??= close());
			initLifecycle(this, this.destroy, () => room.depart(this));

			const loaded = this._db
				.then(async (db) => {
					if (this._destroyed && !retry) return;
					await fetchUpdates(this, db);
					this.db = db;
					if (this._destroyed) return;
					if (!quarantined(doc)) persist();
					if (!this.disableBc) this.connectBc();
					if (markSynced(this)) this.emit('synced', [this]);
				})
				.catch((error: unknown) => {
					this.loadError = error;
					this.emit('load-error', [error, this]);
					emitFailed(this, error);
				});

			// Later deltas may depend on the missing clock. Repair the gap on
			// the next write, and re-arm recovery if that transaction also fails.
			const writes = new Set<Promise<void>>();
			let retry = false;
			let writeError: unknown;
			let retryAt = 0;
			const notifySaving = (busy: boolean) =>
				options.onSaving && callEach('indexeddb', [options.onSaving], busy);
			const failWrite = (e: unknown, recovery?: boolean) => {
				if (recovery) retryAt = Date.now() + this._storeTimeout;
				retry = true;
				writeError = e;
				fault(this, e);
			};
			const addRow = (data: Uint8Array) => {
				const [store] = storesOf(this.db!, [updatesStoreName]);
				store.add(encodeRow(data));
				retry = false;
				return store;
			};
			const drain = async () => {
				while (writes.size) await Promise.all(writes);
			};
			const persist = (update?: Uint8Array) => {
				if (this._destroyed || (retry && Date.now() < retryAt)) return;
				if (!this.db) return void (retry = true);
				const recovery = retry;
				let store: IDBObjectStore;
				try {
					store = addRow((recovery ? undefined : update) ?? Y.encodeStateAsUpdate(doc));
				} catch (e) {
					return failWrite(e, recovery);
				}
				// Register the write before notifying any observer so throwing or
				// reentrant callbacks never drop persistence or fake flush().
				const write = committed(store).then(
					() => {
						retryAt = 0;
						writes.delete(write);
						if (!writes.size) {
							if (retry && !quarantined(doc)) persist();
							else notifySaving(false);
						}
					},
					(e) => {
						writes.delete(write);
						failWrite(e, recovery);
					}
				);
				writes.add(write);
				if (++this._dbsize >= PREFERRED_TRIM_SIZE) {
					clearTimeout(this._storeTimeoutId ?? undefined);
					this._storeTimeoutId = setTimeout(() => {
						this._storeTimeoutId = null;
						storeState(this, false).catch((e) => fault(this, e));
					}, this._storeTimeout);
				}
				notifySaving(true);
			};
			this.flush = async () => {
				await loaded;
				if (this.loadError) throw this.loadError;
				if (!writes.size && retry && !quarantined(doc)) {
					retryAt = 0;
					persist();
				}
				await drain();
				if (this._destroyed || !this.synced || quarantined(doc))
					throw new Error('Storage unavailable');
				if (retry) throw writeError;
			};
			const unlisten = room.listen(this, (update, origin) => {
				if (origin === this || quarantined(doc)) return;
				persist(update);
				room.broadcastUpdate(this, update);
			});
			const onDestroy = () => void this.destroy();
			this._unlisten = () => {
				unlisten();
				doc.off('destroy', onDestroy);
				if (doc._transactionCleanups.some((t) => t.origin !== this)) retry = true;
				if ((!writes.size && !retry) || quarantined(doc)) return;
				// Freeze the closing session before its owner can reuse the doc.
				// Writes on the same store settle in transaction order.
				const snapshot = Y.encodeStateAsUpdate(doc);
				this._db = this._db.then(async (db) => {
					await loaded;
					await drain();
					if (this.db && retry) {
						try {
							await committed(addRow(snapshot));
						} catch (e) {
							failWrite(e);
						}
					}
					return db;
				});
			};
			doc.on('destroy', onDestroy);
		}

		readMessage = (buf: Uint8Array, emitSynced: boolean): encoding.Encoder =>
			room.readMessage(this, buf, emitSynced);
		broadcastMessage(buf: Uint8Array) {
			if (this.bcconnected) tabs.publish(this.dbName, buf, this);
		}
		connectBc() {
			room.connectBc(this);
		}
		disconnectBc() {
			room.disconnectBc(this);
		}
		destroy(): Promise<void> {
			if (!beginDestroy(this, `IndexeddbPersistence "${this.name}"`)) return Promise.resolve();
			if (this._storeTimeoutId) clearTimeout(this._storeTimeoutId);
			this._unlisten();
			this.disconnectBc();
			if (this._ownsAwareness) this.awareness.destroy();
			return this._db.then(
				(db) => db.close(),
				() => {}
			);
		}
	}

	return { IndexeddbPersistence, storeState, clearDocument, PREFERRED_TRIM_SIZE };
};
