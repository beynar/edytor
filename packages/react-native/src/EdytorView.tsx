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
import { Platform, type StyleProp, type ViewStyle } from 'react-native';
import { WebView, type WebViewProps } from 'react-native-webview';
import {
	createBridgeClient,
	type BridgeClient,
	type BridgeEvents,
	type DocumentInit,
	type DocumentRef
} from './bridgeClient.js';
import type {
	CollabInitConfig,
	CollabUser,
	EdytorTheme,
	ExportFormat,
	HostCommand,
	JsonDoc,
	PluginPresetConfig,
	SurfaceMode,
	SurfaceStateSnapshot,
	TriggerItemSnapshot,
	ViewportInsets
} from './protocol.js';
import { isSurfaceUrl, SURFACE_BASE_URL, surfaceHtml } from './surfaces.js';
import { injectInitTheme, resolveTheme } from './theme.js';

export type EdytorViewProps = {
	/** Which surface to load: `core` (local documents) or `full` (CRDT, sync, review). */
	mode?: SurfaceMode;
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
	/** Keep the last posted document to rebuild a crashed page from. Default `true`. */
	retainDoc?: boolean;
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
	/** Reload the page and rebuild the document from the last posted one. */
	reload(): void;
};

export const EdytorView = forwardRef<EdytorViewRef, EdytorViewProps>(
	function EdytorView(props, ref) {
		const {
			mode = 'core',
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

		const theme = useMemo(() => resolveTheme(props.theme), [JSON.stringify(props.theme ?? null)]);
		const themeRef = useRef(theme);
		themeRef.current = theme;

		// The page's HTML carries the theme it first paints with. It is computed once
		// per surface: a later theme goes over the bridge, never through a reload.
		const source = useMemo(
			() => ({ html: injectInitTheme(surfaceHtml(mode), themeRef.current), baseUrl }),
			[mode, baseUrl]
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
				theme: themeRef.current,
				readonly: !!p.readonly,
				autoHeight,
				...(p.initialDoc ? { doc: p.initialDoc } : {}),
				...(p.placeholder ? { placeholder: p.placeholder } : {}),
				...(p.plugins ? { plugins: p.plugins } : {}),
				...(p.collab ? { collab: p.collab } : {}),
				...(p.user ? { user: p.user } : {}),
				...(p.insets ? { insets: p.insets } : {}),
				...(p.autoFocus ? { autoFocus: true } : {}),
				...(p.retainDoc === false ? { retainDoc: false } : {})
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
		const insetsKey = JSON.stringify(props.insets ?? null);
		useEffect(() => {
			if (mounted.current && propsRef.current.insets) bridge.setInsets(propsRef.current.insets);
		}, [bridge, insetsKey]);
		const userKey = JSON.stringify(props.user ?? null);
		useEffect(() => {
			if (mounted.current && propsRef.current.user) bridge.setUser(propsRef.current.user);
		}, [bridge, userKey]);
		useEffect(() => {
			mounted.current = true;
			return () => {
				mounted.current = false;
			};
		}, []);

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
				exportDoc: ((format: ExportFormat) =>
					bridge.exportDoc(format as 'json')) as EdytorViewRef['exportDoc'],
				sendCommand: (cmd) => bridge.command(cmd),
				request: (cmd) => bridge.request(cmd),
				getState: () => bridge.getState(),
				applyCrdtUpdate: (update) => bridge.applyCrdtUpdate(update),
				setToken: (token) => bridge.setToken(token),
				reload: recover
			}),
			[bridge]
		);

		const contentHeight = useSyncExternalStore(
			bridge.subscribeLayout,
			() => (autoHeight ? bridge.getLayout().contentHeight : 0),
			() => 0
		);

		return (
			<WebView
				key={generation}
				ref={webRef}
				testID={props.testID}
				source={source}
				originWhitelist={['*']}
				javaScriptEnabled
				domStorageEnabled
				style={[
					{ backgroundColor: theme.background },
					autoHeight ? { height: Math.max(minHeight, contentHeight) } : { flex: 1, minHeight },
					props.style
				]}
				onMessage={(event) => bridge.handleMessage(event.nativeEvent.data)}
				onShouldStartLoadWithRequest={(request) => {
					// A frame inside the page (an embed) loads on its own; the page itself never leaves.
					if (request.isTopFrame === false || isSurfaceUrl(request.url, baseUrl)) return true;
					propsRef.current.onOpenLink?.(request.url);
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
