/**
 * `@edytor/react-native/full`: the collaborative + review WebView surface.
 *
 * Kept in its own subpath export (bypassing `SURFACE_CORE_HTML`) so Full apps
 * bundle only the single `full` HTML document and never pay for a second ~330 KB
 * `core` HTML string in Hermes.
 */
import { createElement, forwardRef } from 'react';
import { EdytorViewBase, type EdytorViewProps, type EdytorViewRef } from './EdytorViewBase.js';
import { SURFACE_FULL_HTML, SURFACE_FULL_META } from './generated/surfaceFullHtml.js';
import { EdytorPrewarmerBase, type EdytorPrewarmerProps } from './PrewarmerBase.js';

export { SURFACE_FULL_HTML, SURFACE_FULL_META };
export { isSurfaceUrl, SURFACE_BASE_URL } from './surfaceUrl.js';
export type { EdytorViewProps, EdytorViewRef, EdytorPrewarmerProps };
export {
	useEdytorBlockMenu,
	useEdytorBridge,
	useEdytorDocumentData,
	useEdytorFind,
	useEdytorLayout,
	useEdytorLink,
	useEdytorSlash,
	useEdytorState,
	useEdytorTable,
	useEdytorToolbar,
	useEdytorTrigger,
	useEpoch
} from './hooks.js';

/** `<EdytorViewBase>` pre-wired to `SURFACE_FULL_HTML` (CRDT collab + suggesting mode). */
export const FullEdytorView = forwardRef<EdytorViewRef, Omit<EdytorViewProps, 'surfaceHtml'>>(
	function FullEdytorView(props, ref) {
		return createElement(EdytorViewBase, { ...props, ref, surfaceHtml: SURFACE_FULL_HTML });
	}
);

/** `<EdytorPrewarmerBase>` pre-wired to `SURFACE_FULL_HTML`. */
export const FullEdytorPrewarmer = (props: Omit<EdytorPrewarmerProps, 'surfaceHtml'>) =>
	createElement(EdytorPrewarmerBase, { ...props, surfaceHtml: SURFACE_FULL_HTML });
