import {
	findAncestor,
	isDescendantOf,
	registerShellDelete,
	roleOfBlock,
	type ShellDeletePort
} from '../commands/text.js';
import type { BlockId, DocView, Editor } from '../core/types.js';

const enclosingTopShell = (editor: Editor, doc: DocView, id: BlockId): BlockId | null => {
	let top: BlockId | null = null;
	findAncestor(doc, id, (cur) => {
		const r = roleOfBlock(editor, cur, doc);
		if (r?.table || r?.layout) top = cur;
		return false;
	});
	return top;
};

const tableOf = (editor: Editor, doc: DocView, id: BlockId): BlockId | null =>
	findAncestor(
		doc,
		id,
		(c, b) =>
			!!b && (b.type === 'table' || b.type === 'tableRow' || !!roleOfBlock(editor, c, doc)?.table)
	);

const SHELL_PORT: ShellDeletePort = {
	trailingShell(editor, d, firstId, lastId, endOffset) {
		const sh = enclosingTopShell(editor, d, lastId);
		const nextId = d.order()[d.indexOf(lastId) + 1];
		return sh &&
			sh !== enclosingTopShell(editor, d, firstId) &&
			endOffset >= d.lengthOf(lastId) &&
			(!nextId || !isDescendantOf(d, nextId, sh))
			? sh
			: null;
	},
	midAction(editor, d, id, lastId, removed, ancLast) {
		const t = d.block(id)?.type;
		if (t === 'tableCell') return 'clear';
		const p = d.parentOf(id);
		if (
			t === 'tableRow' ||
			(t === 'column' && p && !removed.has(p) && isDescendantOf(d, lastId, p)) ||
			(t && editor.roleOf(t)?.container && ancLast)
		)
			return 'skip';
		return null;
	},
	crossTable(editor, d, curId, adjId) {
		const curT = tableOf(editor, d, curId);
		return { curTable: curT, cross: curT !== tableOf(editor, d, adjId) };
	}
};

export const ensureShellDelete = (editor: Editor): void => registerShellDelete(editor, SHELL_PORT);
