import type { Edytor } from '$lib/edytor.svelte.js';
import { blockSelection } from './selection.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { Block } from '$lib/block/block.svelte.js';
import {
	extendVertically,
	navigationBindings,
	stayWithoutTarget,
	vertical,
	type Dir
} from './navigation.js';
import { caretAt, intentSnapshot } from './attempt.js';
import {
	flipToggles,
	getSelectionBlocks,
	deleteSelectedBlocks,
	outermost,
	selectedBlocksExit,
	shownSelectionBlocks
} from '$lib/selection/replaceSelection.js';
import { shown } from '$lib/selection/visibility.js';
import type { HotKey } from './keymap.js';

export const replaceSelectedAtom = (edytor: Edytor, value = '') => {
	const selected = edytor.selection.inlineBlockDeletionTarget;
	if (!selected) return false;
	edytor.selection.clearInlineBlockSelection();
	const { parent } = selected;
	const index = parent.content.indexOf(selected);
	if (index === -1) return true;
	const text = parent.content[index - 1] as Text;
	const offset = text.length;
	edytor.removeInline(parent.id, selected.id);
	if (value) edytor.insertText(parent.id, text.segStart + offset, value);
	edytor.dispatcher.caretIn(text, offset + value.length);
	return true;
};

const owned = ({ selection }: Edytor) =>
	selection.selectedBlocks.size > 0 || selection.inlineBlockDeletionTarget !== null;

const history =
	(dir: 'undo' | 'redo'): HotKey =>
	({ edytor, prevent }) =>
		prevent(() => (dir === 'undo' ? edytor.historyUndo() : edytor.historyRedo()));

const SEALED = { sealed: true } as const;
const stepOnto = (block: Block, dir: Dir) => {
	const { facade } = block.edytor;
	const step = dir > 0 ? 'blockAfter' : 'blockBefore';
	let next = shown(block, step, SEALED);
	while (next && (facade.isLayout(next.id) || facade.isLayoutItem(next.id)))
		next = shown(next, step, SEALED);
	return next;
};

const moveBlockSelection =
	(dir: Dir): HotKey =>
	({ edytor, prevent }) => {
		const [block, ...rest] = edytor.selection.selectedBlocks;
		if (!block || rest.length) return;
		prevent(() => {
			const target = stepOnto(block, dir);
			if (target) edytor.selection.select(blockSelection([target.id]));
		});
	};
const arrowUp = vertical(-1, moveBlockSelection(-1));
const arrowDown = vertical(1, moveBlockSelection(1));

const extend =
	(dir: Dir): HotKey =>
	({ edytor, prevent }) => {
		const { selection } = edytor;
		const members = [...selection.selectedBlocks];
		if (!members.length) {
			stayWithoutTarget(edytor, prevent);
			const { start, isCollapsed, isAtEndOfText } = selection.projection;
			const block =
				dir > 0 && isCollapsed && isAtEndOfText && start && edytor.idToBlock.get(start.block);
			const next = block ? shown(block, 'blockAfter') : null;
			if (next?.definition.void) {
				selection.select(blockSelection([next.id]));
				prevent();
			} else if (extendVertically(edytor, dir)) prevent();
			return;
		}
		prevent(() => {
			const ids = selection.value.kind === 'blocks' ? selection.value.ids : [];
			const focus = members.at(-1)!;
			if (Math.sign(edytor.compareBlocks(focus, members[0]!)) === -dir)
				return selection.select(blockSelection(ids.filter((id) => id !== focus.id)));
			const sorted = members.toSorted(edytor.compareBlocks);
			const next = stepOnto((dir > 0 ? sorted.at(-1) : sorted[0])!, dir);
			if (next && !ids.includes(next.id)) selection.select(blockSelection([...ids, next.id]));
		});
	};

const nest =
	(operation: 'nestBlock' | 'unNestBlock'): HotKey =>
	({ edytor, prevent }) =>
		edytor.allowNesting &&
		prevent(() => {
			const { selection } = edytor;
			const { value } = selection;
			const direction = operation === 'nestBlock' ? 'in' : 'out';
			const blocks = getSelectionBlocks(edytor);
			if (blocks.length > 1) {
				const groups = new Map<Block | undefined, Block[]>();
				for (const b of outermost(blocks).toSorted(edytor.compareBlocks))
					groups.set(b.parent, [...(groups.get(b.parent) ?? []), b]);
				const moved = edytor.dispatcher
					.each('moveBlocks', [...groups.values()], (g) => edytor.move({ blocks: g, direction }))
					.flatMap((m) => m ?? []);
				if (moved.length) selection.select(value);
				return;
			}
			const [selected] = selection.selectedBlocks;
			const at = selection.textAt(selection.projection.start);
			const block = selected ?? at?.text.parent;
			if (!block) return;
			const into = block.previousBlock;
			if (operation === 'nestBlock' && !into)
				return edytor.dispatcher.record({ operation, status: 'refused' });
			const result =
				operation === 'unNestBlock'
					? edytor.unNestBlock(block.id)
					: edytor.nestBlock(block.id, into!.id);
			if (result.status !== 'applied') return;
			edytor.announcer.moved({ blocks: [block], direction }, [block]);
			if (selected) selection.select(blockSelection([block.id]));
			else if (at) caretAt(edytor, block.content[at.text.index] as Text, at.offset);
		});

const deleteSelection: HotKey = ({ edytor, prevent }) => {
	if (edytor.selection.inlineBlockDeletionTarget) prevent(() => replaceSelectedAtom(edytor));
	else if (edytor.selection.selectedBlocks.size) prevent(() => deleteSelectedBlocks(edytor));
};

const kill =
	(inputType: (projection: Edytor['selection']['projection']) => string): HotKey =>
	(payload) => {
		const { edytor, prevent } = payload;
		if (owned(edytor)) return deleteSelection(payload);
		const { projection } = edytor.selection;
		if (edytor.selection.textAt(projection.start))
			prevent(() => edytor.ports.input.runIntent(inputType(projection)));
	};

export const builtInBindings: Record<string, HotKey> = {
	'mod+z': history('undo'),
	'mod+shift+z': history('redo'),
	'mod+y': (p) => (p.edytor.keymap.isMac ? undefined : history('redo')(p)),
	'mod+enter': ({ edytor, prevent }) => prevent(() => flipToggles(shownSelectionBlocks(edytor))),
	'mod+a': ({ edytor, prevent }) =>
		prevent(() => {
			const { selection, idToBlock } = edytor;
			const { start, islandRoot, isAtStartOfBlock, isAtEndOfBlock } = selection.projection;
			const block = selection.textAt(start)?.text.parent;
			if (block ? selection.selectedBlocks.size : selection.value.kind === 'none')
				selection.select(blockSelection(edytor.facade.order().filter((id) => idToBlock.has(id))));
			else if (block && isAtStartOfBlock && isAtEndOfBlock)
				selection.select(blockSelection([(idToBlock.get(islandRoot ?? '') ?? block).id]));
			else selection.selectLines(block);
		}),
	...navigationBindings,
	'shift+arrowup': extend(-1),
	'shift+arrowdown': extend(1),
	arrowup: arrowUp,
	arrowdown: arrowDown,
	tab: nest('nestBlock'),
	'shift+tab': nest('unNestBlock'),
	escape: ({ edytor, prevent }) => {
		if (!edytor.selection.selectedBlocks.size) return;
		prevent(() => {
			const at = selectedBlocksExit(edytor);
			if (at) edytor.selection.selectText(at.text, at.offset);
		});
	},
	backspace: deleteSelection,
	delete: deleteSelection,
	...Object.fromEntries(
		['alt', 'mod', 'ctrl'].flatMap((m) =>
			['backspace', 'delete'].map((k) => [`${m}+${k}`, deleteSelection])
		)
	),
	'ctrl+h': kill(() => 'deleteContentBackward'),
	'ctrl+d': kill(() => 'deleteContentForward'),
	'ctrl+k': kill((at) =>
		at.isCollapsed && at.isAtEndOfBlock ? 'deleteContentForward' : 'deleteHardLineForward'
	),
	'ctrl+o': ({ edytor, prevent }) => {
		if (owned(edytor) || !edytor.selection.textAt(edytor.selection.projection.start)) return;
		prevent(() =>
			edytor.dispatcher.run('insertBlocks', () =>
				edytor.ports.input.insertLineBreak(intentSnapshot(edytor, 'insertLineBreak'), 'before')
			)
		);
	},
	'ctrl+p': arrowUp,
	'ctrl+n': arrowDown
};
