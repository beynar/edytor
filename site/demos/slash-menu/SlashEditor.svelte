<script lang="ts">
	import { Edytor, insertBlocks, type JsonDoc, type Plugin, type SlashItem } from 'edytor';
	import { EdytorChrome, defaultSlashItems, edytorPlugins } from '$lib/components/edytor/chrome/index.js';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();

	const customItems: SlashItem[] = [
		...defaultSlashItems(),
		{
			id: 'timestamp',
			label: 'Current date',
			group: 'Custom',
			keywords: ['date', 'today', 'now'],
			run: (ed, blockId) => {
				const pos = ed.doc.positionOf(blockId);
				if (!pos) return;
				insertBlocks(ed, pos.parent, pos.index + 1, [
					{ type: 'paragraph', runs: [{ text: new Date().toLocaleDateString() }] }
				]);
			}
		}
	];
</script>

<Edytor {initial} plugins={[...edytorPlugins(), ...plugins]} aria-label="Slash menu demo">
	<EdytorChrome slashMenu={customItems} />
</Edytor>
