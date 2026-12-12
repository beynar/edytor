<script module lang="ts">
	/** A table menu row's icon, by its id. */
	export const TABLE_ICONS: Record<string, string> = {
		'insert-above': 'action.up',
		'insert-below': 'action.down',
		'move-up': 'action.up',
		'move-down': 'action.down',
		'insert-left': 'table.left',
		'insert-right': 'table.right',
		'move-left': 'table.left',
		'move-right': 'table.right',
		'delete-row': 'action.delete',
		'delete-column': 'action.delete'
	};
</script>

<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import {
		addTableColumn,
		addTableRow,
		deleteTableColumn,
		deleteTableRow,
		mergeTableCells,
		moveTableColumn,
		moveTableRow,
		splitTableCell,
		type BlockId,
		type Editor
	} from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { float } from './float.js';
	import { iconOf } from './icons.js';
	import { keepFocus } from './keepFocus.js';
	import { css } from './ui.js';
	import { words } from './words.svelte.js';

	/**
	 * Notion's table chrome, wired to v9's headless table commands:
	 * row/column grip (`mode="grip"`), row/column menu (`mode="menu"`), or
	 * `+` add button (`mode="add"`).
	 */
	let {
		editor,
		tableId,
		tableEl = null,
		rowId,
		rowIndex = 0,
		colIndex = 0,
		kind = 'row',
		mode = 'menu',
		anchor = null,
		host = null,
		canMerge = false,
		canSplit = false,
		onOpenMenu,
		onDragChange,
		onClose
	}: {
		editor: Editor;
		tableId: BlockId;
		tableEl?: HTMLElement | null;
		rowId?: BlockId;
		rowIndex?: number;
		colIndex?: number;
		kind?: 'row' | 'column';
		mode?: 'grip' | 'menu' | 'add' | 'span';
		anchor?: Element | VirtualElement | null;
		host?: HTMLElement | null;
		canMerge?: boolean;
		canSplit?: boolean;
		onOpenMenu?: (trigger: HTMLElement) => void;
		onDragChange?: (dragging: boolean) => void;
		onClose?: () => void;
	} = $props();

	let spanBarEl = $state<HTMLElement | null>(null);
	$effect(() => {
		if (mode !== 'span' || !host) return;
		const onHostKey = (e: KeyboardEvent) => {
			if (e.altKey && e.key === 'F10' && spanBarEl) {
				e.preventDefault();
				spanBarEl.querySelector<HTMLElement>('button')?.focus();
			}
		};
		host.addEventListener('keydown', onHostKey);
		return () => host.removeEventListener('keydown', onHostKey);
	});

	let selectedIndex = $state(0);
	let dragging = $state(false);
	let suppressClick = false;

	const startGripDrag = (event: PointerEvent) => {
		if (event.button !== 0 || editor.readonly || !tableEl) return;
		const doc = tableEl.ownerDocument;
		const startX = event.clientX;
		const startY = event.clientY;
		const sourceIdx = kind === 'column' ? colIndex : rowIndex;
		let active = false;
		let dropSlot = -1;
		let lineEl: HTMLElement | null = null;
		const dimmedEls: HTMLElement[] = [];

		const cleanup = (commit: boolean) => {
			doc.removeEventListener('pointermove', onMove);
			doc.removeEventListener('pointerup', onUp);
			doc.removeEventListener('pointercancel', onCancel);
			doc.removeEventListener('keydown', onKey);
			lineEl?.remove();
			lineEl = null;
			for (const el of dimmedEls.splice(0)) el.style.removeProperty('opacity');
			doc.body?.style.removeProperty('user-select');
			doc.body?.style.removeProperty('cursor');
			if (active) {
				active = false;
				dragging = false;
				onDragChange?.(false);
				suppressClick = true;
				setTimeout(() => {
					suppressClick = false;
				}, 100);
				if (commit && dropSlot >= 0 && dropSlot !== sourceIdx && dropSlot !== sourceIdx + 1) {
					if (kind === 'column') moveTableColumn(editor, tableId, sourceIdx, dropSlot);
					else moveTableRow(editor, tableId, sourceIdx, dropSlot);
				}
			}
		};

		const onMove = (e: PointerEvent) => {
			if (!active) {
				if (Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
				active = true;
				dragging = true;
				onDragChange?.(true);
				doc.body?.style.setProperty('user-select', 'none');
				doc.body?.style.setProperty('cursor', 'grabbing');
				try {
					doc.getSelection()?.removeAllRanges();
				} catch {
					// Ignore selection errors
				}
				const rows = Array.from(
					tableEl.querySelectorAll<HTMLElement>('[data-edytor-type="tableRow"]')
				);
				if (kind === 'column') {
					for (const r of rows) {
						const cell = r.querySelectorAll<HTMLElement>('[data-edytor-type="tableCell"]')[
							sourceIdx
						];
						if (cell) {
							cell.style.opacity = '0.45';
							dimmedEls.push(cell);
						}
					}
				} else if (rows[sourceIdx]) {
					const rCells = rows[sourceIdx]!.querySelectorAll<HTMLElement>(
						'[data-edytor-type="tableCell"]:not([data-edytor-table-covered="true"])'
					);
					for (const c of rCells) {
						c.style.opacity = '0.45';
						dimmedEls.push(c);
					}
				}
				lineEl = doc.createElement('div');
				lineEl.setAttribute('data-edytor-table-drop-line', kind);
				doc.body?.appendChild(lineEl);
			}

			const tr = tableEl.getBoundingClientRect();
			const rows = Array.from(
				tableEl.querySelectorAll<HTMLElement>('[data-edytor-type="tableRow"]')
			);
			if (!rows.length || !lineEl) return;

			const pad = 48;
			const outside =
				e.clientX < tr.left - pad ||
				e.clientX > tr.right + pad ||
				e.clientY < tr.top - pad ||
				e.clientY > tr.bottom + pad;
			if (outside) {
				dropSlot = -1;
				lineEl.style.display = 'none';
				return;
			}

			if (kind === 'column') {
				const gridEl = tableEl.querySelector<HTMLElement>('[data-edytor-table-grid]');
				const rawTracks = gridEl
					? (doc.defaultView?.getComputedStyle?.(gridEl).gridTemplateColumns ?? '')
							.split(/\s+/)
							.map(parseFloat)
							.filter((v) => Number.isFinite(v) && v > 0)
					: [];
				const boundaries: number[] = [];
				if (gridEl && rawTracks.length) {
					const gr = gridEl.getBoundingClientRect();
					let acc = gr.left;
					boundaries.push(acc);
					for (const w of rawTracks) {
						acc += w;
						boundaries.push(acc);
					}
				} else {
					const firstCells = Array.from(
						rows[0]!.querySelectorAll<HTMLElement>('[data-edytor-type="tableCell"]')
					);
					if (!firstCells.length) return;
					const rects = firstCells.map((c) => c.getBoundingClientRect());
					boundaries.push(rects[0]!.left);
					for (let i = 0; i < rects.length - 1; i++) {
						boundaries.push((rects[i]!.right + rects[i + 1]!.left) / 2);
					}
					boundaries.push(rects[rects.length - 1]!.right);
				}
				let bestSlot = 0;
				let bestDist = Infinity;
				for (let i = 0; i < boundaries.length; i++) {
					const d = Math.abs(e.clientX - boundaries[i]!);
					if (d < bestDist) {
						bestDist = d;
						bestSlot = i;
					}
				}
				dropSlot = bestSlot;
				if (bestSlot === sourceIdx || bestSlot === sourceIdx + 1) {
					lineEl.style.display = 'none';
					return;
				}
				const x = boundaries[bestSlot]!;
				lineEl.style.cssText =
					`position:fixed;display:block;left:${x - 2}px;top:${tr.top}px;width:4px;height:${Math.max(16, tr.height)}px;` +
					'background:var(--edytor-table-drop-color,rgba(35,131,226,0.65));border-radius:2px;pointer-events:none;z-index:50;';
			} else {
				const rowRect = (r: HTMLElement) => {
					const rr = r.getBoundingClientRect();
					if (rr.height > 0) return rr;
					const cs = Array.from(
						r.querySelectorAll<HTMLElement>(
							'[data-edytor-type="tableCell"]:not([data-edytor-table-covered="true"])'
						)
					);
					if (!cs.length) return rr;
					const tops = cs.map((c) => c.getBoundingClientRect().top);
					const bots = cs.map((c) => c.getBoundingClientRect().bottom);
					const top = Math.min(...tops);
					const bottom = Math.max(...bots);
					return { top, bottom };
				};
				const rects = rows.map(rowRect);
				const boundaries: number[] = [rects[0]!.top];
				for (let i = 0; i < rects.length - 1; i++) {
					boundaries.push((rects[i]!.bottom + rects[i + 1]!.top) / 2);
				}
				boundaries.push(rects[rects.length - 1]!.bottom);
				let bestSlot = 0;
				let bestDist = Infinity;
				for (let i = 0; i < boundaries.length; i++) {
					const d = Math.abs(e.clientY - boundaries[i]!);
					if (d < bestDist) {
						bestDist = d;
						bestSlot = i;
					}
				}
				dropSlot = bestSlot;
				if (bestSlot === sourceIdx || bestSlot === sourceIdx + 1) {
					lineEl.style.display = 'none';
					return;
				}
				const y = boundaries[bestSlot]!;
				lineEl.style.cssText =
					`position:fixed;display:block;left:${tr.left}px;top:${y - 2}px;width:${Math.max(16, tr.width)}px;height:4px;` +
					'background:var(--edytor-table-drop-color,rgba(35,131,226,0.65));border-radius:2px;pointer-events:none;z-index:50;';
			}
		};

		const onUp = () => cleanup(true);
		const onCancel = () => cleanup(false);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && active) {
				e.preventDefault();
				cleanup(false);
			}
		};

		doc.addEventListener('pointermove', onMove);
		doc.addEventListener('pointerup', onUp);
		doc.addEventListener('pointercancel', onCancel);
		doc.addEventListener('keydown', onKey);
	};

	type MenuAction = {
		id: string;
		label?: string;
		danger?: boolean;
		disabled?: boolean;
		run: () => void;
	};

	const rowCount = $derived(editor.doc.children(tableId).length);
	const colCount = $derived.by(() => {
		const rows = editor.doc.children(tableId);
		return rows.length ? editor.doc.children(rows[0]!).length : 0;
	});

	const items = $derived<MenuAction[]>(
		kind === 'row'
			? [
					{
						id: 'insert-above',
						run: () => {
							addTableRow(editor, tableId, rowIndex);
							onClose?.();
						}
					},
					{
						id: 'insert-below',
						run: () => {
							addTableRow(editor, tableId, rowIndex + 1);
							onClose?.();
						}
					},
					{
						id: 'move-up',
						label: 'Move up',
						disabled: rowIndex <= 0,
						run: () => {
							moveTableRow(editor, tableId, rowIndex, rowIndex - 1);
							onClose?.();
						}
					},
					{
						id: 'move-down',
						label: 'Move down',
						disabled: rowIndex >= rowCount - 1,
						run: () => {
							moveTableRow(editor, tableId, rowIndex, rowIndex + 2);
							onClose?.();
						}
					},
					{
						id: 'delete-row',
						danger: true,
						run: () => {
							if (rowId) deleteTableRow(editor, rowId);
							onClose?.();
						}
					}
				]
			: [
					{
						id: 'insert-left',
						run: () => {
							addTableColumn(editor, tableId, colIndex);
							onClose?.();
						}
					},
					{
						id: 'insert-right',
						run: () => {
							addTableColumn(editor, tableId, colIndex + 1);
							onClose?.();
						}
					},
					{
						id: 'move-left',
						label: 'Move left',
						disabled: colIndex <= 0,
						run: () => {
							moveTableColumn(editor, tableId, colIndex, colIndex - 1);
							onClose?.();
						}
					},
					{
						id: 'move-right',
						label: 'Move right',
						disabled: colIndex >= colCount - 1,
						run: () => {
							moveTableColumn(editor, tableId, colIndex, colIndex + 2);
							onClose?.();
						}
					},
					{
						id: 'delete-column',
						danger: true,
						run: () => {
							deleteTableColumn(editor, tableId, colIndex);
							onClose?.();
						}
					}
				]
	);

	const labelFor = (item: MenuAction) =>
		words.table[item.id.replace(/-./g, (m) => m[1]!.toUpperCase())] ?? item.label ?? item.id;

	const onMenuKeyDown = (event: KeyboardEvent) => {
		if (!items.length) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			selectedIndex = (selectedIndex + 1) % items.length;
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			selectedIndex = (selectedIndex - 1 + items.length) % items.length;
		} else if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			items[selectedIndex]?.run();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			onClose?.();
		}
	};
</script>

{#if mode === 'grip'}
	<Button
		variant="ghost"
		class="table-grip"
		data-edytor-table-grip={kind}
		data-dragging={dragging ? 'true' : undefined}
		aria-label={words.table[`${kind}Menu`]}
		onmousedown={keepFocus}
		onpointerdown={startGripDrag}
		onclick={(e) => {
			if (suppressClick) return;
			onOpenMenu?.(e.currentTarget as HTMLElement);
		}}
	></Button>
{:else if mode === 'menu'}
	<div
		class="table-menu"
		role="menu"
		tabindex="-1"
		aria-label={words.table[`${kind}Menu`]}
		onkeydown={onMenuKeyDown}
		{@attach anchor ? float(() => anchor, { gap: 4 }) : () => {}}
	>
		{#each items as item, index (item.id)}
			<Button
				variant="ghost"
				role="menuitem"
				disabled={item.disabled}
				class={['table-menu-row', item.danger && 'danger']}
				data-selected={selectedIndex === index}
				data-testid={`table-menu-${item.id}`}
				onmousemove={() => (selectedIndex = index)}
				onclick={item.run}
				style={css({ '--table-menu-icon': iconOf(TABLE_ICONS[item.id] ?? '') })}
				>{labelFor(item)}</Button
			>
		{/each}
	</div>
{:else if mode === 'span'}
	<div
		class="table-span-bar"
		data-edytor-table-span-bar
		role="toolbar"
		tabindex="-1"
		aria-label="Table cell actions"
		bind:this={spanBarEl}
		onmousedown={keepFocus}
		onkeydown={(e) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				host?.focus({ preventScroll: true });
			}
		}}
		{@attach anchor ? float(() => anchor, { placement: 'top-end', gap: 6, clip: true }) : () => {}}
	>
		{#if canMerge}
			<Button
				variant="ghost"
				class="table-span-btn"
				data-testid="table-span-merge"
				onmousedown={keepFocus}
				onclick={() => {
					mergeTableCells(editor);
					host?.focus({ preventScroll: true });
				}}
				style={css({ '--table-span-icon': iconOf('table.merge-cells') })}
				>{words.table.mergeCells}</Button
			>
		{/if}
		{#if canSplit}
			<Button
				variant="ghost"
				class="table-span-btn"
				data-testid="table-span-split"
				onmousedown={keepFocus}
				onclick={() => {
					splitTableCell(editor);
					host?.focus({ preventScroll: true });
				}}
				style={css({ '--table-span-icon': iconOf('table.split-cell') })}
				>{words.table.splitCell}</Button
			>
		{/if}
	</div>
{:else if mode === 'add'}
	<Button
		variant="ghost"
		class="table-add"
		data-edytor-table-add={kind}
		aria-label={kind === 'row' ? words.table.addRow : words.table.addColumn}
		title={kind === 'row' ? words.table.addRow : words.table.addColumn}
		onmousedown={keepFocus}
		onclick={() =>
			kind === 'row' ? addTableRow(editor, tableId) : addTableColumn(editor, tableId)}
	></Button>
{/if}

<style>
	:global(.table-grip),
	:global(.table-add) {
		margin: 0;
		padding: 0;
		border: none;
	}
	:global(.table-grip) {
		width: 18px;
		height: 24px;
		border-radius: 4px;
		background: var(--edytor-table-grip-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--border),
			0 2px 4px var(--border);
		color: var(--muted-foreground);
		cursor: grab;
	}
	:global(.table-grip[data-dragging='true']) {
		cursor: grabbing;
	}
	:global(.table-grip[data-edytor-table-grip='column']) {
		width: 24px;
		height: 18px;
	}
	:global(.table-grip::before) {
		content: '⋮⋮';
		font-size: 10px;
		letter-spacing: -2px;
		line-height: 24px;
	}
	:global(.table-grip[data-edytor-table-grip='column']::before) {
		content: '⋯';
		font-size: 14px;
		letter-spacing: 0;
		line-height: 18px;
	}
	:global(.table-add) {
		display: block;
		width: 100%;
		height: 16px;
		border-radius: 3px;
		background: var(--accent);
		color: var(--muted-foreground);
		cursor: pointer;
		opacity: 0;
		transition: opacity 80ms ease;
	}
	:global(.table-add[data-edytor-table-add='column']) {
		width: 16px;
		height: 100%;
	}
	:global(.table-add::before) {
		content: '+';
		font-size: 14px;
	}
	:global(.table-add:hover),
	:global(.table-add:focus-visible) {
		opacity: 1;
		background: var(--accent);
	}
	.table-menu {
		z-index: 45;
		min-width: 180px;
		padding: 6px;
		border-radius: 10px;
		background: var(--edytor-menu-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--accent),
			0 3px 6px var(--border),
			0 9px 24px var(--border);
		pointer-events: auto;
	}
	.table-span-bar {
		z-index: 44;
		display: inline-flex;
		align-items: center;
		gap: 2px;
		padding: 2px;
		border-radius: 7px;
		background: var(--edytor-menu-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--border),
			0 4px 12px rgba(0, 0, 0, 0.08);
		pointer-events: auto;
	}
	:global(.table-span-btn) {
		display: inline-flex;
		align-items: center;
		justify-content: flex-start;
		gap: 5px;
		height: 24px;
		padding: 0 8px;
		border: none;
		border-radius: 5px;
		background: transparent;
		color: var(--popover-foreground);
		font: inherit;
		font-size: 12px;
		font-weight: 500;
		line-height: 1;
		white-space: nowrap;
		cursor: pointer;
	}
	:global(.table-span-btn[style*='--table-span-icon']::before) {
		content: '';
		flex: none;
		width: 15px;
		height: 15px;
		background: currentColor;
		-webkit-mask: var(--table-span-icon) center / 15px no-repeat;
		mask: var(--table-span-icon) center / 15px no-repeat;
	}
	:global(.table-span-btn:hover),
	:global(.table-span-btn:focus-visible) {
		background: var(--accent);
		outline: none;
	}
	:global(.table-menu-row) {
		display: flex;
		align-items: center;
		justify-content: flex-start;
		gap: 8px;
		width: 100%;
		height: 30px;
		padding: 4px 8px;
		border: none;
		border-radius: 6px;
		background: transparent;
		color: var(--popover-foreground);
		font: inherit;
		font-size: 13.5px;
		font-weight: 400;
		text-align: start;
		cursor: pointer;
	}
	:global(.table-menu-row[style*='--table-menu-icon']::before) {
		content: '';
		flex: none;
		width: 18px;
		height: 18px;
		background: var(--popover-foreground);
		-webkit-mask: var(--table-menu-icon) center / 18px no-repeat;
		mask: var(--table-menu-icon) center / 18px no-repeat;
	}
	.table-menu:focus {
		outline: none;
	}
	:global(.table-menu-row:hover:not(:disabled)),
	:global(.table-menu-row[data-selected='true']:not(:disabled)),
	:global(.table-menu-row:focus-visible) {
		background: var(--accent);
		outline: none;
	}
	:global(.table-menu-row:disabled) {
		opacity: 0.4;
		cursor: default;
	}
	:global(.table-menu-row.danger:hover:not(:disabled)) {
		color: var(--destructive);
	}
	:global(.table-menu-row.danger:hover:not(:disabled)::before) {
		background: var(--destructive);
	}
</style>
