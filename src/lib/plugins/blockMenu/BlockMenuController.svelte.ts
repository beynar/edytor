import { tick, type Snippet } from 'svelte';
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
import { attribute, focusEl, identify, isRtl, keepFocus } from '../chrome.js';
import {
	holdKeys,
	inPage,
	listPopup,
	optionAttachment,
	stepRow,
	type OptionState
} from '../list.svelte.js';
import { all, listen } from '$lib/utils/listen.js';
import { takeKeys } from '$lib/events/onFocus.js';

export type BlockMenuOptions = {
	linkTo?: (block: Block) => string;
	menu?: Snippet<[BlockMenuController]>;
	/**
	 * Where keyboard focus goes when the menu closes on Escape or an action
	 * that does not move the caret, and whether keyboard-opened flyouts take
	 * focus: `'document'` (default, Notion's behaviour) or `'trigger'`
	 * (WAI-ARIA menu/submenu pattern: focus moves into flyouts and returns to
	 * the handle grip).
	 */
	focusReturn?: 'document' | 'trigger';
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
			const key = value ?? 'default';
			const name = labels.colors[key] ?? key;
			return {
				id: `${field}.${key}`,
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
	let block = $state.raw<Block | null>(null);
	let blocks = $state.raw<Block[]>([]);
	let anchor = $state.raw<HTMLElement | null>(null);
	let query = $state('');
	let index = $state(0);
	let flyout = $state<false | 'turn' | 'color'>(false);
	let flyoutIndex = $state(0);
	let flyoutFocused = $state(false);
	let flyoutNode: HTMLElement | null = null;
	let keysNode: HTMLElement | null = null;
	const returnToTrigger = options.focusReturn === 'trigger';

	const labels = labelsOf(edytor, 'blockMenu', blockMenuEnglish);
	const colors = colorRows(labels);
	const popup = listPopup(
		edytor,
		'block-menu',
		'menu',
		() => block && { opener: { block: block.id, control: 'grip' } }
	);

	const liveOf = (bs: Block[]) => bs.flatMap((b) => edytor.idToBlock.get(b.id) ?? []);
	const selIds = (bs: Block[]) => edytor.selection.select(blockSelection(bs.map((b) => b.id)));
	const focus = () => takeKeys(edytor);
	const caret = (b: Block | null | undefined) => {
		const text = b && shownText(b, 'first');
		if (text || !b?.isInTree) edytor.dispatcher.caretIn(text, 0);
		else selIds([b]);
		focus();
	};
	const restore = (bs: Block[]) => {
		const live = liveOf(bs);
		if (live.length > 1) {
			selIds(live);
			focus();
		} else if (live[0]?.node?.isConnected) caret(live[0]);
	};

	const pid = (s = '') => edytor.popups.idOf(`block-menu${s}`);
	const flyoutId = () => pid('-flyout');
	const rowId = (row: BlockMenuAction | KindRow | BlockMenuColor, isFlyout = false) =>
		pid(
			`-${isFlyout ? 'flyout-' : ''}${'field' in row ? 'color-' : 'value' in row ? 'kind-' : ''}${row.id}`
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

	const reset = (b: Block | null = null, bs: Block[] = [], a: HTMLElement | null = null) => {
		block = b;
		blocks = bs;
		anchor = a;
		flyout = false;
		flyoutFocused = false;
	};
	const focusTrigger = (trigger: HTMLElement | null) =>
		Boolean(
			returnToTrigger &&
			trigger?.isConnected &&
			(focusEl(trigger),
			void tick().then(() => {
				const d = trigger.ownerDocument;
				if (trigger.isConnected && d.activeElement === d.body) focusEl(trigger);
			}),
			true)
		);
	const closeFlyout = (restoreKeys = false) => {
		flyout = false;
		flyoutFocused = false;
		if (restoreKeys) focusEl(keysNode);
	};
	const close = (restoreCaret = true) => {
		const prev = blocks;
		const trigger = anchor;
		reset();
		if (restoreCaret && !focusTrigger(trigger)) restore(prev);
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
		const trigger = anchor;
		const painted = colorableBlocks();
		close(false);
		setBlockColor(edytor, painted, row.field, row.value);
		const live = liveOf(prev);
		if (live.length) selIds(live);
		if (!focusTrigger(trigger)) focus();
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

	const focusFlyoutRow = () => {
		if (!flyoutFocused || !flyoutNode) return;
		const row = flyoutRows()[flyoutIndex];
		const id = row && inPage(flyoutNode, rowId(row, true));
		if (id) focusEl(flyoutNode.ownerDocument.getElementById(id));
	};
	const showFlyout = (which: 'turn' | 'color' = 'turn', takeFocus = false) => {
		if (takeFocus) flyoutFocused = true;
		if (flyout === which) return focusFlyoutRow();
		[flyout, flyoutIndex] = [which, 0];
		edytor.overlay.invalidate();
	};
	const openFlyout = (which: 'turn' | 'color' = 'turn') => showFlyout(which);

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
			})
		];
		if (options.linkTo && linked()) list.push(act('link', labels.copyLink, { run: copyLink }));
		if (blocks.length === 1)
			for (const row of block.definition.menu?.(block) ?? [])
				list.push({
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
				});
		list.push(
			act('duplicate', labels.duplicate, {
				hint: `${mod}D`,
				run: () => duplicate(blocks, blocks.length > 1)
			}),
			mv('up', labels.moveUp, '↑'),
			mv('down', labels.moveDown, '↓'),
			act('delete', labels.delete, { hint: labels.deleteKey, danger: true, run: remove })
		);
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
		else if (row.submenu) showFlyout(row.submenu, returnToTrigger);
		else row.run?.();
	};

	const keydown = (event: KeyboardEvent, inFlyout = false) => {
		if (event.defaultPrevented || event.isComposing) return;
		const { key } = event;
		const rtl = isRtl(event.currentTarget as Element | null);
		const [openKey, closeKey] = rtl ? ['ArrowLeft', 'ArrowRight'] : ['ArrowRight', 'ArrowLeft'];
		if (inFlyout) {
			const rs = flyoutRows();
			const to = stepRow(key, flyoutIndex, rs.length, { ends: true });
			if (key === 'Escape' || key === closeKey) closeFlyout(true);
			else if (to !== undefined) flyoutIndex = to;
			else if (key === 'Enter' || key === ' ') run(rs[flyoutIndex]);
			else return;
			event.stopPropagation();
		} else {
			const rs = rows();
			const row = rs[index];
			const submenu = row && 'submenu' in row ? row.submenu : undefined;
			const to = stepRow(key, index, rs.length, { ends: true });
			if (key === 'Escape') flyout ? closeFlyout() : close();
			else if (flyout && !returnToTrigger && (key === 'ArrowDown' || key === 'ArrowUp'))
				flyoutIndex = stepRow(key, flyoutIndex, flyoutRows().length)!;
			else if (flyout && !returnToTrigger && key === 'Enter') run(flyoutRows()[flyoutIndex]);
			else if (key === 'Delete' && !query) remove();
			else if (to !== undefined) {
				index = to;
				closeFlyout();
			} else if (key === openKey && submenu) showFlyout(submenu, returnToTrigger);
			else if (key === closeKey && flyout) closeFlyout();
			else if (key === 'Enter') run(row);
			else return;
		}
		event.preventDefault();
	};

	const flyoutMenu: Attachment<HTMLElement> = (node) => {
		identify(node, flyoutId(), 'menu');
		node.setAttribute('data-edytor-block-menu-flyout', '');
		const off = listen(node, 'mousedown', keepFocus);
		if (!returnToTrigger) return off;
		flyoutNode = node;
		$effect(focusFlyoutRow);
		return all(
			off,
			() => {
				if (flyoutNode === node) flyoutNode = null;
			},
			listen(node, 'keydown', (e: KeyboardEvent) => keydown(e, true))
		);
	};

	const keys: Attachment<HTMLElement> = (node) => {
		keysNode = node;
		$effect(() =>
			attribute(node, 'aria-controls', flyout && !returnToTrigger ? flyoutId() : pid())
		);
		return all(
			() => {
				if (keysNode === node) keysNode = null;
			},
			holdKeys(node, keydown, () => {
				const f = Boolean(flyout && !returnToTrigger);
				const row = f ? flyoutRows()[flyoutIndex] : rows()[index];
				return row && rowId(row, f);
			})
		);
	};

	const option = (i: number, isFlyout = false): Attachment<HTMLElement> => {
		const row = (isFlyout ? flyoutRows() : rows())[i];
		const { checked, submenu } = (row ?? {}) as BlockMenuAction;
		const color = row && 'field' in row;
		const on = color ? isCurrentColor(row) : checked;
		const extra: Partial<OptionState> = {};
		if (isFlyout && returnToTrigger && flyoutIndex === i) extra.tabindex = 0;
		if (on !== undefined) extra['aria-checked'] = on;
		if (submenu) {
			extra['aria-haspopup'] = 'menu';
			extra['aria-expanded'] = flyout === submenu;
			if (flyout === submenu) extra['aria-controls'] = flyoutId();
		}
		return optionAttachment(
			row ? rowId(row, isFlyout) : pid(`-${isFlyout ? 'flyout-' : ''}${i}`),
			color ? 'menuitemradio' : on === undefined ? 'menuitem' : 'menuitemcheckbox',
			(isFlyout ? flyoutIndex : index) === i,
			extra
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
			if (!v) closeFlyout(Boolean(flyoutFocused && block));
			else flyout = v;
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
			return pid();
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
			closeFlyout();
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
			reset(b, selected.length > 1 && selected.includes(b) ? selected : [b], a);
			query = '';
			index = flyoutIndex = 0;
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
