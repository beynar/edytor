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
	type DocBackend,
	type Editor,
	type MarkDef,
	type Plugin,
	type SlashItem,
	type ViewHandle
} from 'edytor/core';
import {
	createSliceDiffer,
	PROTOCOL_VERSION,
	type DndPhase,
	type DndPlacement,
	type HostToSurfaceMessage,
	type SurfaceInit,
	type SurfaceLayoutSnapshot,
	type SurfaceMode,
	type SurfaceStateSnapshot,
	type SurfaceToHostMessage,
	type ViewportInsets
} from '../src/protocol.js';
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
	destroy(): void;
};

export type CollabFactory = (
	init: SurfaceInit,
	bridge: ReturnType<typeof createSurfaceBridge>,
	hooks: { reseed(): void }
) => CollabSession | null;

/** Live session hooks given to custom surface extensions (`bootSurface({ extend })`). */
export type SurfaceExtensionContext = {
	readonly editor: Editor;
	readonly view: ViewHandle;
	readonly init: SurfaceInit;
	/** Emit a custom event to React Native (`onCustomEvent` on `<EdytorView>` / `BridgeClient`). */
	emit(event: string, payload?: unknown): void;
	/** Register a custom command handler invoked by `bridge.command({ name: 'custom', action, payload })`. */
	onCommand(action: string, handler: (payload: unknown) => unknown): () => void;
};

/**
 * Custom blocks, marks, atoms, plugins, slash items and commands registered in
 * a custom-built WebView surface (full parity with Svelte/React `edytor/core`).
 */
export type SurfaceExtension = {
	readonly plugins?: readonly Plugin[];
	readonly blocks?: Readonly<Record<string, BlockDef>>;
	readonly marks?: Readonly<Record<string, MarkDef>>;
	readonly atoms?: Readonly<Record<string, AtomDef>>;
	readonly slashItems?: readonly SlashItem[];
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
	flushDoc(reqId?: number): void;
	setWatchLayout(enabled: boolean): void;
	destroy(): void;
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
	let insets: ViewportInsets = {};
	let hostWatchingLayout = false;

	const bridge = createSurfaceBridge((message) => onMessage(message));
	const post = (message: SurfaceToHostMessage) => bridge.post(message);

	const createSession = (init: SurfaceInit): Session => {
		const ext = typeof options.extend === 'function' ? options.extend(init) : options.extend;
		const search = createTriggerSearch(post);
		const collab =
			options.collab?.(init, bridge, {
				reseed: () => queueMicrotask(() => session?.init === init && rebuild(init))
			}) ?? null;
		const plugins = buildPlugins(init.plugins, search, post, [
			...(collab?.plugins ?? []),
			...(ext?.plugins ?? [])
		]);
		const editor = createEditor({
			...(collab ? { backend: collab.backend } : { initial: init.doc }),
			plugins,
			...(ext?.blocks ? { blocks: { ...ext.blocks } } : {}),
			...(ext?.marks ? { marks: { ...ext.marks } } : {}),
			...(ext?.atoms ? { atoms: { ...ext.atoms } } : {}),
			...(init.placeholder ? { placeholder: init.placeholder } : {}),
			readonly: !!init.readonly
		});

		const host = document.createElement('div');
		host.setAttribute('spellcheck', 'true');
		host.setAttribute('autocapitalize', 'sentences');
		host.setAttribute('autocorrect', 'on');
		wrapper.replaceChildren(host);
		const view = createView(editor, host);
		const dnd = init.plugins?.dnd === false ? null : attachBlockDnd(editor, host);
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

		const controllers = createControllers({
			editor,
			view,
			wrapper,
			plugins: init.plugins ?? {},
			post,
			...(ext?.slashItems ? { extraSlashItems: ext.slashItems } : {}),
			...(init.user ? { user: init.user } : {}),
			review: collab?.review() ?? null,
			collab: collab?.port ?? null
		});

		const customHandlers = new Map<string, (payload: unknown) => unknown>();
		const extCtx: SurfaceExtensionContext = {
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
				customHandlers.set(action, handler);
				return () => {
					if (customHandlers.get(action) === handler) customHandlers.delete(action);
				};
			}
		};
		if (ext?.commands) {
			for (const [action, handler] of Object.entries(ext.commands)) {
				customHandlers.set(action, (payload) => handler(payload, extCtx));
			}
		}
		const cleanupExt = ext?.setup?.(extCtx);

		const stateDiffer = createSliceDiffer<SurfaceStateSnapshot>();
		const layoutDiffer = createSliceDiffer<SurfaceLayoutSnapshot>();
		let alive = true;
		let stateDirty = true;
		let layoutDirty = false;
		let watchLayout = hostWatchingLayout || !!init.watchLayout || !!init.autoHeight;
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

		// Mode A with offline IndexedDB already persists locally in the WebView.
		const modeAOffline = init.collab?.mode === 'webview' && init.collab.offline !== false;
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
			if (!link || !wrapper.contains(link)) return;
			const href = link.getAttribute('href') ?? '';
			const island = !(link as HTMLElement).isContentEditable;
			if (!href || !(editor.readonly || island)) return;
			event.preventDefault();
			if (!href.startsWith('#'))
				post({ type: 'intent.openLink', href: (link as HTMLAnchorElement).href });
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

		return {
			init,
			editor,
			controllers,
			collab,
			publishNow,
			flushDoc(reqId) {
				const flushed = retain();
				if (reqId !== undefined) {
					post({
						type: 'surface.ack',
						reqId,
						ok: true,
						result: flushed ?? editor.doc.toJSON()
					});
				}
				bridge.flush();
			},
			setWatchLayout(enabled) {
				const next = enabled || !!init.watchLayout || !!init.autoHeight;
				if (watchLayout === next) return;
				watchLayout = next;
				if (watchLayout) {
					layoutDirty = true;
					publish();
					bridge.flush();
				}
			},
			onMessage(message) {
				if (collab?.onMessage(message)) return;
				switch (message.type) {
					case 'host.readonly':
						if (collab) collab.setReadonly(message.readonly);
						else editor.readonly = message.readonly;
						return markStateDirty();
					case 'host.triggerResults':
						return search.resolve(message.searchId, message.items);
					case 'host.cmd': {
						let result: unknown;
						let error: string | undefined;
						try {
							result = runCommand(message.cmd, {
								editor,
								view,
								controllers,
								runCustom: (action, payload) => {
									const handler = customHandlers.get(action);
									if (!handler) throw new CommandError(`Unknown custom command "${action}"`);
									return handler(payload);
								}
							});
						} catch (thrown) {
							error = thrown instanceof Error ? thrown.message : String(thrown);
							if (!(thrown instanceof CommandError) && message.reqId === undefined) throw thrown;
						}
						// The state a command changed reaches the host before its answer does.
						publish();
						if (message.reqId !== undefined)
							post({
								type: 'surface.ack',
								reqId: message.reqId,
								ok: error === undefined,
								...(error === undefined ? (result === undefined ? {} : { result }) : { error })
							});
						return;
					}
					default:
						return;
				}
			},
			destroy() {
				// What the host has not seen of this document leaves under its own session number.
				if (stateDirty || layoutDirty) publish();
				retain();
				alive = false;
				cleanupExt?.();
				customHandlers.clear();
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
				collab?.destroy();
				editor.destroy();
				if (collab) collab.backend.destroy();
				host.remove();
			}
		};
	};

	const rebuild = (init: SurfaceInit) => {
		const started = performance.now();
		session?.destroy();
		session = null;
		bridge.flush();
		bridge.setEpoch(init.epoch);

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
			case 'host.flush':
				if (session) return session.flushDoc(message.reqId);
				if (message.reqId !== undefined)
					post({ type: 'surface.ack', reqId: message.reqId, ok: true, result: null });
				return;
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
		edytor: __EDYTOR_VERSION__
	});
};
