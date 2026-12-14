/**
 * `@edytor/react-native`: the Edytor editor in a React Native app.
 *
 * The default entry bundles only the `core` WebView surface (~280 KB / ~103 KB gz).
 * For CRDT collaboration and suggesting mode, import `FullEdytorView` or
 * `SURFACE_FULL_HTML` from `@edytor/react-native/full`.
 * For custom blocks, Web Components, marks, atoms, plugins and custom CSS, build
 * a custom surface with `@edytor/react-native/builder` + `@edytor/react-native/surface`
 * and pass it to `<EdytorView surfaceHtml={...} />`.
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
export {
	SURFACE_BASE_URL,
	SURFACE_CORE_HTML,
	SURFACE_CORE_META,
	surfaceHtml,
	surfaceMeta
} from './surfaces.js';
export { injectInitTheme, resolveTheme, sameTheme, sanitizeCssValue, themeCss } from './theme.js';
export type {
	BlockSpec,
	BridgeRect,
	BridgeSelection,
	CollabInitConfig,
	CollabUser,
	CommentThreadSnapshot,
	CustomSlashItemConfig,
	DndEvent,
	DndPhase,
	DndPlacement,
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
