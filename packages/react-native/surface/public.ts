/**
 * `@edytor/react-native/surface`: entry point for custom WebView surfaces.
 *
 * Import this in your own `edytor.surface.ts` and build it with
 * `@edytor/react-native/builder` (`buildCustomSurface`) to add custom blocks,
 * Web Components (`customElements.define`), marks, atoms, plugins, slash items,
 * bridge commands and full CSS stylesheets — with the exact same `edytor/core`
 * API as Svelte and React.
 */
import 'edytor/themes/notion.css';
import '../../../registry/edytor/chrome/tokens.css';
import './styles.css';

export {
	bootSurface,
	type BootOptions,
	type CollabFactory,
	type CollabSession,
	type SurfaceExtension,
	type SurfaceExtensionContext
} from './runtime.js';
export { createCollabSession } from './collab.js';
export { CommandError } from './commands.js';
