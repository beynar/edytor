// @vitest-environment jsdom
import {
	StrictMode,
	act,
	createElement,
	useEffect,
	type ComponentType,
	type ReactNode
} from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	caret,
	columnsPlugin,
	deleteBlocks,
	insertText,
	point,
	rangeSelection,
	richTextPlugin,
	setBlockData,
	setMark,
	tablePlugin,
	toggleMark,
	type Editor,
	type JsonDoc,
	type Marks
} from '../../lib/core-entry.js';
import {
	CollaborativeEdytor,
	Edytor,
	reactBlock,
	reactMark,
	useEditorState,
	useEdytorContext,
	type CollaborativeEdytorHandle,
	type ReactBlockProps,
	type ReactMarkProps
} from '../../lib/react/index.js';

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
});
