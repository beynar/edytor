import * as encoding from '../bin.js';
import * as decoding from '../bin.js';
import { SCHEMA, SCHEMA_NAME, SCHEMA_VERSION } from '../edytor-doc.js';
import type { SchemaProblem } from '../admission.js';
import type { EngineApi, YDoc } from '../engine-api.js';
import { asEngineDoc, attrItems } from '../structs.js';

export type SyncProtocol = ReturnType<typeof bindSync>;
type Id = { client: number; clock: number };
type Attr = { id: Id; deleted: boolean; parentSub?: string | null; left?: Attr | null };
/** A decoded update: its structs and its delete set. */
type Decoded = ReturnType<EngineApi['decodeUpdate']>;
/** An engine id set (a delete set). */
export type IdSet = Decoded['ds'];

/** Sync message subtypes (the varuint after `messageSync`). */
export const messageYjsSyncStep1 = 0;
export const messageYjsSyncStep2 = 1;
export const messageYjsUpdate = 2;

/** Cache decoded updates by exact Uint8Array reference (internal; avoids re-decoding the same frame or pending buffer). */
const decodedCache = new WeakMap<Uint8Array, Decoded>();

/** Record `decoded` for `update` so `applyRemote` and `pendingDeletes` skip re-decoding the same buffer. */
export const rememberDecoded = (update: Uint8Array, decoded: Decoded): Decoded => {
	decodedCache.set(update, decoded);
	return decoded;
};

/** Decode `update` once per Uint8Array instance. */
export const decodeCached = (Y: EngineApi, update: Uint8Array): Decoded => {
	let d = decodedCache.get(update);
	if (!d) {
		d = Y.decodeUpdate(update);
		decodedCache.set(update, d);
	}
	return d;
};

/**
 * Bind the sync protocol to a concrete engine module (the vendored v14 `Y`).
 */
export const bindSync = (Y: EngineApi) => {
	const remoteApplyOrigin = Symbol('edytor-remote-apply');
	const writeMsg = (e: encoding.Encoder, type: number, bytes: Uint8Array) => {
		encoding.writeVarUint(e, type);
		encoding.writeVarUint8Array(e, bytes);
	};

	const foreignStamp = (doc: YDoc, parts: Decoded[]): SchemaProblem | null => {
		const meta = attrItems<Attr>(asEngineDoc(doc).get(SCHEMA.roots.meta));
		const deleted = (c: number, k: number) => parts.some((p) => p.ds.has(c, k));
		const keyOf = new Map<number, Map<number, unknown>>();
		const getKey = (c: number, k: number) => keyOf.get(c)?.get(k);
		const setKey = (c: number, k: number, v: unknown) => {
			let m = keyOf.get(c);
			if (!m) keyOf.set(c, (m = new Map()));
			m.set(k, v);
		};
		for (const item of meta.values())
			for (let it: Attr | null | undefined = item; it; it = it.left)
				setKey(it.id.client, it.id.clock, it.parentSub);
		const { version, schema } = SCHEMA.metaAttrs;
		const written = new Set<unknown>();
		const rewritten = new Set<unknown>();
		const structs = parts.length === 1 ? parts[0].structs : parts.flatMap((p) => p.structs);
		let anyMeta = false;
		for (let grew = true; grew; ) {
			grew = false;
			for (const s of structs) {
				if (!(s instanceof Y.Item)) continue;
				const { client, clock } = s.id;
				if (s.parent !== SCHEMA.roots.meta && (!s.origin || !keyOf.has(s.origin.client))) continue;
				if (getKey(client, clock) !== undefined) continue;
				const key =
					s.parent === SCHEMA.roots.meta ? s.parentSub : getKey(s.origin!.client, s.origin!.clock);
				if (key == null) continue;
				setKey(client, clock, key);
				grew = anyMeta = true;
				written.add(key);
				if (deleted(client, clock)) continue;
				const value = (s.content as { arr?: unknown[] }).arr?.[0];
				if (key === version && value !== SCHEMA_VERSION)
					return { kind: 'unsupported', version: value as number };
				if (key !== version && (key !== schema || value !== SCHEMA_NAME))
					return { kind: 'foreign', version: SCHEMA_VERSION, schema: value };
				rewritten.add(key);
			}
			if (!anyMeta) break;
		}
		for (const key of written.size ? new Set([...meta.keys(), ...written]) : meta.keys()) {
			const item = meta.get(key as string);
			const live = !!item && !item.deleted;
			if (
				(live || written.has(key)) &&
				!(live && !deleted(item!.id.client, item!.id.clock)) &&
				!rewritten.has(key)
			)
				return key === version
					? { kind: 'unversioned' }
					: { kind: 'foreign', version: SCHEMA_VERSION };
		}
		return null;
	};

	const clockOf = (doc: YDoc, c: number): number => {
		const skip = doc.store.skips.clients.get(c)?.getIds()[0];
		if (skip) return skip.clock;
		const last = doc.store.clients.get(c)?.at(-1);
		return last ? last.id.clock + last.length : 0;
	};

	return {
		messageYjsSyncStep1,
		messageYjsSyncStep2,
		messageYjsUpdate,
		remoteApplyOrigin,
		writeSyncStep1: (encoder: encoding.Encoder, doc: YDoc) =>
			writeMsg(encoder, messageYjsSyncStep1, Y.encodeStateVector(doc)),
		writeSyncStep2: (encoder: encoding.Encoder, doc: YDoc, encodedStateVector?: Uint8Array) =>
			writeMsg(encoder, messageYjsSyncStep2, Y.encodeStateAsUpdate(doc, encodedStateVector)),
		writeUpdate: (encoder: encoding.Encoder, update: Uint8Array) =>
			writeMsg(encoder, messageYjsUpdate, update),
		applyRemote: (
			doc: YDoc,
			update: Uint8Array,
			transactionOrigin: unknown,
			errorHandler?: (error: Error) => unknown
		): { applied: boolean; problem: SchemaProblem | null; discarded?: SchemaProblem } => {
			try {
				const own = decodeCached(Y, update);
				const problem = foreignStamp(doc, [own]);
				if (problem) return { applied: false, problem };
				const pending = [doc.store.pendingStructs?.update, doc.store.pendingDs].flatMap((b) =>
					b ? [decodeCached(Y, b)] : []
				);
				const discarded = pending.length ? foreignStamp(doc, [own, ...pending]) : null;
				if (discarded) doc.store.pendingStructs = doc.store.pendingDs = null;
				Y.applyUpdate(doc, update, transactionOrigin ?? remoteApplyOrigin);
				return discarded
					? { applied: true, problem: null, discarded }
					: { applied: true, problem: null };
			} catch (error) {
				errorHandler?.(error as Error);
				console.error('Caught error while handling a Yjs update', error);
				return { applied: false, problem: null };
			}
		},
		lacks: (doc: YDoc, sv: Uint8Array): boolean => {
			for (const [c, k] of Y.decodeStateVector(sv)) if (clockOf(doc, c) < k) return true;
			return false;
		},
		writeSaved: (
			encoder: encoding.Encoder,
			doc: YDoc,
			deletes?: IdSet,
			unstored: IdSet | null = doc.store.pendingDs && Y.decodeUpdate(doc.store.pendingDs).ds
		): void => {
			encoding.writeVarUint8Array(encoder, Y.encodeStateVector(doc));
			const held = deletes && unstored ? Y.diffIdSet(deletes, unstored) : deletes;
			if (!held || held.isEmpty()) return;
			const body = new Y.UpdateEncoder();
			encoding.writeVarUint(body.restEncoder, 0);
			Y.writeIdSet(body, held);
			encoding.writeVarUint8Array(encoder, body.toUint8Array());
		},
		readSaved: (decoder: decoding.Decoder): { stateVector: Uint8Array; deletes: IdSet | null } => ({
			stateVector: decoding.readVarUint8Array(decoder),
			deletes: decoding.hasContent(decoder)
				? Y.decodeUpdate(decoding.readVarUint8Array(decoder)).ds
				: null
		})
	};
};
