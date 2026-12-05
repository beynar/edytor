import type { Edytor } from '$lib/edytor.svelte.js';
import {
	getSelectedBlocksInDocumentOrder,
	replaceSelectionForInsertion,
	replaceSelectionWithCollapsedTarget,
	selectedBlocksLine
} from '$lib/selection/replaceSelection.js';
import type { Text } from '$lib/text/text.svelte.js';
import { readEdytorClipboardFragment } from '$lib/clipboard/clipboard.js';
import { flowOfFragment, flowOfText, pasteFlow } from '$lib/clipboard/insertClipboardFragment.js';
import { flowOfHtml } from '$lib/clipboard/htmlFlow.js';
import { dropText, textDragOf } from '$lib/clipboard/moveText.js';
import { cloneJson, type JSONBlock } from '$lib/utils/json.js';
import { insertionMarks, type Marks } from '$lib/session/editing/text.js';
import { id, vetoable } from '$lib/utils.js';
import type { Block } from '$lib/block/block.svelte.js';
import { siblingSlot } from '$lib/session/handles.js';
import type { OpResult, Plan } from '$lib/crdt/edytor-doc.js';
import type { SplitTail } from '$lib/crdt/placement/model.js';
import { REFUSED } from '$lib/crdt/doc/plan.js';
import type { Flow } from '$lib/crdt/flow.js';
import { domTextPoint } from '$lib/selection/selection.utils.js';
import { bodyShows } from '$lib/selection/visibility.js';
import { runBeforeInputDeleteCommand } from './beforeInputDeleteCommands.js';
import { firstUriListEntry } from './dataTransferPayload.js';
import {
	caretAt,
	intentSnapshot,
	kindOf,
	type Attempt,
	type DropAt
} from '$lib/session/attempt.js';

/** A kind's fresh data: its first preset's (a new to-do is unchecked). */
const freshData = (b: Block): NonNullable<JSONBlock['data']> => ({
	...(b.definition.presets?.[0]?.data ?? {})
});
/**
 * The line Enter starts after `block` (a split's tail, a new sibling): a
 * list-like kind (`continues`) itself, with fresh data; any other, its
 * parent's default child.
 */
const nextLine = (b: Block): JSONBlock =>
	b.definition.continues
		? { type: b.type, data: freshData(b) }
		: { type: b.edytor.defaultChild(b.parent!) };
/** The block an operation answered first (inserted, split off), once written. */
const blockOf = (edytor: Edytor, res: OpResult) => edytor.idToBlock.get(res.ids[0] ?? '');
const insertOne = (edytor: Edytor, slot: Parameters<Edytor['insertBlocks']>[0], block: JSONBlock) =>
	blockOf(edytor, edytor.insertBlocks(slot, [block]))?.firstText;

/**
 * Type `value` at the insertion target (the selection it replaces removed
 * first) with the insertion's marks; `. ` after a space or a dot replaces
 * it (the auto-dot: autocorrect replaces the character before). Answers
 * where it went.
 */
const type = (edytor: Edytor, snapshot: Attempt, value: string) => {
	const marks = insertionMarks(edytor, snapshot);
	const target = replaceSelectionForInsertion(edytor, snapshot);
	if (!target) return null;
	const { text, offset } = target;
	const autoDot = value === '. ' && offset > 0 && ' .'.includes(text.stringContent[offset - 1]!);
	const at = text.segStart + offset - (autoDot ? 1 : 0);
	if (autoDot) edytor.deleteText(text.parent.id, at, 1);
	edytor.insertText(text.parent.id, at, value, marks);
	return { text, offset, end: offset + (autoDot ? 1 : value.length) };
};

/**
 * Enter or Shift+Enter over a block selection edits the text (Notion): the
 * caret goes to the end of the first selected block's line and nothing is
 * removed; over selected voids with no line (dividers), a line after the
 * last. Answers whether there was a block selection.
 */
const editSelectedBlocks = (edytor: Edytor) => {
	const last = getSelectedBlocksInDocumentOrder(edytor).at(-1);
	if (!last) return false;
	const line = selectedBlocksLine(edytor);
	if (line) caretAt(edytor, line, line.length);
	else
		caretAt(
			edytor,
			insertOne(edytor, siblingSlot(last), { type: edytor.defaultChild(last.parent!) }),
			0
		);
	return true;
};

/**
 * A soft break; the caret lands after it, or before it (Emacs open-line).
 * When normalization splits the block on the break (code lines: the break is
 * gone from its text), "after" is the new block's start and "before" the
 * source block's trailing edge.
 */
export const insertLineBreak = (
	edytor: Edytor,
	snapshot: Attempt,
	caret: 'after' | 'before' = 'after'
) => {
	if (editSelectedBlocks(edytor)) return;
	const at = type(edytor, snapshot, '\n');
	if (!at) return;
	const { text, offset } = at;
	const before = caret === 'before';
	if (text.stringContent[offset] === '\n') return caretAt(edytor, text, offset + (before ? 0 : 1));
	const block = text.parent;
	const line = before
		? (block.lastText ?? text)
		: block.parent?.children[block.index + 1]?.firstText;
	caretAt(edytor, line, before ? (line?.length ?? 0) : 0);
};

const runPastePlugins = (edytor: Edytor, dataTransfer: DataTransfer, at?: DropAt) => {
	const event = { clipboardData: dataTransfer } as unknown as ClipboardEvent;
	for (const p of edytor.plugins)
		vetoable((prevent) => p.onPaste?.({ prevent, e: event, ...(at && { at }) }));
};

/**
 * A paste occurrence inserts the plain text (or the URI, as a link) the
 * paste handler left to it. A drop replays the paste pipeline: an embedded Edytor
 * fragment round-trips (cross-editor drags), files and html route through the
 * plugin `onPaste` hook (claimed via `prevent`: the recorded veto aborts
 * this function and is caught by the beforeinput caller), unclaimed
 * `text/html` is imported, `text/plain` inserts as text and `text/uri-list`
 * as a link when a `link` mark is registered. Unclaimed files insert nothing
 * rather than degrading to file-name text. A paste's text takes the caret's
 * insertion marks and consumes its pending ones, as typing does. A drop over
 * selected blocks or an atom lands at its point (the declared-range sync
 * skips a block selection: the DOM caret sits in a selected block), never
 * over them; the view's own text drag dropped is a move (a copy with Alt) of
 * its range.
 */
export const transferFlow = (
	edytor: Edytor,
	dt: DataTransfer | null | undefined,
	rich: boolean,
	claim: () => boolean,
	asText = false,
	fallback?: string | null,
	marks?: () => Marks | undefined
): { flow: Flow | null; plain: string; uri: string | null } | null => {
	const plain = dt?.getData('text/plain') || '';
	const uri = firstUriListEntry(dt?.getData('text/uri-list'));
	if (rich) {
		const fragment = readEdytorClipboardFragment(dt);
		if (!fragment && claim()) return null;
		const flow = fragment
			? flowOfFragment(fragment)
			: (flowOfHtml(edytor, dt?.getData('text/html')) ??
				(!asText ? edytor.parseMarkdownPaste?.(plain) : null) ??
				null);
		if (flow || !asText) return { flow, plain, uri };
	}
	if (!asText) return { flow: null, plain, uri };
	const text = plain || uri || fallback || '';
	return {
		plain,
		uri,
		flow: text
			? flowOfText(
					text,
					!plain && uri
						? edytor.marks.has('link')
							? { link: { href: uri } }
							: undefined
						: marks?.()
				)
			: null
	};
};

const insertPayload = async (edytor: Edytor, snapshot: Attempt) => {
	const { selection } = edytor;
	const paste = snapshot.inputType === 'insertFromPaste';
	const r = snapshot.declared;
	const point =
		r && edytor.node?.contains(r.startContainer)
			? domTextPoint(selection, r.startContainer, r.startOffset)
			: null;
	const drag = textDragOf(edytor);
	if (drag?.dropping && snapshot.inputType === 'insertFromDrop') {
		drag.dropping = false;
		if (point)
			dropText(edytor, drag, {
				block: point.text.parent.id,
				offset: point.text.segStart + point.offset
			});
		return;
	}
	const land = () => {
		if (paste || !(selection.selectedBlocks.size || selection.selectedInlineBlock.size)) return;
		if (point) selection.selectText(point.text, point.offset);
		return point;
	};
	const dt = snapshot.dataTransfer ?? null;
	const res = transferFlow(
		edytor,
		dt,
		!paste,
		() => {
			if (!dt) return false;
			if (dt.files?.length) {
				if (snapshot.placement) runPastePlugins(edytor, dt, snapshot.placement);
				else if (land() !== null) runPastePlugins(edytor, dt);
				return true;
			}
			if (dt.getData('text/html')) runPastePlugins(edytor, dt);
			return false;
		},
		true,
		snapshot.data,
		paste ? () => insertionMarks(edytor, snapshot) : undefined
	);
	if (!res?.flow) return;
	const at = land();
	if (at === null) return;
	if (paste && selection.pending) selection.stage(undefined);
	await pasteFlow(edytor, res.flow, { at, selection: snapshot });
};

/**
 * Enter in the middle of a container's header: the children stay with it.
 * The tail becomes its first child (its default child kind); a closed
 * toggle's goes to a toggle after it instead. One plan, dispatched as the
 * `splitBlock` it is.
 */
const splitHeader = (block: Block, text: Text, index: number, open: boolean | undefined) => {
	const { edytor } = block;
	const inside = open !== false;
	const args: [string, number, string, SplitTail] = [
		block.id,
		text.segStart + index,
		id('b'),
		inside
			? { type: edytor.defaultChild(block), data: {} }
			: { type: block.type, data: freshData(block) }
	];
	return blockOf(
		edytor,
		edytor.dispatcher.plan(
			'splitBlock',
			args,
			([bid, off, born, t]) => {
				const { facade } = edytor;
				const split = facade.prepare.splitBlock(bid, off, born, t);
				const step = 'writes' in split ? split.writes[0] : undefined;
				if (step?.op !== 'splitBlock') return REFUSED;
				if (!inside) return facade.compose({ ...(split as Plan), writes: [step] });
				const slot = facade.prepare.insertBlocks({ parent: bid, index: 0 }, [
					{ id: born, type: t?.type ?? facade.defaultChild(bid) }
				]);
				return 'writes' in slot && slot.writes[0]?.op === 'insertBlocks'
					? facade.compose({ ...(split as Plan), writes: [{ ...step, parent: bid, index: 0 }] })
					: REFUSED;
			},
			block
		)
	);
};

const insertParagraph = (edytor: Edytor, snapshot: Attempt) => {
	if (editSelectedBlocks(edytor)) return;
	const cell = snapshot.startText?.parent;
	if (cell && edytor.facade.isTableCell(cell.id)) return insertLineBreak(edytor, snapshot);
	const target = replaceSelectionWithCollapsedTarget(edytor, snapshot);
	if (!target?.text.parent.parent) return;
	const { text: startText, offset: yStart } = target;
	edytor.selection.selectText(startText, yStart);
	const { isAtEndOfBlock, isAtStartOfBlock } = edytor.selection.projection;
	const current = startText.parent;
	const { continues } = current.definition;
	const sibling = nextLine(current);
	const island = current.parent;
	const land = (text: Text | null | undefined, offset = 0) => caretAt(edytor, text, offset);
	if (
		island?.parent &&
		edytor.facade.isLines(island.id) &&
		isAtStartOfBlock &&
		isAtEndOfBlock &&
		current.isEmpty &&
		current.index > 0 &&
		current.index === island.children.length - 1
	) {
		edytor.deleteBlock(current.id);
		return land(
			insertOne(edytor, siblingSlot(island), { type: edytor.defaultChild(island.parent) })
		);
	}
	const item = Boolean(current.list);
	if ((continues || item) && isAtEndOfBlock && isAtStartOfBlock && !current.hasChildren) {
		if (
			(item || current.parent?.definition.continues) &&
			edytor.unNestBlock(current.id).status === 'applied'
		)
			return land(current.firstText);
		if (item) return;
		edytor.setBlock(current.id, { type: edytor.defaultChild(current.parent!), data: {} });
		return land(current.firstText);
	}
	const open = (current.node as HTMLDetailsElement | undefined)?.open;
	const header = current.definition.container && (current.hasChildren || bodyShows(current));
	if (isAtEndOfBlock) {
		if (header)
			return land(
				open === false
					? insertOne(edytor, siblingSlot(current), sibling)
					: insertOne(
							edytor,
							{ parent: current.id, index: 0 },
							{ type: edytor.defaultChild(current) }
						)
			);
		if (current.hasChildren && current.hasContent)
			return land(
				blockOf(
					edytor,
					edytor.splitBlock(current.id, startText.segStart + startText.length, id('b'), {
						type: current.type,
						data: continues ? freshData(current) : cloneJson(current.data)
					})
				)?.firstText
			);
		const text = insertOne(edytor, siblingSlot(current), sibling);
		return land(text, text?.length ?? 0);
	}
	if (isAtStartOfBlock) {
		edytor.insertBlocks(siblingSlot(current, false), [sibling]);
		return land(startText);
	}
	const newBlock = header
		? splitHeader(current, startText, yStart, open)
		: blockOf(edytor, edytor.splitBlock(current.id, startText.segStart + yStart, id('b'), sibling));
	land(newBlock?.firstText);
};

/** The model command for a `beforeinput`, run as one user command (undo policy, prevention scope). */
export const runBeforeInputCommand = (edytor: Edytor, snapshot: Attempt) =>
	edytor.dispatcher.run(snapshot.inputType, () => {
		const { inputType, data } = snapshot;
		switch (kindOf(inputType)) {
			case 'text': {
				if (inputType === 'insertText' && edytor.composition.commit(data ?? '')) return;
				const at = snapshot.startText && data && type(edytor, snapshot, data);
				if (at) caretAt(edytor, at.text, at.end);
				return;
			}
			case 'delete':
				return runBeforeInputDeleteCommand(edytor, snapshot);
			case 'break':
				return inputType === 'insertParagraph'
					? insertParagraph(edytor, snapshot)
					: insertLineBreak(edytor, snapshot);
			case 'payload':
				return insertPayload(edytor, snapshot);
			case 'composition':
				if (inputType === 'insertCompositionText')
					return edytor.composition.update(data ?? '', snapshot);
				if (inputType === 'insertFromComposition') return edytor.composition.commit(data ?? '');
		}
	});

/** An editing intent at the current selection (a key binding's command): no event to fabricate. */
export const runIntent = (edytor: Edytor, inputType: string) =>
	runBeforeInputCommand(edytor, intentSnapshot(edytor, inputType));
