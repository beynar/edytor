import { untrack } from 'svelte';
import type { Block } from '$lib/block/block.svelte.js';
import type { BlockMoveDirection, BlockMoveRequest } from '$lib/session/moves.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { CommandResult } from '$lib/session/commands.js';
import {
	blockSelection,
	noSelection,
	project,
	type SelectionValue
} from '$lib/session/selection.js';
import {
	autoScrollElement,
	dropTargetForElements,
	type ElementDropTargetEventPayloadMap
} from '$lib/dnd/pragmatic.js';
import {
	getSelectionBlocks,
	holdsBlocks,
	movable,
	outermost,
	selectMoved,
	shownText
} from '$lib/selection/replaceSelection.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { kindLabel } from '$lib/kinds.js';
import { siblingSlot } from '$lib/session/handles.js';
import type { Popup, PopupOpener } from '$lib/surface/popups.svelte.js';
import { dragSource, ghost } from './dragPreview.js';
import { createDropSession, SLOP_X, SLOP_Y, type Drag, type Input } from '$lib/dnd/placement.js';
import { getOwnRowBottom, ownRow, type DropPlacement } from '$lib/dnd/geometry.js';
import { attribute } from '../chrome.js';
import { BLOCK_SEL, rect, stopEv } from '$lib/utils/dom.js';
import { all, listen } from '$lib/utils/listen.js';
import type { Attachment } from 'svelte/attachments';

export const BLOCK_ACTIVATE_EVENT = 'edytor-block-activate';
export type BlockActivation = { block: Block; anchor: HTMLElement };

export const BLOCK_ADD_EVENT = 'edytor-block-add';
export type BlockAddition = {
	block: Block;
	anchor: HTMLElement | null;
	insert: (then?: () => unknown) => unknown;
};

const keyMoves: Record<string, BlockMoveDirection> = {
	ArrowUp: 'up',
	ArrowDown: 'down',
	ArrowRight: 'in',
	ArrowLeft: 'out'
};

type DragLocation = ElementDropTargetEventPayloadMap['onDrag']['location'];
type DropTargetRecord = DragLocation['current']['dropTargets'][number];

const ROW = 'edytorRow';
const BEFORE = 'edytorBefore';
const MARGIN = 'edytorMargin';

type BlockHandleControllerOptions = { draggable: boolean };

const overOtherRow = (
	node: HTMLElement,
	input: { clientX: number; clientY: number },
	hasOwnRow: (over: HTMLElement) => boolean
) => {
	const hit = node.ownerDocument.elementFromPoint?.(input.clientX, input.clientY);
	const over = hit?.closest<HTMLElement>(BLOCK_SEL);
	if (!over || node.contains(over) || !hasOwnRow(over)) return false;
	return input.clientY < getOwnRowBottom(over);
};

const endsDocument = (block: Block) => {
	for (let level: Block | undefined = block; level && !level.isRoot; level = level.parent)
		if (level.nextBlock) return false;
	return true;
};

export const createBlockHandleController = (
	edytor: Edytor,
	options: BlockHandleControllerOptions = { draggable: true }
) => {
	const owner = {};
	const targets = new Map<HTMLElement, Block>();
	const registered = new Map<HTMLElement, () => void>();
	const buttons = new WeakMap<
		Block,
		{ grip: Attachment<HTMLElement>; plus: Attachment<HTMLElement> }
	>();
	let dragging = $state<string | null>(null);
	let scrolling: (() => void) | null = null;
	let group: Block[] = [];
	let held: SelectionValue | null = null;
	let handle: HTMLElement | null = null;
	let gripped: { before: SelectionValue; after: SelectionValue } | null = null;

	const drop = createDropSession(edytor, {
		targetOf: (node) => targets.get(node),
		handle: () => handle,
		group: () => group
	});

	const opened = (block: Block, control: PopupOpener['control']): Popup | undefined =>
		edytor.popups.openedBy(block.id, control);

	const opener = (node: HTMLElement, block: Block, control: PopupOpener['control']) => {
		$effect(() => {
			const popup = opened(block, control);
			attribute(node, 'aria-expanded', popup ? 'true' : undefined);
			attribute(node, 'aria-controls', popup?.id);
			attribute(node, 'aria-haspopup', popup?.haspopup);
		});
	};

	const coveredInfo = (source: Block) => {
		const { selectedBlocks, projection } = edytor.selection;
		const range = !selectedBlocks.size;
		if (range && projection.isCollapsed) return null;
		const list = movable(range ? getSelectionBlocks(edytor) : selectedBlocks);
		return list.includes(source) ? { covered: list, range } : null;
	};
	const covered = (source: Block) => coveredInfo(source)?.covered ?? [source];
	const dragBlocks = (source: Block) => outermost(covered(source)).sort(edytor.compareBlocks);

	const select = (source: Block) => {
		const { selection } = edytor;
		const bs = selection.selectedBlocks.size ? [source] : covered(source);
		selection.select(blockSelection(bs.map((b) => b.id)));
	};

	const moveAndSelect = (request: BlockMoveRequest) => {
		const { selectedBlocks } = edytor.selection;
		const before = holdsBlocks(selectedBlocks, request.blocks) ? [...selectedBlocks] : [];
		const moved = edytor.move(request);
		if (moved.length) selectMoved(edytor, moved, before);
		return moved;
	};

	const moving = (source: Block) => {
		const g = dragging === source.id ? group.filter((b) => b.isInTree) : [];
		return g.length ? g : dragBlocks(source);
	};

	const dragOf = (source: Block): Drag => {
		const g = moving(source);
		return {
			group: g,
			fits: ({ target, position }) => edytor.canMove({ blocks: g, target, position })
		};
	};

	const getDragSource = (data: Record<string, unknown>) =>
		data.owner !== owner || typeof data.blockId !== 'string' || edytor.readonly
			? null
			: (edytor.idToBlock.get(data.blockId) ?? null);

	const placementOf = (
		record: DropTargetRecord,
		source: Block,
		input: Input
	): DropPlacement | null | false => {
		const d = dragOf(source);
		if (record.data[MARGIN]) return drop.margin(d, input) ?? false;
		const row = edytor.idToBlock.get(record.data[ROW] as string);
		return row?.node ? drop.at(d, row, input, Boolean(record.data[BEFORE])) : null;
	};

	const showIndicator = (
		node: HTMLElement,
		location: DragLocation,
		data: Record<string, unknown>
	) => {
		const [current] = location.current.dropTargets;
		if (current?.element !== node) return;
		const source = getDragSource(data);
		const p = source && placementOf(current, source, location.current.input);
		if (p === false) return drop.clear();
		if (p) drop.show(node, p);
	};

	const registerDropTarget = (node: HTMLElement, target: Block | null) => {
		if (registered.has(node)) return;
		type Ev = { location: DragLocation; source: { data: Record<string, unknown> } };
		const show = ({ location, source }: Ev) => showIndicator(node, location, source.data);
		const cleanup = dropTargetForElements({
			element: node,
			canDrop: ({ source, input }) => {
				const s = getDragSource(source.data);
				if (!s) return false;
				const d = dragOf(s);
				return !target ? Boolean(drop.margin(d, input)) : drop.canDropOn(d, target, node, input);
			},
			getData: ({ source, input }) => {
				const s = getDragSource(source.data);
				if (!target || !s) return { [MARGIN]: true };
				const row = drop.rowAt(dragOf(s), target, node, input);
				const r = ownRow(row.node!);
				return { [ROW]: row.id, [BEFORE]: input.clientY < r.top + r.height / 2 };
			},
			getIsSticky: ({ source, input }) => {
				const active = drop.target;
				if (!target || !getDragSource(source.data) || !active || !node.contains(active))
					return false;
				const r = rect(node);
				return (
					input.clientX >= r.left - SLOP_X &&
					input.clientX <= r.right + SLOP_X &&
					input.clientY >= r.top - SLOP_Y &&
					(input.clientY <= r.bottom + SLOP_Y || endsDocument(target)) &&
					!drop.overOtherColumn(target, input.clientX) &&
					!overOtherRow(
						node,
						input,
						(over) => !edytor.idToBlock.get(over.dataset.edytorId ?? '')?.isContainer
					)
				);
			},
			onDragEnter: show,
			onDrag: show,
			onDragLeave: ({ location, source }: Ev) => {
				if (drop.target !== node) return;
				drop.clear();
				const [current] = location.current.dropTargets;
				if (current) showIndicator(current.element as HTMLElement, location, source.data);
			},
			onDrop: ({ location, source }: Ev) => {
				const [current] = location.current.dropTargets;
				if (current?.element !== node) return;
				const s = getDragSource(source.data);
				const p =
					drop.target === node && drop.placement
						? drop.placement
						: s && placementOf(current, s, location.current.input);
				drop.clear();
				if (!s || !p) return;
				const req = { blocks: moving(s), target: p.target, position: p.position };
				if (!edytor.canMove(req)) return;
				const moved = moveAndSelect(req);
				if (moved.length && held) edytor.history.began(held);
			}
		});
		registered.set(node, cleanup);
	};

	const activateBlock = (block: Block, anchor: HTMLElement) => {
		if (edytor.readonly || !block.movable) return;
		const { selection } = edytor;
		const before = selection.value;
		if (!selection.selectedBlocks.has(block)) select(block);
		gripped = { before, after: selection.value };
		const ev = new CustomEvent<BlockActivation>(BLOCK_ACTIVATE_EVENT, {
			cancelable: true,
			detail: { block, anchor }
		});
		if (edytor.node?.dispatchEvent(ev) === false) return;
		takeKeys(edytor);
	};

	const ungrip = () => {
		const g = gripped;
		gripped = null;
		const { selection, facade } = edytor;
		if (!g || selection.value !== g.after || g.after.kind !== 'blocks') return;
		const { before, after } = g;
		if (before === after) return;
		if (before.kind !== 'none' && project(before, facade).start) return selection.select(before);
		const grip = edytor.idToBlock.get(after.ids[0]!);
		const text = grip && shownText(grip, 'first');
		if (text) edytor.dispatcher.caretIn(text, 0);
		else selection.select(noSelection);
	};

	const addsColumn = (block: Block) =>
		!!block.parent && !block.parent.isRoot && edytor.facade.isLayoutItem(block.parent.id);

	const addBlock = (block: Block, alt = false, anchor: HTMLElement | null = block.node ?? null) => {
		if (edytor.readonly || !block.parent) return;
		ungrip();
		const column = alt && addsColumn(block);
		const above = alt && !column;
		const insert = (then?: () => unknown) => {
			const { dispatcher, facade, selection, undoManager: um } = edytor;
			const prev = selection.value;
			let refused: CommandResult | undefined;
			takeKeys(edytor);
			const capture = um?.captureTransaction;
			if (um && capture) um.captureTransaction = (tr) => !refused && capture(tr);
			let out: unknown;
			try {
				out = dispatcher.run('insertBlocks', () =>
					edytor.transact(() => {
						const type = block.parent && edytor.defaultChild(block.parent);
						if (!type) return;
						const reused = !column && block.type === type && block.isEmpty;
						const target = reused
							? block
							: edytor.idToBlock.get(
									edytor.insertBlocks(siblingSlot(block, !above), [{ type }]).ids[0] ?? ''
								);
						if (target && column)
							edytor.move({ blocks: [target], target: block, position: 'right' });
						if (target?.firstText) dispatcher.caretIn(target.firstText, 0);
						if (!target || !then) return;
						const [added, before] = [facade.version, dispatcher.last];
						const result = then();
						const last = dispatcher.last !== before ? dispatcher.last : null;
						if (facade.version !== added || (result !== false && last?.status !== 'refused'))
							return result;
						refused =
							last?.status === 'refused' ? last : { operation: 'insertBlocks', status: 'refused' };
						if (!reused) facade.apply(facade.prepare.deleteBlocks([target.id]));
						return result;
					})
				);
			} finally {
				if (um && capture) um.captureTransaction = capture;
			}
			if (!refused) return out;
			selection.select(prev);
			dispatcher.record(refused);
			return false;
		};
		const ev = new CustomEvent<BlockAddition>(BLOCK_ADD_EVENT, {
			cancelable: true,
			detail: { block, anchor, insert }
		});
		if (edytor.node?.dispatchEvent(ev) !== false) insert();
	};

	const handleKeyDown = (event: KeyboardEvent, block: Block) => {
		const direction = event.altKey ? keyMoves[event.key] : undefined;
		if (edytor.readonly || !direction) return;
		stopEv(event);
		const req = { blocks: dragBlocks(block), direction };
		if (coveredInfo(block)?.range) edytor.move(req);
		else moveAndSelect(req);
	};

	const registerHandle = (element: HTMLElement, block: Block): (() => void) => {
		if (!options.draggable) return () => {};
		return dragSource(element, {
			canDrag: () => !edytor.readonly && block.movable,
			data: () => ({ owner, blockId: block.id }),
			id: () => block.id,
			begin: (pointer, setImage) => {
				dragging = block.id;
				handle = element.closest<HTMLElement>('[data-edytor-block-handle-host]') ?? element;
				group = dragBlocks(block);
				const root = edytor.node;
				ghost(
					setImage,
					root,
					group.flatMap((m) => (m.node ? [m.node] : [])),
					pointer
				);
				for (const [node, target] of targets) registerDropTarget(node, target);
				registerDropTarget(element.ownerDocument.body, null);
				scrolling?.();
				scrolling = root ? autoScrollElement(root, (data) => data.owner === owner) : null;
				drop.begin(element.ownerDocument);
			},
			start: () => {
				const { selectedBlocks, value } = edytor.selection;
				if (holdsBlocks(selectedBlocks, group)) return;
				held = value;
				select(block);
			},
			end: (dropped) => {
				if (dropped) takeKeys(edytor);
				drop.end();
				scrolling?.();
				scrolling = null;
				for (const off of registered.values()) off();
				registered.clear();
				dragging = null;
				handle = null;
				group = [];
				held = null;
			}
		});
	};

	const buttonsOf = (block: Block) => {
		let entry = buttons.get(block);
		if (!entry) {
			entry = {
				grip: (node) => {
					node.setAttribute(
						'aria-keyshortcuts',
						'Alt+ArrowUp Alt+ArrowDown Alt+ArrowRight Alt+ArrowLeft'
					);
					opener(node, block, 'grip');
					return untrack(() =>
						all(
							listen(node, 'click', (e) => {
								stopEv(e);
								activateBlock(block, node);
							}),
							listen(node, 'pointerdown', (e) => e.stopPropagation()),
							listen(node, 'keydown', (e: KeyboardEvent) => handleKeyDown(e, block)),
							registerHandle(node, block)
						)
					);
				},
				plus: (node) => {
					opener(node, block, 'add');
					return all(
						listen(node, 'mousedown', (e) => e.preventDefault()),
						listen(node, 'pointerdown', (e) => e.stopPropagation()),
						listen(node, 'click', (e: MouseEvent) => {
							stopEv(e);
							addBlock(block, e.altKey, node);
						})
					);
				}
			};
			buttons.set(block, entry);
		}
		return entry;
	};

	return {
		get dragging() {
			return dragging;
		},
		set dragging(v) {
			dragging = v;
		},
		get readonly() {
			return edytor.readonly;
		},
		get draggable() {
			return options.draggable;
		},
		labelOf: (block: Block) => {
			void edytor.cells?.get(block.id)?.type;
			return kindLabel(edytor, block);
		},
		opened,
		grip: (block: Block) => buttonsOf(block).grip,
		plus: (block: Block) => buttonsOf(block).plus,
		addsColumn,
		addBlock,
		registerHandle,
		addDropTarget: (node: HTMLElement, target: Block) => {
			if (!options.draggable) return () => {};
			targets.set(node, target);
			if (dragging) registerDropTarget(node, target);
			return () => {
				if (targets.get(node) === target) targets.delete(node);
				registered.get(node)?.();
				registered.delete(node);
				if (drop.target === node) drop.clear();
			};
		},
		dragBlocks
	};
};

export type BlockHandleController = ReturnType<typeof createBlockHandleController>;
