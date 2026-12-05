<script lang="ts">
	import { CollaborativeEdytor, type Editor, type JsonDoc } from '$lib/index.js';
	import { EdytorChrome, edytorPlugins } from '$registry/edytor/chrome/index.js';
	import { demoWidgetBlock } from './DemoWidget.svelte';
	import { page } from '$app/state';
	import '$lib/themes/notion.css';
	import '$registry/edytor/chrome/tokens.css';
	import './demo.css';

	let editor = $state<Editor | undefined>();

	const PEOPLE = [
		{ id: 'ada', label: 'Ada Lovelace', description: 'Engineering' },
		{ id: 'alan', label: 'Alan Turing', description: 'Research' },
		{ id: 'grace', label: 'Grace Hopper', description: 'Compilers' },
		{ id: 'katherine', label: 'Katherine Johnson', description: 'Flight' }
	];
	const PAGES = [
		{ id: 'roadmap', title: 'Roadmap', icon: '🗺️', href: '#roadmap' },
		{ id: 'meeting-notes', title: 'Meeting notes', icon: '📝', href: '#meeting-notes' },
		{ id: 'design-system', title: 'Design system', icon: '🎨', href: '#design-system' }
	];
	const matching = (query: string, text: string) =>
		text.toLowerCase().includes(query.trim().toLowerCase());

	const plugins = edytorPlugins({
		mention: {
			search: (query) => PEOPLE.filter((person) => matching(query, person.label))
		},
		pageLink: {
			search: (query) => PAGES.filter((p) => matching(query, p.title))
		}
	});

	const showHandles = page.url.searchParams.get('handles') !== '0';

	const demoValue: JsonDoc = {
		children: [
			{
				id: 'page-title',
				type: 'heading',
				data: { level: 1 },
				runs: [{ text: 'A calmer place to think' }]
			},
			{
				id: 'page-intro',
				type: 'paragraph',
				runs: [
					{ text: 'Edytor is a canvas for notes that grow into something more. ' },
					{ text: 'Select text', marks: { bold: true } },
					{ text: ' to format it, or type ' },
					{ text: '/', marks: { code: true } },
					{ text: ' on a new line to add a block.' }
				]
			},
			{
				id: 'page-callout',
				type: 'callout',
				data: { icon: '💡' },
				runs: [{ text: 'Everything here is editable' }],
				children: [
					{
						id: 'page-callout-body',
						type: 'paragraph',
						runs: [
							{ text: 'Grab the six-dot handle', marks: { bold: true } },
							{ text: ' to move a block, nest it, or open its menu.' }
						]
					}
				]
			},
			{
				id: 'page-section',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: 'Make room for ideas' }]
			},
			{
				id: 'page-section-intro',
				type: 'paragraph',
				runs: [{ text: 'Start with a thought. Give it structure when you need it.' }]
			},
			{
				id: 'page-task-one',
				type: 'todo',
				data: { checked: false },
				runs: [{ text: 'Write down the first rough version' }]
			},
			{
				id: 'page-task-two',
				type: 'todo',
				data: { checked: false },
				runs: [{ text: 'Move related thoughts together' }]
			},
			{
				id: 'page-bullet-one',
				type: 'bullet',
				runs: [{ text: 'Blocks are the building pieces.' }]
			},
			{
				id: 'page-bullet-two',
				type: 'bullet',
				runs: [{ text: 'Your words stay yours, even as the page changes.' }]
			},
			{
				id: 'page-quote',
				type: 'quote',
				runs: [{ text: 'The best ideas rarely arrive in order.' }]
			},
			{
				id: 'page-columns',
				type: 'columns',
				children: [
					{
						id: 'page-column-left',
						type: 'column',
						children: [
							{
								id: 'page-column-left-text',
								type: 'paragraph',
								runs: [{ text: 'Put two thoughts side by side.' }]
							}
						]
					},
					{
						id: 'page-column-right',
						type: 'column',
						children: [
							{
								id: 'page-column-right-text',
								type: 'paragraph',
								runs: [{ text: 'Each column holds any block.' }]
							}
						]
					}
				]
			},
			{
				id: 'page-table',
				type: 'table',
				data: { headerRow: true },
				children: [
					{
						id: 'page-table-r1',
						type: 'tableRow',
						children: [
							{ id: 'page-table-c11', type: 'tableCell', runs: [{ text: 'Block' }] },
							{ id: 'page-table-c12', type: 'tableCell', runs: [{ text: 'What it holds' }] }
						]
					},
					{
						id: 'page-table-r2',
						type: 'tableRow',
						children: [
							{ id: 'page-table-c21', type: 'tableCell', runs: [{ text: 'Table' }] },
							{
								id: 'page-table-c22',
								type: 'tableCell',
								runs: [{ text: 'Rows of cells, each a line of text' }]
							}
						]
					},
					{
						id: 'page-table-r3',
						type: 'tableRow',
						children: [
							{ id: 'page-table-c31', type: 'tableCell', runs: [{ text: 'Columns' }] },
							{
								id: 'page-table-c32',
								type: 'tableCell',
								runs: [{ text: 'Any blocks, side by side' }]
							}
						]
					}
				]
			},
			{
				id: 'page-toggle',
				type: 'toggle',
				data: { open: true },
				runs: [{ text: 'A few more ways to work' }],
				children: [
					{
						id: 'page-toggle-child',
						type: 'paragraph',
						runs: [{ text: 'Turn a block into a heading, list, quote, callout, or code.' }]
					}
				]
			},
			{
				id: 'page-code',
				type: 'code',
				data: { language: 'typescript' },
				runs: [{ text: 'const idea = "start somewhere";' }]
			},
			{
				id: 'page-math',
				type: 'paragraph',
				runs: [
					{ text: 'Write math inline, like ' },
					{
						atom: true,
						type: 'inlineEquation',
						id: 'page-math-inline',
						data: { tex: 'e^{i\\pi} + 1 = 0' }
					},
					{ text: ', or as a block:' }
				]
			},
			{
				id: 'page-image',
				type: 'image',
				data: {
					src:
						'data:image/svg+xml,' +
						encodeURIComponent(
							'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160"><rect width="480" height="160" rx="8" fill="#dbe7f3"/><text x="240" y="88" font-family="sans-serif" font-size="18" text-anchor="middle" fill="#4a6079">Press me: the image block is selected</text></svg>'
						)
				},
				runs: [{ text: 'A caption: click in it to type at the click' }]
			},
			{
				id: 'page-widget',
				type: 'widget',
				data: { count: 0, note: '', taps: 0 },
				runs: [{ text: 'The widget’s caption' }]
			},
			{
				id: 'page-equation',
				type: 'equation',
				data: { tex: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}' }
			},
			{
				id: 'page-mentions',
				type: 'paragraph',
				runs: [
					{ text: 'Ask ' },
					{
						atom: true,
						type: 'mention',
						id: 'page-mention-ada',
						data: { id: 'ada', label: 'Ada Lovelace' }
					},
					{ text: ' about the ' },
					{
						atom: true,
						type: 'pageLink',
						id: 'page-link-roadmap',
						data: { id: 'roadmap', title: 'Roadmap', icon: '🗺️', href: '#roadmap' }
					},
					{ text: ': type ' },
					{ text: '@', marks: { code: true } },
					{ text: ' to mention someone, ' },
					{ text: '[[', marks: { code: true } },
					{ text: ' to link a page.' }
				]
			},
			{ id: 'page-end', type: 'paragraph', runs: [] }
		]
	};

	const bigValue = (doc: JsonDoc, count: number): JsonDoc =>
		count > 0
			? JSON.parse(
					JSON.stringify({
						children: Array.from({ length: count }, (_, i) => doc.children[i % doc.children.length])
					}),
					(key, value) => (key === 'id' ? undefined : value)
				)
			: doc;
	const initialValue = bigValue(demoValue, Number(page.url.searchParams.get('blocks')));
	const docName = page.url.searchParams.get('doc') ?? page.url.searchParams.get('blocks') ?? 'page';
	const room = `edytor-demo-${docName}`;
</script>

<svelte:head>
	<title>Edytor — A calmer place to think</title>
	<meta
		name="description"
		content="A living document playground for the Edytor rich text editor."
	/>
</svelte:head>

<div class="demo-shell edytor-notion">
	<aside class="demo-sidebar" aria-label="Workspace">
		<div class="workspace-switcher">
			<span class="workspace-avatar">E</span><span class="workspace-name">Edytor workspace</span
			><span class="workspace-chevron">⌄</span>
		</div>
		<div class="sidebar-section">
			<div class="sidebar-row"><span class="sidebar-icon">⌕</span><span>Search</span></div>
			<div class="sidebar-row"><span class="sidebar-icon">⌂</span><span>Home</span></div>
		</div>
		<div class="sidebar-section">
			<div class="sidebar-heading">Private</div>
			<div class="sidebar-row sidebar-row-active">
				<span class="sidebar-icon">🌱</span><span>A calmer place to think</span>
			</div>
		</div>
		<div class="sidebar-section">
			<div class="sidebar-heading">Try</div>
			<p class="sidebar-note">
				Type <kbd>/</kbd> for blocks, select text to format, drag <kbd>⋮⋮</kbd> to move, and click
				it for the block menu. Markdown works too: <kbd>#</kbd>, <kbd>-</kbd>,
				<kbd>[]</kbd>, <kbd>&gt;</kbd>, <kbd>**bold**</kbd>.
			</p>
		</div>
	</aside>
	<div class="demo-workspace">
		<header class="demo-topbar">
			<div class="demo-breadcrumbs">
				<span class="breadcrumb-icon">🌱</span><span>A calmer place to think</span>
			</div>
			<div class="topbar-actions">
				<span class="demo-indicator">Edited just now</span>
				<button type="button" title="Undo" aria-label="Undo" onclick={() => editor?.undo()}
					>↶</button
				>
				<button type="button" title="Redo" aria-label="Redo" onclick={() => editor?.redo()}
					>↷</button
				>
			</div>
		</header>
		<main class="demo-main">
			<div class="document-page">
				<div class="page-icon" aria-hidden="true">🌱</div>
				<div class="page-editor">
					<CollaborativeEdytor
						{plugins}
						blocks={{ widget: demoWidgetBlock }}
						initial={initialValue}
						{room}
						class="demo-edytor"
						aria-label="A calmer place to think"
						bind:editor
					>
						<EdytorChrome blockHandles={showHandles} marquee={{ container: '.demo-main' }} />
					</CollaborativeEdytor>
				</div>
			</div>
		</main>
	</div>
</div>
