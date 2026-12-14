/**
 * The surface's runtime: one page, one bridge, one document session at a time.
 *
 * `host.init` builds a session (editor, view, controllers); `host.reset` tears
 * it down and builds the next in the same page, so switching documents never
 * reloads the WebView. Everything else is a message routed to the live session.
 */
import { createEditor, createView, type DocBackend, type Editor, type Plugin } from 'edytor/core';
import {
	createSliceDiffer,
	PROTOCOL_VERSION,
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

export type BootOptions = {
	readonly mode: SurfaceMode;
	readonly collab?: CollabFactory;
};

type Session = {
	readonly init: SurfaceInit;
	readonly editor: Editor;
	readonly controllers: SessionControllers;
	readonly collab: CollabSession | null;
	onMessage(message: HostToSurfaceMessage): void;
	/** Publish the state and the layout now; `reveal` scrolls the caret clear of the keyboard. */
	publishNow(reveal?: boolean): void;
	destroy(): void;
};

/** The pause after the last change before the document is posted for crash recovery. */
const RETAIN_DELAY_MS = 600;
/** The gap kept between the caret and the keyboard's edge. */
const CARET_MARGIN = 12;

export const bootSurface = (options: BootOptions): void => {
	const wrapper = document.getElementById('edytor-root');
	if (!wrapper) throw new Error('The surface page has no #edytor-root');
	const root = document.documentElement;
	const theme = createThemeApplier(wrapper);
	let session: Session | null = null;
	let insets: ViewportInsets = {};

	const bridge = createSurfaceBridge((message) => onMessage(message));
	const post = (message: SurfaceToHostMessage) => bridge.post(message);

	const createSession = (init: SurfaceInit): Session => {
		const search = createTriggerSearch(post);
		const collab =
			options.collab?.(init, bridge, {
				reseed: () => queueMicrotask(() => session?.init === init && rebuild(init))
			}) ?? null;
		const plugins = buildPlugins(init.plugins, search, post, collab?.plugins);
		const editor = createEditor({
			...(collab ? { backend: collab.backend } : { initial: init.doc }),
			plugins,
			...(init.placeholder ? { placeholder: init.placeholder } : {}),
			readonly: !!init.readonly
		});

		const host = document.createElement('div');
		host.setAttribute('spellcheck', 'true');
		host.setAttribute('autocapitalize', 'sentences');
		host.setAttribute('autocorrect', 'on');
		wrapper.replaceChildren(host);
		const view = createView(editor, host);
		collab?.attach(editor, host, view.renderer.contentOf);

		const controllers = createControllers({
			editor,
			view,
			wrapper,
			plugins: init.plugins ?? {},
			...(init.user ? { user: init.user } : {}),
			review: collab?.review() ?? null,
			collab: collab?.port ?? null
		});

		const stateDiffer = createSliceDiffer<SurfaceStateSnapshot>();
		const layoutDiffer = createSliceDiffer<SurfaceLayoutSnapshot>();
		let alive = true;
		let dirty = false;
		let lastCaretKey = '';

		/** Keep the caret above the keyboard and the native chrome docked on it. */
		const revealCaret = (layout: SurfaceLayoutSnapshot) => {
			const caret = layout.caretRect;
			if (!caret || root.classList.contains('edytor-auto-height')) return;
			const top = (insets.top ?? 0) + CARET_MARGIN;
			const bottom = window.innerHeight - (insets.keyboard ?? 0) - CARET_MARGIN;
			if (caret.bottom > bottom) window.scrollBy(0, caret.bottom - bottom);
			else if (caret.top < top) window.scrollBy(0, caret.top - top);
		};

		const publishLayout = (reveal: boolean) => {
			let layout = controllers.layout();
			if (reveal && controllers.snapshot().doc.focused) {
				const before = window.scrollY;
				revealCaret(layout);
				if (window.scrollY !== before) layout = controllers.layout();
			}
			const patch = layoutDiffer.diff(layout);
			if (patch) post({ type: 'surface.layout', patch });
		};

		const publish = (reveal = false) => {
			if (!alive) return;
			dirty = false;
			const state = controllers.snapshot();
			const patch = stateDiffer.diff(state);
			if (patch) post({ type: 'surface.state', patch });
			// The caret is revealed when it moved or the text changed, never while only scrolling.
			const caretKey = `${state.doc.version}|${JSON.stringify(editor.selection)}`;
			publishLayout(reveal || caretKey !== lastCaretKey);
			lastCaretKey = caretKey;
		};

		const offFlush = bridge.beforeFlush(() => {
			if (dirty) publish();
		});
		const publishNow = (reveal?: boolean) => publish(reveal);
		const markDirty = () => {
			if (!alive) return;
			dirty = true;
			bridge.schedule();
		};
		const offControllers = controllers.subscribe(markDirty);

		let retainTimer: ReturnType<typeof setTimeout> | undefined;
		let retainPending = false;
		const retain = () => {
			if (retainTimer !== undefined) clearTimeout(retainTimer);
			retainTimer = undefined;
			if (!alive || !retainPending) return;
			retainPending = false;
			post({
				type: 'surface.doc',
				doc: editor.doc.toJSON(),
				...(collab ? { state: collab.encodeState() } : {})
			});
		};
		const offChange = editor.onChange(() => {
			if (init.retainDoc === false) return;
			retainPending = true;
			if (retainTimer !== undefined) clearTimeout(retainTimer);
			retainTimer = setTimeout(retain, RETAIN_DELAY_MS);
		});

		const onFocusIn = () => controllers.setFocused(true);
		const onFocusOut = () => controllers.setFocused(false);
		const onSelectionChange = () => markDirty();
		const onScroll = () => markDirty();
		const onHidden = () => {
			if (document.visibilityState === 'hidden') retain();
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
		host.addEventListener('focusin', onFocusIn);
		host.addEventListener('focusout', onFocusOut);
		document.addEventListener('selectionchange', onSelectionChange);
		window.addEventListener('scroll', onScroll, { passive: true });
		window.addEventListener('resize', onScroll);
		document.addEventListener('visibilitychange', onHidden);
		wrapper.addEventListener('click', onClick);
		const resize = new ResizeObserver(markDirty);
		resize.observe(wrapper);

		return {
			init,
			editor,
			controllers,
			collab,
			publishNow,
			onMessage(message) {
				if (collab?.onMessage(message)) return;
				switch (message.type) {
					case 'host.readonly':
						if (collab) collab.setReadonly(message.readonly);
						else editor.readonly = message.readonly;
						return markDirty();
					case 'host.triggerResults':
						return search.resolve(message.searchId, message.items);
					case 'host.cmd': {
						let result: unknown;
						let error: string | undefined;
						try {
							result = runCommand(message.cmd, { editor, view, controllers });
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
				if (dirty) publish();
				retain();
				alive = false;
				offFlush();
				offControllers();
				offChange();
				resize.disconnect();
				host.removeEventListener('focusin', onFocusIn);
				host.removeEventListener('focusout', onFocusOut);
				document.removeEventListener('selectionchange', onSelectionChange);
				window.removeEventListener('scroll', onScroll);
				window.removeEventListener('resize', onScroll);
				document.removeEventListener('visibilitychange', onHidden);
				wrapper.removeEventListener('click', onClick);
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
			case 'host.insets':
				theme.insets((insets = message.insets));
				// The caret may now sit under the keyboard: reveal it, and publish where it is.
				return session?.publishNow(true);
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
