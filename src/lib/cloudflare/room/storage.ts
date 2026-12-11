/**
 * Storage and compaction: the document's rows in the object's SQLite
 * storage, the live document restored from them (or seeded from
 * `onLoad`), every integrated update appended before it is relayed, the
 * snapshot that replaces the rows at compaction, and the `onSave` mirror.
 * Memory never runs ahead of storage: a failed append rebuilds the live
 * document from the rows.
 */
import { Y } from '../../crdt/engine.js';
import * as E from '../../crdt/protocol.js';
import { GENERATION_RECORD, isGenerationRecord } from '../../crdt/protocols/envelope.js';
import { gunzip, isGzip, packed } from '../../crdt/storage.js';
import { toContent, type JsonDoc } from '../../crdt/v9/json.js';
import type { JSONDoc, YDoc } from '../../crdt/index.js';
import type { Attachment, LoadedDocument, ReplicaOwner, StoredRecord } from '../DocumentRoom.js';
import { SOCKET_TAG, noTimers } from './shared.js';
import { parseReplica } from './access.js';
import { crdt, encodeJSON, now, tally, type Decoded, type RoomContext } from './context.js';
import { updateFrame } from './frames.js';
import {
	addIds,
	admit,
	deletesUpdate,
	forgetWaiting,
	liveState,
	pendingDeletes,
	rangeCount,
	roomDoc,
	stateVector
} from './updates.js';

/** A stored record's kind. `pending`: deletes of items the room does not hold yet (they wait for them). */
type RowKind = StoredRecord['kind'];
type Row = { kind: RowKind; record: number; part: number; parts: number; bytes: ArrayBuffer };

/** The probe append's rollback (`RoomStorage.answers`): thrown inside its transaction. */
const PROBED = new Error('storage probe');

/** Longest wait between the save alarms of a room that cannot read its rows. */
const MAX_SAVE_RETRY = 5 * 60_000;

/** A stored record missing some of its rows, or one that does not inflate: the container is corrupt, not the read. */
class TornRecord extends Error {
	constructor(detail = 'torn record') {
		super(detail);
	}
}

/** A compressed record this instance has not inflated (only `start` can): the next dial reads it again. */
class CompressedRecord extends Error {
	constructor() {
		super('compressed record not inflated');
	}
}

/**
 * What `onLoad` returned, as one update and its registry (`null`: none
 * came with it). JSON is seeded into a scratch doc. Any other shape is
 * refused (TypeError) — it would otherwise seed an empty document that
 * `onSave` later writes over the real one.
 */
const loadedUpdate = (
	found: LoadedDocument,
	seed: (value: JSONDoc) => Uint8Array
): { update: Uint8Array; replicas: ReplicaOwner[] | null } => {
	if (found instanceof Uint8Array) return { update: found, replicas: null };
	if (typeof found === 'object' && found !== null) {
		if ('update' in found && found.update instanceof Uint8Array) {
			const replicas = found.replicas;
			const valid = (owner: ReplicaOwner) =>
				parseReplica(owner?.replica) !== null &&
				typeof owner.user === 'string' &&
				owner.user.length <= 256;
			if (Array.isArray(replicas) && replicas.every(valid))
				return { update: found.update, replicas };
		} else if ('children' in found && Array.isArray(found.children)) {
			return { update: seed(toContent(found as JSONDoc | JsonDoc)), replicas: [] };
		}
	}
	throw new TypeError('onLoad returned neither a JSONDoc, a v14 update nor { update, replicas }');
};

/** Rows grouped into their records, in write order; a record missing rows throws. */
const reassemble = (
	rows: Row[]
): Array<{ kind: RowKind; record: number; bytes: Uint8Array<ArrayBuffer> }> => {
	const byRecord = new Map<number, Row[]>();
	for (const row of rows) {
		const parts = byRecord.get(row.record) ?? [];
		parts.push(row);
		byRecord.set(row.record, parts);
	}
	return [...byRecord.values()].map((parts) => {
		if (parts.length !== parts[0].parts) throw new TornRecord();
		parts.sort((a, b) => a.part - b.part);
		const bytes = new Uint8Array(parts.reduce((n, p) => n + p.bytes.byteLength, 0));
		let at = 0;
		for (const part of parts) {
			bytes.set(new Uint8Array(part.bytes), at);
			at += part.bytes.byteLength;
		}
		return { kind: parts[0].kind, record: parts[0].record, bytes };
	});
};

/** The deletes of the `pending` records among `records`. */
const storedPending = (
	records: Array<{ kind: RowKind; bytes: Uint8Array<ArrayBuffer> }>
): Decoded['ds'] => {
	const pending = records.filter((record) => record.kind === 'pending');
	return pending.length === 0
		? Y.createIdSet()
		: Y.decodeUpdate(Y.mergeUpdates(pending.map((record) => record.bytes))).ds;
};

export class RoomStorage {
	/** The failure is the storage's (a failed read, `onLoad`'s store down): the next dial starts again. */
	retryable = false;
	/** Update records since the last compaction. */
	updates = 0;
	/** What the records hold, uncompressed (the generation record aside): the document quota's measure. */
	documentBytes = 0;
	/** The size passed `documentWarning` of the quota and was logged (memory: a wake logs it again). */
	#warned = false;

	/**
	 * Log the document's size when it passes `documentWarning` of its quota
	 * (`room.quota.warning`): once per crossing; under it again, the next
	 * crossing logs again.
	 */
	private watch() {
		const room = this.room;
		const { maxDocumentBytes: limit, documentWarning: share } = room.limits;
		if (this.documentBytes < limit * share) {
			this.#warned = false;
			return;
		}
		if (this.#warned) return;
		this.#warned = true;
		room.log({ edytor: 'size', bytes: this.documentBytes, limit, share });
	}
	/** The waiting deletes stored as `pending` records (the engine may hold more, in memory). */
	storedWaiting: Decoded['ds'] = Y.createIdSet();
	/**
	 * The failed append that last rebuilt the live doc (`room.storage.outage`):
	 * until storage takes an append again ({@link answers}), a frame that
	 * would write is closed before it is applied, so an outage rebuilds once.
	 */
	outage: unknown = null;
	#nextRecord = 0;
	/** The snapshot compression in flight (`compressed()`). */
	#compressing: Promise<unknown> = Promise.resolve();
	/** The raw bytes of the compressed snapshot record (`records` reads it; only `start` can inflate). */
	private inflated: { record: number; bytes: Uint8Array<ArrayBuffer> } | null = null;
	/** One-shot preloaded records from `readAndInflate()`, consumed by the very next `records()` call. */
	#preloaded: StoredRecord[] | null = null;
	/** Whether the core SQLite tables have been ensured in this isolate (avoids 6 DDLs on `rebuild`). */
	#tablesReady = false;
	/** Alarms in a row that found the rows unreadable: each re-arms later. */
	#saveRetries = 0;

	constructor(private readonly room: RoomContext) {}

	/**
	 * Restore from storage, or seed from `onLoad`. Never throws: a throw
	 * out of `blockConcurrencyWhile` resets the object on every request.
	 */
	async start() {
		const room = this.room;
		try {
			// The alarm already set: a wake keeps every task due (`room.alarm.tasks`).
			await room.scheduler.readAlarm();
			this.#preloaded = await this.readAndInflate();
			try {
				noTimers(() => this.load());
			} finally {
				this.#preloaded = null;
			}
			if (room.state.origin.kind === 'fresh' && room.live !== null) await this.seed();
			// A slot that ended while the room slept is captured synchronously and written via waitUntil (`room.history.slots`).
			if (room.live !== null && (room.scheduler.due('history') ?? Infinity) <= room.clock()) {
				room.history.closeSlotIfPast();
			}
		} catch (error) {
			this.fail(error, !(error instanceof TornRecord));
		}
	}

	/**
	 * Single-pass cold-start read of `rows` + async inflate of any compressed
	 * snapshot record: reads the snapshot BLOBs once instead of twice.
	 */
	private async readAndInflate(): Promise<StoredRecord[] | null> {
		this.inflated = null;
		let rows: Row[];
		try {
			rows = this.room.sql
				.exec<Row>(
					`SELECT kind, record, part, parts, bytes FROM ${this.room.tables.rows} ORDER BY seq`
				)
				.toArray();
		} catch {
			return null; // no table yet, or a failed read: `load` ensures tables or reports it
		}
		this.#nextRecord = 0;
		for (const row of rows) this.#nextRecord = Math.max(this.#nextRecord, row.record + 1);
		const out: StoredRecord[] = [];
		for (const rec of reassemble(rows)) {
			if (rec.kind === 'snapshot' && isGzip(rec.bytes)) {
				try {
					const inflated = (await gunzip(rec.bytes)) as Uint8Array<ArrayBuffer>;
					this.inflated = { record: rec.record, bytes: inflated };
					out.push({ ...rec, bytes: inflated });
				} catch (error) {
					throw new TornRecord(`snapshot does not inflate: ${String(error)}`);
				}
			} else {
				out.push(rec);
			}
		}
		return out;
	}

	/** A read of the rows or `onLoad` failed (storage was down): start again. */
	async retryStart() {
		if (this.room.live !== null || !this.retryable) return;
		await this.room.ctx.blockConcurrencyWhile(async () => {
			if (this.room.live === null && this.retryable) await this.start();
		});
	}

	private fail(error: unknown, retryable: boolean) {
		const room = this.room;
		room.state.failure = error instanceof Error ? error : new Error(String(error));
		this.retryable = retryable;
		room.unstored = null;
		room.disposeFacade();
		room.live?.destroy();
		room.live = null;
	}

	/** Generation cutover (`AttachedDocument.reset`). */
	async reset(): Promise<void> {
		const room = this.room;
		if (!(room.state.failure instanceof E.GenerationMismatchError)) {
			throw new Error('reset() only replaces a container of another generation');
		}
		const { tables, sql } = room;
		await room.ctx.blockConcurrencyWhile(async () => {
			room.ctx.storage.transactionSync(() => {
				sql.exec(`DELETE FROM ${tables.rows}`);
				sql.exec(`DELETE FROM ${tables.replicas}`);
				sql.exec(`DELETE FROM ${tables.meta}`);
				for (const table of [
					tables.epochs,
					tables.editors,
					tables.restore,
					tables.moves,
					tables.late,
					tables.cuts
				])
					sql.exec(`DROP TABLE IF EXISTS ${table}`);
			});
			this.#tablesReady = false;
			this.inflated = null;
			room.scheduler.forget();
			room.history.forget();
			room.moves.forget();
			room.replicas.invalidate();
			room.comments.invalidate();
			room.reseed.invalidate();
			room.presence.clear();
			await this.start();
		});
	}

	/**
	 * Seed a fresh room from `onLoad`. Nothing is stored before it settles:
	 * a throw or nothing leaves the room fresh, asked again at the next
	 * start (after a throw, also at the next dial). The payload is admitted
	 * like a stored container, then stored as one snapshot record with its
	 * registry, atomically. The deletes it carries of items it lacks (an
	 * `onSave` mirror holds the waiting ones) are stored apart, as one
	 * `pending` record, as a frame's are: acknowledged by id, reclaimed by
	 * compaction.
	 */
	private async seed() {
		const room = this.room;
		let found: LoadedDocument | null | undefined;
		try {
			found = await room.options.onLoad?.();
		} catch (error) {
			return this.fail(error, true);
		}
		if (found == null) return;
		noTimers(() => {
			let doc: YDoc;
			let replicas: ReplicaOwner[] | null;
			try {
				// JSON is seeded deterministically: a client seeding the same value writes the same update.
				const loaded = loadedUpdate(found, ({ children, data }) => {
					const scratch = crdt.createDoc();
					const facade = room.facadeOf(scratch);
					facade.seed(children, data);
					facade.dispose();
					const update = Y.encodeStateAsUpdate(scratch);
					scratch.destroy();
					return update;
				});
				doc = admit(loaded.update, `room ${room.ctx.id} onLoad`, () => room.history.restoreKeep);
				replicas = loaded.replicas;
			} catch (error) {
				return this.fail(error, false);
			}
			const waiting = pendingDeletes(doc);
			const snapshot = liveState(doc);
			let record = -1;
			try {
				room.ctx.storage.transactionSync(() => {
					record = this.insert('snapshot', snapshot);
					this.touch();
					if (!waiting.isEmpty()) this.insert('pending', deletesUpdate(waiting));
					// Without a registry, every id with content is left claimable (user
					// ''). As in `register`, an unowned row never replaces an owner a
					// dial registered while the room stayed fresh.
					const owners =
						replicas ?? [...stateVector(doc).keys()].map((replica) => ({ replica, user: '' }));
					for (const { replica, user } of owners) {
						room.sql.exec(
							`INSERT ${user ? 'OR REPLACE' : 'OR IGNORE'} INTO ${room.tables.replicas} (replica, user) VALUES (?, ?)`,
							replica,
							user
						);
					}
				});
			} catch (error) {
				return this.fail(error, true);
			}
			room.replicas.invalidate();
			room.live?.destroy();
			this.adopt(doc);
			this.storedWaiting = waiting;
			this.#compressLater(record, snapshot);
		});
	}

	/**
	 * Restore the live doc from the stored rows. A read of the rows that
	 * fails is the storage's fault: retryable, the next dial loads again
	 * (at cold start, at a retry, after a rebuild). A container that reads
	 * but cannot be restored (a torn record, another generation, bytes the
	 * engine refuses) is refused for good.
	 */
	#ensureTables() {
		const { sql, tables } = this.room;
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${tables.rows} (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				kind TEXT NOT NULL,
				record INTEGER NOT NULL,
				part INTEGER NOT NULL,
				parts INTEGER NOT NULL,
				bytes BLOB NOT NULL
			)`
		);
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${tables.replicas} (replica INTEGER PRIMARY KEY, user TEXT NOT NULL)`
		);
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${tables.meta} (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`
		);
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${tables.epochs} (at INTEGER PRIMARY KEY, sv BLOB NOT NULL)`
		);
		sql.exec(`CREATE TABLE IF NOT EXISTS ${tables.editors} (user TEXT PRIMARY KEY)`);
		sql.exec(
			`CREATE TABLE IF NOT EXISTS ${tables.restore} (
				id INTEGER PRIMARY KEY CHECK (id = 0),
				key TEXT NOT NULL,
				user TEXT,
				at INTEGER NOT NULL,
				inserts BLOB NOT NULL,
				deletes BLOB NOT NULL
			)`
		);
		this.#tablesReady = true;
	}

	private load() {
		const room = this.room;
		room.state.failure = null;
		this.retryable = false;
		let records: StoredRecord[];
		try {
			if (!this.#tablesReady) {
				const { sql, tables } = room;
				const existingTables =
					this.#preloaded !== null && this.#preloaded.length > 0
						? (sql
								.exec<{
									n: number;
								}>(
									`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?, ?, ?)`,
									tables.rows,
									tables.replicas,
									tables.meta,
									tables.epochs,
									tables.editors,
									tables.restore
								)
								.one().n ?? 0)
						: 0;
				if (existingTables === 6) {
					this.#tablesReady = true;
				} else {
					this.#ensureTables();
				}
			}
			room.scheduler.readDues();
			room.history.loadRestore();
			if (this.#preloaded === null) this.#nextRecord = 0;
			records = this.records();
		} catch (error) {
			return this.fail(error, !(error instanceof TornRecord));
		}
		try {
			if (records.length === 0) {
				// A fresh room: the generation record is written with the first stored record.
				room.state.origin = { kind: 'fresh' };
				this.documentBytes = 0;
				this.storedWaiting = Y.createIdSet();
				this.adopt(roomDoc(() => room.history.restoreKeep));
				return;
			}
			const [generation, ...rest] = records;
			const found = JSON.parse(new TextDecoder().decode(generation.bytes));
			if (generation.kind !== 'generation' || !isGenerationRecord(found)) {
				throw new E.GenerationMismatchError(`room ${room.ctx.id}`, found);
			}
			// Applied in one transaction, never merged first: a merge of the
			// records keeps every keystroke's struct and the deleted content.
			const doc = admit(
				rest.map((record) => record.bytes),
				`room ${room.ctx.id}`,
				() => room.history.restoreKeep
			);
			this.documentBytes = rest.reduce((n, record) => n + record.bytes.length, 0);
			this.watch();
			this.adopt(doc);
			// Every delete the engine holds waiting came from the rows.
			this.storedWaiting = pendingDeletes(doc);
			room.state.origin = { kind: 'restored', records: rest.length };
			this.updates = rest.filter((record) => record.kind !== 'snapshot').length;
		} catch (error) {
			this.fail(error, false);
		}
	}

	/** The bytes of the stored `pending` records (uncompressed, as every record but a snapshot). */
	pendingBytes(): number {
		return (
			this.room.sql
				.exec<{
					n: number | null;
				}>(`SELECT SUM(length(bytes)) AS n FROM ${this.room.tables.rows} WHERE kind = 'pending'`)
				.one().n ?? 0
		);
	}

	/**
	 * Reassembled logical records in write order (of one kind, with
	 * `only`); a torn record throws. A snapshot stored compressed is
	 * inflated (gzip's magic never starts an update nor the record's JSON).
	 */
	records(only?: RowKind): StoredRecord[] {
		if (only === undefined && this.#preloaded !== null) {
			const out = this.#preloaded;
			this.#preloaded = null;
			return out;
		}
		const rows = this.room.sql
			.exec<Row>(
				`SELECT kind, record, part, parts, bytes FROM ${this.room.tables.rows}${only ? ' WHERE kind = ?' : ''} ORDER BY seq`,
				...(only ? [only] : [])
			)
			.toArray();
		for (const row of rows) this.#nextRecord = Math.max(this.#nextRecord, row.record + 1);
		return reassemble(rows).map((record) => {
			if (!isGzip(record.bytes)) return record;
			if (this.inflated?.record !== record.record) throw new CompressedRecord();
			return { ...record, bytes: this.inflated.bytes };
		});
	}

	/**
	 * One logical record split into rows ≤ `maxRowBytes` (callers run it in
	 * a transaction). The first record of an empty container brings the
	 * generation record with it.
	 */
	insert(kind: RowKind, bytes: Uint8Array): number {
		if (this.#nextRecord === 0 && kind !== 'generation') {
			this.insert('generation', encodeJSON(GENERATION_RECORD));
		}
		const record = this.#nextRecord++;
		this.#writeRecord(kind, record, bytes);
		if (kind !== 'generation') {
			this.documentBytes += bytes.length;
			this.watch();
		}
		return record;
	}

	/** Record `record`'s rows (at the row positions `seqs`, when given). */
	#writeRecord(kind: RowKind, record: number, bytes: Uint8Array, seqs?: number[]) {
		const { sql, tables, limits } = this.room;
		const parts = Math.max(1, Math.ceil(bytes.length / limits.maxRowBytes));
		for (let part = 0; part < parts; part++) {
			const row = bytes.subarray(part * limits.maxRowBytes, (part + 1) * limits.maxRowBytes);
			if (seqs) {
				sql.exec(
					`INSERT INTO ${tables.rows} (seq, kind, record, part, parts, bytes) VALUES (?, ?, ?, ?, ?, ?)`,
					seqs[part],
					kind,
					record,
					part,
					parts,
					row
				);
			} else {
				sql.exec(
					`INSERT INTO ${tables.rows} (kind, record, part, parts, bytes) VALUES (?, ?, ?, ?, ?)`,
					kind,
					record,
					part,
					parts,
					row
				);
			}
		}
	}

	/**
	 * Compress snapshot `record` in place once it is stored: gzip is
	 * asynchronous, and the store-before-ack path is not. Its rows are
	 * rewritten (at their positions) only while it is still the stored
	 * snapshot and only when that shrinks it; the raw bytes stay in memory
	 * (`inflated`) for a rebuild's synchronous read.
	 */
	#compressLater(record: number, raw: Uint8Array) {
		const room = this.room;
		const job = packed(raw)
			.then((bytes) =>
				noTimers(() => {
					if (bytes === raw) return;
					const rows = room.sql
						.exec<{
							seq: number;
						}>(
							`SELECT seq FROM ${room.tables.rows} WHERE record = ? AND kind = 'snapshot' ORDER BY part`,
							record
						)
						.toArray();
					// Replaced since (a compaction, a reset): nothing to do.
					if (rows.length !== Math.max(1, Math.ceil(raw.length / room.limits.maxRowBytes))) return;
					room.ctx.storage.transactionSync(() => {
						room.sql.exec(`DELETE FROM ${room.tables.rows} WHERE record = ?`, record);
						this.#writeRecord(
							'snapshot',
							record,
							bytes,
							rows.map((row) => row.seq)
						);
					});
					this.inflated = { record, bytes: raw as Uint8Array<ArrayBuffer> };
				})
			)
			.catch((error) => room.note({ reason: 'storage', detail: `compression: ${String(error)}` }));
		this.#compressing = job;
		room.ctx.waitUntil?.(job);
	}

	/** Resolves once the snapshot compression in flight, if any, is stored. */
	async compressed(): Promise<void> {
		await this.#compressing;
	}

	/** Compaction (`AttachedDocument.compact`). */
	compact(): { rows: number } {
		const room = this.room;
		const { sql, tables } = room;
		return noTimers(() => {
			this.heal();
			const doc = room.requireDoc();
			const started = now();
			// Only the waiting deletes are read back: the snapshot is the live doc.
			const pending = this.storedWaiting.isEmpty() ? [] : this.records('pending');
			// The live state, never a merge of the records: memory never
			// runs ahead of storage, so it is what they hold, collected.
			const snapshot = liveState(doc);
			const sockets = new Set<number>();
			for (const ws of room.ctx.getWebSockets(SOCKET_TAG)) {
				const replica = (ws.deserializeAttachment() as Attachment | null)?.replica;
				if (replica != null) sockets.add(replica);
			}
			const registered = sql
				.exec<{ replica: number }>(`SELECT replica FROM ${tables.replicas}`)
				.toArray()
				.map(({ replica }) => replica);
			const known = new Set([...registered, ...sockets]);
			// Waiting deletes stay apart (a discarded forgery drops them,
			// `#settleDeletes`): the stored ones the engine still holds waiting.
			const all = pendingDeletes(doc);
			const stored = storedPending(pending);
			const waiting = Y.diffIdSet(stored, Y.diffIdSet(stored, all));
			const still = addIds(Y.createIdSet(), waiting, (client) => known.has(client));
			// Memory never runs ahead of storage: the live state vector is the stored one.
			const kept = new Set([...stateVector(doc).keys(), ...sockets, ...still.clients.keys()]);
			let record = -1;
			let rows: number;
			const measured = this.documentBytes;
			const genBytes = encodeJSON(GENERATION_RECORD);
			const pendingBytes = !still.isEmpty() ? deletesUpdate(still) : null;
			const rowCount = (len: number) => Math.max(1, Math.ceil(len / room.limits.maxRowBytes));
			try {
				room.ctx.storage.transactionSync(() => {
					sql.exec(`DELETE FROM ${tables.rows}`);
					this.documentBytes = 0;
					this.insert('generation', genBytes);
					record = this.insert('snapshot', snapshot);
					if (pendingBytes !== null) this.insert('pending', pendingBytes);
					for (const replica of registered) {
						if (!kept.has(replica)) {
							sql.exec(`DELETE FROM ${tables.replicas} WHERE replica = ?`, replica);
						}
					}
				});
				rows =
					rowCount(genBytes.length) +
					rowCount(snapshot.length) +
					(pendingBytes !== null ? rowCount(pendingBytes.length) : 0);
			} catch (error) {
				this.documentBytes = measured;
				throw error;
			}
			this.inflated = null;
			for (const replica of registered) {
				if (!kept.has(replica)) room.replicas.evict(replica);
			}
			this.updates = 0;
			this.storedWaiting = still;
			room.admission.clearStep2Cache();
			this.#compressLater(record, snapshot);
			// Unknown ids' deletes go, the ones waiting in memory with a rewrite too.
			forgetWaiting(
				doc,
				addIds(Y.createIdSet(), all, (client) => !known.has(client))
			);
			const ms = now() - started;
			tally(room.counters.compaction, ms);
			room.counters.compaction.lastBytes = snapshot.length;
			room.log({
				edytor: 'compaction',
				ms,
				bytes: snapshot.length,
				records: still.isEmpty() ? 2 : 3,
				rows
			});
			return { rows };
		});
	}

	/**
	 * A re-seed (`room.reseed.cut`): `update`, the new epoch, replaces every
	 * row (the generation record and one snapshot), in one storage
	 * transaction with `within` (the re-seed's own rows). The live document
	 * is not touched: the caller rebuilds it from the rows.
	 */
	replaceWith(update: Uint8Array, within: () => void) {
		const room = this.room;
		const measured = this.documentBytes;
		let record = -1;
		try {
			room.ctx.storage.transactionSync(() => {
				room.sql.exec(`DELETE FROM ${room.tables.rows}`);
				this.documentBytes = 0;
				// Record numbers keep growing, as at compaction: a compression of
				// an earlier snapshot never lands on this one.
				this.insert('generation', encodeJSON(GENERATION_RECORD));
				record = this.insert('snapshot', update);
				this.touch();
				within();
			});
		} catch (error) {
			this.documentBytes = measured;
			throw error;
		}
		this.inflated = null;
		this.updates = 0;
		this.storedWaiting = Y.createIdSet();
		room.admission.clearStep2Cache();
		this.#compressLater(record, update);
	}

	/**
	 * Automatic compaction, once the message that made it due is
	 * acknowledged. A failure is logged and retried after half the
	 * threshold; the edit is already stored and nobody is closed.
	 */
	compactIfDue() {
		const { compactAfter } = this.room.limits;
		if (this.updates < compactAfter || this.room.live === null) return;
		try {
			this.compact();
		} catch (error) {
			this.room.note({ reason: 'storage', detail: `compaction: ${String(error)}` });
			this.updates = Math.floor(compactAfter / 2);
		}
	}

	/**
	 * Whether storage takes an update append (`room.storage.outage`): always
	 * outside an outage; during one, a probe append of an empty row, rolled
	 * back, asks it. The outage ends at the first probe or append that
	 * succeeds.
	 */
	answers(): boolean {
		if (this.outage === null) return true;
		const { sql, tables } = this.room;
		try {
			this.room.ctx.storage.transactionSync(() => {
				sql.exec(
					`INSERT INTO ${tables.rows} (kind, record, part, parts, bytes) VALUES ('update', -1, 0, 1, ?)`,
					new Uint8Array(0)
				);
				throw PROBED;
			});
		} catch (error) {
			if (error !== PROBED) {
				this.outage = error;
				return false;
			}
		}
		this.outage = null;
		return true;
	}

	/** Record now as the last stored change (callers run it in the change's transaction). */
	touch() {
		this.room.sql.exec(
			`INSERT OR REPLACE INTO ${this.room.tables.meta} (key, value) VALUES ('updated', ?)`,
			Date.now()
		);
	}

	/** When the room last stored a change (`AttachedDocument.lastUpdated`). */
	lastUpdated(): number | null {
		try {
			return (
				this.room.sql
					.exec<{
						value: number;
					}>(`SELECT value FROM ${this.room.tables.meta} WHERE key = 'updated'`)
					.toArray()[0]?.value ?? null
			);
		} catch {
			return null; // no table yet
		}
	}

	/** What the rows take: bytes, logical records, rows. */
	usage(): { bytes: number; records: number; rows: number } {
		return this.room.sql
			.exec<{
				bytes: number | null;
				records: number;
				rows: number;
			}>(
				`SELECT SUM(length(bytes)) AS bytes, COUNT(DISTINCT record) AS records, COUNT(*) AS rows FROM ${this.room.tables.rows}`
			)
			.one() as { bytes: number; records: number; rows: number };
	}

	/** Drop every waiting delete, stored or in memory (`AttachedDocument.dropWaitingDeletes`). */
	dropWaitingDeletes(): { ranges: number } {
		const room = this.room;
		return noTimers(() => {
			this.heal();
			const doc = room.requireDoc();
			const dropped = pendingDeletes(doc);
			const pending = this.pendingBytes();
			room.ctx.storage.transactionSync(() => {
				room.sql.exec(`DELETE FROM ${room.tables.rows} WHERE kind = 'pending'`);
			});
			this.documentBytes -= pending;
			this.storedWaiting = Y.createIdSet();
			forgetWaiting(doc, dropped);
			this.scheduleSave();
			return { ranges: rangeCount(dropped) };
		});
	}

	/**
	 * Drop the live doc for the stored rows (a failed append, an engine
	 * fault): `doc` and `facade` are replaced, and subscriptions on the old
	 * ones end. A read that fails now is retryable: the next dial loads
	 * again. The room's own writes (`waiting`) change nothing the engine
	 * holds waiting (updates missing a dependency, deletes kept in memory):
	 * that is carried over, not lost as at a restart.
	 */
	rebuild(waiting = false) {
		const room = this.room;
		const stale = room.live;
		const pending =
			waiting && stale !== null
				? ([stale.store.pendingStructs, stale.store.pendingDs] as const)
				: null;
		if (room.unstored !== null) this.outage = room.unstored;
		room.disposeFacade();
		room.live = null;
		room.unstored = null;
		stale?.destroy();
		this.load();
		const doc = room.live as YDoc | null;
		if (pending !== null && doc !== null) {
			doc.store.pendingStructs = pending[0];
			doc.store.pendingDs = pending[1];
		}
	}

	/**
	 * A room-side write outside `transact` (straight through `facade`)
	 * whose append failed left the live doc ahead of storage: rebuild it
	 * before anything is served, read or acknowledged. Only while the room
	 * is idle (not `busy`): from inside a transaction, a frame's apply or
	 * their events (a `facade.onChange` subscriber, a
	 * `doc.on('afterAllTransactions')` listener), the failure stays for
	 * the handler — a frame's faults its sender, `transact` throws it.
	 */
	heal() {
		const room = this.room;
		if (room.unstored === null || room.live === null || room.busy) return;
		room.note({ reason: 'storage', detail: String(room.unstored) });
		this.rebuild(true);
	}

	private adopt(doc: YDoc) {
		const room = this.room;
		room.validation.reset();
		room.history.detach();
		room.disposeFacade();
		room.invalidateDocCaches();
		room.admission.clearStep2Cache();
		room.live = doc;
		// Every INTEGRATED update is persisted first, then relayed to
		// everyone but its sender (the socket is the transaction origin).
		// A failed append relays nothing; the sender's handler rebuilds.
		// Nothing may throw out of here: the engine would never emit
		// `update` again (compaction runs later, in `compactIfDue`).
		doc.on('update', (update: Uint8Array, origin: unknown, _doc: unknown, tr: unknown) => {
			room.invalidateDocCaches();
			room.admission.clearStep2Cache();
			if (room.unstored !== null) return;
			const editor = room.history.editorOf(origin);
			try {
				room.ctx.storage.transactionSync(() => {
					this.insert('update', update);
					this.touch();
					if (editor !== null) room.history.storeEditor(editor);
				});
				if (editor !== null) room.history.slotEditors.add(editor);
				this.outage = null;
				this.updates++;
				room.broadcast(updateFrame(update), origin);
				this.scheduleSave();
				this.noteChange(origin);
			} catch (error) {
				room.unstored = error;
			}
			try {
				room.moves.noteLateEdits(tr as { changed?: Map<unknown, Set<string | null>> });
			} catch (error) {
				room.note({ reason: 'internal', detail: `move: ${String(error)}` });
			}
		});
	}

	/**
	 * A change was stored: arm the purge tick (`room.purge.timing`) and open
	 * the history slot it falls in (`room.history.slots`).
	 */
	private noteChange(origin: unknown) {
		const at = this.room.clock();
		this.room.purge.noteChange(at);
		this.room.reseed.noteChange(at);
		this.room.history.noteChange(origin, at);
	}

	// ── The `onSave` mirror ─────────────────────────────────────────────

	/** The `save` task: `onSave` with the document, or the save kept due while the rows cannot be read. */
	async save(): Promise<void> {
		const room = this.room;
		const { scheduler } = room;
		if (!room.options.onSave) return scheduler.unschedule('save');
		if (room.live === null) {
			if (!this.retryable) return scheduler.unschedule('save');
			const wait = Math.min(room.limits.saveAfter * 2 ** ++this.#saveRetries, MAX_SAVE_RETRY);
			return scheduler.schedule('save', room.clock() + wait, 'replace');
		}
		this.#saveRetries = 0;
		const due = scheduler.due('save')!;
		// Cleared first: a change during `onSave` arms the next one.
		scheduler.unschedule('save');
		room.admission.clearStep2Cache();
		// One synchronous read: the registry matches the state it is saved with.
		const saved = {
			value: room.read(),
			update: Y.encodeStateAsUpdate(room.live),
			replicas: room.sql
				.exec<ReplicaOwner>(`SELECT replica, user FROM ${room.tables.replicas} ORDER BY replica`)
				.toArray()
		};
		try {
			await room.options.onSave(saved);
		} catch (error) {
			scheduler.schedule('save', due);
			throw error;
		}
	}

	/** The first unsaved change arms the save alarm; a save already due keeps its time. */
	scheduleSave() {
		const room = this.room;
		if (room.options.onSave) room.scheduler.schedule('save', room.clock() + room.limits.saveAfter);
	}
}
