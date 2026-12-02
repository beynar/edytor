import * as encoding from 'lib0-v14/encoding';
import { Awareness } from '../protocols/awareness.js';
import { IsolatedObservable } from '../protocols/observable.js';
import { bindSync, type SyncProtocol } from '../protocols/sync.js';
import { generationDbName } from '../protocols/envelope.js';
import {
	CUSTOM as customStoreName,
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

	const fetchUpdates = async (
		p: IdbPersistenceLike,
		before: (store: IDBObjectStore) => void = () => {},
		after: () => void = () => {}
	): Promise<void> => {
		const [updatesStore, customStore] = storesOf(p.db!, [updatesStoreName, customStoreName]);
		await verifyOrStamp(p.name, updatesStore, customStore);
		const rows = await rtop(updatesStore.getAll(IDBKeyRange.lowerBound(p._dbref, false)));
		if (!p._destroyed) before(updatesStore);
		const [last, cnt] = await Promise.all([lastKey(updatesStore), rtop(updatesStore.count())]);
		p._dbref = Number(last) + 1;
		p._dbsize = cnt;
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
		after();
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
		const tx = store.transaction;
		const done = new Promise<void>((resolve, reject) => {
			tx.addEventListener('complete', () => resolve());
			tx.addEventListener('abort', () =>
				reject(new Error(`IndexedDB transaction aborted${tx.error ? `: ${String(tx.error)}` : ''}`))
			);
		});
		await Promise.all([
			rtop(store.add(row))
				.then(() => rtop(store.delete(IDBKeyRange.upperBound(below, true))))
				.then(() => rtop(store.count()))
				.then((cnt) => (idbPersistence._dbsize = cnt)),
			done
		]);
		return undefined;
	};

	const clearDocument = (name: string): Promise<void> =>
		rtop(indexedDB.deleteDatabase(generationDbName(name))).then(() => undefined);

	const destroyWithDoc = new WeakMap<object, () => void>();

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
			this.disableBc = options.disableBc === true;
			this._db = openContainer(this.dbName);
			this.destroy = this.destroy.bind(this);
			initLifecycle(this, this.destroy, () => room.depart(this));

			const onLoadError = (error: unknown) => {
				this.loadError = error;
				this.emit('load-error', [error, this]);
				emitFailed(this, error);
			};

			this._db
				.then(async (db) => {
					if (this._destroyed) return void db.close();
					this.db = db;
					await fetchUpdates(
						this,
						(store) => {
							if (!quarantined(doc))
								rtop(store.add(encodeRow(Y.encodeStateAsUpdate(doc)))).catch((e) => fault(this, e));
						},
						() => {
							if (this._destroyed) return;
							if (!this.disableBc) this.connectBc();
							if (markSynced(this)) this.emit('synced', [this]);
						}
					);
				})
				.catch(onLoadError);

			this._unlisten = room.listen(this, (update, origin) => {
				if (origin === this || quarantined(doc)) return;
				if (this.db) {
					try {
						const [store] = storesOf(this.db, [updatesStoreName]);
						rtop(store.add(encodeRow(update))).catch((e) => fault(this, e));
						if (++this._dbsize >= PREFERRED_TRIM_SIZE) {
							if (this._storeTimeoutId !== null) clearTimeout(this._storeTimeoutId);
							this._storeTimeoutId = setTimeout(() => {
								this._storeTimeoutId = null;
								storeState(this, false).catch((e) => fault(this, e));
							}, this._storeTimeout);
						}
					} catch (error) {
						fault(this, error);
					}
				}
				room.broadcastUpdate(this, update);
			});
			const onDocDestroy = () => void this.destroy();
			destroyWithDoc.set(this, onDocDestroy);
			doc.on('destroy', onDocDestroy);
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
			const onDocDestroy = destroyWithDoc.get(this);
			if (onDocDestroy) this.doc.off('destroy', onDocDestroy);
			this.disconnectBc();
			if (this._ownsAwareness) this.awareness.destroy();
			return this._db.then(
				(db) => void db.close(),
				() => {}
			);
		}
	}

	return { IndexeddbPersistence, storeState, clearDocument, PREFERRED_TRIM_SIZE };
};
