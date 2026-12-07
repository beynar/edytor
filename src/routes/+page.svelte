<script lang="ts">
	import { CollaborativeEdytor, type Editor, type JsonDoc } from '$lib/index.js';
	import { EdytorChrome, edytorPlugins } from '$registry/edytor/chrome/index.js';
	import { demoWidgetBlock } from './DemoWidget.svelte';
	import { page } from '$app/state';
	import '$lib/themes/notion.css';
	import '$registry/edytor/chrome/tokens.css';
	import 'katex/dist/katex.min.css';
	import './demo.css';

	let editor = $state.raw<Editor | undefined>();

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
		equation: {
			katex: () => import('katex')
		},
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
			// ── 0. Header + Live Table of Contents ────────────────────────────
			{
				id: 'page-title',
				type: 'heading',
				data: { level: 1 },
				runs: [{ text: 'A calmer place to think — Kitchen Sink' }]
			},
			{
				id: 'page-intro',
				type: 'paragraph',
				runs: [
					{ text: 'Edytor is a canvas for notes that grow into something more. ' },
					{ text: 'Select text', marks: { bold: true } },
					{ text: ' to format it, press ' },
					{ text: 'Mod+A', marks: { code: true } },
					{ text: ' repeatedly to climb nested blocks, or type ' },
					{ text: '/', marks: { code: true } },
					{ text: ' on a new line to add a block.' }
				]
			},
			{
				id: 'ks-toc',
				type: 'toc'
			},

			// ── 1. Inline Marks, Colors, Headings & Inline Atoms ──────────────
			{
				id: 'ks-marks-h2',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '1. Inline marks, colors & headings' }]
			},
			{
				id: 'ks-marks-all',
				type: 'paragraph',
				runs: [
					{ text: 'Bold', marks: { bold: true } },
					{ text: ', ' },
					{ text: 'italic', marks: { italic: true } },
					{ text: ', ' },
					{ text: 'underline', marks: { underline: true } },
					{ text: ', ' },
					{ text: 'strikethrough', marks: { strike: true } },
					{ text: ', ' },
					{ text: 'inline code', marks: { code: true } },
					{ text: ', x' },
					{ text: '2', marks: { superscript: true } },
					{ text: ', H' },
					{ text: '2', marks: { subscript: true } },
					{ text: 'O, ' },
					{ text: 'link', marks: { link: 'https://edytor.dev' } },
					{ text: ', ' },
					{ text: 'colored text', marks: { textColor: '#e11d48' } },
					{ text: ', ' },
					{ text: 'background', marks: { backgroundColor: '#fef08a' } },
					{ text: ', ' },
					{ text: 'highlight', marks: { highlight: '#bbf7d0' } },
					{ text: ', and ' },
					{
						text: 'bold + italic + blue',
						marks: { bold: true, italic: true, textColor: '#2563eb' }
					},
					{ text: '.\nSoft line break (Shift+Enter) inside the same paragraph.' }
				]
			},
			{
				id: 'ks-h3',
				type: 'heading',
				data: { level: 3 },
				runs: [{ text: 'Heading level 3 + tinted blocks' }]
			},
			{
				id: 'ks-block-color',
				type: 'paragraph',
				data: { color: 'blue' },
				runs: [{ text: 'Block with text color (blue) — test BlockMenu Color and Turn into.' }]
			},
			{
				id: 'ks-block-bg',
				type: 'paragraph',
				data: { background: 'yellow' },
				runs: [
					{ text: 'Block with background tint (yellow) — test Mod+D duplicate & Mod+Shift+↑/↓.' }
				]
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
					{ text: ' and ' },
					{
						atom: true,
						type: 'mention',
						id: 'ks-mention-grace',
						data: { id: 'grace', label: 'Grace Hopper' }
					},
					{ text: ' about ' },
					{
						atom: true,
						type: 'pageLink',
						id: 'page-link-roadmap',
						data: { id: 'roadmap', title: 'Roadmap', icon: '🗺️', href: '#roadmap' }
					},
					{ text: ' / ' },
					{
						atom: true,
						type: 'pageLink',
						id: 'ks-link-design',
						data: {
							id: 'design-system',
							title: 'Design system',
							icon: '🎨',
							href: '#design-system'
						}
					},
					{ text: ': type ' },
					{ text: '@', marks: { code: true } },
					{ text: ' or ' },
					{ text: '[[', marks: { code: true } },
					{ text: '.' }
				]
			},

			// ── 2. Lists & Deep Nesting (Mod+A climb, Tab/Shift+Tab, Enter) ───
			{
				id: 'page-section',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '2. Lists & deep nesting (bullets, ordered, todos)' }]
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
				runs: [{ text: 'Unchecked parent todo (click checkbox or Mod+Enter)' }],
				children: [
					{
						id: 'ks-task-child-1',
						type: 'todo',
						data: { checked: true },
						runs: [{ text: 'Nested checked sub-task' }]
					},
					{
						id: 'ks-task-child-p',
						type: 'paragraph',
						runs: [{ text: 'Nested paragraph under a todo item.' }]
					}
				]
			},
			{
				id: 'page-task-two',
				type: 'todo',
				data: { checked: true },
				runs: [{ text: 'Completed top-level todo' }]
			},
			{
				id: 'page-bullet-one',
				type: 'bullet',
				runs: [{ text: 'Bullet L1 — press Mod+A from L3 to climb L3 → L2 → L1 → doc' }],
				children: [
					{
						id: 'ks-bullet-l2',
						type: 'bullet',
						runs: [{ text: 'Bullet L2 (nested child)' }],
						children: [
							{
								id: 'ks-bullet-l3-a',
								type: 'bullet',
								runs: [{ text: 'Bullet L3 — test Enter, Tab, Shift+Tab, Backspace, Mod+A × 5' }]
							},
							{
								id: 'ks-bullet-l3-todo',
								type: 'todo',
								data: { checked: false },
								runs: [{ text: 'Todo L3 mixed inside a bullet list' }]
							}
						]
					},
					{
						id: 'ks-bullet-l2-ord',
						type: 'ordered',
						runs: [{ text: 'Ordered item nested inside a bullet' }]
					}
				]
			},
			{
				id: 'page-bullet-two',
				type: 'bullet',
				runs: [{ text: 'Bullet L1 sibling — your words stay yours, even as the page changes.' }]
			},
			{
				id: 'ks-ord-1',
				type: 'ordered',
				runs: [{ text: 'Ordered 1 — with nested ordered + code + quote' }],
				children: [
					{
						id: 'ks-ord-1a',
						type: 'ordered',
						runs: [{ text: 'Ordered 1.a' }],
						children: [
							{
								id: 'ks-ord-1a1',
								type: 'ordered',
								runs: [{ text: 'Ordered 1.a.i (3rd level)' }]
							}
						]
					},
					{
						id: 'ks-ord-code',
						type: 'code',
						data: { language: 'bash' },
						runs: [{ text: 'pnpm test:dom # code block nested inside an ordered list' }]
					},
					{
						id: 'ks-ord-quote',
						type: 'quote',
						runs: [{ text: 'Quote nested inside an ordered list item.' }]
					}
				]
			},
			{
				id: 'ks-ord-2',
				type: 'ordered',
				runs: [{ text: 'Ordered 2 — sibling counter check' }]
			},

			// ── 3. Containers & Cross-Nesting (Callout, Quote, Toggle) ────────
			{
				id: 'ks-containers-h2',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '3. Callouts, quotes & nested toggles' }]
			},
			{
				id: 'page-callout',
				type: 'callout',
				data: { icon: '💡', background: 'blue' },
				runs: [{ text: 'Everything here is editable (click icon or BlockMenu → Change icon)' }],
				children: [
					{
						id: 'page-callout-body',
						type: 'paragraph',
						runs: [
							{ text: 'Grab the six-dot handle', marks: { bold: true } },
							{ text: ' to move a block, nest it, or open its menu.' }
						]
					},
					{
						id: 'ks-callout-bullet',
						type: 'bullet',
						runs: [{ text: 'Bullet inside callout' }],
						children: [
							{
								id: 'ks-callout-bullet-2',
								type: 'bullet',
								runs: [{ text: 'Deep bullet inside callout' }]
							}
						]
					},
					{
						id: 'ks-callout-todo',
						type: 'todo',
						data: { checked: false },
						runs: [{ text: 'Todo inside callout' }]
					}
				]
			},
			{
				id: 'page-quote',
				type: 'quote',
				runs: [{ text: 'The best ideas rarely arrive in order.' }],
				children: [
					{
						id: 'ks-quote-p',
						type: 'paragraph',
						runs: [{ text: 'Paragraph nested inside a quote.' }]
					},
					{
						id: 'ks-quote-nested',
						type: 'quote',
						runs: [{ text: 'Nested quote inside a quote (test Mod+A climb).' }]
					}
				]
			},
			{
				id: 'page-toggle',
				type: 'toggle',
				data: { open: true },
				runs: [{ text: 'Open toggle containing nested toggle, callout, table & columns' }],
				children: [
					{
						id: 'page-toggle-child',
						type: 'paragraph',
						runs: [{ text: 'Turn a block into a heading, list, quote, callout, or code.' }]
					},
					{
						id: 'ks-toggle-nested-closed',
						type: 'toggle',
						data: { open: false },
						runs: [
							{ text: 'Nested CLOSED toggle (click arrow to expand; arrows skip when closed)' }
						],
						children: [
							{
								id: 'ks-toggle-nested-hidden-p',
								type: 'paragraph',
								runs: [{ text: 'Hidden paragraph inside nested toggle!' }]
							},
							{
								id: 'ks-toggle-nested-hidden-b',
								type: 'bullet',
								runs: [{ text: 'Hidden bullet inside nested toggle!' }]
							}
						]
					},
					{
						id: 'ks-toggle-callout',
						type: 'callout',
						data: { icon: '🔥', background: 'orange' },
						runs: [{ text: 'Callout nested inside a toggle' }]
					},
					{
						id: 'ks-toggle-table',
						type: 'table',
						data: { headerRow: true },
						children: [
							{
								id: 'ks-tt-r1',
								type: 'tableRow',
								children: [
									{ id: 'ks-tt-c11', type: 'tableCell', runs: [{ text: 'Nested Table' }] },
									{ id: 'ks-tt-c12', type: 'tableCell', runs: [{ text: 'Test Mod+A climb' }] }
								]
							},
							{
								id: 'ks-tt-r2',
								type: 'tableRow',
								children: [
									{ id: 'ks-tt-c21', type: 'tableCell', runs: [{ text: 'Cell text → Table' }] },
									{ id: 'ks-tt-c22', type: 'tableCell', runs: [{ text: '→ Toggle → All' }] }
								]
							}
						]
					},
					{
						id: 'ks-toggle-cols',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'ks-tc-1',
								type: 'column',
								children: [
									{
										id: 'ks-tc-1p',
										type: 'paragraph',
										runs: [{ text: 'Columns inside a toggle (left)' }]
									}
								]
							},
							{
								id: 'ks-tc-2',
								type: 'column',
								children: [
									{
										id: 'ks-tc-2p',
										type: 'paragraph',
										runs: [{ text: 'Columns inside a toggle (right)' }]
									}
								]
							}
						]
					}
				]
			},
			{
				id: 'ks-toggle-root-closed',
				type: 'toggle',
				data: { open: false },
				runs: [{ text: 'Closed toggle at root (ArrowDown skips hidden children)' }],
				children: [
					{
						id: 'ks-toggle-root-hidden',
						type: 'paragraph',
						runs: [{ text: 'Revealed when opened.' }]
					}
				]
			},

			// ── 4. Columns Layouts (2-col, 3-col weighted, nested blocks) ─────
			{
				id: 'ks-columns-h2',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '4. Columns layouts (2-col & 3-col weighted)' }]
			},
			{
				id: 'page-columns',
				type: 'columns',
				data: { count: 2 },
				children: [
					{
						id: 'page-column-left',
						type: 'column',
						children: [
							{
								id: 'page-column-left-text',
								type: 'paragraph',
								runs: [{ text: 'Put two thoughts side by side (drag gutter to resize).' }]
							},
							{
								id: 'ks-col-l-b1',
								type: 'bullet',
								runs: [{ text: 'Bullet inside column' }],
								children: [
									{
										id: 'ks-col-l-b2',
										type: 'bullet',
										runs: [{ text: 'Nested bullet inside column' }]
									}
								]
							},
							{
								id: 'ks-col-l-todo',
								type: 'todo',
								data: { checked: false },
								runs: [{ text: 'Todo inside column' }]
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
							},
							{
								id: 'ks-col-r-callout',
								type: 'callout',
								data: { icon: '✨', background: 'purple' },
								runs: [{ text: 'Callout inside right column' }]
							},
							{
								id: 'ks-col-r-code',
								type: 'code',
								data: { language: 'json' },
								runs: [{ text: '{ "column": "right", "editable": true }' }]
							}
						]
					}
				]
			},
			{
				id: 'ks-cols-3',
				type: 'columns',
				data: { count: 3 },
				children: [
					{
						id: 'ks-c3-1',
						type: 'column',
						data: { width: 1 },
						children: [
							{
								id: 'ks-c3-1-h3',
								type: 'heading',
								data: { level: 3 },
								runs: [{ text: 'Col 1 (1fr)' }]
							},
							{
								id: 'ks-c3-1-q',
								type: 'quote',
								runs: [{ text: 'Quote inside 3-col layout.' }]
							}
						]
					},
					{
						id: 'ks-c3-2',
						type: 'column',
						data: { width: 2 },
						children: [
							{
								id: 'ks-c3-2-h3',
								type: 'heading',
								data: { level: 3 },
								runs: [{ text: 'Col 2 (2fr) — table inside column' }]
							},
							{
								id: 'ks-c3-2-tbl',
								type: 'table',
								data: { headerRow: true },
								children: [
									{
										id: 'ks-c3t-r1',
										type: 'tableRow',
										children: [
											{ id: 'ks-c3t-c11', type: 'tableCell', runs: [{ text: 'Key' }] },
											{ id: 'ks-c3t-c12', type: 'tableCell', runs: [{ text: 'Value' }] }
										]
									},
									{
										id: 'ks-c3t-r2',
										type: 'tableRow',
										children: [
											{ id: 'ks-c3t-c21', type: 'tableCell', runs: [{ text: 'Nesting' }] },
											{ id: 'ks-c3t-c22', type: 'tableCell', runs: [{ text: 'Table in Column' }] }
										]
									}
								]
							}
						]
					},
					{
						id: 'ks-c3-3',
						type: 'column',
						data: { width: 1 },
						children: [
							{
								id: 'ks-c3-3-h3',
								type: 'heading',
								data: { level: 3 },
								runs: [{ text: 'Col 3 (1fr)' }]
							},
							{
								id: 'ks-c3-3-tg',
								type: 'toggle',
								data: { open: true },
								runs: [{ text: 'Toggle in col' }],
								children: [
									{
										id: 'ks-c3-3-eq',
										type: 'equation',
										data: { tex: 'a^2 + b^2 = c^2' }
									}
								]
							}
						]
					}
				]
			},

			// ── 5. Tables (Header row, header col, widths, rich cells & atoms) ─
			{
				id: 'ks-tables-h2',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '5. Tables (header row/col, resize, Tab nav, atoms)' }]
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
								runs: [{ text: 'Rows of cells, each a rich line of text (Tab / Shift+Tab)' }]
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
				id: 'ks-rich-table',
				type: 'table',
				data: { headerRow: true, headerColumn: true, columns: [160, 260, 220] },
				children: [
					{
						id: 'ks-rt-r1',
						type: 'tableRow',
						children: [
							{ id: 'ks-rt-c11', type: 'tableCell', runs: [{ text: 'Feature' }] },
							{ id: 'ks-rt-c12', type: 'tableCell', runs: [{ text: 'Rich content' }] },
							{ id: 'ks-rt-c13', type: 'tableCell', runs: [{ text: 'Owner' }] }
						]
					},
					{
						id: 'ks-rt-r2',
						type: 'tableRow',
						children: [
							{ id: 'ks-rt-c21', type: 'tableCell', runs: [{ text: 'Marks & Breaks' }] },
							{
								id: 'ks-rt-c22',
								type: 'tableCell',
								runs: [
									{ text: 'Bold', marks: { bold: true } },
									{ text: ', ' },
									{ text: 'code', marks: { code: true } },
									{ text: ', ' },
									{ text: 'link', marks: { link: 'https://edytor.dev' } },
									{ text: '\nSecond line inside cell' }
								]
							},
							{
								id: 'ks-rt-c23',
								type: 'tableCell',
								runs: [
									{
										atom: true,
										type: 'mention',
										id: 'ks-rt-m1',
										data: { id: 'alan', label: 'Alan Turing' }
									}
								]
							}
						]
					},
					{
						id: 'ks-rt-r3',
						type: 'tableRow',
						children: [
							{ id: 'ks-rt-c31', type: 'tableCell', runs: [{ text: 'Inline Math' }] },
							{
								id: 'ks-rt-c32',
								type: 'tableCell',
								runs: [
									{ text: 'Formula: ' },
									{
										atom: true,
										type: 'equation',
										id: 'ks-rt-eq1',
										data: { tex: '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}' }
									}
								]
							},
							{
								id: 'ks-rt-c33',
								type: 'tableCell',
								runs: [{ text: 'Ready', marks: { textColor: '#16a34a', bold: true } }]
							}
						]
					}
				]
			},

			// ── 6. Code & Math Islands ────────────────────────────────────────
			{
				id: 'ks-code-math-h2',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '6. Code & Math islands' }]
			},
			{
				id: 'page-code',
				type: 'code',
				data: { language: 'typescript' },
				runs: [
					{
						text: [
							'// TypeScript island — test language picker, copy, Tab indent, Mod+A',
							'export function fibonacci(n: number): number {',
							'  if (n <= 1) return n;',
							'  return fibonacci(n - 1) + fibonacci(n - 2);',
							'}'
						].join('\n')
					}
				]
			},
			{
				id: 'ks-code-py',
				type: 'code',
				data: { language: 'python' },
				runs: [{ text: 'def greet(name: str) -> str:\n    return f"Hello, {name}!"' }]
			},
			{
				id: 'page-math',
				type: 'paragraph',
				runs: [
					{ text: 'Write math inline (click to edit or press Mod+Shift+E), like ' },
					{
						atom: true,
						type: 'equation',
						id: 'page-math-inline',
						data: { tex: 'e^{i\\pi} + 1 = 0' }
					},
					{ text: ', or as a block below:' }
				]
			},
			{
				id: 'page-equation',
				type: 'equation',
				data: { tex: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}' }
			},
			{
				id: 'ks-equation-empty',
				type: 'equation',
				data: { tex: '' }
			},

			// ── 7. Media, Embeds, Bookmarks, Pages, Widget & Void Stepping ────
			{
				id: 'ks-media-h2',
				type: 'heading',
				data: { level: 2 },
				runs: [{ text: '7. Media, void blocks, placeholders & custom widget' }]
			},
			{
				id: 'ks-divider-1',
				type: 'divider'
			},
			{
				id: 'page-image',
				type: 'image',
				data: {
					src: '/demo-image.svg',
					align: 'center'
				},
				runs: [{ text: 'A caption: click in it to type at the click (drag handles to resize)' }]
			},
			{
				id: 'ks-image-empty',
				type: 'image',
				data: {}
			},
			{
				id: 'ks-video-empty',
				type: 'video',
				data: {}
			},
			{
				id: 'ks-audio-empty',
				type: 'audio',
				data: {}
			},
			{
				id: 'ks-file-filled',
				type: 'file',
				data: { src: '/demo-image.svg', name: 'edytor-architecture-v9.svg', size: 12480 }
			},
			{
				id: 'ks-file-empty',
				type: 'file',
				data: {}
			},
			{
				id: 'ks-bookmark',
				type: 'bookmark',
				data: {
					url: 'https://edytor.dev',
					title: 'Edytor — Local-first Svelte 5 CRDT Editor',
					description:
						'Block-based rich text editor built on vendored Yjs v14 with Notion-grade UX.'
				}
			},
			{
				id: 'ks-embed-empty',
				type: 'embed',
				data: {}
			},
			{
				id: 'ks-subpage',
				type: 'page',
				data: { icon: '📘', title: 'Nested sub-page card (void block)', pageId: 'subpage-1' }
			},
			{
				id: 'page-widget',
				type: 'widget',
				data: { count: 0, note: '', taps: 0 },
				runs: [{ text: 'The widget’s caption' }]
			},
			{
				id: 'ks-void-label',
				type: 'paragraph',
				runs: [
					{
						text: 'Adjacent void blocks below (divider → equation → divider) — test ArrowUp/Down/Left/Right stepping:'
					}
				]
			},
			{ id: 'ks-adj-div-1', type: 'divider' },
			{
				id: 'ks-adj-eq',
				type: 'equation',
				data: { tex: '\\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0}' }
			},
			{ id: 'ks-adj-div-2', type: 'divider' },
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
	const room = `edytor-demo-v9-kitchen-${docName}`;

	const resetDemo = async () => {
		if (typeof indexedDB !== 'undefined') {
			const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
			const targets = dbs
				.map((d) => d.name)
				.filter((name): name is string => !!name && name.includes(room));
			if (!targets.length) targets.push(room);
			await Promise.all(
				targets.map(
					(name) =>
						new Promise<void>((resolve) => {
							const req = indexedDB.deleteDatabase(name);
							req.onsuccess = req.onerror = req.onblocked = () => resolve();
						})
				)
			);
		}
		location.reload();
	};
</script>

<svelte:head>
	<title>Edytor — A calmer place to think</title>
	<meta
		name="description"
		content="A living kitchen-sink playground for the Edytor v9 rich text editor."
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
				<span class="sidebar-icon">🌱</span><span>Kitchen Sink</span>
			</div>
		</div>
		<div class="sidebar-section">
			<div class="sidebar-heading">Shortcuts to test</div>
			<p class="sidebar-note">
				<kbd>/</kbd> slash menu · <kbd>Mod+A</kbd> climb nested blocks · <kbd>Mod+D</kbd> duplicate
				·
				<kbd>Mod+Shift+↑/↓</kbd> move · <kbd>Mod+/</kbd> block menu · <kbd>Mod+F</kbd> find ·
				<kbd>Mod+Shift+E</kbd> inline math · <kbd>Mod+Alt+0..9</kbd> turn into · <kbd>@</kbd> /
				<kbd>[[</kbd> triggers.
			</p>
		</div>
	</aside>
	<div class="demo-workspace">
		<header class="demo-topbar">
			<div class="demo-breadcrumbs">
				<span class="breadcrumb-icon">🌱</span><span>A calmer place to think — Kitchen Sink</span>
			</div>
			<div class="topbar-actions">
				<span class="demo-indicator">Kitchen Sink</span>
				<button
					type="button"
					title="Reset demo document"
					aria-label="Reset demo"
					onclick={resetDemo}>↺ Reset</button
				>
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
