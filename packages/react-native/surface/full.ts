/**
 * The `full` surface: the core one plus the CRDT backend (`edytor/collab`), its
 * two sync modes and suggesting mode (`edytor/review`).
 */
import { createCollabSession } from './collab.js';
import { bootSurface } from './runtime.js';

bootSurface({ mode: 'full', collab: createCollabSession });
