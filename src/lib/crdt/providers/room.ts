import * as encoding from 'lib0-v14/encoding';
import * as decoding from 'lib0-v14/decoding';
import {
	applyAwarenessUpdate,
	encodeAwarenessUpdate,
	type Awareness,
	type AwarenessStates,
	type AwarenessUpdate
} from '../protocols/awareness.js';
import type { SyncProtocol } from '../protocols/sync.js';
import { callEach } from '../protocols/observable.js';
import {
	BARE_REPLY_LENGTH,
	frame,
	GENERATION,
	writeProtocolVersion
} from '../protocols/envelope.js';
import { checkSchema, SchemaMismatchError, type SchemaProblem } from '../admission.js';
import type { YDoc } from '../engine-api.js';
import { asEngineDoc } from '../structs.js';
import { getOr } from '../../utils.js';

export const messageSync = 0;
export const messageAwareness = 1;
export const messageAuth = 2;
export const messageQueryAwareness = 3;
export const messageSaved = 4;
export const messageChunk = 5;
export const messageComments = 6;
export const messageRebase = 7;

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const chunkStart = 0;
const chunkPart = 1;
const chunkEnd = 2;

export const chunkFrame = (whole: Uint8Array, maxFrameBytes = MAX_FRAME_BYTES): Uint8Array[] => {
	if (whole.length <= maxFrameBytes) return [whole];
	const size = Math.max(1, maxFrameBytes - 16);
	const frames = [
		frame(messageChunk, (e) => {
			encoding.writeVarUint(e, chunkStart);
			encoding.writeVarUint(e, whole.length);
		})
	];
	for (let at = 0; at < whole.length; at += size)
		frames.push(
			frame(messageChunk, (e) => {
				encoding.writeVarUint(e, chunkPart);
				encoding.writeVarUint8Array(e, whole.subarray(at, at + size));
			})
		);
	frames.push(frame(messageChunk, (e) => encoding.writeVarUint(e, chunkEnd)));
	return frames;
};

export class ChunkError extends Error {
	constructor(
		readonly total?: number,
		readonly limit?: number
	) {
		super(limit === undefined ? 'chunk without a start' : `chunked frame of ${total} bytes exceeds ${limit}`);
		this.name = 'ChunkError';
	}
}

export type ChunkReader = {
	(decoder: decoding.Decoder): Uint8Array | null;
	readonly buffered: number;
};

export const createChunkReader = (
	maxBytes = Infinity,
	admit: (total: number) => boolean = () => true
): ChunkReader => {
	let open = false;
	let whole: Uint8Array | null = null;
	let total = 0;
	let received = 0;
	const reset = () => {
		open = false;
		whole = null;
		total = received = 0;
	};
	const read = (decoder: decoding.Decoder): Uint8Array | null => {
		try {
			const kind = decoding.readVarUint(decoder);
			if (kind === chunkStart) {
				reset();
				const announced = decoding.readVarUint(decoder);
				if (announced > maxBytes) throw new ChunkError(announced, maxBytes);
				whole = admit(announced) ? new Uint8Array(announced) : null;
				total = announced;
				open = true;
				return null;
			}
			if (!open) throw new ChunkError();
			if (kind === chunkPart) {
				const bytes = decoding.readVarUint8Array(decoder);
				if (received + bytes.length > total) throw new Error('chunked frame longer than announced');
				whole?.set(bytes, received);
				received += bytes.length;
				return null;
			}
			if (kind !== chunkEnd || received !== total) throw new Error('incomplete chunked frame');
			const done = whole;
			reset();
			return done;
		} catch (error) {
			reset();
			throw error;
		}
	};
	return Object.defineProperty(read, 'buffered', { get: () => whole?.length ?? 0 }) as ChunkReader;
};

export type ProtocolMismatch = { expected: number; found: number | null };
export type SchemaMismatchDetail = { docName: string; problem: SchemaProblem };

const awarenessFrame = (awareness: Awareness, clients: number[], states?: AwarenessStates) =>
	frame(messageAwareness, (e) =>
		encoding.writeVarUint8Array(e, encodeAwarenessUpdate(awareness, clients, states))
	);

type TabSubscriber = (data: ArrayBuffer | Uint8Array, origin: unknown) => void;
const channels = new Map<string, { bc: BroadcastChannel; subs: Set<TabSubscriber> }>();
const channelNamed = (room: string) =>
	getOr(channels, room, () => {
		const subs = new Set<TabSubscriber>();
		const bc = new BroadcastChannel(room);
		bc.onmessage = (e: MessageEvent) => subs.forEach((sub) => sub(e.data, null));
		return { bc, subs };
	});

export const tabs = {
	subscribe: (room: string, f: TabSubscriber): void => void channelNamed(room).subs.add(f),
	unsubscribe: (room: string, f: TabSubscriber): void => {
		const c = channels.get(room);
		if (c?.subs.delete(f) && !c.subs.size) {
			c.bc.close();
			channels.delete(room);
		}
	},
	publish: (room: string, data: Uint8Array | ArrayBuffer, origin: unknown = null): void => {
		const c = channelNamed(room);
		c.bc.postMessage(data);
		c.subs.forEach((sub) => sub(data, origin));
	}
};

export const quarantined = (doc: YDoc): boolean => checkSchema(asEngineDoc(doc)) !== null;

export type LifecycleHost = {
	hasSynced: boolean;
	whenSynced: Promise<unknown>;
	_destroyed: boolean;
	_failedEmitted?: boolean;
	_settleSynced: [(value: unknown) => void, (reason: Error) => void];
	_leave: () => void;
	emit?(event: 'failed', args: [unknown, unknown]): void;
};

type Listeners = { on?(e: string, f: () => void): void; off?(e: string, f: () => void): void };
type PageEvents = {
	addEventListener?(e: string, f: (event: { persisted?: boolean }) => void): void;
	removeEventListener?(e: string, f: (event: { persisted?: boolean }) => void): void;
};
export type PageLeavePhase = 'write' | 'transport';
type Departure = { leaving: Record<PageLeavePhase, Set<() => void>>; uninstall: () => void };
const departures = new WeakMap<object, Departure>();
const leave = (d: Departure) => {
	for (const phase of ['write', 'transport'] as const)
		callEach(`[edytor] page leave (${phase})`, [...d.leaving[phase]]);
};

export const onPageLeave = (fn: () => void, phase: PageLeavePhase): (() => void) => {
	const page = globalThis as PageEvents;
	const proc = (globalThis as { process?: Listeners }).process ?? {};
	const key: object = page.addEventListener ?? proc;
	const own = getOr(departures, key, () => {
		const created: Departure = { leaving: { write: new Set(), transport: new Set() }, uninstall: () => {} };
		if (page.addEventListener) {
			const hide = (e: { persisted?: boolean }) => void (e.persisted || leave(created));
			const remove = page.removeEventListener;
			page.addEventListener('pagehide', hide);
			created.uninstall = () => remove?.call(page, 'pagehide', hide);
		} else {
			const exit = () => leave(created);
			proc.on?.('exit', exit);
			created.uninstall = () => proc.off?.('exit', exit);
		}
		return created;
	});
	own.leaving[phase].add(fn);
	return () => {
		own.leaving[phase].delete(fn);
		if (own.leaving.write.size + own.leaving.transport.size === 0 && departures.get(key) === own) {
			own.uninstall();
			departures.delete(key);
		}
	};
};

export const initLifecycle = (
	host: LifecycleHost,
	destroy: () => unknown,
	depart: () => void = () => {}
): void => {
	host.hasSynced = host._destroyed = false;
	host.whenSynced = new Promise((resolve, reject) => {
		host._settleSynced = [resolve, reject];
	});
	host.whenSynced.catch(() => {});
	const page = globalThis as PageEvents;
	page.addEventListener?.('beforeunload', depart);
	const off = onPageLeave(() => void destroy(), 'transport');
	host._leave = () => {
		page.removeEventListener?.('beforeunload', depart);
		off();
	};
};

export const markSynced = (host: LifecycleHost): boolean => {
	if (host.hasSynced) return false;
	host.hasSynced = true;
	host._settleSynced[0](host);
	return true;
};

export const fault = (
	provider: { emit?(event: 'message-error', args: [unknown, unknown]): void },
	error: unknown
): void => provider.emit?.('message-error', [error, provider]);

export const unknownType = (
	provider: { emit?(event: 'message-error', args: [unknown, unknown]): void },
	what: string,
	type: number
): void => fault(provider, new Error(`Unknown ${what} message type ${type}`));

export const emitFailed = (host: LifecycleHost, error: unknown): void => {
	if (host._failedEmitted || host.hasSynced) return;
	host._failedEmitted = true;
	host._settleSynced[1](error instanceof Error ? error : new Error(String(error)));
	host.emit?.('failed', [error, host]);
};

export const CLOSE = {
	refused: 1008,
	fault: 1011,
	accessChanged: 1012,
	invalidDocument: 4400,
	expired: 4401,
	denied: 4403,
	replicaTaken: 4409,
	reseeded: 4410,
	quota: 4413
} as const;

export const validRoomId = (id: string): boolean =>
	id.length > 0 && id.length <= 256 && id !== '.' && id !== '..' && !/\p{Cs}/u.test(id);

export const assertRoomId = (id: string): void => {
	if (!validRoomId(id))
		throw new TypeError(
			`room id ${JSON.stringify(id)} cannot be dialed: 1-256 characters, not "." or "..", no lone surrogate`
		);
};

export const isRefusal = (code: number): boolean =>
	code === CLOSE.refused || (code >= 4000 && code < 5000 && code !== CLOSE.expired);

export class SyncRefusedError extends Error {
	constructor(
		public code: number,
		public reason = ''
	) {
		super(`sync refused (${code})${reason ? `: ${reason}` : ''}`);
		this.name = 'SyncRefusedError';
	}
}

export const LOCAL_PRESENCE_LOSS = Symbol('local presence loss');

export const beginDestroy = (host: LifecycleHost, name: string): boolean => {
	if (host._destroyed) return false;
	host._destroyed = true;
	host._leave();
	emitFailed(host, new Error(`${name} was destroyed before it synced`));
	return true;
};

export type RoomMessageHandler<P> = (
	encoder: encoding.Encoder,
	decoder: decoding.Decoder,
	provider: P,
	emitSynced: boolean
) => Uint8Array | void;

export type RoomProvider<P> = LifecycleHost & {
	doc: YDoc;
	awareness: Awareness;
	messageHandlers: Record<number, RoomMessageHandler<P>>;
	emit?(event: 'schema-mismatch', args: [SchemaMismatchDetail, unknown]): void;
	emit?(event: 'message-error', args: [unknown, unknown]): void;
	emit?(event: 'protocol-mismatch', args: [ProtocolMismatch, unknown]): void;
	emit?(event: 'failed', args: [unknown, unknown]): void;
};

export type BcMember = {
	bcconnected: boolean;
	_bcSubscriber: (data: ArrayBuffer | Uint8Array, origin: unknown) => void;
};

export type RoomBehavior<P> = {
	docName(provider: P): string;
	roomChannel?(provider: P): string;
	broadcast(provider: P, buf: Uint8Array): void;
	tabOrigin?(provider: P): unknown;
	handlers?: Record<number, RoomMessageHandler<P>>;
	heard?(provider: P): void;
};

export const bindRoomProtocol = <P extends RoomProvider<P>>(
	syncProtocol: SyncProtocol,
	behavior: RoomBehavior<P>
) => {
	const step1 = (p: P) => frame(messageSync, (e) => syncProtocol.writeSyncStep1(e, p.doc));

	const messageHandlers: Record<number, RoomMessageHandler<P>> = {
		[messageSync]: (encoder, decoder, provider, emitSynced) => {
			encoding.writeVarUint(encoder, messageSync);
			const type = decoding.readVarUint(decoder);
			if (type === syncProtocol.messageYjsSyncStep1) {
				const sv = decoding.readVarUint8Array(decoder);
				if (!quarantined(provider.doc)) syncProtocol.writeSyncStep2(encoder, provider.doc, sv);
				if (syncProtocol.lacks(provider.doc, sv)) return step1(provider);
				if (emitSynced) behavior.heard?.(provider);
				return;
			}
			if (type === syncProtocol.messageYjsSyncStep2 || type === syncProtocol.messageYjsUpdate) {
				const { applied, problem, discarded } = syncProtocol.applyRemote(
					provider.doc,
					decoding.readVarUint8Array(decoder),
					emitSynced ? provider : (behavior.tabOrigin?.(provider) ?? provider),
					(error) => fault(provider, error)
				);
				const refused = problem ?? discarded;
				if (refused) {
					const docName = behavior.docName(provider);
					provider.emit?.('schema-mismatch', [{ docName, problem: refused }, provider]);
					fault(provider, new SchemaMismatchError(docName, refused));
				}
				if (emitSynced && applied && type === syncProtocol.messageYjsSyncStep2) behavior.heard?.(provider);
				return;
			}
			unknownType(provider, 'sync', type);
		},
		[messageQueryAwareness]: (encoder, _d, p) => {
			encoding.writeVarUint(encoder, messageAwareness);
			encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(p.awareness, [...p.awareness.getStates().keys()]));
		},
		[messageAwareness]: (_e, decoder, p) =>
			applyAwarenessUpdate(p.awareness, decoding.readVarUint8Array(decoder), p),
		...behavior.handlers
	};

	const readMessage = (
		provider: P,
		buf: Uint8Array,
		emitSynced: boolean,
		send?: (frame: Uint8Array) => void
	): encoding.Encoder => {
		const decoder = decoding.createDecoder(buf);
		const encoder = encoding.createEncoder();
		const found = decoding.readVarUint(decoder);
		if (found !== GENERATION) {
			provider.emit?.('protocol-mismatch', [{ expected: GENERATION, found }, provider]);
			return encoder;
		}
		writeProtocolVersion(encoder);
		const type = decoding.readVarUint(decoder);
		const handler = provider.messageHandlers[type];
		if (!handler) {
			unknownType(provider, 'v14', type);
			return encoder;
		}
		const followUp = handler(encoder, decoder, provider, emitSynced);
		if (send && encoding.length(encoder) > BARE_REPLY_LENGTH) send(encoding.toUint8Array(encoder));
		if (send && followUp) send(followUp);
		return encoder;
	};

	const channelOf = (p: P) => behavior.roomChannel!(p);
	const bcSubscriber = (p: P) => {
		const send = (buf: Uint8Array) => tabs.publish(channelOf(p), buf, p);
		return (data: ArrayBuffer | Uint8Array, origin: unknown): void => {
			if (origin === p) return;
			try {
				readMessage(p, new Uint8Array(data), false, send);
			} catch (error) {
				fault(p, error);
			}
		};
	};
	const awarenessUpdateHandler =
		(p: P) =>
		({ added, updated, removed }: AwarenessUpdate, origin: unknown): void => {
			if (origin !== p && origin !== LOCAL_PRESENCE_LOSS)
				behavior.broadcast(p, awarenessFrame(p.awareness, [...added, ...updated, ...removed]));
		};
	const broadcastUpdate = (
		p: P,
		update: Uint8Array,
		via: (provider: P, buf: Uint8Array) => void = behavior.broadcast
	): void => {
		if (!quarantined(p.doc)) via(p, frame(messageSync, (e) => syncProtocol.writeUpdate(e, update)));
	};
	const hello = (p: P): Uint8Array[] => [step1(p), awarenessFrame(p.awareness, [p.doc.clientID])];
	const depart = (p: P): void =>
		behavior.broadcast(p, awarenessFrame(p.awareness, [p.doc.clientID], new Map()));

	return {
		messageHandlers,
		readMessage,
		bcSubscriber,
		awarenessUpdateHandler,
		broadcastUpdate,
		step1,
		hello,
		depart,
		connectBc(p: P & BcMember) {
			const channel = channelOf(p);
			if (!p.bcconnected) {
				tabs.subscribe(channel, p._bcSubscriber);
				p.bcconnected = true;
			}
			const [sv, presence] = hello(p);
			for (const buf of [sv, frame(messageQueryAwareness, () => {}), presence])
				tabs.publish(channel, buf, p);
		},
		disconnectBc(p: P & BcMember) {
			depart(p);
			if (p.bcconnected) {
				tabs.unsubscribe(channelOf(p), p._bcSubscriber);
				p.bcconnected = false;
			}
		},
		listen(
			p: P & BcMember,
			onUpdate: (update: Uint8Array, origin: unknown, doc?: unknown, tr?: { local: boolean }) => void
		): () => void {
			p._bcSubscriber = bcSubscriber(p);
			const onPresence = awarenessUpdateHandler(p);
			p.doc.on('update', onUpdate);
			p.awareness.on('update', onPresence);
			return () => {
				p.awareness.off('update', onPresence);
				p.doc.off('update', onUpdate);
			};
		}
	};
};
