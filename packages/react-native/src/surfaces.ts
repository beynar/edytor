/**
 * The two WebView surfaces, as built by `scripts/build-surface.mjs`.
 */
import { SURFACE_CORE_HTML, SURFACE_CORE_META } from './generated/surfaceCoreHtml.js';
import { SURFACE_FULL_HTML, SURFACE_FULL_META } from './generated/surfaceFullHtml.js';
import type { SurfaceMode } from './protocol.js';

/** The origin the surface's page loads under. It is never requested from the network. */
export const SURFACE_BASE_URL = 'https://edytor.local/';

export const surfaceHtml = (mode: SurfaceMode): string =>
	mode === 'full' ? SURFACE_FULL_HTML : SURFACE_CORE_HTML;

export const surfaceMeta = (mode: SurfaceMode) =>
	mode === 'full' ? SURFACE_FULL_META : SURFACE_CORE_META;

/**
 * Whether a navigation stays in the surface. Only the surface's own page and
 * `about:blank` do; every other URL is the host's to open.
 */
export const isSurfaceUrl = (url: string, baseUrl: string = SURFACE_BASE_URL): boolean => {
	if (url === 'about:blank' || url === 'about:srcdoc') return true;
	const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
	if (url === base || url === base.slice(0, -1)) return true;
	// The page itself with a fragment or a query, never a longer host name or a path.
	return url.startsWith(base) && /^[#?]/.test(url.slice(base.length));
};
