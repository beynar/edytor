<script module lang="ts">
	import { getContext } from 'svelte';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import { ownText } from '$lib/surface/attributes.js';
	import { reveal } from '$lib/selection/replaceSelection.js';
	import { attach, keepSelection } from '../chrome.js';
	import { tocForms } from '$lib/export/forms.js';
	import type { Plugin, BlockSnippetPayload } from '$lib/plugins.js';
	import { tocEnglish, keywordsOf, labelsOf } from '$lib/labels.js';
	import {
		richTextHeadingLevel,
		type TocEmptyPayload,
		type TocEntryPayload,
		type TocHeadingLevel,
		type TocPluginOptions,
		tocViews as views
	} from './toc.js';

	type TocRow = { id: string; level: number; text: string };
	const tocReaders = new WeakMap<Edytor, () => readonly TocRow[]>();

	const scanToc = (edytor: Edytor, level: TocHeadingLevel, ids?: Set<string>): TocRow[] => {
		const { facade } = edytor;
		ids?.clear();
		const found: TocRow[] = [];
		for (const id of facade.order()) {
			const depth = level({
				type: facade.blockTypeOf(id) ?? '',
				data: facade.blockDataOf(id) ?? {}
			});
			if (depth) {
				ids?.add(id);
				found.push({ id, level: depth, text: ownText(facade.runs(id)).trim() });
			}
		}
		return found;
	};

	const goToHeading = (edytor: Edytor, id: string) => {
		const block = edytor.idToBlock.get(id);
		if (!block?.node) return;
		reveal(block);
		block.node.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
	};

	export type { TocEmptyPayload, TocEntryPayload, TocHeadingLevel, TocPluginOptions };

	/**
	 * Notion's table of contents: a `toc` block lists the document's
	 * headings, live, indented by level; a click scrolls to one (opening the
	 * closed toggles it sits in). Void: it holds no text, and its list is
	 * never stored, only drawn. Its preset in the slash menu turns an empty
	 * line into one, or inserts it after the line; its words are the view's
	 * `toc` labels (English by default).
	 */
	export const createTocPlugin =
		(options: TocPluginOptions = {}): Plugin =>
		(edytor) => {
			const headingLevel = options.headingLevel ?? richTextHeadingLevel;
			const owns = !views.has(edytor);
			if (owns)
				views.set(edytor, {
					headingLevel,
					entry: options.entry,
					empty: options.empty
				});
			let entries = $state.raw<TocRow[] | null>(null);
			let watched = false;
			const headingIds = new Set<string>();
			if (owns)
				tocReaders.set(edytor, () => {
					watched = true;
					return entries ?? scanToc(edytor, headingLevel, headingIds);
				});
			const labels = labelsOf(edytor, 'toc', tocEnglish);
			return {
				onDocChange: (c) => {
					if (!owns || !watched) return;
					if (entries && !(c.added.size || c.removed.size || c.moved.size)) {
						let metaHit = false;
						for (const [id, m] of c.meta)
							if (headingIds.has(id) || headingLevel({ type: m.type, data: m.data ?? {} }))
								metaHit = true;
						if (!metaHit) {
							let textHit = false;
							for (const id of c.content.keys()) if (headingIds.has(id)) textHit = true;
							if (!textHit) return;
							entries = entries.map((r) =>
								c.content.has(r.id) ? { ...r, text: ownText(c.content.get(r.id)!).trim() } : r
							);
							return;
						}
					}
					entries = scanToc(edytor, headingLevel, headingIds);
				},
				blocks: {
					toc: {
						element: { tag: 'nav', attributes: { 'aria-label': labels.toc } },
						snippet: toc,
						empty: { content: [], children: [] },
						presets: [
							{
								label: labels.toc,
								icon: '☰',
								keywords: keywordsOf(edytor, 'block.toc', [
									'toc',
									'outline',
									'headings',
									'contents'
								]),
								group: 'Advanced blocks'
							}
						],
						// Its own export: the list is drawn from the document, never carried.
						...tocForms().toc
					}
				}
			};
		};
</script>

{#snippet toc({ block }: BlockSnippetPayload)}
	{@const edytor = getContext<Edytor>('edytor')}
	{@const labels = labelsOf(edytor, 'toc', tocEnglish)}
	{@const { headingLevel: level = richTextHeadingLevel, entry, empty } = views.get(edytor) ?? {}}
	{@const entries = tocReaders.get(edytor)?.() ?? scanToc(edytor, level)}
	{@const top = entries.length ? Math.min(...entries.map((e) => e.level)) : 0}
	<div use:block.void data-edytor-toc>
		{#if entries.length}
			{#each entries as { id, level: lvl, text } (id)}
				{@const go = () => goToHeading(edytor, id)}
				{@const payload: TocEntryPayload = {
					id,
					level: lvl,
					depth: lvl - top,
					text,
					label: text || labels.untitled,
					go,
					control: attach({ 'data-edytor-toc-entry': '' }, { mousedown: keepSelection, click: go })
				}}
				{#if entry}{@render entry(payload)}{:else}<button
						type="button"
						data-edytor-toc-entry
						data-level={payload.level}
						data-untitled={payload.text ? undefined : 'true'}
						style="--edytor-toc-depth:{payload.depth}"
						{@attach payload.control}>{payload.label}</button
					>{/if}
			{/each}
		{:else if empty}
			{@render empty({ label: labels.empty })}
		{:else}
			<p data-edytor-toc-empty>{labels.empty}</p>
		{/if}
	</div>
{/snippet}
