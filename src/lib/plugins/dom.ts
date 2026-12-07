import { blocksSelection, orderedRange } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Tx } from '../core/types.js';

/** Batch `setAttribute` calls on plugin-mounted DOM nodes. */
export const setAttrs = (el: Element, attrs: Record<string, string>): void => {
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
};

/** Create a plugin-mounted element with optional attributes and text content. */
export const domEl = <K extends keyof HTMLElementTagNameMap>(
	doc: Document,
	tag: K,
	attrs?: Record<string, string>,
	text?: string
): HTMLElementTagNameMap[K] => {
	const el = doc.createElement(tag);
	if (attrs) setAttrs(el, attrs);
	if (text !== undefined) el.textContent = text;
	return el;
};

/** Dispatch a bubbling custom event on the enclosing `[data-edytor]` host. */
export const dispatchHost = (
	ev: Event | undefined,
	name: string,
	detail?: Record<string, unknown>,
	cancelable = false
): boolean => {
	const host = (ev?.target as HTMLElement | null)?.closest?.('[data-edytor]') as HTMLElement | null;
	if (!host) return false;
	const ok = host.dispatchEvent(new CustomEvent(name, { bubbles: true, cancelable, detail }));
	return cancelable ? !ok : true;
};

/** Escape special RegExp characters in a literal string. */
export const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Resolve a legal flow insertion slot after the current selection, climbing out of disallowed containers. */
export const flowInsertPos = (
	editor: Editor,
	tx: Tx,
	climb: (blockType: string | undefined, parentType: string | undefined) => boolean
): { parent: BlockId | null; index: number } => {
	const sel = editor.selection;
	const r = sel?.kind === 'range' ? orderedRange(editor.doc, sel) : null;
	let id: BlockId | null =
		r?.end.block ??
		(sel?.kind === 'blocks' && sel.ids.length ? sel.ids[sel.ids.length - 1]! : null);
	while (id) {
		const p = tx.doc.parentOf(id);
		if (climb(tx.doc.block(id)?.type, p ? tx.doc.block(p)?.type : undefined)) {
			id = p;
			continue;
		}
		break;
	}
	const pos = id ? tx.doc.positionOf(id) : undefined;
	return pos
		? { parent: pos.parent, index: pos.index + 1 }
		: { parent: null, index: tx.doc.children(null).length };
};

/** Insert a void block after the current selection and select it. */
export const insertVoidAfterSelection = (editor: Editor, spec: BlockSpec): BlockId | undefined =>
	editor.transact((tx) => {
		const { parent, index } = flowInsertPos(editor, tx, () => false);
		const [id] = tx.insert(parent, index, [spec]);
		if (id) tx.select(blocksSelection([id]));
		return id;
	});
