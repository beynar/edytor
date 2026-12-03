import type { Snippet } from 'svelte';
import { blockSelection } from '$lib/session/selection.js';
import type { Attachment } from 'svelte/attachments';
import type { EditorCommand } from '$lib/plugins.js';
import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import {
	convertBlocks,
	convertedBlocks,
	convertibleKinds,
	convertToKind,
	matchesQuery,
	rowOf,
	turnCommands,
	type KindRow
} from '$lib/kinds.js';
import {
	deleteSelectedBlocks,
	getSelectedBlocksInDocumentOrder,
	liftLayouts,
	outermost,
	shownText
} from '$lib/selection/replaceSelection.js';
import { selectedMembers } from '$lib/selection/visibility.js';
import { blockMenuEnglish, labelsOf, type BlockMenuLabels } from '$lib/labels.js';
import { BLOCK_COLORS, colorable, setBlockColor, type BlockColorField } from '$lib/block/colors.js';
import { attribute, identify, keepFocus } from '../chrome.js';
import { holdKeys, listPopup, optionAttachment, stepRow } from '../list.svelte.js';
import { listen } from '$lib/utils/listen.js';
import { takeKeys } from '$lib/events/onFocus.js';

export type BlockMenuOptions = {
	linkTo?: (block: Block) => string;
	menu?: Snippet<[BlockMenuController]>;
};

export type BlockMenuAction = {
	id: string;
	label: string;
	icon: string;
	hint?: string;
	danger?: boolean;
	checked?: boolean;
	submenu?: 'turn' | 'color';
	isEnabled?: () => boolean;
	run?: () => unknown;
};

export type BlockMenuColor = {
	id: string;
	label: string;
	field: BlockColorField;
	value: (typeof BLOCK_COLORS)[number] | null;
};

const colorRows = (labels: BlockMenuLabels): BlockMenuColor[] =>
	(['color', 'background'] as const).flatMap((field) =>
		[null, ...BLOCK_COLORS].map((value) => {
			const name = labels.colors[value ?? 'default'] ?? value ?? 'default';
			return {
				id: `${field}.${value ?? 'default'}`,
				label: field === 'color' ? labels.colorText(name) : labels.colorBackground(name),
				field,
				value
			};
		})
	);

export const colorQueryRow = (row: BlockMenuColor) => ({
	label: row.label,
	keywords: [row.value ?? 'default', row.field === 'color' ? 'text' : 'background']
});

export const colorCommands = (edytor: Edytor): EditorCommand[] =>
	colorRows(labelsOf(edytor, 'blockMenu', blockMenuEnglish)).map((row) => ({
		id: row.id,
		...colorQueryRow(row),
		icon: 'A',
		group: 'Color',
		searchOnly: true,
		isEnabled: (view = edytor) => {
			const b = view.selection.textRange().startText?.parent;
			return Boolean(b && colorable(b));
		},
		run: () => {
			const b = edytor.selection.textRange().startText?.parent;
			if (!b || !colorable(b)) return false;
			return setBlockColor(edytor, [b], row.field, row.value) || edytor.dispatcher.permits();
		}
	}));

export const createBlockMenuController = (edytor: Edytor, options: BlockMenuOptions = {}) => {
	let block = $state<Block | null>(null);
	let blocks = $state<Block[]>([]);
	let anchor = $state.raw<HTMLElement | null>(null);
	let query = $state('');
	let index = $state(0);
	let flyout = $state<false | 'turn' | 'color'>(false);
	let flyoutIndex = $state(0);

	const labels = labelsOf(edytor, 'blockMenu', blockMenuEnglish);
	const colors = colorRows(labels);
	const popup = listPopup(
		edytor,
		'block-menu',
		'menu',
		() => block && { opener: { block: block.id, control: 'grip' } }
	);

	const liveOf = (bs: Block[]) => bs.flatMap((b) => edytor.idToBlock.get(b.id) ?? []);
	const focus = () => takeKeys(edytor);
	const caret = (b: Block | null | undefined) => {
		const text = b && shownText(b, 'first');
		if (text || !b?.isInTree) edytor.dispatcher.caretIn(text, 0);
		else edytor.selection.select(blockSelection([b.id]));
		focus();
	};
	const restore = (bs: Block[]) => {
		const live = liveOf(bs);
		if (live.length > 1) {
			edytor.selection.select(blockSelection(live.map((b) => b.id)));
			focus();
		} else if (live[0]?.node?.isConnected) caret(live[0]);
	};

	const menuId = () => edytor.popups.idOf('block-menu');
	const flyoutId = () => edytor.popups.idOf('block-menu-flyout');
	const rowId = (row: BlockMenuAction | KindRow | BlockMenuColor, isFlyout = false) =>
		edytor.popups.idOf(
			`block-menu-${isFlyout ? 'flyout-' : ''}${'field' in row ? 'color-' : 'value' in row ? 'kind-' : ''}${row.id}`
		);

	const members = () => selectedMembers(edytor, blocks);
	const kinds = () => [...convertibleKinds(edytor), ...turnCommands(edytor, blocks)];
	const colorableBlocks = () => members().filter(colorable);
	const linked = (): Block | undefined => {
		const [only, ...rest] = blocks.length > 1 ? liftLayouts(blocks) : blocks;
		return rest.length ? undefined : only;
	};
	const isCurrentColor = (row: BlockMenuColor) => {
		const bs = colorableBlocks();
		return (
			bs.length > 0 &&
			bs.every((b) => (edytor.facade.blockDataOf(b.id)?.[row.field] ?? null) === row.value)
		);
	};
	const flyoutRows = (): Array<KindRow | BlockMenuColor> =>
		flyout === 'color' ? colors : flyout === 'turn' ? kinds() : [];

	const close = (restoreCaret = true) => {
		const prev = blocks;
		block = null;
		blocks = [];
		anchor = null;
		flyout = false;
		if (restoreCaret) restore(prev);
	};

	const move = (direction: 'up' | 'down') => {
		if (!blocks.length) return;
		edytor.move({ blocks: outermost(blocks), direction });
		close();
	};

	const turnInto = (kind: KindRow) => {
		const b = block;
		const ms = members();
		close(false);
		if (kind.command) {
			void kind.command.run(edytor);
			focus();
		} else if (ms.length > 1) {
			convertBlocks(edytor, ms, kind);
			focus();
		} else if (convertToKind(edytor, b, kind, true)) focus();
		else caret(b);
	};

	const paint = (row: BlockMenuColor) => {
		const prev = blocks;
		const painted = colorableBlocks();
		close(false);
		setBlockColor(edytor, painted, row.field, row.value);
		const live = liveOf(prev);
		if (live.length) edytor.selection.select(blockSelection(live.map((b) => b.id)));
		focus();
	};

	const duplicate = (bs: Block[], select: boolean) => {
		const copies = edytor.dispatcher
			.each('duplicateBlock', outermost(bs), (b) => edytor.duplicateBlock(b.id))
			.flatMap((c) => (c?.status === 'applied' ? c.ids : []));
		close(false);
		if (!select) caret(edytor.idToBlock.get(copies[0] ?? '') ?? bs[0]);
		else if (copies.length) edytor.selection.select(blockSelection(copies));
	};

	const remove = () => {
		const prev = blocks;
		if (!prev.length) return;
		deleteSelectedBlocks(edytor, members());
		close(false);
		if (prev.some((b) => b.isInTree)) return restore(prev);
		focus();
	};

	const copyLink = async () => {
		const l = linked();
		if (l && options.linkTo) await navigator.clipboard?.writeText(options.linkTo(l));
		close();
	};

	const openFlyout = (which: 'turn' | 'color' = 'turn') => {
		if (flyout === which) return;
		[flyout, flyoutIndex] = [which, 0];
		edytor.overlay.invalidate();
	};

	const actions = (): BlockMenuAction[] => {
		if (!block) return [];
		const [mod, shift] = edytor.keymap.isMac ? ['⌘', '⇧'] : [`${labels.ctrl}+`, `${labels.shift}+`];
		const act = (id: string, label: string, more: Partial<BlockMenuAction>): BlockMenuAction => ({
			id,
			label,
			icon: `action.${id}`,
			...more
		});
		const mv = (dir: 'up' | 'down', label: string, arrow: string) =>
			act(dir, label, {
				hint: `${mod}${shift}${arrow}`,
				isEnabled: () => edytor.canMove({ blocks: outermost(blocks), direction: dir }),
				run: () => move(dir)
			});
		const list: BlockMenuAction[] = [
			act('turn', labels.turnInto, {
				submenu: 'turn',
				isEnabled: () => convertedBlocks(members()).length > 0
			}),
			act('color', labels.color, {
				submenu: 'color',
				isEnabled: () => colorableBlocks().length > 0
			}),
			...(options.linkTo && linked() ? [act('link', labels.copyLink, { run: copyLink })] : []),
			...(blocks.length === 1
				? (block.definition.menu?.(block) ?? []).map((row) => ({
						...row,
						icon: row.icon ?? '',
						run:
							row.checked === undefined
								? () => {
										const before = edytor.selection.value;
										row.run();
										close(edytor.selection.value === before);
									}
								: row.run
					}))
				: []),
			act('duplicate', labels.duplicate, {
				hint: `${mod}D`,
				run: () => duplicate(blocks, blocks.length > 1)
			}),
			mv('up', labels.moveUp, '↑'),
			mv('down', labels.moveDown, '↓'),
			act('delete', labels.delete, { hint: labels.deleteKey, danger: true, run: remove })
		];
		return list.filter((a) => matchesQuery(a, query) && a.isEnabled?.() !== false);
	};

	const matchingKinds = (): KindRow[] => {
		if (!query.trim()) return [];
		const ks = convertedBlocks(members()).length ? kinds() : turnCommands(edytor, blocks);
		return ks.filter((k) => matchesQuery(k, query));
	};

	const matchingColors = (): BlockMenuColor[] =>
		!query.trim() || !colorableBlocks().length
			? []
			: colors.filter((r) => matchesQuery(colorQueryRow(r), query));

	const rows = (): Array<BlockMenuAction | KindRow | BlockMenuColor> => [
		...actions(),
		...matchingKinds(),
		...matchingColors()
	];

	const run = (row: BlockMenuAction | KindRow | BlockMenuColor | undefined) => {
		if (!row) return;
		if ('field' in row) paint(row);
		else if ('value' in row) turnInto(row);
		else if (row.submenu) openFlyout(row.submenu);
		else row.run?.();
	};

	const keydown = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.isComposing) return;
		const { key } = event;
		const rs = rows();
		const row = rs[index];
		const submenu = row && 'submenu' in row ? row.submenu : undefined;
		const to = stepRow(key, index, rs.length, { ends: true });
		if (key === 'Escape') {
			if (flyout) flyout = false;
			else close();
		} else if (flyout && (key === 'ArrowDown' || key === 'ArrowUp'))
			flyoutIndex = stepRow(key, flyoutIndex, flyoutRows().length)!;
		else if (flyout && key === 'Enter') run(flyoutRows()[flyoutIndex]);
		else if (key === 'Delete' && !query) remove();
		else if (to !== undefined) {
			index = to;
			flyout = false;
		} else if (key === 'ArrowRight' && submenu) openFlyout(submenu);
		else if (key === 'ArrowLeft' && flyout) flyout = false;
		else if (key === 'Enter') run(row);
		else return;
		event.preventDefault();
	};

	const flyoutMenu: Attachment<HTMLElement> = (node) => {
		identify(node, flyoutId(), 'menu');
		node.setAttribute('data-edytor-block-menu-flyout', '');
		return listen(node, 'mousedown', keepFocus);
	};

	const keys: Attachment<HTMLElement> = (node) => {
		$effect(() => attribute(node, 'aria-controls', flyout ? flyoutId() : menuId()));
		return holdKeys(node, keydown, () => {
			const f = Boolean(flyout);
			const row = f ? flyoutRows()[flyoutIndex] : rows()[index];
			return row && rowId(row, f);
		});
	};

	const option = (i: number, isFlyout = false): Attachment<HTMLElement> => {
		const row = (isFlyout ? flyoutRows() : rows())[i];
		const { checked, submenu } = (row ?? {}) as BlockMenuAction;
		const color = row && 'field' in row;
		const on = color ? isCurrentColor(row) : checked;
		return optionAttachment(
			row
				? rowId(row, isFlyout)
				: edytor.popups.idOf(`block-menu-${isFlyout ? 'flyout-' : ''}${i}`),
			color ? 'menuitemradio' : on === undefined ? 'menuitem' : 'menuitemcheckbox',
			(isFlyout ? flyoutIndex : index) === i,
			{
				...(on === undefined ? {} : { 'aria-checked': on }),
				...(submenu
					? { 'aria-haspopup': 'menu' as const, 'aria-expanded': flyout === submenu }
					: {})
			}
		);
	};

	return {
		get block() {
			return block;
		},
		set block(v) {
			block = v;
		},
		get blocks() {
			return blocks;
		},
		set blocks(v) {
			blocks = v;
		},
		get anchor() {
			return anchor;
		},
		set anchor(v) {
			anchor = v;
		},
		get query() {
			return query;
		},
		set query(v) {
			query = v;
		},
		get index() {
			return index;
		},
		set index(v) {
			index = v;
		},
		get flyout() {
			return flyout;
		},
		set flyout(v) {
			flyout = v;
		},
		get flyoutIndex() {
			return flyoutIndex;
		},
		set flyoutIndex(v) {
			flyoutIndex = v;
		},
		get isOpen() {
			return block !== null;
		},
		get readonly() {
			return edytor.readonly;
		},
		get menuId() {
			return menuId();
		},
		get flyoutId() {
			return flyoutId();
		},
		rowId,
		popup,
		flyoutMenu,
		keys,
		option,
		search(q: string) {
			query = q;
			index = 0;
			flyout = false;
		},
		get members() {
			return members();
		},
		get kinds() {
			return kinds();
		},
		get colorable() {
			return colorableBlocks();
		},
		get colors() {
			return colors;
		},
		isCurrentColor,
		get flyoutRows() {
			return flyoutRows();
		},
		get currentKind() {
			return rowOf(edytor, block);
		},
		get actions() {
			return actions();
		},
		get matchingColors() {
			return matchingColors();
		},
		get rows() {
			return rows();
		},
		get linked() {
			return linked();
		},
		open(b: Block, a: HTMLElement) {
			const selected = getSelectedBlocksInDocumentOrder(edytor);
			blocks = selected.length > 1 && selected.includes(b) ? selected : [b];
			block = b;
			anchor = a;
			query = '';
			index = 0;
			flyout = false;
			flyoutIndex = 0;
		},
		close,
		move,
		turnInto,
		paint,
		duplicate,
		remove,
		copyLink,
		run,
		openFlyout
	};
};

export type BlockMenuController = ReturnType<typeof createBlockMenuController>;
