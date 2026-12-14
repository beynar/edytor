<script lang="ts">
	import { untrack } from 'svelte';
	import { autoUpdate } from '@floating-ui/dom';
	import {
		caret,
		insertBlocks,
		type BlockHandlesController,
		type BlockHandlesState,
		type BlockId,
		type Editor
	} from 'edytor';
	import type { Attachment } from 'svelte/attachments';
	import { Button } from '$registry/ui/button/index.js';
	import { keepFocus } from './keepFocus.js';
	import { words } from './words.svelte.js';

	/**
	 * Notion's block handle, wired to v9's headless `BlockHandlesController`:
	 * the `+` (Alt+click adds above) and the `⋮⋮` grip (HTML5 drag-and-drop via
	 * `data-edytor-drag-handle`, click opens the block menu).
	 */
	let {
		controller,
		editor,
		host = null,
		draggable = true,
		readonly = false,
		pinnedBlockId = null,
		hidden = false,
		onAdd,
		onOpenMenu
	}: {
		controller: BlockHandlesController;
		editor: Editor;
		host?: HTMLElement | null;
		draggable?: boolean;
		readonly?: boolean;
		pinnedBlockId?: BlockId | null;
		hidden?: boolean;
		onAdd?: (blockId: BlockId, event: MouseEvent) => void;
		onOpenMenu?: (blockId: BlockId, trigger: HTMLElement) => void;
	} = $props();

	let ctrlState = $state<BlockHandlesState>(untrack(() => controller.state));
	let docRev = $state(0);
	let editorReadonly = $state(untrack(() => editor.readonly));
	const labels = $derived(words.blockHandles);

	$effect(() => {
		ctrlState = controller.state;
		editorReadonly = editor.readonly;
		const offCtrl = controller.subscribe((next) => {
			ctrlState = next;
		});
		const offDoc = editor.onChange(() => {
			docRev++;
		});
		const offSub = editor.subscribe(() => {
			if (editorReadonly !== editor.readonly) editorReadonly = editor.readonly;
		});
		return () => {
			offCtrl();
			offDoc();
			offSub();
		};
	});

	const isReadonly = $derived(readonly || editorReadonly);
	const activeBlockId = $derived(pinnedBlockId ?? ctrlState.blockId);
	const blockLabel = $derived(
		(void docRev,
		(activeBlockId ? editor.doc.block(activeBlockId)?.type : null) ??
			ctrlState.blockType ??
			'block')
	);

	const blockElement = $derived.by(() => {
		void docRev;
		const id = activeBlockId;
		if (!id || typeof document === 'undefined') return null;
		const root = host ?? document;
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
		return root.querySelector(`[data-edytor-block="${safeId}"]`) as HTMLElement | null;
	});

	const addBlock = (event: MouseEvent) => {
		const id = activeBlockId;
		if (!id || isReadonly) return;
		if (onAdd) {
			onAdd(id, event);
			return;
		}
		const pos = editor.doc.positionOf(id);
		if (!pos) return;
		const at = event.altKey ? pos.index : pos.index + 1;
		const [created] = insertBlocks(editor, pos.parent, at, [{ type: editor.defaultBlockType }]);
		if (created) {
			editor.setSelection(caret(created, 0));
			host?.focus({ preventScroll: true });
		}
	};

	const openMenu = (event: MouseEvent) => {
		const id = activeBlockId;
		if (!id || isReadonly) return;
		onOpenMenu?.(id, event.currentTarget as HTMLElement);
	};
	const firstRowCenter = (el: HTMLElement): number => {
		const type = el.getAttribute('data-edytor-type');
		if (type !== 'code' && type !== 'image' && type !== 'equation' && type !== 'table') {
			const content = el.querySelector(':scope > [data-edytor-content]') as HTMLElement | null;
			if (content) {
				const r = content.getClientRects()[0] ?? content.getBoundingClientRect();
				if (r && r.height > 0) return r.top + Math.min(r.height, 44) / 2;
			}
		}
		const r = el.getBoundingClientRect();
		return r.top + Math.min(r.height, 28) / 2;
	};

	/** Place handle strictly in the left gutter (or column gap), vertically centered on the block's first line. */
	const placeBeside =
		(getTarget: () => HTMLElement | null): Attachment<HTMLElement> =>
		(node) => {
			const target = getTarget();
			if (!target) return;
			node.style.position = 'fixed';
			let lastLeft = '';
			let lastTop = '';
			let lastGap = false;
			const update = () => {
				const r = target.getBoundingClientRect();
				const col = target.closest('[data-edytor-column]') as HTMLElement | null;
				const prevCol = col?.previousElementSibling as HTMLElement | null;
				const overGap = !!col && !!prevCol && prevCol.hasAttribute('data-edytor-column');
				if (overGap !== lastGap) {
					lastGap = overGap;
					if (overGap) node.setAttribute('data-over-gap', 'true');
					else node.removeAttribute('data-over-gap');
				}

				const hw = node.offsetWidth || (overGap ? 22 : 58);
				const hh = node.offsetHeight || 36;
				const top = firstRowCenter(target) - hh / 2;
				let left: number;
				if (overGap && prevCol) {
					const pr = prevCol.getBoundingClientRect();
					const gapLeft = pr.right;
					const gapWidth = Math.max(hw, r.left - gapLeft);
					left = gapLeft + Math.max(0, (gapWidth - hw) / 2);
				} else {
					const callout = target.parentElement?.closest(
						'[data-edytor-type="callout"]'
					) as HTMLElement | null;
					const anchorLeft = callout ? callout.getBoundingClientRect().left : r.left;
					// Flush with the block's left edge: right padding (6px) bridges the 4px gutter with zero dead gap.
					left = anchorLeft - hw + 2;
				}
				const lx = `${Math.round(left)}px`;
				const ly = `${Math.round(top)}px`;
				if (lx !== lastLeft) node.style.left = lastLeft = lx;
				if (ly !== lastTop) node.style.top = lastTop = ly;
			};
			update();
			return autoUpdate(target, node, update);
		};
</script>

{#if !isReadonly && !hidden && activeBlockId && blockElement}
	<div
		class="edytor-block-handle-host"
		data-edytor-block-handle-host
		{@attach placeBeside(() => blockElement)}
	>
		<Button
			variant="ghost"
			class="edytor-block-add"
			contenteditable="false"
			data-testid="block-add"
			aria-label={labels.add(blockLabel)}
			title={labels.addHint}
			onmousedown={keepFocus}
			onclick={addBlock}
		>
			<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
				<path
					d="M8 2.75v10.5M2.75 8h10.5"
					fill="none"
					stroke="currentColor"
					stroke-width="1.4"
					stroke-linecap="round"
				/>
			</svg>
		</Button><Button
			variant="ghost"
			class="edytor-block-handle"
			contenteditable="false"
			data-testid="block-handle"
			data-block-id={activeBlockId}
			data-edytor-drag-handle={draggable ? activeBlockId : undefined}
			data-edytor-drag-owner={draggable ? host?.getAttribute('data-edytor-dnd') : undefined}
			aria-label={labels.grip(blockLabel)}
			aria-haspopup="menu"
			aria-expanded={Boolean(pinnedBlockId && pinnedBlockId === activeBlockId)}
			data-draggable={draggable ? 'true' : undefined}
			onmousedown={keepFocus}
			onclick={openMenu}
		>
			<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" focusable="false">
				<circle cx="2.5" cy="3" r="1.3" />
				<circle cx="7.5" cy="3" r="1.3" />
				<circle cx="2.5" cy="8" r="1.3" />
				<circle cx="7.5" cy="8" r="1.3" />
				<circle cx="2.5" cy="13" r="1.3" />
				<circle cx="7.5" cy="13" r="1.3" />
			</svg>
		</Button>
	</div>
{/if}

<style>
	.edytor-block-handle-host {
		z-index: 30;
		display: inline-flex;
		align-items: center;
		gap: 0;
		padding: 6px 6px 6px 10px;
	}
	:global([data-edytor-block-handle-host][data-over-gap='true']) {
		padding: 4px 2px;
	}

	:global(.edytor-block-handle),
	:global(.edytor-block-add) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 24px;
		height: 24px;
		padding: 0;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: var(--muted-foreground);
		cursor: pointer;
		transition: background-color 80ms ease;
	}

	:global(.edytor-block-handle) {
		width: 18px;
	}

	:global(.edytor-block-handle[data-draggable='true']) {
		cursor: grab;
	}

	:global(.edytor-block-handle[hidden]),
	:global(.edytor-block-add[hidden]) {
		display: none;
	}

	:global(.edytor-block-handle:hover),
	:global(.edytor-block-handle:focus-visible),
	:global(.edytor-block-add:hover),
	:global(.edytor-block-add:focus-visible) {
		background: var(--accent);
		outline: 0;
	}

	:global(.edytor-block-handle[data-draggable='true']:active) {
		cursor: grabbing;
	}

	:global(.edytor-block-handle svg) {
		fill: currentColor;
	}
</style>
