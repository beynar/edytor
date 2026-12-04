/**
 * The frames the room sends, and the decoding of the client's: a throw
 * while reading the client's bytes is theirs (`malformed`), never the
 * room's.
 */
import * as encoding from '../../crdt/bin.js';
import { Y } from '../../crdt/engine.js';
import { READ_ONLY_DENIAL, SUGGEST_ONLY_DENIAL } from '../../crdt/protocols/auth.js';
import * as E from '../../crdt/protocol.js';
import type { AwarenessEntry } from '../../crdt/protocol.js';
import type { YDoc } from '../../crdt/index.js';
import { type Decoded } from './context.js';
import { withoutPending } from './updates.js';

const utf8 = new TextEncoder();

const varUintLen = (n: number): number => {
	let len = 1;
	while (n > 127) {
		len++;
		n = Math.floor(n / 128);
	}
	return len;
};

const putVarUint = (out: Uint8Array, pos: number, n: number): number => {
	while (n > 127) {
		out[pos++] = 128 | (127 & n);
		n = Math.floor(n / 128);
	}
	out[pos++] = n;
	return pos;
};

const GEN_LEN = varUintLen(E.GENERATION);

/** Single-allocation frame wrapper: `GENERATION | type | [subType] | varUint8Array(payload)`. */
const wrapPayload = (type: number, subType: number | null, payload: Uint8Array): Uint8Array => {
	const headerLen =
		GEN_LEN +
		varUintLen(type) +
		(subType === null ? 0 : varUintLen(subType)) +
		varUintLen(payload.length);
	const out = new Uint8Array(headerLen + payload.length);
	let pos = putVarUint(out, 0, E.GENERATION);
	pos = putVarUint(out, pos, type);
	if (subType !== null) pos = putVarUint(out, pos, subType);
	pos = putVarUint(out, pos, payload.length);
	out.set(payload, pos);
	return out;
};

/** The client's bytes do not decode: the only `malformed` refusal. */
export class MalformedFrame extends Error {}

/** Decode the client's bytes: a throw is theirs (`malformed`), not the room's. */
export const decode = <T>(read: () => T): T => {
	try {
		return read();
	} catch (error) {
		throw new MalformedFrame(String(error));
	}
};

/** Encode one presence entry from pre-encoded UTF-8 JSON bytes into a single buffer. */
export const encodePresenceEntryBytes = (
	clientID: number,
	clock: number,
	stateUtf8: Uint8Array
): Uint8Array => {
	const out = new Uint8Array(
		varUintLen(clientID) + varUintLen(clock) + varUintLen(stateUtf8.length) + stateUtf8.length
	);
	let pos = putVarUint(out, 0, clientID);
	pos = putVarUint(out, pos, clock);
	pos = putVarUint(out, pos, stateUtf8.length);
	out.set(stateUtf8, pos);
	return out;
};

/**
 * One presence entry as the awareness codec writes it inside a frame,
 * encoded once for every recipient it waits for ({@link presenceFrameOf}).
 */
export const encodePresenceEntry = ({ clientID, clock, state }: AwarenessEntry): Uint8Array =>
	encodePresenceEntryBytes(clientID, clock, utf8.encode(JSON.stringify(state)));

/** An awareness frame carrying `entries` — no `Awareness` instance involved. */
export const presenceFrame = (entries: AwarenessEntry[]): Uint8Array => {
	const encoded: Uint8Array[] = [];
	for (const entry of entries) encoded.push(encodePresenceEntry(entry));
	return presenceFrameList(encoded);
};

/** Single-allocation awareness frame over pre-encoded entry byte arrays (pass an Array or Map, never a one-shot iterator). */
export const presenceFrameList = (entries: readonly Uint8Array[]): Uint8Array => {
	const n = entries.length;
	let entriesBytes = 0;
	for (let i = 0; i < n; i++) entriesBytes += entries[i].length;
	const innerLen = varUintLen(n) + entriesBytes;
	const headerLen = GEN_LEN + varUintLen(E.messageAwareness) + varUintLen(innerLen);
	const out = new Uint8Array(headerLen + innerLen);
	let pos = putVarUint(out, 0, E.GENERATION);
	pos = putVarUint(out, pos, E.messageAwareness);
	pos = putVarUint(out, pos, innerLen);
	pos = putVarUint(out, pos, n);
	for (let i = 0; i < n; i++) {
		out.set(entries[i], pos);
		pos += entries[i].length;
	}
	return out;
};

/** An awareness frame of entries encoded apart ({@link encodePresenceEntry}): the codec's bytes. */
export const presenceFrameOf = (entries: Map<number, Uint8Array>): Uint8Array => {
	const n = entries.size;
	let entriesBytes = 0;
	for (const b of entries.values()) entriesBytes += b.length;
	const innerLen = varUintLen(n) + entriesBytes;
	const headerLen = GEN_LEN + varUintLen(E.messageAwareness) + varUintLen(innerLen);
	const out = new Uint8Array(headerLen + innerLen);
	let pos = putVarUint(out, 0, E.GENERATION);
	pos = putVarUint(out, pos, E.messageAwareness);
	pos = putVarUint(out, pos, innerLen);
	pos = putVarUint(out, pos, n);
	for (const b of entries.values()) {
		out.set(b, pos);
		pos += b.length;
	}
	return out;
};

/**
 * The store-before-ack frame, sent only once what `doc` holds is stored:
 * its state vector, and the message's `deletes` the room stored (see
 * `Admission.#storedDeletes`).
 */
export const savedFrame = (
	docOrSv: YDoc | Uint8Array,
	deletes?: Decoded['ds'] | null
): Uint8Array => {
	const sv = docOrSv instanceof Uint8Array ? docOrSv : Y.encodeStateVector(docOrSv);
	if (!deletes || deletes.isEmpty()) return wrapPayload(E.messageSaved, null, sv);
	const body = new Y.UpdateEncoder();
	encoding.writeVarUint(body.restEncoder, 0);
	Y.writeIdSet(body, deletes);
	const delBytes = body.toUint8Array();
	const out = new Uint8Array(
		GEN_LEN +
			varUintLen(E.messageSaved) +
			varUintLen(sv.length) +
			sv.length +
			varUintLen(delBytes.length) +
			delBytes.length
	);
	let pos = putVarUint(out, 0, E.GENERATION);
	pos = putVarUint(out, pos, E.messageSaved);
	pos = putVarUint(out, pos, sv.length);
	out.set(sv, pos);
	pos += sv.length;
	pos = putVarUint(out, pos, delBytes.length);
	out.set(delBytes, pos);
	return out;
};

export const step1Frame = (docOrSv: YDoc | Uint8Array): Uint8Array =>
	wrapPayload(
		E.messageSync,
		E.messageYjsSyncStep1,
		docOrSv instanceof Uint8Array ? docOrSv : Y.encodeStateVector(docOrSv)
	);

export const step2Frame = (update: Uint8Array): Uint8Array =>
	wrapPayload(E.messageSync, E.messageYjsSyncStep2, update);

export const updateFrame = (update: Uint8Array): Uint8Array =>
	wrapPayload(E.messageSync, E.messageYjsUpdate, update);

/** The read-only notice at the join: a state, not a refusal. */
export const readOnlyFrame = (): Uint8Array => E.frame(E.messageAuth, (e) => E.writeReadOnly(e));

/** The denial of a read-only socket's write: it stays, and still syncs. */
export const readOnlyDenialFrame = (): Uint8Array =>
	E.frame(E.messageAuth, (e) => E.writePermissionDenied(e, READ_ONLY_DENIAL));

/** The denial of what a suggest-only socket may not write (stripped): it stays, and still syncs. */
export const suggestOnlyDenialFrame = (): Uint8Array =>
	E.frame(E.messageAuth, (e) => E.writePermissionDenied(e, SUGGEST_ONLY_DENIAL));

/** The room's epoch, to a socket that dialed an older one (`room.reseed.protocol`). */
export const epochFrame = (epoch: number): Uint8Array =>
	E.frame(E.messageAuth, (e) => E.writeEpoch(e, epoch));

/** The socket's access, at the join and at a change in place (`write`, `suggest`, `comment`, `read`). */
export const accessFrame = (access: string): Uint8Array =>
	E.frame(E.messageAuth, (e) => E.writeAccess(e, access));

/** A Step2 of what the room STORED: the engine's pending store (never stored) is left out. */
export const storedStep2 = (doc: YDoc, sv: Uint8Array): Uint8Array =>
	step2Frame(withoutPending(doc, () => Y.encodeStateAsUpdate(doc, sv)));
