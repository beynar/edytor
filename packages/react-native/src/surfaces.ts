/**
 * The default `core` WebView surface, as built by `scripts/build-surface.mjs`.
 *
 * The `full` surface (CRDT collab + review) lives in `@edytor/react-native/full`
 * so apps using local documents never pay for the extra ~500 KB string in Hermes.
 */
import { SURFACE_CORE_HTML, SURFACE_CORE_META } from './generated/surfaceCoreHtml.js';
export { isSurfaceUrl, SURFACE_BASE_URL } from './surfaceUrl.js';

export { SURFACE_CORE_HTML, SURFACE_CORE_META };

export const surfaceHtml = (): string => SURFACE_CORE_HTML;

export const surfaceMeta = () => SURFACE_CORE_META;
