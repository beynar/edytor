/**
 * `@edytor/react-native/view`: surface-agnostic WebView host & prewarmer
 * (`EdytorViewBase`, `EdytorPrewarmerBase`) for custom-surface apps that do not
 * want to bundle either `SURFACE_CORE_HTML` or `SURFACE_FULL_HTML`.
 */
export {
	EdytorViewBase,
	type EdytorViewBaseProps,
	type EdytorViewProps,
	type EdytorViewRef
} from './EdytorViewBase.js';
export {
	EdytorPrewarmerBase,
	type EdytorPrewarmerBaseProps,
	type EdytorPrewarmerProps
} from './PrewarmerBase.js';
export { isSurfaceUrl, SURFACE_BASE_URL } from './surfaceUrl.js';
