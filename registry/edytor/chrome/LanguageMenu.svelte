<script module lang="ts">
	export type CodeLanguageOption = {
		readonly id: string;
		readonly label: string;
	};

	export const DEFAULT_CODE_LANGUAGES: readonly CodeLanguageOption[] = [
		{ id: 'plaintext', label: 'Plain text' },
		{ id: 'bash', label: 'Bash' },
		{ id: 'cpp', label: 'C++' },
		{ id: 'css', label: 'CSS' },
		{ id: 'diff', label: 'Diff' },
		{ id: 'docker', label: 'Docker' },
		{ id: 'go', label: 'Go' },
		{ id: 'html', label: 'HTML' },
		{ id: 'javascript', label: 'JavaScript' },
		{ id: 'json', label: 'JSON' },
		{ id: 'markdown', label: 'Markdown' },
		{ id: 'mermaid', label: 'Mermaid' },
		{ id: 'php', label: 'PHP' },
		{ id: 'python', label: 'Python' },
		{ id: 'rust', label: 'Rust' },
		{ id: 'sql', label: 'SQL' },
		{ id: 'svelte', label: 'Svelte' },
		{ id: 'toml', label: 'TOML' },
		{ id: 'typescript', label: 'TypeScript' },
		{ id: 'vue', label: 'Vue' },
		{ id: 'xml', label: 'XML' },
		{ id: 'yaml', label: 'YAML' }
	];
</script>

<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import { setCodeLanguage, type BlockId, type Editor } from 'edytor';
	import { Input } from '$registry/ui/input/index.js';
	import { float } from './float.js';
	import { words } from './words.svelte.js';

	/** Searchable code block language menu wired to v9's `setCodeLanguage`. */
	let {
		editor,
		blockId,
		current = '',
		languages = DEFAULT_CODE_LANGUAGES,
		anchor = null,
		onClose
	}: {
		editor: Editor;
		blockId: BlockId;
		current?: string;
		languages?: readonly CodeLanguageOption[];
		anchor?: Element | VirtualElement | null;
		onClose?: () => void;
	} = $props();

	let query = $state('');
	let selectedIndex = $state(0);

	const filtered = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (!q) return languages;
		return languages.filter(
			(l) => l.label.toLowerCase().includes(q) || l.id.toLowerCase().includes(q)
		);
	});

	$effect(() => {
		if (selectedIndex >= filtered.length) selectedIndex = Math.max(0, filtered.length - 1);
	});

	const pick = (item: CodeLanguageOption) => {
		setCodeLanguage(editor, blockId, item.id);
		onClose?.();
	};

	const onkeydown = (event: KeyboardEvent) => {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			if (filtered.length) selectedIndex = (selectedIndex + 1) % filtered.length;
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			if (filtered.length) selectedIndex = (selectedIndex - 1 + filtered.length) % filtered.length;
		} else if (event.key === 'Enter') {
			event.preventDefault();
			const item = filtered[selectedIndex];
			if (item) pick(item);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			onClose?.();
		}
	};
</script>

<div data-edytor-code-language-menu {@attach anchor ? float(() => anchor, { gap: 4 }) : () => {}}>
	<Input
		type="text"
		placeholder={words.code.search}
		aria-label={words.code.language}
		spellcheck="false"
		autocomplete="off"
		autocapitalize="off"
		bind:value={query}
		{onkeydown}
		{@attach (node) => node.focus({ preventScroll: true })}
	/>
	<div data-edytor-code-language-list role="listbox" aria-label={words.code.language}>
		{#each filtered as item, index (item.id)}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<div
				role="option"
				tabindex="-1"
				aria-selected={selectedIndex === index}
				data-edytor-code-language-option={item.id}
				data-current={item.id === current ? '' : undefined}
				data-selected={selectedIndex === index}
				onmousemove={() => (selectedIndex = index)}
				onclick={() => pick(item)}
			>
				{item.label}
			</div>
		{/each}
	</div>
	{#if filtered.length === 0}
		<div data-edytor-code-language-empty role="status">{words.code.noResults}</div>
	{/if}
</div>

<style>
	[data-edytor-code-language-menu] {
		z-index: 45;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		width: 220px;
		padding: 4px;
		border-radius: 10px;
		background: var(--edytor-menu-background, var(--popover));
		color: var(--edytor-menu-color, var(--popover-foreground));
		box-shadow:
			0 14px 28px -6px rgba(0, 0, 0, 0.1),
			0 2px 4px -1px rgba(0, 0, 0, 0.06),
			0 0 0 1px var(--border);
		font-size: 14px;
		line-height: 20px;
		font-family:
			ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI Variable Display',
			'Segoe UI',
			Helvetica,
			Arial,
			sans-serif;
	}
	[data-edytor-code-language-menu] :global(input) {
		box-sizing: border-box;
		width: 100%;
		margin: 0 0 4px;
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--muted);
		color: inherit;
		font: inherit;
		outline: none;
	}
	[data-edytor-code-language-menu] :global(input:focus) {
		border-color: var(--edytor-code-accent, var(--primary));
		box-shadow: 0 0 0 2px color-mix(in oklab, var(--ring) 20%, transparent);
	}
	[data-edytor-code-language-list] {
		max-height: 280px;
		overflow-y: auto;
	}
	[data-edytor-code-language-option] {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		height: 28px;
		padding: 0 8px;
		border-radius: 6px;
		white-space: nowrap;
		cursor: pointer;
		user-select: none;
	}
	[data-edytor-code-language-option][data-current]::after {
		content: '✓';
	}
	[data-edytor-code-language-option][data-selected='true'] {
		background: var(--border);
	}
	[data-edytor-code-language-empty] {
		padding: 4px 8px;
		color: var(--muted-foreground);
	}
</style>
