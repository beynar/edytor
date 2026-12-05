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
	readDomText,
	scrollCaretIntoView,
	targetRangeToPoints,
	writeDomSelection
} from './view/domSelection.js';
export { handleEscape, selectAll, stepHorizontal, stepVertical } from './view/navigation.js';
export { attachPointer } from './view/pointer.js';

// Bundled plugins & headless chrome controllers (all tree-shakable, 0 KB Svelte)
export { richTextPlugin } from './plugins/richText.js';
export { markdownShortcutsPlugin } from './plugins/markdownShortcuts.js';
export {
	addTableColumn,
	addTableRow,
	deleteTableColumn,
	deleteTableRow,
	insertTable,
	tablePlugin
} from './plugins/table.js';
export {
	addLayoutColumn,
	columnsPlugin,
	dissolveColumns,
	insertColumns
} from './plugins/columns.js';
export { codePlugin, setCodeLanguage } from './plugins/code.js';
export {
	createBlockHandlesController,
	createSlashMenuController,
	createToolbarController,
	type BlockHandlesController,
	type BlockHandlesState,
	type SlashMenuController,
	type SlashMenuItem,
	type SlashMenuState,
	type ToolbarController,
	type ToolbarState
} from './plugins/chrome.js';
