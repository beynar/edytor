<script lang="ts">
	import {
		Edytor,
		commentsPlugin,
		createCommentsController,
		richTextPlugin,
		type CommentsController,
		type CommentsState,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let ctrl = $state.raw<CommentsController | undefined>();
	let commentsState = $state<CommentsState>({ threads: [], activeThreadId: null });
	let replyText = $state('');

	$effect(() => {
		if (!editor) return;
		const c = createCommentsController(editor, {
			user: { id: 'ada', name: 'Ada Lovelace', color: '#9065b0' }
		});
		ctrl = c;
		commentsState = c.state;
		const off = c.subscribe((next) => (commentsState = next));
		return () => {
			off();
			c.destroy();
			ctrl = undefined;
		};
	});

	function sendReply(threadId: string) {
		if (!ctrl || !replyText.trim()) return;
		if (ctrl.reply(threadId, replyText.trim())) replyText = '';
	}
</script>

<Edytor {initial} plugins={[richTextPlugin(), commentsPlugin(), ...plugins]} bind:editor aria-label="Comments demo" />

<aside aria-label="Comments">
	{#each commentsState.threads as thread (thread.id)}
		<div class="card" data-active={commentsState.activeThreadId === thread.id}>
			<button type="button" onclick={() => ctrl?.selectThread(thread.id)}>
				“{thread.quote}” ({thread.comments.length})
			</button>
			{#each thread.comments as msg (msg.id)}
				<p><strong>{ctrl?.authorOf(msg.author).name ?? msg.author}</strong>: {msg.body}</p>
			{/each}
			{#if commentsState.activeThreadId === thread.id}
				<input bind:value={replyText} placeholder="Reply…" aria-label="Reply" />
				<button type="button" onclick={() => sendReply(thread.id)}>Reply</button>
			{/if}
		</div>
	{/each}
</aside>
