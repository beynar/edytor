<script module lang="ts">
	/** The cover a user adds before choosing one: a soft gradient, as an SVG. */
	const defaultCover =
		'data:image/svg+xml,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e5f2fc"/><stop offset="1" stop-color="#f3ebf9"/></linearGradient></defs><rect width="1500" height="600" fill="url(#g)"/></svg>'
		);
</script>

<!--
	The starter editor (Edytor v9): `<Edytor>` (or `<CollaborativeEdytor>` when
	`room` is given) with the full v9 headless plugin suite, `<EdytorChrome />`,
	and the Notion-like page header (cover, icon, title, typed properties) stored
	in the document's data (`editor.doc.docData()`).
-->
<script lang="ts">
	import 'edytor/themes/notion.css';
	import '../chrome/tokens.css';
	import { onDestroy, tick, untrack } from 'svelte';
	import {
		CollaborativeEdytor,
		Edytor,
		caret,
		createCommentsController,
		createCrdtBackend,
		type CommentAuthor,
		type CommentsController
	} from 'edytor';
	import {
		getReviewController,
		reviewPlugin,
		type ReviewController,
		type ReviewState
	} from 'edytor/review';
	import ImageIcon from '@lucide/svelte/icons/image';
	import PencilIcon from '@lucide/svelte/icons/pencil-line';
	import SmileIcon from '@lucide/svelte/icons/smile';
	import { Button } from '$registry/ui/button/index.js';
	import EdytorChrome from '../chrome/EdytorChrome.svelte';
	import { words } from '../chrome/words.svelte.js';
	import Cover from './page/Cover.svelte';
	import IconPicker from './page/IconPicker.svelte';
	import PageIcon from './page/PageIcon.svelte';
	import Properties from './page/Properties.svelte';
	import PropertyCell from './page/PropertyCell.svelte';
	import Title from './page/Title.svelte';
	import { starterPlugins } from './starterPlugins.js';
	import type {
		StarterCoverPayload,
		StarterEditorProps,
		StarterIconPayload,
		StarterPageData,
		StarterPropertiesPayload,
		StarterPropertyValue,
		StarterTitlePayload
	} from './types.js';

	let {
		initial,
		backend,
		room,
		url,
		offline = true,
		storageNamespace,
		token,
		blocks,
		marks,
		keymap,
		defaultBlockType,
		placeholder,
		readonly = false,
		'aria-label': ariaLabel,
		class: className = '',
		plugins,
		extraPlugins,
		upload,
		people = [],
		pages,
		cover = true,
		icon = true,
		title = true,
		properties,
		editableProperties = true,
		propertyList,
		propertyCells,
		comments,
		user,
		locale = 'en-US',
		editor = $bindable(),
		presence = $bindable(),
		rootClass,
		review,
		toolbar = true,
		slashMenu = true,
		blockHandles = true,
		blockMenu = true,
		find = true,
		dnd = true,
		marquee = true
	}: StarterEditorProps = $props();

	const explicitUser = untrack<CommentAuthor | undefined>(() => {
		if (!user) return undefined;
		if (typeof user === 'string') {
			const match = people.find((p) => p.id === user);
			return { id: user, name: match?.label ?? user };
		}
		return user;
	});

	const reviewEnabled = untrack(() => {
		if (room) {
			if (review === true && !explicitUser && typeof window !== 'undefined') {
				console.warn(
					'[edytor/starter] <StarterEditor room="..." review /> requires an explicit `user` prop whose `id` matches `authorize().userId`; review is disabled to avoid room attribution rejection.'
				);
			}
			return review !== false && Boolean(explicitUser);
		}
		if (backend) return Boolean(backend.isCrdt) && review !== false;
		return review === true;
	});

	const reviewUser = untrack<CommentAuthor>(() => {
		if (explicitUser) return explicitUser;
		const first = people[0];
		return first ? { id: first.id, name: first.label } : { id: 'local', name: '' };
	});

	const ownedBackend = untrack(() =>
		!room && !backend && reviewEnabled ? createCrdtBackend({ initial }) : undefined
	);
	onDestroy(() => ownedBackend?.destroy());
	const effectiveBackend = $derived(backend ?? ownedBackend);

	// Read once, as `<Edytor>` reads its plugins.
	const list = untrack(() => [
		...starterPlugins({
			plugins,
			extraPlugins,
			upload,
			people,
			pages,
			comments: Boolean(comments)
		}),
		...(reviewEnabled
			? [
					((ed) =>
						ed.backend.isCrdt
							? reviewPlugin({ user: reviewUser })(ed)
							: {}) as import('edytor').Plugin
				]
			: [])
	]);

	const resolvedUser = $derived.by<CommentAuthor | undefined>(() => {
		if (!user) {
			const first = people[0];
			return first ? { id: first.id, name: first.label } : undefined;
		}
		if (typeof user === 'string') {
			const match = people.find((p) => p.id === user);
			return { id: user, name: match?.label ?? user };
		}
		return user;
	});

	const presenceUser = $derived(
		resolvedUser
			? {
					name: resolvedUser.name,
					...(resolvedUser.color ? { color: resolvedUser.color } : {})
				}
			: undefined
	);

	// Page metadata synced reactively with `editor.doc.docData()`.
	const seedData: StarterPageData = untrack(() => (initial?.data ?? {}) as StarterPageData);
	let pageData = $state<StarterPageData>(seedData);

	$effect(() => {
		const ed = editor;
		if (!ed) return;
		pageData = ed.doc.docData() as StarterPageData;
		return ed.onChange(() => {
			pageData = ed.doc.docData() as StarterPageData;
		});
	});

	// Room access can change without a document edit or a new editor instance.
	let writable = $state(false);
	$effect(() => {
		const ed = editor;
		const update = () => {
			writable = !!ed && !ed.readonly;
		};
		update();
		return ed?.subscribe(update);
	});
	const editable = $derived(!readonly && writable);

	const patchPageData = (patch: Record<string, unknown>) => {
		if (!editable || !editor) return;
		editor.transact((tx) => {
			tx.patch(null, { data: patch });
		});
	};

	let root = $state<HTMLElement>();
	const refocus = async (...selectors: string[]) => {
		await tick();
		const active = root?.ownerDocument.activeElement;
		if (active && active !== root?.ownerDocument.body && root?.contains(active)) return;
		for (const selector of selectors) {
			const next = root?.querySelector<HTMLElement>(selector);
			if (next) return next.focus();
		}
	};

	const setCover = (next: StarterPageData['cover']) => {
		patchPageData({
			cover: next ? { url: next.url, position: next.position ?? 50 } : undefined
		});
		void refocus('[data-edytor-starter-change-cover]', '[data-edytor-starter-add-cover]');
	};

	const setIcon = (next: StarterPageData['icon']) => {
		patchPageData({ icon: next ?? undefined });
		void refocus('[data-edytor-starter-icon] button', '[data-edytor-starter-add-icon]');
	};

	const setTitle = (next: string) => {
		if ((pageData.title ?? '') === next) return;
		patchPageData({ title: next });
	};

	const setProperty = (id: string, next: StarterPropertyValue | undefined) => {
		const empty =
			next === undefined || next === null || next === '' || (Array.isArray(next) && !next.length);
		const current = { ...(pageData.properties ?? {}) };
		if (empty) delete current[id];
		else current[id] = next;
		patchPageData({
			properties: Object.keys(current).length ? current : undefined
		});
	};

	const showProperty = (id: string, shown: boolean) => {
		const current = { ...(pageData.shownProperties ?? {}), [id]: shown };
		patchPageData({ shownProperties: current });
	};

	/** Move the caret to the start of the first block and focus the editing surface. */
	const enter = () => {
		if (!editor) return;
		const first = editor.doc.order()[0];
		if (first) editor.setSelection(caret(first, 0));
		root?.querySelector<HTMLElement>('[data-edytor]')?.focus();
	};

	// ── Optional CRDT review controller (review bar) ───────────────────────
	let reviewCtrl = $state.raw<ReviewController | null>(null);
	let reviewState = $state<Pick<ReviewState, 'suggesting' | 'items'>>({
		suggesting: false,
		items: []
	});

	$effect(() => {
		const ed = editor;
		if (!ed || !reviewEnabled) {
			reviewCtrl = null;
			reviewState = { suggesting: false, items: [] };
			return;
		}
		const ctrl = getReviewController(ed) ?? null;
		reviewCtrl = ctrl;
		if (!ctrl) {
			reviewState = { suggesting: false, items: [] };
			return;
		}
		reviewState = { suggesting: ctrl.state.suggesting, items: ctrl.state.items };
		return ctrl.subscribe((next) => {
			reviewState = { suggesting: next.suggesting, items: next.items };
		});
	});

	// ── Optional comments controller ───────────────────────────────────────
	let commentsCtrl = $state.raw<CommentsController | null>(null);

	$effect(() => {
		const ed = editor;
		if (!ed || !comments) {
			commentsCtrl = null;
			return;
		}
		const opts = typeof comments === 'object' ? comments : {};
		const ctrl = createCommentsController(ed, {
			user: untrack(() => resolvedUser),
			displayName: (id) => people.find((p) => p.id === id)?.label ?? id,
			...opts
		});
		commentsCtrl = ctrl;
		return () => {
			ctrl.destroy();
			commentsCtrl = null;
		};
	});

	const coverPayload: StarterCoverPayload = $derived({
		cover: pageData.cover,
		set: setCover,
		readonly: !editable,
		upload
	});
	const iconPayload: StarterIconPayload = $derived({
		icon: pageData.icon,
		set: setIcon,
		readonly: !editable,
		upload
	});
	const titlePayload: StarterTitlePayload = $derived({
		title: pageData.title ?? '',
		set: setTitle,
		enter,
		readonly: !editable
	});

	const schema = $derived(properties ?? []);
	const shownProperties = $derived(
		schema.filter((property) => pageData.shownProperties?.[property.id] ?? !property.hidden)
	);
	const uid = $props.id();
	const labelId = (id: string) => `${uid}-property-${id}`;
	const hiddenProperties = $derived(
		schema.filter((property) => !shownProperties.includes(property))
	);
	const propertiesPayload: Omit<StarterPropertiesPayload, 'cell'> = $derived({
		labelId,
		shown: shownProperties,
		hidden: hiddenProperties,
		addable: editable && editableProperties ? hiddenProperties : [],
		values: pageData.properties ?? {},
		set: setProperty,
		show: (id: string) => showProperty(id, true),
		hide: (id: string) => showProperty(id, false),
		readonly: !editable,
		editable: editable && editableProperties,
		people
	});

	const effectiveAriaLabel = $derived(ariaLabel ?? (pageData.title || words.starter.content));
	const marqueeOption = $derived(
		marquee ? ({ container: '[data-edytor-starter]' } as const) : false
	);
</script>

<div class={['edytor-notion', 'edytor-starter', rootClass]} data-edytor-starter bind:this={root}>
	{#if typeof cover === 'function'}
		{@render cover(coverPayload)}
	{:else if cover && pageData.cover?.url}
		<Cover {...coverPayload} />
	{/if}
	<div class="starter-page" data-has-cover={cover && pageData.cover?.url ? '' : undefined}>
		<div class="starter-header" role="group" aria-label={words.starter.page}>
			{#if typeof icon === 'function'}
				{@render icon(iconPayload)}
			{:else if icon && pageData.icon}
				<PageIcon {...iconPayload} />
			{/if}
			{#if editable && ((icon === true && !pageData.icon) || (cover === true && !pageData.cover?.url))}
				<div class="starter-controls" data-edytor-starter-controls>
					{#if icon === true && !pageData.icon}
						<IconPicker {upload} current={undefined} onpick={setIcon}>
							{#snippet trigger(props)}
								<Button
									{...props}
									variant="ghost"
									size="sm"
									class="text-muted-foreground font-normal"
									data-edytor-starter-add-icon
								>
									<SmileIcon />
									{words.starter.addIcon}
								</Button>
							{/snippet}
						</IconPicker>
					{/if}
					{#if cover === true && !pageData.cover?.url}
						<Button
							variant="ghost"
							size="sm"
							class="text-muted-foreground font-normal"
							data-edytor-starter-add-cover
							onclick={() => setCover({ url: defaultCover, position: 50 })}
						>
							<ImageIcon />
							{words.starter.addCover}
						</Button>
					{/if}
				</div>
			{/if}
			{#if typeof title === 'function'}
				{@render title(titlePayload)}
			{:else if title}
				<Title {...titlePayload} undo={() => editor?.undo()} redo={() => editor?.redo()} />
			{/if}
			{#if properties}
				{#snippet cell(property: (typeof schema)[number])}
					<PropertyCell
						{property}
						value={propertiesPayload.values[property.id]}
						set={(next) => setProperty(property.id, next)}
						readonly={!editable}
						{people}
						{locale}
						labelId={labelId(property.id)}
						snippet={propertyCells?.[property.type]}
					/>
				{/snippet}
				{#if propertyList}
					{@render propertyList({ ...propertiesPayload, cell })}
				{:else}
					<Properties {...propertiesPayload} {cell} />
				{/if}
			{/if}
		</div>

		{#if reviewEnabled && editable && reviewCtrl}
			<div class="starter-review" role="toolbar" aria-label={words.suggestions.suggestion}>
				<Button
					variant={reviewState.suggesting ? 'secondary' : 'ghost'}
					size="sm"
					aria-pressed={reviewState.suggesting}
					data-edytor-starter-suggesting
					onmousedown={(event) => event.preventDefault()}
					onclick={() => {
						if (reviewCtrl) reviewCtrl.suggesting = !reviewState.suggesting;
					}}
				>
					<PencilIcon />
					{reviewState.suggesting ? words.suggestions.suggesting : words.suggestions.editing}
				</Button>
				{#if reviewState.items.length > 0}
					<Button
						variant="ghost"
						size="sm"
						data-edytor-starter-accept-all
						onmousedown={(event) => event.preventDefault()}
						onclick={() => reviewCtrl?.acceptAll()}>{words.suggestions.acceptAll}</Button
					>
					<Button
						variant="ghost"
						size="sm"
						data-edytor-starter-reject-all
						onmousedown={(event) => event.preventDefault()}
						onclick={() => reviewCtrl?.rejectAll()}>{words.suggestions.rejectAll}</Button
					>
				{/if}
			</div>
		{/if}

		{#if room}
			<CollaborativeEdytor
				{room}
				{url}
				{offline}
				{storageNamespace}
				{token}
				user={presenceUser}
				{initial}
				plugins={list}
				{blocks}
				{marks}
				{keymap}
				{defaultBlockType}
				{placeholder}
				{readonly}
				aria-label={effectiveAriaLabel}
				class={className}
				bind:editor
				bind:presence
			>
				{#snippet children({ editor: ed })}
					<EdytorChrome
						editor={ed}
						{toolbar}
						{slashMenu}
						{blockHandles}
						{blockMenu}
						{find}
						{dnd}
						marquee={marqueeOption}
						comments={commentsCtrl}
						suggestions={reviewCtrl}
						{readonly}
					/>
				{/snippet}
			</CollaborativeEdytor>
		{:else}
			<Edytor
				backend={effectiveBackend}
				{initial}
				plugins={list}
				{blocks}
				{marks}
				{keymap}
				{defaultBlockType}
				{placeholder}
				{readonly}
				aria-label={effectiveAriaLabel}
				class={className}
				bind:editor
			>
				{#snippet children({ editor: ed })}
					<EdytorChrome
						editor={ed}
						{toolbar}
						{slashMenu}
						{blockHandles}
						{blockMenu}
						{find}
						{dnd}
						marquee={marqueeOption}
						comments={commentsCtrl}
						suggestions={reviewCtrl}
						{readonly}
					/>
				{/snippet}
			</Edytor>
		{/if}
	</div>
</div>

<style>
	.edytor-starter {
		position: relative;
		min-width: 0;
		background: var(--background);
		color: var(--foreground);
	}
	.starter-page {
		box-sizing: border-box;
		width: 100%;
		max-width: calc(
			var(--edytor-starter-max-width, 708px) + 2 * var(--edytor-starter-gutter, 96px)
		);
		margin: 0 auto;
		padding: 0 var(--edytor-starter-gutter, 96px) 30vh;
	}
	.starter-header {
		position: relative;
		padding-top: 80px;
	}
	.starter-page[data-has-cover] .starter-header {
		padding-top: 24px;
	}
	.starter-review {
		position: sticky;
		top: 0;
		z-index: 2;
		display: flex;
		justify-content: flex-end;
		gap: 2px;
		margin: 0 0 4px;
	}
	.starter-controls {
		position: relative;
		display: flex;
		flex-wrap: wrap;
		gap: 2px;
		margin: 0 0 4px -6px;
	}
	@media (hover: hover) {
		.starter-controls {
			opacity: 0;
			transition: opacity 120ms;
		}
		.starter-header:hover .starter-controls,
		.starter-controls:focus-within {
			opacity: 1;
		}
	}
	@media (max-width: 720px) {
		.starter-page {
			padding-inline: var(--edytor-starter-gutter-narrow, 16px);
		}
		.starter-header {
			padding-top: 40px;
		}
	}
</style>
