import type { EngineApi, YDoc } from '../engine-api.js';
import type { JsonDoc } from '../v9/json.js';
import type { Awareness } from '../protocols/awareness.js';
import { keepingReplaced } from '../incarnations.js';
import { bindIndexeddbProvider, type IndexeddbProvider } from './indexeddb.js';
import { assertRoomId, CLOSE } from './room.js';
import { bindWebsocketProvider, type WebsocketProviderEvents } from './websocket.js';

/**
 * Payload a sync factory receives — the v13 contract plus `failed`:
 * the terminal half of the sync lifecycle. A provider that can never reach
 * `synced` (destroyed before syncing, persistence load failure, refused
 * hydration, denied auth) reports it here exactly once; a transient
 * disconnect or a provider that already synced never does. A
 * `SyncRefusedError` is the exception: the server refused this
 * client for good, reported synced or not, and an empty document does not
 * seed over it.
 */
export type EdytorSyncPayload = {
	doc: YDoc;
	awareness: Awareness;
	synced: (provider?: unknown) => void;
	failed?: (error: unknown, provider: unknown) => void;
	/**
	 * (Re)start this provider's readiness bound (`DEFAULT_READINESS_BOUND`
	 * ms from now) — for a factory whose `bound` is `Infinity` because only
	 * its transport knows when waiting starts to count (the websocket sync:
	 * from the socket's open, or its first failed dial). A no-op once the
	 * provider settled.
	 */
	armBound?: () => void;
	/**
	 * Stop this provider's readiness bound: an empty document waits for it
	 * to settle (or for the next `armBound()`), as the websocket sync does
	 * after expired credentials on a first visit.
	 */
	holdBound?: () => void;
	/**
	 * Attach another sync to the same document as its own provider (its own
	 * target, bound and settle): how a sync brings a companion, e.g. the
	 * websocket sync's local store. `document.attachSync` passes it.
	 */
	attach?: (sync: EdytorSync) => EdytorSyncCleanup | void;
	/** What the room says the document's user may do (`EdytorDocument.access`). */
	access?: (access: 'write' | 'suggest' | 'comment' | 'read') => void;
};

export type EdytorSyncCleanup = () => void | Promise<void>;
export type EdytorSync = ((payload: EdytorSyncPayload) => void | EdytorSyncCleanup) & {
	bound?: number;
	target?: string;
};
export type IndexeddbSyncOptions = { awareness?: Awareness };
/** Where the socket dials: `<server>/<room>`, the names `<Edytor server room>` uses. */
export type WebsocketTarget = { server: string; room: string };
export type WebsocketSyncOptions = WebsocketTarget & {
	params?: Record<string, string>;
	WebSocketPolyfill?: import('./websocket.js').WebsocketPolyfill;
	maxBackoffTime?: number;
	connectTimeout?: number;
	onExpired?: (state: Parameters<WebsocketProviderEvents['expired']>[0]) => void;
	disableBc?: boolean;
	maxFrameBytes?: number;
	persist?: boolean;
	persistName?: string;
};
/** A websocket sync; `persistName` names its local store (for `clearDocument`), unset without one. */
export type WebsocketSync = EdytorSync & { persistName?: string };
/** What {@link bindProviders}' `prefetch` takes: a websocket sync's target and options. */
export type PrefetchOptions = (WebsocketSyncOptions extends infer O
	? O extends unknown
		? Omit<O, 'onExpired' | 'persist' | 'disableBc'>
		: never
	: never) & { timeout?: number };
/** What `prefetch` found: whether the room sent the store anything it lacked. */
export type PrefetchResult = { updated: boolean };
/** What `lastUpdated` takes: the room it asks, and the `params` (a token) its dial would carry. */
export type LastUpdatedOptions = WebsocketTarget & {
	params?: Record<string, string>;
	fetch?: typeof fetch;
};
export type ProviderStack = ReturnType<typeof bindProviders>;

export const bindProviders = (Y: EngineApi) => {
	const idb = bindIndexeddbProvider(Y);
	const ws = bindWebsocketProvider(Y);

	const localSync = (name: string, options: { disableBc?: boolean } = {}): EdytorSync =>
		Object.assign(
			({ doc, awareness, synced, failed }: EdytorSyncPayload) => {
				const provider = new idb.IndexeddbPersistence(name, doc, { awareness, ...options });
				provider.on('synced', () => synced(provider));
				if (failed) provider.on('failed', failed);
				return () => provider.destroy();
			},
			{ bound: Infinity, target: `indexeddb:${name}` }
		);

	const createWebsocketSync = (options: WebsocketSyncOptions): WebsocketSync => {
		const [serverUrl, roomName] = targetOf('createWebsocketSync', options);
		const room = `${serverUrl}/${roomName}`;
		const persistName =
			options.persist === false ? undefined : (options.persistName ?? `edytor:${room}`);
		const sync = ({
			doc,
			awareness,
			synced,
			failed,
			attach,
			armBound,
			holdBound,
			access
		}: EdytorSyncPayload) => {
			const {
				disableBc,
				onExpired,
				params,
				WebSocketPolyfill,
				maxBackoffTime,
				connectTimeout,
				maxFrameBytes
			} = options;
			const local =
				persistName !== undefined && typeof indexedDB !== 'undefined'
					? localSync(persistName, { disableBc })
					: undefined;
			const provider = new ws.WebsocketProvider(serverUrl, roomName, doc, {
				awareness,
				params,
				WebSocketPolyfill,
				maxBackoffTime,
				connectTimeout,
				maxFrameBytes,
				disableBc: disableBc || !!local,
				connect: !local
			});
			let hydrated = false;
			const dial = () => provider._destroyed || provider.connect();
			provider.on('refused', ({ code }) => {
				if (local && !hydrated) access?.('read');
				if (code === CLOSE.reseeded && hydrated) {
					void release?.();
					void idb.clearDocument(persistName!);
				}
			});
			if (onExpired) provider.on('expired', (state) => onExpired(state));
			if (access) provider.on('access', access);
			provider.on('synced', (isSynced) => isSynced && synced(provider));
			if (failed) {
				provider.on('failed', failed);
				provider.on('refused', (refusal) => provider.hasSynced && failed(refusal, provider));
			}
			if (armBound) {
				let armedOffline = false;
				let held = false;
				const arm = () => held || armBound();
				provider.on('status', ({ status }) => {
					if (status === 'connected') ((armedOffline = false), arm());
				});
				const armOffline = () => {
					if (!armedOffline) ((armedOffline = true), arm());
				};
				provider.on('connection-close', armOffline);
				provider.on('connection-error', armOffline);
				provider.on('expired', () => {
					if (!provider.hasSynced) ((held = true), holdBound?.());
				});
			}
			let release: EdytorSyncCleanup | void;
			const loaded =
				local &&
				Object.assign(
					(p: EdytorSyncPayload) =>
						local({
							...p,
							synced: (x) => ((hydrated = true), p.synced(x), dial()),
							failed: (error, x) => (p.failed?.(error, x), dial())
						}),
					local
				);
			try {
				release =
					loaded && (attach ? attach(loaded) : loaded({ doc, awareness, synced: () => {} }));
			} catch (error) {
				provider.destroy();
				throw error;
			}
			return () => (provider.destroy(), release?.());
		};
		return Object.assign(sync, { bound: Infinity, target: `websocket:${room}`, persistName });
	};

	return {
		IndexeddbPersistence: idb.IndexeddbPersistence,
		WebsocketProvider: ws.WebsocketProvider,
		watchComments: ws.watchComments,
		storeState: idb.storeState,
		clearDocument: idb.clearDocument,
		PREFERRED_TRIM_SIZE: idb.PREFERRED_TRIM_SIZE,
		createIndexeddbSync: (name: string): EdytorSync => localSync(name),
		createWebsocketSync
	};
};

export type { IndexeddbProvider };

/**
 * `[serverUrl (no trailing slash), room]` of a target, the room id checked.
 * The target is `{ server, room }`; the names before them are refused, in
 * a message that names the `caller` it was passed to.
 */
export const targetOf = (caller: string, { server, room }: WebsocketTarget): [string, string] => {
	if (typeof server !== 'string' || typeof room !== 'string')
		throw new TypeError(`${caller}: the target is \`server\` and \`room\``);
	assertRoomId(room);
	return [server.replace(/\/+$/, ''), room];
};

/**
 * Keep a document fresh without opening it: load its local store
 * (the one `createWebsocketSync` keeps, `edytor:<server>/<room>` unless
 * `persistName` names another), dial the room once, take what it lacks
 * and hand it what the store holds that the room lacks, wait until the
 * room stored it, then close. Resolves with whether the room sent
 * anything new; rejects with the room's refusal (`SyncRefusedError`),
 * after `timeout`, or where there is no IndexedDB. Over the provider
 * classes of `stack` (bound to `Y`).
 */
export const prefetchWith = (
	Y: EngineApi,
	stack: ProviderStack,
	options: PrefetchOptions
): Promise<PrefetchResult> => {
	const [serverUrl, room] = targetOf('prefetch', options);
	if (typeof indexedDB === 'undefined')
		return Promise.reject(new TypeError('prefetch needs IndexedDB to keep the document'));
	const doc = keepingReplaced(new Y.Doc());
	const local = new stack.IndexeddbPersistence(
		options.persistName ?? `edytor:${serverUrl}/${room}`,
		doc,
		{
			disableBc: true
		}
	);
	let socket: InstanceType<ProviderStack['WebsocketProvider']> | null = null;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	const close = async () => {
		clearTimeout(deadline);
		socket?.destroy();
		await local.destroy();
		doc.destroy();
	};
	return new Promise<PrefetchResult>((resolve, reject) => {
		const fail = (error: unknown) => void close().then(() => reject(error));
		deadline = setTimeout(
			() => fail(new Error(`prefetch of ${room} timed out`)),
			options.timeout ?? 30_000
		);
		local.whenSynced.then(() => {
			const before = Y.encodeStateVector(doc);
			const provider = (socket = new stack.WebsocketProvider(serverUrl, room, doc, {
				...options,
				disableBc: true
			}));
			provider.awareness.setLocalState(null);
			const done = () => {
				if (!provider.synced || !provider.saved) return;
				const after = Y.encodeStateVector(doc);
				void close().then(() =>
					resolve({
						updated: after.length !== before.length || after.some((b, i) => b !== before[i])
					})
				);
			};
			provider.on('synced', done);
			provider.on('saved', done);
			provider.on('refused', fail);
			done();
		}, fail);
	});
};

/**
 * One authorized HTTP `GET <server>/<room>?<key>` (`lastUpdated`,
 * `snapshot`), which `routeDocumentSocket` answers without a socket: its
 * JSON. Throws on an HTTP error (`403` refused, `401` expired).
 */
const query = async (caller: string, key: string, options: LastUpdatedOptions) => {
	const [serverUrl, room] = targetOf(caller, options);
	const url = new URL(`${serverUrl.replace(/^ws/, 'http')}/${encodeURIComponent(room)}`);
	for (const [k, v] of Object.entries(options.params ?? {})) url.searchParams.set(k, v);
	url.searchParams.set(key, '1');
	const response = await (options.fetch ?? fetch)(url.toString());
	if (!response.ok)
		throw new Error(`${key} of ${room}: ${response.status} ${await response.text()}`);
	return (await response.json()) as { lastUpdated: number | null; document?: JsonDoc };
};

/**
 * When the room last stored a change (ms since the epoch), or `null`:
 * `?lastUpdated`, answered without opening the document. Compare it with
 * when a document was last fetched to decide whether to `prefetch` it.
 * Throws on an HTTP error (`403` refused, `401` expired).
 */
export const lastUpdated = async (options: LastUpdatedOptions): Promise<number | null> => {
	const { lastUpdated: at } = await query('lastUpdated', 'lastUpdated', options);
	return typeof at === 'number' ? at : null;
};

/**
 * The room's document as JSON, or `null` when it stores nothing yet:
 * `?snapshot`, answered from the room's live document. Show it while a
 * view's own copy hydrates: `<Edytor snapshot>`. Throws on an HTTP error
 * (`403` refused, `401` expired).
 */
export const documentSnapshot = async (options: LastUpdatedOptions): Promise<JsonDoc | null> => {
	const { lastUpdated: at, document } = await query('documentSnapshot', 'snapshot', options);
	return typeof at === 'number' ? document! : null;
};
