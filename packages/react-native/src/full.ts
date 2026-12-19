/**
 * `@edytor/react-native/full`: the collaborative + review WebView surface.
 *
 * Kept in its own subpath export so local-only apps importing `@edytor/react-native`
 * do not bundle the ~500 KB CRDT/review HTML string into Hermes.
 */
import { createElement, forwardRef } from 'react';
import { EdytorView, type EdytorViewProps, type EdytorViewRef } from './EdytorView.js';
import { SURFACE_FULL_HTML, SURFACE_FULL_META } from './generated/surfaceFullHtml.js';
import { EdytorPrewarmer, type EdytorPrewarmerProps } from './pool.js';

export { SURFACE_FULL_HTML, SURFACE_FULL_META };

/** `<EdytorView>` pre-wired to `SURFACE_FULL_HTML` (CRDT collab + suggesting mode). */
export const FullEdytorView = forwardRef<EdytorViewRef, Omit<EdytorViewProps, 'surfaceHtml'>>(
	function FullEdytorView(props, ref) {
		return createElement(EdytorView, { ...props, ref, surfaceHtml: SURFACE_FULL_HTML });
	}
);

/** `<EdytorPrewarmer>` pre-wired to `SURFACE_FULL_HTML`. */
export const FullEdytorPrewarmer = (props: Omit<EdytorPrewarmerProps, 'surfaceHtml'>) =>
	createElement(EdytorPrewarmer, { ...props, surfaceHtml: SURFACE_FULL_HTML });
