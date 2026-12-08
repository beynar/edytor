import type { Component } from 'svelte';
import type { JsonDoc, MediaPluginOptions, Plugin, SlashItem } from 'edytor';

/** What the "Customize" component receives: a copy of the seed and the rest of the editor. */
export type DemoProps = { initial: JsonDoc; plugins: Plugin[] };

/** Optional `<EdytorChrome>` props passed by a demo's default editor. */
export type DemoChromeOptions = {
	toolbar?: boolean;
	slashMenu?: boolean | readonly SlashItem[];
	blockHandles?: boolean;
	blockMenu?: boolean;
	find?: boolean;
	dnd?: boolean;
	marquee?: boolean | { container?: HTMLElement | string; threshold?: number };
	upload?: MediaPluginOptions['upload'];
};

/**
 * A plugin page's demo: the default export of `site/demos/<page>/index.ts`,
 * `<page>` being the page's file name under `site/content/docs/plugins/`.
 */
export type PluginDemo = {
	/** The seed document. Each editor opens its own copy; nothing is saved. */
	initial: JsonDoc;
	/** The "Try it" editor's plugins: the page's own, listed first, then `basePlugins()`. */
	plugins: () => Plugin[];
	/** Optional chrome props forwarded to `<EdytorChrome />` in the default demo. */
	chrome?: DemoChromeOptions;
	/**
	 * The "Customize" editor: the component the page shows in its `check`
	 * fence, rendering `<Edytor {initial} plugins={[...yours, ...plugins]} />`,
	 * where `yours` is the page's plugin as the fence configures it. Leave it
	 * out where the plugin renders nothing (arrow move, input rules).
	 */
	custom?: Component<DemoProps>;
	/**
	 * The `plugins` the "Customize" component gets: the rest of the editor,
	 * never a second instance of the plugin it configures (default
	 * `basePlugins()`).
	 */
	customPlugins?: () => Plugin[];
};
