import * as encoding from 'lib0-v14/encoding';
import * as decoding from 'lib0-v14/decoding';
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
		const at = ({ client, clock }: Id) => `${client}:${clock}`;
		const deleted = ({ client, clock }: Id) => parts.some((p) => p.ds.has(client, clock));
		const keyOf = new Map<string, unknown>();
		for (const item of meta.values())
			for (let it: Attr | null | undefined = item; it; it = it.left)
				keyOf.set(at(it.id), it.parentSub);
		const { version, schema } = SCHEMA.metaAttrs;
		const written = new Set<unknown>();
		const rewritten = new Set<unknown>();
		const structs = parts.flatMap((p) => p.structs);
		for (let grew = true; grew; ) {
			grew = false;
			for (const s of structs) {
				if (!(s instanceof Y.Item) || keyOf.has(at(s.id))) continue;
				const key =
					s.parent === SCHEMA.roots.meta ? s.parentSub : s.origin && keyOf.get(at(s.origin));
				if (key == null) continue;
				keyOf.set(at(s.id), key);
				grew = true;
				written.add(key);
				if (deleted(s.id)) continue;
				const value = (s.content as { arr?: unknown[] }).arr?.[0];
				if (key === version && value !== SCHEMA_VERSION)
					return { kind: 'unsupported', version: value as number };
				if (key !== version && (key !== schema || value !== SCHEMA_NAME))
					return { kind: 'foreign', version: SCHEMA_VERSION, schema: value };
				rewritten.add(key);
			}
		}
		for (const key of new Set([...meta.keys(), ...written])) {
			const item = meta.get(key as string);
			const live = !!item && !item.deleted;
			if ((live || written.has(key)) && !(live && !deleted(item!.id)) && !rewritten.has(key))
				return key === version
					? { kind: 'unversioned' }
					: { kind: 'foreign', version: SCHEMA_VERSION };
		}
		return null;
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
				const own = Y.decodeUpdate(update);
				const problem = foreignStamp(doc, [own]);
				if (problem) return { applied: false, problem };
				const pending = [doc.store.pendingStructs?.update, doc.store.pendingDs].flatMap((b) =>
					b ? [Y.decodeUpdate(b)] : []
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
			const ours = Y.decodeStateVector(Y.encodeStateVector(doc));
			for (const [c, k] of Y.decodeStateVector(sv)) if ((ours.get(c) ?? 0) < k) return true;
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
