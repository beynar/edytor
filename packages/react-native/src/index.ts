/**
 * `@edytor/react-native`: the Edytor editor in a React Native app.
 *
 * The editor itself (the engine, its view and every headless controller) runs in
 * a WebView that loads one inlined HTML string, with no network. What this entry
 * exports is the host's side: the view, its bridge, and hooks over the state the
 * surface reports. The native chrome is `@edytor/react-native/chrome`; the wire
 * format is `@edytor/react-native/protocol`.
 */
export { EdytorView, type EdytorViewProps, type EdytorViewRef } from './EdytorView.js';
export { EdytorPrewarmer, type EdytorPrewarmerProps } from './pool.js';
export {
	BridgeError,
	createBridgeClient,
	type BridgeClient,
	type BridgeClientOptions,
	type BridgeErrorCode,
	type BridgeEvents,
	type DocumentInit,
	type DocumentRef
} from './bridgeClient.js';
export {
	useEdytorBlockMenu,
	useEdytorBridge,
	useEdytorFind,
	useEdytorLayout,
	useEdytorLink,
	useEdytorSlash,
	useEdytorState,
	useEdytorTable,
	useEdytorToolbar,
	useEdytorTrigger
} from './hooks.js';
export { SURFACE_BASE_URL, surfaceHtml, surfaceMeta } from './surfaces.js';
export { injectInitTheme, resolveTheme, sanitizeCssValue, themeCss } from './theme.js';
export type {
	BlockSpec,
	BridgeRect,
	BridgeSelection,
	CollabInitConfig,
	CollabUser,
	CommentThreadSnapshot,
	EdytorTheme,
	ExportFormat,
	HostCommand,
	JsonDoc,
	MenuItemSnapshot,
	PluginPresetConfig,
	ResolvedThemeVars,
	ReviewItemSnapshot,
	RoomAccess,
	SurfaceLayoutSnapshot,
	SurfaceMode,
	SurfaceStateSnapshot,
	ThemeFont,
	ThemeScheme,
	TriggerItemSnapshot,
	ViewportInsets
} from './protocol.js';
