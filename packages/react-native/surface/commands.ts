/**
 * Runs the host's commands (`host.cmd`).
 *
 * A command is a name for something the editor or one of its controllers
 * already does: this file looks the target up and calls it. It holds no rule of
 * its own. What a command returns goes back in its `surface.ack`.
 */
import {
	addTableColumn,
	addTableRow,
	blocksSelection,
	deleteTableColumn,
	deleteTableRow,
	insertBlocks,
	insertTable,
	insertText,
	mergeTableCells,
	moveTableColumn,
	moveTableRow,
	rangeSelection,
	scrollCaretIntoView,
	setMark,
	splitTableCell,
	type DocBackend,
	type Editor,
	type ViewHandle
} from 'edytor/core';
import { toHTML, toMarkdown } from 'edytor/export';
import { encodeBase64, type HostCommand } from '../src/protocol.js';
import type { SessionControllers } from './controllers.js';

export type CommandContext = {
	readonly editor: Editor;
	readonly view: ViewHandle;
	readonly controllers: SessionControllers;
	readonly runCustom?: (action: string, payload: unknown) => unknown;
};

type CrdtBackendLike = DocBackend & { encodeState?: () => Uint8Array };

/** A command the surface cannot run here; its message goes back in the ack. */
export class CommandError extends Error {}

/** Run the bindings of a key chord, last registered first, as a key press does. */
const runChord = (editor: Editor, chord: string, key: string, shiftKey = false): boolean => {
	const handlers = editor.keymap.get(chord);
	if (!handlers) return false;
	const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
	for (let i = handlers.length; i--; ) if (handlers[i]!(editor, event) === true) return true;
	return false;
};

/** The offsets of the link the caret stands in, read from the block's runs. */
const linkRangeAt = (
	editor: Editor,
	block: string,
	offset: number
): { from: number; to: number } | null => {
	const runs = editor.doc.block(block)?.runs ?? [];
	const spans: { from: number; to: number; link: string | null }[] = [];
	let at = 0;
	for (const run of runs) {
		const length = 'atom' in run ? 1 : run.text.length;
		const link = 'atom' in run ? null : (run.marks?.link ?? null);
		spans.push({ from: at, to: at + length, link: link === null ? null : JSON.stringify(link) });
		at += length;
	}
	const index = spans.findIndex((s) => s.link !== null && offset >= s.from && offset <= s.to);
	if (index < 0) return null;
	const { link } = spans[index]!;
	let first = index;
	let last = index;
	while (first > 0 && spans[first - 1]!.link === link) first--;
	while (last < spans.length - 1 && spans[last + 1]!.link === link) last++;
	return { from: spans[first]!.from, to: spans[last]!.to };
};

/** Select the whole link when the caret is collapsed inside one. */
const selectLinkAtCaret = (editor: Editor): boolean => {
	const sel = editor.selection;
	if (!sel || sel.kind !== 'range') return false;
	const collapsed = sel.anchor.block === sel.focus.block && sel.anchor.offset === sel.focus.offset;
	if (!collapsed) return true;
	const range = linkRangeAt(editor, sel.anchor.block, sel.anchor.offset);
	if (!range) return false;
	editor.setSelection(
		rangeSelection(
			{ block: sel.anchor.block, offset: range.from },
			{ block: sel.anchor.block, offset: range.to }
		)
	);
	return true;
};

const tableTarget = (controllers: SessionControllers) => {
	const table = controllers.snapshot().table;
	if (!table.active || !table.tableId) throw new CommandError('The selection is not in a table');
	return table as typeof table & { tableId: string };
};

const need = <T>(value: T | null | undefined, what: string): T => {
	if (value === null || value === undefined) throw new CommandError(`${what} is not available`);
	return value;
};

export const runCommand = (cmd: HostCommand, ctx: CommandContext): unknown => {
	const { editor, view, controllers } = ctx;
	const { toolbar, slash, blockMenu } = controllers;
	const { doc } = editor;

	switch (cmd.name) {
		case 'focus':
			return void view.focus();
		case 'blur':
			return void (document.activeElement as HTMLElement | null)?.blur?.();
		case 'undo':
			return editor.undo();
		case 'redo':
			return editor.redo();
		case 'toggleMark':
			return toolbar.toggleMark(cmd.mark, cmd.value ?? true);
		case 'setMark':
			return setMark(editor, cmd.mark, cmd.value);
		case 'setBlockType':
			return toolbar.setBlockType(cmd.type, cmd.data);
		case 'insertText':
			return insertText(editor, cmd.text);
		case 'insertBlocks': {
			const sel = editor.selection;
			const anchor = sel ? (sel.kind === 'range' ? sel.focus.block : sel.ids.at(-1)) : undefined;
			const pos = anchor ? doc.positionOf(anchor) : undefined;
			const ids = pos
				? insertBlocks(editor, pos.parent, pos.index + 1, cmd.blocks)
				: insertBlocks(editor, null, doc.children(null).length, cmd.blocks);
			return [...ids];
		}
		case 'indent':
			return runChord(editor, 'tab', 'Tab');
		case 'outdent':
			return runChord(editor, 'shift+tab', 'Tab', true);
		case 'setSelection':
			return void editor.setSelection(
				cmd.selection === null
					? null
					: cmd.selection.kind === 'blocks'
						? blocksSelection(cmd.selection.ids)
						: rangeSelection(cmd.selection.anchor, cmd.selection.focus)
			);
		case 'scrollToCaret':
			return void scrollCaretIntoView(view.host);
		case 'export': {
			if (cmd.format === 'json') return doc.toJSON();
			if (cmd.format === 'html') return toHTML(doc.toJSON(), { kinds: editor });
			if (cmd.format === 'markdown') return toMarkdown(doc.toJSON(), { kinds: editor });
			const backend = editor.backend as CrdtBackendLike;
			if (!backend.isCrdt || typeof backend.encodeState !== 'function')
				throw new CommandError('A "yjs" export needs a CRDT document (the full surface)');
			return encodeBase64(backend.encodeState());
		}

		case 'link.set': {
			const href = cmd.href.trim();
			if (!href) throw new CommandError('An empty link');
			const sel = editor.selection;
			if (!sel || sel.kind !== 'range') throw new CommandError('No text selection');
			if (selectLinkAtCaret(editor)) return setMark(editor, 'link', href);
			// A caret outside any link: the address itself becomes the linked text.
			return insertText(editor, href, { ...toolbar.state.marks, link: href });
		}
		case 'link.remove':
			return selectLinkAtCaret(editor) && setMark(editor, 'link', null);

		case 'slash.openInsert': {
			const blockId = need(
				controllers.snapshot().selection.blockId ?? doc.order().at(-1),
				'A block'
			);
			return void slash.openInsert?.(blockId, cmd.place ?? 'after');
		}
		case 'slash.setQuery':
			return void slash.setQuery?.(cmd.query);
		case 'slash.move':
			return void slash.move(cmd.delta);
		case 'slash.choose': {
			const { items, selectedIndex } = slash.state;
			const index =
				cmd.id !== undefined ? items.findIndex((item) => item.id === cmd.id) : cmd.index;
			if (index !== undefined) {
				if (index < 0 || index >= items.length) throw new CommandError('No such slash item');
				slash.move(index - selectedIndex);
			}
			return slash.choose();
		}
		case 'slash.close':
			return void slash.close();

		case 'trigger.move':
			return void controllers.activeTrigger()?.move(cmd.delta);
		case 'trigger.choose': {
			const trigger = need(controllers.activeTrigger(), 'An open trigger menu');
			if (cmd.index !== undefined) trigger.move(cmd.index - trigger.state.selectedIndex);
			return trigger.choose();
		}
		case 'trigger.close':
			return void controllers.activeTrigger()?.close();

		case 'blockMenu.open':
			return blockMenu.open(
				need(cmd.blockId ?? controllers.snapshot().selection.blockId, 'A block')
			);
		case 'blockMenu.openSubmenu':
			return blockMenu.openSubmenu(cmd.id as Parameters<typeof blockMenu.openSubmenu>[0]);
		case 'blockMenu.closeSubmenu':
			return blockMenu.closeSubmenu();
		case 'blockMenu.activate':
			return blockMenu.activate(cmd.id);
		case 'blockMenu.close':
			return void blockMenu.close('escape');

		case 'find.open':
			return void need(controllers.find, 'Find').open();
		case 'find.close':
			return void need(controllers.find, 'Find').close();
		case 'find.setQuery':
			return void need(controllers.find, 'Find').setQuery(cmd.query, cmd.options);
		case 'find.next':
			return need(controllers.find, 'Find').next() !== null;
		case 'find.prev':
			return need(controllers.find, 'Find').prev() !== null;
		case 'find.replace':
			return need(controllers.find, 'Find').replace(cmd.replacement);
		case 'find.replaceAll':
			return need(controllers.find, 'Find').replaceAll(cmd.replacement);

		case 'table.insert':
			return insertTable(editor, cmd.rows ?? 3, cmd.cols ?? 3) ?? null;
		case 'table.addRow': {
			const t = tableTarget(controllers);
			return addTableRow(editor, t.tableId, t.rowIndex + (cmd.where === 'above' ? 0 : 1)) ?? null;
		}
		case 'table.addColumn': {
			const t = tableTarget(controllers);
			return [...addTableColumn(editor, t.tableId, t.colIndex + (cmd.where === 'left' ? 0 : 1))];
		}
		case 'table.deleteRow': {
			const t = tableTarget(controllers);
			return deleteTableRow(editor, need(doc.children(t.tableId)[t.rowIndex], 'The row'));
		}
		case 'table.deleteColumn': {
			const t = tableTarget(controllers);
			return deleteTableColumn(editor, t.tableId, t.colIndex);
		}
		case 'table.moveRow': {
			const t = tableTarget(controllers);
			// The target is a slot between rows: moving down passes the next row's far side.
			return moveTableRow(editor, t.tableId, t.rowIndex, t.rowIndex + (cmd.delta > 0 ? 2 : -1));
		}
		case 'table.moveColumn': {
			const t = tableTarget(controllers);
			return moveTableColumn(editor, t.tableId, t.colIndex, t.colIndex + (cmd.delta > 0 ? 2 : -1));
		}
		case 'table.selectCells':
			return void editor.setSelection(blocksSelection(cmd.ids));
		case 'table.merge':
			return mergeTableCells(editor);
		case 'table.split':
			return splitTableCell(editor);

		case 'review.setMode':
			return void need(controllers.review, 'Review').setMode(cmd.mode);
		case 'review.accept':
			return need(controllers.review, 'Review').accept(cmd.id);
		case 'review.reject':
			return need(controllers.review, 'Review').reject(cmd.id);
		case 'review.acceptAll':
			return need(controllers.review, 'Review').acceptAll();
		case 'review.rejectAll':
			return need(controllers.review, 'Review').rejectAll();

		case 'comments.add':
			return need(controllers.comments, 'Comments').addThread(cmd.body)?.id ?? null;
		case 'comments.reply':
			return need(controllers.comments, 'Comments').reply(cmd.threadId, cmd.body)?.id ?? null;
		case 'comments.resolve':
			return need(controllers.comments, 'Comments').resolve(cmd.threadId, cmd.resolved ?? true);
		case 'comments.remove':
			return need(controllers.comments, 'Comments').removeThread(cmd.threadId);
		case 'comments.select':
			return void need(controllers.comments, 'Comments').selectThread(cmd.threadId);

		case 'block.patch': {
			const block = need(doc.block(cmd.blockId), `Block "${cmd.blockId}"`);
			editor.transact((tx) => {
				tx.patch(block.id, { data: { ...block.data, ...cmd.data } });
			});
			return true;
		}
		case 'custom': {
			if (!ctx.runCustom) throw new CommandError(`Unknown custom command "${cmd.action}"`);
			return ctx.runCustom(cmd.action, cmd.payload);
		}

		default: {
			const unknown: never = cmd;
			throw new CommandError(`Unknown command "${(unknown as { name: string }).name}"`);
		}
	}
};
