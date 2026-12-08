<script lang="ts">
	import { page } from '$app/state';
	import {
		Edytor,
		commentsPlugin,
		createCommentsController,
		richTextPlugin,
		type CommentsController,
		type Editor,
		type JsonDoc
	} from '$lib/index.js';
	import { EdytorChrome } from '$registry/edytor/chrome/index.js';

	const initial: JsonDoc = {
		children: [
			{
				id: 'a',
				type: 'paragraph',
				runs: [{ text: 'The quick brown fox jumps over the dog.' }]
			},
			{ id: 'b', type: 'paragraph', runs: [{ text: 'A second paragraph of text.' }] },
			{ id: 'c', type: 'paragraph', runs: [{ text: 'The last line.' }] }
		]
	};

	const readonly = page.url.searchParams.get('readonly') === 'true';
	let editor = $state<Editor | undefined>();
	let comments = $state<CommentsController | null>(null);

	$effect(() => {
		if (!editor) return;
		const ctrl = createCommentsController(editor, {
			user: { id: 'ada', name: 'Ada Lovelace' }
		});
		comments = ctrl;
		const hooks = window as unknown as { __COMMENTS__: unknown; __EDYTOR__: unknown };
		hooks.__EDYTOR__ = editor;
		hooks.__COMMENTS__ = ctrl;
		return () => {
			ctrl.destroy();
			comments = null;
		};
	});
</script>

<main>
	<Edytor
		{initial}
		bind:editor
		plugins={[richTextPlugin(), commentsPlugin()]}
		{readonly}
		aria-label="Page"
	>
		<EdytorChrome {comments} {readonly} />
	</Edytor>
</main>

<style>
	main {
		max-width: 560px;
		margin: 160px 0 0 48px;
		font: 16px/1.5 sans-serif;
	}
</style>
