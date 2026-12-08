<script>
	import { Edytor, richTextPlugin } from 'edytor';

	const seed = {
		children: [
			{
				type: 'paragraph',
				id: 'ssr1',
				runs: [{ text: 'ssr ' }, { text: 'rendered', marks: { bold: true } }]
			}
		]
	};
</script>

<Edytor readonly initial={seed} plugins={[richTextPlugin()]} aria-label="SSR editor" />
