import type { Edytor } from '$lib/edytor.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { TextAnchor } from '$lib/selection/selection.svelte.js';
import type { PresenceSelection } from '$lib/session/selection.js';
import { isRecord, jsonEquals } from '$lib/utils/json.js';
import { createSubscriber } from 'svelte/reactivity';

export type EdytorAwarenessUser = { name?: string; color?: string };
export type EdytorAwarenessSelection = {
	start: unknown;
	end: unknown;
	collapsed: boolean;
	reversed: boolean;
};
export type EdytorAwarenessViewSelection = PresenceSelection & { t?: number };
export type EdytorAwarenessState = {
	actor?: { id: string; name?: string; color?: string };
	user?: EdytorAwarenessUser;
	selections?: Record<string, EdytorAwarenessViewSelection>;
};
export type AwarenessLike = {
	getLocalState: () => Record<string, unknown> | null;
	setLocalState: (state: Record<string, unknown> | null) => void;
};
export type PresenceSource = AwarenessLike & {
	clientID: number;
	getStates: () => Map<number, Record<string, unknown>>;
	on: (name: 'change', listener: () => void) => void;
	off: (name: 'change', listener: () => void) => void;
};
export type PresencePeer = EdytorAwarenessUser & Record<string, unknown> & { clientId: number };
export type PresenceShare = 'caret' | 'block' | 'none';
export const DEFAULT_PRESENCE_THROTTLE = 50;
export type PresenceOptions = { share?: PresenceShare; throttle?: number };
export type PresencePoint = { text: Text; offset: number };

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
export const mintPresenceKey = (): string => `view-${++presenceKeys}`;
let publishSeq = 0;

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
	if (payload === null ? prev === undefined : prev !== undefined && jsonEquals({ ...prev, t: undefined }, payload))
		return false;
	const next = payload === null ? others : { ...others, [key]: { ...payload, t: ++publishSeq } };
	awareness.setLocalState(Object.keys(next).length ? { ...state, selections: next } : state);
	return true;
};

export class PresenceWriter {
	throttle: number;
	#share: PresenceShare;
	#last = -Infinity;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#held: PresenceSelection | null | undefined;
	#latest: [PresenceSelection | null, string | null] = [null, null];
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
	get peers(): PresencePeer[] {
		this.#subscribe();
		return this.#watched ? (this.#peers ??= readPeers(this.awareness)) : readPeers(this.awareness);
	}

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

export const normalizeAwarenessSelection = (v: unknown): EdytorAwarenessSelection | null =>
	isRecord(v) && v.start !== undefined && v.end !== undefined
		? { start: v.start, end: v.end, collapsed: v.collapsed === true, reversed: v.reversed === true }
		: null;

const freshestOf = <T>(entries: Record<string, unknown>, pick: (v: unknown) => T | null): T | null => {
	let best: T | null = null;
	let seq = -Infinity;
	for (const entry of Object.values(entries)) {
		const hit = pick(entry);
		const t = isRecord(entry) && typeof entry.t === 'number' ? entry.t : 0;
		if (hit !== null && t > seq) [best, seq] = [hit, t];
	}
	return best;
};

export const freshestPublishedSelection = (selections: Record<string, unknown>) =>
	freshestOf(selections, normalizeAwarenessSelection);

const isTextAnchor = (v: unknown): v is TextAnchor =>
	isRecord(v) &&
	typeof v.b === 'string' &&
	isRecord(v.a) &&
	typeof v.a.a === 'number' &&
	(v.a.i === null || (isRecord(v.a.i) && typeof v.a.i.c === 'number' && typeof v.a.i.k === 'number'));

const resolveAnchor = (edytor: Edytor, v: unknown): PresencePoint | null => {
	try {
		const r = isTextAnchor(v) ? edytor.selection.resolveTextAnchor(v) : null;
		return r ? { text: r.text, offset: Math.min(Math.max(r.offset, 0), r.text.length) } : null;
	} catch {
		return null;
	}
};

export const resolvePeerSelection = (
	edytor: Edytor,
	state: unknown
):
	| { start: PresencePoint; end: PresencePoint; collapsed: boolean; reversed: boolean }
	| { blocks: string[] }
	| null => {
	const entries = isRecord(state) && isRecord(state.selections) ? state.selections : {};
	const hit = freshestOf<EdytorAwarenessSelection | string[]>(entries, (v) =>
		normalizeAwarenessSelection(v) ??
		(isRecord(v) && Array.isArray(v.blocks) && v.blocks.length && v.blocks.every((x) => typeof x === 'string')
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
