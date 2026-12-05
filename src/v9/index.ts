// Core (framework-agnostic, 0 KB Svelte)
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
	toggleMark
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
export { parseHtmlToBlocks, pasteDataTransfer, serializeSelection } from './commands/clipboard.js';

// Imperative DOM view (0 KB Svelte)
export { createView, type ViewHandle } from './view/view.js';
export { createRenderer } from './view/render.js';
export {
	domToPoint,
	pointToDom,
	readDomSelection,
	writeDomSelection
} from './view/domSelection.js';

// Bundled plugins
export { richTextPlugin } from './plugins/richText.js';
