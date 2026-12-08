import {
	findAncestor,
	isDescendantOf,
	registerShellDelete,
	roleOfBlock,
	skipNonStops,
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
	edgeShell(editor, d, id, otherId, atEdge, dir) {
		const sh = atEdge ? enclosingTopShell(editor, d, id) : null;
		if (!sh || sh === enclosingTopShell(editor, d, otherId)) return null;
		const ord = d.order();
		const adj = ord[skipNonStops(editor, ord, d.indexOf(id) + dir, dir, d)];
		return !adj || !isDescendantOf(d, adj, sh) ? sh : null;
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
