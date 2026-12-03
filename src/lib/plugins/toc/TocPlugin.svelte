<script module lang="ts">
	import { getContext } from 'svelte';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import { ownText } from '$lib/surface/attributes.js';
	import { reveal } from '$lib/selection/replaceSelection.js';
	import { attach, keepSelection } from '../chrome.js';
	import { tocForms } from '$lib/export/forms.js';
	import type { Plugin, BlockSnippetPayload } from '$lib/plugins.js';
	import { tocKinds } from '$lib/crdt/semantics.js';
	import { tocEnglish, keywordsOf, labelsOf } from '$lib/labels.js';
	import {
		richTextHeadingLevel,
		type TocEmptyPayload,
		type TocEntryPayload,
		type TocHeadingLevel,
		type TocPluginOptions,
		tocViews as views
	} from './toc.js';

	const tocEntries = (edytor: Edytor, level: TocHeadingLevel) => {
		const cells = edytor.cells;
		const found: { id: string; level: number; text: string }[] = [];
		const walk = (ids: readonly string[]) => {
			for (const id of ids) {
				const cell = cells?.get(id);
				if (!cell) continue;
				const depth = level({ type: cell.type, data: cell.data ?? {} });
				if (depth) found.push({ id, level: depth, text: ownText(cell.runs).trim() });
				walk(cell.childIds);
			}
		};
		walk(cells?.rootIds ?? []);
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
			// First wins, as for the kind: a second listing never replaces it.
			if (!views.has(edytor))
				views.set(edytor, {
					headingLevel: options.headingLevel ?? richTextHeadingLevel,
					entry: options.entry,
					empty: options.empty
				});
			const labels = labelsOf(edytor, 'toc', tocEnglish);
			return {
				blocks: {
					toc: {
						...tocKinds.toc,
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
	{@const entries = tocEntries(edytor, level)}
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
