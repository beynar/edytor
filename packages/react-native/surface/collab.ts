/**
 * CRDT-backed sessions (the `full` surface only).
 *
 * - Mode A (`collab.mode: 'webview'`): the surface owns the transport.
 *   `connectSync` dials the room over `WebSocket` and persists to `IndexedDB`;
 *   presence and remote carets ride on its awareness.
 * - Mode B (`collab.mode: 'host'`): the host owns the transport. Every local
 *   update leaves as base64 (`crdt.update`, one message per frame) and the
 *   host's updates come back in `crdt.apply`.
 *
 * A document with `plugins.review` and no `collab` also gets a CRDT backend:
 * suggesting mode is a CRDT feature.
 */
import {
	applyRoomAccess,
	connectSync,
	createCrdtBackend,
	createPresence,
	mountRemoteCarets,
	type PresenceHandle,
	type RemoteCaretsHandle,
	type SyncHandle
} from 'edytor/collab';
import type { Editor } from 'edytor/core';
import { getReviewController, reviewPlugin } from 'edytor/review';
import {
	decodeBase64,
	encodeBase64,
	type CollabUser,
	type RoomAccess,
	type SurfaceStateSnapshot
} from '../src/protocol.js';
import type { ReviewPort } from './controllers.js';
import type { CollabFactory } from './runtime.js';

/** The origin of an update the host applied: it is never sent back to the host. */
const HOST_ORIGIN = 'edytor-rn-host';

const hasBlocks = (doc: { children?: readonly unknown[] } | undefined): boolean =>
	!!doc && Array.isArray(doc.children) && doc.children.length > 0;

export const createCollabSession: CollabFactory = (init, bridge, hooks) => {
	const config = init.collab;
	const reviewConfig = init.plugins?.review;
	if (!config && !reviewConfig) return null;

	const backend = createCrdtBackend({});
	const ydoc = backend.ydoc;
	let user: CollabUser = config?.user ?? init.user ?? { name: '' };
	const listeners = new Set<() => void>();
	const emit = () => {
		for (const fn of [...listeners]) fn();
	};
	const offs: (() => void)[] = [];

	let editor: Editor | null = null;
	let readonly = !!init.readonly;
	let synced = !config || config.mode === 'host';
	let access: RoomAccess = (config?.mode === 'webview' && config.initialAccess) || 'write';
	let sync: SyncHandle | null = null;
	let presence: PresenceHandle | null = null;
	let carets: RemoteCaretsHandle | null = null;
	let offAccess: (() => void) | null = null;
	let destroyed = false;

	// ── Mode B: the host hears every update that is not its own ──────────────
	if (config?.mode === 'host') {
		let pending: string[] = [];
		const onUpdate = (update: Uint8Array, origin: unknown) => {
			if (origin === HOST_ORIGIN) return;
			pending.push(encodeBase64(update));
			bridge.schedule();
		};
		ydoc.on('update', onUpdate);
		offs.push(
			() => ydoc.off('update', onUpdate),
			bridge.beforeFlush(() => {
				if (!pending.length) return;
				const updates = pending;
				pending = [];
				bridge.post({ type: 'crdt.update', updates });
			})
		);
		if (config.state) backend.applyUpdate(decodeBase64(config.state), HOST_ORIGIN);
		else if (hasBlocks(init.doc)) backend.seed(init.doc!);
	} else if (!config && hasBlocks(init.doc)) {
		backend.seed(init.doc!);
	}

	// ── Mode A: a token the host can replace at any time ──────────────────────
	let token = config?.mode === 'webview' ? config.token : undefined;
	let fresh = token !== undefined;
	let waiters: ((value: string) => void)[] = [];
	const tokenSource = (): string | Promise<string> => {
		if (fresh || token === undefined) {
			fresh = false;
			if (token !== undefined) return token;
		}
		// The room refused the token it has: the host is asked for a new one.
		bridge.post({ type: 'intent.token' });
		return new Promise<string>((resolve) => waiters.push(resolve));
	};

	const applyAccess = () => {
		if (!editor || !sync) return;
		offAccess?.();
		offAccess = applyRoomAccess(editor, sync, {
			// Until the room answered, a document that may be seeded stays closed.
			readonly: readonly || !synced,
			onAccess: (next) => {
				access = next;
				emit();
			}
		});
	};

	const review = (): ReviewPort | null =>
		reviewConfig && editor
			? ((getReviewController(editor) as ReviewPort | undefined) ?? null)
			: null;

	return {
		backend,
		plugins: reviewConfig
			? [
					reviewPlugin({
						backend,
						user: {
							id: user.id ?? (user.name || 'me'),
							...(user.name ? { name: user.name } : {}),
							...(user.color ? { color: user.color } : {})
						},
						...(typeof reviewConfig === 'object' && reviewConfig.mode
							? { mode: reviewConfig.mode }
							: {})
					})
				]
			: [],
		port: {
			state: (): SurfaceStateSnapshot['collab'] => ({
				mode: config?.mode ?? 'none',
				synced,
				access,
				peers: (presence?.peers() ?? []).map(({ clientId, name, color }) => ({
					clientId,
					name,
					color
				}))
			}),
			subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn))
		},
		review,
		attach(nextEditor, host, contentOf) {
			editor = nextEditor;
			if (config?.mode !== 'webview') return;
			const seed = hasBlocks(init.doc);
			if (!seed) synced = true;
			sync = connectSync(backend, {
				room: config.room,
				...(config.url ? { url: config.url } : {}),
				...(config.offline === false ? { offline: false } : {}),
				...(token !== undefined ? { token: tokenSource } : {}),
				...(user.name
					? { user: { name: user.name, ...(user.color ? { color: user.color } : {}) } }
					: {}),
				...(config.params ? { params: { ...config.params } } : {}),
				...(config.initialAccess ? { initialAccess: config.initialAccess } : {}),
				onSynced: () => {
					if (destroyed) return;
					if (seed && backend.order().length === 0) backend.seed(init.doc!);
					synced = true;
					applyAccess();
					emit();
				},
				onRefused: ({ code, reason }) => bridge.post({ type: 'intent.refused', code, reason }),
				onReseed: () => {
					if (destroyed) return;
					bridge.post({ type: 'intent.reseed' });
					hooks.reseed();
				}
			});
			access = sync.access;
			presence = createPresence(
				nextEditor,
				sync.awareness,
				user.name ? { name: user.name, ...(user.color ? { color: user.color } : {}) } : undefined
			);
			carets = mountRemoteCarets(nextEditor, host, contentOf, presence);
			offs.push(presence.subscribe(emit));
			applyAccess();
		},
		onMessage(message) {
			switch (message.type) {
				case 'crdt.apply':
					for (const update of message.updates)
						backend.applyUpdate(decodeBase64(update), HOST_ORIGIN);
					return true;
				case 'collab.setToken': {
					token = message.token ?? undefined;
					const waiting = waiters;
					waiters = [];
					if (waiting.length && token !== undefined) {
						fresh = false;
						for (const resolve of waiting) resolve(token);
					} else {
						waiters = waiting;
						fresh = token !== undefined;
						sync?.setToken(token === undefined ? undefined : tokenSource);
					}
					return true;
				}
				case 'collab.setUser':
					user = message.user;
					sync?.awareness.setLocalStateField('user', {
						name: user.name,
						...(user.color ? { color: user.color } : {})
					});
					return true;
				default:
					return false;
			}
		},
		setReadonly(next) {
			readonly = next;
			if (sync) applyAccess();
			else if (editor) editor.readonly = next;
		},
		encodeState: () => encodeBase64(backend.encodeState()),
		destroy() {
			// The updates the host has not heard yet leave before the collector goes.
			bridge.flush();
			destroyed = true;
			offAccess?.();
			carets?.destroy();
			presence?.destroy();
			sync?.destroy();
			for (const off of offs.splice(0)) off();
			listeners.clear();
			waiters = [];
		}
	};
};
