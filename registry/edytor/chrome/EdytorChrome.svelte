<script lang="ts">
	import {
		attachBlockDnd,
		attachMarquee,
		createBlockHandlesController,
		createBlockMenuController,
		createFindController,
		createSlashMenuController,
		createToolbarController,
		findControllerOf,
		getTriggerController,
		useEdytor,
		type BlockHandlesController,
		type BlockId,
		type BlockMenuController,
		type CommentsController,
		type CommentsState,
		type Editor,
		type FindController,
		type MentionItem,
		type PageLinkItem,
		type SlashItem,
		type SlashMenuController,
		type SuggestionsController,
		type SuggestionsState,
		type ToolbarController,
		type TriggerController
	} from 'edytor';
	import BlockHandle from './BlockHandle.svelte';
	import BlockMenu from './BlockMenu.svelte';
	import CalloutIcons from './CalloutIcons.svelte';
	import CommentCard from './CommentCard.svelte';
	import CommentsHeader from './CommentsHeader.svelte';
	import FindBar from './FindBar.svelte';
	import MentionMenu from './MentionMenu.svelte';
	import PageLinkMenu from './PageLinkMenu.svelte';
	import SlashMenu from './SlashMenu.svelte';
	import SuggestionBar from './SuggestionBar.svelte';
	import Toolbar from './Toolbar.svelte';
	import { defaultSlashItems } from './plugins.js';

	/**
	 * All-in-one Notion-style chrome for Edytor v9.
	 *
	 * Render inside `<Edytor>` (resolving the `Editor` via `useEdytor()`) or pass
	 * an explicit `editor` prop. Automatically attaches headless v9 controllers
	 * for the selection toolbar, slash menu, block handles, block menu, find &
	 * replace, drag-and-drop, marquee selection, mentions, page links, comments,
	 * and suggestions.
	 */
	let {
		editor: editorProp,
		host: hostProp = null,
		toolbar = true,
		slashMenu = true,
		blockHandles = true,
		blockMenu = true,
		find = true,
		dnd = true,
		marquee = true,
		mentions = true,
		pageLinks = true,
		comments = null,
		suggestions = null,
		readonly = false
	}: {
		editor?: Editor;
		host?: HTMLElement | null;
		toolbar?: boolean;
		slashMenu?: boolean | readonly SlashItem[];
		blockHandles?: boolean;
		blockMenu?: boolean;
		find?: boolean;
		dnd?: boolean;
		marquee?: boolean | { container?: HTMLElement | string; threshold?: number };
		mentions?: boolean | TriggerController<MentionItem>;
		pageLinks?: boolean | TriggerController<PageLinkItem>;
		comments?: CommentsController | null;
		suggestions?: SuggestionsController | null;
		readonly?: boolean;
	} = $props();

	let contextEditor: Editor | undefined;
	try {
		contextEditor = useEdytor();
	} catch {
		contextEditor = undefined;
	}

	const ed = $derived(editorProp ?? contextEditor);
	let probeEl = $state<HTMLElement | null>(null);
	let discoveredHost = $state<HTMLElement | null>(null);

	$effect(() => {
		if (hostProp || !probeEl) {
			discoveredHost = null;
			return;
		}
		let prev: Element | null = probeEl.previousElementSibling;
		while (prev) {
			if (prev.hasAttribute('data-edytor')) {
				discoveredHost = prev as HTMLElement;
				return;
			}
			const inner = prev.querySelector('[data-edytor]') as HTMLElement | null;
			if (inner) {
				discoveredHost = inner;
				return;
			}
			prev = prev.previousElementSibling;
		}
		const fallback = probeEl.parentElement?.querySelector('[data-edytor]') as HTMLElement | null;
		discoveredHost = fallback;
	});

	const hostEl = $derived(hostProp ?? discoveredHost);
	const isReadonly = $derived(readonly || Boolean(ed?.readonly));

	const contentOf = (root: HTMLElement, id: BlockId): HTMLElement | undefined => {
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
		const blockEl = root.querySelector(`[data-edytor-block="${safeId}"]`);
		if (!blockEl) return undefined;
		for (const el of blockEl.querySelectorAll('[data-edytor-content]')) {
			if (el.closest('[data-edytor-block]') === blockEl) return el as HTMLElement;
		}
		return undefined;
	};

	// ── Toolbar controller ─────────────────────────────────────────────────
	let toolbarCtrl = $state.raw<ToolbarController | null>(null);
	$effect(() => {
		if (!ed || !toolbar) {
			toolbarCtrl = null;
			return;
		}
		const ctrl = createToolbarController(ed);
		toolbarCtrl = ctrl;
		return () => {
			ctrl.destroy();
			toolbarCtrl = null;
		};
	});

	// ── Slash menu controller ──────────────────────────────────────────────
	let slashCtrl = $state.raw<SlashMenuController | null>(null);
	$effect(() => {
		if (!ed || !slashMenu) {
			slashCtrl = null;
			return;
		}
		const items = Array.isArray(slashMenu) ? slashMenu : defaultSlashItems();
		const ctrl = createSlashMenuController(ed, items);
		slashCtrl = ctrl;
		return () => {
			ctrl.destroy();
			slashCtrl = null;
		};
	});

	// ── Block handles controller & hover tracking ──────────────────────────
	let handlesCtrl = $state.raw<BlockHandlesController | null>(null);
	$effect(() => {
		if (!ed || !blockHandles) {
			handlesCtrl = null;
			return;
		}
		const ctrl = createBlockHandlesController(ed);
		handlesCtrl = ctrl;
		return () => {
			ctrl.destroy();
			handlesCtrl = null;
		};
	});

	$effect(() => {
		const ctrl = handlesCtrl;
		const root = hostEl;
		if (!ctrl || !root) return;
		const onMove = (event: PointerEvent) => {
			if (!(event.target instanceof Node)) return;
			const el =
				event.target.nodeType === 1 ? (event.target as HTMLElement) : event.target.parentElement;
			const blockEl = el?.closest('[data-edytor-block]') as HTMLElement | null;
			const id =
				blockEl && root.contains(blockEl) ? blockEl.getAttribute('data-edytor-block') : null;
			if (id) ctrl.hover(id);
		};
		root.addEventListener('pointermove', onMove, { passive: true });
		return () => root.removeEventListener('pointermove', onMove);
	});

	// ── Block menu controller ──────────────────────────────────────────────
	let blockMenuCtrl = $state.raw<BlockMenuController | null>(null);
	let blockMenuAnchor = $state.raw<HTMLElement | null>(null);
	$effect(() => {
		if (!ed || !blockMenu) {
			blockMenuCtrl = null;
			return;
		}
		const ctrl = createBlockMenuController(ed, { editorHost: () => hostEl });
		blockMenuCtrl = ctrl;
		return () => {
			ctrl.destroy();
			blockMenuCtrl = null;
		};
	});

	const openBlockMenu = (blockId: BlockId, trigger: HTMLElement) => {
		if (!blockMenuCtrl) return;
		blockMenuAnchor = trigger;
		blockMenuCtrl.open(blockId, trigger);
	};

	// ── Find & Replace controller + highlights ─────────────────────────────
	let findCtrl = $state.raw<FindController | null>(null);
	$effect(() => {
		if (!ed || !find) {
			findCtrl = null;
			return;
		}
		const existing = findControllerOf(ed);
		const owned = !existing;
		const ctrl = existing ?? createFindController(ed);
		findCtrl = ctrl;
		return () => {
			if (owned) ctrl.destroy();
			findCtrl = null;
		};
	});

	$effect(() => {
		const ctrl = findCtrl;
		const root = hostEl;
		if (!ctrl || !root) return;
		return ctrl.mountHighlights(root, (id) => contentOf(root, id));
	});

	// ── Block DnD ──────────────────────────────────────────────────────────
	$effect(() => {
		if (!ed || !hostEl || !dnd) return;
		const handle = attachBlockDnd(ed, hostEl);
		return () => handle.destroy();
	});

	// ── Marquee selection ──────────────────────────────────────────────────
	$effect(() => {
		if (!ed || !hostEl || !marquee) return;
		let container: HTMLElement | undefined;
		let threshold: number | undefined;
		if (typeof marquee === 'object') {
			threshold = marquee.threshold;
			if (typeof marquee.container === 'string') {
				container =
					(hostEl.closest(marquee.container) as HTMLElement | null) ??
					(hostEl.ownerDocument.querySelector(marquee.container) as HTMLElement | null) ??
					undefined;
			} else {
				container = marquee.container;
			}
		}
		const handle = attachMarquee(ed, hostEl, { container, threshold });
		return () => handle.destroy();
	});

	// ── Mention & page link trigger controllers ────────────────────────────
	const mentionCtrl = $derived.by(() => {
		if (!ed || !mentions) return null;
		if (typeof mentions === 'object') return mentions;
		return getTriggerController<MentionItem>(ed, '@') ?? null;
	});

	const pageLinkCtrl = $derived.by(() => {
		if (!ed || !pageLinks) return null;
		if (typeof pageLinks === 'object') return pageLinks;
		return getTriggerController<PageLinkItem>(ed, '[[') ?? null;
	});

	// ── Callout icon picker state ──────────────────────────────────────────
	let calloutPicker = $state<{ blockId: BlockId; anchor: HTMLElement } | null>(null);
	$effect(() => {
		const root = hostEl;
		if (!root) return;
		const onCalloutIcon = (event: Event) => {
			const detail = (event as CustomEvent<{ blockId?: BlockId; anchor?: HTMLElement }>).detail;
			if (!detail?.blockId || !detail.anchor) return;
			if (calloutPicker?.blockId === detail.blockId) {
				calloutPicker = null;
			} else {
				calloutPicker = { blockId: detail.blockId, anchor: detail.anchor };
			}
		};
		const onDocDown = (event: MouseEvent) => {
			if (!calloutPicker) return;
			const t = event.target as HTMLElement | null;
			if (t?.closest('.callout-icons') || t?.closest('[data-edytor-callout-icon]')) return;
			calloutPicker = null;
		};
		root.addEventListener('edytor:callout-icon', onCalloutIcon);
		root.ownerDocument.addEventListener('mousedown', onDocDown);
		return () => {
			root.removeEventListener('edytor:callout-icon', onCalloutIcon);
			root.ownerDocument.removeEventListener('mousedown', onDocDown);
		};
	});

	// ── Comments state ─────────────────────────────────────────────────────
	let commentsState = $state<CommentsState>({ threads: [], activeThreadId: null });
	let showResolvedComments = $state(false);
	$effect(() => {
		if (!comments) {
			commentsState = { threads: [], activeThreadId: null };
			return;
		}
		commentsState = comments.state;
		return comments.subscribe((next) => {
			commentsState = next;
		});
	});
	const visibleThreads = $derived(
		commentsState.threads.filter((t) => showResolvedComments || !t.resolved)
	);

	// ── Suggestions state ──────────────────────────────────────────────────
	let suggestionsState = $state<SuggestionsState>({ suggesting: false, items: [] });
	$effect(() => {
		if (!suggestions) {
			suggestionsState = { suggesting: false, items: [] };
			return;
		}
		suggestionsState = suggestions.state;
		return suggestions.subscribe((next) => {
			suggestionsState = next;
		});
	});
</script>

<span class="edytor-chrome-probe" aria-hidden="true" bind:this={probeEl}></span>

{#if ed}
	{#if toolbarCtrl}
		<Toolbar controller={toolbarCtrl} editor={ed} host={hostEl} />
	{/if}
	{#if slashCtrl}
		<SlashMenu controller={slashCtrl} host={hostEl} />
	{/if}
	{#if handlesCtrl}
		<BlockHandle
			controller={handlesCtrl}
			editor={ed}
			host={hostEl}
			draggable={Boolean(dnd)}
			readonly={isReadonly}
			onOpenMenu={openBlockMenu}
		/>
	{/if}
	{#if blockMenuCtrl}
		<BlockMenu controller={blockMenuCtrl} anchor={blockMenuAnchor} />
	{/if}
	{#if calloutPicker && !isReadonly}
		<CalloutIcons
			editor={ed}
			blockId={calloutPicker.blockId}
			current={String(ed.doc.block(calloutPicker.blockId)?.data?.icon ?? '')}
			anchor={calloutPicker.anchor}
			onClose={() => (calloutPicker = null)}
		/>
	{/if}
	{#if findCtrl}
		<FindBar controller={findCtrl} anchor={hostEl} canReplace={!isReadonly} />
	{/if}
	{#if mentionCtrl}
		<MentionMenu controller={mentionCtrl} host={hostEl} />
	{/if}
	{#if pageLinkCtrl}
		<PageLinkMenu controller={pageLinkCtrl} host={hostEl} />
	{/if}
	{#if suggestions && suggestionsState.items.length > 0}
		<div class="edytor-chrome-suggestions" data-edytor-chrome-suggestions>
			{#each suggestionsState.items as item (item.id)}
				<SuggestionBar controller={suggestions} suggestion={item} readonly={isReadonly} />
			{/each}
		</div>
	{/if}
	{#if comments && (visibleThreads.length > 0 || commentsState.threads.length > 0)}
		<aside class="edytor-chrome-comments" data-edytor-chrome-comments>
			<CommentsHeader controller={comments} bind:showResolved={showResolvedComments} />
			{#each visibleThreads as thread (thread.id)}
				<CommentCard
					controller={comments}
					{thread}
					active={commentsState.activeThreadId === thread.id}
					readonly={isReadonly}
				/>
			{/each}
		</aside>
	{/if}
{/if}

<style>
	.edytor-chrome-probe {
		display: none;
	}
	.edytor-chrome-suggestions {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin-top: 8px;
	}
	.edytor-chrome-comments {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 12px;
	}
</style>
