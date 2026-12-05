import type { Awareness } from '../../lib/crdt/protocols/awareness.js';
import type { Editor, Point, Selection } from '../core/types.js';

export type PresenceUser = {
	name: string;
	color?: string;
};

export type RemotePeer = {
	clientId: number;
	name: string;
	color: string;
	selection: { anchor: Point; focus: Point } | null;
};

export type PresenceHandle = {
	peers(): RemotePeer[];
	subscribe(fn: (peers: RemotePeer[]) => void): () => void;
	destroy(): void;
};

const PALETTE = [
	'#ef4444',
	'#f97316',
	'#eab308',
	'#22c55e',
	'#14b8a6',
	'#3b82f6',
	'#8b5cf6',
	'#ec4899'
];

const colorFor = (clientId: number): string => PALETTE[Math.abs(clientId) % PALETTE.length]!;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * Bind an editor's selection to Yjs Awareness using CRDT anchors so remote cursors
 * survive concurrent edits and re-resolve immediately on document changes.
 */
export const createPresence = (
	editor: Editor,
	awareness: Awareness,
	user?: PresenceUser
): PresenceHandle => {
	const localId = awareness.clientID;
	const existing = awareness.getLocalState()?.user;
	const prevUser = isRecord(existing) ? existing : null;
	const name = user?.name ?? (typeof prevUser?.name === 'string' ? prevUser.name : '');
	const color =
		user?.color ?? (typeof prevUser?.color === 'string' ? prevUser.color : colorFor(localId));
	awareness.setLocalStateField('user', { name, color });

	const listeners = new Set<(peers: RemotePeer[]) => void>();
	let destroyed = false;

	const publish = (sel: Selection) => {
		if (destroyed) return;
		if (sel?.kind === 'range') {
			const a = editor.backend.anchorAt(sel.anchor);
			const f = editor.backend.anchorAt(sel.focus);
			awareness.setLocalStateField('selection', a && f ? { a, f } : null);
		} else {
			awareness.setLocalStateField('selection', null);
		}
	};

	const resolve = (): RemotePeer[] => {
		const out: RemotePeer[] = [];
		for (const [clientId, state] of awareness.getStates()) {
			if (clientId === localId || !isRecord(state)) continue;
			const u = isRecord(state.user) ? state.user : null;
			const peerName = typeof u?.name === 'string' ? u.name : '';
			const peerColor = typeof u?.color === 'string' ? u.color : colorFor(clientId);
			let selection: { anchor: Point; focus: Point } | null = null;
			const raw = isRecord(state.selection) ? state.selection : null;
			if (raw && raw.a != null && raw.f != null) {
				const anchor = editor.backend.resolveAnchor(raw.a);
				const focus = editor.backend.resolveAnchor(raw.f);
				if (anchor && focus) selection = { anchor, focus };
			}
			out.push({ clientId, name: peerName, color: peerColor, selection });
		}
		return out;
	};

	let current = resolve();

	const notify = () => {
		if (destroyed) return;
		current = resolve();
		for (const fn of listeners) fn(current);
	};

	const onAwareness = (changes: { added: number[]; updated: number[]; removed: number[] }) => {
		if (
			changes.added.some((id) => id !== localId) ||
			changes.updated.some((id) => id !== localId) ||
			changes.removed.some((id) => id !== localId)
		) {
			notify();
		}
	};

	publish(editor.selection);

	const offSel = editor.onSelection(publish);
	const offChange = editor.onChange(() => {
		if (current.length > 0 || awareness.getStates().size > 1) notify();
	});
	awareness.on('change', onAwareness);

	return {
		peers: () => current,
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offSel();
			offChange();
			awareness.off('change', onAwareness);
			awareness.setLocalStateField('selection', null);
			listeners.clear();
		}
	};
};
