<script lang="ts">
	import type { JSONDoc } from '../utils/json.js';
	import { onDestroy, onMount, setContext, untrack } from 'svelte';
	import { Edytor as EdytorClass } from '../edytor.svelte.js';
	import type { EdytorDocument } from '../crdt/document.js';
	import type { EdytorSync } from '../crdt/providers/index.js';
	import type { EdytorProps } from './Edytor.svelte';
	import Block from './Block.svelte';
	import Snapshot from './EdytorView.svelte';

	const defaultValue: JSONDoc = {
		// Empty document — the facade seeds the canonical bootstrap block of
		// the document's `defaultType` on `sync()`. No block types are
		// named here, so mounting with a plugin set that lacks the optional
		// `mention`/`code`/`codeLine` definitions can't crash.
		children: []
	};

	let {
		plugins: userPlugins,
		defaultPlugins = true,
		edytor = $bindable(),
		// Aliased so the DOM `document` global keeps working in this scope.
		document: edytorDocument,
		readonly = false,
		allowNesting = false,
		value = defaultValue,
		hotkeys,
		sync,
		hasSync,
		ownDocument,
		adopt,
		makeSnapshotDocument,
		snapshot,
		actor,
		onChange,
		onDocChange,
		onSelectionChange,
		labels,
		...rest
	}: EdytorProps & {
		document: EdytorDocument;
		/** Internal: `Edytor` / `CollaborativeEdytorSession` hands ownership of its created document to the view. */
		ownDocument?: boolean;
		/** Internal: `CollaborativeEdytorSession` signals a provider is expected (e.g. SSR with `room`). */
		hasSync?: boolean;
		/**
		 * Hands the view to a wrapper (`Edytor`, `CollaborativeEdytor`), which a binding cannot:
		 * on the server a bound prop renders the tree twice, and the discarded view never ends.
		 */
		adopt?: (view: EdytorClass) => void;
		/** Internal: builds the scratch document a `snapshot` preview renders over. */
		makeSnapshotDocument?: () => EdytorDocument;
	} = $props();

	const initialEdytorOptions = untrack(() => ({
		readonly,
		allowNesting,
		plugins: userPlugins,
		document: edytorDocument,
		ownDocument,
		actor,
		hotkeys,
		onSelectionChange,
		onChange,
		onDocChange,
		sync: Boolean(sync) || hasSync === true,
		value,
		labels
	}));

	edytor = new EdytorClass(initialEdytorOptions);
	untrack(() => adopt)?.(edytor);

	const initialSync = untrack((): EdytorSync | undefined =>
		typeof window === 'undefined' ? undefined : sync
	);
	if (initialSync) edytor.document.attachSync(initialSync, { value: initialEdytorOptions.value });

	onMount(() => {
		const { document } = edytor;
		// An editable view without a provider decides an injected pending
		// document only when no sibling's provider is in flight, and never
		// over a refusal.
		if (
			!initialEdytorOptions.readonly &&
			!initialSync &&
			!document.syncPending &&
			!document.syncRefusal
		) {
			document.sync(initialEdytorOptions.value);
		}
	});

	// The component owns the Edytor — release its facade/
	// undo-manager listeners so a shared doc doesn't retain dead mounts.
	// `onDestroy` also runs after a server render: a view-owned document
	// (and its awareness timer) must not outlive the request.
	onDestroy(() => {
		edytor.destroy();
	});

	$effect(() => {
		edytor.readonly = readonly;
		edytor.overlay.invalidate();
	});

	setContext('edytor', edytor);

	/** The chrome popup open on this view (`edytor.popups`): the root names it while it is. */
	const popup = $derived(edytor.popups.current);
	/** A block selection: no native highlight, and no virtual keyboard over it. */
	const blocks = $derived(edytor.selection.value.kind === 'blocks');

	// The display projector: the root `$effect.pre` notes the focused
	// element before the flush writes the DOM; the root `$effect` — the last
	// effect of the editor subtree — displays the selection after them.
	// The compare-to-truth observer: the pre pass snapshots edited
	// contents before the flush's writes, the compare pass runs after them.
	$effect.pre(edytor.surface.pre);
	$effect.pre(edytor.projector.pre);
	$effect(edytor.surface.post);
	$effect(edytor.projector.post);
</script>

{#if edytor.synced}
	<!-- The editing host is focusable (contenteditable): no tabindex of its own. -->
	<!-- `selectstart`, fired before a drag-selection begins, keeps one from starting on
	non-editable chrome (a press there is the press's: `events/onFocus.ts`). -->
	<div
		use:edytor.attach
		onselectstart={edytor.selection.pointer.onSelectStart}
		{...{
			...rest,
			translate: rest.translate ?? 'no',
			spellcheck: rest.spellcheck ?? true,
			autocorrect: rest.autocorrect ?? 'off',
			autocomplete: rest.autocomplete ?? 'off',
			...(blocks && { inputmode: 'none' })
		} as Record<string, unknown>}
		data-edytor=""
		data-edytor-selection={blocks ? 'blocks' : undefined}
		contenteditable={!readonly}
		role="textbox"
		aria-multiline="true"
		aria-readonly={readonly ? 'true' : 'false'}
		aria-controls={popup?.id}
		aria-haspopup={popup?.haspopup}
		aria-activedescendant={popup?.active}
		aria-keyshortcuts={popup?.keys}
	>
		{#each edytor.suggestions.around(edytor.cells?.rootIds ?? []) as kid (kid)}<Block
				{kid}
			/>{/each}<span
			data-edytor-render-anchor
			contenteditable="false"
			aria-hidden="true"
			style="display: none"
			use:edytor.surface.own
		></span>
	</div>
{:else if snapshot}
	<!-- The room's JSON, read-only, while this view's document hydrates. -->
	<div data-edytor-snapshot style="display: contents">
		<Snapshot
			{...rest}
			document={makeSnapshotDocument!()}
			ownDocument
			value={snapshot}
			readonly
			plugins={userPlugins}
			{defaultPlugins}
			{labels}
		/>
	</div>
{/if}

<style>
	/* Where a drag lands, a block handle's or files' from outside (`DropIndicator`):
	 * the bar (4px) and the nest backdrop, placed in the overlay and shown
	 * (`data-shown`) by the drag; their look is a theme's (`edytor/themes/notion.css`). */
	:global([data-edytor-drop-indicator]),
	:global([data-edytor-drop-backdrop]) {
		position: absolute;
		pointer-events: none;
	}

	:global([data-edytor-drop-indicator]) {
		z-index: 100;
		box-sizing: border-box;
		height: 4px;
	}

	:global([data-edytor-drop-backdrop]) {
		z-index: 99;
	}

	:global([data-edytor-drop-backdrop]:not([data-shown='true'])) {
		visibility: hidden;
	}

	/*
	 * Room below the last block, where a press puts the caret in a trailing
	 * paragraph (`nav.trailing.press`): `--edytor-trailing-space`. A word
	 * longer than the line (a pasted URL) breaks anywhere, and counts so in
	 * the editor's minimum width: in a flex or grid track the editor never
	 * grows past its container (`break-word`, an editing host's default,
	 * wraps it too but sizes the track to the whole word). No specificity,
	 * so any rule of the app's or a theme's wins.
	 */
	:global(:where([data-edytor])) {
		padding-block-end: var(--edytor-trailing-space, 2em);
		overflow-wrap: anywhere;
	}
	/*
	 * Long pages, opt-in: the `edytor-long-page` class on the editor or an
	 * ancestor lets a top-level block off screen skip its rendering (style,
	 * layout, paint) until it nears the viewport; the browser keeps its DOM,
	 * selection, find-in-page and accessibility. Until it was rendered once it
	 * counts as one 32px row (`auto` remembers its real height after). Both
	 * properties come with the one switch: the remembered height alone makes
	 * Chromium track every top-level block's size each frame (about 2.5 ms at
	 * 5,000 blocks), so without the switch neither is set. Only top-level
	 * blocks: a nested one is skipped with its ancestor. The containment it
	 * brings (layout, paint) clips what a block paints outside its own box.
	 * No specificity: an app's own rule wins.
	 */
	:global(:where([data-edytor]:is(.edytor-long-page, .edytor-long-page *) > [data-edytor-block])) {
		content-visibility: auto;
		contain-intrinsic-block-size: auto 32px;
	}
	/*
	 * A block selection shows as its selected blocks, never as a native range:
	 * the range a pointer drag across columns still extends under it
	 * (`sel.drag.across-columns`) is not highlighted, over any theme.
	 */
	:global([data-edytor][data-edytor-selection='blocks'] ::selection),
	:global([data-edytor][data-edytor-selection='blocks']::selection) {
		background: transparent !important;
	}
</style>
