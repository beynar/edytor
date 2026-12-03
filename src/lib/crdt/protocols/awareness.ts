import { jsonEquals } from '../../utils/json.js';
import * as encoding from '../bin.js';
import * as decoding from '../bin.js';
import { readUtf8, writeUtf8 } from './envelope.js';
import { IsolatedObservable } from './observable.js';

export const outdatedTimeout = 30000;
export type MetaClientState = {
	clock: number;
	/** unix timestamp */
	lastUpdated: number;
};
/**
 * Structural minimum an Awareness host must satisfy. `Y.Doc` (vendored v14)
 * satisfies this; the structural type keeps Awareness free of any engine
 * runtime import.
 */
export interface AwarenessDoc {
	clientID: number;
	on(name: 'destroy', f: (doc: unknown) => void): void;
}
export type AwarenessStates = Map<number, Record<string, unknown>>;
export type AwarenessUpdate = { added: number[]; updated: number[]; removed: number[] };
type AwarenessEvents = {
	destroy: (awareness: Awareness) => void;
	update: (updates: AwarenessUpdate, origin: unknown) => void;
	change: (changes: AwarenessUpdate, origin: unknown) => void;
};

/** The clients an awareness change touched: `changed`, the updated ones whose state differs. */
type Changes = { added: number[]; updated: number[]; changed: number[]; removed: number[] };
const noChanges = (): Changes => ({ added: [], updated: [], changed: [], removed: [] });

/** Write client `clientID`'s `state` (`null`: removed) at `clock`, heard `now`. */
const put = (
	awareness: Awareness,
	clientID: number,
	clock: number,
	state: Record<string, unknown> | null,
	now: number
): void => {
	if (state === null) awareness.states.delete(clientID);
	else awareness.states.set(clientID, state);
	awareness.meta.set(clientID, { clock, lastUpdated: now });
};

/**
 * Emit a change: `change` when a client was added, removed or changed its
 * state, `update` when one was touched at all (`always`: even when none was).
 */
const emitChanges = (
	awareness: Awareness,
	{ added, updated, changed, removed }: Changes,
	origin: unknown,
	always = false
): void => {
	if (added.length || changed.length || removed.length)
		awareness.emit('change', [{ added, updated: changed, removed }, origin]);
	if (always || added.length || updated.length || removed.length)
		awareness.emit('update', [{ added, updated, removed }, origin]);
};

/**
 * Simple shared state protocol for non-persistent data (cursor, username,
 * status…). Semantics are verbatim upstream: clock-ordered LWW per client,
 * remote `null` states mark peers offline, local state is re-published when
 * outdated, and remote states expire after {@link outdatedTimeout}.
 */
export class Awareness extends IsolatedObservable<AwarenessEvents> {
	doc: AwarenessDoc;
	clientID: number;
	/** Maps from client id to client state */
	states: AwarenessStates = new Map();
	meta = new Map<number, MetaClientState>();
	#checkInterval: ReturnType<typeof setInterval>;
	/**
	 * Idempotence guard — `destroy()` is reachable twice through the
	 * OWNED-doc + OWNED-awareness composition: `EdytorDocument.destroy()`
	 * runs `awareness.destroy()` and the subsequent `doc.destroy()` re-fires
	 * this instance's `doc.on('destroy')` hook. Without the guard the second
	 * call re-emits 'destroy' + 'change'/'update' (a duplicate
	 * `removed: [clientID]` broadcast) and re-runs `setLocalState(null)`.
	 */
	private _destroyed = false;

	constructor(doc: AwarenessDoc) {
		super();
		this.doc = doc;
		this.clientID = doc.clientID;
		this.#checkInterval = setInterval(
			() => {
				const now = Date.now();
				const local = this.getLocalState();
				const localMeta = this.meta.get(this.clientID);
				if (local && localMeta && outdatedTimeout / 2 <= now - localMeta.lastUpdated)
					this.setLocalState(local);
				const remove: number[] = [];
				for (const [id, meta] of this.meta)
					if (
						id !== this.clientID &&
						outdatedTimeout <= now - meta.lastUpdated &&
						this.states.has(id)
					)
						remove.push(id);
				if (remove.length) removeAwarenessStates(this, remove, 'timeout');
			},
			Math.floor(outdatedTimeout / 10)
		);
		(this.#checkInterval as { unref?: () => void }).unref?.();
		doc.on('destroy', () => this.destroy());
		this.setLocalState({});
	}

	override destroy(): void {
		if (this._destroyed) return;
		this._destroyed = true;
		this.emit('destroy', [this]);
		this.setLocalState(null);
		super.destroy();
		clearInterval(this.#checkInterval);
	}

	getLocalState(): Record<string, unknown> | null {
		return this.states.get(this.clientID) || null;
	}

	setLocalState(state: Record<string, unknown> | null): void {
		const id = this.clientID;
		const prev = this.states.get(id);
		put(this, id, (this.meta.get(id)?.clock ?? -1) + 1, state, Date.now());
		const c = noChanges();
		if (state === null) c.removed.push(id);
		else if (prev == null) c.added.push(id);
		else {
			c.updated.push(id);
			if (!jsonEquals(prev, state)) c.changed.push(id);
		}
		emitChanges(this, c, 'local', true);
	}

	setLocalStateField(field: string, value: unknown): void {
		const state = this.getLocalState();
		if (state) this.setLocalState({ ...state, [field]: value });
	}

	getStates(): AwarenessStates {
		return this.states;
	}
}

/**
 * Mark (remote) clients as inactive and remove them from the list of active
 * peers. This change is propagated to remote clients.
 */
export const removeAwarenessStates = (
	awareness: Awareness,
	clients: number[],
	origin: unknown
): void => {
	const c = noChanges();
	for (const id of clients)
		if (awareness.states.delete(id)) {
			if (id === awareness.clientID)
				put(awareness, id, awareness.meta.get(id)!.clock + 1, null, Date.now());
			c.removed.push(id);
		}
	emitChanges(awareness, c, origin);
};

/** One awareness entry on the wire: a client's clock and state (`null` = removed). */
export type AwarenessEntry = {
	clientID: number;
	clock: number;
	state: Record<string, unknown> | null;
};

/**
 * Instance-free awareness codec: decode an update into its entries. Pure —
 * no `Awareness` (whose constructor starts an interval), so a relay that
 * must not hold timers (a hibernating Durable Object) can track presence.
 */
export const readAwarenessEntries = (update: Uint8Array): AwarenessEntry[] => {
	const d = decoding.createDecoder(update);
	const count = decoding.readVarUint(d);
	if (count > d.arr.length - d.pos) throw new Error('Unexpected end of array');
	const out: AwarenessEntry[] = [];
	for (let i = 0; i < count; i++) {
		out.push({
			clientID: decoding.readVarUint(d),
			clock: decoding.readVarUint(d),
			state: JSON.parse(readUtf8(d))
		});
	}
	return out;
};

/** Instance-free awareness codec: encode entries as an update. */
export const writeAwarenessEntries = (entries: readonly AwarenessEntry[]): Uint8Array =>
	encoding.encode((e) => {
		encoding.writeVarUint(e, entries.length);
		for (const { clientID, clock, state } of entries) {
			encoding.writeVarUint(e, clientID);
			encoding.writeVarUint(e, clock);
			writeUtf8(e, JSON.stringify(state));
		}
	});

/** The update carrying `clients`' entries of `awareness` (their states in `states`). */
export const encodeAwarenessUpdate = (
	awareness: Awareness,
	clients: number[],
	states: AwarenessStates = awareness.states
): Uint8Array =>
	writeAwarenessEntries(
		clients.map((clientID) => ({
			clientID,
			clock: awareness.meta.get(clientID)!.clock,
			state: states.get(clientID) || null
		}))
	);

/**
 * Apply an encoded awareness update. `origin` is forwarded on the emitted
 * change/update events.
 */
export const applyAwarenessUpdate = (
	awareness: Awareness,
	update: Uint8Array,
	origin: unknown
): void => {
	const now = Date.now();
	const c = noChanges();
	for (const { clientID, clock, state } of readAwarenessEntries(update)) {
		const meta = awareness.meta.get(clientID);
		const prev = awareness.states.get(clientID);
		const curr = meta?.clock ?? 0;
		if (curr < clock || (curr === clock && state === null && awareness.states.has(clientID))) {
			const local = awareness.getLocalState();
			const keep = state === null && clientID === awareness.clientID && local != null;
			put(awareness, clientID, keep ? clock + 1 : clock, keep ? local : state, now);
			if (!meta && state !== null) c.added.push(clientID);
			else if (meta && state === null) c.removed.push(clientID);
			else if (state !== null) {
				if (!jsonEquals(state, prev)) c.changed.push(clientID);
				c.updated.push(clientID);
			}
		}
	}
	emitChanges(awareness, c, origin);
};
