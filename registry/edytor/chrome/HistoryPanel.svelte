<script lang="ts">
	import type { Snippet } from 'svelte';
	import {
		Edytor,
		HistoryRequestError,
		richTextPlugin,
		versionDiff,
		type BlockSpec,
		type ContentRun,
		type Editor,
		type HistoryClient,
		type HistoryVersion,
		type JSONBlock,
		type JSONDoc,
		type JSONInlineBlock,
		type JSONText,
		type JsonDoc,
		type Plugin,
		type VersionDiff
	} from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { words } from './words.svelte.js';

	type HistoryStatus =
		| 'restoring'
		| 'restored'
		| 'unchanged'
		| 'unavailable'
		| 'undone'
		| 'nothingToUndo'
		| 'denied'
		| 'failed'
		| null;

	/** Convert a stored CRDT `JSONDoc` into a v9 `JsonDoc` for `<Edytor readonly />`. */
	const toV9Block = (block: JSONBlock): BlockSpec => ({
		...(block.id ? { id: block.id } : {}),
		type: block.type,
		...(block.data ? { data: block.data as Record<string, unknown> } : {}),
		...(block.content?.length
			? {
					runs: block.content.map((part): ContentRun => {
						if ('type' in part) {
							const inline = part as JSONInlineBlock;
							return {
								atom: true,
								id: inline.id ?? '',
								type: inline.type,
								...(inline.data ? { data: inline.data as Record<string, unknown> } : {})
							};
						}
						const text = part as JSONText;
						return text.marks ? { text: text.text, marks: text.marks } : { text: text.text };
					})
				}
			: {}),
		...(block.children?.length ? { children: block.children.map(toV9Block) } : {})
	});

	const toV9Doc = (doc: JSONDoc): JsonDoc => ({
		...(doc.data ? { data: doc.data as Record<string, unknown> } : {}),
		children: doc.children.map(toV9Block)
	});

	/** Convert a live v9 `JsonDoc` into a `JSONDoc` for `versionDiff`. */
	const fromV9Block = (spec: BlockSpec): JSONBlock => ({
		...(spec.id ? { id: spec.id } : {}),
		type: spec.type,
		...(spec.data ? { data: spec.data as JSONBlock['data'] } : {}),
		...(spec.runs?.length
			? {
					content: spec.runs.map((r): JSONText | JSONInlineBlock =>
						'atom' in r
							? { id: r.id, type: r.type, ...(r.data ? { data: r.data } : {}) }
							: {
									text: r.text,
									...(r.marks ? { marks: r.marks as JSONText['marks'] } : {})
								}
					)
				}
			: {}),
		...(spec.children?.length ? { children: spec.children.map(fromV9Block) } : {})
	});

	const fromV9Doc = (doc: JsonDoc): JSONDoc => ({
		...(doc.data ? { data: doc.data as JSONDoc['data'] } : {}),
		children: doc.children.map(fromV9Block)
	});

	/**
	 * Notion-style version history panel over v9 `HistoryClient` and `versionDiff`:
	 * previews any stored version in a readonly v9 `<Edytor>` with optional change
	 * highlights, and supports Restore and Undo restore.
	 */
	let {
		client,
		editor,
		plugins = [],
		defaultPlugins = true,
		readonly = false,
		locale,
		class: className,
		previewClass,
		row
	}: {
		client: HistoryClient;
		editor?: Editor;
		plugins?: readonly Plugin[];
		defaultPlugins?: boolean;
		readonly?: boolean;
		locale?: string | string[];
		class?: string;
		previewClass?: string;
		/** A version's row content, in place of its date, editors and time. */
		row?: Snippet<[HistoryVersion, { selected: boolean }]>;
	} = $props();

	let versions = $state<HistoryVersion[] | null>(null);
	let selected = $state<string | null>(null);
	let shown = $state<JSONDoc | null>(null);
	let shownKey = $state<string | null>(null);
	let reading = $state(false);
	let busy = $state(false);
	let undoable = $state(false);
	let highlight = $state(true);
	let status = $state<HistoryStatus>(null);
	let failed = $state(false);
	let docTick = $state(0);
	let previewHost = $state<HTMLElement>();

	$effect(() => {
		if (!editor) return;
		return editor.onChange(() => {
			docTick++;
		});
	});

	const dateFmt = $derived(
		new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' })
	);
	const timeFmt = $derived(new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }));

	const dateOf = (entry: HistoryVersion) => {
		const [y, m, d] = entry.date.split('-').map(Number);
		return y && m && d ? dateFmt.format(new Date(y, m - 1, d)) : entry.date;
	};
	const timeOf = (entry: HistoryVersion) => timeFmt.format(new Date(entry.at));

	const reportError = (err: unknown) => {
		failed = true;
		if (err instanceof HistoryRequestError && (err.status === 401 || err.status === 403)) {
			status = 'denied';
		} else {
			status = 'failed';
		}
	};

	const select = async (key: string) => {
		selected = key;
		reading = true;
		failed = false;
		try {
			const doc = await client.read(key);
			if (selected !== key) return;
			shown = doc;
			shownKey = key;
			if (!doc) status = 'unavailable';
		} catch (err) {
			if (selected === key) reportError(err);
		} finally {
			if (selected === key) reading = false;
		}
	};

	$effect(() => {
		let cancelled = false;
		versions = null;
		selected = null;
		shown = null;
		status = null;
		failed = false;
		void client
			.list()
			.then((list) => {
				if (cancelled) return;
				versions = list;
				if (list[0]) void select(list[0].key);
			})
			.catch((err) => {
				if (!cancelled) {
					versions = [];
					reportError(err);
				}
			});
		return () => {
			cancelled = true;
		};
	});

	const restore = async () => {
		if (!selected || busy) return;
		busy = true;
		failed = false;
		status = 'restoring';
		try {
			const res = await client.restore(selected);
			if (res.status === 'applied') {
				status = 'restored';
				undoable = true;
			} else if (res.status === 'noop') {
				status = 'unchanged';
			} else {
				status = 'unavailable';
			}
		} catch (err) {
			reportError(err);
		} finally {
			busy = false;
		}
	};

	const undo = async () => {
		if (busy) return;
		busy = true;
		failed = false;
		try {
			const res = await client.undo();
			if (res.status === 'applied') {
				status = 'undone';
				undoable = false;
			} else {
				status = 'nothingToUndo';
				undoable = false;
			}
		} catch (err) {
			reportError(err);
		} finally {
			busy = false;
		}
	};

	const selectedVersion = $derived(versions?.find((v) => v.key === selected) ?? null);

	const diff = $derived.by<VersionDiff | null>(() => {
		void docTick;
		if (!shown || !editor) return null;
		return versionDiff(shown, fromV9Doc(editor.doc.toJSON()));
	});

	const previewDoc = $derived.by<JsonDoc | null>(() => {
		if (!shown) return null;
		const src = highlight && diff ? diff.preview : shown;
		return toV9Doc(src);
	});

	const previewKey = $derived(`${shownKey ?? ''}:${highlight ? 'diff' : 'raw'}:${docTick}`);

	const previewPlugins = $derived<readonly Plugin[]>(
		defaultPlugins ? [...plugins, richTextPlugin()] : plugins
	);

	// Paint block-level diff markers on rendered v9 preview blocks when highlight is enabled.
	$effect(() => {
		const root = previewHost;
		const activeDiff = highlight ? diff : null;
		void previewKey;
		if (!root) return;
		for (const el of root.querySelectorAll<HTMLElement>('[data-edytor-block]')) {
			const id = el.getAttribute('data-edytor-block');
			const change = id && activeDiff ? activeDiff.changes.get(id) : undefined;
			if (change) el.setAttribute('data-edytor-version-change', change);
			else el.removeAttribute('data-edytor-version-change');
		}
	});

	const labels = $derived(words.history);
	const titleOf = (entry: HistoryVersion) =>
		`${dateOf(entry)} · ${entry.slot === 'am' ? labels.morning : labels.evening}`;
	const editorsOf = (entry: HistoryVersion) =>
		entry.editors.length === 0 && !entry.more
			? labels.noEditors
			: `${entry.editors.join(', ')}${entry.more ? ` ${labels.moreEditors(entry.more)}` : ''}`;

	const onListKeyDown = (event: KeyboardEvent) => {
		if (!versions?.length) return;
		const idx = versions.findIndex((v) => v.key === selected);
		const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
		if (!delta) return;
		event.preventDefault();
		const target = versions[(idx + delta + versions.length) % versions.length];
		if (!target) return;
		void select(target.key);
		(event.currentTarget as HTMLElement)
			.querySelector<HTMLElement>(`[data-edytor-history-version="${CSS.escape(target.key)}"]`)
			?.focus();
	};
</script>

<section data-edytor-history class={className} aria-label={labels.title}>
	<div data-edytor-history-body>
		<div data-edytor-history-preview>
			<header data-edytor-history-header>
				<h2 data-edytor-history-title>
					{selectedVersion ? titleOf(selectedVersion) : labels.title}
				</h2>
				{#if diff}
					<div data-edytor-history-legend>
						<label data-edytor-history-toggle>
							<input type="checkbox" bind:checked={highlight} />
							{labels.highlight}
						</label>
						{#if highlight}
							{#if diff.added + diff.removed + diff.changed === 0}
								<span data-edytor-history-count="same">{labels.same}</span>
							{/if}
							{#if diff.added}
								<span data-edytor-history-count="added">{labels.added(diff.added)}</span>
							{/if}
							{#if diff.removed}
								<span data-edytor-history-count="removed">{labels.removed(diff.removed)}</span>
							{/if}
							{#if diff.changed}
								<span data-edytor-history-count="changed">{labels.changed(diff.changed)}</span>
							{/if}
						{/if}
					</div>
				{/if}
			</header>
			<div data-edytor-history-page aria-busy={reading} bind:this={previewHost}>
				{#if previewDoc}
					{#key previewKey}
						<Edytor
							readonly
							initial={previewDoc}
							plugins={previewPlugins}
							class={previewClass}
							aria-label={labels.preview}
						/>
					{/key}
				{:else}
					<p data-edytor-history-placeholder>
						{reading || versions === null ? labels.loading : labels.choose}
					</p>
				{/if}
			</div>
		</div>
		<aside data-edytor-history-side>
			<h3 data-edytor-history-heading>{labels.versions}</h3>
			{#if versions === null}
				<p data-edytor-history-placeholder>{labels.loading}</p>
			{:else if versions.length === 0}
				<p data-edytor-history-placeholder>{labels.empty}</p>
			{:else}
				<ul
					data-edytor-history-list
					role="listbox"
					aria-label={labels.versions}
					onkeydown={onListKeyDown}
				>
					{#each versions as entry (entry.key)}
						<li role="presentation">
							<Button
								variant="ghost"
								role="option"
								aria-selected={entry.key === selected}
								data-edytor-history-version={entry.key}
								data-selected={entry.key === selected}
								onclick={() => void select(entry.key)}
							>
								{#if row}
									{@render row(entry, { selected: entry.key === selected })}
								{:else}
									<span data-edytor-history-version-title>{titleOf(entry)}</span>
									<span data-edytor-history-version-editors>{editorsOf(entry)}</span>
									<span data-edytor-history-version-time>
										{labels.saved}
										<time datetime={new Date(entry.at).toISOString()}>{timeOf(entry)}</time>
									</span>
								{/if}
							</Button>
						</li>
					{/each}
				</ul>
			{/if}
			<footer data-edytor-history-actions>
				<p
					data-edytor-history-status
					role="status"
					aria-live="polite"
					data-failed={failed || undefined}
				>
					{status ? labels[status] : ''}
				</p>
				{#if !readonly}
					<div data-edytor-history-buttons>
						{#if undoable}
							<Button
								variant="ghost"
								data-edytor-history-undo
								disabled={busy}
								onclick={() => void undo()}
							>
								{labels.undo}
							</Button>
						{/if}
						<Button
							variant="ghost"
							data-edytor-history-restore
							disabled={busy || selected === null || shown === null}
							onclick={() => void restore()}
						>
							{busy ? labels.restoring : labels.restore}
						</Button>
					</div>
				{/if}
			</footer>
		</aside>
	</div>
</section>

<style>
	[data-edytor-history] {
		container-type: inline-size;
		height: 100%;
		min-height: 0;
		color: inherit;
		font: inherit;
	}
	[data-edytor-history-body] {
		display: grid;
		grid-template-columns: minmax(0, 1fr) var(--edytor-history-side-width, 260px);
		height: 100%;
		min-height: 0;
	}
	[data-edytor-history-preview] {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	[data-edytor-history-header] {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 8px 16px;
		padding: 12px 16px;
		border-bottom: 1px solid var(--edytor-history-border, var(--accent));
	}
	[data-edytor-history-title] {
		margin: 0;
		font-size: 14px;
		font-weight: 600;
	}
	[data-edytor-history-legend] {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 12px;
		font-size: 12px;
		color: var(--edytor-history-muted, color-mix(in oklab, var(--foreground) 70%, transparent));
	}
	[data-edytor-history-toggle] {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		cursor: pointer;
	}
	[data-edytor-history-count]::before {
		content: '';
		display: inline-block;
		width: 8px;
		height: 8px;
		margin-inline-end: 4px;
		border-radius: 2px;
		background: currentColor;
		vertical-align: baseline;
	}
	[data-edytor-history-count='same']::before {
		display: none;
	}
	[data-edytor-history-count='added']::before {
		background: var(--edytor-version-added-bar, var(--edytor-color-green));
	}
	[data-edytor-history-count='removed']::before {
		background: var(--edytor-version-removed-bar, var(--destructive));
	}
	[data-edytor-history-count='changed']::before {
		background: var(--edytor-version-changed-bar, var(--edytor-color-yellow));
	}
	[data-edytor-history-page] {
		position: relative;
		flex: 1;
		min-height: 0;
		overflow: auto;
		padding: 16px 24px;
	}
	[data-edytor-history-page] :global([data-edytor-version-change='added']) {
		border-inline-start: 3px solid
			var(--edytor-version-added-bar, var(--edytor-color-green, #50946e));
		padding-inline-start: 8px;
	}
	[data-edytor-history-page] :global([data-edytor-version-change='removed']) {
		border-inline-start: 3px solid var(--edytor-version-removed-bar, var(--destructive));
		padding-inline-start: 8px;
		opacity: 0.7;
	}
	[data-edytor-history-page] :global([data-edytor-version-change='changed']) {
		border-inline-start: 3px solid
			var(--edytor-version-changed-bar, var(--edytor-color-yellow, #cb9434));
		padding-inline-start: 8px;
	}
	[data-edytor-history-side] {
		display: flex;
		flex-direction: column;
		min-height: 0;
		border-inline-start: 1px solid var(--edytor-history-border, var(--accent));
		background: var(--edytor-history-side, var(--muted));
	}
	[data-edytor-history-heading] {
		margin: 0;
		padding: 12px 12px 6px;
		font-size: 12px;
		font-weight: 500;
		color: var(--edytor-history-muted, color-mix(in oklab, var(--foreground) 70%, transparent));
	}
	[data-edytor-history-placeholder] {
		margin: 0;
		padding: 8px 12px;
		font-size: 13px;
		color: var(--edytor-history-muted, color-mix(in oklab, var(--foreground) 70%, transparent));
	}
	[data-edytor-history-list] {
		flex: 1;
		min-height: 0;
		overflow: auto;
		margin: 0;
		padding: 0 6px 6px;
		list-style: none;
	}
	[data-edytor-history-list] :global(button) {
		display: flex;
		flex-direction: column;
		gap: 2px;
		width: 100%;
		padding: 6px 8px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	[data-edytor-history-list] :global(button:hover) {
		background: var(--edytor-history-hover, var(--accent));
	}
	[data-edytor-history-list] :global(button[data-selected='true']) {
		background: var(--edytor-history-selected, color-mix(in oklab, var(--ring) 14%, transparent));
	}
	[data-edytor-history-version-title] {
		font-size: 14px;
		font-weight: 500;
	}
	[data-edytor-history-version-editors],
	[data-edytor-history-version-time] {
		font-size: 12px;
		color: var(--edytor-history-muted, color-mix(in oklab, var(--foreground) 70%, transparent));
		overflow-wrap: anywhere;
	}
	[data-edytor-history-actions] {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		border-top: 1px solid var(--edytor-history-border, var(--accent));
	}
	[data-edytor-history-status] {
		margin: 0;
		min-height: 1em;
		font-size: 12px;
		color: var(--edytor-history-muted, color-mix(in oklab, var(--foreground) 70%, transparent));
	}
	[data-edytor-history-status][data-failed] {
		color: var(
			--edytor-history-error,
			color-mix(in oklab, var(--destructive) 75%, var(--foreground))
		);
	}
	[data-edytor-history-buttons] {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
	[data-edytor-history-buttons] :global(button) {
		padding: 6px 12px;
		border: 1px solid var(--edytor-history-border, var(--border));
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		font-size: 14px;
		cursor: pointer;
	}
	[data-edytor-history] :global([data-edytor-history-restore]) {
		border-color: transparent !important;
		background: var(--edytor-history-accent, var(--primary)) !important;
		color: white !important;
		font-weight: 500;
	}
	[data-edytor-history-buttons] :global(button:disabled) {
		opacity: 0.5;
		cursor: default;
	}
	@container (max-width: 640px) {
		[data-edytor-history-body] {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: auto minmax(0, 1fr);
		}
		[data-edytor-history-side] {
			order: -1;
			max-height: min(45vh, 320px);
			border-inline-start: 0;
			border-bottom: 1px solid var(--edytor-history-border, var(--accent));
		}
	}
</style>
