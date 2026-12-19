/**
 * The `core` surface: `edytor/core` with a local document. No CRDT, no sync.
 */
import 'edytor/themes/notion.css';
import './tokens.css';
import './styles.css';
import { bootSurface } from './runtime.js';

bootSurface({ mode: 'core' });
