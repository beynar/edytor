// Framework-agnostic Edytor v9 core (0 KB Svelte)
export { createEditor, eventChord, normalizeChord, type EditorOptions } from './core/editor.js';
export { createLocalBackend, nextId, type LocalBackendOptions } from './core/local.js';
export {
	blocksInRange,
	blocksSelection,
	caret,
	clampPoint,
	comparePoint,
	isCollapsed,
	orderedRange,
	point,
	rangeSelection,
	repairSelection,
	samePoint,
	sameSelection
} from './core/selection.js';
export type * from './core/types.js';

// Tree-shakable commands
export {
	deleteBackward,
	deleteForward,
	deleteRangeInTx,
	deleteSelectionInTx,
	insertAtom,
	insertText,
	setMark,
	splitBlock,
	toggleMark,
	type DeleteUnit
} from './commands/text.js';
export {
	deleteBlocks,
	duplicateBlock,
	insertBlocks,
	moveBlocks,
	nestBlock,
	setBlockData,
	setBlockType,
	unnestBlock
} from './commands/blocks.js';
export {
	EDYTOR_FRAGMENT_MIME,
	onUrlPaste,
	pasteDataTransfer,
	serializeSelection
} from './commands/clipboard.js';
export { parseHtmlToBlocks } from './commands/html.js';

// Imperative DOM view (0 KB Svelte)
export { createView, type ViewHandle } from './view/view.js';
export { createRenderer } from './view/render.js';
export { createOverlay, type OverlayHandle } from './view/overlay.js';
export {
	domToPoint,
	pointToDom,
	readDomSelection,
	readDomText,
	scrollCaretIntoView,
	targetRangeToPoints,
	writeDomSelection
} from './view/domSelection.js';
export { handleEscape, selectAll, stepHorizontal, stepVertical } from './view/navigation.js';
export { attachPointer } from './view/pointer.js';

// All v9 plugins & headless chrome controllers (0 KB Svelte, tree-shakable)
export * from './plugins/index.js';
