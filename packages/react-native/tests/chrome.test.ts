// @vitest-environment jsdom
import { createElement as h, act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, test, expect, vi } from 'vitest';
import type { Animated } from 'react-native';
import { createBridgeClient } from '../src/bridgeClient.js';
import {
	EdytorChrome,
	NativeLinkSheet,
	NativeReviewSheet,
	NativeCommentsSheet,
	type ChromeLayout,
	type ToolbarSlotProps
} from '../src/chrome/index.js';
import { useKeyboardAnimation } from '../src/chrome/parts.js';
import { EdytorView } from '../src/EdytorView.js';
import {
	INITIAL_STATE,
	envelope,
	parseHostEnvelope,
	type HostToSurfaceMessage,
	type SurfaceToHostMessage
} from '../src/protocol.js';

const { listeners, layout } = vi.hoisted(() => ({
	listeners: new Map<
		string,
		(event: { endCoordinates: { height: number; screenY: number } }) => void
	>(),
	layout: { current: (_: unknown) => {} }
}));
vi.mock('react-native', async () => {
	const { createElement } = await import('react');
	const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
	return {
		AppState: {},
		useColorScheme: () => 'light',
		StyleSheet: { create: <T>(s: T) => s, hairlineWidth: 1 },
		Platform: { OS: 'ios' },
		Dimensions: { get: () => ({ height: 800 }) },
		Easing: { bezier: () => () => 0 },
		Animated: {
			Value: class {
				setValue() {}
				addListener() {
					return '1';
				}
				removeListener() {}
			},
			timing: () => ({ start() {} }),
			View: ({
				children,
				onLayout
			}: {
				children: ReactNode;
				onLayout: (event: unknown) => void;
			}) => {
				layout.current = onLayout;
				return box({ children });
			}
		},
		Keyboard: {
			addListener: (name: string, fn: never) => {
				listeners.set(name, fn);
				return { remove: () => listeners.delete(name) };
			}
		},
		ScrollView: box,
		View: box,
		Text: box,
		TextInput: () => null,
		Pressable: ({
			children,
			onPress,
			disabled
		}: {
			children: ReactNode;
			onPress: () => void;
			disabled: boolean;
		}) => createElement('button', { onClick: onPress, disabled }, children)
	};
});
const web = vi.hoisted(() => ({
	inject: vi.fn<(_: string) => void>(),
	post: (_: string) => {},
	html: ''
}));
vi.mock('react-native-webview', async () => {
	const { forwardRef, useImperativeHandle } = await import('react');
	return {
		WebView: forwardRef(
			(
				p: {
					source: { html: string };
					onMessage: (evt: { nativeEvent: { data: string } }) => void;
				},
				ref
			) => {
				web.post = (data: string) => p.onMessage({ nativeEvent: { data } });
				web.html = p.source.html;
				useImperativeHandle(ref, () => ({ injectJavaScript: web.inject }));
				return null;
			}
		)
	};
});
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
	vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	vi.unstubAllGlobals();
});

test('a late native keyboard measurement cannot resurrect an inset or override a newer frame', () => {
	const measures: Array<(x: number, y: number, w: number, h: number) => void> = [];
	const anchor = {
		current: { measureInWindow: (done: (typeof measures)[number]) => measures.push(done) }
	};
	let height = -1;
	function Component() {
		height = useKeyboardAnimation(true, anchor).height;
		return null;
	}
	act(() => root.render(h(Component)));
	const frame = (name: string, size: number) =>
		act(() => listeners.get(name)!({ endCoordinates: { height: size, screenY: 800 - size } }));
	frame('keyboardWillShow', 200);
	frame('keyboardWillChangeFrame', 260);
	act(() => measures[1]!(0, 780, 400, 0));
	expect(height).toBe(240);
	act(() => measures[0]!(0, 800, 400, 0));
	expect(height).toBe(240);
	frame('keyboardDidChangeFrame', 180);
	frame('keyboardWillHide', 0);
	act(() => measures[2]!(0, 800, 400, 0));
	expect(height).toBe(0);
});

test('animated keyboard motion reports real overlap with link and table sheets', () => {
	const bridge = createBridgeClient();
	const inset = vi.spyOn(bridge, 'setChromeInset');
	const report: ChromeLayout[] = [];
	let toolbar!: ToolbarSlotProps;
	const Toolbar = (p: ToolbarSlotProps) => {
		toolbar = p;
		return null;
	};
	const keyboardHeight = { translateY: {} as ReturnType<typeof Animated.multiply>, height: 281 };
	const render = (visible: boolean) =>
		act(() =>
			root.render(
				h(EdytorChrome, {
					bridge,
					alwaysShowToolbar: visible,
					keyboardHeight,
					onChromeLayout: (l) => report.push(l),
					components: { Toolbar, TableSheet: () => null, LinkSheet: () => null }
				})
			)
		);
	render(true);
	act(() => layout.current({ nativeEvent: { layout: { height: 45 } } }));
	expect(inset).toHaveBeenLastCalledWith(326);
	act(() => toolbar.onLinkPress());
	render(false);
	expect(report.at(-1)).toMatchObject({ chromeVisible: true, panel: 'link', coveredHeight: 326 });
	act(() => toolbar.onTablePress());
	expect(report.at(-1)).toMatchObject({ chromeVisible: true, panel: 'table', keyboardHeight: 281 });
	act(() => toolbar.onTablePress());
	expect(report.at(-1)).toMatchObject({ chromeVisible: false, coveredHeight: 0 });
});

test('the native link sheet routes valid links through the active document handlers', () => {
	const external = vi.fn(),
		internal = vi.fn();
	const bridge = createBridgeClient({ onOpenInternalLink: internal, onOpenExternalLink: external });
	bridge.open({ docKey: 'a' });
	const scope = bridge.session!;
	const state = vi.spyOn(bridge, 'getState');
	const render = (href: string) => {
		state.mockReturnValue({ ...INITIAL_STATE, link: { active: true, canLink: true, href } });
		act(() => root.render(h(NativeLinkSheet, { bridge, locale: 'fr', onClose() {} })));
		return [...host.querySelectorAll('button')].find((b) => b.textContent === 'Ouvrir');
	};
	render('/page/42')!.click();
	expect(internal).toHaveBeenCalledWith('/page/42', scope);
	render('https://example.test/')!.click();
	expect(external).toHaveBeenCalledWith('https://example.test/', scope);
	expect(render('file:///private')).toBeUndefined();
	expect(render('//example.test')).toBeUndefined();
	expect(internal).toHaveBeenCalledTimes(1);
	expect(external).toHaveBeenCalledTimes(1);
	const stale = render('/page/42')!;
	bridge.open({ docKey: 'b' });
	act(() => stale.click());
	expect(internal).toHaveBeenCalledTimes(1);
});

test('native review and comment sheets render per-item permissions and localized actions', () => {
	const bridge = createBridgeClient();
	bridge.open({ docKey: 'a' });
	vi.spyOn(bridge, 'getState').mockReturnValue({
		...INITIAL_STATE,
		review: {
			available: true,
			mode: 'suggest',
			access: 'suggest',
			items: [
				{
					id: 'one',
					blockId: 'a',
					kind: 'insert',
					offset: 0,
					changes: [],
					content: 'XYZ',
					canAccept: false,
					canReject: true
				}
			]
		},
		comments: {
			...INITIAL_STATE.comments,
			available: true,
			canComment: true,
			threads: [
				{
					id: 'thread',
					blockId: 'a',
					offset: 1,
					length: 3,
					quote: 'xyz',
					rev: 1,
					canDelete: false,
					canReply: true,
					canResolve: true,
					resolved: false,
					comments: [{ id: 'c', authorId: 'a', author: 'Ada', body: 'Salut', at: 10 }]
				}
			]
		}
	});
	const props = { bridge, locale: 'fr-FR', onClose() {} };
	const button = (label: string) =>
		[...host.querySelectorAll('button')].find((b) => b.textContent === label)!;
	act(() => root.render(h(NativeReviewSheet, props)));
	expect(button('Accepter').disabled).toBe(true);
	expect(button('Rejeter').disabled).toBe(false);
	act(() => root.render(h(NativeCommentsSheet, props)));
	expect(host.textContent).toContain('Ada Salut');
	expect(button('Supprimer').disabled).toBe(true);
	expect(button('Résoudre').disabled).toBe(false);
});

test('the mounted screen defers initial data, keeps edited state during layout changes, and scopes departing handlers', () => {
	const sent: HostToSurfaceMessage[] = [];
	web.inject.mockImplementation((script) =>
		new Function('window', script)({
			__edytorRecv: (raw: string) => sent.push(...parseHostEnvelope(raw)!.msgs)
		})
	);
	const post = (epoch: number, ...msgs: SurfaceToHostMessage[]) =>
		act(() => web.post(JSON.stringify(envelope(msgs, epoch))));
	const onHydrated = vi.fn();
	const bridge = createBridgeClient({ onHydrated });
	const a = vi.fn(),
		b = vi.fn();
	const render = (docKey: string, ready: boolean, autoHeight = false) =>
		act(() =>
			root.render(
				h(EdytorView, {
					bridge,
					docKey,
					ready,
					autoHeight,
					debug: false,
					surfaceCsp: 'offline',
					initialDoc: { children: [{ id: docKey, type: 'paragraph' }] },
					onDocChange: docKey === 'a' ? a : b
				})
			)
		);
	render('a', false);
	post(0, { type: 'surface.ready', mode: 'core', edytor: '10.4.0', protocol: 1 });
	expect(sent).toEqual([]);
	render('a', true);
	expect(web.html).toContain("frame-src 'none'");
	post(1, { type: 'surface.hydrated', docKey: 'a', blocks: 1, ms: 1 });
	expect(onHydrated).toHaveBeenCalledOnce();
	const session = bridge.session!;
	render('a', true, true);
	expect(sent.filter((msg) => msg.type === 'host.init' || msg.type === 'host.reset')).toHaveLength(
		1
	);
	expect(sent.some((msg) => msg.type === 'host.autoHeight')).toBe(true);
	expect(session.signal.aborted).toBe(false);
	render('b', true, true);
	expect(session.signal.aborted).toBe(true);
	post(1, { type: 'surface.doc', doc: { children: [] } });
	expect(a).toHaveBeenCalledWith({ children: [] }, { docKey: 'a', epoch: 1 });
	expect(b).not.toHaveBeenCalled();
	expect(bridge.getDoc()?.children[0]?.id).toBe('b');
	const replacement = bridge.session!;
	act(() => root.render(null));
	expect(replacement.signal.aborted).toBe(true);
	expect(sent.filter((msg) => msg.type === 'host.flush')).toEqual([]);
});
test('a native panel and its inputs cannot survive a document switch', () => {
	const bridge = createBridgeClient();
	let toolbar!: ToolbarSlotProps;
	const report: ChromeLayout[] = [];
	bridge.open({ docKey: 'a' });
	act(() =>
		root.render(
			h(EdytorChrome, {
				bridge,
				alwaysShowToolbar: true,
				keyboardHeight: 0,
				onChromeLayout: (l) => report.push(l),
				components: {
					Toolbar: (p) => {
						toolbar = p;
						return null;
					},
					LinkSheet: () => null
				}
			})
		)
	);
	act(() => toolbar.onLinkPress());
	expect(report.at(-1)?.panel).toBe('link');
	act(() => bridge.open({ docKey: 'b' }));
	expect(report.at(-1)?.panel).toBeNull();
});

test('keyboard height survives docKey switch and stale off-screen frame stays at 0 when unmeasured', () => {
	const bridge = createBridgeClient();
	const report: ChromeLayout[] = [];
	bridge.open({ docKey: 'a' });
	act(() =>
		root.render(
			h(EdytorChrome, {
				bridge,
				alwaysShowToolbar: true,
				onChromeLayout: (l) => report.push(l),
				components: { Toolbar: () => null }
			})
		)
	);
	act(() => listeners.get('keyboardWillShow')?.({ endCoordinates: { height: 300, screenY: 500 } }));
	expect(report.at(-1)?.keyboardHeight).toBe(300);

	// Switching docKey resets SessionChrome panels/drafts but keeps keyboardHeight alive.
	act(() => bridge.open({ docKey: 'b' }));
	expect(report.at(-1)?.keyboardHeight).toBe(300);

	// Hide drops keyboardHeight to 0, and a stale off-screen frame (screenY=800, height=300) stays 0.
	act(() => listeners.get('keyboardWillHide')?.({ endCoordinates: { height: 0, screenY: 800 } }));
	expect(report.at(-1)?.keyboardHeight).toBe(0);
	act(() =>
		listeners.get('keyboardDidChangeFrame')?.({ endCoordinates: { height: 300, screenY: 800 } })
	);
	expect(report.at(-1)?.keyboardHeight).toBe(0);
});
