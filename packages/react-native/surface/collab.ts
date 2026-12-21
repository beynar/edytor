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
	clearDocument,
	clearNamespace,
	connectSync,
	createCrdtBackend,
	createPresence,
	mountRemoteCarets,
	type PresenceHandle,
	type RemoteCaretsHandle,
	type ConnectedSync,
	type CrdtBackendOptions,
	type SyncOptions,
	type SyncStatus
} from 'edytor/collab';
import type { Editor } from 'edytor/core';
import { getReviewController, reviewPlugin } from 'edytor/review';
import {
	decodeBase64,
	encodeBase64,
	INITIAL_STATE,
	type CollabUser,
	type RoomAccess,
	type RoomCredentials,
	type SurfaceInit,
	type SurfaceStateSnapshot
} from '@edytor/react-native/protocol';
import type { ReviewPort } from './controllers.js';
import type { CollabFactory } from './runtime.js';

/** The origin of an update the host applied: it is never sent back to the host. */
const HOST_ORIGIN = 'edytor-rn-host';

const hasBlocks = (doc: { children?: readonly unknown[] } | undefined): boolean =>
	!!doc && Array.isArray(doc.children) && doc.children.length > 0;

export type CollabOptions = {
	readonly backend?: Omit<CrdtBackendOptions, 'initial' | 'ydoc'>;
	readonly WebSocketPolyfill?: SyncOptions['WebSocketPolyfill'];
	/** A transport factory receives the dial URL without a token and the current credentials separately. */
	readonly createSocket?: (url: string, credentials: RoomCredentials) => WebSocket;
	readonly onState?: (status: SyncStatus) => void;
	readonly onStorageError?: (error: unknown) => void;
};
export const createCollabFactory = (
	options: CollabOptions | ((init: SurfaceInit) => CollabOptions) = {}
): CollabFactory => {
	const factory: CollabFactory = (init, bridge, hooks) => {
		const custom = typeof options === 'function' ? options(init) : options;
		const config = init.collab;
		const reviewConfig = init.plugins?.review;
		if (!config && !reviewConfig) return null;

		const backend = createCrdtBackend(custom.backend);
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
		let access: RoomAccess = config?.mode === 'webview' ? 'read' : 'write';
		let sync: ConnectedSync | null = null;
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
		} else if (init.recoveryState) {
			backend.applyUpdate(decodeBase64(init.recoveryState), HOST_ORIGIN);
		} else if (!config && hasBlocks(init.doc)) {
			backend.seed(init.doc!);
		}

		const room = config?.mode === 'webview' ? config : null;
		let credentials: RoomCredentials = {
			url: room?.url ?? '',
			token: room?.token,
			expiresAt: room?.expiresAt
		};
		let expiry: ReturnType<typeof setTimeout> | undefined;
		let asked = false;
		let pendingRetry = false;
		const expire = () => {
			if (destroyed || asked || !room?.url || (sync?.status.refusal && !pendingRetry)) return;
			asked = true;
			clearTimeout(expiry);
			if (sync?.status.connectionState !== 'refreshing') sync?.pause();
			bridge.post({ type: 'intent.token' });
		};
		const scheduleExpiry = () => {
			clearTimeout(expiry);
			const at = credentials.expiresAt;
			if (at === undefined || !room?.url) return;
			if (at <= Date.now()) expire();
			else expiry = setTimeout(scheduleExpiry, Math.min(at - Date.now(), 2147483647));
		};
		const connectWithCredentials = () => {
			scheduleExpiry();
			if (!asked) {
				pendingRetry = false;
				sync?.reconnect({
					url: credentials.url,
					token: custom.createSocket ? undefined : credentials.token
				});
			}
		};
		const rotate = (value: RoomCredentials) => {
			if (!room?.url || !value.url) return;
			credentials = value;
			asked = false;
			if (sync?.status.refusal && !pendingRetry) {
				clearTimeout(expiry);
				return;
			}
			connectWithCredentials();
		};

		// Apply the same access rule as the web editor. A grant is per connection,
		// and a seed needs both the grant and the server's view of an empty room.
		let seeded = false;
		let applied: RoomAccess | undefined;
		let accessListener: ((level: RoomAccess) => void) | undefined;
		const accessPort = {
			get access() {
				return access;
			},
			onAccess(fn: (level: RoomAccess) => void) {
				accessListener = fn;
				return () => {
					accessListener = undefined;
				};
			}
		};
		const update = () => {
			if (!editor || destroyed || !sync || !room) return;
			const state = sync.status;
			synced = room.url ? state.roomSynced : state.localReady;
			const next = state.accessConfirmed;
			const allowed = synced && next !== 'pending' && !state.refusal && !asked;
			access = allowed && !readonly ? next : 'read';
			if (applied !== access) {
				applied = access;
				accessListener?.(access);
			}
			if (!seeded && allowed && state.localReady && next === 'write') {
				seeded = true;
				if (hasBlocks(init.doc) && !backend.order().length) backend.seed(init.doc!);
			}
			emit();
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
					...INITIAL_STATE.collab,
					...sync?.status,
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
				offAccess = applyRoomAccess(editor, accessPort);
				const scoped = !!config.storageNamespace?.trim();
				const valid = credentials.expiresAt === undefined || credentials.expiresAt > Date.now();
				const params = { ...config.params };
				if (custom.createSocket) delete params.token;
				sync = connectSync(backend, {
					room: config.room,
					url: config.url,
					storageNamespace: scoped ? config.storageNamespace : undefined,
					storageUrl: config.storageUrl,
					offline: scoped && config.offline !== false,
					disableBc: true,
					reseed: config.reseed,
					user: user.name ? { name: user.name, color: user.color } : undefined,
					params,
					initialAccess: config.url ? 'read' : config.initialAccess,
					paused: !valid,
					token: custom.createSocket ? undefined : config.token,
					WebSocketPolyfill: custom.WebSocketPolyfill,
					createSocket: custom.createSocket && ((url) => custom.createSocket!(url, credentials)),
					onExpired: expire,
					onSynced: update,
					onState: (state) => {
						update();
						custom.onState?.(state);
					},
					onStorageError: (error) => {
						if (destroyed) return;
						bridge.post({ type: 'surface.error', message: String(error) });
						custom.onStorageError?.(error);
					},
					onRefused: ({ code, reason }) => {
						if (!destroyed) bridge.post({ type: 'intent.refused', code, reason });
					},
					onReseed: () => {
						if (!destroyed) hooks.reseed();
					}
				});
				scheduleExpiry();
				presence = createPresence(
					nextEditor,
					sync.awareness,
					user.name ? { name: user.name, ...(user.color ? { color: user.color } : {}) } : undefined
				);
				carets = mountRemoteCarets(nextEditor, host, contentOf, presence);
				offs.push(presence.subscribe(emit));
				update();
			},
			onMessage(message) {
				switch (message.type) {
					case 'crdt.apply':
						if (config?.mode !== 'host') return true;
						for (const update of message.updates)
							backend.applyUpdate(decodeBase64(update), HOST_ORIGIN);
						return true;
					case 'collab.setToken':
						rotate({ url: credentials.url, token: message.token ?? undefined });
						return true;
					case 'collab.setCredentials':
						rotate(message.credentials);
						return true;
					case 'collab.retry':
						if (sync?.status.refusal?.code === 4413 && room?.quota !== 'readonly') {
							pendingRetry = true;
							connectWithCredentials();
							if (!asked) pendingRetry = false;
						}
						return true;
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
				if (sync) update();
				else if (editor) editor.readonly = next;
			},
			async waitFor(barrier, signal) {
				if (!sync) throw new Error('No persistence provider');
				if (barrier === 'local') return sync.flushLocal();
				if (!room?.url) throw new Error('No server');
				const provider = sync;
				await new Promise<void>((resolve, reject) => {
					const check = () => {
						const s = provider.status;
						const failed =
							signal.aborted ||
							destroyed ||
							s.refusal ||
							s.accessConfirmed === 'read' ||
							s.accessConfirmed === 'comment';
						if (!failed && !s.saved) return;
						listeners.delete(check);
						signal.removeEventListener('abort', check);
						if (failed) reject(new Error('Server acknowledgement unavailable'));
						else resolve();
					};
					listeners.add(check);
					signal.addEventListener('abort', check);
					check();
				});
			},
			encodeState: () => encodeBase64(backend.encodeState()),
			destroy() {
				// The updates the host has not heard yet leave before the collector goes.
				bridge.flush();
				destroyed = true;
				offAccess?.();
				carets?.destroy();
				presence?.destroy();
				clearTimeout(expiry);
				const closing = sync?.destroy();
				for (const off of offs.splice(0)) off();
				listeners.clear();
				return closing;
			}
		};
	};

	factory.clear = (target, blocked) =>
		typeof target === 'string' ? clearNamespace(target, blocked) : clearDocument(target, blocked);
	return factory;
};
export const createCollabSession = createCollabFactory();
