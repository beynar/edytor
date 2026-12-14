import type { DocView, BlockId, Editor, Tx, Point, Selection } from './types.js';
export const blockLength = (doc: DocView, id: BlockId) => doc.lengthOf(id);
export const childrenOf = (doc: Pick<DocView, 'children'>, id: BlockId | null = null) =>
	doc.children(id);
export const blockOf = (doc: Pick<DocView, 'block'>, id: BlockId) => doc.block(id);
export const parentOfBlock = (doc: DocView, id: BlockId) => doc.parentOf(id);
export const blockPosition = (doc: DocView, id: BlockId) => doc.positionOf(id);
export const blockIndex = (doc: DocView, id: BlockId) => doc.indexOf(id);
export const blockOrder = (doc: DocView) => doc.order();
export const blockText = (doc: DocView, id: BlockId) => doc.textOf(id);
// Commands report whether an edit ran. A veto or a read-only session
// makes transact return undefined even if the command proposed work.
export const runCommand = (editor: Editor, command: (tx: Tx) => unknown) =>
	!!editor.transact(command);
export const selectionOf = (editor: Editor) => editor.selection;
export const setSelOf = (editor: Editor, sel: Selection) => editor.setSelection(sel);
export const edDoc = (editor: Editor) => editor.doc;
export const blockDef = (editor: Editor, type?: string) =>
	type ? editor.blocks.get(type) : undefined;
export const roleFor = (editor: Editor, type: string) => editor.roleOf(type);
export const marksAtPoint = (doc: DocView, p: Point) => doc.marksAt(p);
export const defaultTypeOf = (editor: Pick<Editor, 'defaultBlockType'>) => editor.defaultBlockType;
