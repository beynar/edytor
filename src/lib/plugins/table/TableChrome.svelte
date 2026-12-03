<script lang="ts">
	import type { Snippet } from 'svelte';
	import { keepFocus } from '../chrome.js';
	import { labelsOf, tableEnglish } from '$lib/labels.js';
	import type { TableAddPayload, TableChrome, TableGripPayload } from './chrome.svelte.js';

	/**
	 * The table's chrome in the overlay (`TableChrome`): the `+` under and
	 * beside the hovered table, the grips of its hovered row and column (drag
	 * sources, `table.drag`, opening their menus on a click), their menus,
	 * the drop line of a grip's drag, and a resize band on each column's
	 * right edge. Over a table wider than its box, only what its box shows
	 * (`table.overflow`). A grip, a menu and a `+` are the plugin's `grip`,
	 * `menu` and `add` snippets (none without them): placed by the hosts
	 * here, their keys and ARIA the controller's attachments.
	 */
	let {
		chrome,
		grip,
		menu,
		add
	}: {
		chrome: TableChrome;
		grip?: Snippet<[TableGripPayload]>;
		menu?: Snippet<[TableChrome]>;
		add?: Snippet<[TableAddPayload]>;
	} = $props();

	const labels = $derived(labelsOf(chrome.edytor, 'table', tableEnglish));
	const layout = $derived(chrome.layout);
	const line = $derived(chrome.line);

	// The view turning readonly mid-drag drops the preview at once.
	$effect(() => {
		if (chrome.readonly) chrome.band.lock();
	});

	const box = (left: number, top: number, width?: number, height?: number) =>
		`left:${left}px;top:${top}px${width !== undefined ? `;width:${width}px` : ''}${height !== undefined ? `;height:${height}px` : ''}`;
</script>

<div
	role="presentation"
	data-edytor-table-chrome
	data-selecting={chrome.band.selecting ? 'true' : undefined}
>
	{#if chrome.shown && layout}
		{#each grip ? chrome.grips : [] as place (place.kind)}
			<div data-edytor-table-grip-host={place.kind} style={box(place.x, place.y)}>
				{#if grip}
					{@render grip({
						kind: place.kind,
						id: place.id,
						index: place.index,
						expanded: chrome.menu?.kind === place.kind,
						dragging: chrome.moving?.kind === place.kind,
						toggle: () => chrome.toggle(place.kind),
						grip: chrome.gripOf(place.kind),
						chrome
					})}
				{/if}
			</div>
		{/each}
		{#if line}
			<div
				data-edytor-table-drop={line.kind}
				data-gap={line.gap}
				aria-hidden="true"
				style={box(line.left, line.top, line.width, line.height)}
			></div>
		{/if}
		{#each add ? chrome.bars : [] as bar (bar.kind)}
			<div
				data-edytor-table-add-host={bar.kind}
				role="presentation"
				style={box(bar.left, bar.top, bar.width, bar.height)}
				onmousedown={keepFocus}
			>
				{#if add}
					{@render add({ kind: bar.kind, add: () => chrome.add(bar.kind) })}
				{/if}
			</div>
		{/each}
		{#each layout.columns as column, index (column.id)}
			{#if (!layout.full || index < layout.columns.length - 1) && chrome.inView(column.left + column.width)}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
				<div
					data-edytor-table-resize={index}
					role="separator"
					tabindex="0"
					aria-label={labels.resize}
					aria-orientation="vertical"
					aria-valuenow={Math.round(column.width)}
					aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight"
					data-dragging={chrome.drag?.column === index ? 'true' : undefined}
					style={box(column.left + column.width - 4, layout.top, undefined, layout.height)}
					{@attach chrome.band.press((event) => chrome.start(event, index))}
					onkeydown={(event) => chrome.key(event, index)}
				></div>
			{/if}
		{/each}
	{/if}
	{#if menu && chrome.menu}
		<div data-edytor-table-menu-host>
			{@render menu(chrome)}
		</div>
	{/if}
</div>
