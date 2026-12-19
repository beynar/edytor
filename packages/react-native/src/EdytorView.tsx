/**
 * `<EdytorView>`: the editor, in a WebView that loads one inlined HTML string.
 *
 * The component owns the WebView and nothing of the document: it opens what its
 * props describe through a `BridgeClient`, forwards what the page posts to it,
 * and rebuilds the page from the last posted document if its process dies.
 */
import {
	forwardRef,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore
} from 'react';
import { AppState, Platform, type StyleProp, type ViewStyle } from 'react-native';
import { WebView, type WebViewProps } from 'react-native-webview';
import {
	createBridgeClient,
	type BridgeClient,
	type BridgeEvents,
	type DocumentInit,
	type DocumentRef
} from './bridgeClient.js';
import {
	isSafeOpenHref,
	type CollabInitConfig,
	type CollabUser,
	type EdytorTheme,
	type ExportFormat,
	type HostCommand,
	type JsonDoc,
	type PluginPresetConfig,
	type SurfaceStateSnapshot,
	type TriggerItemSnapshot,
	type ViewportInsets
} from './protocol.js';
import { isSurfaceUrl, SURFACE_BASE_URL, SURFACE_CORE_HTML } from './surfaces.js';
import { injectInitTheme, resolveTheme, sameTheme } from './theme.js';

const NOOP_SUBSCRIBE = () => () => {};
const ZERO = () => 0;

const sameInsets = (a: ViewportInsets | undefined, b: ViewportInsets | undefined): boolean =>
	a === b ||
	(!!a &&
		!!b &&
		a.top === b.top &&
		a.right === b.right &&
		a.bottom === b.bottom &&
		a.left === b.left &&
		a.keyboard === b.keyboard);

const sameUser = (a: CollabUser | undefined, b: CollabUser | undefined): boolean =>
	a === b || (!!a && !!b && a.id === b.id && a.name === b.name && a.color === b.color);

export type EdytorViewProps = {
	/**
	 * Custom or full surface HTML string (e.g. `SURFACE_FULL_HTML` from
	 * `@edytor/react-native/full`, or built with `buildCustomSurface`).
	 * Defaults to `SURFACE_CORE_HTML`.
	 */
	surfaceHtml?: string;
	/** A bridge made with `useEdytorBridge()`, to share with the native chrome. */
	bridge?: BridgeClient;
	/**
	 * The document's name. Changing it opens `initialDoc` (and the other
	 * per-document props) in the same WebView, without reloading it.
	 */
	docKey?: string;
	/** The document opened for `docKey`. Read when `docKey` changes. */
	initialDoc?: JsonDoc;
	theme?: EdytorTheme;
	readonly?: boolean;
	placeholder?: string;
	/** Read when `docKey` changes. */
	plugins?: PluginPresetConfig;
	/** How a `full` surface syncs. Read when `docKey` changes. */
	collab?: CollabInitConfig;
	user?: CollabUser;
	/** The safe area and what covers the page's bottom, in points. */
	insets?: ViewportInsets;
	/** The view takes its content's height and never scrolls itself. */
	autoHeight?: boolean;
	minHeight?: number;
	autoFocus?: boolean;
	/** Keep the last posted document to rebuild a crashed page from. Default `true` (off in Mode A with IndexedDB). */
	retainDoc?: boolean;
	/** Debounce delay in ms before posting `surface.doc`. Default `300`. */
	retainDelayMs?: number;
	/** Maximum wait in ms before posting `surface.doc` during continuous typing. Default `1000`. */
	retainMaxWaitMs?: number;
	/** Arbitrary JSON-serializable options passed to custom surface extensions (`bootSurface({ extend })`). */
	custom?: Readonly<Record<string, unknown>>;
	/** The page's origin. Default `https://edytor.local/`. */
	baseUrl?: string;
	/** Allow Safari Web Inspector / `chrome://inspect`. Default `__DEV__`. */
	debug?: boolean;
	hideKeyboardAccessoryView?: boolean;
	style?: StyleProp<ViewStyle>;
	/** Extra props for the underlying WebView, applied last. */
	webViewProps?: Partial<WebViewProps>;
	testID?: string;

	onReady?: BridgeEvents['onReady'];
	onHydrated?: BridgeEvents['onHydrated'];
	onDocChange?: BridgeEvents['onDocChange'];
	onStateChange?: (state: SurfaceStateSnapshot) => void;
	/** Mode B: the document's updates. */
	onCrdtUpdate?: BridgeEvents['onCrdtUpdate'];
	/** The items of a trigger menu (`@` mentions, `[[` page links). */
	onTriggerSearch?: (
		trigger: string,
		query: string
	) => readonly TriggerItemSnapshot[] | Promise<readonly TriggerItemSnapshot[]>;
	/** A link was tapped, or the page tried to navigate. Nothing opens unless you open it. */
	onOpenLink?: (href: string) => void;
	onOpenPage?: BridgeEvents['onOpenPage'];
	/** A custom block, Web Component or plugin in the surface emitted `ctx.emit(event, payload)`. */
	onCustomEvent?: BridgeEvents['onCustomEvent'];
	/** Touch long-press block selection & drag-and-drop lifecycle events (for haptics, indicators, etc.). */
	onDndEvent?: BridgeEvents['onDndEvent'];
	/** Mode A: the room refused the token; answer with `ref.setToken(...)`. */
	onTokenRequest?: BridgeEvents['onTokenRequest'];
	onReseed?: BridgeEvents['onReseed'];
	onRefused?: BridgeEvents['onRefused'];
	onError?: BridgeEvents['onError'];
	/** The WebView's process died and the document was rebuilt. */
	onRecovered?: (info: DocumentRef & { blocks: number }) => void;
};

export type EdytorViewRef = {
	readonly bridge: BridgeClient;
	focus(): void;
	blur(): void;
	undo(): void;
	redo(): void;
	toggleMark(mark: string, value?: unknown): void;
	setBlockType(type: string, data?: Record<string, unknown>): void;
	insertText(text: string): void;
	/** Patch any block's `data` object (built-in or custom block). */
	patchBlock(blockId: string, data: Record<string, unknown>): void;
	/** Send a custom command handled by a custom surface extension (`bootSurface({ extend })`). */
	sendCustom(action: string, payload?: unknown): void;
	/** Send a custom command and await its return value. */
	requestCustom<T = unknown>(action: string, payload?: unknown): Promise<T>;
	exportDoc(format: 'json'): Promise<JsonDoc>;
	exportDoc(format: 'html' | 'markdown'): Promise<string>;
	exportDoc(format: 'yjs'): Promise<Uint8Array>;
	/** Run any command. Nothing comes back. */
	sendCommand(cmd: HostCommand): void;
	/** Run any command and wait for what it returns. */
	request<T = unknown>(cmd: HostCommand): Promise<T>;
	getState(): SurfaceStateSnapshot;
	/** Mode B: apply the peers' updates. */
	applyCrdtUpdate(update: Uint8Array | readonly Uint8Array[]): void;
	/** Mode A: the room's token. */
	setToken(token: string | null): void;
	/**
	 * Flush any pending debounced document/CRDT snapshot to the host immediately and
	 * resolve with the latest `JsonDoc` (await before navigating away / in `beforeRemove`).
	 */
	flushDoc(): Promise<JsonDoc | null>;
	/** Reload the page and rebuild the document from the last posted one. */
	reload(): void;
};

export const EdytorView = forwardRef<EdytorViewRef, EdytorViewProps>(
	function EdytorView(props, ref) {
		const {
			surfaceHtml: rawHtml = SURFACE_CORE_HTML,
			docKey = 'default',
			baseUrl = SURFACE_BASE_URL,
			autoHeight = false,
			minHeight = 0
		} = props;

		// A bridge the view made for itself is not destroyed on unmount: strict mode
		// unmounts and remounts with the same ref, and a detached bridge holds no resource.
		const ownedRef = useRef<BridgeClient | null>(null);
		if (!props.bridge && !ownedRef.current) ownedRef.current = createBridgeClient();
		const bridge = props.bridge ?? ownedRef.current!;

		const propsRef = useRef(props);
		propsRef.current = props;
		const webRef = useRef<WebView>(null);
		/** A new key mounts a new WebView: how Android replaces one whose renderer is gone. */
		const [generation, setGeneration] = useState(0);

		// Structural comparison avoids running `JSON.stringify` on megabyte base64 fonts per render.
		const lastRawTheme = useRef<EdytorTheme | undefined>(undefined);
		const resolvedThemeRef = useRef<ReturnType<typeof resolveTheme> | null>(null);
		if (!resolvedThemeRef.current || !sameTheme(lastRawTheme.current, props.theme)) {
			lastRawTheme.current = props.theme;
			resolvedThemeRef.current = resolveTheme(props.theme);
		}
		const theme = resolvedThemeRef.current;

		// The page's HTML carries the theme it first paints with. It is computed once
		// per surface: a later theme goes over the bridge, never through a reload.
		const source = useMemo(
			() => ({ html: injectInitTheme(rawHtml, resolvedThemeRef.current!), baseUrl }),
			[rawHtml, baseUrl]
		);

		useEffect(() => {
			const client = bridge;
			client.setEvents({
				onReady: (info) => propsRef.current.onReady?.(info),
				onHydrated: (info) => {
					propsRef.current.onHydrated?.(info);
					if (info.recovered)
						propsRef.current.onRecovered?.({
							docKey: info.docKey,
							epoch: info.epoch,
							blocks: info.blocks
						});
				},
				onDocChange: (doc, at) => propsRef.current.onDocChange?.(doc, at),
				onCrdtUpdate: (updates, at) => propsRef.current.onCrdtUpdate?.(updates, at),
				onTriggerSearch: (trigger, query) =>
					propsRef.current.onTriggerSearch?.(trigger, query) ?? [],
				onOpenLink: (href) => propsRef.current.onOpenLink?.(href),
				onOpenPage: (blockId, data) => propsRef.current.onOpenPage?.(blockId, data),
				onCustomEvent: (event, payload) => propsRef.current.onCustomEvent?.(event, payload),
				onDndEvent: (event) => propsRef.current.onDndEvent?.(event),
				onTokenRequest: () => propsRef.current.onTokenRequest?.(),
				onReseed: () => propsRef.current.onReseed?.(),
				onRefused: (refusal) => propsRef.current.onRefused?.(refusal),
				onError: (error) => propsRef.current.onError?.(error)
			});
			client.attach(
				(script) => webRef.current?.injectJavaScript(script),
				() => webRef.current?.requestFocus()
			);
			const off = client.subscribe(() => propsRef.current.onStateChange?.(client.getState()));
			return () => {
				void client.flushDoc();
				off();
				client.detach();
				client.setEvents({});
			};
		}, [bridge]);

		// One document per `docKey`: the per-document props are read here, once.
		useEffect(() => {
			const p = propsRef.current;
			const init: DocumentInit = {
				docKey,
				theme: resolvedThemeRef.current!,
				readonly: !!p.readonly,
				autoHeight,
				...(p.initialDoc ? { doc: p.initialDoc } : {}),
				...(p.placeholder ? { placeholder: p.placeholder } : {}),
				...(p.plugins ? { plugins: p.plugins } : {}),
				...(p.collab ? { collab: p.collab } : {}),
				...(p.user ? { user: p.user } : {}),
				...(p.insets ? { insets: p.insets } : {}),
				...(p.autoFocus ? { autoFocus: true } : {}),
				...(p.retainDoc !== undefined ? { retainDoc: p.retainDoc } : {}),
				...(p.retainDelayMs !== undefined ? { retainDelayMs: p.retainDelayMs } : {}),
				...(p.retainMaxWaitMs !== undefined ? { retainMaxWaitMs: p.retainMaxWaitMs } : {}),
				...(p.custom ? { custom: p.custom } : {})
			};
			bridge.open(init);
		}, [bridge, docKey, autoHeight]);

		const mounted = useRef(false);
		useEffect(() => {
			if (mounted.current) bridge.setTheme(theme);
		}, [bridge, theme]);
		const readonly = !!props.readonly;
		useEffect(() => {
			if (mounted.current) bridge.setReadonly(readonly);
		}, [bridge, readonly]);

		const lastInsets = useRef<ViewportInsets | undefined>(props.insets);
		if (!sameInsets(lastInsets.current, props.insets)) lastInsets.current = props.insets;
		const stableInsets = lastInsets.current;
		useEffect(() => {
			if (mounted.current && stableInsets) bridge.setInsets(stableInsets);
		}, [bridge, stableInsets]);

		const lastUser = useRef<CollabUser | undefined>(props.user);
		if (!sameUser(lastUser.current, props.user)) lastUser.current = props.user;
		const stableUser = lastUser.current;
		useEffect(() => {
			if (mounted.current && stableUser) bridge.setUser(stableUser);
		}, [bridge, stableUser]);

		useEffect(() => {
			mounted.current = true;
			const sub = AppState?.addEventListener?.('change', (next) => {
				if (next !== 'active') void bridge.flushDoc();
			});
			return () => {
				sub?.remove();
				mounted.current = false;
			};
		}, [bridge]);

		const recover = () => {
			bridge.handleCrash();
			// iOS keeps the view and reloads it; Android's WebView is gone with its renderer.
			if (Platform.OS === 'ios') webRef.current?.reload();
			else setGeneration((n) => n + 1);
		};

		useImperativeHandle(
			ref,
			(): EdytorViewRef => ({
				bridge,
				focus: () => bridge.focus(),
				blur: () => bridge.command({ name: 'blur' }),
				undo: () => bridge.command({ name: 'undo' }),
				redo: () => bridge.command({ name: 'redo' }),
				toggleMark: (mark, value) =>
					bridge.command({ name: 'toggleMark', mark, ...(value !== undefined ? { value } : {}) }),
				setBlockType: (type, data) =>
					bridge.command({ name: 'setBlockType', type, ...(data ? { data } : {}) }),
				insertText: (text) => bridge.command({ name: 'insertText', text }),
				patchBlock: (blockId, data) => bridge.patchBlock(blockId, data),
				sendCustom: (action, payload) => bridge.sendCustom(action, payload),
				requestCustom: (action, payload) => bridge.requestCustom(action, payload),
				exportDoc: ((format: ExportFormat) =>
					bridge.exportDoc(format as 'json')) as EdytorViewRef['exportDoc'],
				sendCommand: (cmd) => bridge.command(cmd),
				request: (cmd) => bridge.request(cmd),
				getState: () => bridge.getState(),
				applyCrdtUpdate: (update) => bridge.applyCrdtUpdate(update),
				setToken: (token) => bridge.setToken(token),
				flushDoc: () => bridge.flushDoc(),
				reload: recover
			}),
			[bridge]
		);

		// Only subscribe to layout updates when `autoHeight` is active: keeps scroll at 0 bridge msgs/sec.
		const contentHeight = useSyncExternalStore(
			autoHeight ? bridge.subscribeLayout : NOOP_SUBSCRIBE,
			autoHeight ? () => bridge.getLayout().contentHeight : ZERO,
			ZERO
		);

		const originWhitelist = useMemo(
			() =>
				baseUrl.startsWith('http://')
					? ['https://*', 'http://*', 'about:blank']
					: ['https://*', 'about:blank'],
			[baseUrl]
		);

		return (
			<WebView
				key={generation}
				ref={webRef}
				testID={props.testID}
				source={source}
				originWhitelist={originWhitelist}
				javaScriptEnabled
				domStorageEnabled
				style={[
					{ backgroundColor: theme.background },
					autoHeight ? { height: Math.max(minHeight, contentHeight) } : { flex: 1, minHeight },
					props.style
				]}
				onMessage={(event) => bridge.handleMessage(event.nativeEvent.data)}
				onShouldStartLoadWithRequest={(request) => {
					if (isSurfaceUrl(request.url, baseUrl)) return true;
					// Subframes (embeds) may only load https: or about:blank, matching the surface CSP.
					if (request.isTopFrame === false) return /^(https:\/\/|about:blank$)/i.test(request.url);
					if (isSafeOpenHref(request.url)) propsRef.current.onOpenLink?.(request.url);
					return false;
				}}
				onContentProcessDidTerminate={recover}
				onRenderProcessGone={recover}
				keyboardDisplayRequiresUserAction={false}
				hideKeyboardAccessoryView={props.hideKeyboardAccessoryView ?? true}
				automaticallyAdjustContentInsets={false}
				contentInsetAdjustmentBehavior="never"
				scrollEnabled={!autoHeight}
				bounces={false}
				overScrollMode="never"
				setSupportMultipleWindows={false}
				allowsLinkPreview={false}
				dataDetectorTypes="none"
				webviewDebuggingEnabled={props.debug ?? __DEV__}
				{...props.webViewProps}
			/>
		);
	}
);
