<script module lang="ts">
	import type { Snippet } from 'svelte';
	import type { BlockRecord, Editor, SvelteBlockDef } from '$lib/index.js';

	/** The demo's widget card: what its controls write. */
	type WidgetData = { count?: number; note?: string; taps?: number };

	const dataOf = (block: BlockRecord): WidgetData => block.data as WidgetData;

	const patch = (editor: Editor, block: BlockRecord, key: keyof WidgetData, value: unknown) => {
		editor.transact((tx) => {
			tx.patch(block.id, { data: { ...block.data, [key]: value } });
		});
	};

	/**
	 * Custom Option 2A Svelte 5 `{#snippet}` void block with interactive controls
	 * and an editable caption.
	 */
	export const demoWidgetBlock: SvelteBlockDef = {
		role: { void: true },
		hasCaption: true,
		snippet: widget
	};
</script>

{#snippet widget({
	block,
	editor,
	content
}: {
	block: BlockRecord;
	editor: Editor;
	content: Snippet;
})}
	{@const data = dataOf(block)}
	<div data-demo-widget contenteditable="false">
		<div class="demo-widget-title">🧩 Widget</div>
		<div class="demo-widget-row">
			<button type="button" onclick={() => patch(editor, block, 'count', (data.count ?? 0) + 1)}>
				Clicked {data.count ?? 0} times
			</button>
			<input
				type="text"
				placeholder="Type a note"
				value={data.note ?? ''}
				oninput={(event) => patch(editor, block, 'note', event.currentTarget.value)}
			/>
			<div
				class="demo-widget-custom"
				role="button"
				tabindex="0"
				data-edytor-control
				onclick={() => patch(editor, block, 'taps', (data.taps ?? 0) + 1)}
				onkeydown={(event) => {
					if (event.key === 'Enter' || event.key === ' ') {
						event.preventDefault();
						patch(editor, block, 'taps', (data.taps ?? 0) + 1);
					}
				}}
			>
				Custom element: {data.taps ?? 0} taps
			</div>
		</div>
		<div class="demo-widget-hint">
			Custom Svelte 5 snippet island with live controls and editable caption.
		</div>
	</div>
	<div class="demo-widget-caption">{@render content()}</div>
{/snippet}

<style>
	:global([data-demo-widget]) {
		padding: 12px 14px;
		border: 1px solid rgba(55, 53, 47, 0.16);
		border-radius: 6px;
		background: rgba(55, 53, 47, 0.03);
	}
	:global(.demo-widget-title) {
		font-weight: 600;
		margin-bottom: 8px;
	}
	:global(.demo-widget-row) {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
	}
	:global(.demo-widget-row button),
	:global(.demo-widget-row input),
	:global(.demo-widget-custom) {
		font: inherit;
		padding: 4px 8px;
		border: 1px solid rgba(55, 53, 47, 0.2);
		border-radius: 4px;
		background: white;
	}
	:global(.demo-widget-custom) {
		cursor: pointer;
		user-select: none;
	}
	:global(.demo-widget-hint) {
		margin-top: 10px;
		color: rgb(95, 94, 91);
		font-size: 13px;
	}
	:global(.demo-widget-caption) {
		margin-top: 4px;
		color: rgb(95, 94, 91);
		font-size: 14px;
	}
</style>
