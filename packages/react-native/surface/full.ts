/**
 * The `full` surface: the core one plus the CRDT backend (`edytor/collab`), its
 * two sync modes and suggesting mode (`edytor/review`).
 */
import 'edytor/themes/notion.css';
import '../../../registry/edytor/chrome/tokens.css';
import './styles.css';
import { createCollabSession } from './collab.js';
import { bootSurface } from './runtime.js';

bootSurface({ mode: 'full', collab: createCollabSession });
