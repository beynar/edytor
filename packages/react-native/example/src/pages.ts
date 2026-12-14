import type { JsonDoc } from '@edytor/react-native';

export type WorkspacePage = {
	id: string;
	icon: string;
	title: string;
	doc: JsonDoc;
};

export const WORKSPACE_USERS = [
	{ id: 'arnaud', label: 'Arnaud', description: 'Founder', icon: '⚡' },
	{ id: 'ada', label: 'Ada Lovelace', description: 'Engineering', icon: '🧠' },
	{ id: 'linus', label: 'Linus', description: 'Core Engine', icon: '🐧' },
	{ id: 'grace', label: 'Grace Hopper', description: 'Compilers', icon: '✨' }
] as const;

export const INITIAL_PAGES: WorkspacePage[] = [
	{
		id: 'kitchen-sink',
		icon: '🌱',
		title: 'Kitchen Sink',
		doc: {
			children: [
				{
					type: 'paragraph',
					runs: [
						{ text: 'Welcome to ' },
						{ text: 'Edytor Mobile', marks: { bold: true } },
						{ text: ' — running the real v10.2 engine inside a prewarmed WebView with ' },
						{ text: '100% native React Native chrome', marks: { code: true } },
						{ text: '.' }
					]
				},
				{
					type: 'statusCard',
					data: {
						icon: '🚀',
						title: 'Edytor 10.2 · React Native Launch',
						owner: 'Arnaud',
						status: 'on-track'
					}
				},
				{
					type: 'heading',
					data: { level: 2 },
					runs: [{ text: 'Try these gestures' }]
				},
				{
					type: 'todo',
					data: { checked: true },
					runs: [{ text: 'Zero-flash dark & light mode (tap the top-right toggle)' }]
				},
				{
					type: 'todo',
					data: { checked: false },
					runs: [
						{ text: 'Long-press any block', marks: { bold: true } },
						{ text: ' to select it and drag & drop it anywhere' }
					]
				},
				{
					type: 'todo',
					data: { checked: false },
					runs: [
						{ text: 'Tap the ' },
						{ text: 'Status Card', marks: { bold: true } },
						{ text: ' above to edit a live Custom Web Component from a native sheet' }
					]
				},
				{
					type: 'todo',
					data: { checked: false },
					runs: [
						{ text: 'Type ' },
						{ text: '/', marks: { code: true } },
						{ text: ' for slash menu, ' },
						{ text: '@', marks: { code: true } },
						{ text: ' for mentions, or ' },
						{ text: '[[', marks: { code: true } },
						{ text: ' to link pages' }
					]
				},
				{
					type: 'quote',
					runs: [
						{
							text: 'One owner per fact: editing, IME, tables and CRDT stay in Edytor; toolbars and sheets stay 100% native.'
						}
					]
				},
				{
					type: 'heading',
					data: { level: 2 },
					runs: [{ text: 'Architecture Matrix' }]
				},
				{
					type: 'table',
					data: { columns: [{ width: 130 }, { width: 140 }, { width: 130 }, { width: 140 }] },
					children: [
						{
							type: 'tableRow',
							children: [
								{ type: 'tableCell', runs: [{ text: 'Layer', marks: { bold: true } }] },
								{ type: 'tableCell', runs: [{ text: 'Owner', marks: { bold: true } }] },
								{ type: 'tableCell', runs: [{ text: 'Target', marks: { bold: true } }] },
								{ type: 'tableCell', runs: [{ text: 'Status', marks: { bold: true } }] }
							]
						},
						{
							type: 'tableRow',
							children: [
								{ type: 'tableCell', runs: [{ text: 'Editor & IME' }] },
								{ type: 'tableCell', runs: [{ text: 'WebView surface' }] },
								{ type: 'tableCell', runs: [{ text: '120 fps scroll' }] },
								{ type: 'tableCell', runs: [{ text: 'Verified' }] }
							]
						},
						{
							type: 'tableRow',
							children: [
								{ type: 'tableCell', runs: [{ text: 'Chrome & Sheets' }] },
								{ type: 'tableCell', runs: [{ text: 'React Native' }] },
								{ type: 'tableCell', runs: [{ text: 'Native driver' }] },
								{ type: 'tableCell', runs: [{ text: 'Verified' }] }
							]
						}
					]
				},
				{
					type: 'code',
					data: { language: 'typescript' },
					runs: [
						{
							text: "import { EdytorView } from '@edytor/react-native';\nimport { EdytorChrome } from '@edytor/react-native/chrome';"
						}
					]
				}
			]
		}
	},
	{
		id: 'roadmap',
		icon: '🗺️',
		title: 'Product Roadmap',
		doc: {
			children: [
				{
					type: 'statusCard',
					data: {
						icon: '⚡',
						title: '120fps Scroll & Native Keyboard Driver',
						owner: 'Ada Lovelace',
						status: 'shipped'
					}
				},
				{
					type: 'statusCard',
					data: {
						icon: '🎨',
						title: '3-Tier Theming & Custom Web Components',
						owner: 'Arnaud',
						status: 'on-track'
					}
				},
				{
					type: 'heading',
					data: { level: 2 },
					runs: [{ text: 'Next milestones' }]
				},
				{
					type: 'bullet',
					runs: [{ text: 'Live collaborative rooms over Cloudflare Durable Objects' }]
				},
				{
					type: 'bullet',
					runs: [{ text: 'Offline-first IndexedDB + SQLite Mode B sync' }]
				},
				{
					type: 'bullet',
					runs: [{ text: 'Custom native media & image picker bridge' }]
				}
			]
		}
	},
	{
		id: 'meeting-notes',
		icon: '📝',
		title: 'Weekly Sync',
		doc: {
			children: [
				{
					type: 'heading',
					data: { level: 2 },
					runs: [{ text: 'Action Items' }]
				},
				{
					type: 'todo',
					data: { checked: true },
					runs: [{ text: 'Publish edytor@10.2.0 to npm' }]
				},
				{
					type: 'todo',
					data: { checked: false },
					runs: [{ text: 'Verify iOS Simulator typing, dark mode & custom cards' }]
				},
				{
					type: 'paragraph',
					runs: [{ text: 'Switching pages via docKey reuses the warm WebView in under 15 ms.' }]
				}
			]
		}
	}
];
