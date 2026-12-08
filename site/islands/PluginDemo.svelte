<script lang="ts" module>
	// Client only: an editor measures the DOM.
	export const client = 'only';
</script>

<script lang="ts">
	/**
	 * A plugin page's live editor, fully local: no room, no socket, nothing
	 * saved (a reload resets it). `plugin` names the page's demo folder,
	 * `site/demos/<plugin>/`; `variant="custom"` draws the page's "Customize"
	 * component instead of the plain editor.
	 */
	import { Edytor } from 'edytor';
	import { EdytorChrome } from '$registry/edytor/chrome/index.js';
	import 'edytor/themes/notion.css';
	import '$registry/edytor/chrome/tokens.css';
	import { basePlugins } from '../demos/base';
	import { loadDemo } from '../demos/registry';

	let { plugin, variant = 'default' }: { plugin: string; variant?: 'default' | 'custom' } =
		$props();
	const demo = loadDemo(plugin);
</script>

<div class="plugin-demo edytor-notion not-prose" data-plugin={plugin} data-variant={variant}>
	{#await demo then demo}
		{@const initial = structuredClone(demo.initial)}
		{#if variant === 'custom' && demo.custom}
			<demo.custom {initial} plugins={(demo.customPlugins ?? basePlugins)()} />
		{:else}
			<Edytor {initial} plugins={demo.plugins()} aria-label="{plugin} demo">
				<EdytorChrome {...demo.chrome} />
			</Edytor>
		{/if}
	{:catch error}
		<p class="plugin-demo-error">{error.message}</p>
	{/await}
</div>

<style>
	/* Follows the site's light and dark theme tokens; room on the left for the handles. */
	.plugin-demo {
		box-sizing: border-box;
		min-height: 8rem;
		margin: 1rem 0 1.5rem;
		padding: 20px 24px 20px 56px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--background);
		color: var(--foreground);
		text-align: left;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.04);
	}
	/*
	 * The page's prose rules (`.prose :where(…)`) reach into the editor, and
	 * `not-prose` does not stop them: back to the reset the theme expects.
	 * At this weight the theme's own rules still win.
	 */
	.plugin-demo :global(:where(h1, h2, h3, h4, p, ul, ol, hr, pre)) {
		margin: 0;
	}
	.plugin-demo :global(:where(h1, h2, h3, h4)) {
		font-size: inherit;
		font-weight: inherit;
		line-height: inherit;
	}
	.plugin-demo :global(:where(pre)) {
		position: static;
		padding: 0;
		border: 0;
		border-radius: 0;
		background: none;
	}
	.plugin-demo :global(:where(table)) {
		font-size: inherit;
	}
	.plugin-demo-error {
		color: var(--destructive);
		font-size: 14px;
	}
	@media (max-width: 640px) {
		.plugin-demo {
			padding: 16px 16px 16px 44px;
		}
	}
</style>
