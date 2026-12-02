/**
 * The frames the room sends, and the decoding of the client's: a throw
 * while reading the client's bytes is theirs (`malformed`), never the
 * room's.
 */
import * as encoding from '../../crdt/bin.js';
import { writeUtf8 } from '../../crdt/protocols/envelope.js';
import { READ_ONLY_DENIAL, SUGGEST_ONLY_DENIAL } from '../../crdt/protocols/auth.js';
import * as E from '../../crdt/protocol.js';
import type { AwarenessEntry } from '../../crdt/protocol.js';
import type { YDoc } from '../../crdt/index.js';
import { sync, type Decoded } from './context.js';
import { withoutPending } from './updates.js';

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

/** An awareness frame carrying `entries` — no `Awareness` instance involved. */
export const presenceFrame = (entries: AwarenessEntry[]): Uint8Array =>
	E.frame(E.messageAwareness, (e) => E.writeVarUint8Array(e, E.writeAwarenessEntries(entries)));

/**
 * One presence entry as the awareness codec writes it inside a frame,
 * encoded once for every recipient it waits for ({@link presenceFrameOf}).
 */
export const encodePresenceEntry = ({ clientID, clock, state }: AwarenessEntry): Uint8Array =>
	encoding.encode((e) => {
		encoding.writeVarUint(e, clientID);
		encoding.writeVarUint(e, clock);
		writeUtf8(e, JSON.stringify(state));
	});

/** An awareness frame of entries encoded apart ({@link encodePresenceEntry}): the codec's bytes. */
export const presenceFrameOf = (entries: Map<number, Uint8Array>): Uint8Array =>
	E.frame(E.messageAwareness, (e) =>
		E.writeVarUint8Array(
			e,
			encoding.encode((inner) => {
				encoding.writeVarUint(inner, entries.size);
				for (const bytes of entries.values()) encoding.writeUint8Array(inner, bytes);
			})
		)
	);

/**
 * The store-before-ack frame, sent only once what `doc` holds is stored:
 * its state vector, and the message's `deletes` the room stored (see
 * `Admission.#storedDeletes`).
 */
export const savedFrame = (doc: YDoc, deletes?: Decoded['ds']): Uint8Array =>
	E.frame(E.messageSaved, (e) => sync.writeSaved(e, doc, deletes, null));

export const step1Frame = (doc: YDoc): Uint8Array =>
	E.frame(E.messageSync, (e) => sync.writeSyncStep1(e, doc));

export const updateFrame = (update: Uint8Array): Uint8Array =>
	E.frame(E.messageSync, (e) => sync.writeUpdate(e, update));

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
	withoutPending(doc, () => E.frame(E.messageSync, (e) => sync.writeSyncStep2(e, doc, sv)));
