import { editorVersion } from './version.js';
import type { InsertAnchor } from './edits.js';
/**
 * The surface's runtime: one page, one bridge, one document session at a time.
 *
 * `host.init` builds a session (editor, view, controllers); `host.reset` tears
 * it down and builds the next in the same page, so switching documents never
 * reloads the WebView. Everything else is a message routed to the live session.
 */
import {
	attachBlockDnd,
	createEditor,
	createView,
	scrollCaretIntoView,
	type AtomDef,
	type BlockDef,
	type BlockMenuItem,
	type MediaResolver,
	type MediaRequest,
	type EmbedProvider,
	type MentionPluginOptions,
	type PageLinkPluginOptions,
	type EquationPluginOptions,
	type DocBackend,
	type Editor,
	type MarkDef,
	type Plugin,
	type SlashItem,
	type ViewHandle
} from 'edytor/core';
import {
	createSliceDiffer,
	isInternalHref,
	PROTOCOL_VERSION,
	type DndPhase,
	type FlushBarrier,
	type DndPlacement,
	type HostToSurfaceMessage,
	type SurfaceInit,
	type SurfaceLayoutSnapshot,
	type SurfaceMode,
	type StorageTarget,
	type SurfaceStateSnapshot,
	type SurfaceToHostMessage,
	type ViewportInsets
} from '@edytor/react-native/protocol';
import { nativeActions, CommandResult } from './native.js';
import { surfaceLabels, type Labels } from './locale.js';
import { createSurfaceBridge } from './bridge.js';
import { CommandError, runCommand } from './commands.js';
import {
	buildPlugins,
	createControllers,
	createTriggerSearch,
	type CollabPort,
	type ReviewPort,
	type SessionControllers
} from './controllers.js';
import { createThemeApplier } from './theme.js';

/** A CRDT-backed session's extra parts (`surface/collab.ts`, the `full` surface only). */
export type CollabSession = {
	readonly backend: DocBackend;
	readonly plugins: readonly Plugin[];
	readonly port: CollabPort;
	/** Called once the editor and its view exist. */
	attach(
		editor: Editor,
		host: HTMLElement,
		contentOf: (id: string) => HTMLElement | undefined
	): void;
	review(): ReviewPort | null;
	/** `true` when the message was this session's (`crdt.apply`, `collab.*`). */
	onMessage(message: HostToSurfaceMessage): boolean;
	setReadonly(readonly: boolean): void;
	/** The full CRDT state, base64. */
	encodeState(): string;
	/** Wait for the selected persistence barrier, or reject if not provided. */
	waitFor?(barrier: Exclude<FlushBarrier, 'bridge'>, signal: AbortSignal): Promise<void>;
	destroy(): void | Promise<void>;
};

export type CollabFactory = {
	clear?: (target: StorageTarget | string, blocked: () => void) => Promise<void>;
	(
		init: SurfaceInit,
		bridge: ReturnType<typeof createSurfaceBridge>,
		hooks: { reseed(): void }
	): CollabSession | null;
};

/** Live session hooks given to custom surface extensions (`bootSurface({ extend })`). */
export type SurfaceExtensionContext = {
	readonly editor: Editor;
	readonly view: ViewHandle;
	readonly signal: AbortSignal;
	readonly init: SurfaceInit;
	/** Emit a custom event to React Native (`onCustomEvent` on `<EdytorView>` / `BridgeClient`). */
	emit(event: string, payload?: unknown): void;
	/**
	 * Register a custom command handler invoked by `bridge.command({ name: 'custom', action, payload })`.
	 * Synchronous edits made before returning (or before the first `await`) are attributed
	 * automatically; async handlers that mutate the document after an `await` must return
	 * `commandResult(value, committed)` for exact commit attribution.
	 */
	onCommand(action: string, handler: (payload: unknown) => unknown): () => void;
};

/**
 * Custom blocks, marks, atoms, plugins, slash items and commands registered in
 * a custom-built WebView surface (full parity with Svelte/React `edytor/core`).
 */
export type MenuContext = Pick<
	SurfaceExtensionContext,
	'editor' | 'view' | 'signal' | 'init' | 'emit'
> & { locale: string; labels: Labels };
export type SurfaceExtension = {
	readonly plugins?: readonly Plugin[];
	readonly blocks?: Readonly<Record<string, BlockDef>>;
	readonly marks?: Readonly<Record<string, MarkDef>>;
	readonly atoms?: Readonly<Record<string, AtomDef>>;
	readonly locale?: string;
	readonly labels?: Labels;
	readonly slashItems?:
		| readonly SlashItem[]
		| ((defaults: readonly SlashItem[], context: MenuContext) => readonly SlashItem[]);
	readonly blockMenu?: (
		defaults: readonly BlockMenuItem[],
		context: MenuContext & { blockId: string }
	) => readonly BlockMenuItem[];
	readonly mention?: Partial<MentionPluginOptions>;
	readonly pageLink?: Partial<PageLinkPluginOptions>;
	readonly equation?: EquationPluginOptions;
	readonly mediaResolver?: MediaResolver;
	readonly onOpenMedia?: (media: MediaRequest) => void;
	readonly embeds?: false | readonly EmbedProvider[];
	/**
	 * Custom commands invoked by `bridge.command({ name: 'custom', action, payload })`.
	 * Async handlers that mutate after an `await` must return `commandResult(value, committed)`.
	 */
	readonly commands?: Readonly<
		Record<string, (payload: unknown, ctx: SurfaceExtensionContext) => unknown>
	>;
	readonly setup?: (ctx: SurfaceExtensionContext) => (() => void) | void;
};

export type BootOptions = {
	readonly mode: SurfaceMode;
	readonly collab?: CollabFactory;
	/** Custom blocks, marks, atoms, Web Components, plugins, slash items and bridge commands. */
	readonly extend?: SurfaceExtension | ((init: SurfaceInit) => SurfaceExtension);
};

type Session = {
	readonly init: SurfaceInit;
	readonly editor: Editor;
	readonly controllers: SessionControllers;
	readonly collab: CollabSession | null;
	onMessage(message: HostToSurfaceMessage): void;
	/** Publish the state and the layout now; `reveal` scrolls the caret clear of the keyboard. */
	publishNow(reveal?: boolean): void;
	setWatchLayout(enabled: boolean): void;
	destroy(): void | Promise<void>;
};

/** The pause after the last change before the document is posted for crash recovery. */
const DEFAULT_RETAIN_DELAY_MS = 300;
/** Maximum delay before posting `surface.doc` during continuous typing. */
const DEFAULT_RETAIN_MAX_WAIT_MS = 1000;

export const bootSurface = (options: BootOptions): void => {
	const wrapper = document.getElementById('edytor-root');
	if (!wrapper) throw new Error('The surface page has no #edytor-root');
	const root = document.documentElement;
	const theme = createThemeApplier(wrapper);
	let session: Session | null = null;
	const closing = new Set<Promise<void>>();
	let insets: ViewportInsets = {};
	let hostWatchingLayout = false;

	const bridge = createSurfaceBridge((message) => onMessage(message));
	const post = (message: SurfaceToHostMessage) => bridge.post(message);

	const createSession = (init: SurfaceInit): Session => {
		const lifecycle = new AbortController();
		let alive = true;
		// Delayed extension callbacks must not acquire the new bridge epoch.
		const post = (message: SurfaceToHostMessage) => {
			if (alive && bridge.epoch === init.epoch) bridge.post(message);
		};
		const ext = typeof options.extend === 'function' ? options.extend(init) : options.extend;
		const locale = init.locale ?? ext?.locale ?? 'en';
		document.documentElement.lang = locale;
		const labels = surfaceLabels(locale, ext?.labels, init.labels);
		const config = { ...init.plugins };
		if (init.native?.comments) config.comments ??= true;
		for (const key of ['mention', 'pageLink'] as const) {
			const flag = config[key];
			const extra = ext?.[key];
			if (extra && flag !== false)
				config[key] = extra.trigger ? { trigger: extra.trigger } : (flag ?? true);
		}
		const search = createTriggerSearch(post);
		const collab =
			options.collab?.(init, bridge, {
				// The host holds the live credentials and owns epoch allocation.
				reseed: () => queueMicrotask(() => post({ type: 'intent.reseed', reopen: true }))
			}) ?? null;
		if (init.collab && !collab) throw new Error('Collaboration needs a full surface');
		const native = nativeActions(post, lifecycle.signal);
		const plugins = buildPlugins(
			config,
			search,
			post,
			[...(collab?.plugins ?? []), ...(ext?.plugins ?? [])],
			{
				...ext,
				...(init.native?.media
					? {
							mediaResolver: (media, ctx) =>
								native.request<string>({ kind: 'resolveMedia', media }, ctx.signal, ctx.progress)
						}
					: {}),
				...(init.native?.openMedia
					? { onOpenMedia: (media) => post({ type: 'intent.openMedia', media }) }
					: {})
			},
			labels
		);
		const editor = createEditor({
			...(collab ? { backend: collab.backend } : { initial: init.doc }),
			plugins,
			...(ext?.blocks ? { blocks: { ...ext.blocks } } : {}),
			...(ext?.marks ? { marks: { ...ext.marks } } : {}),
			...(ext?.atoms ? { atoms: { ...ext.atoms } } : {}),
			placeholder: init.placeholder ?? labels.empty ?? '',
			readonly: init.collab?.mode === 'webview' || !!init.readonly
		});

		const host = document.createElement('div');
		host.setAttribute('spellcheck', 'true');
		host.setAttribute('autocapitalize', 'sentences');
		host.setAttribute('autocorrect', 'on');
		wrapper.replaceChildren(host);
		const view = createView(editor, host);
		const dnd =
			init.plugins?.dnd === false
				? null
				: attachBlockDnd(editor, host, {
						handleOnly: true,
						...(typeof config.dnd === 'object' ? config.dnd : {})
					});
		const onDndEvent = (event: Event) => {
			const detail = (
				event as CustomEvent<{
					phase: DndPhase;
					ids: readonly string[];
					target?: { blockId: string; placement: DndPlacement } | null;
				}>
			).detail;
			if (!detail) return;
			post({
				type: 'intent.dnd',
				phase: detail.phase,
				blockIds: detail.ids,
				...(detail.target
					? { targetBlockId: detail.target.blockId, placement: detail.target.placement }
					: {})
			});
		};
		if (dnd) host.addEventListener('edytor:dnd', onDndEvent);
		collab?.attach(editor, host, view.renderer.contentOf);

		const customHandlers = new Map<
			string,
			(payload: unknown, ctx: SurfaceExtensionContext) => unknown
		>();
		const extCtx: SurfaceExtensionContext = {
			signal: lifecycle.signal,
			editor,
			view,
			init,
			emit: (event, payload) =>
				post({
					type: 'intent.custom',
					event,
					...(payload !== undefined ? { payload } : {})
				}),
			onCommand: (action, handler) => {
				customHandlers.set(action, (payload) => handler(payload));
				return () => {
					customHandlers.delete(action);
				};
			}
		};
		const insertions = new Map<number, InsertAnchor>();
		const cmdCancels = new Map<number, () => void>();
		const controllers = createControllers({
			editor,
			view,
			wrapper,
			plugins: config,
			post,
			native,
			extend: ext ?? {},
			context: { ...extCtx, locale, labels },
			...(init.user ? { user: init.user } : {}),
			review: collab?.review() ?? null,
			collab: collab?.port ?? null
		});

		if (ext?.commands) {
			for (const [action, handler] of Object.entries(ext.commands)) {
				customHandlers.set(action, handler);
			}
		}
		const cleanupExt = ext?.setup?.(extCtx);

		const stateDiffer = createSliceDiffer<SurfaceStateSnapshot>();
		const layoutDiffer = createSliceDiffer<SurfaceLayoutSnapshot>();
		let stateDirty = true;
		let layoutDirty = false;
		let autoHeight = !!init.autoHeight;
		let watchLayout = hostWatchingLayout || autoHeight;
		let readonly = !!init.readonly;
		let closeRequest: number | undefined;
		const setReadonly = () => {
			const locked = readonly || closeRequest !== undefined;
			if (collab) collab.setReadonly(locked);
			else editor.readonly = locked;
			controllers.markAccessDirty();
		};
		let lastSelKey = '';
		let lastCaretText: string | null = null;
		let caretNeedsReveal = false;

		const selKeyOf = () => {
			const sel = editor.selection;
			return sel === null
				? 'null'
				: sel.kind === 'blocks'
					? `b:${sel.ids.join(',')}`
					: `r:${sel.anchor.block}:${sel.anchor.offset}:${sel.focus.block}:${sel.focus.offset}`;
		};
		const caretTextOf = () => {
			const sel = editor.selection;
			return sel?.kind === 'range' ? editor.doc.textOf(sel.focus.block) : null;
		};

		const publishLayout = (reveal: boolean) => {
			const doReveal =
				reveal && controllers.focused && !root.classList.contains('edytor-auto-height');
			if (!watchLayout && !doReveal) return;
			if (doReveal) scrollCaretIntoView(host);
			if (!watchLayout) return;
			const patch = layoutDiffer.diff(controllers.layout());
			if (patch) post({ type: 'surface.layout', patch });
		};

		const publish = (reveal = false) => {
			if (!alive) return;
			const didState = stateDirty;
			const didLayout = layoutDirty;
			stateDirty = false;
			layoutDirty = false;
			if (didState) {
				const patch = controllers.dirtyPatch(stateDiffer);
				if (patch) post({ type: 'surface.state', patch });
			}
			// Reveal only when the local caret moved or its own block's text/structure was edited —
			// never on checkbox/toggle/data patches, remote peer edits, or passive scrolling.
			const selKey = selKeyOf();
			const caretText = caretTextOf();
			const selMoved = selKey !== lastSelKey && editor.selection?.kind === 'range';
			lastSelKey = selKey;
			lastCaretText = caretText;
			const shouldReveal = reveal || selMoved || caretNeedsReveal;
			caretNeedsReveal = false;
			if (shouldReveal || (didLayout && watchLayout)) {
				publishLayout(shouldReveal);
			}
		};

		const offFlush = bridge.beforeFlush(() => {
			if (stateDirty || layoutDirty) publish();
		});
		const publishNow = (reveal?: boolean) => publish(reveal);
		const markStateDirty = () => {
			if (!alive) return;
			stateDirty = true;
			bridge.schedule();
		};
		const markLayoutDirty = () => {
			if (!alive || !watchLayout) return;
			layoutDirty = true;
			bridge.schedule();
		};
		const offControllers = controllers.subscribe(markStateDirty);

		// Mode A with active IndexedDB already persists locally in the WebView.
		// If IndexedDB is unavailable (`persistenceState === 'disabled'`), retain the CRDT state.
		const modeAOffline =
			init.collab?.mode === 'webview' && collab?.port.state().persistenceState !== 'disabled';
		const shouldRetain = init.retainDoc !== undefined ? init.retainDoc : !modeAOffline;
		const retainDelay =
			typeof init.retainDelayMs === 'number' && init.retainDelayMs >= 0
				? init.retainDelayMs
				: DEFAULT_RETAIN_DELAY_MS;
		const retainMaxWait =
			typeof init.retainMaxWaitMs === 'number' && init.retainMaxWaitMs >= retainDelay
				? init.retainMaxWaitMs
				: Math.max(retainDelay, DEFAULT_RETAIN_MAX_WAIT_MS);
		let retainTimer: ReturnType<typeof setTimeout> | undefined;
		let retainMaxTimer: ReturnType<typeof setTimeout> | undefined;
		let retainPending = false;
		const clearRetainTimers = () => {
			if (retainTimer !== undefined) {
				clearTimeout(retainTimer);
				retainTimer = undefined;
			}
			if (retainMaxTimer !== undefined) {
				clearTimeout(retainMaxTimer);
				retainMaxTimer = undefined;
			}
		};
		const retain = () => {
			clearRetainTimers();
			if (!alive || !retainPending) return null;
			retainPending = false;
			const doc = editor.doc.toJSON();
			post({
				type: 'surface.doc',
				doc,
				...(collab ? { state: collab.encodeState() } : {})
			});
			return doc;
		};
		const offChange = editor.onChange((change) => {
			if (!change.local) {
				// Absorb remote offset shifts so a peer's edit never yanks the local viewport.
				lastSelKey = selKeyOf();
				lastCaretText = caretTextOf();
			} else if (editor.selection?.kind === 'range') {
				const focusBlock = editor.selection.focus.block;
				const nextText = editor.doc.textOf(focusBlock);
				if (
					(change.dirty.has(focusBlock) && nextText !== lastCaretText) ||
					change.orderChanged.size > 0
				) {
					caretNeedsReveal = true;
				}
			}
			if (!shouldRetain) return;
			retainPending = true;
			if (retainTimer !== undefined) clearTimeout(retainTimer);
			retainTimer = setTimeout(retain, retainDelay);
			if (retainMaxTimer === undefined) retainMaxTimer = setTimeout(retain, retainMaxWait);
		});

		const isInnerControl = (target: EventTarget | null) =>
			target instanceof Element &&
			target !== host &&
			!!target.closest('input,button,select,textarea,[data-edytor-control]');
		// Pre-focus with preventScroll on touch taps (registered after createView so
		// view.ts already flagged pointerFocusing) to stop WebKit from scrolling a
		// visible caret on tap-focus.
		let touchFocus = false;
		const onTouchPointerDown = (event: PointerEvent) => {
			touchFocus = event.pointerType === 'touch';
		};
		const onTouchMouseDown = (event: MouseEvent) => {
			if (
				!touchFocus ||
				editor.readonly ||
				event.defaultPrevented ||
				host.contains(document.activeElement) ||
				isInnerControl(event.target)
			)
				return;
			if ((event.target as Element | null)?.closest('[contenteditable]') !== host) return;
			document.getSelection()?.removeAllRanges();
			host.focus({ preventScroll: true });
		};
		const onFocusIn = (event: FocusEvent) => {
			if (!isInnerControl(event.target)) controllers.setFocused(true);
		};
		const onFocusOut = (event: FocusEvent) => {
			if (
				!host.contains(event.relatedTarget as Node | null) ||
				isInnerControl(event.relatedTarget)
			) {
				controllers.setFocused(false);
			}
		};
		const onSelectionChange = () => {
			controllers.markSelectionDirty();
			markStateDirty();
		};
		const onScroll = () => markLayoutDirty();
		const finishInput = () => {
			// Blur takes the editor's normal IME commit path, including a live preview.
			if (host.hasAttribute('data-edytor-composing')) host.blur();
			if (host.hasAttribute('data-edytor-composing'))
				throw new Error('Composition is still active');
		};
		const onHidden = () => {
			if (document.visibilityState === 'hidden') {
				retain();
				bridge.flush();
			}
		};
		const onPageHide = () => {
			retain();
			bridge.flush();
		};
		/** A link is opened by the host, never by the page. */
		const onClick = (event: MouseEvent) => {
			const link = (event.target as Element | null)?.closest?.('a[href]');
			if (event.defaultPrevented || !link || !wrapper.contains(link)) return;
			const href = link.getAttribute('href') ?? '';
			const island = !(link as HTMLElement).isContentEditable;
			if (!href || !(editor.readonly || island)) return;
			event.preventDefault();
			if (!href.startsWith('#'))
				post({
					type: isInternalHref(href) ? 'intent.openInternalLink' : 'intent.openExternalLink',
					href
				});
		};
		host.addEventListener('pointerdown', onTouchPointerDown);
		host.addEventListener('mousedown', onTouchMouseDown);
		host.addEventListener('focusin', onFocusIn);
		host.addEventListener('focusout', onFocusOut);
		document.addEventListener('selectionchange', onSelectionChange);
		window.addEventListener('scroll', onScroll, { passive: true });
		window.addEventListener('resize', onScroll);
		document.addEventListener('visibilitychange', onHidden);
		window.addEventListener('pagehide', onPageHide);
		wrapper.addEventListener('click', onClick);
		const resize = new ResizeObserver(markLayoutDirty);
		resize.observe(wrapper);

		const barriers = new Map<number, AbortController>();
		const flushDoc = async (message: Extract<HostToSurfaceMessage, { type: 'host.flush' }>) => {
			const { reqId, barrier = 'bridge', close } = message;
			const controller = new AbortController();
			if (reqId !== undefined) barriers.set(reqId, controller);
			try {
				finishInput();
				if (controllers.store?.status.pendingWrites) {
					await controllers.store.drain();
					if (!alive || controller.signal.aborted) return;
					finishInput();
				}
				if (close && reqId !== undefined) {
					if (closeRequest !== undefined) throw new Error('Already closing');
					closeRequest = reqId;
					setReadonly();
				}
				if (barrier !== 'bridge') {
					if (!collab?.waitFor || reqId === undefined)
						throw new Error('Persistence barrier unavailable');
					// The receipt and the completed write must cover the same revision.
					let revision;
					do {
						revision = editor.doc.version;
						await collab.waitFor(barrier, controller.signal);
						if (!alive || controller.signal.aborted) return;
						finishInput();
					} while (revision !== editor.doc.version);
				}
				clearRetainTimers();
				const shouldDeliver = alive && retainPending;
				retainPending = false;
				const doc = editor.doc.toJSON();
				const crdtState = shouldDeliver && collab ? collab.encodeState() : undefined;
				if (reqId !== undefined) {
					post({
						type: 'surface.ack',
						reqId,
						ok: true,
						result: doc,
						revision: editor.doc.version,
						...(shouldDeliver ? { retain: true } : {}),
						...(crdtState !== undefined ? { state: crdtState } : {})
					});
				} else if (shouldDeliver) {
					post({
						type: 'surface.doc',
						doc,
						...(crdtState !== undefined ? { state: crdtState } : {})
					});
				}
				bridge.flush();
			} catch (error) {
				if (reqId !== undefined)
					post({ type: 'surface.ack', reqId, ok: false, error: String(error) });
			} finally {
				if (reqId !== undefined) barriers.delete(reqId);
			}
		};

		return {
			init,
			editor,
			controllers,
			collab,
			publishNow,
			setWatchLayout(enabled) {
				const next = enabled || autoHeight;
				if (watchLayout === next) return;
				watchLayout = next;
				if (watchLayout) {
					layoutDirty = true;
					publish();
					bridge.flush();
				}
			},
			onMessage(message) {
				if (message.type === 'host.comments') return controllers.store?.receive(message.message);
				if (message.type === 'host.result') return native.receive(message);
				if (collab?.onMessage(message)) return;
				switch (message.type) {
					case 'host.flush':
						return void flushDoc(message);
					case 'host.resume':
						if (message.reqId !== undefined) barriers.get(message.reqId)?.abort();
						if (message.reqId === undefined || message.reqId === closeRequest) {
							closeRequest = undefined;
							setReadonly();
						}
						return;
					case 'host.readonly':
						readonly = message.readonly;
						return setReadonly();
					case 'host.autoHeight':
						autoHeight = message.enabled;
						root.classList.toggle('edytor-auto-height', autoHeight);
						this.setWatchLayout(hostWatchingLayout);
						return;
					case 'host.triggerResults':
						return search.resolve(message.searchId, message.items);
					case 'host.cancel':
						cmdCancels.get(message.reqId)?.();
						return;
					case 'host.cmd': {
						const revision = editor.doc.version;
						let committed = false;
						const cmdAbort = message.reqId !== undefined ? new AbortController() : undefined;
						const abortCmd = cmdAbort ? () => cmdAbort.abort() : undefined;
						const cleanupCmd = () => {
							if (message.reqId !== undefined) cmdCancels.delete(message.reqId);
							if (abortCmd) lifecycle.signal.removeEventListener('abort', abortCmd);
						};
						if (cmdAbort && abortCmd && message.reqId !== undefined) {
							cmdCancels.set(message.reqId, () => {
								cleanupCmd();
								cmdAbort.abort();
							});
							lifecycle.signal.addEventListener('abort', abortCmd, { once: true });
						}
						const reply = (value?: unknown, error?: string) => {
							cleanupCmd();
							const result = value instanceof CommandResult ? value.result : value;
							if (error !== undefined) committed = false;
							else if (value instanceof CommandResult) committed = value.committed;
							if (!alive || cmdAbort?.signal.aborted) return;
							publish();
							if (message.reqId !== undefined)
								post({
									type: 'surface.ack',
									reqId: message.reqId,
									ok: error === undefined,
									revision: editor.doc.version,
									committed,
									...(error === undefined ? { result } : { error })
								});
							else if (error !== undefined) post({ type: 'surface.error', message: error });
						};
						const reject = (error: unknown) =>
							reply(undefined, error instanceof Error ? error.message : String(error));
						try {
							const result = runCommand(message.cmd, {
								insertions,
								requestId: message.reqId,
								signal: cmdAbort?.signal,
								editor,
								view,
								controllers,
								runCustom: (action, payload) => {
									const handler = customHandlers.get(action);
									if (!handler) throw new CommandError(`Unknown custom command "${action}"`);
									return handler(payload, {
										...extCtx,
										signal: cmdAbort?.signal ?? lifecycle.signal
									});
								}
							});
							// Synchronous edits are attributed directly; async handlers that mutate after an
							// await return commandResult(value, committed) so concurrent input cannot corrupt acks.
							committed = revision !== editor.doc.version;
							if (result instanceof Promise) void result.then((value) => reply(value), reject);
							else reply(result);
						} catch (thrown) {
							cleanupCmd();
							if (message.reqId !== undefined || !(thrown instanceof CommandError)) reject(thrown);
						}
						return;
					}
					default:
						return;
				}
			},
			destroy() {
				// Complete native input while the session and its change listeners still exist.
				if (host.hasAttribute('data-edytor-composing')) host.blur();
				// What the host has not seen of this document leaves under its own session number.
				if (stateDirty || layoutDirty) publish();
				retain();
				alive = false;
				lifecycle.abort();
				for (const controller of barriers.values()) controller.abort();
				if (typeof cleanupExt === 'function') cleanupExt();
				customHandlers.clear();
				cmdCancels.clear();
				offFlush();
				offControllers();
				offChange();
				resize.disconnect();
				host.removeEventListener('pointerdown', onTouchPointerDown);
				host.removeEventListener('mousedown', onTouchMouseDown);
				host.removeEventListener('focusin', onFocusIn);
				host.removeEventListener('focusout', onFocusOut);
				document.removeEventListener('selectionchange', onSelectionChange);
				window.removeEventListener('scroll', onScroll);
				window.removeEventListener('resize', onScroll);
				document.removeEventListener('visibilitychange', onHidden);
				window.removeEventListener('pagehide', onPageHide);
				wrapper.removeEventListener('click', onClick);
				if (dnd) {
					host.removeEventListener('edytor:dnd', onDndEvent);
					dnd.destroy();
				}
				search.destroy();
				controllers.destroy();
				view.destroy();
				const closed = collab?.destroy();
				if (closed) {
					closing.add(closed);
					void closed.then(
						() => closing.delete(closed),
						() => closing.delete(closed)
					);
				}
				editor.destroy();
				if (collab) collab.backend.destroy();
				host.remove();
				return closed;
			}
		};
	};

	const rebuild = (init: SurfaceInit) => {
		const started = performance.now();
		session?.destroy();
		session = null;
		bridge.flush();
		bridge.setEpoch(init.epoch, init.docKey);
		hostWatchingLayout = !!init.watchLayout;

		theme.apply(init.theme);
		theme.insets((insets = init.insets ?? insets));
		root.classList.toggle('edytor-auto-height', !!init.autoHeight);
		window.scrollTo(0, 0);

		const next = (session = createSession(init));
		post({
			type: 'surface.hydrated',
			docKey: init.docKey,
			ms: Math.round((performance.now() - started) * 100) / 100,
			blocks: next.editor.doc.order().length
		});
		next.publishNow();
		bridge.flush();
		if (init.autoFocus && !init.readonly)
			next.onMessage({ type: 'host.cmd', cmd: { name: 'focus' } });
	};

	const onMessage = (message: HostToSurfaceMessage) => {
		switch (message.type) {
			case 'host.init':
			case 'host.reset': {
				const { type: _type, ...init } = message;
				return rebuild(init);
			}
			case 'host.theme':
				return theme.apply(message.theme);
			case 'host.insets': {
				const grew = (message.insets.keyboard ?? 0) > (insets.keyboard ?? 0);
				theme.insets((insets = message.insets));
				// Reveal only when the bottom inset actually grew (keyboard/sheet rose over the caret).
				return session?.publishNow(grew);
			}
			case 'host.watchLayout':
				hostWatchingLayout = message.enabled;
				return session?.setWatchLayout(message.enabled);
			case 'host.purge': {
				const { target, reqId } = message;
				const epoch = bridge.epoch;
				const purge = async () => {
					if (session || !options.collab?.clear)
						throw new Error('Close the document on a full surface before clearing storage');
					await Promise.all(closing);
					if (bridge.epoch !== epoch) return;
					await options.collab.clear(target, () =>
						post({ type: 'surface.error', message: 'Storage deletion blocked' })
					);
				};
				const done = (ok: boolean, error?: unknown) => {
					if (bridge.epoch === epoch)
						post({ type: 'surface.ack', ok, reqId, error: ok ? undefined : String(error) });
				};
				return void purge().then(
					() => done(true),
					(error) => done(false, error)
				);
			}
			case 'host.close': {
				const { reqId } = message;
				const epoch = bridge.epoch;
				const closed = session?.destroy();
				session = null;
				bridge.flush();
				if (reqId !== undefined) {
					const ack = (ok: boolean, error?: unknown) => {
						if (bridge.epoch === epoch)
							post({ type: 'surface.ack', ok, reqId, error: ok ? undefined : String(error) });
					};
					void Promise.resolve(closed).then(
						() => ack(true),
						(error) => ack(false, error)
					);
				}
				return;
			}
			case 'host.flush':
			case 'host.cmd':
				if (!session) {
					if (message.reqId !== undefined)
						post({
							type: 'surface.ack',
							reqId: message.reqId,
							ok: false,
							error: 'No document is open'
						});
					return;
				}
				return session.onMessage(message);
			default:
				return session?.onMessage(message);
		}
	};

	post({
		type: 'surface.ready',
		mode: options.mode,
		protocol: PROTOCOL_VERSION,
		edytor: editorVersion
	});
};
