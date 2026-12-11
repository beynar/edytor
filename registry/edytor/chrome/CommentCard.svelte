<script lang="ts">
	import { tick } from 'svelte';
	import type { CommentAuthor, CommentThread, CommentsController, Selection } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { Textarea } from '$registry/ui/textarea/index.js';
	import { words } from './words.svelte.js';

	/**
	 * Notion's comment card, wired to v9's headless `CommentsController`:
	 * either a draft composer (when `thread` is omitted) or an existing thread
	 * with Resolve / Re-open, Delete, and reply composer when active.
	 */
	let {
		controller,
		thread,
		quote = '',
		active = false,
		readonly = false,
		author,
		selection,
		onCancel,
		onSubmit
	}: {
		controller: CommentsController;
		thread?: CommentThread;
		quote?: string;
		active?: boolean;
		readonly?: boolean;
		author?: CommentAuthor;
		selection?: Selection;
		onCancel?: () => void;
		onSubmit?: (thread: CommentThread) => void;
	} = $props();

	const labels = $derived(words.comments);
	let body = $state('');
	let failed = $state(false);

	const post = () => {
		const trimmed = body.trim();
		if (!trimmed) return false;
		failed = false;
		if (thread) {
			const msg = controller.reply(thread.id, trimmed, author);
			if (!msg) {
				failed = true;
				return false;
			}
			body = '';
			return true;
		}
		const created = controller.addThread(trimmed, {
			...(author ? { author } : {}),
			...(selection ? { selection } : {})
		});
		if (!created) {
			failed = true;
			return false;
		}
		body = '';
		onSubmit?.(created);
		return true;
	};

	const keydown = (event: KeyboardEvent) => {
		if (event.isComposing) return;
		if (event.key === 'Escape' && !thread) {
			event.preventDefault();
			onCancel?.();
		} else if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			const field = event.currentTarget as HTMLTextAreaElement;
			if (post()) field.value = '';
		}
	};

	const avatarInitial = (name: string | undefined) =>
		(
			String(name ?? '')
				.trim()
				.slice(0, 1) || '?'
		).toUpperCase();
</script>

{#snippet composer()}
	{@const label = thread ? labels.reply : labels.placeholder}
	<div data-edytor-comment-composer>
		<Textarea
			data-edytor-comment-field={thread ? undefined : ''}
			data-edytor-comment-reply={thread ? '' : undefined}
			rows={1}
			placeholder={label}
			aria-label={label}
			bind:value={body}
			onkeydown={keydown}
			{@attach !thread
				? (node) => void tick().then(() => node.focus({ preventScroll: true }))
				: () => {}}
		></Textarea>
		{#if !thread || body.trim()}
			<div data-edytor-comment-actions>
				{#if !thread && onCancel}
					<Button variant="ghost" data-edytor-comment-cancel onclick={onCancel}
						>{labels.cancel}</Button
					>
				{/if}
				<Button variant="ghost" data-edytor-comment-post disabled={!body.trim()} onclick={post}
					>{labels.post}</Button
				>
			</div>
		{/if}
	</div>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
	data-edytor-comment-card
	data-edytor-comment-new={thread ? undefined : ''}
	data-active={active ? '' : undefined}
	data-resolved={thread?.resolved ? '' : undefined}
	onclick={() => thread && controller.selectThread(thread.id)}
>
	<div data-comment-card>
		{#if !thread}
			{#if quote}
				<blockquote data-edytor-comment-quote>{quote}</blockquote>
			{/if}
			{@render composer()}
			{#if failed}<p data-edytor-comment-error role="alert">{labels.failed}</p>{/if}
		{:else}
			<div data-edytor-comment-head>
				{#if thread.quote}
					<blockquote data-edytor-comment-quote>{thread.quote}</blockquote>
				{/if}
				{#if !readonly}
					{#if thread.resolved}
						<Button
							variant="ghost"
							data-edytor-comment-reopen
							title={labels.reopen}
							onclick={(e) => {
								e.stopPropagation();
								controller.resolve(thread.id, false);
							}}>{labels.reopen}</Button
						>
					{:else}
						<Button
							variant="ghost"
							data-edytor-comment-resolve
							title={labels.resolve}
							aria-label={labels.resolve}
							onclick={(e) => {
								e.stopPropagation();
								controller.resolve(thread.id, true);
							}}>✓</Button
						>
					{/if}
					<Button
						variant="ghost"
						data-edytor-comment-delete
						title={labels.delete}
						aria-label={labels.delete}
						onclick={(e) => {
							e.stopPropagation();
							controller.removeThread(thread.id);
						}}>×</Button
					>
				{/if}
			</div>
			<ol data-edytor-comment-list>
				{#each thread.comments as comment (comment.id)}
					{@const authorInfo = controller.authorOf(comment.author)}
					<li data-edytor-comment={comment.id}>
						<div data-edytor-comment-meta>
							<span
								data-edytor-comment-avatar
								style:background={authorInfo.color ?? 'var(--primary)'}
								aria-hidden="true">{avatarInitial(authorInfo.name)}</span
							>
							<span data-edytor-comment-author>{authorInfo.name || labels.you}</span>
							<time data-edytor-comment-time datetime={new Date(comment.createdAt).toISOString()}
								>{labels.when(comment.createdAt)}</time
							>
						</div>
						<p data-edytor-comment-body>{comment.body}</p>
					</li>
				{/each}
			</ol>
			{#if active && !readonly && !thread.resolved}
				{@render composer()}
			{/if}
		{/if}
	</div>
</div>

<style>
	[data-comment-card] {
		padding: 10px 12px;
		border-radius: 8px;
		background: var(--edytor-comments-background, var(--popover));
		box-shadow:
			var(--accent) 0 0 0 1px,
			var(--border) 0 3px 6px;
		font:
			14px/1.45 ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI',
			Helvetica,
			sans-serif;
		color: var(--edytor-comments-color, var(--popover-foreground));
	}
	[data-edytor-comment-card][data-active] [data-comment-card] {
		box-shadow:
			var(--border) 0 0 0 1px,
			var(--border) 0 6px 14px;
	}
	[data-edytor-comment-card][data-resolved] [data-comment-card] {
		opacity: 0.75;
	}
	[data-edytor-comment-head] {
		display: flex;
		align-items: flex-start;
		gap: 6px;
	}
	[data-edytor-comment-quote] {
		flex: 1;
		margin: 0 0 6px;
		padding-left: 8px;
		border-left: 2px solid var(--edytor-color-yellow, #cb9434);
		color: var(--muted-foreground);
		font-size: 13px;
		overflow: hidden;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
	}
	[data-edytor-comment-head] :global(button),
	:global([data-edytor-comment-delete]) {
		border: 0;
		border-radius: 4px;
		background: transparent;
		color: var(--muted-foreground);
		font: inherit;
		font-size: 13px;
		cursor: pointer;
		padding: 0 6px;
	}
	[data-edytor-comment-head] :global(button:hover),
	:global([data-edytor-comment-delete]:hover) {
		background: var(--accent);
	}
	[data-edytor-comment-list] {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	[data-edytor-comment-meta] {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	[data-edytor-comment-avatar] {
		width: 20px;
		height: 20px;
		border-radius: 50%;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: var(--primary-foreground);
		font-size: 11px;
		font-weight: 600;
		object-fit: cover;
	}
	[data-edytor-comment-author] {
		font-weight: 600;
		font-size: 13px;
	}
	[data-edytor-comment-time] {
		color: var(--muted-foreground);
		font-size: 12px;
	}
	[data-edytor-comment-body] {
		margin: 2px 0 0 26px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	[data-edytor-comment-composer] {
		margin-top: 8px;
	}
	[data-edytor-comment-composer] :global(textarea) {
		box-sizing: border-box;
		width: 100%;
		min-height: 32px;
		resize: vertical;
		border: 1px solid var(--border);
		border-radius: 6px;
		padding: 6px 8px;
		font: inherit;
		color: inherit;
		background: transparent;
		field-sizing: content;
	}
	[data-edytor-comment-actions] {
		display: flex;
		justify-content: flex-end;
		gap: 6px;
		margin-top: 6px;
	}
	[data-edytor-comment-actions] :global(button) {
		border: 0;
		border-radius: 6px;
		padding: 4px 10px;
		font: inherit;
		font-size: 13px;
		cursor: pointer;
		background: var(--accent);
		color: inherit;
	}
	:global([data-edytor-comment-post]) {
		background: var(--primary) !important;
		color: var(--primary-foreground) !important;
	}
	:global([data-edytor-comment-post]:disabled) {
		opacity: 0.4;
		cursor: default;
	}
	[data-edytor-comment-error] {
		margin: 6px 0 0;
		font-size: 12px;
		color: var(--destructive);
	}
</style>
