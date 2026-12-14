<script lang="ts">
	import { untrack } from 'svelte';
	import {
		Edytor,
		audioPlugin,
		bookmarkPlugin,
		caret,
		codePlugin,
		columnsPlugin,
		commentsPlugin,
		createCommentsController,
		createCrdtBackend,
		createEditor,
		createPresence,
		createView,
		deleteBackward,
		deleteForward,
		dndPlugin,
		EDYTOR_FRAGMENT_MIME,
		embedPlugin,
		equationPlugin,
		filePlugin,
		findControllerOf,
		findPlugin,
		imagePlugin,
		insertColumns,
		insertTable,
		insertText,
		markdownShortcutsPlugin,
		mediaPlugin,
		mentionPlugin,
		nestBlock,
		pageLinkPlugin,
		pagePlugin,
		pasteDataTransfer,
		point,
		rangeSelection,
		readDomSelection,
		readDomText,
		richTextPlugin,
		scrollCaretIntoView,
		setBlockType,
		splitBlock,
		tablePlugin,
		tocPlugin,
		toggleMark,
		unnestBlock,
		videoPlugin,
		type BlockSpec,
		type CrdtBackend,
		type Editor,
		type JsonDoc,
		type KeyHandler,
		type Plugin,
		type PresenceHandle,
		type SyncHandle
	} from '$lib/index.js';
	import { BLOCK_ATTR, CONTENT_ATTR } from '$lib/view/domSelection.js';
	import { mountRemoteCarets } from '$lib/view/remoteCarets.js';
	import { connectSync } from '$lib/collab-entry.js';
	import { Y } from '$lib/crdt/engine.js';
	import { Awareness } from '$lib/crdt/protocols/awareness.js';
	import { bindIndexeddbProvider } from '$lib/crdt/providers/indexeddb.js';
	import { bindWebsocketProvider } from '$lib/crdt/providers/websocket.js';
	import { migrateV8Json, type JSONBlock, type JSONDoc } from '$lib/crdt/v9/migrate.js';
	import { EdytorChrome } from '$registry/edytor/chrome/index.js';
	import { getReviewController, reviewPlugin } from '$lib/review/index.js';
	import type { PageData } from './$types';
	import '$lib/themes/notion.css';
	import '$registry/edytor/chrome/tokens.css';

	let { data }: { data: PageData } = $props();

	/** V8-format scenario fixtures (migrated through `migrateV8Json` into v9 `JsonDoc`). */
	const v8Scenarios: Record<string, JSONDoc> = {
		basic: {
			children: [
				{ type: 'paragraph' },
				{ type: 'paragraph', content: [{ text: 'note' }] },
				{ type: 'paragraph', content: [{ text: 'tail' }] }
			]
		},
		equation: {
			children: [
				{
					type: 'paragraph',
					content: [
						{ text: 'see ' },
						{ type: 'inlineEquation', data: { expression: 'x^2' } },
						{ text: ' here' }
					]
				},
				{ type: 'equation', data: { expression: 'a+b' } },
				{ type: 'paragraph', content: [{ text: 'tail' }] }
			]
		},
		words: {
			children: [
				{ type: 'paragraph', content: [{ text: 'alpha beta gamma' }] },
				{ type: 'paragraph', content: [{ text: 'delta epsilon' }] }
			]
		},
		compositionRepeat: {
			children: [{ type: 'paragraph', content: [{ text: 'に' }] }]
		},
		callout: {
			children: [
				{ type: 'callout', content: [{ text: 'task' }], data: { icon: '!' } },
				{ type: 'paragraph', content: [{ text: 'after callout' }] }
			]
		},
		nested: {
			children: [
				{
					type: 'paragraph',
					content: [{ text: 'Hello' }],
					children: [
						{ type: 'paragraph', content: [{ text: 'Nested child' }] },
						{ type: 'paragraph', content: [{ text: 'Nested tail' }] }
					]
				},
				{ type: 'paragraph', content: [{ text: 'After' }] }
			]
		},
		nestedInline: {
			children: [
				{
					type: 'paragraph',
					content: [
						{ text: 'hello', marks: { bold: true } },
						{ type: 'mention' },
						{ text: 'World', marks: { bold: true } },
						{ type: 'mention' },
						{ text: 'Prout', marks: { bold: true } }
					],
					children: [{ type: 'paragraph', content: [{ text: 'One', marks: { bold: true } }] }]
				},
				{ type: 'paragraph', content: [{ text: 'After' }] }
			]
		},
		navigation: {
			children: [
				{ type: 'paragraph', content: [{ text: 'Start' }] },
				{
					type: 'paragraph',
					content: [{ text: 'Parent' }],
					children: [{ type: 'paragraph', content: [{ text: 'Nested middle' }] }]
				},
				{ type: 'image', content: [{ text: 'image caption' }] },
				{ type: 'paragraph', content: [{ text: 'Finish' }] }
			]
		},
		marks: {
			children: [
				{
					type: 'paragraph',
					content: [{ text: 'Alpha', marks: { bold: true } }, { text: ' beta' }]
				},
				{
					type: 'paragraph',
					content: [
						{ text: 'Gamma', marks: { italic: true } },
						{ text: ' delta', marks: { underline: true } }
					]
				}
			]
		},
		props: {
			children: [
				{ type: 'paragraph', content: [{ text: 'note' }] },
				{ type: 'paragraph', content: [{ text: 'card' }] }
			]
		},
		links: {
			children: [
				{
					type: 'paragraph',
					content: [{ text: 'Link', marks: { link: 'https://example.com' } }, { text: ' tail' }]
				}
			]
		},
		inline: {
			children: [
				{
					type: 'paragraph',
					content: [{ text: '' }, { type: 'mention', data: {} }, { text: 'tail' }]
				},
				{
					type: 'paragraph',
					content: [{ text: 'lead ' }, { type: 'mention', data: {} }, { text: ' end' }]
				}
			]
		},
		rtlInline: {
			children: [
				{
					type: 'paragraph',
					content: [{ text: 'שלום ' }, { type: 'mention', data: {} }, { text: ' סוף' }]
				}
			]
		},
		code: {
			children: [
				{
					type: 'code',
					content: [{ text: 'caption' }],
					children: [
						{ type: 'codeLine', content: [{ text: 'const a = 1;' }] },
						{ type: 'codeLine', content: [{ text: 'return a;' }] }
					]
				},
				{ type: 'paragraph', content: [{ text: 'after code' }] }
			]
		},
		void: {
			children: [
				{ type: 'image', content: [{ text: 'caption' }] },
				{ type: 'paragraph', content: [{ text: 'after image' }] }
			]
		},
		image: {
			children: [
				{
					id: 'img',
					type: 'image',
					data: { src: '/demo-image.svg' },
					content: [{ text: 'caption' }]
				},
				{ id: 'after', type: 'paragraph', content: [{ text: 'after image' }] }
			]
		},
		divider: {
			children: [
				{ type: 'paragraph', content: [{ text: 'before divider' }] },
				{ type: 'divider' },
				{ type: 'paragraph', content: [{ text: 'after divider' }] }
			]
		},
		lists: {
			children: [
				{
					type: 'ordered-list',
					children: [
						{ type: 'list-item', content: [{ text: 'First' }] },
						{
							type: 'list-item',
							content: [{ text: 'Second' }],
							children: [{ type: 'paragraph', content: [{ text: 'Nested item child' }] }]
						}
					]
				},
				{
					type: 'unordered-list',
					children: [{ type: 'list-item', content: [{ text: 'Bullet' }] }]
				}
			]
		},
		selection: {
			children: [
				{ type: 'paragraph', content: [{ text: 'First block' }] },
				{
					type: 'paragraph',
					content: [
						{ text: 'Marked ', marks: { bold: true } },
						{ text: 'middle', marks: { italic: true } }
					]
				},
				{
					type: 'paragraph',
					content: [{ text: 'lead ' }, { type: 'mention', data: {} }, { text: ' tail' }]
				}
			]
		},
		wordNavigation: {
			children: [
				{
					type: 'paragraph',
					content: [
						{ text: 'alpha ' },
						{ text: 'bold', marks: { bold: true } },
						{ text: ' ' },
						{ type: 'mention', data: {} },
						{ text: ' rocket 🚀 tail' }
					]
				}
			]
		},
		unicode: {
			children: [{ type: 'paragraph', content: [{ text: 'A 🚀 e\u0301 Z' }] }]
		},
		columns: {
			children: [
				{ id: 'P', type: 'paragraph', content: [{ text: 'before' }] },
				{
					id: 'C',
					type: 'columns',
					children: [
						{
							id: 'K1',
							type: 'column',
							children: [
								{ id: 'A', type: 'paragraph', content: [{ text: 'left one' }] },
								{ id: 'A2', type: 'paragraph', content: [{ text: 'left two' }] }
							]
						},
						{
							id: 'K2',
							type: 'column',
							children: [{ id: 'B', type: 'paragraph', content: [{ text: 'right' }] }]
						}
					]
				},
				{ id: 'Z', type: 'paragraph', content: [{ text: 'after' }] }
			]
		},
		table: {
			children: [
				{ id: 'P', type: 'paragraph', content: [{ text: 'before' }] },
				{
					id: 'T',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }], fullWidth: false },
					children: [
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{
									id: 'A',
									type: 'tableCell',
									data: { column: 'c1' },
									content: [{ text: 'alpha' }]
								},
								{ id: 'B', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'beta' }] }
							]
						},
						{
							id: 'R2',
							type: 'tableRow',
							children: [
								{
									id: 'C',
									type: 'tableCell',
									data: { column: 'c1' },
									content: [{ text: 'gamma' }]
								},
								{ id: 'D', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'delta' }] }
							]
						}
					]
				},
				{ id: 'Z', type: 'paragraph', content: [{ text: 'after' }] }
			]
		},
		polish: {
			children: [
				{ id: 'toc', type: 'toc' },
				{ id: 'title', type: 'heading', data: { level: 'h1' }, content: [{ text: 'Overview' }] },
				{ id: 'intro', type: 'paragraph', content: [{ text: 'Paint me' }] },
				{
					id: 'faq',
					type: 'toggle-heading',
					data: { level: 'h2' },
					content: [{ text: 'Questions' }],
					children: [{ id: 'answer', type: 'paragraph', content: [{ text: 'Answers' }] }]
				},
				{ id: 'sub', type: 'page', data: { pageId: 'page-2', title: 'Roadmap' } },
				...Array.from({ length: 40 }, (_, i) => ({
					id: `filler-${i}`,
					type: 'paragraph',
					content: [{ text: `filler ${i}` }]
				})),
				{ id: 'last', type: 'heading', data: { level: 'h2' }, content: [{ text: 'Far below' }] }
			]
		},
		collab: {
			children: [
				{ id: 'collab-b1', type: 'paragraph', content: [{ text: 'alpha' }] },
				{ id: 'collab-b2', type: 'paragraph', content: [{ text: 'beta' }] },
				{ id: 'collab-b3', type: 'paragraph', content: [{ text: 'gamma' }] }
			]
		}
	};

	const dstScenario: JsonDoc = {
		children: [
			{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta' }] },
			{ id: 'p2', type: 'heading', data: { level: 2 }, runs: [{ text: 'Section' }] },
			{ id: 'p3', type: 'bullet', runs: [{ text: 'Item one' }] },
			{
				id: 'p4',
				type: 'toggle',
				data: { open: true },
				runs: [{ text: 'Toggle' }],
				children: [{ id: 'p4a', type: 'paragraph', runs: [{ text: 'Inside' }] }]
			}
		]
	};

	const resolveInitial = (
		scenarioName: string,
		emptyPos: string | null,
		dstDoc: JSONDoc | undefined
	): JsonDoc => {
		if (!dstDoc && (scenarioName === 'dst' || scenarioName === 'dst-crdt')) {
			return structuredClone(dstScenario);
		}
		const base = structuredClone(dstDoc ?? v8Scenarios[scenarioName] ?? v8Scenarios.basic!);
		if (!dstDoc && scenarioName === 'basic') {
			const texts = ['lead', 'note', 'tail'];
			const emptyIdx = emptyPos === 'middle' ? 1 : emptyPos === 'last' ? 2 : 0;
			base.children.forEach((p, idx) => {
				if (idx === emptyIdx) delete p.content;
				else p.content = [{ text: texts[idx]! }];
			});
		}
		return migrateV8Json(base).doc;
	};

	const isCollabDst = $derived(data.scenario === 'collab-dst');
	const initial = $derived(resolveInitial(data.scenario, data.empty, data.dstDocument));
	const secondaryInitial: JsonDoc = {
		children: [{ type: 'paragraph', runs: [{ text: 'other' }] }]
	};

	let collabGeneration = $state(0);
	const needsCrdt = $derived(
		data.scenario === 'collab' ||
			data.scenario === 'dst-crdt' ||
			Boolean(data.shared) ||
			Boolean(data.collab) ||
			Boolean(data.collabws)
	);
	const backend = $derived.by<CrdtBackend | undefined>(() => {
		void collabGeneration;
		return needsCrdt
			? createCrdtBackend({ initial: data.collab || data.collabws ? undefined : initial })
			: undefined;
	});
	const backendA = $derived<CrdtBackend | undefined>(
		isCollabDst ? createCrdtBackend({ initial: dstScenario }) : undefined
	);
	const backendB = $derived<CrdtBackend | undefined>(
		isCollabDst
			? (() => {
					const b = createCrdtBackend();
					if (backendA) b.applyUpdate(backendA.encodeState(), 'remote');
					return b;
				})()
			: undefined
	);

	// Connect IndexedDB / WebSocket sync + presence + remote carets when collab query params are passed
	let syncHandle = $state.raw<SyncHandle | undefined>();
	let presenceHandle = $state.raw<PresenceHandle | undefined>();
	let editorShellEl = $state.raw<HTMLDivElement | undefined>();

	$effect(() => {
		const b = backend;
		if (!b || (!data.collab && !data.collabws)) return;
		const room = data.collabws ?? data.collab!;
		const seedIfFresh = () => {
			if (initial && b.order().length === 0) b.seed(initial);
		};
		if (data.collabws && data.wsserver && data.wssync === 'factory') {
			const handle = connectSync(b, {
				room,
				url: data.wsserver,
				offline: data.wspersist !== 'off',
				onSynced: seedIfFresh,
				onReseed: () => {
					collabGeneration++;
				}
			});
			syncHandle = handle;
			return () => {
				handle.destroy();
				syncHandle = undefined;
			};
		}
		if (data.collabws && data.wsserver) {
			const awareness = new Awareness(b.ydoc);
			const useIdb = data.wspersist !== 'off' && typeof indexedDB !== 'undefined';
			const idbApi = useIdb ? bindIndexeddbProvider(Y) : null;
			const persistName = `edytor:${data.wsserver.replace(/\/+$/, '')}/${room}`;
			const local = idbApi
				? new idbApi.IndexeddbPersistence(persistName, b.ydoc, { awareness, disableBc: true })
				: null;
			const { WebsocketProvider } = bindWebsocketProvider(Y);
			const ws = new WebsocketProvider(data.wsserver, room, b.ydoc, {
				awareness,
				disableBc: true,
				connect: !useIdb,
				maxBackoffTime: data.wsbackoff,
				resyncInterval: data.wsresync ?? -1
			});
			const w = window as unknown as Record<string, unknown>;
			w.__EDYTOR_COLLAB__ = { provider: ws, persistence: local, awareness };
			const ready = () => {
				seedIfFresh();
				if (useIdb && !ws._destroyed) ws.connect();
			};
			if (local) {
				local.on('synced', ready);
				local.on('failed', ready);
			} else {
				seedIfFresh();
			}
			const handle: SyncHandle = {
				awareness,
				access: 'write',
				onAccess: () => () => {},
				watchComments: () => () => {},
				setToken: () => {},
				destroy: () => {
					delete w.__EDYTOR_COLLAB__;
					ws.destroy();
					void local?.destroy();
					awareness.destroy();
				}
			};
			syncHandle = handle;
			return () => {
				handle.destroy();
				syncHandle = undefined;
			};
		}
		const handle = connectSync(b, {
			room,
			offline: data.wspersist !== 'off',
			onSynced: seedIfFresh
		});
		syncHandle = handle;
		return () => {
			handle.destroy();
			syncHandle = undefined;
		};
	});

	$effect(() => {
		const ed = editor;
		const sync = syncHandle;
		const shell = editorShellEl;
		if (!ed || !sync) return;
		const p = createPresence(ed, sync.awareness, { name: 'Peer' });
		presenceHandle = p;
		const editorEl = shell?.querySelector('[data-edytor]') as HTMLElement | null;
		const contentOf = (id: string): HTMLElement | undefined => {
			if (!editorEl) return undefined;
			const blockEl = editorEl.querySelector(`[${BLOCK_ATTR}="${id.replace(/["\\]/g, '\\$&')}"]`);
			return blockEl
				? ([...blockEl.querySelectorAll(`[${CONTENT_ATTR}]`)].find(
						(el) => el.closest(`[${BLOCK_ATTR}]`) === blockEl
					) as HTMLElement | undefined)
				: undefined;
		};
		const carets = shell && editorEl ? mountRemoteCarets(ed, shell, contentOf, p) : null;
		return () => {
			carets?.destroy();
			p.destroy();
			presenceHandle = undefined;
		};
	});

	type UploadHold = { __EDYTOR_UPLOAD_HOLD__?: boolean; __EDYTOR_RELEASE_UPLOADS__?: () => void };
	const heldUploads: (() => void)[] = [];
	const answerUpload = (resolve: () => void) => {
		const w = window as unknown as UploadHold;
		if (!w.__EDYTOR_UPLOAD_HOLD__) return void setTimeout(resolve, 150);
		heldUploads.push(resolve);
		w.__EDYTOR_RELEASE_UPLOADS__ = () => heldUploads.splice(0).forEach((fn) => fn());
	};
	const scenarioUpload = (file: File): Promise<string> =>
		new Promise((resolve, reject) => {
			if (!file.type.startsWith('image/')) {
				answerUpload(() => resolve(URL.createObjectURL(file)));
				return;
			}
			const reader = new FileReader();
			reader.onload = () => answerUpload(() => resolve(String(reader.result)));
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(file);
		});

	const emojiRulesPlugin: Plugin = (ed) => {
		const rules: readonly [RegExp, string][] = [
			[/:smile:$/, '😄'],
			[/->$/, '→'],
			[/\(c\)$/, '©']
		];
		return {
			onChange: (change) => {
				if (change.origin === 'emoji-rule') return;
				const sel = ed.selection;
				if (
					sel?.kind !== 'range' ||
					sel.anchor.block !== sel.focus.block ||
					sel.anchor.offset !== sel.focus.offset
				)
					return;
				const text = ed.doc.textOf(sel.anchor.block).slice(0, sel.anchor.offset);
				for (const [re, rep] of rules) {
					const m = text.match(re);
					if (m) {
						const start = sel.anchor.offset - m[0].length;
						ed.transact((tx) => {
							tx.splice(sel.anchor.block, start, m[0].length, rep);
							tx.select(caret(sel.anchor.block, start + rep.length));
						}, 'emoji-rule');
						return;
					}
				}
			}
		};
	};

	const keepBlocks: Plugin = (editor) => ({
		onBeforeCommit: () => editor.selection?.kind !== 'blocks'
	});
	const plugins = $derived<Plugin[]>([
		...(data.keepBlocks ? [keepBlocks] : []),
		richTextPlugin(),
		markdownShortcutsPlugin(),
		codePlugin(),
		tablePlugin(),
		...(data.columns ? [columnsPlugin()] : []),
		...(data.imageUploadsOnly
			? [
					imagePlugin({ upload: scenarioUpload }),
					videoPlugin(),
					audioPlugin(),
					filePlugin(),
					embedPlugin(),
					bookmarkPlugin(),
					pagePlugin({
						onOpen: (blockId, blockData, inNewTab) =>
							Object.assign(window, {
								__EDYTOR_OPENED_PAGE__: String(blockData.pageId ?? blockId),
								__EDYTOR_OPENED_IN_TAB__: Boolean(inNewTab)
							})
					})
				]
			: [
					mediaPlugin({
						upload: data.scenario === 'image' || data.uploads ? scenarioUpload : undefined,
						onOpen: (blockId, blockData, inNewTab) =>
							Object.assign(window, {
								__EDYTOR_OPENED_PAGE__: String(blockData.pageId ?? blockId),
								__EDYTOR_OPENED_IN_TAB__: Boolean(inNewTab)
							})
					})
				]),
		equationPlugin(),
		tocPlugin(),
		...(data.find ? [findPlugin()] : []),
		dndPlugin(),
		...(data.triggers
			? [
					mentionPlugin({
						search: (q) =>
							[
								{ id: 'u1', label: 'Ada Lovelace' },
								{ id: 'u2', label: 'Alan Turing' },
								{ id: 'u3', label: 'Grace Hopper' }
							].filter((p) => p.label.toLowerCase().includes(q.toLowerCase()))
					}),
					pageLinkPlugin({
						search: (q) =>
							new Promise<readonly { id: string; title: string; icon: string }[]>((resolve) =>
								setTimeout(
									() =>
										resolve(
											[
												{ id: 'p1', title: 'Roadmap', icon: '🗺️' },
												{ id: 'p2', title: 'Meeting notes', icon: '📝' }
											].filter((p) => p.title.toLowerCase().includes(q.toLowerCase()))
										),
									50
								)
							)
					}),
					emojiRulesPlugin
				]
			: []),
		commentsPlugin(),
		...(data.shared || data.scenario === 'dst-crdt'
			? [reviewPlugin({ user: { id: 'ada', name: 'Ada', color: '#2563eb' } })]
			: [])
	]);

	const keymap = $derived.by<Record<string, KeyHandler> | undefined>(() => {
		const map: Record<string, KeyHandler> = {};
		const probe =
			(text: string): KeyHandler =>
			(ed) =>
				insertText(ed, text);
		if (data.enterHotkey) map.enter = probe('!');
		if (data.backspaceHotkey) map.backspace = probe('?');
		if (data.altGraphHotkey) map['mod+alt+b'] = probe('!');
		if (data.deadKeyHotkey) map['mod+alt+dead'] = probe('!');
		return Object.keys(map).length ? map : undefined;
	});

	let runtimeReadonly = $state(untrack(() => Boolean(data.readonly)));
	const readonly = $derived(data.dynamicReadonly ? runtimeReadonly : Boolean(data.readonly));
	const direction = $derived<'ltr' | 'rtl'>(data.dir === 'rtl' ? 'rtl' : 'ltr');
	const placeholder = $derived(data.placeholder ?? 'Write something here ...');

	let editor = $state.raw<Editor | undefined>();
	let secondaryEditor = $state.raw<Editor | undefined>();
	let editorA = $state.raw<Editor | undefined>();
	let editorB = $state.raw<Editor | undefined>();
	let tick = $state(0);
	let secondaryTick = $state(0);

	$effect(() => {
		const ed = editor;
		if (!ed) return;
		const bump = () => {
			tick++;
		};
		const offC = ed.onChange(bump);
		const offS = ed.onSelection(bump);
		return () => {
			offC();
			offS();
		};
	});

	$effect(() => {
		const ed = secondaryEditor;
		if (!ed) return;
		const bump = () => {
			secondaryTick++;
		};
		const offC = ed.onChange(bump);
		const offS = ed.onSelection(bump);
		return () => {
			offC();
			offS();
		};
	});

	/** Serialize a v9 `Editor` into canonical `{ type: 'root', children }` JSON for `data-testid="value"`. */
	const toTestValue = (ed: Editor | undefined): Record<string, unknown> => {
		if (!ed) return { type: 'root', children: [] };
		const conv = (spec: BlockSpec): Record<string, unknown> => ({
			...(spec.id ? { id: spec.id } : {}),
			type: spec.type,
			data: spec.data ?? {},
			...(spec.runs?.length
				? {
						content: spec.runs.map((r) =>
							'atom' in r
								? { id: r.id, type: r.type, ...(r.data ? { data: r.data } : {}) }
								: { text: r.text, ...(r.marks ? { marks: r.marks } : {}) }
						)
					}
				: {}),
			...(spec.children?.length ? { children: spec.children.map(conv) } : {})
		});
		const j = ed.doc.toJSON();
		return {
			type: 'root',
			...(j.data && Object.keys(j.data).length ? { data: j.data } : {}),
			children: j.children.map(conv)
		};
	};

	const toSelectionSnapshot = (ed: Editor | undefined) => {
		const empty = {
			startBlockPath: null,
			endBlockPath: null,
			startTextPath: null,
			endTextPath: null,
			yStart: 0,
			yEnd: 0,
			isCollapsed: true,
			selectedBlockPaths: [] as number[][],
			focusedBlockPaths: [] as number[][]
		};
		if (!ed?.selection) return empty;
		const { doc, selection: sel } = ed;
		const pathOf = (id: string): number[] => {
			const p: number[] = [];
			let cur: string | null = id;
			while (cur) {
				const pos = doc.positionOf(cur);
				if (!pos) break;
				p.unshift(pos.index);
				cur = pos.parent;
			}
			return p;
		};
		if (sel.kind === 'blocks') {
			const paths = sel.ids.map(pathOf);
			return { ...empty, isCollapsed: false, selectedBlockPaths: paths, focusedBlockPaths: paths };
		}
		const ord = doc.order();
		const ai = ord.indexOf(sel.anchor.block);
		const fi = ord.indexOf(sel.focus.block);
		const rev = ai > fi || (ai === fi && sel.anchor.offset > sel.focus.offset);
		const start = rev ? sel.focus : sel.anchor;
		const end = rev ? sel.anchor : sel.focus;
		const sPath = pathOf(start.block);
		const ePath = pathOf(end.block);
		const focused: number[][] = [];
		const sIdx = ord.indexOf(start.block);
		const eIdx = ord.indexOf(end.block);
		for (let i = Math.max(0, sIdx); i <= eIdx; i++) focused.push(pathOf(ord[i]!));
		return {
			startBlockPath: sPath,
			endBlockPath: ePath,
			startTextPath: [...sPath, 0],
			endTextPath: [...ePath, 0],
			yStart: start.offset,
			yEnd: end.offset,
			isCollapsed: start.block === end.block && start.offset === end.offset,
			selectedBlockPaths: [],
			focusedBlockPaths: focused
		};
	};

	const serializedValue = $derived.by(() => {
		void tick;
		return JSON.stringify(toTestValue(editor));
	});
	const serializedSelection = $derived.by(() => {
		void tick;
		return JSON.stringify(toSelectionSnapshot(editor));
	});
	const serializedSecondaryValue = $derived.by(() => {
		void secondaryTick;
		return JSON.stringify(toTestValue(secondaryEditor));
	});
	const serializedSecondarySelection = $derived.by(() => {
		void secondaryTick;
		return JSON.stringify(toSelectionSnapshot(secondaryEditor));
	});

	$effect(() => {
		const w = window as unknown as Record<string, unknown>;
		w.__EDYTOR__ = editor ?? editorA;
		if (syncHandle) {
			w.__EDYTOR_SYNC__ = syncHandle;
			w.__EDYTOR_AWARENESS__ = syncHandle.awareness;
		}
		if (presenceHandle) w.__EDYTOR_PRESENCE__ = presenceHandle;
		if (data.secondary) w.__SECOND_EDYTOR__ = secondaryEditor;
		w.__V9_DST__ = {
			editor,
			editorA,
			editorB,
			backend,
			backendA,
			backendB,
			readDomText,
			readDomSelection,
			caret,
			point,
			rangeSelection,
			insertColumns,
			insertTable,
			insertText,
			deleteBackward,
			deleteForward,
			splitBlock,
			toggleMark,
			nestBlock,
			unnestBlock,
			setBlockType,
			pasteDataTransfer,
			EDYTOR_FRAGMENT_MIME,
			getReviewController,
			reviewPlugin,
			createCommentsController,
			createEditor,
			createView,
			richTextPlugin,
			findPlugin,
			findControllerOf,
			scrollCaretIntoView
		};
	});
</script>

{#if isCollabDst && backendA && backendB}
	<div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;padding:24px;">
		<div class="edytor-notion" data-testid="peer-a">
			<Edytor backend={backendA} {plugins} aria-label="Peer A" bind:editor={editorA} />
		</div>
		<div class="edytor-notion" data-testid="peer-b">
			<Edytor backend={backendB} {plugins} aria-label="Peer B" bind:editor={editorB} />
		</div>
	</div>
{:else}
	<div class="grid gap-4 p-6" style="min-width: 0; overflow-x: hidden;">
		<div data-testid="scenario">{data.scenario}</div>
		{#if data.dynamicReadonly}
			<button
				type="button"
				data-testid="toggle-readonly"
				aria-pressed={readonly}
				onclick={() => {
					runtimeReadonly = !runtimeReadonly;
				}}
			>
				{readonly ? 'Set editable' : 'Set readonly'}
			</button>
		{/if}
		<div
			class={data.marquee ? 'edytor-notion marquee-host' : 'edytor-notion'}
			data-testid="editor-shell"
			dir={direction}
			bind:this={editorShellEl}
			style={data.marquee
				? 'position: relative; padding: 0 72px; max-width: 800px;'
				: 'position: relative; max-width: 720px; padding: 0 48px;'}
		>
			{#key collabGeneration}
				<Edytor
					initial={data.collab || data.collabws ? undefined : initial}
					{backend}
					{plugins}
					{keymap}
					{placeholder}
					{readonly}
					translate={data.translate as 'yes' | 'no' | undefined}
					spellcheck={data.spellcheck}
					autocorrect={data.autocorrect as 'on' | 'off' | undefined}
					autocomplete={data.autocomplete as 'on' | 'off' | undefined}
					autocapitalize={data.autocapitalize as
						| 'on'
						| 'off'
						| 'none'
						| 'characters'
						| 'sentences'
						| 'words'
						| undefined}
					aria-label="Test editor"
					bind:editor
				>
					<EdytorChrome
						blockHandles={data.handles}
						find={data.find}
						suggestions={data.shared && editor ? (getReviewController(editor) ?? null) : null}
						marquee={data.marquee ? { container: '[data-testid="editor-shell"]' } : false}
					/>
				</Edytor>
			{/key}
		</div>
		{#if data.secondary}
			<div class="edytor-notion" data-testid="secondary-editor-shell" dir={direction}>
				<Edytor
					initial={secondaryInitial}
					{plugins}
					placeholder="Second editor"
					aria-label="Second editor"
					bind:editor={secondaryEditor}
				/>
			</div>
			<pre
				data-testid="secondary-value"
				style="overflow-x: auto; max-width: 100%;">{serializedSecondaryValue}</pre>
			<pre
				data-testid="secondary-selection"
				style="overflow-x: auto; max-width: 100%;">{serializedSecondarySelection}</pre>
		{/if}
		<pre data-testid="value" style="overflow-x: auto; max-width: 100%;">{serializedValue}</pre>
		<pre
			data-testid="selection"
			style="overflow-x: auto; max-width: 100%;">{serializedSelection}</pre>
	</div>
{/if}

<style>
	.marquee-host :global([data-edytor]) {
		padding-bottom: 80px;
	}
</style>
