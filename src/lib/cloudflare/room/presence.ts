/**
 * Presence through the instance-free codec (`room.presence.*`): each
 * socket publishes only its own replica's entry, relayed with its actor
 * set to the verified user, held past the presence rate and released at
 * a later message (no timer), relayed within the room's fan-out budget
 * (past it, coalesced per recipient), and its departure announced when
 * the socket goes.
 */
import { semanticsMismatch } from '../../crdt/semantics.js';
import type { AwarenessEntry } from '../../crdt/protocol.js';
import type { YDoc } from '../../crdt/index.js';
import type { Attachment } from '../DocumentRoom.js';
import { allowance, type Allowances } from './admission.js';
import { encodeJSON, type RoomContext } from './context.js';
import {
	encodePresenceEntry,
	encodePresenceEntryBytes,
	presenceFrame,
	presenceFrameList,
	presenceFrameOf
} from './frames.js';

/**
 * A presence entry as the room relays it: a state that names an actor
 * (`actor`, as every view publishes) names the socket's verified user
 * (`room.attribution.trust`), whatever the client wrote there. A state with no `actor` claims
 * no identity and is relayed as it is.
 */
const verifiedPresence = (entry: AwarenessEntry, user: string): AwarenessEntry => {
	const { state } = entry;
	if (state === null || typeof state !== 'object' || Array.isArray(state)) return entry;
	if (!('actor' in state)) return entry;
	const actor = state.actor;
	const claimed =
		actor !== null && typeof actor === 'object' && !Array.isArray(actor)
			? (actor as Record<string, unknown>)
			: {};
	if (claimed.id === user) return entry;
	return { ...entry, state: { ...state, actor: { ...claimed, id: user } } };
};

export class RoomPresence {
	/** Each socket's presence allowance, a bucket of its own. */
	readonly #allowances: Allowances = new WeakMap();
	/** Sockets in a burst past their presence rate, logged once (`overRate`). */
	private readonly bursts = new WeakSet<WebSocket>();
	/**
	 * Each socket's newest presence entry past its rate, relayed once the
	 * rate allows (the end of any message), or replaced by a newer one.
	 */
	private readonly held = new Map<WebSocket, AwarenessEntry>();
	/**
	 * Each recipient's entries waiting past the fan-out budget
	 * (`room.presence.fanout`): by replica, the newest, encoded once for
	 * every recipient. In order of the recipients' first waiting entry, so
	 * the budget serves them in turn.
	 */
	private readonly waiting = new Map<WebSocket, Map<number, Uint8Array>>();
	/** The room's presence frame budget: a token bucket, a one-second burst (memory: a wake refills it). */
	private readonly budget = { tokens: Number.NaN, at: 0 };
	/** Pre-encoded wire bytes per active replica (eliminates repeated JSON.stringify on snapshot/fanOut). */
	private readonly encoded = new Map<number, Uint8Array>();
	/** Last advertised semantics JSON string per replica (avoids double JSON.stringify on dev ticks). */
	private readonly lastSemantics = new Map<number, string>();

	constructor(private readonly room: RoomContext) {}

	/** The latest entry per replica, for join snapshots (`AttachedDocument.presence`). */
	private get entries(): Map<number, AwarenessEntry> {
		return this.room.state.presence;
	}

	/** Drop all presence entries and their cached wire bytes (after reset or reseed). */
	clear() {
		this.entries.clear();
		this.encoded.clear();
		this.lastSemantics.clear();
	}

	/** Every entry the room holds, as one frame (a join, a query). */
	snapshot(): Uint8Array {
		if (this.encoded.size === this.entries.size) return presenceFrameOf(this.encoded);
		return presenceFrame([...this.entries.values()]);
	}

	/**
	 * The presence rate quota (`room.presence.quota`): `maxPresencePerSecond`
	 * on a bucket of the socket's own. `false`: over it.
	 */
	allow(ws: WebSocket): boolean {
		if (!allowance(this.#allowances, ws, this.room.limits.maxPresencePerSecond)) return false;
		this.bursts.delete(ws);
		return true;
	}

	/**
	 * Presence for the socket's own replica only (bound by `authorize`,
	 * else by its first entry): the newest clock wins, the attachment
	 * records the clock, the accepted entry is relayed — to its sender too
	 * (a no-op for it), so a lone socket hears from the room at every
	 * renewal and is never torn down as silent. Entries for other replicas
	 * (a client re-sending what it heard) are dropped.
	 */
	onPresence(ws: WebSocket, attachment: Attachment, doc: YDoc, entries: AwarenessEntry[]) {
		const room = this.room;
		let replica = attachment.replica;
		if (replica === null && entries.length > 0) {
			replica = entries[0].clientID;
			if (!room.replicas.bind(attachment.user, replica, doc, !attachment.readOnly)) {
				return room.refuse(ws, { reason: 'replica', detail: replica });
			}
		}
		const found = entries.find((candidate) => candidate.clientID === replica);
		if (found === undefined || replica === null) return;
		// The relayed state names the verified user as its actor (`room.attribution.trust`).
		const entry = verifiedPresence(found, attachment.user);
		const known = this.entries.get(replica);
		if (known && known.clock > entry.clock) return;
		// Encode state JSON once: reused for both the size quota check and the wire entry.
		let entryBytes: Uint8Array | null = null;
		if (entry.state !== null) {
			const stateUtf8 = encodeJSON(entry.state);
			if (stateUtf8.length > room.limits.maxPresenceBytes) {
				return room.note({
					reason: 'presence',
					detail: {
						user: attachment.user,
						quota: 'size',
						bytes: stateUtf8.length,
						limit: room.limits.maxPresenceBytes
					}
				});
			}
			entryBytes = encodePresenceEntryBytes(replica, entry.clock, stateUtf8);
		}
		this.#compareSemantics(attachment.user, replica, entry);
		if (entry.state === null) {
			this.entries.delete(replica);
			this.encoded.delete(replica);
			this.lastSemantics.delete(replica);
		} else {
			this.entries.set(replica, entry);
			this.encoded.set(replica, entryBytes!);
		}
		ws.serializeAttachment({
			...attachment,
			replica,
			clock: entry.state === null ? null : entry.clock
		} satisfies Attachment);
		// The rate quota: past it, the newest entry waits for the next token.
		if (!this.allow(ws)) {
			this.held.set(ws, entry);
			return this.overRate(ws, attachment);
		}
		this.held.delete(ws);
		if (entry.state === null) this.remove(entry, ws);
		else this.fanOutEncoded([[replica, entryBytes!]]);
	}

	/**
	 * Relay accepted entries (`room.presence.fanout`): to every socket, the
	 * sender too (liveness). Within the room's budget of frames a second
	 * (`maxPresenceFanout`), at once, in one frame; past it, or while
	 * entries wait already, they wait per recipient, the newest of each
	 * replica, and {@link drain} sends each recipient's in one frame.
	 */
	private fanOut(entries: AwarenessEntry[]) {
		const encoded = entries.map(
			(entry) =>
				[entry.clientID, this.encoded.get(entry.clientID) ?? encodePresenceEntry(entry)] as const
		);
		this.fanOutEncoded(encoded);
	}

	private fanOutEncoded(encoded: ReadonlyArray<readonly [number, Uint8Array]>) {
		const sockets = this.room.sockets();
		if (sockets.length === 0) return;
		if (this.waiting.size === 0 && this.take(sockets.length)) {
			const bytes =
				encoded.length === 1
					? presenceFrameList([encoded[0][1]])
					: presenceFrameList(encoded.map(([, b]) => b));
			return this.room.broadcast(bytes, null, sockets);
		}
		for (const socket of sockets) {
			let waits = this.waiting.get(socket);
			if (waits === undefined) this.waiting.set(socket, (waits = new Map()));
			for (const [replica, bytes] of encoded) waits.set(replica, bytes);
		}
		this.drain();
	}

	/**
	 * A removal goes out at once, never to its sender, and takes the
	 * replica's waiting entries with it: none follows it out.
	 */
	private remove(entry: AwarenessEntry, sender: WebSocket) {
		for (const waits of this.waiting.values()) waits.delete(entry.clientID);
		this.room.broadcast(presenceFrame([entry]), sender);
	}

	/** Take `frames` from the room's fan-out budget. `false`: not that many left. */
	private take(frames: number): boolean {
		const perSecond = this.room.limits.maxPresenceFanout;
		const now = Date.now();
		const { budget } = this;
		budget.tokens = Number.isNaN(budget.tokens)
			? perSecond
			: Math.min(perSecond, budget.tokens + ((now - budget.at) / 1000) * perSecond);
		budget.at = now;
		if (budget.tokens < frames) return false;
		budget.tokens -= frames;
		return true;
	}

	/**
	 * Send the waiting entries the budget has frames for: each recipient's
	 * in one frame, the recipients in turn (no timer: at the end of every
	 * message the room handles, and as entries arrive). What the budget
	 * cannot send yet waits for the next message (every client renews its
	 * presence every 15 s).
	 */
	private drain() {
		const { room } = this;
		for (const [ws, waits] of this.waiting) {
			if (ws.readyState !== WebSocket.OPEN || waits.size === 0) {
				this.waiting.delete(ws);
				continue;
			}
			if (!this.take(1)) return;
			this.waiting.delete(ws);
			const frame = presenceFrameOf(waits);
			try {
				room.send(ws, frame);
				room.counters.fanOut.messages++;
				room.counters.fanOut.bytes += frame.length;
			} catch {
				// a socket that died meanwhile gets its close event
			}
		}
	}

	/**
	 * The dev-time roles check: a client's presence advertises the
	 * digest of its document's roles (`semantics`, development builds); one
	 * naming kinds, marks or a default type the room reads otherwise is
	 * logged (`semantics`), once per digest the client advertises. Never a
	 * refusal: a client without a plugin, or with roles the room lacks, is
	 * the host's to fix, in `semantics`.
	 */
	#compareSemantics(user: string, replica: number, entry: AwarenessEntry) {
		const advertised = entry.state?.semantics;
		if (advertised === undefined) return;
		const serialized = JSON.stringify(advertised);
		if (this.lastSemantics.get(replica) === serialized) return;
		this.lastSemantics.set(replica, serialized);
		const kinds = semanticsMismatch(this.room.digest, advertised);
		if (kinds.length > 0) this.room.log({ edytor: 'semantics', user, kinds });
	}

	/**
	 * A presence message past the socket's rate (`room.presence.quota`):
	 * never closed. A burst is one log entry, its first message's (the
	 * socket's next allowed one ends it); `refusalCounts.presence` counts
	 * every message past the rate.
	 */
	overRate(ws: WebSocket, attachment: Attachment) {
		const room = this.room;
		if (this.bursts.has(ws)) {
			const counts = room.state.refusalCounts;
			counts.presence = (counts.presence ?? 0) + 1;
			return;
		}
		this.bursts.add(ws);
		room.note({
			reason: 'presence',
			detail: { user: attachment.user, quota: 'rate', limit: room.limits.maxPresencePerSecond }
		});
	}

	/**
	 * Relay the entries held past their socket's rate whose rate allows them
	 * now — the newest of each socket, at the end of any socket's message
	 * (no timer: a Durable Object with one could not hibernate). A socket
	 * that floods is relayed at its rate, its last entry at the latest with
	 * the room's next message (every client renews its presence). The
	 * entries released together go out as one frame.
	 */
	release() {
		if (this.held.size > 0) {
			const due: AwarenessEntry[] = [];
			for (const [ws, entry] of this.held) {
				if (ws.readyState !== WebSocket.OPEN) {
					this.held.delete(ws);
				} else if (this.allow(ws)) {
					this.held.delete(ws);
					if (entry.state === null) this.remove(entry, ws);
					else due.push(entry);
				}
			}
			if (due.length > 0) this.fanOut(due);
		}
		if (this.waiting.size > 0) this.drain();
	}

	/** The departure the client may not have announced — from the attachment, so it works after a wake. */
	depart(ws: WebSocket) {
		this.held.delete(ws);
		this.waiting.delete(ws);
		const attachment = ws.deserializeAttachment() as Attachment | null;
		if (attachment?.replica == null || attachment.clock === null) return;
		// Announce once: a later close/error event on this socket is a no-op.
		ws.serializeAttachment({ ...attachment, clock: null } satisfies Attachment);
		this.entries.delete(attachment.replica);
		this.encoded.delete(attachment.replica);
		this.lastSemantics.delete(attachment.replica);
		this.remove({ clientID: attachment.replica, clock: attachment.clock + 1, state: null }, ws);
	}
}
