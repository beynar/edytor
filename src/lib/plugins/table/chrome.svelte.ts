import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import { autoScrollElement, dropTargetForElements } from '$lib/dnd/pragmatic.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { pin } from '$lib/surface/overlay.js';
import { rect as boxOf, styleOf } from '$lib/utils/dom.js';
import { jsonEquals } from '$lib/utils/json.js';
import { attribute, virtualAnchor, type MenuItemPayload } from '../chrome.js';
import { holdKeys, keysOf, listPopup, menuKey, optionAttachment } from '../list.svelte.js';
import { createBandDrag, bandKey } from '../bands.svelte.js';
import { all, listen } from '$lib/utils/listen.js';
import { dragSource, ghost } from '../blockHandles/dragPreview.js';
import {
	caretCell,
	deleteColumn,
	deleteRows,
	gridOf,
	insertColumn,
	insertRow,
	isFullWidth,
	moveColumn,
	moveRows,
	widthOf
} from './table.js';

type Kind = 'row' | 'column';

export type TableLayout = {
	table: string;
	left: number;
	top: number;
	width: number;
	height: number;
	rows: { id: string; top: number; height: number }[];
	columns: { id: string; left: number; width: number }[];
	view: { left: number; right: number };
	room: number;
	full: boolean;
};

type Drag = {
	table: string;
	column: number;
	from: number;
	at: number;
	width: number;
	max: number;
	slack: number;
	next: number | undefined;
	full: boolean;
	scale: number;
};

export type TableMove = { kind: Kind; table: string; id: string; gap: number | null };
export type TableMenu = { kind: Kind; table: string; id: string };
export type TableMenuRow = { id: string };
export type TableMenuItem = MenuItemPayload<TableMenuRow> & { disabled: boolean; danger: boolean };

export type TableGripPayload = {
	kind: Kind;
	id: string;
	index: number;
	expanded: boolean;
	dragging: boolean;
	toggle: () => void;
	grip: Attachment<HTMLElement>;
	chrome: TableChrome;
};

export type TableAddPayload = { kind: Kind; add: () => void };

const MOVE = Symbol('edytor table move');
const GUTTER = 32;
const px = (v: string | undefined) => Number.parseFloat(v ?? '') || 0;
const trackWidths = (g: HTMLElement, total = 0) => {
	const raw = styleOf(g)?.gridTemplateColumns ?? '';
	if (!raw.includes('fr')) return raw.split(/\s+/).map(Number.parseFloat).filter(Number.isFinite);
	const frs = raw.match(/[\d.]+(?=fr)/g)?.map(Number) ?? [];
	const sum = frs.reduce((a, b) => a + b, 0);
	return sum > 0 && total > 0 ? frs.map((w) => (w / sum) * total) : frs;
};
const gridNode = (t: Block | null | undefined) =>
	t?.node?.querySelector<HTMLElement>('[data-edytor-table-grid]');
const entriesOf = (t: Block): unknown[] => {
	const s = t.edytor.facade.blockDataOf(t.id)?.columns;
	return Array.isArray(s) ? s : [];
};
const entryIdx = (e: unknown[], id: string | undefined) =>
	e.findIndex((c) => (c as { id?: unknown } | null)?.id === id);

type Point = { clientX: number; clientY: number };

const round1 = (n: number) => Math.round(n * 10) / 10;
const dragW = (d: Drag, min: number) => {
	if (!d.full || d.next === undefined)
		return Math.max(min, Math.min(d.max, Math.round(d.width + d.at - d.from)));
	const pair = round1(d.width + d.next);
	const lo = Math.min(pair / 2, Math.max(1, round1(min * d.scale)));
	return round1(Math.max(lo, Math.min(pair - lo, d.width + (d.at - d.from) * d.scale)));
};
const nextW = (d: Drag, min: number) => {
	if (d.next === undefined) return undefined;
	if (d.full) return round1(d.width + d.next - dragW(d, min));
	return Math.max(Math.min(d.next, min), d.next - Math.max(0, dragW(d, min) - d.width - d.slack));
};

const widthsOf = (t: Block, def: number) => {
	const e = entriesOf(t);
	return (gridOf(t)?.columns ?? []).map((id) => widthOf(e[entryIdx(e, id)], def));
};

export const createTableChrome = (
	edytor: Edytor,
	columnWidth: number,
	minColumnWidth: number,
	fullWidth = true
) => {
	let hovered = $state<{ table: string; row: string | null; column: string | null } | null>(null);
	let menu = $state<TableMenu | null>(null);
	let layout = $state.raw<TableLayout | null>(null);
	let dragging = $state(false);
	let moving = $state<TableMove | null>(null);
	let index = $state(0);
	let cell: string | null = null;
	const band = createBandDrag<Drag>(edytor);
	const gripNodes: Partial<Record<Kind, HTMLElement>> = {};
	const gripsCache: Partial<Record<Kind, Attachment<HTMLElement>>> = {};
	const releases: (() => void)[] = [];
	const token = {};

	const listId = () => edytor.popups.idOf('table-menu');
	const rowId = (i: number) => edytor.popups.idOf(`table-menu-${i}`);
	const popup = listPopup(edytor, 'table-menu', 'menu', (node) => {
		const k = menu?.kind;
		if (!k) return null;
		node.setAttribute('data-edytor-table-menu', k);
		return {};
	});

	const block = (id: string | null | undefined): Block | null => {
		const b = id ? edytor.idToBlock.get(id) : undefined;
		return b?.isInTree && edytor.facade.isTable(b.id) ? b : null;
	};
	const tableId = () => band.drag?.table ?? moving?.table ?? menu?.table ?? hovered?.table ?? null;
	const shown = () =>
		band.drag !== null || moving !== null || (!edytor.readonly && !dragging && tableId() !== null);
	const inView = (x: number) => {
		const v = layout?.view;
		return !!v && x >= v.left - 1 && x <= v.right + 1;
	};
	const span = () => {
		if (!layout) return { left: 0, width: 0 };
		const left = Math.max(layout.left, layout.view.left);
		return {
			left,
			width: Math.max(0, Math.min(layout.left + layout.width, layout.view.right) - left)
		};
	};

	const sourceOf = (kind: Kind) => {
		const t = block(tableId());
		const grid = gridOf(t);
		const id = menu?.kind === kind ? menu.id : hovered?.[kind];
		const ids = kind === 'row' ? grid?.rows.map((r) => r.id) : grid?.columns;
		const i = id ? (ids?.indexOf(id) ?? -1) : -1;
		return t && grid && i >= 0 ? { table: t, grid, id: id!, index: i } : null;
	};

	const linesOf = (kind: Kind) => {
		const id = menu?.kind === kind ? menu.id : hovered?.[kind];
		const arr: { id: string }[] = (kind === 'row' ? layout?.rows : layout?.columns) ?? [];
		const i = arr.findIndex((x) => x.id === id);
		return i < 0 ? null : { layout: layout!, index: i, id: id! };
	};

	const rowsOf = (): { id: string; disabled: boolean; run: () => unknown }[] => {
		const kind = menu?.kind;
		const at = kind && sourceOf(kind);
		if (!at) return [];
		const { table: t, grid, id, index: i } = at;
		const row = kind === 'row';
		const b = edytor.idToBlock.get(id);
		const last = (row ? grid.rows : grid.columns).length - 1;
		const ins = (to: number) => (row ? insertRow(t, to, true) : insertColumn(t, to));
		const mov = (to: number) => (row ? moveRows(t, [b!], to) : moveColumn(t, id, to));
		const [pre, post, back, forth] = row
			? ['above', 'below', 'up', 'down']
			: ['left', 'right', 'left', 'right'];
		return [
			{ id: `insert-${pre}`, disabled: false, run: () => ins(i) },
			{ id: `insert-${post}`, disabled: false, run: () => ins(i + 1) },
			{ id: `move-${back}`, disabled: i === 0, run: () => mov(i - 1) },
			{ id: `move-${forth}`, disabled: i === last, run: () => mov(i + 1) },
			{
				id: `delete-${kind}`,
				disabled: false,
				run: () => (row ? deleteRows(t, [b!]) : deleteColumn(t, id))
			}
		];
	};

	const readLayout = (o: DOMRect): TableLayout | null => {
		const t = block(tableId());
		const grid = gridNode(t);
		const colsIds = gridOf(t)?.columns;
		if (!t || !grid?.isConnected || !colsIds) return null;
		const box = boxOf(grid);
		const ws = trackWidths(grid, box.width);
		const left = box.left - o.left;
		let x = left;
		const columns = colsIds.map((id, i) => {
			const width = ws[i] ?? columnWidth;
			x += width;
			return { id, left: x - width, width };
		});
		const rows = t.children.flatMap((r) => {
			const rc = r.node && boxOf(r.node);
			return rc ? [{ id: r.id, top: rc.top - o.top, height: rc.height }] : [];
		});
		const sc = grid.closest<HTMLElement>('[data-edytor-table-scroll]') ?? grid.parentElement;
		const inner = sc?.clientWidth ?? 0;
		const clip = inner > 0 ? boxOf(sc!) : undefined;
		const st = styleOf(grid);
		const at = clip ? clip.left + sc!.clientLeft - o.left : 0;
		return {
			table: t.id,
			left,
			top: box.top - o.top,
			width: Math.min(box.width, x - left) || box.width,
			height: box.height,
			rows,
			columns,
			view: clip ? { left: at, right: at + inner } : { left: -Infinity, right: Infinity },
			room: clip ? inner - px(st?.borderLeftWidth) - px(st?.borderRightWidth) : Infinity,
			full: isFullWidth(edytor.facade.blockDataOf(t.id), fullWidth)
		};
	};

	const resizeOf = (col: number, from: number, at: number): Drag | null => {
		const t = block(layout?.table);
		const ws = t ? widthsOf(t, columnWidth) : [];
		const width = ws[col];
		if (!layout || !t || width === undefined) return null;
		const next = ws[col + 1];
		const full = layout.full;
		if (full && next === undefined) return null;
		const total = ws.reduce((s, w) => s + w, 0);
		const slack = Math.max(0, layout.room - total);
		const gives = next === undefined ? 0 : next - Math.min(next, minColumnWidth);
		return {
			table: t.id,
			column: col,
			from,
			at,
			width,
			max: Math.floor(width + slack + gives),
			slack,
			next,
			full,
			scale: full && layout.width > 0 && Number.isFinite(layout.width) ? total / layout.width : 1
		};
	};

	const releaseResize = (d: Drag) => {
		const t = block(d.table);
		const cols = gridOf(t)?.columns;
		if (!t || !cols || cols[d.column] === undefined) return;
		const e = entriesOf(t);
		const items = t.edytor.facade.dataItemIds(t.id, ['columns']);
		const ops = [dragW(d, minColumnWidth), nextW(d, minColumnWidth)].flatMap((w, i) => {
			const at = entryIdx(e, cols[d.column + i]);
			const item = items[at];
			return at < 0 || item === undefined || w === undefined || w === widthOf(e[at], columnWidth)
				? []
				: [{ path: ['columns', item, 'width'], value: w }];
		});
		if (ops.length) edytor.patchData(t.id, ops);
	};

	const landingOf = (inp: Point | null) => {
		const m = moving;
		const t = block(m?.table);
		const grid = gridOf(t);
		const node = gridNode(t);
		const box = t?.node && boxOf(t.node);
		if (!m || !inp || !box || !grid || !node) return null;
		const { clientX: x, clientY: y } = inp;
		if (
			x < box.left - GUTTER ||
			x > box.right + GUTTER ||
			y < box.top - GUTTER ||
			y > box.bottom + GUTTER
		)
			return null;
		let gap = 0;
		let from: number;
		if (m.kind === 'row') {
			from = grid.rows.findIndex((r) => r.id === m.id);
			for (const r of grid.rows) {
				const rc = edytor.idToBlock.get(r.id)?.node;
				if (rc) {
					const b = boxOf(rc);
					if (y > b.top + b.height / 2) gap++;
				}
			}
		} else {
			from = grid.columns.indexOf(m.id);
			const nb = boxOf(node);
			let left = nb.left + px(styleOf(node)?.borderLeftWidth);
			for (const w of trackWidths(node, nb.width)) if (x > (left += w) - w / 2) gap++;
		}
		return from < 0 || gap === from || gap === from + 1
			? null
			: { gap, to: gap > from ? gap - 1 : gap };
	};

	const option = (i: number): Attachment<HTMLElement> =>
		optionAttachment(
			rowId(i),
			'menuitem',
			i === index,
			rowsOf()[i]?.disabled ? { 'aria-disabled': true } : {}
		);

	const close = () => {
		menu = null;
		edytor.overlay.invalidate();
		takeKeys(edytor);
	};

	const toggle = (kind: Kind) => {
		const src = sourceOf(kind);
		menu = menu?.kind === kind || !src ? null : { kind, table: src.table.id, id: src.id };
		if (menu)
			index = Math.max(
				0,
				rowsOf().findIndex((r) => !r.disabled)
			);
		edytor.overlay.invalidate();
	};

	const items = (): TableMenuItem[] =>
		rowsOf().map(({ id, disabled, run }, i) => ({
			item: { id },
			id: rowId(i),
			selected: i === index,
			disabled,
			danger: id.startsWith('delete'),
			run: () => {
				if (disabled) return;
				menu = hovered = null;
				takeKeys(edytor);
				run();
				edytor.overlay.invalidate();
			},
			select: () => {
				if (!disabled) index = i;
			},
			option: option(i)
		}));

	const keys: Attachment<HTMLElement> = (node) =>
		untrack(() => {
			if (!node.hasAttribute('tabindex')) node.tabIndex = -1;
			return holdKeys(
				node,
				(ev) => {
					if (ev.defaultPrevented || ev.isComposing) return;
					const its = items();
					if (
						menuKey(
							ev,
							{
								at: index,
								count: its.length,
								to: (i) => (index = i),
								pick: () => its[index]?.run(),
								close
							},
							{ usable: (i) => !its[i]!.disabled }
						)
					)
						ev.stopPropagation();
				},
				() => rowId(index)
			);
		});

	const gripOf = (kind: Kind): Attachment<HTMLElement> =>
		(gripsCache[kind] ??= (node) =>
			untrack(() => {
				node.setAttribute('aria-haspopup', 'menu');
				gripNodes[kind] = node;
				$effect(() => {
					const open = menu?.kind === kind;
					attribute(node, 'aria-expanded', String(open));
					attribute(node, 'aria-controls', open ? listId() : undefined);
					attribute(node, 'data-dragging', moving?.kind === kind ? 'true' : undefined);
				});
				const aim = (inp: Point | null) => {
					const m = moving;
					const gap = landingOf(inp)?.gap ?? null;
					if (!m || gap === m.gap) return;
					m.gap = gap;
					edytor.overlay.invalidate();
				};
				const off = all(
					listen(node, 'click', () => toggle(kind)),
					listen(
						node,
						'keydown',
						keysOf({ Escape: close, ArrowDown: () => menu?.kind !== kind && toggle(kind) }, true)
					),
					dragSource(node, {
						canDrag: () =>
							!edytor.readonly && edytor.dispatcher.permits() && sourceOf(kind) !== null,
						data: () => ({ [MOVE]: token }),
						id: () => {
							const s = sourceOf(kind);
							return (kind === 'row' ? s?.id : s?.table.id) ?? '';
						},
						begin: (ptr, setImg) => {
							const s = sourceOf(kind);
							const root = edytor.node;
							if (!s || !root) return;
							const { table: t, grid, id, index: idx } = s;
							menu = null;
							moving = { kind, table: t.id, id, gap: null };
							const ws =
								layout?.table === t.id && layout.columns.length === grid.columns.length
									? layout.columns.map((c) => c.width)
									: widthsOf(t, columnWidth);
							const cells = (
								kind === 'row' ? grid.rows[idx]!.cells : grid.rows.map((r) => r.cells[idx])
							).flatMap((cid) => (cid && edytor.idToBlock.get(cid)?.node) || []);
							ghost(setImg, root, cells, ptr, kind === 'row' ? ws : [ws[idx]!]);
							const ours = (d: Record<string | symbol, unknown>) => d[MOVE] === token;
							releases.push(
								dropTargetForElements({
									element: node.ownerDocument.body,
									canDrop: ({ source }) => ours(source.data),
									onDragEnter: ({ location }) => aim(location.current.input),
									onDrag: ({ location }) => aim(location.current.input),
									onDragLeave: () => aim(null),
									onDrop: ({ location }) => {
										const m = moving;
										const land = landingOf(location.current.input);
										const tbl = block(m?.table);
										if (!m) return;
										m.gap = null;
										if (!land || !tbl) return;
										if (m.kind === 'row') {
											const row = edytor.idToBlock.get(m.id);
											if (row) moveRows(tbl, [row], land.to);
										} else moveColumn(tbl, m.id, land.to);
										takeKeys(edytor);
									}
								})
							);
							const sc = t.node?.querySelector<HTMLElement>('[data-edytor-table-scroll]');
							if (sc) releases.push(autoScrollElement(sc, ours));
							edytor.overlay.invalidate();
						},
						end: () => {
							for (const rel of releases.splice(0)) rel();
							moving = null;
							edytor.overlay.invalidate();
						}
					})
				);
				return () => {
					off();
					if (gripNodes[kind] === node) delete gripNodes[kind];
				};
			}));

	const anchor = virtualAnchor(
		() => (menu ? gripNodes[menu.kind]?.getBoundingClientRect() : undefined),
		() => (menu ? gripNodes[menu.kind] : undefined)
	);

	return {
		edytor,
		band,
		columnWidth,
		minColumnWidth,
		fullWidth,
		popup,
		anchor,
		rowId,
		option,
		keys,
		gripOf,
		toggle,
		close,
		block,
		inView,
		get readonly() {
			return edytor.readonly;
		},
		get listId() {
			return listId();
		},
		get index() {
			return index;
		},
		set index(v: number) {
			index = v;
		},
		move: (step: number) => {
			const c = rowsOf().length;
			if (c) index = (index + step + c) % c;
			return c > 0;
		},
		get hovered() {
			return hovered;
		},
		set hovered(v) {
			hovered = v;
		},
		get menu() {
			return menu;
		},
		set menu(v) {
			menu = v;
		},
		get layout() {
			return layout;
		},
		set layout(v) {
			layout = v;
		},
		get dragging() {
			return dragging;
		},
		set dragging(v: boolean) {
			dragging = v;
		},
		get moving() {
			return moving;
		},
		set moving(v) {
			moving = v;
		},
		get cell() {
			return cell;
		},
		set cell(v) {
			cell = v;
		},
		get drag() {
			return band.drag;
		},
		get table() {
			return tableId();
		},
		get shown() {
			return shown();
		},
		get isOpen() {
			return menu !== null;
		},
		get items() {
			return items();
		},
		get grips(): { kind: Kind; id: string; index: number; x: number; y: number }[] {
			const row = linesOf('row');
			const col = linesOf('column');
			const r = row?.layout.rows[row.index];
			const c = col?.layout.columns[col.index];
			const x = c ? c.left + c.width / 2 : 0;
			return [
				...(row && r
					? [{ ...row, kind: 'row' as const, x: span().left, y: r.top + r.height / 2 }]
					: []),
				...(col && (moving?.kind === 'column' || inView(x))
					? [{ ...col, kind: 'column' as const, x, y: col.layout.top }]
					: [])
			];
		},
		get bars(): { kind: Kind; left: number; top: number; width?: number; height?: number }[] {
			if (!layout) return [];
			const { left, width } = span();
			const right = layout.left + layout.width;
			return [
				{ kind: 'row', left, top: layout.top + layout.height + 2, width },
				...(inView(right)
					? [{ kind: 'column' as const, left: right + 2, top: layout.top, height: layout.height }]
					: [])
			];
		},
		get line() {
			const m = moving;
			const gap = m?.gap ?? null;
			if (!m || gap === null || !layout) return null;
			const row = m.kind === 'row';
			const ls = row ? layout.rows : layout.columns.map((c) => ({ top: c.left, height: c.width }));
			const last = ls.at(-1);
			const at = ls[gap]?.top ?? (last && last.top + last.height);
			if (at === undefined) return null;
			return row
				? { kind: m.kind, gap, left: span().left, top: at - 2, width: span().width }
				: inView(at)
					? { kind: m.kind, gap, left: at - 2, top: layout.top, height: layout.height }
					: null;
		},
		track: () => {
			if (edytor.selection.value.kind === 'text') cell = caretCell(edytor)?.id ?? null;
		},
		width: (table: string, i: number, col: unknown): number => {
			const d = band.drag;
			const at = d?.table === table ? i - d.column : -1;
			const p =
				at === 0 ? dragW(d!, minColumnWidth) : at === 1 ? nextW(d!, minColumnWidth) : undefined;
			return p ?? widthOf(col, columnWidth);
		},
		hover: (target: EventTarget | null) => {
			if (moving) return;
			const el = target instanceof Element ? target : null;
			const c = el?.closest<HTMLElement>('[data-edytor-table-cell], [data-edytor-table-pad]');
			const t = el?.closest<HTMLElement>('[data-edytor-table]')?.dataset.edytorId;
			const grid = gridOf(block(t));
			const next =
				t && grid
					? {
							table: t,
							row: c?.closest<HTMLElement>('[data-edytor-table-row]')?.dataset.edytorId ?? null,
							column: grid.columns[Number(c?.dataset.edytorColumn)] ?? null
						}
					: null;
			if (jsonEquals(next, hovered) || (!next && menu)) return;
			hovered = next;
			edytor.overlay.invalidate();
		},
		leave: (to: EventTarget | null) => {
			const n = to instanceof Node ? to : null;
			if (n && (edytor.overlay.layer?.contains(n) || edytor.node?.contains(n))) return;
			if (!menu && !band.drag && !moving) hovered = null;
			edytor.overlay.invalidate();
		},
		measure: (host: HTMLElement, origin: DOMRect) => {
			const next = shown() ? readLayout(origin) : null;
			return () => {
				pin(host);
				if (!jsonEquals(next, layout)) layout = next;
			};
		},
		add: (kind: Kind) => {
			const t = block(tableId());
			const g = gridOf(t);
			if (!t || !g) return;
			takeKeys(edytor);
			if (kind === 'row') insertRow(t, g.rows.length, true);
			else insertColumn(t, g.columns.length);
		},
		start: (event: PointerEvent | MouseEvent, column: number) => {
			const d = band.drag ? null : resizeOf(column, event.clientX, event.clientX);
			const w = layout?.columns[column]?.width;
			if (!d || w === undefined) return;
			band.start(
				event,
				d.full ? d : { ...d, width: w, max: Math.max(d.max, w) },
				(res) => res && releaseResize(res)
			);
		},
		key: (event: KeyboardEvent, column: number) => {
			const step = bandKey(edytor, band, event, { ArrowLeft: -1, ArrowRight: 1 });
			const d = step && resizeOf(column, 0, step * (event.shiftKey ? 32 : 8));
			if (d) releaseResize(d);
		}
	};
};

export type TableChrome = ReturnType<typeof createTableChrome>;
