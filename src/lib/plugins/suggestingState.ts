import type { Editor } from '../core/types.js';

/** Editors currently in tracked-suggestions mode (shared across plugins without coupling bundles). */
export const suggestingEditors = new WeakSet<Editor>();
