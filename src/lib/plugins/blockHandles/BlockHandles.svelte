<script lang="ts">
	import { onMount } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import type { Block } from '$lib/block/block.svelte.js';
	import { Text } from '$lib/text/text.svelte.js';
	import type { Snippet } from 'svelte';
	import type { BlockHandleSnippetPayload } from './blockHandlesPlugin.js';
	import type { BlockHandleController } from './BlockHandleController.svelte.js';
	import { gapBefore, handleSpan } from '../columns/gaps.js';
	import { renderSkipped, rendered } from '$lib/surface/overlay.js';
	import { getOwnRowBottom } from '$lib/dnd/geometry.js';

	/**
	 * The handles, in the overlay: one per registered movable block that
	 * is near the viewport, hovered, selected, focused or dragged, in document
	 * order, each beside its block's first text row (the header row for an
	 * island), measured by the overlay once per frame.
	 */
	let {
		edytor,
		controller,
		blocks,
		near,
		hovered,
		handle
	}: {
		edytor: Edytor;
		controller: BlockHandleController;
		/** Registered movable blocks, by id (`onBlockAttached`); reactive. */
		blocks: ReadonlyMap<string, Block>;
		/** Blocks near the viewport; reactive. */
		near: ReadonlySet<string>;
		/** Blocks under the pointer; reactive. */
		hovered: ReadonlySet<string>;
		/** The app's handle (`BlockHandlesOptions.handle`). */
		handle: Snippet<[BlockHandleSnippetPayload]>;
	} = $props();

	/** The block whose handle holds focus: its handle stays while focused. */
	let focused = $state<string | null>(null);

	/** Bumped by commits that change the tree: the handles' order follows it. */
	let structure = $state(0);
	onMount(() =>
		edytor.facade.onChange((change) => {
			if (change.order.size || change.added.size || change.removed.size) structure++;
		})
	);
	/**
	 * The blocks whose handle stays mounted beyond the near and hovered ones,
	 * and shows on a touch screen (no hover there): the selected blocks, the
	 * focused handle's, the dragged one. The blocks the selection's text is in
	 * show theirs too (`data-active`), mounted once near: a new block paints
	 * before its handle mounts (`handles.after-paint`).
	 */
	const active = $derived.by(() => {
		const out = new Set<string>();
		for (const block of edytor.selection.selectedBlocks) out.add(block.id);
		if (focused !== null) out.add(focused);
		if (controller.dragging) out.add(controller.dragging);
		return out;
	});

	/**
	 * A listed id's block, as it was while registered: a block that leaves
	 * (its element gone) is deleted from `blocks` by its own teardown, inside
	 * the flush that removes it, and under Svelte's async mode this list's
	 * render runs after that, before the list drops the id.
	 */
	const listed = new Map<string, Block>();
	const handleOf = (id: string) => {
		const block = blocks.get(id);
		if (block) listed.set(id, block);
		return block ?? listed.get(id)!;
	};

	/**
	 * The few blocks that show a handle, sorted into document order: never a
	 * walk of the whole document (a structural commit on a long page).
	 */
	const ids = $derived.by(() => {
		void structure;
		const shown = new Set([...near, ...hovered, ...active]);
		// Document order by index paths (O(depth) each): no whole-document order is rebuilt.
		const paths = new Map<string, number[]>();
		for (const id of shown) {
			const path = blocks.has(id) ? edytor.facade.pathOf(id) : null;
			if (path) paths.set(id, path);
		}
		const before = (a: number[], b: number[]) => {
			for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
			return a.length - b.length;
		};
		for (const id of listed.keys()) if (!paths.has(id)) listed.delete(id);
		return [...paths.keys()].sort((a, b) => before(paths.get(a)!, paths.get(b)!));
	});

	/** The blocks whose handle sits over a gap between two columns (`overGap`, measured). */
	const overGaps = new SvelteSet<string>();

	/**
	 * The gap left of `block`'s column when its handle sits over it: `block`
	 * is directly in a layout's column with a column beside it on its left
	 * (`gapBefore`, the measurement the resize band shares). Column 1's
	 * handle sits in the editor's gutter, over no gap, as a root block's.
	 */
	const overGap = (block: Block) => {
		const column = block.parent;
		if (!column?.node || column.isRoot || !edytor.facade.isLayoutItem(column.id)) return null;
		return gapBefore(column);
	};

	const firstRowCenter = (node: HTMLElement, block: Block): number => {
		if (block.definition.island) {
			const header = node.querySelector<HTMLElement>(':scope > [data-edytor-void="true"]');
			const rect = header?.getBoundingClientRect();
			if (rect) return rect.top + rect.height / 2;
		}
		if (!block.definition.void && !block.definition.island) {
			const text = block.content.find((part): part is Text => part instanceof Text);
			// A text the browser skips rendering (content-visibility) is not read: the box is.
			const line = text?.node && !renderSkipped(text.node) ? text.node.getClientRects()[0] : null;
			if (line && line.height > 0) return line.top + line.height / 2;
		}
		const rect = node.getBoundingClientRect();
		return rect.top + Math.min(rect.height, 24) / 2;
	};

	/** Beside its block's first row; hidden with it; off-screen blocks keep their last place. */
	const place = (host: HTMLElement, id: string) => {
		let at = '';
		// Unplaced, a handle would show at the layer's origin for a frame.
		host.style.visibility = 'hidden';
		const margin = () => host.ownerDocument.defaultView?.innerHeight ?? 0;
		const off = edytor.overlay.add((origin) => {
			const block = blocks.get(id);
			const node = block?.node;
			if (!block || !node?.isConnected) return;
			// What the browser skips rendering (content-visibility) is not read: placed once,
			// it keeps its place; else its nearest rendered ancestor's box places it.
			const skipped = renderSkipped(node);
			if (at && skipped) return;
			const rect = (skipped ? rendered(node) : node).getBoundingClientRect();
			const shown = rect.width > 0 || rect.height > 0;
			if (at && shown && (rect.bottom < -margin() || rect.top > 2 * margin())) return;
			if (at && shown && renderSkipped(node.firstElementChild ?? node)) return;
			const center = shown ? firstRowCenter(node, block) : 0;
			const left = `${rect.left - origin.left}px`;
			const top = shown ? `${center - origin.top}px` : '';
			const gap = shown ? overGap(block) : null;
			// Over a gap, the handle spans it from the resize band to the block (`span`),
			// and its box takes the pointer at its block's row (`row`): relative to
			// the host's top, which is centered on the first line.
			const span = gap ? `${handleSpan(gap, rect.left)}px` : '';
			const row = gap
				? `${rect.top - (center - host.offsetHeight / 2)}px ${getOwnRowBottom(node, rect) - rect.top}px`
				: '';
			const next = shown ? `${left} ${top} ${row} ${span}` : 'none';
			if (next === at) return;
			return () => {
				at = next;
				host.style.visibility = '';
				host.style.display = shown ? '' : 'none';
				if (gap) overGaps.add(id);
				else overGaps.delete(id);
				const [rowTop = '', rowHeight = ''] = row.split(' ');
				host.style.setProperty('--edytor-handle-row-top', rowTop);
				host.style.setProperty('--edytor-handle-row-height', rowHeight);
				host.style.setProperty('--edytor-handle-gap-width', span);
				if (shown) Object.assign(host.style, { left, top });
			};
		});
		return {
			destroy: () => {
				off();
				overGaps.delete(id);
			}
		};
	};
</script>

{#each ids as id (id)}
	{@const block = handleOf(id)}
	<span
		contenteditable="false"
		data-edytor-block-handle-host
		data-block-id={id}
		data-visible={hovered.has(id) ? 'true' : undefined}
		data-active={active.has(id) || edytor.selection.projection.blocks.includes(id)
			? 'true'
			: undefined}
		data-over-gap={overGaps.has(id) ? 'true' : undefined}
		data-dragging={controller.dragging && controller.dragging !== id ? 'true' : undefined}
		data-selecting={edytor.selection.dragging ? 'true' : undefined}
		use:place={id}
		onfocusin={() => (focused = id)}
		onfocusout={() => focused === id && (focused = null)}
		>{@render handle({
			block,
			label: controller.labelOf(block),
			grip: controller.grip(block),
			plus: controller.plus(block),
			add: (alt = false, anchor) => controller.addBlock(block, alt, anchor ?? block.node ?? null),
			beside: controller.addsColumn(block),
			readonly: controller.readonly,
			draggable: controller.draggable
		})}</span
	>
{/each}

<style>
	[data-edytor-block-handle-host] {
		position: absolute;
		z-index: 5;
		display: flex;
		align-items: center;
		/* Flush with its block, the 4px before it the host's own: a pointer going
		 * from the text to the grip never crosses anything else. */
		padding-inline-end: 4px;
		transform: translate(-100%, -50%);
		opacity: 0;
		transition: opacity 150ms ease;
	}

	/* While a block drags, the pointer reaches the blocks under the other
	 * handles: a nested block's handle sits over its ancestors' columns, the
	 * drop levels. (The source keeps its own: Chrome cancels a drag whose
	 * source stops taking the pointer as it starts.) */
	[data-edytor-block-handle-host][data-dragging='true'] {
		pointer-events: none;
	}

	/* While a text selection runs (a press in the host, until its release), the
	 * handles take no pointer: the native selection is computed against the
	 * host, never against a handle beside it (Notion stops it at the column). */
	[data-edytor-block-handle-host][data-selecting='true'],
	[data-edytor-block-handle-host][data-selecting='true']::before {
		pointer-events: none;
	}

	/* Over a gap between two columns (one hit rule, the handles'): the handle's
	 * box spans the gap right of the column resize band, centered in the gap
	 * (`columns/gaps.ts`, one measurement), and takes the pointer at its
	 * block's whole row, shown or not — a pointer there hovers the block, so
	 * its grip is reached from any side. Its `+` (compact) and grip stand
	 * together flush with its block (Notion's "+ ⋮⋮"), never shrunk: wider
	 * than the box, the `+` reaches left under the band (the resizers' layer
	 * is above the handles'): where the band's guide shows, at every height,
	 * a press resizes; the `+`'s part left of the band takes its own. */
	[data-edytor-block-handle-host][data-over-gap='true'] {
		box-sizing: border-box;
		width: var(--edytor-handle-gap-width, auto);
		justify-content: flex-end;
		padding-inline-end: 0;
	}

	[data-edytor-block-handle-host][data-over-gap='true'] > :global(*) {
		flex-shrink: 0;
	}

	[data-edytor-block-handle-host][data-over-gap='true']::before {
		content: '';
		position: absolute;
		z-index: -1;
		left: 0;
		right: 0;
		top: var(--edytor-handle-row-top, 0px);
		height: var(--edytor-handle-row-height, 100%);
	}

	[data-edytor-block-handle-host][data-visible='true'],
	[data-edytor-block-handle-host]:hover,
	[data-edytor-block-handle-host]:focus-within {
		opacity: 1;
	}

	/* A touch screen has no hover: a handle shows for the block the selection
	 * is in (Notion's), never for a touched one (the hover a touch leaves
	 * behind), and only a shown one takes a tap, so a tap in the gutter never
	 * opens a hidden block's menu. A touch that showed a handle would also
	 * cost a tap: iOS Safari takes a touch whose hover reveals content as a
	 * hover only, and sends no click. */
	@media (hover: none) {
		[data-edytor-block-handle-host] {
			padding-inline-end: 0;
		}
		[data-edytor-block-handle-host]:not([data-active='true']) {
			opacity: 0;
			pointer-events: none;
		}
		[data-edytor-block-handle-host][data-active='true'] {
			opacity: 1;
		}
	}
</style>
