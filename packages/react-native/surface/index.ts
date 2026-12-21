/**
 * The `core` surface: `edytor/core` with a local document. No CRDT, no sync.
 */
import { bootSurface } from './runtime.js';

bootSurface({ mode: 'core' });
