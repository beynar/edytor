/**
 * `<EdytorViewBase>`: the WebView host taking an explicit `surfaceHtml` string,
 * so `@edytor/react-native/full` and custom-surface apps never pull in the
 * default `SURFACE_CORE_HTML` bundle (~330 KB JS / ~660 KB Hermes bytecode).
 */
import {
	forwardRef,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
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
	type ViewportInsets
} from './protocol.js';
import { isSurfaceUrl, SURFACE_BASE_URL } from './surfaceUrl.js';
import { injectInitTheme, resolveTheme, sameTheme, withSurfaceCsp } from './theme.js';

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
	 * Defaults to `SURFACE_CORE_HTML` on `<EdytorView>`.
	 */
	surfaceHtml?: string;
	/** Set when the WebView is created. "offline" denies network and frames. */
	surfaceCsp?: string;
	commentsStore?: BridgeEvents['commentsStore'];
	onEditBlock?: BridgeEvents['onEditBlock'];
	onLinkPreview?: BridgeEvents['onLinkPreview'];
	onBlockEdited?: BridgeEvents['onBlockEdited'];
	mediaResolver?: BridgeEvents['mediaResolver'];
	onOpenMedia?: BridgeEvents['onOpenMedia'];
	/** A bridge made with `useEdytorBridge()`, to share with the native chrome. */
	bridge?: BridgeClient;
	/**
	 * The document's name. Changing it opens `initialDoc` (and the other
	 * per-document props) in the same WebView, without reloading it.
	 */
	docKey?: string;
	/** Keep the surface empty until its document, credentials and plugins are ready. */
	ready?: boolean;
	/** The document opened for `docKey`. Read when `docKey` changes. */
	initialDoc?: JsonDoc;
	theme?: EdytorTheme;
	readonly?: boolean;
	placeholder?: string;
	locale?: string;
	labels?: Readonly<Record<string, string>>;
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
	onTriggerSearch?: BridgeEvents['onTriggerSearch'];
	/** A link was tapped, or the page tried to navigate. Nothing opens unless you open it. */
	onOpenLink?: BridgeEvents['onOpenLink'];
	onOpenInternalLink?: BridgeEvents['onOpenInternalLink'];
	onOpenExternalLink?: BridgeEvents['onOpenExternalLink'];
	onOpenPageLink?: BridgeEvents['onOpenPageLink'];
	onCopyBlockLink?: BridgeEvents['onCopyBlockLink'];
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

export type EdytorViewBaseProps = Omit<EdytorViewProps, 'surfaceHtml'> & {
	readonly surfaceHtml: string;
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
	request<T = unknown>(cmd: HostCommand, options?: { timeoutMs?: number }): Promise<T>;
	getState(): SurfaceStateSnapshot;
	/** Mode B: apply the peers' updates. */
	applyCrdtUpdate(update: Uint8Array | readonly Uint8Array[]): void;
	/** Mode A: the room's token. */
	setToken(token: string | null): void;
	setCredentials: BridgeClient['setCredentials'];
	flush: BridgeClient['flush'];
	flushDoc: BridgeClient['flushDoc'];
	prepareToClose: BridgeClient['prepareToClose'];
	resumeEditing: BridgeClient['resumeEditing'];
	flushAndDetach: BridgeClient['flushAndDetach'];
	execute: BridgeClient['execute'];
	getDocumentData: BridgeClient['getDocumentData'];
	patchDocumentData: BridgeClient['patchDocumentData'];
	/** Reload the page and rebuild the document from the last posted one. */
	reload(): void;
};

export const EdytorViewBase = forwardRef<EdytorViewRef, EdytorViewBaseProps>(
	function EdytorViewBase(props, ref) {
		const {
			surfaceHtml: rawHtml,
			docKey = 'default',
			baseUrl = SURFACE_BASE_URL,
			autoHeight = false,
			minHeight = 0
		} = props;

		const ownedRef = useRef<BridgeClient | null>(null);
		if (!props.bridge && !ownedRef.current) ownedRef.current = createBridgeClient();
		const bridge = props.bridge ?? ownedRef.current!;

		const propsRef = useRef(props);
		propsRef.current = props;
		const webRef = useRef<WebView>(null);
		const [generation, setGeneration] = useState(0);

		const lastRawTheme = useRef<EdytorTheme | undefined>(undefined);
		const resolvedThemeRef = useRef<ReturnType<typeof resolveTheme> | null>(null);
		if (!resolvedThemeRef.current || !sameTheme(lastRawTheme.current, props.theme)) {
			lastRawTheme.current = props.theme;
			resolvedThemeRef.current = resolveTheme(props.theme);
		}
		const theme = resolvedThemeRef.current;

		const source = useMemo(
			() => ({
				html: injectInitTheme(withSurfaceCsp(rawHtml, props.surfaceCsp), resolvedThemeRef.current!),
				baseUrl
			}),
			[rawHtml, baseUrl, props.surfaceCsp]
		);

		useLayoutEffect(() => {
			const client = bridge;
			client.attach(
				(script) => {
					if (!webRef.current) throw new Error('WebView is detached');
					webRef.current.injectJavaScript(script);
				},
				() => webRef.current?.requestFocus()
			);
			const off = client.subscribe(() => propsRef.current.onStateChange?.(client.getState()));
			return () => {
				off();
				client.detach();
				client.setEvents({});
			};
		}, [bridge]);

		const ready = props.ready ?? true;
		useLayoutEffect(() => {
			if (!ready) return bridge.close();
			const p = propsRef.current;
			const init: DocumentInit = {
				docKey,
				theme: resolvedThemeRef.current!,
				readonly: !!p.readonly,
				autoHeight: !!p.autoHeight,
				...(p.initialDoc ? { doc: p.initialDoc } : {}),
				...(p.locale ? { locale: p.locale } : {}),
				...(p.labels ? { labels: p.labels } : {}),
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
			bridge.open(init, p);
		}, [bridge, docKey, ready]);

		useLayoutEffect(() => {
			bridge.setEvents(props);
		});

		const mounted = useRef(false);
		useEffect(() => {
			if (mounted.current) bridge.setAutoHeight(autoHeight);
		}, [bridge, autoHeight]);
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
			if (mounted.current) bridge.setInsets(stableInsets ?? {});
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
				if (next !== 'active' && bridge.hydrated)
					void bridge
						.flush()
						.catch((error: Error) => propsRef.current.onError?.({ message: error.message }));
			});
			return () => {
				sub?.remove();
				mounted.current = false;
			};
		}, [bridge]);

		const recover = () => {
			bridge.handleCrash();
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
				request: (cmd, opts) => bridge.request(cmd, opts),
				getState: () => bridge.getState(),
				applyCrdtUpdate: (update) => bridge.applyCrdtUpdate(update),
				setToken: (token) => bridge.setToken(token),
				setCredentials: bridge.setCredentials,
				flush: bridge.flush,
				flushDoc: bridge.flushDoc,
				prepareToClose: bridge.prepareToClose,
				flushAndDetach: bridge.flushAndDetach,
				resumeEditing: bridge.resumeEditing,
				execute: bridge.execute,
				getDocumentData: bridge.getDocumentData,
				patchDocumentData: bridge.patchDocumentData,
				reload: recover
			}),
			[bridge]
		);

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
					if (request.isTopFrame === false) return /^(https:\/\/|about:blank$)/i.test(request.url);
					if (bridge.session && isSafeOpenHref(request.url))
						(propsRef.current.onOpenExternalLink ?? propsRef.current.onOpenLink)?.(
							request.url,
							bridge.session
						);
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
