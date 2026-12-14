/**
 * `<EdytorPrewarmer>`: a hidden 1×1 WebView that loads a surface ahead of time.
 *
 * The first WebView of an app pays for starting the web content process and for
 * parsing and compiling the surface's script. Mounting this early (at app start,
 * or on the screen before the editor's) moves both costs off the editor's first
 * frame: the process is already running and the engine's code cache is warm when
 * `<EdytorView>` mounts. Unmount it once the editor is on screen.
 */
import { createElement, useMemo, type ReactElement } from 'react';
import { View } from 'react-native';
import { WebView } from 'react-native-webview';
import { parseSurfaceEnvelope, type EdytorTheme, type SurfaceMode } from './protocol.js';
import { isSurfaceUrl, SURFACE_BASE_URL, surfaceHtml } from './surfaces.js';
import { injectInitTheme } from './theme.js';

export type EdytorPrewarmerProps = {
	mode?: SurfaceMode;
	/** The same `baseUrl` the editor will use: the code cache is per origin. */
	baseUrl?: string;
	theme?: EdytorTheme;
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
	mode = 'core',
	baseUrl = SURFACE_BASE_URL,
	theme,
	onWarm
}: EdytorPrewarmerProps): ReactElement => {
	const themeKey = JSON.stringify(theme ?? null);
	const source = useMemo(
		() => ({ html: injectInitTheme(surfaceHtml(mode), theme ?? {}), baseUrl }),
		[mode, baseUrl, themeKey]
	);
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
				for (const message of parseSurfaceEnvelope(event.nativeEvent.data)?.msgs ?? [])
					if (message.type === 'surface.ready')
						onWarm?.({ mode: message.mode, edytor: message.edytor });
			}
		})
	);
};
