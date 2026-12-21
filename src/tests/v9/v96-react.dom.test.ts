// @vitest-environment jsdom
import {
	Activity,
	StrictMode,
	act,
	createElement,
	useEffect,
	useLayoutEffect,
	useState,
	type ComponentType,
	type ReactNode
} from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import {
	flushSync as svelteFlushSync,
	mount as svelteMount,
	tick,
	unmount as svelteUnmount
} from 'svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	caret,
	codePlugin,
	columnsPlugin,
	createEditor,
	createView,
	deleteBlocks,
	insertText,
	point,
	rangeSelection,
	richTextPlugin,
	setBlockData,
	setBlockType,
	setMark,
	splitBlock,
	tablePlugin,
	tocPlugin,
	toggleMark,
	type Editor,
	type JsonDoc,
	type Marks
} from '../../lib/core-entry.js';
import { Y } from '../../lib/crdt/engine.js';
import { writeAccess } from '../../lib/crdt/protocols/auth.js';
import { messageAuth } from '../../lib/crdt/providers/room.js';
import { frame } from '../../lib/crdt/protocols/envelope.js';
import { bindSync } from '../../lib/crdt/protocols/sync.js';
import {
	CollaborativeEdytor,
	Edytor,
	EdytorContent,
	reactBlock,
	reactMark,
	useEditorState,
	useEdytorContext,
	type CollaborativeEdytorHandle,
	type ReactBlockProps,
	type ReactMarkProps
} from '../../lib/react/index.js';
import SvelteCollaborativeEdytor from '../../lib/svelte/CollaborativeEdytor.svelte';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activeMarks = (ed: Editor): Marks => {
	const sel = ed.selection;
	if (!sel || sel.kind !== 'range') return {};
	if (sel.anchor.block === sel.focus.block && sel.anchor.offset === sel.focus.offset) {
		return sel.marks ?? ed.doc.marksAt(sel.anchor);
	}
	const start =
		sel.anchor.block === sel.focus.block && sel.anchor.offset > sel.focus.offset
			? sel.focus
			: sel.anchor;
	const off = start.offset < ed.doc.lengthOf(start.block) ? start.offset + 1 : start.offset;
	return ed.doc.marksAt({ block: start.block, offset: off });
};

const flushMicrotasks = async () => {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
};

const sampleDoc = (): JsonDoc => ({
	children: [
		{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'React SSR Title' }] },
		{
			id: 'p1',
			type: 'paragraph',
			runs: [
				{ text: 'Hello ' },
				{ text: 'bold', marks: { bold: true } },
				{ text: ' ' },
				{ text: 'docs', marks: { link: 'https://edytor.dev' } },
				{ text: ' ' },
				{ text: 'unsafe', marks: { link: 'javascript:alert(1)' } }
			]
		},
		{
			id: 't1',
			type: 'table',
			data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
			children: [
				{
					id: 'r1',
					type: 'tableRow',
					children: [
						{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'Alpha' }] },
						{ id: 'a2', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Beta' }] }
					]
				}
			]
		},
		{
			id: 'cols1',
			type: 'columns',
			data: { count: 2 },
			children: [
				{
					id: 'col1',
					type: 'column',
					children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: 'Left col' }] }]
				},
				{
					id: 'col2',
					type: 'column',
					children: [{ id: 'cp2', type: 'paragraph', runs: [{ text: 'Right col' }] }]
				}
			]
		}
	]
});

describe('v9.6 React SSR, hydration, hooks, collaboration & islands', () => {
	let containers: HTMLDivElement[] = [];

	const makeContainer = (): HTMLDivElement => {
		const el = document.createElement('div');
		document.body.appendChild(el);
		containers.push(el);
		return el;
	};

	beforeEach(() => {
		containers = [];
	});

	afterEach(() => {
		for (const c of containers) c.remove();
		containers = [];
		vi.restoreAllMocks();
	});

	test('1. Default SSR renderToString emits full semantic HTML (and strips XSS) while ssr={false} renders an empty host', () => {
		const html = renderToString(
			createElement(Edytor, {
				initial: sampleDoc(),
				plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
			})
		);

		expect(html).toContain('data-edytor=""');
		expect(html).toContain('data-edytor-block="h1"');
		expect(html).toContain('<h1');
		expect(html).toContain('React SSR Title');
		expect(html).toContain('<strong');
		expect(html).toContain('bold');
		expect(html).toContain('href="https://edytor.dev"');
		expect(html).toContain('data-edytor-type="table"');
		expect(html).toContain('Alpha');
		expect(html).toContain('data-edytor-type="columns"');
		expect(html).toContain('Left col');
		expect(html).toContain('Right col');
		expect(html).not.toMatch(/href\s*=\s*["']\s*javascript:/i);

		const optOut = renderToString(
			createElement(Edytor, {
				initial: sampleDoc(),
				plugins: [richTextPlugin()],
				ssr: false
			})
		);
		expect(optOut).toContain('data-edytor=""');
		expect(optOut).not.toContain('data-edytor-block');
	});

	test('2. hydrateRoot completes with zero console warnings/errors and supports immediate live editing', async () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Hydrate Me' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Base text' }] }
			]
		};
		const plugins = [richTextPlugin()];

		const ssrHtml = renderToString(createElement(Edytor, { initial: doc, plugins }));
		expect(ssrHtml).toContain('Hydrate Me');
		expect(ssrHtml).toContain('Base text');

		const container = makeContainer();
		container.innerHTML = ssrHtml;

		const errors: unknown[][] = [];
		const warnings: unknown[][] = [];
		const origErr = console.error;
		const origWarn = console.warn;
		vi.spyOn(console, 'error').mockImplementation((...args) => {
			errors.push(args);
			origErr(...args);
		});
		vi.spyOn(console, 'warn').mockImplementation((...args) => {
			warnings.push(args);
			origWarn(...args);
		});

		let editor: Editor | null = null;
		let root!: Root;
		await act(async () => {
			root = hydrateRoot(
				container,
				createElement(Edytor, {
					initial: doc,
					plugins,
					onEditor: (ed) => {
						editor = ed;
					}
				})
			);
		});

		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
		expect(editor).not.toBeNull();

		act(() => {
			editor!.setSelection(caret('p1', editor!.doc.lengthOf('p1')));
			insertText(editor!, ' hydrated');
		});

		expect(editor!.doc.textOf('p1')).toBe('Base text hydrated');
		const p1Content = container.querySelector('[data-edytor-block="p1"] [data-edytor-content]');
		expect(p1Content?.textContent).toBe('Base text hydrated');

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();
	});

	test('3. 1-line <Edytor> survives StrictMode double-mount, syncs readonly, provides useEdytorContext, and destroys on real unmount', async () => {
		const doc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Strict' }] }]
		};

		let ctxEditor: Editor | null = null;
		let propEditor: Editor | null = null;

		const ContextReader: ComponentType = () => {
			ctxEditor = useEdytorContext();
			return createElement('span', { 'data-testid': 'ctx-ok' }, 'ok');
		};

		const App = ({ ro }: { ro: boolean }): ReactNode =>
			createElement(
				StrictMode,
				null,
				createElement(
					Edytor,
					{
						initial: doc,
						plugins: [richTextPlugin()],
						readonly: ro,
						onEditor: (ed) => {
							propEditor = ed;
						}
					},
					createElement(ContextReader)
				)
			);

		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(createElement(App, { ro: false }));
		});
		await flushMicrotasks();

		expect(propEditor).not.toBeNull();
		expect(ctxEditor).toBe(propEditor);
		expect(propEditor!.readonly).toBe(false);

		// Verify editor stayed alive after StrictMode's simulated unmount/remount
		act(() => {
			propEditor!.setSelection(caret('p1', propEditor!.doc.lengthOf('p1')));
			insertText(propEditor!, ' alive');
		});
		expect(propEditor!.doc.textOf('p1')).toBe('Strict alive');
		expect(
			container.querySelector('[data-edytor-block="p1"] [data-edytor-content]')?.textContent
		).toBe('Strict alive');

		// Sync readonly prop toggles
		await act(async () => {
			root.render(createElement(App, { ro: true }));
		});
		expect(propEditor!.readonly).toBe(true);
		const host = container.querySelector('[data-edytor]') as HTMLElement;
		expect(host.getAttribute('aria-readonly')).toBe('true');

		await act(async () => {
			root.render(createElement(App, { ro: false }));
		});
		expect(propEditor!.readonly).toBe(false);
		expect(host.getAttribute('aria-readonly')).toBe('false');

		// Spy on destroy and verify real unmount cleans up cleanly
		const destroySpy = vi.spyOn(propEditor!, 'destroy');
		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();
		expect(destroySpy).toHaveBeenCalledTimes(1);

		// Calling useEdytorContext outside <Edytor> throws a clear message
		const Orphan = () => {
			useEdytorContext();
			return null;
		};
		expect(() => renderToString(createElement(Orphan))).toThrow(
			/useEdytorContext\(\) must be called inside/
		);
	});

	test('4. useEditorState prevents React 19 infinite loops for inline object selectors under StrictMode and re-renders accurately on changes', async () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Other' }] }
			]
		};

		let editor!: Editor;
		let renderCount = 0;
		let latest: {
			text: string;
			bold: boolean;
			sel: Editor['selection'];
			ro: boolean;
		} | null = null;

		const ToolbarProbe = () => {
			const ed = useEdytorContext();
			renderCount++;
			const state = useEditorState(ed, (e) => ({
				text: e.doc.textOf('p1'),
				bold: !!activeMarks(e).bold,
				sel: e.selection,
				ro: e.readonly
			}));
			latest = state ?? null;
			return createElement(
				'output',
				{ 'data-testid': 'probe' },
				state ? `${state.text}|${state.bold}|${state.ro}` : 'none'
			);
		};

		const NullProbe = () => {
			const state = useEditorState(null, (e) => e.version);
			return createElement('span', { 'data-testid': 'null-probe' }, String(state));
		};

		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(
				createElement(
					StrictMode,
					null,
					createElement(
						Edytor,
						{
							initial: doc,
							plugins: [richTextPlugin()],
							onEditor: (ed) => {
								editor = ed;
							}
						},
						createElement(ToolbarProbe),
						createElement(NullProbe)
					)
				)
			);
		});
		await flushMicrotasks();

		expect(renderCount).toBeGreaterThan(0);
		expect(renderCount).toBeLessThanOrEqual(8);
		expect(latest).toMatchObject({ text: 'Hello', bold: false, ro: false });
		expect(container.querySelector('[data-testid="null-probe"]')?.textContent).toBe('undefined');

		// 1. Text mutation triggers re-render
		await act(async () => {
			editor.setSelection(caret('p1', 5));
			insertText(editor, '!');
		});
		expect(latest).toMatchObject({ text: 'Hello!', bold: false, ro: false });

		// 2. Mark toggle triggers re-render
		await act(async () => {
			editor.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
			toggleMark(editor, 'bold');
		});
		expect(latest).toMatchObject({ text: 'Hello!', bold: true, ro: false });

		// 3. Selection move triggers re-render
		const nextSel = caret('p1', 2);
		await act(async () => {
			editor.setSelection(nextSel);
		});
		expect(latest!.sel).toEqual(nextSel);

		// 4. Readonly change triggers re-render
		await act(async () => {
			editor.readonly = true;
		});
		expect(latest).toMatchObject({ text: 'Hello!', bold: true, ro: true });

		// 5. Unrelated block mutation keeping selector slice equal does not loop
		const countBeforeUnrelated = renderCount;
		await act(async () => {
			editor.transact((tx) => {
				tx.splice('p2', 0, 0, 'X');
			});
		});
		expect(renderCount - countBeforeUnrelated).toBeLessThanOrEqual(2);

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();
	});

	test('5. <CollaborativeEdytor> SSR emits initial with 0 timers/WebSockets, and client mount syncs readonly and cleans up', async () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [{ text: 'Collab Title' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared paragraph' }] }
			]
		};

		let intervals = 0;
		let sockets = 0;
		const origSetInterval = globalThis.setInterval;
		const origWs = globalThis.WebSocket;
		const g = globalThis as Record<string, unknown>;
		g.setInterval = (...args: Parameters<typeof setInterval>) => {
			intervals++;
			return origSetInterval(...args);
		};
		g.WebSocket = class SpyWebSocket {
			constructor() {
				sockets++;
			}
		};

		let ssrHtml: string;
		try {
			ssrHtml = renderToString(
				createElement(CollaborativeEdytor, {
					room: 'r1',
					url: 'wss://example.com',
					initial: doc,
					plugins: [richTextPlugin()]
				})
			);
		} finally {
			g.setInterval = origSetInterval;
			g.WebSocket = origWs;
		}

		expect(intervals).toBe(0);
		expect(sockets).toBe(0);
		expect(ssrHtml).toContain('data-edytor-block="h1"');
		expect(ssrHtml).toContain('Collab Title');
		expect(ssrHtml).toContain('Shared paragraph');

		// Client mount with local/offline room (no URL, offline: false for deterministic in-memory CRDT)
		let clientEditor: Editor | null = null;
		let clientHandle: CollaborativeEdytorHandle | null = null;

		const CollabApp = ({ ro }: { ro: boolean }) =>
			createElement(CollaborativeEdytor, {
				room: 'react-offline-room',
				offline: false,
				initial: doc,
				plugins: [richTextPlugin()],
				readonly: ro,
				onEditor: (ed) => {
					clientEditor = ed;
				},
				children: (_ed, handle) => {
					clientHandle = handle;
					return createElement('span', { 'data-testid': 'access' }, handle.access);
				}
			});

		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(createElement(CollabApp, { ro: false }));
		});
		await flushMicrotasks();

		expect(clientEditor).not.toBeNull();
		expect(clientHandle).not.toBeNull();
		expect(clientEditor!.readonly).toBe(false);
		expect(container.textContent).toContain('Collab Title');
		expect(container.textContent).toContain('Shared paragraph');

		await act(async () => {
			root.render(createElement(CollabApp, { ro: true }));
		});
		expect(clientEditor!.readonly).toBe(true);

		const destroySpy = vi.spyOn(clientEditor!, 'destroy');
		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();
		expect(destroySpy).toHaveBeenCalledTimes(1);
	});

	test('6. reactBlock and reactMark islands render, patch block.data, access context, and unmount cleanly with zero React warnings', async () => {
		const errors: unknown[][] = [];
		const warnings: unknown[][] = [];
		const origErr = console.error;
		const origWarn = console.warn;
		vi.spyOn(console, 'error').mockImplementation((...args) => {
			errors.push(args);
			origErr(...args);
		});
		vi.spyOn(console, 'warn').mockImplementation((...args) => {
			warnings.push(args);
			origWarn(...args);
		});

		let blockMounts = 0;
		let blockUnmounts = 0;
		let markMounts = 0;
		let markUnmounts = 0;
		let islandCtxEditor: Editor | null = null;

		const CardBlock = ({ block, contentRef, childrenRef }: ReactBlockProps) => {
			islandCtxEditor = useEdytorContext();
			useEffect(() => {
				blockMounts++;
				return () => {
					blockUnmounts++;
				};
			}, []);
			return createElement(
				'aside',
				{ className: 'react-card', 'data-tone': String(block.data.tone ?? 'default') },
				createElement('div', { className: 'react-card-body', ref: contentRef }),
				createElement('div', { className: 'react-card-children', ref: childrenRef })
			);
		};

		const PillMark = ({ value, slotRef }: ReactMarkProps<string>) => {
			useEffect(() => {
				markMounts++;
				return () => {
					markUnmounts++;
				};
			}, []);
			return createElement('span', {
				className: 'react-pill',
				'data-tag': String(value),
				ref: slotRef
			});
		};

		const blocks = { card: reactBlock(CardBlock, { tag: 'div' }) };
		const marks = { pill: reactMark(PillMark, { tag: 'span' }) };

		const doc: JsonDoc = {
			children: [
				{
					id: 'card1',
					type: 'card',
					data: { tone: 'info' },
					runs: [{ text: 'Hello ' }, { text: 'Tagged', marks: { pill: 'v1' } }],
					children: [{ id: 'child1', type: 'paragraph', runs: [{ text: 'Nested child' }] }]
				},
				{ id: 'tail', type: 'paragraph', runs: [{ text: 'Keep' }] }
			]
		};

		let editor!: Editor;
		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(
				createElement(Edytor, {
					initial: doc,
					plugins: [richTextPlugin()],
					blocks,
					marks,
					onEditor: (ed) => {
						editor = ed;
					}
				})
			);
		});
		await flushMicrotasks();

		// Verify reactBlock rendered UI, contentRef, childrenRef, and EditorContext
		const cardEl = container.querySelector('aside.react-card');
		expect(cardEl).not.toBeNull();
		expect(cardEl!.getAttribute('data-tone')).toBe('info');
		expect(cardEl!.querySelector('.react-card-body')?.textContent).toBe('Hello Tagged');
		expect(cardEl!.querySelector('.react-card-children')?.textContent).toBe('Nested child');
		expect(islandCtxEditor).toBe(editor);
		expect(blockMounts).toBe(1);

		// Verify reactMark wrapped slotRef cleanly
		const pillEl = container.querySelector('span.react-pill');
		expect(pillEl).not.toBeNull();
		expect(pillEl!.getAttribute('data-tag')).toBe('v1');
		expect(pillEl!.textContent).toBe('Tagged');
		expect(markMounts).toBe(1);

		// Patch block.data updates reactBlock props in place
		await act(async () => {
			setBlockData(editor, 'card1', { tone: 'warning' });
		});
		await flushMicrotasks();
		expect(container.querySelector('aside.react-card')?.getAttribute('data-tone')).toBe('warning');
		expect(blockMounts).toBe(1);

		// Removing the mark unmounts reactMark cleanly
		await act(async () => {
			editor.setSelection(rangeSelection(point('card1', 6), point('card1', 12)));
			setMark(editor, 'pill', null);
		});
		await flushMicrotasks();
		expect(container.querySelector('span.react-pill')).toBeNull();
		expect(markUnmounts).toBe(1);

		// Removing the block unmounts reactBlock cleanly
		await act(async () => {
			deleteBlocks(editor, ['card1']);
		});
		await flushMicrotasks();
		expect(container.querySelector('aside.react-card')).toBeNull();
		expect(blockUnmounts).toBe(1);

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();

		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	// ── Opus Round-1 Hardened Regression Suite ──────────────────────────────

	const makeControllableWebSocket = () => {
		const syncProto = bindSync(Y);
		const emptyDoc = new Y.Doc();
		const syncStep2Frame = frame(0, (e) => {
			syncProto.writeSyncStep2(e, emptyDoc);
		});
		const sockets: ControllableWS[] = [];

		class ControllableWS {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			readonly url: string;
			readyState = 0;
			binaryType = 'arraybuffer';
			closed = false;
			closeCalls = 0;
			onopen: (() => void) | null = null;
			onmessage: ((e: MessageEvent) => void) | null = null;
			onerror: ((e: Event) => void) | null = null;
			onclose: ((e: CloseEvent) => void) | null = null;

			constructor(url: string) {
				this.url = url;
				sockets.push(this);
			}

			send() {}

			close() {
				this.closed = true;
				this.closeCalls++;
				this.readyState = 3;
			}

			completeSync() {
				this.readyState = 1;
				this.onopen?.();
				// The room grants access separately from the Yjs sync handshake.
				this.onmessage?.({
					data: frame(messageAuth, (e) => writeAccess(e, 'write')).slice().buffer
				} as MessageEvent);
				const buf = syncStep2Frame.slice().buffer;
				this.onmessage?.({ data: buf } as MessageEvent);
			}
		}

		return { ControllableWS, sockets };
	};

	const spyConsole = () => {
		const errors: unknown[][] = [];
		const warnings: unknown[][] = [];
		const origErr = console.error;
		const origWarn = console.warn;
		vi.spyOn(console, 'error').mockImplementation((...args) => {
			errors.push(args);
			origErr(...args);
		});
		vi.spyOn(console, 'warn').mockImplementation((...args) => {
			warnings.push(args);
			origWarn(...args);
		});
		return { errors, warnings };
	};

	test('P0-1: reactBlock & reactMark synchronous flushSync handles splitBlock + immediate insertText and setBlockType + immediate insertText with 0 warnings', async () => {
		const { errors, warnings } = spyConsole();

		const CardBlock = ({ contentRef }: ReactBlockProps) =>
			createElement(
				'section',
				{ className: 'sync-card' },
				createElement('div', { ref: contentRef })
			);

		const BadgeMark = ({ slotRef }: ReactMarkProps) =>
			createElement('mark', { className: 'sync-badge', ref: slotRef });

		const blocks = { card: reactBlock(CardBlock, { tag: 'div' }) };
		const marks = { badge: reactMark(BadgeMark, { tag: 'span' }) };

		const doc: JsonDoc = {
			children: [
				{ id: 'c1', type: 'card', runs: [{ text: 'card' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'ab' }] }
			]
		};

		let editor!: Editor;
		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(
				createElement(Edytor, {
					initial: doc,
					plugins: [richTextPlugin()],
					blocks,
					marks,
					onEditor: (ed) => {
						editor = ed;
					}
				})
			);
		});
		await flushMicrotasks();

		// 1. Split custom reactBlock at offset 2 ('ca|rd') and IMMEDIATELY insert 'XYZ'
		//    in the exact same synchronous tick (no awaiting React async render).
		act(() => {
			editor.setSelection(caret('c1', 2));
			expect(splitBlock(editor)).toBe(true);
			expect(insertText(editor, 'XYZ')).toBe(true);
		});

		const orderAfterSplit = editor.doc.order();
		expect(orderAfterSplit.length).toBe(3);
		const newCardId = orderAfterSplit[1]!;
		expect(editor.doc.textOf('c1')).toBe('ca');
		expect(editor.doc.textOf(newCardId)).toBe('XYZrd');
		expect(
			container.querySelector(`[data-edytor-block="c1"] [data-edytor-content]`)?.textContent
		).toBe('ca');
		expect(
			container.querySelector(`[data-edytor-block="${newCardId}"] [data-edytor-content]`)
				?.textContent
		).toBe('XYZrd');

		// 2. Convert paragraph 'ab|' to reactBlock 'card' via setBlockType and IMMEDIATELY insert 'XYZ'
		act(() => {
			editor.setSelection(caret('p1', 2));
			expect(setBlockType(editor, 'p1', 'card')).toBe(true);
			expect(insertText(editor, 'XYZ')).toBe(true);
		});

		expect(editor.doc.block('p1')?.type).toBe('card');
		expect(editor.doc.textOf('p1')).toBe('abXYZ');
		expect(
			container.querySelector('[data-edytor-block="p1"] section.sync-card [data-edytor-content]')
				?.textContent
		).toBe('abXYZ');

		// 3. Apply reactMark synchronously and verify slotRef attached immediately without async wait
		act(() => {
			editor.setSelection(rangeSelection(point('p1', 0), point('p1', 2)));
			expect(setMark(editor, 'badge', true)).toBe(true);
		});
		const badgeEl = container.querySelector('[data-edytor-block="p1"] mark.sync-badge');
		expect(badgeEl).not.toBeNull();
		expect(badgeEl!.textContent).toBe('ab');

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();

		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('P0-2: collapsible reactBlock hiding contentRef preserves PRECIOUS block text across MutationObserver flush', async () => {
		const { errors, warnings } = spyConsole();

		const CollapsibleCard = ({ contentRef }: ReactBlockProps) => {
			const [open, setOpen] = useState(true);
			return createElement(
				'section',
				{ className: 'collapsible-card' },
				createElement(
					'button',
					{
						type: 'button',
						'data-testid': 'toggle-card',
						onClick: () => setOpen((v) => !v)
					},
					open ? 'Hide' : 'Show'
				),
				open
					? createElement('div', { className: 'card-body', ref: contentRef })
					: createElement('em', { className: 'collapsed-label' }, 'collapsed')
			);
		};

		const blocks = { collapsible: reactBlock(CollapsibleCard, { tag: 'div' }) };
		const doc: JsonDoc = {
			children: [{ id: 'col1', type: 'collapsible', runs: [{ text: 'PRECIOUS' }] }]
		};

		let editor!: Editor;
		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(
				createElement(Edytor, {
					initial: doc,
					plugins: [richTextPlugin()],
					blocks,
					onEditor: (ed) => {
						editor = ed;
					}
				})
			);
		});
		await flushMicrotasks();
		expect(editor.doc.textOf('col1')).toBe('PRECIOUS');
		expect(container.querySelector('.card-body')?.textContent).toBe('PRECIOUS');

		// Collapse via local React state (mutations occur outside view's withSync, exercising MutationObserver)
		const btn = container.querySelector('[data-testid="toggle-card"]') as HTMLButtonElement;
		expect(btn).not.toBeNull();
		await act(async () => {
			btn.click();
			await new Promise((r) => setTimeout(r, 0));
		});
		await flushMicrotasks();

		expect(container.querySelector('.collapsed-label')?.textContent).toBe('collapsed');
		expect(editor.doc.textOf('col1')).toBe('PRECIOUS');

		// Expand back to open=true — PRECIOUS text must still render intact
		await act(async () => {
			btn.click();
			await new Promise((r) => setTimeout(r, 0));
		});
		await flushMicrotasks();

		expect(editor.doc.textOf('col1')).toBe('PRECIOUS');
		expect(container.querySelector('.card-body')?.textContent).toBe('PRECIOUS');

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();

		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('P1-1: renderToString + hydrateRoot on react.mdx quick-start (zero block IDs) and <pre> leading \\n + marked run produces 0 errors/warnings', async () => {
		const { errors, warnings } = spyConsole();
		const recoverable: unknown[] = [];
		const uncaught: unknown[] = [];
		const hydrateOpts = {
			onRecoverableError: (e: unknown) => recoverable.push(e),
			onUncaughtError: (e: unknown) => uncaught.push(e)
		};

		// Exact initial from site/content/docs/getting-started/react.mdx (ZERO id fields!)
		const quickStartDoc: JsonDoc = {
			children: [
				{ type: 'heading', data: { level: 1 }, runs: [{ text: 'Hello from React' }] },
				{ type: 'paragraph', runs: [{ text: 'Edit directly with built-in SSR.' }] }
			]
		};
		const pluginsA = [richTextPlugin(), codePlugin(), tablePlugin()];
		const ssrA = renderToString(
			createElement(Edytor, {
				initial: quickStartDoc,
				plugins: pluginsA,
				placeholder: 'Write something…'
			})
		);
		expect(ssrA).toContain('Hello from React');
		expect(ssrA).toContain('Edit directly with built-in SSR.');

		const containerA = makeContainer();
		containerA.innerHTML = ssrA;
		let editorA: Editor | null = null;
		let rootA!: Root;
		await act(async () => {
			rootA = hydrateRoot(
				containerA,
				createElement(Edytor, {
					initial: quickStartDoc,
					plugins: [richTextPlugin(), codePlugin(), tablePlugin()],
					placeholder: 'Write something…',
					onEditor: (ed) => {
						editorA = ed;
					}
				}),
				hydrateOpts
			);
		});
		await flushMicrotasks();

		expect(editorA).not.toBeNull();
		const firstId = editorA!.doc.order()[0]!;
		act(() => {
			editorA!.setSelection(caret(firstId, editorA!.doc.lengthOf(firstId)));
			insertText(editorA!, '!');
		});
		expect(editorA!.doc.textOf(firstId)).toBe('Hello from React!');

		// Code block starting with \n followed by a marked run (also zero block IDs)
		const preLeadingNlDoc: JsonDoc = {
			children: [
				{
					type: 'code',
					data: { language: 'ts' },
					runs: [{ text: '\nconst ' }, { text: 'ans', marks: { bold: true } }, { text: ' = 42;' }]
				}
			]
		};
		const ssrB = renderToString(
			createElement(Edytor, {
				initial: preLeadingNlDoc,
				plugins: [richTextPlugin(), codePlugin()]
			})
		);
		expect(ssrB).toContain('<pre');
		expect(ssrB).toContain('<span>\nconst </span>');

		const containerB = makeContainer();
		containerB.innerHTML = ssrB;
		let rootB!: Root;
		await act(async () => {
			rootB = hydrateRoot(
				containerB,
				createElement(Edytor, {
					initial: preLeadingNlDoc,
					plugins: [richTextPlugin(), codePlugin()]
				}),
				hydrateOpts
			);
		});
		await flushMicrotasks();

		await act(async () => {
			rootA.unmount();
			rootB.unmount();
		});
		await flushMicrotasks();

		expect(recoverable).toEqual([]);
		expect(uncaught).toEqual([]);
		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('P1-2: React 19 <Activity> hidden -> visible recreates destroyed <Edytor> and <CollaborativeEdytor> and live edits update model & DOM', async () => {
		// Part A: <Edytor> inside React 19 <Activity>
		let localEditor: Editor | null = null;
		const localDoc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'START' }] }]
		};
		const LocalApp = ({ mode }: { mode: 'visible' | 'hidden' }) =>
			createElement(Activity, {
				mode,
				children: createElement(Edytor, {
					initial: localDoc,
					plugins: [richTextPlugin()],
					onEditor: (ed) => {
						localEditor = ed;
					}
				})
			});

		const localContainer = makeContainer();
		const localRoot = createRoot(localContainer);

		await act(async () => {
			localRoot.render(createElement(LocalApp, { mode: 'visible' }));
		});
		await flushMicrotasks();

		expect(localEditor).not.toBeNull();
		const firstLocalEditor = localEditor!;
		act(() => {
			firstLocalEditor.setSelection(caret('p1', firstLocalEditor.doc.lengthOf('p1')));
			insertText(firstLocalEditor, ' ONE');
		});
		expect(firstLocalEditor.doc.textOf('p1')).toBe('START ONE');

		// Hide via <Activity mode="hidden"> and drain microtasks so old editor is destroyed
		await act(async () => {
			localRoot.render(createElement(LocalApp, { mode: 'hidden' }));
		});
		await flushMicrotasks();

		// Show again via <Activity mode="visible"> — must recreate a live editor preserving snapshot
		await act(async () => {
			localRoot.render(createElement(LocalApp, { mode: 'visible' }));
		});
		await flushMicrotasks();

		expect(localEditor).not.toBeNull();
		expect(localEditor).not.toBe(firstLocalEditor);
		act(() => {
			localEditor!.setSelection(caret('p1', localEditor!.doc.lengthOf('p1')));
			insertText(localEditor!, ' TWO');
		});
		expect(localEditor!.doc.textOf('p1')).toBe('START ONE TWO');
		expect(
			localContainer.querySelector('[data-edytor-block="p1"] [data-edytor-content]')?.textContent
		).toBe('START ONE TWO');

		await act(async () => {
			localRoot.unmount();
		});
		await flushMicrotasks();

		// Part B: <CollaborativeEdytor> inside React 19 <Activity>
		let collabEditor: Editor | null = null;
		const collabDoc: JsonDoc = {
			children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: 'COLLAB' }] }]
		};
		const CollabActivityApp = ({ mode }: { mode: 'visible' | 'hidden' }) =>
			createElement(Activity, {
				mode,
				children: createElement(CollaborativeEdytor, {
					room: 'activity-collab-room',
					offline: false,
					initial: collabDoc,
					plugins: [richTextPlugin()],
					onEditor: (ed) => {
						collabEditor = ed;
					}
				})
			});

		const collabContainer = makeContainer();
		const collabRoot = createRoot(collabContainer);

		await act(async () => {
			collabRoot.render(createElement(CollabActivityApp, { mode: 'visible' }));
		});
		await flushMicrotasks();

		expect(collabEditor).not.toBeNull();
		const firstCollabEditor = collabEditor!;
		expect(firstCollabEditor.doc.textOf('cp1')).toBe('COLLAB');

		// Hide and drain microtasks so the old collaborative session is destroyed
		await act(async () => {
			collabRoot.render(createElement(CollabActivityApp, { mode: 'hidden' }));
		});
		await flushMicrotasks();

		// Re-show — must bump generation, rebuild a live session, seed, and accept live edits
		await act(async () => {
			collabRoot.render(createElement(CollabActivityApp, { mode: 'visible' }));
		});
		await flushMicrotasks();

		expect(collabEditor).not.toBeNull();
		expect(collabEditor).not.toBe(firstCollabEditor);
		const blockId = collabEditor!.doc.order()[0]!;
		expect(blockId).toBeDefined();
		act(() => {
			collabEditor!.setSelection(caret(blockId, collabEditor!.doc.lengthOf(blockId)));
			insertText(collabEditor!, ' TWO');
		});
		expect(collabEditor!.doc.textOf(blockId)).toContain(' TWO');
		expect(
			collabContainer.querySelector(`[data-edytor-block="${blockId}"] [data-edytor-content]`)
				?.textContent
		).toContain(' TWO');

		await act(async () => {
			collabRoot.unmount();
		});
		await flushMicrotasks();
	});

	test('P1-3: React and Svelte <CollaborativeEdytor> hold read-only SSR/preview while sync hangs, then transition to live editable on sync', async () => {
		const origWS = globalThis.WebSocket;
		const { ControllableWS, sockets } = makeControllableWebSocket();
		globalThis.WebSocket = ControllableWS as unknown as typeof WebSocket;

		const doc: JsonDoc = {
			children: [
				{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Pending Sync Doc' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Initial Preview Body' }] }
			]
		};

		try {
			// Part A: React <CollaborativeEdytor>
			let reactEditor: Editor | null = null;
			const reactContainer = makeContainer();
			const reactRoot = createRoot(reactContainer);

			await act(async () => {
				reactRoot.render(
					createElement(CollaborativeEdytor, {
						room: 'react-hold-room',
						url: 'ws://unreachable.invalid',
						offline: false,
						initial: doc,
						plugins: [richTextPlugin()],
						onEditor: (ed) => {
							reactEditor = ed;
						}
					})
				);
			});
			await flushMicrotasks();

			const reactHost = reactContainer.querySelector('[data-edytor]') as HTMLElement;
			expect(reactHost).not.toBeNull();
			// Must NOT flash blank while sync hangs, and must NOT be writable yet
			expect(reactHost.textContent).toContain('Pending Sync Doc');
			expect(reactHost.textContent).toContain('Initial Preview Body');
			expect(reactHost.contentEditable).not.toBe('true');
			expect(reactHost.getAttribute('contenteditable')).not.toBe('true');

			// Complete WebSocket sync -> transitions to live writable editor
			const reactWs = sockets.at(-1)!;
			expect(reactWs).toBeDefined();
			await act(async () => {
				reactWs.completeSync();
			});
			await flushMicrotasks();

			expect(reactHost.contentEditable).toBe('true');
			expect(reactHost.getAttribute('aria-readonly')).toBe('false');
			expect(reactEditor).not.toBeNull();
			act(() => {
				reactEditor!.setSelection(caret('p1', reactEditor!.doc.lengthOf('p1')));
				expect(insertText(reactEditor!, ' LIVE')).toBe(true);
			});
			expect(reactEditor!.doc.textOf('p1')).toBe('Initial Preview Body LIVE');
			expect(
				reactContainer.querySelector('[data-edytor-block="p1"] [data-edytor-content]')?.textContent
			).toBe('Initial Preview Body LIVE');

			await act(async () => {
				reactRoot.unmount();
			});
			await flushMicrotasks();

			// Part B: Svelte 5 <CollaborativeEdytor>
			const svelteContainer = makeContainer();
			const wsBeforeSvelte = sockets.length;
			const app = svelteMount(SvelteCollaborativeEdytor, {
				target: svelteContainer,
				props: {
					room: 'svelte-hold-room',
					url: 'ws://unreachable.invalid',
					offline: false,
					initial: doc,
					plugins: [richTextPlugin()]
				}
			});
			svelteFlushSync();
			await tick();

			const svelteHostBefore = svelteContainer.querySelector('[data-edytor]') as HTMLElement;
			expect(svelteHostBefore).not.toBeNull();
			// Preview text stays visible and read-only until synced
			expect(svelteHostBefore.textContent).toContain('Pending Sync Doc');
			expect(svelteHostBefore.textContent).toContain('Initial Preview Body');
			expect(svelteHostBefore.contentEditable).toBe('false');
			expect(svelteHostBefore.getAttribute('aria-readonly')).toBe('true');

			// Complete sync -> swaps from read-only preview to live writable editor
			const svelteWs = sockets[wsBeforeSvelte]!;
			expect(svelteWs).toBeDefined();
			svelteWs.completeSync();
			svelteFlushSync();
			await tick();
			svelteFlushSync();

			const svelteHostAfter = svelteContainer.querySelector('[data-edytor]') as HTMLElement;
			expect(svelteHostAfter.contentEditable).toBe('true');
			expect(svelteHostAfter.getAttribute('aria-readonly')).toBe('false');
			expect(svelteHostAfter.textContent).toContain('Initial Preview Body');

			await svelteUnmount(app);
			svelteFlushSync();
		} finally {
			globalThis.WebSocket = origWS;
		}
	});

	test('P1-6: kills all 7 surviving React mutants (view/sync/presence/carets destroy, setToken, StrictMode collab alive, shallowEqual 0 extra renders)', async () => {
		const origWS = globalThis.WebSocket;
		const { ControllableWS, sockets } = makeControllableWebSocket();
		globalThis.WebSocket = ControllableWS as unknown as typeof WebSocket;

		const doc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha' }] }]
		};

		try {
			// Mutant 1: view.destroy() cleans up host attributes & subscriptions on unmount
			const extEditor = createEditor({ initial: doc, plugins: [richTextPlugin()] });
			const c1 = makeContainer();
			const r1 = createRoot(c1);
			await act(async () => {
				r1.render(createElement(EdytorContent, { editor: extEditor }));
			});
			await flushMicrotasks();

			const hostEl = c1.querySelector('[data-edytor]') as HTMLElement;
			expect(hostEl).not.toBeNull();
			expect(hostEl.contentEditable).toBe('true');
			expect(hostEl.getAttribute('aria-readonly')).toBe('false');

			await act(async () => {
				r1.unmount();
			});
			await flushMicrotasks();

			// view.destroy() stripped view-managed attributes & disconnected listeners
			expect(hostEl.hasAttribute('contenteditable')).toBe(false);
			expect(hostEl.hasAttribute('aria-readonly')).toBe(false);
			expect(hostEl.hasAttribute('data-edytor')).toBe(false);
			const htmlAfterUnmount = hostEl.innerHTML;
			extEditor.setSelection(caret('p1', extEditor.doc.lengthOf('p1')));
			insertText(extEditor, ' MUTATED_AFTER_UNMOUNT');
			expect(hostEl.innerHTML).toBe(htmlAfterUnmount);
			expect(hostEl.textContent).not.toContain('MUTATED_AFTER_UNMOUNT');
			extEditor.destroy();

			// Mutants 2, 3, 4, 5: sync.destroy(), presence.destroy(), carets.destroy(), dynamic setToken
			let collabHandle = null as CollaborativeEdytorHandle | null;
			const TokenCollab = ({ token }: { token: string }) =>
				createElement(CollaborativeEdytor, {
					room: 'mutant-collab',
					url: 'ws://mutant.invalid',
					offline: false,
					token,
					user: { name: 'Ada', color: '#3b82f6' },
					initial: doc,
					plugins: [richTextPlugin()],
					children: (_ed, handle) => {
						collabHandle = handle;
						return null;
					}
				});

			const c2 = makeContainer();
			const r2 = createRoot(c2);
			const wsStart = sockets.length;
			await act(async () => {
				r2.render(createElement(TokenCollab, { token: 'tok-1' }));
			});
			await flushMicrotasks();

			expect(collabHandle?.sync).not.toBeNull();
			expect(collabHandle?.presence).not.toBeNull();
			const initialEditor = collabHandle!.editor;
			const initialSync = collabHandle!.sync!;
			const initialPresence = collabHandle!.presence!;
			const activeWs = sockets[wsStart]!;
			expect(activeWs).toBeDefined();

			// Complete sync so editor & carets overlay are live
			await act(async () => {
				activeWs.completeSync();
			});
			await flushMicrotasks();

			const wrapperEl = c2.querySelector('[data-edytor]')!.parentElement!;
			expect(wrapperEl.querySelector('[data-edytor-remote-carets]')).not.toBeNull();

			// Mutant 5: dynamic setToken updates token WITHOUT remounting room
			const setTokenSpy = vi.spyOn(initialSync, 'setToken');
			await act(async () => {
				r2.render(createElement(TokenCollab, { token: 'tok-2' }));
			});
			await flushMicrotasks();
			expect(setTokenSpy).toHaveBeenCalledTimes(1);
			expect(setTokenSpy).toHaveBeenCalledWith('tok-2');
			expect(collabHandle!.editor).toBe(initialEditor);
			expect(collabHandle!.sync).toBe(initialSync);

			// Mutants 2, 3, 4: unmount destroys sync, presence, AND remote carets overlay
			const syncDestroySpy = vi.spyOn(initialSync, 'destroy');
			const presenceDestroySpy = vi.spyOn(initialPresence, 'destroy');
			// Publish a selection into awareness before unmount so presence state is populated
			act(() => {
				initialEditor.setSelection(caret('p1', 2));
			});
			expect(initialSync.awareness.getLocalState()).not.toBeNull();

			await act(async () => {
				r2.unmount();
			});
			await flushMicrotasks();

			expect(syncDestroySpy).toHaveBeenCalledTimes(1);
			expect(activeWs.closed).toBe(true);
			expect(presenceDestroySpy).toHaveBeenCalledTimes(1);
			expect(initialSync.awareness.getLocalState()).toBeNull();
			// Imperatively appended overlay must have been removed from wrapper by carets.destroy()
			expect(wrapperEl.querySelector('[data-edytor-remote-carets]')).toBeNull();

			// Mutant 6: <StrictMode> collab keeps the EXACT same live editor across double-effect (alive = true)
			const seenEditors = new Set<Editor>();
			let strictCollabEditor: Editor | null = null;
			const c3 = makeContainer();
			const r3 = createRoot(c3);
			await act(async () => {
				r3.render(
					createElement(
						StrictMode,
						null,
						createElement(CollaborativeEdytor, {
							room: 'strict-collab-alive',
							offline: false,
							initial: doc,
							plugins: [richTextPlugin()],
							onEditor: (ed) => {
								seenEditors.add(ed);
								strictCollabEditor = ed;
							}
						})
					)
				);
			});
			await flushMicrotasks();

			expect(strictCollabEditor).not.toBeNull();
			expect(seenEditors.size).toBe(1);
			act(() => {
				strictCollabEditor!.setSelection(caret('p1', strictCollabEditor!.doc.lengthOf('p1')));
				expect(insertText(strictCollabEditor!, ' STRICT')).toBe(true);
			});
			expect(strictCollabEditor!.doc.textOf('p1')).toBe('Alpha STRICT');
			expect(c3.querySelector('[data-edytor-block="p1"] [data-edytor-content]')?.textContent).toBe(
				'Alpha STRICT'
			);

			await act(async () => {
				r3.unmount();
			});
			await flushMicrotasks();

			// Mutant 7: shallowEqual prevents ANY re-render (0 extra renders) when freshly allocated object is equal
			let sliceRenders = 0;
			let eqEditor!: Editor;
			const SliceObserver = () => {
				const ed = useEdytorContext();
				sliceRenders++;
				const slice = useEditorState(ed, (e) => ({ blocks: e.doc.order().length }));
				return createElement('span', { 'data-testid': 'blk-count' }, String(slice?.blocks ?? 0));
			};
			const c4 = makeContainer();
			const r4 = createRoot(c4);
			await act(async () => {
				r4.render(
					createElement(
						Edytor,
						{
							initial: doc,
							plugins: [richTextPlugin()],
							onEditor: (ed) => {
								eqEditor = ed;
							}
						},
						createElement(SliceObserver)
					)
				);
			});
			await flushMicrotasks();

			expect(c4.querySelector('[data-testid="blk-count"]')?.textContent).toBe('1');
			const rendersBeforeUnrelated = sliceRenders;

			// Unrelated text mutation increments editor.version but keeps { blocks: 1 } shallow-equal
			await act(async () => {
				eqEditor.setSelection(caret('p1', 5));
				insertText(eqEditor, ' unrelated');
			});
			expect(eqEditor.doc.textOf('p1')).toBe('Alpha unrelated');
			expect(sliceRenders - rendersBeforeUnrelated).toBe(0);

			// Structural mutation changing { blocks: 1 } -> { blocks: 2 } MUST trigger a re-render
			await act(async () => {
				splitBlock(eqEditor);
			});
			expect(sliceRenders - rendersBeforeUnrelated).toBe(1);
			expect(c4.querySelector('[data-testid="blk-count"]')?.textContent).toBe('2');

			await act(async () => {
				r4.unmount();
			});
			await flushMicrotasks();
		} finally {
			globalThis.WebSocket = origWS;
		}
	});

	test('P2: switching room prop resets access from old room (read) to new room (initialAccess: write)', async () => {
		let currentHandle: CollaborativeEdytorHandle | null = null;
		const doc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Room content' }] }]
		};

		const RoomSwitcher = ({
			room,
			initialAccess
		}: {
			room: string;
			initialAccess: 'read' | 'write';
		}) =>
			createElement(CollaborativeEdytor, {
				room,
				offline: false,
				initialAccess,
				initial: doc,
				plugins: [richTextPlugin()],
				children: (_ed, handle) => {
					currentHandle = handle;
					return createElement('span', { 'data-testid': 'room-access' }, handle.access);
				}
			});

		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(createElement(RoomSwitcher, { room: 'room-readonly', initialAccess: 'read' }));
		});
		await flushMicrotasks();

		expect(currentHandle).not.toBeNull();
		expect(currentHandle!.access).toBe('read');
		expect(currentHandle!.editor.readonly).toBe(true);
		expect(container.querySelector('[data-testid="room-access"]')?.textContent).toBe('read');

		// Switch to a writable room — access and readonly must reset cleanly
		await act(async () => {
			root.render(createElement(RoomSwitcher, { room: 'room-writable', initialAccess: 'write' }));
		});
		await flushMicrotasks();

		expect(currentHandle!.access).toBe('write');
		expect(currentHandle!.editor.readonly).toBe(false);
		expect(container.querySelector('[data-testid="room-access"]')?.textContent).toBe('write');
		act(() => {
			currentHandle!.editor.setSelection(caret('p1', currentHandle!.editor.doc.lengthOf('p1')));
			expect(insertText(currentHandle!.editor, ' editable')).toBe(true);
		});
		expect(currentHandle!.editor.doc.textOf('p1')).toBe('Room content editable');

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();
	});

	test('Focus regression: clicking into paragraph 2 after selecting text in paragraph 1 and focusing external input preserves paragraph 1', async () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Gamma' }] }
			]
		};

		let editor!: Editor;
		const container = makeContainer();
		const extInput = document.createElement('input');
		document.body.appendChild(extInput);
		const root = createRoot(container);

		try {
			await act(async () => {
				root.render(
					createElement(Edytor, {
						initial: doc,
						plugins: [richTextPlugin()],
						onEditor: (ed) => {
							editor = ed;
						}
					})
				);
			});
			await flushMicrotasks();

			const host = container.querySelector('[data-edytor]') as HTMLElement;
			const p2Content = container.querySelector(
				'[data-edytor-block="p2"] [data-edytor-content]'
			) as HTMLElement;
			expect(host).not.toBeNull();
			expect(p2Content).not.toBeNull();

			// 1. Focus host and select [0..5] ('Alpha') in paragraph 1
			host.tabIndex = -1;
			host.focus();
			act(() => {
				editor.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
			});

			// 2. Move focus to external <input> (fires blur on host with relatedTarget = extInput)
			extInput.focus();
			expect(document.activeElement).toBe(extInput);

			// 3. Simulate real-browser click into paragraph 2:
			//    pointerdown -> browser places collapsed caret in p2 -> focus fires on host.
			//    Capture what view.ts's focus listener leaves in Selection (jsdom empties Selection
			//    after focus() returns, so preserve whatever view.ts left — whether fixed p2 caret
			//    or a regressed p1 [0..5] overwrite — before dispatching beforeinput).
			const p2TextNode = p2Content.firstChild!;
			expect(p2TextNode.nodeType).toBe(Node.TEXT_NODE);
			extInput.blur();
			p2Content.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
			p2Content.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
			const domSel = window.getSelection()!;
			const p2Range = document.createRange();
			p2Range.setStart(p2TextNode, 5);
			p2Range.collapse(true);
			domSel.removeAllRanges();
			domSel.addRange(p2Range);

			let postFocusRange: Range | null = null;
			host.addEventListener(
				'focus',
				() => {
					const cur = window.getSelection();
					postFocusRange = cur && cur.rangeCount > 0 ? cur.getRangeAt(0).cloneRange() : null;
				},
				{ once: true }
			);
			host.focus();
			expect(document.activeElement).toBe(host);
			expect(postFocusRange).not.toBeNull();
			expect(postFocusRange!.collapsed).toBe(true);
			expect(postFocusRange!.startContainer).toBe(p2TextNode);
			expect(postFocusRange!.startOffset).toBe(5);

			domSel.removeAllRanges();
			domSel.addRange(postFocusRange!);

			// 4. Type 'Z' via beforeinput -> must insert into p2 without clobbering p1 [0..5]
			const beforeInput = new InputEvent('beforeinput', {
				bubbles: true,
				cancelable: true,
				inputType: 'insertText',
				data: 'Z'
			});
			host.dispatchEvent(beforeInput);

			expect(editor.doc.textOf('p1')).toBe('Alpha beta');
			expect(editor.doc.textOf('p2')).toBe('GammaZ');
		} finally {
			extInput.remove();
			await act(async () => {
				root.unmount();
			});
			await flushMicrotasks();
		}
	});

	// ── Opus Round-2 Hardened Regression Suite (B3, B4, P2s) ────────────────

	test('B3: React remote carets survive room change (while unreachable & after syncing room 1) and <Activity> hide/show when initial is set', async () => {
		const origWS = globalThis.WebSocket;
		const { ControllableWS, sockets } = makeControllableWebSocket();
		globalThis.WebSocket = ControllableWS as unknown as typeof WebSocket;

		const doc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Remote carets body' }] }]
		};

		const RoomApp = ({ room }: { room: string }) =>
			createElement(CollaborativeEdytor, {
				room,
				initial: doc,
				url: 'ws://unreachable.invalid',
				offline: false,
				plugins: [richTextPlugin()]
			});

		try {
			// Part A: room change while unreachable
			const c1 = makeContainer();
			const r1 = createRoot(c1);
			await act(async () => {
				r1.render(createElement(RoomApp, { room: 'b3-room-1' }));
			});
			await flushMicrotasks();

			expect(c1.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);
			expect(c1.querySelector('[data-edytor]')).not.toBeNull();

			await act(async () => {
				r1.render(createElement(RoomApp, { room: 'b3-room-2' }));
			});
			await flushMicrotasks();

			expect(c1.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);
			expect(c1.querySelector('[data-edytor]')).not.toBeNull();

			await act(async () => {
				r1.unmount();
			});
			await flushMicrotasks();

			// Part B: room change AFTER syncing room 1 so view.destroy() runs and strips data-edytor
			const c2 = makeContainer();
			const r2 = createRoot(c2);
			const wsBeforeSyncCase = sockets.length;
			await act(async () => {
				r2.render(createElement(RoomApp, { room: 'b3-room-1' }));
			});
			await flushMicrotasks();

			expect(c2.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);
			const room1Ws = sockets[wsBeforeSyncCase]!;
			expect(room1Ws).toBeDefined();

			await act(async () => {
				room1Ws.completeSync();
			});
			await flushMicrotasks();

			const liveHost = c2.querySelector('[data-edytor]') as HTMLElement;
			expect(liveHost).not.toBeNull();
			expect(liveHost.contentEditable).toBe('true');
			expect(c2.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);

			// Switch to room 2 (room 1's view.destroy() strips data-edytor; room 2 starts held)
			await act(async () => {
				r2.render(createElement(RoomApp, { room: 'b3-room-2' }));
			});
			await flushMicrotasks();

			expect(c2.querySelector('[data-edytor]')).not.toBeNull();
			expect(liveHost.hasAttribute('data-edytor')).toBe(true);
			expect(c2.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);

			// Completing sync on room 2 keeps exactly 1 remote carets layer
			const room2Ws = sockets.at(-1)!;
			expect(room2Ws).not.toBe(room1Ws);
			await act(async () => {
				room2Ws.completeSync();
			});
			await flushMicrotasks();
			expect(c2.querySelector('[data-edytor]')).not.toBeNull();
			expect(c2.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);

			await act(async () => {
				r2.unmount();
			});
			await flushMicrotasks();

			// Part C: React 19 <Activity> visible -> hidden (+ microtask flush) -> visible
			const ActivityCollab = ({ mode }: { mode: 'visible' | 'hidden' }) =>
				createElement(Activity, {
					mode,
					children: createElement(CollaborativeEdytor, {
						room: 'b3-act',
						initial: doc,
						offline: false,
						plugins: [richTextPlugin()]
					})
				});

			const c3 = makeContainer();
			const r3 = createRoot(c3);
			await act(async () => {
				r3.render(createElement(ActivityCollab, { mode: 'visible' }));
			});
			await flushMicrotasks();

			expect(c3.querySelector('[data-edytor]')).not.toBeNull();
			expect(c3.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);

			await act(async () => {
				r3.render(createElement(ActivityCollab, { mode: 'hidden' }));
			});
			await flushMicrotasks();

			await act(async () => {
				r3.render(createElement(ActivityCollab, { mode: 'visible' }));
			});
			await flushMicrotasks();

			expect(c3.querySelector('[data-edytor]')).not.toBeNull();
			expect(c3.querySelectorAll('[data-edytor-remote-carets]').length).toBe(1);

			await act(async () => {
				r3.unmount();
			});
			await flushMicrotasks();
		} finally {
			globalThis.WebSocket = origWS;
		}
	});

	test('B4: readonly toggles and app useLayoutEffect/useEffect edits on reactBlock emit 0 flushSync warnings and update cleanly', async () => {
		const { errors, warnings } = spyConsole();

		const CardBlock = ({ block, editor, contentRef }: ReactBlockProps) =>
			createElement(
				'aside',
				{
					className: 'b4-card',
					'data-label': String(block.data.label ?? ''),
					'data-readonly': String(editor.readonly)
				},
				createElement('div', { className: 'b4-card-content', ref: contentRef })
			);

		const blocks = { card: reactBlock(CardBlock, { tag: 'div' }) };
		const doc: JsonDoc = {
			children: [{ id: 'c1', type: 'card', data: { label: 'init' }, runs: [{ text: 'Hello' }] }]
		};

		const EffectDriver = ({ step }: { step: number }) => {
			const ed = useEdytorContext();
			useLayoutEffect(() => {
				if (step !== 1) return;
				setBlockData(ed, 'c1', { label: 'from-layout' });
				ed.setSelection(caret('c1', ed.doc.lengthOf('c1')));
				insertText(ed, ' L');
			}, [ed, step]);
			useEffect(() => {
				if (step !== 2) return;
				setBlockData(ed, 'c1', { label: 'from-effect' });
				ed.setSelection(caret('c1', ed.doc.lengthOf('c1')));
				insertText(ed, ' E');
			}, [ed, step]);
			return null;
		};

		let editor!: Editor;
		const App = ({ ro, step }: { ro: boolean; step: number }) =>
			createElement(
				Edytor,
				{
					initial: doc,
					plugins: [richTextPlugin()],
					blocks,
					readonly: ro,
					onEditor: (ed) => {
						editor = ed;
					}
				},
				createElement(EffectDriver, { step })
			);

		const container = makeContainer();
		const root = createRoot(container);

		await act(async () => {
			root.render(createElement(App, { ro: false, step: 0 }));
		});
		await flushMicrotasks();

		expect(editor.readonly).toBe(false);
		expect(container.querySelector('aside.b4-card')?.getAttribute('data-label')).toBe('init');
		expect(container.querySelector('aside.b4-card')?.getAttribute('data-readonly')).toBe('false');

		// Toggle readonly: false -> true -> false
		await act(async () => {
			root.render(createElement(App, { ro: true, step: 0 }));
		});
		await flushMicrotasks();
		expect(editor.readonly).toBe(true);
		expect(container.querySelector('aside.b4-card')?.getAttribute('data-readonly')).toBe('true');

		await act(async () => {
			root.render(createElement(App, { ro: false, step: 0 }));
		});
		await flushMicrotasks();
		expect(editor.readonly).toBe(false);
		expect(container.querySelector('aside.b4-card')?.getAttribute('data-readonly')).toBe('false');

		// Run app useLayoutEffect edits (setBlockData + insertText) on reactBlock
		await act(async () => {
			root.render(createElement(App, { ro: false, step: 1 }));
		});
		await flushMicrotasks();
		expect(editor.doc.textOf('c1')).toBe('Hello L');
		expect(container.querySelector('aside.b4-card')?.getAttribute('data-label')).toBe(
			'from-layout'
		);
		expect(container.querySelector('.b4-card-content')?.textContent).toBe('Hello L');

		// Run app useEffect edits (setBlockData + insertText) on reactBlock
		await act(async () => {
			root.render(createElement(App, { ro: false, step: 2 }));
		});
		await flushMicrotasks();
		expect(editor.doc.textOf('c1')).toBe('Hello L E');
		expect(container.querySelector('aside.b4-card')?.getAttribute('data-label')).toBe(
			'from-effect'
		);
		expect(container.querySelector('.b4-card-content')?.textContent).toBe('Hello L E');

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();

		const allMessages = [...errors, ...warnings].map((args) => args.map(String).join(' '));
		expect(allMessages.filter((m) => m.includes('flushSync'))).toEqual([]);
		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('P2: open empty toggle hydration in React <CollaborativeEdytor> emits 0 console errors/warnings', async () => {
		const { errors, warnings } = spyConsole();
		const recoverable: unknown[] = [];
		const uncaught: unknown[] = [];

		const toggleDoc: JsonDoc = {
			children: [{ id: 'tg1', type: 'toggle', data: { open: true }, runs: [{ text: 'Open' }] }]
		};

		// Simulate true Node SSR (typeof window === 'undefined') for renderToString
		const origWindow = globalThis.window;
		let ssrHtml: string;
		try {
			vi.stubGlobal('window', undefined);
			ssrHtml = renderToString(
				createElement(CollaborativeEdytor, {
					room: 't-toggle',
					plugins: [richTextPlugin()],
					initial: toggleDoc
				})
			);
		} finally {
			vi.stubGlobal('window', origWindow);
		}

		expect(ssrHtml).toContain('Open');
		expect(ssrHtml).not.toContain('data-edytor-empty-body');

		const container = makeContainer();
		container.innerHTML = ssrHtml;
		let root!: Root;
		await act(async () => {
			root = hydrateRoot(
				container,
				createElement(CollaborativeEdytor, {
					room: 't-toggle',
					plugins: [richTextPlugin()],
					initial: toggleDoc
				}),
				{
					onRecoverableError: (e) => recoverable.push(e),
					onUncaughtError: (e) => uncaught.push(e)
				}
			);
		});
		await flushMicrotasks();

		expect(container.textContent).toContain('Open');

		await act(async () => {
			root.unmount();
		});
		await flushMicrotasks();

		expect(recoverable).toEqual([]);
		expect(uncaught).toEqual([]);
		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('P2: React hold enforces editor.readonly === true so sneaky edits are no-ops and initial seeds cleanly on sync', async () => {
		const origWS = globalThis.WebSocket;
		const { ControllableWS, sockets } = makeControllableWebSocket();
		globalThis.WebSocket = ControllableWS as unknown as typeof WebSocket;

		const doc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Seeded intact' }] }]
		};

		let handle: CollaborativeEdytorHandle | null = null;
		const container = makeContainer();
		const root = createRoot(container);

		try {
			const wsStart = sockets.length;
			await act(async () => {
				root.render(
					createElement(CollaborativeEdytor, {
						room: 'p2-hold-readonly',
						url: 'ws://unreachable.invalid',
						offline: false,
						initial: doc,
						plugins: [richTextPlugin()],
						children: (_ed, h) => {
							handle = h;
							return null;
						}
					})
				);
			});
			await flushMicrotasks();

			expect(handle).not.toBeNull();
			expect(handle!.editor.readonly).toBe(true);
			// Attempt to sneak a write while held must be a no-op
			expect(insertText(handle!.editor, 'sneak')).toBe(false);
			expect(handle!.editor.doc.order()).toEqual([]);

			// Once sync arrives, initial must seed cleanly and editor becomes writable
			const ws = sockets[wsStart]!;
			expect(ws).toBeDefined();
			await act(async () => {
				ws.completeSync();
			});
			await flushMicrotasks();

			expect(handle!.editor.readonly).toBe(false);
			expect(handle!.editor.doc.textOf('p1')).toBe('Seeded intact');
			act(() => {
				handle!.editor.setSelection(caret('p1', handle!.editor.doc.lengthOf('p1')));
				expect(insertText(handle!.editor, '!')).toBe(true);
			});
			expect(handle!.editor.doc.textOf('p1')).toBe('Seeded intact!');

			await act(async () => {
				root.unmount();
			});
			await flushMicrotasks();
		} finally {
			globalThis.WebSocket = origWS;
		}
	});

	test.each([undefined, 'write'] as const)(
		'empty room before the grant, initialAccess=%s',
		async (initialAccess) => {
			const origWS = globalThis.WebSocket;
			const { ControllableWS } = makeControllableWebSocket();
			globalThis.WebSocket = ControllableWS as unknown as typeof WebSocket;

			let handle: CollaborativeEdytorHandle | null = null;
			const container = makeContainer();
			const root = createRoot(container);

			try {
				await act(async () => {
					root.render(
						createElement(CollaborativeEdytor, {
							room: 'p2-empty-initial',
							initialAccess,
							url: 'ws://unreachable.invalid',
							offline: false,
							initial: { children: [] },
							plugins: [richTextPlugin()],
							children: (_ed, h) => {
								handle = h;
								return null;
							}
						})
					);
				});
				await flushMicrotasks();

				const host = container.querySelector('[data-edytor]') as HTMLElement;
				expect(host).not.toBeNull();
				const explicit = initialAccess === 'write';
				expect(host.contentEditable).toBe(String(explicit));
				expect(host.getAttribute('aria-readonly')).toBe(String(!explicit));
				expect(handle!.editor.readonly).toBe(!explicit);
				act(() => {
					expect(!!insertText(handle!.editor, 'Typed offline')).toBe(explicit);
				});
				expect(host.textContent?.includes('Typed offline')).toBe(explicit);
				await act(async () => {
					root.unmount();
				});
				await flushMicrotasks();
			} finally {
				globalThis.WebSocket = origWS;
			}
		}
	);

	test('P2: ID-less heading + toc hydration AND <pre> starting with \\r\\n hydrate with 0 errors/warnings', async () => {
		const { errors, warnings } = spyConsole();
		const recoverable: unknown[] = [];
		const uncaught: unknown[] = [];
		const hydrateOpts = {
			onRecoverableError: (e: unknown) => recoverable.push(e),
			onUncaughtError: (e: unknown) => uncaught.push(e)
		};

		// Part A: ID-less headings + TOC
		const tocDoc: JsonDoc = {
			children: [
				{ type: 'toc' },
				{ type: 'heading', data: { level: 1 }, runs: [{ text: 'Overview' }] },
				{ type: 'heading', data: { level: 2 }, runs: [{ text: 'Details' }] }
			]
		};
		const ssrToc = renderToString(
			createElement(Edytor, {
				initial: tocDoc,
				plugins: [richTextPlugin(), tocPlugin()]
			})
		);
		expect(ssrToc).toContain('data-edytor-toc');
		expect(ssrToc).toContain('Overview');
		expect(ssrToc).toContain('Details');

		const containerToc = makeContainer();
		containerToc.innerHTML = ssrToc;
		let rootToc!: Root;
		await act(async () => {
			rootToc = hydrateRoot(
				containerToc,
				createElement(Edytor, {
					initial: tocDoc,
					plugins: [richTextPlugin(), tocPlugin()]
				}),
				hydrateOpts
			);
		});
		await flushMicrotasks();
		expect(containerToc.querySelector('[data-edytor-toc]')).not.toBeNull();

		// Part B: <pre> starting with \r\n
		const crlfDoc: JsonDoc = {
			children: [
				{
					type: 'code',
					data: { language: 'ts' },
					runs: [{ text: '\r\nconst crlf = true;' }]
				}
			]
		};
		const ssrCrlf = renderToString(
			createElement(Edytor, {
				initial: crlfDoc,
				plugins: [richTextPlugin(), codePlugin()]
			})
		);
		expect(ssrCrlf).toContain('<pre');
		expect(ssrCrlf).toContain('<span>');

		const containerCrlf = makeContainer();
		containerCrlf.innerHTML = ssrCrlf;
		let rootCrlf!: Root;
		await act(async () => {
			rootCrlf = hydrateRoot(
				containerCrlf,
				createElement(Edytor, {
					initial: crlfDoc,
					plugins: [richTextPlugin(), codePlugin()]
				}),
				hydrateOpts
			);
		});
		await flushMicrotasks();
		expect(containerCrlf.querySelector('pre')?.textContent).toContain('const crlf = true;');

		await act(async () => {
			rootToc.unmount();
			rootCrlf.unmount();
		});
		await flushMicrotasks();

		expect(recoverable).toEqual([]);
		expect(uncaught).toEqual([]);
		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('P2: render.ts !def?.mount guard preserves detached-slot custom mount block UI across setBlockData patch', () => {
		let collapsedEl: HTMLElement | null = null;
		let detachedContentSlot: HTMLElement | null = null;

		const editor = createEditor({
			initial: {
				children: [
					{
						id: 'm1',
						type: 'collapsible',
						data: { count: 0 },
						runs: [{ text: 'PRESERVE_TEXT' }]
					}
				]
			},
			blocks: {
				collapsible: {
					tag: 'div',
					mount: (el, { block, contentSlot }) => {
						// Intentionally keep contentSlot detached to represent a collapsed custom mount block
						detachedContentSlot = contentSlot;
						const em = document.createElement('em');
						em.setAttribute('data-testid', 'collapsed-ui');
						em.setAttribute('data-count', String(block.data.count ?? 0));
						em.textContent = 'collapsed';
						el.replaceChildren(em);
						collapsedEl = em;
						return {
							update: (next) => {
								em.setAttribute('data-count', String(next.data.count ?? 0));
							}
						};
					}
				}
			}
		});

		const host = makeContainer();
		const view = createView(editor, host);

		try {
			const blockEl = host.querySelector('[data-edytor-block="m1"]') as HTMLElement;
			expect(blockEl).not.toBeNull();
			expect(collapsedEl).not.toBeNull();
			expect(detachedContentSlot).not.toBeNull();
			expect(blockEl.contains(collapsedEl)).toBe(true);
			expect(blockEl.contains(detachedContentSlot)).toBe(false);
			expect(editor.doc.textOf('m1')).toBe('PRESERVE_TEXT');

			// Patch block data -> invokes syncParents() in render.ts
			setBlockData(editor, 'm1', { count: 1 });

			// !def?.mount guard must NOT remove collapsed-ui or forcibly reattach contentSlot
			const found = host.querySelector('[data-edytor-block="m1"] [data-testid="collapsed-ui"]');
			expect(found).toBe(collapsedEl);
			expect(found?.textContent).toBe('collapsed');
			expect(found?.getAttribute('data-count')).toBe('1');
			expect(blockEl.contains(detachedContentSlot)).toBe(false);
			expect(editor.doc.textOf('m1')).toBe('PRESERVE_TEXT');
		} finally {
			view.destroy();
			editor.destroy();
		}
	});
});
