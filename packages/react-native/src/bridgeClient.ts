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
import { describeComments, type CommentsStore } from './comments.js';
import {
	applySlices,
	decodeBase64,
	encodeBase64,
	envelope,
	injectionScript,
	INITIAL_LAYOUT,
	INITIAL_STATE,
	isSafeOpenHref,
	isInternalHref,
	type BlockSpec,
	type MediaRequest,
	type BlockEditValue,
	type BlockEditResult,
	type BlockEditRequest,
	type LinkPreview,
	parseSurfaceEnvelope,
	SESSIONLESS,
	type CollabUser,
	type RoomCredentials,
	type StorageTarget,
	type DndEvent,
	type ExportFormat,
	type DocumentDataSnapshot,
	type FlushBarrier,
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
export type BridgeErrorCode =
	| 'timeout'
	| 'reset'
	| 'crashed'
	| 'destroyed'
	| 'command'
	| 'unavailable';

export class BridgeError extends Error {
	readonly code: BridgeErrorCode;
	constructor(
		code: BridgeErrorCode,
		message: string,
		readonly ref?: DocumentRef
	) {
		super(message);
		this.name = 'BridgeError';
		this.code = code;
	}
}

/** A document to open: `SurfaceInit` without the session number the client assigns. */
export type DocumentInit = Omit<SurfaceInit, 'epoch'>;

export type DocumentRef = { readonly docKey: string; readonly epoch: number };

export type SessionRef = DocumentRef & { readonly signal: AbortSignal };
export type InsertionHandle = SessionRef & {
	/** Single-use anchor in this session. */
	readonly anchor: number;
	insert(block: BlockSpec): Promise<CommandReceipt>;
	cancel(): void;
};
export type FlushOptions = { readonly barrier?: FlushBarrier };
export type FlushReceipt = DocumentRef & {
	readonly status: 'fresh';
	readonly doc: JsonDoc;
	readonly revision: number;
	readonly barrier: FlushBarrier;
};
export type CommandReceipt<T = unknown> = DocumentRef & {
	readonly committed: boolean;
	readonly revision: number;
	readonly result: T;
};

export type MediaResolver = (
	media: MediaRequest,
	context: SessionRef & { progress(fraction: number): void }
) => string | Promise<string>;
export type BridgeEvents = {
	commentsStore?: CommentsStore;
	onEditBlock?(
		edit: BlockEditRequest,
		session: SessionRef
	): BlockEditValue | null | Promise<BlockEditValue | null>;
	onLinkPreview?(
		url: string,
		session: SessionRef
	): LinkPreview | null | Promise<LinkPreview | null>;
	onBlockEdited?(result: BlockEditResult, session: SessionRef): void;
	mediaResolver?: MediaResolver;
	onOpenMedia?(media: MediaRequest, session: SessionRef): void;
	/** The page loaded and announced itself. */
	onReady?(info: { mode: SurfaceMode; protocol: number; edytor: string }): void;
	/** A document is built and takes commands. `recovered` after a crash. */
	onHydrated?(info: DocumentRef & { ms: number; blocks: number; recovered: boolean }): void;
	onRecovered?(info: DocumentRef & { blocks: number }): void;
	/** The document after a pause in its changes (also a document just left). */
	onDocChange?(doc: JsonDoc, ref: DocumentRef): void;
	/** Mode B: the document's updates, to send to its peers. */
	onCrdtUpdate?(updates: Uint8Array[], ref: DocumentRef): void;
	/** A trigger menu (`@`, `[[`) asks for its items. */
	onTriggerSearch?(
		trigger: string,
		query: string,
		session: SessionRef
	): readonly TriggerItemSnapshot[] | Promise<readonly TriggerItemSnapshot[]>;
	onOpenLink?(href: string, session: SessionRef): void;
	onOpenExternalLink?(href: string, session: SessionRef): void;
	onOpenInternalLink?(href: string, session: SessionRef): void;
	onOpenPageLink?(page: { id: string; title: string; href?: string }, session: SessionRef): void;
	/** Build and write the canonical URL using the app's clipboard. */
	onCopyBlockLink?(blockId: string, session: SessionRef): void;
	onOpenPage?(blockId: string, data: Record<string, unknown>, session: SessionRef): void;
	/** Mode A: the room refused the token; answer with `setToken`. */
	onTokenRequest?(session: SessionRef): void | RoomCredentials | Promise<void | RoomCredentials>;
	onReseed?(session: SessionRef): void;
	onRefused?(refusal: { code: number; reason: string }, session: SessionRef): void;
	/** A custom surface block, Web Component or plugin emitted `ctx.emit(event, payload)`. */
	onCustomEvent?(event: string, payload: unknown, session: SessionRef): void;
	/** Touch long-press block selection / drag-and-drop feedback from the surface. */
	onDndEvent?(event: DndEvent, session: SessionRef): void;
	onError?(error: { message: string; stack?: string }): void;
};

export type BridgeClientOptions = BridgeEvents & {
	/** How long a request waits for its answer. Default 8000 ms. */
	readonly timeoutMs?: number;
};

type Ack = Extract<SurfaceToHostMessage, { type: 'surface.ack' }>;
type Pending = {
	readonly resolve: (value: Ack) => void;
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
	/** Bind the active session's native link handler. Invalid or unhandled URLs have no action. */
	linkAction(href: string | null, external?: (href: string) => void): (() => void) | undefined;

	/** Open a document. Before the page is ready it waits; after, it resets the session in place. */
	open(init: DocumentInit, events?: BridgeEvents): void;
	/** End the session after preparing it, keeping the page warm. */
	close(): void;
	readonly session: SessionRef | null;
	/** The WebView's process died: forget the page, keep the document, rebuild on the next `ready`. */
	handleCrash(): void;

	/** Run a command when the document is ready. Nothing comes back. */
	command(cmd: HostCommand): void;
	/** Give the native focus to the WebView, then the caret to the editor. */
	focus(): void;
	/** Run a command and wait for what it returns. */
	beginInsertion(itemId?: string, signal?: AbortSignal): Promise<InsertionHandle>;
	request<T = unknown>(cmd: HostCommand, options?: { timeoutMs?: number }): Promise<T>;
	/** Like request, with the session, revision and whether the document changed. */
	execute<T = unknown>(
		cmd: HostCommand,
		options?: { timeoutMs?: number }
	): Promise<CommandReceipt<T>>;
	getDocumentData(): Promise<DocumentDataSnapshot>;
	patchDocumentData(patch: Record<string, unknown>): Promise<CommandReceipt<DocumentDataSnapshot>>;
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
	/** Override just the keyboard inset while native chrome is mounted. */
	setChromeInset(coveredHeight: number | undefined): void;
	setAutoHeight(enabled: boolean): void;
	/** A strict, epoch-bound barrier. Failures reject with BridgeError. */
	flush(options?: FlushOptions): Promise<FlushReceipt>;
	flushDoc(): Promise<JsonDoc>;
	/** Freeze input through navigation or a document switch. Call resumeEditing on cancellation. */
	prepareToClose(options?: FlushOptions): Promise<FlushReceipt>;
	resumeEditing(): void;
	flushAndDetach(options?: FlushOptions): Promise<FlushReceipt>;
	/** Mode B: apply the peers' updates. */
	applyCrdtUpdate(update: Uint8Array | readonly Uint8Array[]): void;
	/** Mode A: the room's token, or `null` for none. */
	setToken(token: string | null): void;
	setCredentials(credentials: RoomCredentials, ref?: DocumentRef): void;
	retrySync(): void;
	/** Call after close(), while the full WebView is still mounted. */
	clearDocument(target: StorageTarget): Promise<void>;
	clearNamespace(storageNamespace: string): Promise<void>;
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
	let rotation = 0;
	let epoch = 0;
	let controller: AbortController | null = null;
	const session = (): SessionRef | null =>
		wanted && controller ? { docKey: wanted.docKey, epoch, signal: controller.signal } : null;
	const renew = () => {
		controller?.abort();
		controller = new AbortController();
		epoch++;
	};
	// Final delivery goes to the handlers that owned that document, even across a React render.
	const departing = new Map<number, Pick<BridgeEvents, 'onDocChange' | 'onCrdtUpdate'>>();
	const leave = () => {
		if (wanted)
			departing.set(epoch, { onDocChange: events.onDocChange, onCrdtUpdate: events.onCrdtUpdate });
		for (const old of departing.keys()) if (old < epoch - 7) departing.delete(old);
	};
	/** The document the host wants open, as given. */
	let wanted: DocumentInit | null = null;
	/** What the surface last posted of that document. */
	let retainedDoc: JsonDoc | null = null;
	let retainedState: string | null = null;
	/** Values set after `open`, re-sent with every rebuild. */
	let live: {
		autoHeight?: boolean;
		theme?: ResolvedThemeVars;
		readonly?: boolean;
		insets?: ViewportInsets;
	} = {};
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
		try {
			inject(injectionScript(envelope(msgs, epoch, wanted?.docKey)));
		} catch {
			return false;
		}
		return true;
	};

	const rejectAll = (code: BridgeErrorCode, message: string) => {
		const waiting = [...pending.values()];
		pending.clear();
		for (const set of reqJobs.values()) for (const job of [...set]) job.abort();
		reqJobs.clear();
		queue = [];
		for (const entry of waiting) {
			clearTimeout(entry.timer);
			entry.reject(new BridgeError(code, message));
		}
	};

	const resetViews = () => {
		hydrated = false;
		const room = wanted?.collab;
		const offline =
			room?.mode === 'webview' && !!room.storageNamespace?.trim() && room.offline !== false;
		const locked: SurfaceStateSnapshot =
			room?.mode === 'webview'
				? {
						...INITIAL_STATE,
						doc: { ...INITIAL_STATE.doc, readonly: true },
						review: { ...INITIAL_STATE.review, access: 'read' },
						collab: {
							...INITIAL_STATE.collab,
							mode: 'webview',
							access: 'read',
							accessConfirmed: 'pending',
							localReady: !offline,
							persistenceState: offline ? 'loading' : 'disabled',
							connectionState: room.url ? 'connecting' : 'offline'
						}
					}
				: INITIAL_STATE;
		// The session can change even when both documents expose the same initial slices.
		state = locked;
		notify(stateListeners);
		if (layout !== INITIAL_LAYOUT) {
			layout = INITIAL_LAYOUT;
			notify(layoutListeners);
		}
	};

	let covered: number | undefined;
	const insets = () => {
		const base = live.insets ?? wanted?.insets;
		return covered === undefined ? base : { ...base, keyboard: covered };
	};
	/** The init the page gets now: the wanted document, or what it had when it crashed. */
	const currentInit = (): SurfaceInit | null => {
		if (!wanted) return null;
		const collab = wanted.collab;
		const hostMode = collab?.mode === 'host';
		return {
			...wanted,
			...(events.mediaResolver || events.onOpenMedia || events.commentsStore || events.onEditBlock
				? {
						native: {
							edit: !!events.onEditBlock,
							comments: !!events.commentsStore,
							media: !!events.mediaResolver,
							openMedia: !!events.onOpenMedia
						}
					}
				: {}),
			epoch,
			...(live.autoHeight !== undefined ? { autoHeight: live.autoHeight } : {}),
			...(live.theme ? { theme: live.theme } : {}),
			...(live.readonly !== undefined ? { readonly: live.readonly } : {}),
			...(insets() ? { insets: insets() } : {}),
			...(layoutListeners.size > 0 ? { watchLayout: true } : {}),
			// A JSON export would re-seed the same content with different CRDT identities.
			...(recovering && retainedDoc && collab?.mode !== 'webview' ? { doc: retainedDoc } : {}),
			...(recovering && !hostMode && retainedState ? { recoveryState: retainedState } : {}),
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
			if (
				!send({ type: 'host.cmd', cmd, ...(reqId !== undefined ? { reqId } : {}) }) &&
				reqId !== undefined
			)
				failRequest(reqId, 'unavailable', 'Injection failed');
	};

	const refOf = (frameEpoch: number): DocumentRef | null => {
		const docKey = docKeys.get(frameEpoch);
		return docKey === undefined ? null : { docKey, epoch: frameEpoch };
	};

	let commentSubscription: AbortSignal | undefined;
	const jobs = new Map<number, AbortController>();
	const reqJobs = new Map<number, Set<AbortController>>();
	const linkAction: BridgeClient['linkAction'] = (href, external) => {
		const scope = session();
		if (!scope || scope.signal.aborted || typeof href !== 'string') return;
		const url = href.trim();
		const open = isInternalHref(href)
			? events.onOpenInternalLink
			: isSafeOpenHref(href)
				? (external ?? events.onOpenExternalLink ?? events.onOpenLink)
				: undefined;
		if (open)
			return () => {
				if (!scope.signal.aborted) open(url, scope);
			};
	};
	const onSurfaceMessage = (message: SurfaceToHostMessage, frameEpoch: number) => {
		const currentFrame = frameEpoch === epoch && !!wanted;
		const delivery = currentFrame ? events : departing.get(frameEpoch);
		switch (message.type) {
			case 'surface.ready': {
				// Reloading a custom HTML source replaces every object in the page.
				if (ready && wanted) client.handleCrash();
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
				return ref ? delivery?.onDocChange?.(message.doc, ref) : undefined;
			}
			case 'crdt.update': {
				const ref = refOf(frameEpoch);
				if (!ref || !Array.isArray(message.updates)) return;
				try {
					const updates = message.updates.map((u) => decodeBase64(String(u)));
					return delivery?.onCrdtUpdate?.(updates, ref);
				} catch {
					return;
				}
			}
			default:
		}

		// Everything else describes the session it came from: an older one is dropped.
		if (message.type === 'surface.ack') {
			const retained = message.ok && message.retain && message.result;
			const doc = retained ? (message.result as JsonDoc) : null;
			const ref = retained ? refOf(frameEpoch) : null;
			if (doc && currentFrame) {
				retainedDoc = doc;
				retainedState = message.state ?? null;
			}
			if (frameEpoch === epoch) {
				const entry = pending.get(message.reqId);
				if (entry) {
					pending.delete(message.reqId);
					clearTimeout(entry.timer);
					if (message.ok) entry.resolve(message);
					else entry.reject(new BridgeError('command', message.error ?? 'The command failed'));
				}
			}
			if (doc && ref && delivery?.onDocChange) {
				try {
					delivery.onDocChange(doc, ref);
				} catch (error) {
					events.onError?.({
						message: error instanceof Error ? error.message : String(error),
						...(error instanceof Error && error.stack ? { stack: error.stack } : {})
					});
				}
			}
			return;
		}
		const scope = session();
		if (!currentFrame || !scope || scope.signal.aborted) return;
		switch (message.type) {
			case 'surface.hydrated': {
				if (message.docKey !== scope.docKey) return;
				hydrated = true;
				const recovered = recovering;
				recovering = false;
				flushQueue();
				events.onHydrated?.({
					docKey: message.docKey,
					epoch,
					ms: message.ms,
					blocks: message.blocks,
					recovered
				});
				if (recovered && !scope.signal.aborted)
					events.onRecovered?.({
						docKey: scope.docKey,
						epoch: scope.epoch,
						blocks: message.blocks
					});
				return;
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
			case 'intent.edited':
				return events.onBlockEdited?.(message.result, scope);
			case 'intent.openMedia':
				return events.onOpenMedia?.(message.media, scope);
			case 'intent.abort':
				return jobs.get(message.id)?.abort();
			case 'intent.native': {
				const { id, action, reqId } = message;
				if (reqId !== undefined && !pending.has(reqId)) {
					send({ type: 'host.result', id, error: 'Cancelled' });
					return;
				}
				const controller = new AbortController();
				const { signal } = controller;
				const abort = () => controller.abort();
				const release = () => {
					scope.signal.removeEventListener('abort', abort);
					if (jobs.get(id) === controller) jobs.delete(id);
					if (reqId !== undefined) {
						const set = reqJobs.get(reqId);
						set?.delete(controller);
						if (set && !set.size) reqJobs.delete(reqId);
					}
				};
				jobs.set(id, controller);
				if (reqId !== undefined) {
					let set = reqJobs.get(reqId);
					if (!set) reqJobs.set(reqId, (set = new Set()));
					set.add(controller);
				}
				scope.signal.addEventListener('abort', abort);
				signal.addEventListener('abort', release, { once: true });
				const respond = (response: { progress?: number; value?: unknown; error?: string }) => {
					if (!signal.aborted && !scope.signal.aborted)
						send({ type: 'host.result', id, ...response });
				};
				const perform = async () => {
					const ctx = { ...scope, signal };
					switch (action.kind) {
						case 'edit': {
							const value = await events.onEditBlock?.(action.edit, ctx);
							if (signal.aborted || !value) return null;
							if (
								action.edit.kind === 'bookmark' &&
								'url' in value &&
								/^https?:\/\//i.test(value.url) &&
								events.onLinkPreview
							) {
								try {
									const preview = await events.onLinkPreview(value.url, ctx);
									return { ...preview, ...value };
								} catch {
									return value;
								}
							}
							return value;
						}
						case 'comments.list':
						case 'comments.send': {
							const store = events.commentsStore;
							if (!store) throw new Error('Comments store unavailable');
							if (scope.signal !== commentSubscription && store.subscribe) {
								const off = store.subscribe((feed) => {
									if (!scope.signal.aborted)
										send({ type: 'host.comments', message: describeComments(feed, store, scope) });
								}, scope);
								scope.signal.addEventListener('abort', off, { once: true });
								commentSubscription = scope.signal;
							}
							return action.kind === 'comments.list'
								? describeComments(await store.list(ctx), store, ctx)
								: describeComments(await store.send(action.request, ctx), store, ctx);
						}
						case 'resolveMedia':
							if (!events.mediaResolver) throw new Error('No media resolver');
							return events.mediaResolver(action.media, {
								...ctx,
								progress: (fraction) => respond({ progress: fraction })
							});
					}
				};
				return void perform()
					.then(
						(value) => respond({ value }),
						(error) => respond({ error: String(error) })
					)
					.finally(release);
			}
			case 'intent.openLink':
			case 'intent.openExternalLink':
				return isSafeOpenHref(message.href) ? linkAction(message.href)?.() : undefined;
			case 'intent.openInternalLink':
				return isInternalHref(message.href) ? linkAction(message.href)?.() : undefined;
			case 'intent.openPageLink': {
				const page = message.page;
				if (
					!page ||
					typeof page.id !== 'string' ||
					(page.href && !isInternalHref(page.href) && !isSafeOpenHref(page.href))
				)
					return;
				if (events.onOpenPageLink) return events.onOpenPageLink(page, scope);
				if (!page.href) return events.onOpenPage?.(page.id, { pageId: page.id }, scope);
				return linkAction(page.href)?.();
			}
			case 'intent.copyBlockLink':
				return events.onCopyBlockLink?.(message.blockId, scope);
			case 'intent.openPage':
				return events.onOpenPage?.(message.blockId, message.data, scope);
			case 'intent.token': {
				const before = ++rotation;
				const refresh = async () => {
					const value = await events.onTokenRequest?.(scope);
					if (value && !scope.signal.aborted && before === rotation)
						client.setCredentials(value, scope);
				};
				return void refresh().catch((error) => {
					if (!scope.signal.aborted && before === rotation)
						events.onError?.({ message: String(error) });
				});
			}
			case 'intent.reseed':
				events.onReseed?.(scope);
				if (message.reopen && !scope.signal.aborted && wanted) {
					client.open({
						...wanted,
						...(live.theme ? { theme: live.theme } : {}),
						...(live.readonly !== undefined ? { readonly: live.readonly } : {}),
						...(live.insets ? { insets: live.insets } : {}),
						...(live.autoHeight !== undefined ? { autoHeight: live.autoHeight } : {})
					});
				}
				return;
			case 'intent.refused':
				return events.onRefused?.({ code: message.code, reason: message.reason }, scope);
			case 'intent.custom':
				return events.onCustomEvent?.(message.event, message.payload, scope);
			case 'intent.dnd': {
				const dndEvent: DndEvent = {
					phase: message.phase,
					blockIds: message.blockIds,
					...(message.targetBlockId !== undefined ? { targetBlockId: message.targetBlockId } : {}),
					...(message.placement !== undefined ? { placement: message.placement } : {})
				};
				events.onDndEvent?.(dndEvent, scope);
				for (const fn of [...dndListeners]) fn(dndEvent);
				return;
			}
			case 'intent.triggerSearch': {
				const { searchId, trigger, query } = message;
				const answer = (items: readonly TriggerItemSnapshot[]) => {
					if (!scope.signal.aborted && epoch === frameEpoch)
						send({ type: 'host.triggerResults', searchId, items });
				};
				// A search that throws and one that rejects both answer with no items.
				const result = new Promise<readonly TriggerItemSnapshot[]>((resolve) =>
					resolve(events.onTriggerSearch?.(trigger, query, scope) ?? [])
				);
				return void result.then(
					(items) => answer(Array.isArray(items) ? items : []),
					() => answer([])
				);
			}
			default:
		}
	};

	const failRequest = (reqId: number, code: BridgeErrorCode, message: string) => {
		const entry = pending.get(reqId);
		if (!entry) return;
		pending.delete(reqId);
		queue = queue.filter((item) => item.reqId !== reqId);
		clearTimeout(entry.timer);
		const linked = reqJobs.get(reqId);
		if (linked) {
			reqJobs.delete(reqId);
			for (const job of [...linked]) job.abort();
		}
		if (code === 'timeout') send({ type: 'host.cancel', reqId });
		entry.reject(new BridgeError(code, message));
	};

	const dispatch = (cmd: HostCommand, reqId?: number) => {
		if (!hydrated) {
			queue.push({ cmd, reqId });
			return;
		}
		if (!send({ type: 'host.cmd', cmd, reqId }) && reqId !== undefined)
			failRequest(reqId, 'unavailable', 'Injection failed');
	};

	const ask = (name: string, write: (id: number) => void, customTimeoutMs?: number): Promise<Ack> =>
		new Promise((resolve, reject) => {
			const ref = refOf(epoch) ?? undefined;
			if (destroyed) return reject(new BridgeError('destroyed', 'The bridge is destroyed', ref));
			const reqId = nextReqId++;
			const limit = customTimeoutMs === undefined ? timeoutMs : customTimeoutMs;
			const timer =
				limit > 0 && Number.isFinite(limit)
					? setTimeout(
							() => failRequest(reqId, 'timeout', name + ' got no answer in ' + limit + ' ms'),
							limit
						)
					: (undefined as unknown as ReturnType<typeof setTimeout>);
			pending.set(reqId, {
				resolve,
				reject: (error) => reject(new BridgeError(error.code, error.message, ref)),
				timer
			});
			write(reqId);
		});

	const request = <T>(cmd: HostCommand, opts?: { timeoutMs?: number }): Promise<T> =>
		ask(cmd.name, (id) => dispatch(cmd, id), opts?.timeoutMs).then((ack) => ack.result as T);

	const execute = async <T>(
		cmd: HostCommand,
		opts?: { timeoutMs?: number }
	): Promise<CommandReceipt<T>> => {
		const ref = refOf(epoch);
		if (!ref) throw new BridgeError('unavailable', 'No document is open');
		const ack = await ask(cmd.name, (id) => dispatch(cmd, id), opts?.timeoutMs);
		if (typeof ack.committed !== 'boolean' || typeof ack.revision !== 'number')
			throw new BridgeError('command', 'The surface did not report a commit', ref);
		return { ...ref, committed: ack.committed, revision: ack.revision, result: ack.result as T };
	};

	const flush = async (
		{ barrier = 'bridge' }: FlushOptions = {},
		close = false
	): Promise<FlushReceipt> => {
		const ref = refOf(epoch);
		if (
			!ref ||
			!wanted ||
			!ready ||
			!hydrated ||
			!inject ||
			destroyed ||
			(barrier === 'bridge' && !state.collab.localReady)
		)
			throw new BridgeError(
				destroyed ? 'destroyed' : 'unavailable',
				'The document is unavailable',
				ref ?? undefined
			);
		let id: number | undefined;
		try {
			const ack = await ask('flush', (reqId) => {
				id = reqId;
				if (!send({ type: 'host.flush', reqId, barrier, close }))
					failRequest(reqId, 'unavailable', 'Flush injection failed');
			});
			if (epoch !== ref.epoch || !wanted || !inject || destroyed)
				throw new BridgeError('reset', 'The session ended during delivery', ref);
			const doc = ack.result as JsonDoc;
			if (!Array.isArray(doc?.children) || !Number.isSafeInteger(ack.revision))
				throw new BridgeError('command', 'Incomplete flush receipt', ref);
			return { ...ref, status: 'fresh', doc, revision: ack.revision!, barrier };
		} catch (error) {
			if (id !== undefined && epoch === ref.epoch) send({ type: 'host.resume', reqId: id });
			throw error;
		}
	};

	const endSession = () => {
		controller?.abort();
		controller = null;
		rejectAll('reset', 'The session ended');
		wanted = retainedDoc = retainedState = null;
		heldUpdates = [];
		resetViews();
	};

	const detach = () => {
		controller?.abort();
		controller = null;
		rejectAll('unavailable', 'The bridge was detached');
		inject = requestFocus = null;
		ready = hydrated = false;
		departing.clear();
	};

	const exportDoc = ((format: ExportFormat) =>
		request<unknown>({ name: 'export', format }).then((result) =>
			format === 'yjs' ? decodeBase64(String(result)) : result
		)) as BridgeClient['exportDoc'];

	const purge = async (target: StorageTarget | string) => {
		if (wanted || !ready || !inject)
			throw new BridgeError('unavailable', 'Close the document before clearing storage');
		await ask('purge', (reqId) => {
			if (!send({ type: 'host.purge', target, reqId }))
				failRequest(reqId, 'unavailable', 'Injection failed');
		});
	};
	const client: BridgeClient = {
		attach(fn, focusView) {
			inject = fn;
			requestFocus = focusView ?? null;
		},
		detach,
		linkAction,
		get session() {
			return session();
		},
		handleMessage(data) {
			if (destroyed || !inject) return;
			const frame = parseSurfaceEnvelope(data);
			if (!frame || (frame.docKey !== undefined && frame.docKey !== docKeys.get(frame.epoch)))
				return;
			for (const message of frame.msgs) {
				// A page that just loaded stamps its frames 0, whatever session the host is on.
				onSurfaceMessage(message, SESSIONLESS.has(message.type) ? epoch : frame.epoch);
			}
		},
		setEvents(next) {
			events = { ...options, ...next };
		},

		open(init, next) {
			if (destroyed) return;
			const first = wanted === null;
			leave();
			if (next) client.setEvents(next);
			rejectAll('reset', 'The document was replaced');
			heldUpdates = [];
			renew();
			wanted = init;
			retainedDoc = null;
			retainedState = null;
			recovering = false;
			live = {};
			docKeys.set(epoch, init.docKey);
			// Frames of long-gone sessions no longer arrive: keep the last few names.
			for (const old of docKeys.keys()) if (old < epoch - 8) docKeys.delete(old);
			resetViews();
			if (ready) openNow(first ? 'host.init' : 'host.reset');
		},
		close() {
			if (!wanted) return;
			leave();
			send({ type: 'host.close' });
			endSession();
		},
		handleCrash() {
			if (destroyed) return;
			ready = false;
			recovering = wanted !== null;
			rejectAll('crashed', 'The WebView process ended');
			// The rebuilt document is a new session: nothing the dead page sent is mistaken for it.
			if (wanted) {
				renew();
				docKeys.set(epoch, wanted.docKey);
				for (const old of docKeys.keys()) if (old < epoch - 8) docKeys.delete(old);
			}
			resetViews();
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
		execute,
		async beginInsertion(itemId, signal) {
			const ref = session();
			if (!ref || !hydrated) throw new BridgeError('unavailable', 'No document is open');
			if (signal?.aborted) throw new BridgeError('reset', 'Insertion cancelled', ref);
			const anchor = await request<number>({
				name: 'insertion.begin',
				...(itemId !== undefined ? { itemId } : {})
			});
			const pending = new AbortController();
			let done = false;
			const cleanup = () => {
				done = true;
				ref.signal.removeEventListener('abort', cancel);
				signal?.removeEventListener('abort', cancel);
			};
			const cancel = () => {
				if (done) return;
				cleanup();
				if (!ref.signal.aborted) dispatch({ name: 'insertion.cancel', anchor });
				pending.abort();
			};
			if (ref.signal.aborted || signal?.aborted) {
				cancel();
				throw new BridgeError('reset', 'Insertion cancelled', ref);
			}
			ref.signal.addEventListener('abort', cancel);
			signal?.addEventListener('abort', cancel);
			return {
				...ref,
				anchor,
				signal: pending.signal,
				cancel,
				insert: async (block) => {
					if (done || ref.signal.aborted) throw new BridgeError('reset', 'Insertion expired', ref);
					cleanup();
					return execute({ name: 'insertion.commit', anchor, block });
				}
			};
		},
		getDocumentData: () => request({ name: 'document.data' }),
		patchDocumentData: (patch) => execute({ name: 'document.patch', patch }),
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
		setInsets(next) {
			live.insets = next;
			send({ type: 'host.insets', insets: insets()! });
		},
		setChromeInset(value) {
			covered = value;
			send({ type: 'host.insets', insets: insets() ?? {} });
		},
		setAutoHeight(enabled) {
			live.autoHeight = enabled;
			send({ type: 'host.autoHeight', enabled });
		},
		flush: (options) => flush(options),
		flushDoc: async () => (await flush()).doc,
		prepareToClose: (options) => flush(options, true),
		resumeEditing: () => {
			send({ type: 'host.resume' });
		},
		async flushAndDetach(options) {
			const receipt = await flush(options, true);
			if (epoch !== receipt.epoch || !wanted)
				throw new BridgeError('reset', 'Session replaced', receipt);
			await ask('close', (reqId) => {
				if (!send({ type: 'host.close', reqId }))
					failRequest(reqId, 'unavailable', 'Close injection failed');
			});
			if (epoch !== receipt.epoch || !wanted)
				throw new BridgeError('reset', 'Session replaced', receipt);
			endSession();
			detach();
			return receipt;
		},
		applyCrdtUpdate(update) {
			const updates = (update instanceof Uint8Array ? [update] : [...update]).map(encodeBase64);
			if (!updates.length || !wanted) return;
			// Updates that arrive while the page loads wait for the document.
			if (!hydrated || !send({ type: 'crdt.apply', updates })) heldUpdates.push(...updates);
		},
		clearDocument: purge,
		clearNamespace: purge,
		retrySync: () => {
			send({ type: 'collab.retry' });
		},
		setCredentials(credentials, ref) {
			const config = wanted?.collab;
			if (
				!wanted ||
				config?.mode !== 'webview' ||
				!config.url ||
				!credentials.url ||
				(ref && (ref.docKey !== wanted.docKey || ref.epoch !== epoch))
			)
				return;
			rotation++;
			wanted = {
				...wanted,
				collab: {
					...config,
					storageUrl: config.storageUrl ?? config.url,
					url: credentials.url,
					token: credentials.token,
					expiresAt: credentials.expiresAt
				}
			};
			send({ type: 'collab.setCredentials', credentials });
		},
		setToken(token) {
			rotation++;
			if (wanted?.collab?.mode === 'webview') {
				const { token: _old, expiresAt: _expiresAt, ...rest } = wanted.collab;
				wanted = { ...wanted, collab: { ...rest, ...(token !== null ? { token } : {}) } };
			}
			send({ type: 'collab.setToken', token });
		},
		setUser(user) {
			if (wanted)
				wanted = {
					...wanted,
					user,
					...(wanted.collab ? { collab: { ...wanted.collab, user } } : {})
				};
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
			detach();
			wanted = retainedDoc = retainedState = null;
			stateListeners.clear();
			layoutListeners.clear();
			dndListeners.clear();
		}
	};
	return client;
};
