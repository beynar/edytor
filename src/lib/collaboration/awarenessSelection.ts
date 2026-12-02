import type { Edytor } from '$lib/edytor.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { TextAnchor } from '$lib/selection/selection.svelte.js';
import type { PresenceSelection } from '$lib/session/selection.js';
import { isRecord, jsonEquals } from '$lib/utils/json.js';
import { createSubscriber } from 'svelte/reactivity';

/**
 * Presence: one entry per view key, `selections[viewKey] =
 * serialize(value) + t`. The view that minted a key is the only writer of
 * its entry — it publishes on `select()` when the value changed and clears
 * the entry in its own teardown. Peers render one caret per client, the
 * freshest valid text entry, resolved here; geometry lives with the
 * remote-caret renderer.
 */
export type EdytorAwarenessUser = { name?: string; color?: string };
/**
 * A published text selection: anchors only — `start`/`end` in
 * document order (`DocAnchor` wire shape), plus collapsed/reversed. The
 * only kind a peer renders as a caret.
 */
export type EdytorAwarenessSelection = {
	start: unknown;
	end: unknown;
	collapsed: boolean;
	reversed: boolean;
};
/**
 * One entry inside the per-view `selections` map — the selection payload
 * plus the local publish sequence `t`. `t` is a client-local monotonic
 * counter: within one client's presence map a higher `t` is always the
 * more recently changed view selection, which is what remote peers render.
 */
export type EdytorAwarenessViewSelection = PresenceSelection & { t?: number };
export type EdytorAwarenessState = {
	/** Durable actor identity — published once by the document. */
	actor?: { id: string; name?: string; color?: string };
	user?: EdytorAwarenessUser;
	/**
	 * Per-view presence: one entry per live view of this client, keyed by the
	 * client-local key its view minted. Sibling views share ONE awareness
	 * state slot (one clientID); each writes and clears only its own key.
	 */
	selections?: Record<string, EdytorAwarenessViewSelection>;
};
/**
 * Structural awareness surface used by `publishPresence` — the real
 * `Awareness` satisfies it; tests may substitute stubs.
 */
export type AwarenessLike = {
	getLocalState: () => Record<string, unknown> | null;
	setLocalState: (state: Record<string, unknown> | null) => void;
};
/**
 * The awareness a view's presence writer reads and writes: its own state,
 * every client's state, and the `change` event (the real `Awareness`).
 */
export type PresenceSource = AwarenessLike & {
	clientID: number;
	getStates: () => Map<number, Record<string, unknown>>;
	on: (name: 'change', listener: () => void) => void;
	off: (name: 'change', listener: () => void) => void;
};
/** Another person online: their client id and the fields of their `user` state (`name`, `color`, …), the document's actor name and colour when `user` has none. */
export type PresencePeer = EdytorAwarenessUser & Record<string, unknown> & { clientId: number };
/** What a view shares of its selection: the selection itself, the block holding its focus, or nothing. */
export type PresenceShare = 'caret' | 'block' | 'none';
/**
 * The least ms between two presence writes of a view by default: a
 * caret held down or a drag publishes about 20 writes a second instead of
 * one per selection change, which every peer and the room relay.
 */
export const DEFAULT_PRESENCE_THROTTLE = 50;
/** `'caret'` (default): the selection; `'block'`: the focused block only, so moving inside it publishes nothing; `'none'`: nothing. */
export type PresenceOptions = { share?: PresenceShare; throttle?: number };
export type PresencePoint = { text: Text; offset: number };

/** Every client but this one, by client id. */
const readPeers = (awareness: PresenceSource): PresencePeer[] =>
	[...awareness.getStates()]
		.filter(([id]) => id !== awareness.clientID)
		.sort(([a], [b]) => a - b)
		.map(([clientId, state]) => {
			const actor = isRecord(state.actor) ? state.actor : {};
			const user = isRecord(state.user) ? state.user : {};
			return {
				...(typeof actor.name === 'string' && { name: actor.name }),
				...(typeof actor.color === 'string' && { color: actor.color }),
				...user,
				clientId
			};
		});

let presenceKeys = 0;
/** A client-local presence key, minted once by the view that owns the entry. */
export const mintPresenceKey = (): string => `view-${++presenceKeys}`;
/** Local publish sequence — orders `selections` entries by write recency. */
let publishSeq = 0;

/**
 * Write the entry under `key` — `payload` null removes it. Called only by
 * the view that minted `key`: other keys are copied untouched. An
 * unchanged payload (`t` aside) is not rebroadcast and keeps its `t`, so a
 * no-op republish cannot steal the freshest slot from a sibling; the field
 * is dropped when no entry is left. Other local-state fields are kept.
 */
export const publishPresence = (
	awareness: AwarenessLike,
	key: string,
	payload: PresenceSelection | null
): boolean => {
	const local = awareness.getLocalState();
	if (!local) return false;
	const { selections, ...state } = local;
	const { [key]: prev, ...others } = isRecord(selections)
		? (selections as Record<string, EdytorAwarenessViewSelection>)
		: {};
	if (
		payload === null
			? prev === undefined
			: prev !== undefined && jsonEquals({ ...prev, t: undefined }, payload)
	)
		return false;
	const next = payload === null ? others : { ...others, [key]: { ...payload, t: ++publishSeq } };
	awareness.setLocalState(Object.keys(next).length ? { ...state, selections: next } : state);
	return true;
};

/**
 * One view's presence writer: the only writer of its key, under the
 * view's `share` and `throttle`. `select()` hands it the full payload; the
 * view's teardown calls `clear()`.
 */
export class PresenceWriter {
	throttle: number;
	#share: PresenceShare;
	#last = -Infinity;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** The newest payload a throttled window holds back (`undefined`: none). */
	#held: PresenceSelection | null | undefined;
	/** The last payload and focused block handed in, kept so a share change republishes at once. */
	#latest: [PresenceSelection | null, string | null] = [null, null];
	/** The peers while someone reads them reactively (`undefined`: recompute). */
	#peers: PresencePeer[] | undefined;
	#watched = false;
	readonly #subscribe = createSubscriber((update) => {
		const changed = () => ((this.#peers = undefined), update());
		this.#watched = true;
		this.awareness.on('change', changed);
		return () => {
			this.awareness.off('change', changed);
			this.#watched = false;
			this.#peers = undefined;
		};
	});

	constructor(
		private readonly awareness: PresenceSource,
		private readonly key: string,
		{ share = 'caret', throttle = DEFAULT_PRESENCE_THROTTLE }: PresenceOptions = {}
	) {
		this.#share = share;
		this.throttle = throttle;
	}

	get share(): PresenceShare {
		return this.#share;
	}
	set share(share: PresenceShare) {
		if (share !== this.#share) ((this.#share = share), this.write(...this.#latest));
	}
	/**
	 * The other people online: every client but this one, by client id,
	 * each `{ clientId, name?, color?, …user }`. Reactive: read in markup or
	 * an effect, it updates when someone joins, leaves or changes their
	 * state; the awareness listener exists only while something reads it.
	 */
	get peers(): PresencePeer[] {
		this.#subscribe();
		return this.#watched ? (this.#peers ??= readPeers(this.awareness)) : readPeers(this.awareness);
	}

	/** Publish `payload` (the full selection; `focus`: the block holding its focus) as this view shares it, within the throttle. */
	write(payload: PresenceSelection | null, focus: string | null = null) {
		this.#latest = [payload, focus];
		const shared =
			this.#share === 'none' || !payload
				? null
				: this.#share === 'caret' || 'blocks' in payload
					? payload
					: 'atom' in payload
						? { blocks: [payload.block] }
						: focus
							? { blocks: [focus] }
							: null;
		const wait = this.#last + this.throttle - Date.now();
		if (this.#timer === undefined && wait <= 0) return this.#publish(shared);
		this.#held = shared;
		this.#timer ??= setTimeout(() => {
			const held = this.#held;
			this.#timer = this.#held = undefined;
			if (held !== undefined) this.#publish(held);
		}, wait);
	}

	/** Remove this view's entry and drop a held write (the view's teardown). */
	clear() {
		clearTimeout(this.#timer);
		this.#timer = this.#held = undefined;
		this.#latest = [null, null];
		publishPresence(this.awareness, this.key, null);
	}

	#publish(payload: PresenceSelection | null) {
		if (publishPresence(this.awareness, this.key, payload)) this.#last = Date.now();
	}
}

/**
 * Validate + coerce one `selections` entry as a text selection. `start`/
 * `end` must be present (a block set or an atom has none and is not
 * rendered as a caret); the flags coerce to their neutral value.
 */
export const normalizeAwarenessSelection = (v: unknown): EdytorAwarenessSelection | null =>
	isRecord(v) && v.start !== undefined && v.end !== undefined
		? { start: v.start, end: v.end, collapsed: v.collapsed === true, reversed: v.reversed === true }
		: null;

const freshestOf = <T>(
	entries: Record<string, unknown>,
	pick: (v: unknown) => T | null
): T | null => {
	let best: T | null = null;
	let seq = -Infinity;
	for (const entry of Object.values(entries)) {
		const hit = pick(entry);
		const t = isRecord(entry) && typeof entry.t === 'number' ? entry.t : 0;
		if (hit !== null && t > seq) [best, seq] = [hit, t];
	}
	return best;
};

/**
 * The freshest text entry of a `selections` map — the one caret a peer
 * renders per client: among entries that pass `normalizeAwarenessSelection`
 * (a malformed payload cannot win by carrying a high `t`), the highest
 * publish sequence `t` wins — a missing `t` counts as 0 and the first valid
 * entry seeds the contest. `null` when no valid entry exists.
 */
export const freshestPublishedSelection = (selections: Record<string, unknown>) =>
	freshestOf(selections, normalizeAwarenessSelection);

const isTextAnchor = (v: unknown): v is TextAnchor =>
	isRecord(v) &&
	typeof v.b === 'string' &&
	isRecord(v.a) &&
	typeof v.a.a === 'number' &&
	(v.a.i === null ||
		(isRecord(v.a.i) && typeof v.a.i.c === 'number' && typeof v.a.i.k === 'number'));

const resolveAnchor = (edytor: Edytor, v: unknown): PresencePoint | null => {
	try {
		const r = isTextAnchor(v) ? edytor.selection.resolveTextAnchor(v) : null;
		return r ? { text: r.text, offset: Math.min(Math.max(r.offset, 0), r.text.length) } : null;
	} catch {
		return null;
	}
};

/**
 * A peer's presence in this view, from the freshest valid entry of its
 * awareness state (text or block set, highest `t`): a caret with both
 * anchors resolved, or the live blocks of a block set; `null` when nothing
 * resolves (paints nothing).
 */
export const resolvePeerSelection = (
	edytor: Edytor,
	state: unknown
):
	| { start: PresencePoint; end: PresencePoint; collapsed: boolean; reversed: boolean }
	| { blocks: string[] }
	| null => {
	const entries = isRecord(state) && isRecord(state.selections) ? state.selections : {};
	const hit = freshestOf<EdytorAwarenessSelection | string[]>(
		entries,
		(v) =>
			normalizeAwarenessSelection(v) ??
			(isRecord(v) &&
			Array.isArray(v.blocks) &&
			v.blocks.length &&
			v.blocks.every((x) => typeof x === 'string')
				? (v.blocks as string[])
				: null)
	);
	if (!hit) return null;
	if (Array.isArray(hit)) {
		const live = hit.filter((id) => edytor.facade.isVisibleBlock(id));
		return live.length ? { blocks: live } : null;
	}
	const start = resolveAnchor(edytor, hit.start);
	const end = start && resolveAnchor(edytor, hit.end);
	return start && end ? { start, end, collapsed: hit.collapsed, reversed: hit.reversed } : null;
};
