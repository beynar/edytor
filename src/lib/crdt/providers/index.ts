import type { EngineApi, YDoc } from '../engine-api.js';
import type { JSONDoc } from '../../utils/json.js';
import type { Awareness } from '../protocols/awareness.js';
import { keepingReplaced } from '../incarnations.js';
import { bindIndexeddbProvider, type IndexeddbProvider } from './indexeddb.js';
import { assertRoomId, CLOSE, SyncRefusedError } from './room.js';
import { bindWebsocketProvider, type WebsocketProviderEvents } from './websocket.js';

export type EdytorSyncPayload = {
	doc: YDoc;
	awareness: Awareness;
	synced: (provider?: unknown) => void;
	failed?: (error: unknown, provider: unknown) => void;
	armBound?: () => void;
	holdBound?: () => void;
	attach?: (sync: EdytorSync) => EdytorSyncCleanup | void;
	access?: (access: 'write' | 'suggest' | 'comment' | 'read') => void;
};

export type EdytorSyncCleanup = () => void | Promise<void>;
export type EdytorSync = ((payload: EdytorSyncPayload) => void | EdytorSyncCleanup) & {
	bound?: number;
	target?: string;
};
export type IndexeddbSyncOptions = { awareness?: Awareness };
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
export type WebsocketSync = EdytorSync & { persistName?: string };
export type PrefetchOptions = (WebsocketSyncOptions extends infer O
	? O extends unknown
		? Omit<O, 'onExpired' | 'persist' | 'disableBc'>
		: never
	: never) & { timeout?: number };
export type PrefetchResult = { updated: boolean };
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
		const sync = ({ doc, awareness, synced, failed, attach, armBound, holdBound, access }: EdytorSyncPayload) => {
			const { disableBc, onExpired, ...wsOpts } = options;
			const local =
				persistName !== undefined && typeof indexedDB !== 'undefined'
					? localSync(persistName, { disableBc })
					: undefined;
			const provider = new ws.WebsocketProvider(serverUrl, roomName, doc, {
				...wsOpts,
				awareness,
				disableBc: disableBc || !!local,
				connect: !local
			});
			const dial = () => provider._destroyed || provider.connect();
			provider.on('refused', ({ code }) => {
				if (code === CLOSE.reseeded && loaded) {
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
					if (status === 'connected') (armedOffline = false, arm());
				});
				const armOffline = () => {
					if (!armedOffline) (armedOffline = true, arm());
				};
				provider.on('connection-close', armOffline);
				provider.on('connection-error', armOffline);
				provider.on('expired', () => {
					if (!provider.hasSynced) (held = true, holdBound?.());
				});
			}
			let release: EdytorSyncCleanup | void;
			const loaded =
				local &&
				Object.assign(
					(p: EdytorSyncPayload) =>
						local({
							...p,
							synced: (x) => (p.synced(x), dial()),
							failed: (error, x) => (p.failed?.(error, x), dial())
						}),
					local
				);
			try {
				release = loaded && (attach ? attach(loaded) : loaded({ doc, awareness, synced: () => {} }));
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

export const targetOf = (caller: string, { server, room }: WebsocketTarget): [string, string] => {
	if (typeof server !== 'string' || typeof room !== 'string')
		throw new TypeError(`${caller}: the target is \`server\` and \`room\``);
	assertRoomId(room);
	return [server.replace(/\/+$/, ''), room];
};

export const prefetchWith = (
	Y: EngineApi,
	stack: ProviderStack,
	options: PrefetchOptions
): Promise<PrefetchResult> => {
	const [serverUrl, room] = targetOf('prefetch', options);
	if (typeof indexedDB === 'undefined')
		return Promise.reject(new TypeError('prefetch needs IndexedDB to keep the document'));
	const doc = keepingReplaced(new Y.Doc());
	const local = new stack.IndexeddbPersistence(options.persistName ?? `edytor:${serverUrl}/${room}`, doc, {
		disableBc: true
	});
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
		deadline = setTimeout(() => fail(new Error(`prefetch of ${room} timed out`)), options.timeout ?? 30_000);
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
					resolve({ updated: after.length !== before.length || after.some((b, i) => b !== before[i]) })
				);
			};
			provider.on('synced', done);
			provider.on('saved', done);
			provider.on('refused', fail);
			done();
		}, fail);
	});
};

const query = async (caller: string, key: string, options: LastUpdatedOptions) => {
	const [serverUrl, room] = targetOf(caller, options);
	const url = new URL(`${serverUrl.replace(/^ws/, 'http')}/${encodeURIComponent(room)}`);
	for (const [k, v] of Object.entries(options.params ?? {})) url.searchParams.set(k, v);
	url.searchParams.set(key, '1');
	const response = await (options.fetch ?? fetch)(url.toString());
	if (!response.ok) throw new Error(`${key} of ${room}: ${response.status} ${await response.text()}`);
	return (await response.json()) as { lastUpdated: number | null; document?: JSONDoc };
};

export const lastUpdated = async (options: LastUpdatedOptions): Promise<number | null> => {
	const { lastUpdated: at } = await query('lastUpdated', 'lastUpdated', options);
	return typeof at === 'number' ? at : null;
};

export const documentSnapshot = async (options: LastUpdatedOptions): Promise<JSONDoc | null> => {
	const { lastUpdated: at, document } = await query('documentSnapshot', 'snapshot', options);
	return typeof at === 'number' ? document! : null;
};
