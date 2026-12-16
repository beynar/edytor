/**
 * The host's end of the bridge, with no React and no React Native in it.
 *
 * It holds what the host knows about one surface: whether the page is ready,
 * which document session it is on, the last state and layout it reported, the
 * commands waiting for a document, the requests waiting for an answer, and the
 * last document it posted (what a crashed WebView is rebuilt from).
 *
 * The WebView is two functions to it: `attach(inject)` gives it a way to run a
 * script in the page, `handleMessage(data)` feeds it what the page posted.
 */
import {
	applySlices,
	decodeBase64,
	encodeBase64,
	envelope,
	injectionScript,
	INITIAL_LAYOUT,
	INITIAL_STATE,
	isSafeOpenHref,
	parseSurfaceEnvelope,
	SESSIONLESS,
	type CollabUser,
	type DndEvent,
	type ExportFormat,
	type HostCommand,
	type HostToSurfaceMessage,
	type JsonDoc,
	type ResolvedThemeVars,
	type SurfaceInit,
	type SurfaceLayoutSnapshot,
	type SurfaceMode,
	type SurfaceStateSnapshot,
	type SurfaceToHostMessage,
	type TriggerItemSnapshot,
	type ViewportInsets
} from './protocol.js';

/** Why a request did not complete. */
export type BridgeErrorCode = 'timeout' | 'reset' | 'crashed' | 'destroyed' | 'command';

export class BridgeError extends Error {
	readonly code: BridgeErrorCode;
	constructor(code: BridgeErrorCode, message: string) {
		super(message);
		this.name = 'BridgeError';
		this.code = code;
	}
}

/** A document to open: `SurfaceInit` without the session number the client assigns. */
export type DocumentInit = Omit<SurfaceInit, 'epoch'>;

export type DocumentRef = { readonly docKey: string; readonly epoch: number };

export type BridgeEvents = {
	/** The page loaded and announced itself. */
	onReady?(info: { mode: SurfaceMode; protocol: number; edytor: string }): void;
	/** A document is built and takes commands. `recovered` after a crash. */
	onHydrated?(info: DocumentRef & { ms: number; blocks: number; recovered: boolean }): void;
	/** The document after a pause in its changes (also a document just left). */
	onDocChange?(doc: JsonDoc, ref: DocumentRef): void;
	/** Mode B: the document's updates, to send to its peers. */
	onCrdtUpdate?(updates: Uint8Array[], ref: DocumentRef): void;
	/** A trigger menu (`@`, `[[`) asks for its items. */
	onTriggerSearch?(
		trigger: string,
		query: string
	): readonly TriggerItemSnapshot[] | Promise<readonly TriggerItemSnapshot[]>;
	onOpenLink?(href: string): void;
	onOpenPage?(blockId: string, data: Record<string, unknown>): void;
	/** Mode A: the room refused the token; answer with `setToken`. */
	onTokenRequest?(): void;
	onReseed?(): void;
	onRefused?(refusal: { code: number; reason: string }): void;
	/** A custom surface block, Web Component or plugin emitted `ctx.emit(event, payload)`. */
	onCustomEvent?(event: string, payload: unknown): void;
	/** Touch long-press block selection / drag-and-drop feedback from the surface. */
	onDndEvent?(event: DndEvent): void;
	onError?(error: { message: string; stack?: string }): void;
};

export type BridgeClientOptions = BridgeEvents & {
	/** How long a request waits for its answer. Default 8000 ms. */
	readonly timeoutMs?: number;
};

type Pending = {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: BridgeError) => void;
	readonly timer: ReturnType<typeof setTimeout>;
};

type Queued = { readonly cmd: HostCommand; readonly reqId?: number };

export type BridgeClient = {
	/** Give the client the WebView's `injectJavaScript`. */
	attach(inject: (script: string) => void, requestFocus?: () => void): void;
	detach(): void;
	/** Feed it a message the page posted (`event.nativeEvent.data`). */
	handleMessage(data: unknown): void;
	/** Replace the event handlers (a component passes its latest props). */
	setEvents(events: BridgeEvents): void;

	/** Open a document. Before the page is ready it waits; after, it resets the session in place. */
	open(init: DocumentInit): void;
	/** The WebView's process died: forget the page, keep the document, rebuild on the next `ready`. */
	handleCrash(): void;

	/** Run a command when the document is ready. Nothing comes back. */
	command(cmd: HostCommand): void;
	/** Give the native focus to the WebView, then the caret to the editor. */
	focus(): void;
	/** Run a command and wait for what it returns. */
	request<T = unknown>(cmd: HostCommand): Promise<T>;
	/** Patch a block's `data` object (built-in or custom block). */
	patchBlock(blockId: string, data: Record<string, unknown>): void;
	/** Fire a custom command handled by a custom surface extension (`bootSurface({ extend })`). */
	sendCustom(action: string, payload?: unknown): void;
	/** Call a custom command and await its return value. */
	requestCustom<T = unknown>(action: string, payload?: unknown): Promise<T>;
	exportDoc(format: 'json'): Promise<JsonDoc>;
	exportDoc(format: 'html' | 'markdown'): Promise<string>;
	exportDoc(format: 'yjs'): Promise<Uint8Array>;

	setTheme(theme: ResolvedThemeVars): void;
	setReadonly(readonly: boolean): void;
	setInsets(insets: ViewportInsets): void;
	/**
	 * Ask the surface to flush any pending debounced `surface.doc` snapshot immediately
	 * (e.g. on app backgrounding or before navigating away) and resolve with the latest doc.
	 * Never rejects: falls back to `getDoc()` if the page is not ready, detached, or crashes.
	 */
	flushDoc(): Promise<JsonDoc | null>;
	/** Mode B: apply the peers' updates. */
	applyCrdtUpdate(update: Uint8Array | readonly Uint8Array[]): void;
	/** Mode A: the room's token, or `null` for none. */
	setToken(token: string | null): void;
	setUser(user: CollabUser): void;

	getState(): SurfaceStateSnapshot;
	subscribe(listener: () => void): () => void;
	getLayout(): SurfaceLayoutSnapshot;
	subscribeLayout(listener: () => void): () => void;
	/** Subscribe to drag-and-drop lifecycle events (pickup, target change, drop, select, cancel). */
	subscribeDnd(listener: (event: DndEvent) => void): () => void;

	/** The open document as last posted by the surface, if any. */
	getDoc(): JsonDoc | null;
	readonly ready: boolean;
	readonly hydrated: boolean;
	readonly current: DocumentRef | null;
	destroy(): void;
};

export const createBridgeClient = (options: BridgeClientOptions = {}): BridgeClient => {
	const timeoutMs = options.timeoutMs ?? 8000;
	let events: BridgeEvents = options;
	let inject: ((script: string) => void) | null = null;
	let requestFocus: (() => void) | null = null;
	let destroyed = false;

	let ready = false;
	let hydrated = false;
	let recovering = false;
	let epoch = 0;
	/** The document the host wants open, as given. */
	let wanted: DocumentInit | null = null;
	/** What the surface last posted of that document. */
	let retainedDoc: JsonDoc | null = null;
	let retainedState: string | null = null;
	/** Values set after `open`, re-sent with every rebuild. */
	let live: { theme?: ResolvedThemeVars; readonly?: boolean; insets?: ViewportInsets } = {};
	const docKeys = new Map<number, string>();

	let state = INITIAL_STATE;
	let layout = INITIAL_LAYOUT;
	const stateListeners = new Set<() => void>();
	const layoutListeners = new Set<() => void>();
	const dndListeners = new Set<(event: DndEvent) => void>();
	const notify = (listeners: Set<() => void>) => {
		for (const fn of [...listeners]) fn();
	};

	let nextReqId = 1;
	const pending = new Map<number, Pending>();
	let queue: Queued[] = [];
	/** Mode B updates received before the document was ready for them. */
	let heldUpdates: string[] = [];

	const send = (...msgs: HostToSurfaceMessage[]) => {
		if (!inject || !ready || destroyed) return false;
		inject(injectionScript(envelope(msgs, epoch)));
		return true;
	};

	const rejectAll = (code: BridgeErrorCode, message: string) => {
		const waiting = [...pending.values()];
		pending.clear();
		queue = [];
		for (const entry of waiting) {
			clearTimeout(entry.timer);
			entry.reject(new BridgeError(code, message));
		}
	};

	const resetViews = () => {
		hydrated = false;
		if (state !== INITIAL_STATE) {
			state = INITIAL_STATE;
			notify(stateListeners);
		}
		if (layout !== INITIAL_LAYOUT) {
			layout = INITIAL_LAYOUT;
			notify(layoutListeners);
		}
	};

	/** The init the page gets now: the wanted document, or what it had when it crashed. */
	const currentInit = (): SurfaceInit | null => {
		if (!wanted) return null;
		const collab = wanted.collab;
		const hostMode = collab?.mode === 'host';
		return {
			...wanted,
			epoch,
			...(live.theme ? { theme: live.theme } : {}),
			...(live.readonly !== undefined ? { readonly: live.readonly } : {}),
			...(live.insets ? { insets: live.insets } : {}),
			...(layoutListeners.size > 0 ? { watchLayout: true } : {}),
			// A room (Mode A) restores itself; anything else is restored from the last post.
			...(recovering && retainedDoc && collab?.mode !== 'webview' ? { doc: retainedDoc } : {}),
			...(recovering && hostMode && retainedState
				? { collab: { ...collab, state: retainedState } }
				: {})
		};
	};

	const openNow = (type: 'host.init' | 'host.reset') => {
		const init = currentInit();
		if (init) send({ type, ...init });
	};

	const flushQueue = () => {
		if (heldUpdates.length) {
			const updates = heldUpdates;
			heldUpdates = [];
			send({ type: 'crdt.apply', updates });
		}
		const waiting = queue;
		queue = [];
		for (const { cmd, reqId } of waiting)
			send({ type: 'host.cmd', cmd, ...(reqId !== undefined ? { reqId } : {}) });
	};

	const refOf = (frameEpoch: number): DocumentRef | null => {
		const docKey = docKeys.get(frameEpoch);
		return docKey === undefined ? null : { docKey, epoch: frameEpoch };
	};

	const onSurfaceMessage = (message: SurfaceToHostMessage, frameEpoch: number) => {
		const currentFrame = frameEpoch === epoch;
		switch (message.type) {
			case 'surface.ready': {
				ready = true;
				hydrated = false;
				events.onReady?.({
					mode: message.mode,
					protocol: message.protocol,
					edytor: message.edytor
				});
				return openNow('host.init');
			}
			case 'surface.error':
				return events.onError?.({
					message: message.message,
					...(message.stack ? { stack: message.stack } : {})
				});

			// A document's content is delivered even when the host has already moved
			// on: it is the last of what the user wrote there.
			case 'surface.doc': {
				const ref = refOf(frameEpoch);
				if (currentFrame) {
					retainedDoc = message.doc;
					retainedState = message.state ?? null;
				}
				return ref ? events.onDocChange?.(message.doc, ref) : undefined;
			}
			case 'crdt.update': {
				const ref = refOf(frameEpoch);
				if (!ref || !Array.isArray(message.updates)) return;
				try {
					const updates = message.updates.map((u) => decodeBase64(String(u)));
					return events.onCrdtUpdate?.(updates, ref);
				} catch {
					return;
				}
			}
			default:
		}

		// Everything else describes the session it came from: an older one is dropped.
		if (!currentFrame) return;
		switch (message.type) {
			case 'surface.hydrated': {
				hydrated = true;
				const recovered = recovering;
				recovering = false;
				flushQueue();
				return events.onHydrated?.({
					docKey: message.docKey,
					epoch,
					ms: message.ms,
					blocks: message.blocks,
					recovered
				});
			}
			case 'surface.state': {
				const next = applySlices(state, message.patch);
				if (next === state) return;
				state = next;
				return notify(stateListeners);
			}
			case 'surface.layout': {
				const next = applySlices(layout, message.patch);
				if (next === layout) return;
				layout = next;
				return notify(layoutListeners);
			}
			case 'surface.ack': {
				const entry = pending.get(message.reqId);
				if (!entry) return;
				pending.delete(message.reqId);
				clearTimeout(entry.timer);
				if (message.ok) entry.resolve(message.result);
				else entry.reject(new BridgeError('command', message.error ?? 'The command failed'));
				return;
			}
			case 'intent.openLink':
				return isSafeOpenHref(message.href) ? events.onOpenLink?.(message.href.trim()) : undefined;
			case 'intent.openPage':
				return events.onOpenPage?.(message.blockId, message.data);
			case 'intent.token':
				return events.onTokenRequest?.();
			case 'intent.reseed':
				return events.onReseed?.();
			case 'intent.refused':
				return events.onRefused?.({ code: message.code, reason: message.reason });
			case 'intent.custom':
				return events.onCustomEvent?.(message.event, message.payload);
			case 'intent.dnd': {
				const dndEvent: DndEvent = {
					phase: message.phase,
					blockIds: message.blockIds,
					...(message.targetBlockId !== undefined ? { targetBlockId: message.targetBlockId } : {}),
					...(message.placement !== undefined ? { placement: message.placement } : {})
				};
				events.onDndEvent?.(dndEvent);
				for (const fn of [...dndListeners]) fn(dndEvent);
				return;
			}
			case 'intent.triggerSearch': {
				const { searchId, trigger, query } = message;
				const answer = (items: readonly TriggerItemSnapshot[]) => {
					if (epoch === frameEpoch) send({ type: 'host.triggerResults', searchId, items });
				};
				// A search that throws and one that rejects both answer with no items.
				const result = new Promise<readonly TriggerItemSnapshot[]>((resolve) =>
					resolve(events.onTriggerSearch?.(trigger, query) ?? [])
				);
				return void result.then(
					(items) => answer(Array.isArray(items) ? items : []),
					() => answer([])
				);
			}
			default:
		}
	};

	const dispatch = (cmd: HostCommand, reqId?: number) => {
		if (hydrated && send({ type: 'host.cmd', cmd, ...(reqId !== undefined ? { reqId } : {}) }))
			return;
		queue.push({ cmd, ...(reqId !== undefined ? { reqId } : {}) });
	};

	const request = <T>(cmd: HostCommand): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			if (destroyed) return reject(new BridgeError('destroyed', 'The bridge is destroyed'));
			const reqId = nextReqId++;
			const timer = setTimeout(() => {
				pending.delete(reqId);
				queue = queue.filter((item) => item.reqId !== reqId);
				reject(new BridgeError('timeout', `"${cmd.name}" got no answer in ${timeoutMs} ms`));
			}, timeoutMs);
			pending.set(reqId, { resolve: resolve as (value: unknown) => void, reject, timer });
			dispatch(cmd, reqId);
		});

	const exportDoc = ((format: ExportFormat) =>
		request<unknown>({ name: 'export', format }).then((result) =>
			format === 'yjs' ? decodeBase64(String(result)) : result
		)) as BridgeClient['exportDoc'];

	return {
		attach(fn, focusView) {
			inject = fn;
			requestFocus = focusView ?? null;
		},
		detach() {
			inject = null;
			requestFocus = null;
		},
		handleMessage(data) {
			if (destroyed) return;
			const frame = parseSurfaceEnvelope(data);
			if (!frame) return;
			for (const message of frame.msgs) {
				// A page that just loaded stamps its frames 0, whatever session the host is on.
				onSurfaceMessage(message, SESSIONLESS.has(message.type) ? epoch : frame.epoch);
			}
		},
		setEvents(next) {
			events = next;
		},

		open(init) {
			if (destroyed) return;
			const first = wanted === null;
			rejectAll('reset', 'The document was replaced');
			heldUpdates = [];
			wanted = init;
			retainedDoc = null;
			retainedState = null;
			recovering = false;
			live = {};
			epoch++;
			docKeys.set(epoch, init.docKey);
			// Frames of long-gone sessions no longer arrive: keep the last few names.
			for (const old of docKeys.keys()) if (old < epoch - 8) docKeys.delete(old);
			resetViews();
			if (ready) openNow(first ? 'host.init' : 'host.reset');
		},
		handleCrash() {
			if (destroyed) return;
			ready = false;
			recovering = wanted !== null;
			rejectAll('crashed', 'The WebView process ended');
			resetViews();
			// The rebuilt document is a new session: nothing the dead page sent is mistaken for it.
			if (wanted) {
				epoch++;
				docKeys.set(epoch, wanted.docKey);
				for (const old of docKeys.keys()) if (old < epoch - 8) docKeys.delete(old);
			}
		},

		command: (cmd) => {
			if (!destroyed) dispatch(cmd);
		},
		focus() {
			if (destroyed) return;
			// Android gives a WebView's page no caret until the view itself has the focus.
			requestFocus?.();
			dispatch({ name: 'focus' });
		},
		request,
		patchBlock: (blockId, data) => {
			if (!destroyed) dispatch({ name: 'block.patch', blockId, data });
		},
		sendCustom: (action, payload) => {
			if (!destroyed)
				dispatch({ name: 'custom', action, ...(payload !== undefined ? { payload } : {}) });
		},
		requestCustom: <T = unknown>(action: string, payload?: unknown) =>
			request<T>({ name: 'custom', action, ...(payload !== undefined ? { payload } : {}) }),
		exportDoc,

		setTheme(theme) {
			live.theme = theme;
			send({ type: 'host.theme', theme });
		},
		setReadonly(readonly) {
			live.readonly = readonly;
			send({ type: 'host.readonly', readonly });
		},
		setInsets(insets) {
			live.insets = insets;
			send({ type: 'host.insets', insets });
		},
		flushDoc(): Promise<JsonDoc | null> {
			const fallback = () => retainedDoc ?? wanted?.doc ?? null;
			if (destroyed || !ready || !hydrated || !inject) return Promise.resolve(fallback());
			return new Promise<JsonDoc | null>((resolve) => {
				const reqId = nextReqId++;
				const finish = (value?: unknown) =>
					resolve(value && typeof value === 'object' ? (value as JsonDoc) : fallback());
				const timer = setTimeout(() => {
					pending.delete(reqId);
					finish();
				}, timeoutMs);
				pending.set(reqId, {
					resolve: finish,
					reject: () => finish(),
					timer
				});
				if (!send({ type: 'host.flush', reqId })) {
					pending.delete(reqId);
					clearTimeout(timer);
					finish();
				}
			});
		},
		applyCrdtUpdate(update) {
			const updates = (update instanceof Uint8Array ? [update] : [...update]).map(encodeBase64);
			if (!updates.length || !wanted) return;
			// Updates that arrive while the page loads wait for the document.
			if (!hydrated || !send({ type: 'crdt.apply', updates })) heldUpdates.push(...updates);
		},
		setToken(token) {
			if (wanted?.collab?.mode === 'webview') {
				const { token: _old, ...rest } = wanted.collab;
				wanted = { ...wanted, collab: { ...rest, ...(token !== null ? { token } : {}) } };
			}
			send({ type: 'collab.setToken', token });
		},
		setUser(user) {
			if (wanted) wanted = { ...wanted, user };
			send({ type: 'collab.setUser', user });
		},

		getState: () => state,
		subscribe: (listener) => (
			stateListeners.add(listener),
			() => void stateListeners.delete(listener)
		),
		getLayout: () => layout,
		subscribeLayout: (listener) => {
			const had = layoutListeners.size > 0;
			layoutListeners.add(listener);
			if (!had) send({ type: 'host.watchLayout', enabled: true });
			return () => {
				layoutListeners.delete(listener);
				if (layoutListeners.size === 0) send({ type: 'host.watchLayout', enabled: false });
			};
		},
		subscribeDnd: (listener) => (
			dndListeners.add(listener),
			() => void dndListeners.delete(listener)
		),

		getDoc: () => retainedDoc ?? wanted?.doc ?? null,
		get ready() {
			return ready;
		},
		get hydrated() {
			return hydrated;
		},
		get current() {
			return wanted ? { docKey: wanted.docKey, epoch } : null;
		},
		destroy() {
			if (destroyed) return;
			rejectAll('destroyed', 'The bridge is destroyed');
			destroyed = true;
			inject = null;
			stateListeners.clear();
			layoutListeners.clear();
			dndListeners.clear();
		}
	};
};
