<script lang="ts">
	import { getContext } from 'svelte';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import {
		START,
		partsOf,
		segmentDeltas,
		type AtomPart,
		type Cell,
		type Part,
		type RenderDelta,
		type Segment
	} from '$lib/surface/cells.js';
	import type { ContentRun } from '$lib/crdt/index.js';
	import { jsonContentToItems } from '$lib/utils/json.js';
	import RenderText from './Text.svelte';
	import RenderInlineBlock from './InlineBlock.svelte';

	let {
		id,
		preview,
		onrender
	}: {
		id: string;
		/** A suggestion's block content (`Block`'s `preview`): ghost parts only. */
		preview?: readonly ContentRun[];
		/** Dev check: told when the kind's snippet rendered `content()`. */
		onrender?: () => void;
	} = $props();

	// Called once per mount: the kind's snippet rendered `content()`.
	(() => onrender?.())();

	const edytor = getContext<Edytor>('edytor');
	const cell = $derived(preview ? undefined : edytor.cells?.get(id));
	const parts = $derived(cell ? edytor.pin.parts(cell) : []);
	const epoch = $derived(edytor.cells?.epoch(id) ?? 0);
	const transform = $derived(cell?.type ? edytor.definitionOf(cell.type).transformText : undefined);
	const placeholder = $derived(edytor.placeholderAt(id));

	const EMPTY: Segment = {
		kind: 'text',
		key: START,
		text: '',
		runs: [],
		segOrd: 0,
		start: 0,
		end: 0
	};

	const rendersAtom = (part: AtomPart) => Boolean(edytor.inlineBlocks.get(part.type)?.snippet);
	const keyOf = (part: Part) => (part.kind === 'text' ? `s:${part.key}:${epoch}` : `a:${part.id}`);
	const view = (segment: Segment) => edytor.pin.shown(cell!, segment, transform);
	const ghost = (segment: Segment) =>
		segmentDeltas(
			{ id, type: cell?.type ?? '', data: undefined } as Cell,
			segment,
			preview ? undefined : transform
		);

	const own = $derived(preview ? partsOf(preview) : parts);
	const first = $derived((own[0]?.kind === 'text' ? own[0] : undefined) ?? EMPTY);
	const firstText = $derived.by(() => {
		void parts;
		return preview ? undefined : edytor.textAt(id, 0);
	});

	type Entry =
		| { key: string; kind: 'text'; part: Segment; ordinal: number }
		| { key: string; kind: 'rest'; deltas: readonly RenderDelta[] }
		| { key: string; kind: 'atom'; part: AtomPart }
		| { key: string; kind: 'ghost'; parts: readonly Part[] };
	const entries = $derived.by(() => {
		const list: Entry[] = [];
		let ordinal = 0;
		for (const part of own) {
			if (part.kind !== 'text') {
				if (rendersAtom(part)) list.push({ key: keyOf(part), kind: 'atom', part });
				continue;
			}
			if (ordinal) list.push({ key: keyOf(part), kind: 'text', part, ordinal });
			ordinal++;
			const rest = preview ? [] : edytor.pin.rest(id, part.key);
			if (rest.length) list.push({ key: `r:${part.key}`, kind: 'rest', deltas: rest });
		}
		if (!preview)
			edytor.suggestions.at(id).end.forEach((s, index) =>
				list.push({
					key: `g:${index}`,
					kind: 'ghost',
					parts: partsOf(jsonContentToItems(s.content[0]?.content ?? [], false, () => s.id))
				})
			);
		return list;
	});
</script>

<!--
-->{#snippet session(
	parts: readonly Part[]
)}<!--
	-->{#each parts as part, index (index)}<!--
		-->{#if part.kind === 'text'}<!--
--><RenderText
				text={undefined}
				deltas={ghost(part)}
				newline={part.text.endsWith('\n')}
			/><!--
		-->{:else if rendersAtom(part)}<!--
--><RenderInlineBlock
				block={undefined}
				{part}
			/><!--
		-->{/if}<!--
	-->{/each}<!--
-->{/snippet}<!--
-->{#key epoch}<RenderText
		text={firstText}
		deltas={preview ? ghost(first) : view(first)}
		line={!entries.length}
		newline={first.text.endsWith('\n')}
		placeholder={preview ? null : placeholder}
	/>{/key}<!--
-->{#each entries as entry (entry.key)}<!--
	-->{#if entry.kind === 'text'}<!--
--><RenderText
			text={preview ? undefined : edytor.textAt(id, entry.ordinal)}
			deltas={preview ? ghost(entry.part) : view(entry.part)}
			newline={entry.part.text.endsWith('\n')}
			placeholder={preview ? null : placeholder}
		/><!--
	-->{:else if entry.kind === 'atom'}<!--
--><RenderInlineBlock
			block={preview ? undefined : edytor.atomAt(id, entry.part.id)}
			part={entry.part}
		/><!--
	-->{:else if entry.kind === 'rest'}<!--
--><RenderText
			text={undefined}
			deltas={entry.deltas}
			newline={false}
			rest
		/><!--
	-->{:else}<!--
	--><span
			data-edytor-text-suggestion
			contentEditable="false"
			style="user-select: none; pointer-events: none">{@render session(entry.parts)}</span
		><!--
	-->{/if}<!--
-->{/each}<!--
-->
