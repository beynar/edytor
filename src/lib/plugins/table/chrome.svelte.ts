import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import { autoScrollFor } from '$lib/dnd/autoScroll.js';
import { dropTargetForElements, elementScrollers } from '$lib/dnd/pragmatic.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { pin } from '$lib/surface/overlay.js';
import { attribute, virtualAnchor, type MenuItemPayload } from '../chrome.js';
import { ChromeList, holdKeys, keysOf, menuKey, optionAttachment } from '../list.svelte.js';
import { BandDrag, bandKey } from '../bands.svelte.js';
import { all, listen } from '$lib/utils/listen.js';
import { dragSource, ghost } from '../blockHandles/dragPreview.js';
import {
	caretCell,
	deleteColumn,
	deleteRows,
	gridOf,
	insertColumn,
	insertRow,
	moveColumn,
	moveRows,
	widthOf
} from './table.js';

type Kind = 'row' | 'column';

/** @internal */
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
};

/** @internal */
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
const styleOf = (n: HTMLElement) => n.ownerDocument.defaultView?.getComputedStyle(n);
const px = (v: string | undefined) => Number.parseFloat(v ?? '') || 0;
const boxOf = (el: Element) => el.getBoundingClientRect();
const trackWidths = (g: HTMLElement) =>
	(styleOf(g)?.gridTemplateColumns ?? '').split(/\s+/).map(Number.parseFloat).filter(Number.isFinite);
const gridNode = (t: Block | null | undefined) =>
	t?.node?.querySelector<HTMLElement>('[data-edytor-table-grid]');
const entriesOf = (t: Block): unknown[] => {
	const s = t.edytor.facade.blockDataOf(t.id)?.columns;
	return Array.isArray(s) ? s : [];
};
const entryIdx = (e: unknown[], id: string | undefined) =>
	e.findIndex((c) => (c as { id?: unknown } | null)?.id === id);

type Point = { clientX: number; clientY: number };

const dragW = (d: Drag, min: number) => Math.max(min, Math.min(d.max, Math.round(d.width + d.at - d.from)));
const nextW = (d: Drag, min: number) =>
	d.next === undefined
		? undefined
		: Math.max(Math.min(d.next, min), d.next - Math.max(0, dragW(d, min) - d.width - d.slack));

const widthsOf = (t: Block, def: number) => {
	const e = entriesOf(t);
	return (gridOf(t)?.columns ?? []).map((id) => widthOf(e[entryIdx(e, id)], def));
};

const sourceOf = (c: TableChrome, kind: Kind) => {
	const table = c.block(c.table);
	const grid = gridOf(table);
	const id = c.menu?.kind === kind ? c.menu.id : c.hovered?.[kind];
	const ids = kind === 'row' ? grid?.rows.map((r) => r.id) : grid?.columns;
	const index = id ? (ids?.indexOf(id) ?? -1) : -1;
	return table && grid && index >= 0 ? { table, grid, id: id!, index } : null;
};

const linesOf = (c: TableChrome, kind: Kind) => {
	const l = c.layout;
	const id = c.menu?.kind === kind ? c.menu.id : c.hovered?.[kind];
	const arr: { id: string }[] = (kind === 'row' ? l?.rows : l?.columns) ?? [];
	const index = arr.findIndex((x) => x.id === id);
	return index < 0 ? null : { layout: l!, index, id: id! };
};

const rowsOf = (c: TableChrome): { id: string; disabled: boolean; run: () => unknown }[] => {
	const kind = c.menu?.kind;
	const at = kind && sourceOf(c, kind);
	if (!at) return [];
	const { table, grid, id, index } = at;
	const row = kind === 'row';
	const b = c.edytor.idToBlock.get(id);
	const last = (row ? grid.rows : grid.columns).length - 1;
	const ins = (to: number) => (row ? insertRow(table, to, true) : insertColumn(table, to));
	const mov = (to: number) => (row ? moveRows(table, [b!], to) : moveColumn(table, id, to));
	const [pre, post, back, forth] = row
		? ['above', 'below', 'up', 'down']
		: ['left', 'right', 'left', 'right'];
	return [
		{ id: `insert-${pre}`, disabled: false, run: () => ins(index) },
		{ id: `insert-${post}`, disabled: false, run: () => ins(index + 1) },
		{ id: `move-${back}`, disabled: index === 0, run: () => mov(index - 1) },
		{ id: `move-${forth}`, disabled: index === last, run: () => mov(index + 1) },
		{
			id: `delete-${kind}`,
			disabled: false,
			run: () => (row ? deleteRows(table, [b!]) : deleteColumn(table, id))
		}
	];
};

const readLayout = (c: TableChrome, o: DOMRect): TableLayout | null => {
	const table = c.block(c.table);
	const grid = gridNode(table);
	const colsIds = gridOf(table)?.columns;
	if (!table || !grid?.isConnected || !colsIds) return null;
	const box = boxOf(grid);
	const ws = trackWidths(grid);
	const left = box.left - o.left;
	let x = left;
	const columns = colsIds.map((id, i) => {
		const width = ws[i] ?? c.columnWidth;
		x += width;
		return { id, left: x - width, width };
	});
	const rows = table.children.flatMap((r) => {
		const rc = r.node && boxOf(r.node);
		return rc ? [{ id: r.id, top: rc.top - o.top, height: rc.height }] : [];
	});
	const sc = grid.closest<HTMLElement>('[data-edytor-table-scroll]') ?? grid.parentElement;
	const inner = sc?.clientWidth ?? 0;
	const clip = inner > 0 ? boxOf(sc!) : undefined;
	const st = styleOf(grid);
	const at = clip ? clip.left + sc!.clientLeft - o.left : 0;
	return {
		table: table.id,
		left,
		top: box.top - o.top,
		width: Math.min(box.width, x - left) || box.width,
		height: box.height,
		rows,
		columns,
		view: clip ? { left: at, right: at + inner } : { left: -Infinity, right: Infinity },
		room: clip ? inner - px(st?.borderLeftWidth) - px(st?.borderRightWidth) : Infinity
	};
};

const resizeOf = (c: TableChrome, col: number, from: number, at: number): Drag | null => {
	const l = c.layout;
	const t = c.block(l?.table);
	const ws = t ? widthsOf(t, c.columnWidth) : [];
	const width = ws[col];
	if (!l || !t || width === undefined) return null;
	const next = ws[col + 1];
	const slack = Math.max(0, l.room - ws.reduce((s, w) => s + w, 0));
	const gives = next === undefined ? 0 : next - Math.min(next, c.minColumnWidth);
	return { table: t.id, column: col, from, at, width, max: Math.floor(width + slack + gives), slack, next };
};

const releaseResize = (c: TableChrome, d: Drag) => {
	const t = c.block(d.table);
	const cols = gridOf(t)?.columns;
	if (!t || !cols || cols[d.column] === undefined) return;
	const e = entriesOf(t);
	const items = t.edytor.facade.dataItemIds(t.id, ['columns']);
	const ops = [dragW(d, c.minColumnWidth), nextW(d, c.minColumnWidth)].flatMap((w, i) => {
		const at = entryIdx(e, cols[d.column + i]);
		const item = items[at];
		return at < 0 || item === undefined || w === undefined || w === widthOf(e[at], c.columnWidth)
			? []
			: [{ path: ['columns', item, 'width'], value: w }];
	});
	if (ops.length) c.edytor.patchData(t.id, ops);
};

const landingOf = (c: TableChrome, inp: Point | null) => {
	const m = c.moving;
	const t = c.block(m?.table);
	const grid = gridOf(t);
	const node = gridNode(t);
	const box = t?.node && boxOf(t.node);
	if (!m || !inp || !box || !grid || !node) return null;
	const { clientX: x, clientY: y } = inp;
	if (x < box.left - GUTTER || x > box.right + GUTTER || y < box.top - GUTTER || y > box.bottom + GUTTER)
		return null;
	let gap = 0;
	let from: number;
	if (m.kind === 'row') {
		from = grid.rows.findIndex((r) => r.id === m.id);
		for (const r of grid.rows) {
			const rc = c.edytor.idToBlock.get(r.id)?.node;
			if (rc) {
				const b = boxOf(rc);
				if (y > b.top + b.height / 2) gap++;
			}
		}
	} else {
		from = grid.columns.indexOf(m.id);
		let left = boxOf(node).left + px(styleOf(node)?.borderLeftWidth);
		for (const w of trackWidths(node)) if (x > (left += w) - w / 2) gap++;
	}
	return from < 0 || gap === from || gap === from + 1 ? null : { gap, to: gap > from ? gap - 1 : gap };
};

export class TableChrome extends ChromeList {
	/** @internal */ hovered = $state<{ table: string; row: string | null; column: string | null } | null>(null);
	menu = $state<TableMenu | null>(null);
	/** @internal */ layout = $state.raw<TableLayout | null>(null);
	/** @internal */ dragging = $state(false);
	/** @internal */ band: BandDrag<Drag>;
	/** @internal */ moving = $state<TableMove | null>(null);
	/** @internal */ cell: string | null = null;
	#gripNodes: Partial<Record<Kind, HTMLElement>> = {};
	#grips: Partial<Record<Kind, Attachment<HTMLElement>>> = {};
	#releases: (() => void)[] = [];

	constructor(
		edytor: Edytor,
		/** @internal */ readonly columnWidth: number,
		/** @internal */ readonly minColumnWidth: number
	) {
		super(edytor, 'table-menu', 'menu', (node) => {
			const k = this.menu?.kind;
			if (!k) return null;
			node.setAttribute('data-edytor-table-menu', k);
			return {};
		});
		this.band = new BandDrag(edytor);
	}

	protected get count() {
		return rowsOf(this).length;
	}
	/** @internal */ get drag() {
		return this.band.drag;
	}
	/** @internal */ get table(): string | null {
		return this.drag?.table ?? this.moving?.table ?? this.menu?.table ?? this.hovered?.table ?? null;
	}
	/** @internal */ track = () => {
		if (this.edytor.selection.value.kind === 'text') this.cell = caretCell(this.edytor)?.id ?? null;
	};
	/** @internal */ get shown() {
		return this.drag !== null || this.moving !== null || (!this.readonly && !this.dragging && this.table !== null);
	}
	/** @internal */ block = (id: string | null | undefined): Block | null => {
		const b = id ? this.edytor.idToBlock.get(id) : undefined;
		return b?.isInTree && this.edytor.facade.isTable(b.id) ? b : null;
	};
	/** @internal */ inView = (x: number) => {
		const v = this.layout?.view;
		return !!v && x >= v.left - 1 && x <= v.right + 1;
	};
	/** @internal */ get span() {
		const l = this.layout;
		if (!l) return { left: 0, width: 0 };
		const left = Math.max(l.left, l.view.left);
		return { left, width: Math.max(0, Math.min(l.left + l.width, l.view.right) - left) };
	}
	/** @internal */ get grips(): { kind: Kind; id: string; index: number; x: number; y: number }[] {
		const row = linesOf(this, 'row');
		const col = linesOf(this, 'column');
		const r = row?.layout.rows[row.index];
		const c = col?.layout.columns[col.index];
		const x = c ? c.left + c.width / 2 : 0;
		return [
			...(row && r ? [{ ...row, kind: 'row' as const, x: this.span.left, y: r.top + r.height / 2 }] : []),
			...(col && (this.moving?.kind === 'column' || this.inView(x))
				? [{ ...col, kind: 'column' as const, x, y: col.layout.top }]
				: [])
		];
	}
	/** @internal */ get bars(): { kind: Kind; left: number; top: number; width?: number; height?: number }[] {
		const l = this.layout;
		if (!l) return [];
		const { left, width } = this.span;
		const right = l.left + l.width;
		return [
			{ kind: 'row', left, top: l.top + l.height + 2, width },
			...(this.inView(right) ? [{ kind: 'column' as const, left: right + 2, top: l.top, height: l.height }] : [])
		];
	}

	readonly anchor = virtualAnchor(
		() => (this.menu ? this.#gripNodes[this.menu.kind]?.getBoundingClientRect() : undefined),
		() => (this.menu ? this.#gripNodes[this.menu.kind] : undefined)
	);

	/** @internal */ get line() {
		const m = this.moving;
		const gap = m?.gap ?? null;
		const l = this.layout;
		if (!m || gap === null || !l) return null;
		const row = m.kind === 'row';
		const ls = row ? l.rows : l.columns.map((c) => ({ top: c.left, height: c.width }));
		const last = ls.at(-1);
		const at = ls[gap]?.top ?? (last && last.top + last.height);
		if (at === undefined) return null;
		return row
			? { kind: m.kind, gap, left: this.span.left, top: at - 2, width: this.span.width }
			: this.inView(at)
				? { kind: m.kind, gap, left: at - 2, top: l.top, height: l.height }
				: null;
	}

	/** @internal */ width = (table: string, index: number, col: unknown): number => {
		const d = this.drag;
		const at = d?.table === table ? index - d.column : -1;
		const p = at === 0 ? dragW(d!, this.minColumnWidth) : at === 1 ? nextW(d!, this.minColumnWidth) : undefined;
		return p ?? widthOf(col, this.columnWidth);
	};

	/** @internal */ hover = (target: EventTarget | null) => {
		if (this.moving) return;
		const el = target instanceof Element ? target : null;
		const cell = el?.closest<HTMLElement>('[data-edytor-table-cell], [data-edytor-table-pad]');
		const table = el?.closest<HTMLElement>('[data-edytor-table]')?.dataset.edytorId;
		const grid = gridOf(this.block(table));
		const next =
			table && grid
				? {
						table,
						row: cell?.closest<HTMLElement>('[data-edytor-table-row]')?.dataset.edytorId ?? null,
						column: grid.columns[Number(cell?.dataset.edytorColumn)] ?? null
					}
				: null;
		if (JSON.stringify(next) === JSON.stringify(this.hovered) || (!next && this.menu)) return;
		this.hovered = next;
		this.edytor.overlay.invalidate();
	};

	/** @internal */ leave = (to: EventTarget | null) => {
		const n = to instanceof Node ? to : null;
		const e = this.edytor;
		if (n && (e.overlay.layer?.contains(n) || e.node?.contains(n))) return;
		if (!this.menu && !this.drag && !this.moving) this.hovered = null;
		e.overlay.invalidate();
	};

	/** @internal */ measure = (host: HTMLElement, origin: DOMRect) => {
		const layout = this.shown ? readLayout(this, origin) : null;
		return () => {
			pin(host);
			if (JSON.stringify(layout) !== JSON.stringify(this.layout)) this.layout = layout;
		};
	};

	toggle = (kind: Kind) => {
		const src = sourceOf(this, kind);
		this.menu = this.menu?.kind === kind || !src ? null : { kind, table: src.table.id, id: src.id };
		if (this.menu) this.index = Math.max(0, rowsOf(this).findIndex((r) => !r.disabled));
		this.edytor.overlay.invalidate();
	};

	get isOpen() {
		return this.menu !== null;
	}

	close = () => {
		this.menu = null;
		this.edytor.overlay.invalidate();
		takeKeys(this.edytor);
	};

	get items(): TableMenuItem[] {
		return rowsOf(this).map(({ id, disabled, run }, i) => ({
			item: { id },
			id: this.rowId(i),
			selected: i === this.index,
			disabled,
			danger: id.startsWith('delete'),
			run: () => {
				if (disabled) return;
				this.menu = this.hovered = null;
				takeKeys(this.edytor);
				run();
				this.edytor.overlay.invalidate();
			},
			select: () => {
				if (!disabled) this.index = i;
			},
			option: this.option(i)
		}));
	}

	option(index: number): Attachment<HTMLElement> {
		return optionAttachment(
			this.rowId(index),
			'menuitem',
			index === this.index,
			rowsOf(this)[index]?.disabled ? { 'aria-disabled': true } : {}
		);
	}

	keys: Attachment<HTMLElement> = (node) =>
		untrack(() => {
			if (!node.hasAttribute('tabindex')) node.tabIndex = -1;
			return holdKeys(
				node,
				(ev) => {
					if (ev.defaultPrevented || ev.isComposing) return;
					const items = this.items;
					if (
						menuKey(
							ev,
							{
								at: this.index,
								count: items.length,
								to: (i) => (this.index = i),
								pick: () => items[this.index]?.run(),
								close: this.close
							},
							{ usable: (i) => !items[i]!.disabled }
						)
					)
						ev.stopPropagation();
				},
				() => this.rowId(this.index)
			);
		});

	gripOf = (kind: Kind): Attachment<HTMLElement> =>
		(this.#grips[kind] ??= (node) =>
			untrack(() => {
				node.setAttribute('aria-haspopup', 'menu');
				this.#gripNodes[kind] = node;
				$effect(() => {
					const open = this.menu?.kind === kind;
					attribute(node, 'aria-expanded', String(open));
					attribute(node, 'aria-controls', open ? this.listId : undefined);
					attribute(node, 'data-dragging', this.moving?.kind === kind ? 'true' : undefined);
				});
				const aim = (inp: Point | null) => {
					const m = this.moving;
					const gap = landingOf(this, inp)?.gap ?? null;
					if (!m || gap === m.gap) return;
					m.gap = gap;
					this.edytor.overlay.invalidate();
				};
				const off = all(
					listen(node, 'click', () => this.toggle(kind)),
					listen(
						node,
						'keydown',
						keysOf({ Escape: this.close, ArrowDown: () => this.menu?.kind !== kind && this.toggle(kind) }, true)
					),
					dragSource(node, {
						canDrag: () =>
							!this.edytor.readonly && this.edytor.dispatcher.permits() && sourceOf(this, kind) !== null,
						data: () => ({ [MOVE]: this }),
						id: () => {
							const s = sourceOf(this, kind);
							return (kind === 'row' ? s?.id : s?.table.id) ?? '';
						},
						begin: (ptr, setImg) => {
							const s = sourceOf(this, kind);
							const root = this.edytor.node;
							if (!s || !root) return;
							const { table, grid, id, index } = s;
							this.menu = null;
							this.moving = { kind, table: table.id, id, gap: null };
							const ws = widthsOf(table, this.columnWidth);
							const cells = (kind === 'row' ? grid.rows[index]!.cells : grid.rows.map((r) => r.cells[index])).flatMap(
								(cid) => (cid && this.edytor.idToBlock.get(cid)?.node) || []
							);
							ghost(setImg, root, cells, ptr, kind === 'row' ? ws : [ws[index]!]);
							const ours = (d: Record<string | symbol, unknown>) => d[MOVE] === this;
							this.#releases.push(
								dropTargetForElements({
									element: node.ownerDocument.body,
									canDrop: ({ source }) => ours(source.data),
									onDragEnter: ({ location }) => aim(location.current.input),
									onDrag: ({ location }) => aim(location.current.input),
									onDragLeave: () => aim(null),
									onDrop: ({ location }) => {
										const m = this.moving;
										const land = landingOf(this, location.current.input);
										const t = this.block(m?.table);
										if (!m) return;
										m.gap = null;
										if (!land || !t) return;
										if (m.kind === 'row') {
											const row = this.edytor.idToBlock.get(m.id);
											if (row) moveRows(t, [row], land.to);
										} else moveColumn(t, m.id, land.to);
										takeKeys(this.edytor);
									}
								})
							);
							const sc = table.node?.querySelector<HTMLElement>('[data-edytor-table-scroll]');
							if (sc) this.#releases.push(autoScrollFor(sc, elementScrollers(ours)));
							this.edytor.overlay.invalidate();
						},
						end: () => {
							for (const rel of this.#releases.splice(0)) rel();
							this.moving = null;
							this.edytor.overlay.invalidate();
						}
					})
				);
				return () => {
					off();
					if (this.#gripNodes[kind] === node) delete this.#gripNodes[kind];
				};
			}));

	/** @internal */ add = (kind: Kind) => {
		const t = this.block(this.table);
		const g = gridOf(t);
		if (!t || !g) return;
		takeKeys(this.edytor);
		if (kind === 'row') insertRow(t, g.rows.length, true);
		else insertColumn(t, g.columns.length);
	};

	/** @internal */ start = (event: PointerEvent | MouseEvent, column: number) => {
		const d = this.band.drag ? null : resizeOf(this, column, event.clientX, event.clientX);
		const shown = this.layout?.columns[column]?.width;
		if (!d || shown === undefined) return;
		this.band.start(
			event,
			{ ...d, width: shown, max: Math.max(d.max, shown) },
			(res) => res && releaseResize(this, res)
		);
	};

	/** @internal */ key = (event: KeyboardEvent, column: number) => {
		const step = bandKey(this.edytor, this.band, event, { ArrowLeft: -1, ArrowRight: 1 });
		const d = step && resizeOf(this, column, 0, step * (event.shiftKey ? 32 : 8));
		if (d) releaseResize(this, d);
	};
}
