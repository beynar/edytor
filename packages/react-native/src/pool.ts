/**
 * `<EdytorPrewarmer>`: a hidden 1×1 WebView that loads a surface ahead of time.
 *
 * The first WebView of an app pays for starting the web content process and for
 * parsing and compiling the surface's script. Mounting this early moves both
 * costs off the editor's first frame. Set `autoRelease` (default `false`) to
 * unmount the hidden WebView automatically once warm.
 */
import { createElement, useMemo, useRef, useState, type ReactElement } from 'react';
import { View } from 'react-native';
import { WebView } from 'react-native-webview';
import { parseSurfaceEnvelope, type EdytorTheme, type SurfaceMode } from './protocol.js';
import { isSurfaceUrl, SURFACE_BASE_URL, SURFACE_CORE_HTML } from './surfaces.js';
import { injectInitTheme, sameTheme } from './theme.js';

export type EdytorPrewarmerProps = {
	/** Custom or full surface HTML string. Defaults to `SURFACE_CORE_HTML`. */
	surfaceHtml?: string;
	/** The same `baseUrl` the editor will use: the code cache is per origin. */
	baseUrl?: string;
	theme?: EdytorTheme;
	/** Unmount the hidden WebView automatically once `surface.ready` fires, freeing its RAM. */
	autoRelease?: boolean;
	/** The surface loaded and ran. */
	onWarm?: (info: { mode: SurfaceMode; edytor: string }) => void;
};

const HIDDEN = {
	position: 'absolute',
	left: -4,
	top: -4,
	width: 1,
	height: 1,
	opacity: 0,
	overflow: 'hidden'
} as const;

export const EdytorPrewarmer = ({
	surfaceHtml: rawHtml = SURFACE_CORE_HTML,
	baseUrl = SURFACE_BASE_URL,
	theme,
	autoRelease = false,
	onWarm
}: EdytorPrewarmerProps): ReactElement | null => {
	const [released, setReleased] = useState(false);
	const themeRef = useRef<EdytorTheme | undefined>(theme);
	if (!sameTheme(themeRef.current, theme)) themeRef.current = theme;
	const stableTheme = themeRef.current;

	const source = useMemo(
		() => ({ html: injectInitTheme(rawHtml, stableTheme ?? {}), baseUrl }),
		[rawHtml, baseUrl, stableTheme]
	);

	if (released) return null;

	return createElement(
		View,
		{ style: HIDDEN, pointerEvents: 'none', accessible: false, collapsable: false },
		createElement(WebView, {
			source,
			originWhitelist: ['*'],
			javaScriptEnabled: true,
			style: { width: 1, height: 1, backgroundColor: 'transparent' },
			scrollEnabled: false,
			pointerEvents: 'none',
			onShouldStartLoadWithRequest: (request) =>
				request.isTopFrame === false || isSurfaceUrl(request.url, baseUrl),
			onMessage: (event) => {
				for (const message of parseSurfaceEnvelope(event.nativeEvent.data)?.msgs ?? []) {
					if (message.type === 'surface.ready') {
						onWarm?.({ mode: message.mode, edytor: message.edytor });
						if (autoRelease) setReleased(true);
					}
				}
			}
		})
	);
};
