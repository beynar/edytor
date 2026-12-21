import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BridgeError, createBridgeClient, type BridgeClientOptions } from '../src/bridgeClient.js';
import {
	encodeBase64,
	envelope,
	INITIAL_STATE,
	parseHostEnvelope,
	type HostToSurfaceMessage,
	type JsonDoc,
	type SurfaceToHostMessage
} from '../src/protocol.js';

type Sent = { readonly epoch: number; readonly msg: HostToSurfaceMessage };

/**
 * A page that records what the host injects. It runs the injected script as a
 * WebView does (the real `injectionScript`), and posts frames the way the
 * surface's bridge does: a JSON string with the session it speaks for.
 */
const harness = (options: BridgeClientOptions = {}) => {
	const client = createBridgeClient(options);
	const sent: Sent[] = [];
	const inject = (script: string) => {
		const page = {
			__edytorRecv: (raw: string) => {
				const frame = parseHostEnvelope(raw);
				if (!frame) throw new Error('The host injected something that is not a frame');
				for (const msg of frame.msgs) sent.push({ epoch: frame.epoch, msg });
			}
		};
		new Function('window', script)(page);
	};
	const post = (epoch: number, ...msgs: SurfaceToHostMessage[]) =>
		client.handleMessage(JSON.stringify(envelope(msgs, epoch)));
	const ready = () =>
		post(0, { type: 'surface.ready', mode: 'core', protocol: 1, edytor: '10.2.0' });
	const hydrate = (epoch: number, docKey: string, blocks = 1) =>
		post(epoch, { type: 'surface.hydrated', docKey, ms: 5, blocks });
	const types = () => sent.map((entry) => entry.msg.type);
	const take = () => sent.splice(0, sent.length);
	const commands = () =>
		sent.flatMap((entry) => (entry.msg.type === 'host.cmd' ? [entry.msg] : []));
	return { client, sent, inject, post, ready, hydrate, types, take, commands };
};

const DOC: JsonDoc = { children: [{ id: 'b1', type: 'paragraph', runs: [{ text: 'Hello' }] }] };
const EDITED: JsonDoc = {
	children: [{ id: 'b1', type: 'paragraph', runs: [{ text: 'Hello!' }] }]
};

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe('before the page is ready', () => {
	it('sends nothing until the page announces itself, then one init', () => {
		const h = harness();
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a', doc: DOC });
		h.client.command({ name: 'toggleMark', mark: 'bold' });
		h.client.setReadonly(true);
		expect(h.sent).toEqual([]);
		expect(h.client.ready).toBe(false);

		h.ready();
		expect(h.client.ready).toBe(true);
		expect(h.types()).toEqual(['host.init']);
		expect(h.sent[0]).toMatchObject({
			epoch: 1,
			msg: { type: 'host.init', epoch: 1, docKey: 'a', doc: DOC, readonly: true }
		});
	});

	it('holds commands in order until the document is hydrated', () => {
		const h = harness();
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a' });
		h.ready();
		h.client.command({ name: 'toggleMark', mark: 'bold' });
		h.client.command({ name: 'insertText', text: 'x' });
		h.client.command({ name: 'undo' });
		expect(h.commands()).toEqual([]);
		expect(h.client.hydrated).toBe(false);

		h.hydrate(1, 'a');
		expect(h.client.hydrated).toBe(true);
		expect(h.commands().map((msg) => msg.cmd.name)).toEqual(['toggleMark', 'insertText', 'undo']);

		h.client.command({ name: 'redo' });
		expect(h.commands().at(-1)?.cmd).toEqual({ name: 'redo' });
	});

	it('a page that is ready before any document opens it on `open`', () => {
		const h = harness();
		h.client.attach(h.inject);
		h.ready();
		expect(h.sent).toEqual([]);
		h.client.open({ docKey: 'a' });
		expect(h.types()).toEqual(['host.init']);
	});

	it('keeps a command sent with no WebView attached, and sends it once there is one', () => {
		const h = harness();
		h.client.open({ docKey: 'a' });
		h.client.command({ name: 'undo' });
		h.client.attach(h.inject);
		h.ready();
		h.hydrate(1, 'a');
		expect(h.commands().map((msg) => msg.cmd.name)).toEqual(['undo']);
	});

	it('reports ready and hydrated to its events', () => {
		const onReady = vi.fn();
		const onHydrated = vi.fn();
		const h = harness({ onReady, onHydrated });
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a' });
		h.ready();
		h.hydrate(1, 'a', 3);
		expect(onReady).toHaveBeenCalledWith({ mode: 'core', protocol: 1, edytor: '10.2.0' });
		expect(onHydrated).toHaveBeenCalledWith({
			docKey: 'a',
			epoch: 1,
			ms: 5,
			blocks: 3,
			recovered: false
		});
	});
});

describe('requests', () => {
	const open = (options?: BridgeClientOptions) => {
		const h = harness(options);
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a' });
		h.ready();
		h.hydrate(1, 'a');
		h.take();
		return h;
	};

	it('resolves with the result of the answer that names its request', async () => {
		const h = open();
		const first = h.client.request<number>({ name: 'find.replaceAll', replacement: 'x' });
		const second = h.client.request<boolean>({ name: 'find.next' });
		const [a, b] = h.commands();
		expect(a?.reqId).not.toBe(b?.reqId);
		// Answered out of order: each promise gets its own.
		h.post(1, { type: 'surface.ack', reqId: b!.reqId!, ok: true, result: true });
		h.post(1, { type: 'surface.ack', reqId: a!.reqId!, ok: true, result: 4 });
		await expect(first).resolves.toBe(4);
		await expect(second).resolves.toBe(true);
	});

	it("rejects with the surface's error", async () => {
		const h = open();
		const promise = h.client.request({ name: 'table.merge' });
		h.post(1, {
			type: 'surface.ack',
			reqId: h.commands()[0]!.reqId!,
			ok: false,
			error: 'No table at the selection'
		});
		await expect(promise).rejects.toMatchObject({
			name: 'BridgeError',
			code: 'command',
			message: 'No table at the selection'
		});
	});

	it('times out, and a late answer is ignored', async () => {
		const h = open({ timeoutMs: 1000 });
		const promise = h.client.request({ name: 'export', format: 'json' });
		const reqId = h.commands()[0]!.reqId!;
		const settled = vi.fn();
		promise.then(settled, settled);
		await vi.advanceTimersByTimeAsync(999);
		expect(settled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await expect(promise).rejects.toMatchObject({ code: 'timeout' });
		expect(() => h.post(1, { type: 'surface.ack', reqId, ok: true, result: 1 })).not.toThrow();
		expect(settled).toHaveBeenCalledTimes(1);
	});

	it('a request that timed out while queued is never sent', async () => {
		const h = harness({ timeoutMs: 500 });
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a' });
		h.ready();
		const promise = h.client.request({ name: 'undo' });
		promise.catch(() => undefined);
		await vi.advanceTimersByTimeAsync(500);
		await expect(promise).rejects.toMatchObject({ code: 'timeout' });
		h.hydrate(1, 'a');
		expect(h.commands()).toEqual([]);
	});

	it('an answered request leaves no timer behind', async () => {
		const h = open();
		const promise = h.client.request({ name: 'undo' });
		h.post(1, { type: 'surface.ack', reqId: h.commands()[0]!.reqId!, ok: true });
		await promise;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('exports: JSON as it is, a CRDT state as bytes', async () => {
		const h = open();
		const json = h.client.exportDoc('json');
		h.post(1, { type: 'surface.ack', reqId: h.commands()[0]!.reqId!, ok: true, result: DOC });
		await expect(json).resolves.toEqual(DOC);

		const bytes = Uint8Array.from([0, 1, 2, 250, 255]);
		const yjs = h.client.exportDoc('yjs');
		h.post(1, {
			type: 'surface.ack',
			reqId: h.commands()[1]!.reqId!,
			ok: true,
			result: encodeBase64(bytes)
		});
		await expect(yjs).resolves.toEqual(bytes);
	});

	it('rejects once destroyed', async () => {
		const h = open();
		const waiting = h.client.request({ name: 'undo' });
		h.client.destroy();
		await expect(waiting).rejects.toMatchObject({ code: 'destroyed' });
		await expect(h.client.request({ name: 'undo' })).rejects.toBeInstanceOf(BridgeError);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('state', () => {
	const open = () => {
		const h = harness();
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a' });
		h.ready();
		h.hydrate(1, 'a');
		return h;
	};

	it('applies a patch slice by slice and tells its subscribers once', () => {
		const h = open();
		const listener = vi.fn();
		h.client.subscribe(listener);
		const before = h.client.getState();
		expect(before).toBe(INITIAL_STATE);

		const toolbar = {
			visible: true,
			marks: { bold: true },
			blockType: 'paragraph',
			collapsed: false
		};
		h.post(1, { type: 'surface.state', patch: { toolbar } });
		const after = h.client.getState();
		expect(listener).toHaveBeenCalledTimes(1);
		expect(after.toolbar).toBe(after.toolbar);
		expect(after.toolbar).toEqual(toolbar);
		// The slices the patch did not name are the same objects: selectors over them do not re-render.
		expect(after.find).toBe(before.find);
		expect(after.slash).toBe(before.slash);
		expect(after.doc).toBe(before.doc);
	});

	it('does not notify for an empty patch', () => {
		const h = open();
		const listener = vi.fn();
		h.client.subscribe(listener);
		h.post(1, { type: 'surface.state', patch: {} });
		expect(listener).not.toHaveBeenCalled();
		expect(h.client.getState()).toBe(INITIAL_STATE);
	});

	it('keeps layout apart from state', () => {
		const h = open();
		const onState = vi.fn();
		const onLayout = vi.fn();
		h.client.subscribe(onState);
		const off = h.client.subscribeLayout(onLayout);
		h.post(1, { type: 'surface.layout', patch: { contentHeight: 640, scrollY: 12 } });
		expect(onLayout).toHaveBeenCalledTimes(1);
		expect(onState).not.toHaveBeenCalled();
		expect(h.client.getLayout()).toMatchObject({
			contentHeight: 640,
			scrollY: 12,
			caretRect: null
		});
		off();
		h.post(1, { type: 'surface.layout', patch: { contentHeight: 700 } });
		expect(onLayout).toHaveBeenCalledTimes(1);
	});

	it('drops what is not a frame', () => {
		const h = open();
		const listener = vi.fn();
		h.client.subscribe(listener);
		for (const data of ['', 'not json', '{"v":2,"msgs":[]}', null, undefined, 3, {}])
			expect(() => h.client.handleMessage(data)).not.toThrow();
		expect(listener).not.toHaveBeenCalled();
	});
});

describe('host.reset', () => {
	const open = (options?: BridgeClientOptions) => {
		const h = harness(options);
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a', doc: DOC });
		h.ready();
		h.hydrate(1, 'a');
		h.post(1, {
			type: 'surface.state',
			patch: { doc: { ...INITIAL_STATE.doc, version: 4, blocks: 1, empty: false } }
		});
		h.take();
		return h;
	};

	it('opens the next document in the same page, as a new session', () => {
		const h = open();
		h.client.open({ docKey: 'b', doc: EDITED });
		expect(h.types()).toEqual(['host.reset']);
		expect(h.sent[0]).toMatchObject({
			epoch: 2,
			msg: { type: 'host.reset', epoch: 2, docKey: 'b', doc: EDITED }
		});
		expect(h.client.current).toEqual({ docKey: 'b', epoch: 2 });
		expect(h.client.ready).toBe(true);
		expect(h.client.hydrated).toBe(false);
	});

	it('clears the state at once and rejects what was waiting on the old document', async () => {
		const h = open();
		const listener = vi.fn();
		h.client.subscribe(listener);
		const waiting = h.client.request({ name: 'export', format: 'json' });
		h.client.open({ docKey: 'b' });
		await expect(waiting).rejects.toMatchObject({ code: 'reset' });
		expect(h.client.getState()).toBe(INITIAL_STATE);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("ignores the old session's state, answers and hydration", () => {
		const onHydrated = vi.fn();
		const h = open({ onHydrated });
		onHydrated.mockClear();
		h.client.open({ docKey: 'b' });
		h.client.command({ name: 'undo' });
		h.take();

		// Frames the old document's session had in flight when the reset left.
		h.post(1, { type: 'surface.state', patch: { doc: { ...INITIAL_STATE.doc, version: 9 } } });
		h.hydrate(1, 'a');
		expect(h.client.getState()).toBe(INITIAL_STATE);
		expect(h.client.hydrated).toBe(false);
		expect(onHydrated).not.toHaveBeenCalled();
		expect(h.commands()).toEqual([]);

		h.hydrate(2, 'b');
		expect(onHydrated).toHaveBeenCalledWith(expect.objectContaining({ docKey: 'b', epoch: 2 }));
		expect(h.commands().map((msg) => msg.cmd.name)).toEqual(['undo']);
	});

	it('still delivers the last content of the document just left, under its own name', () => {
		const onDocChange = vi.fn();
		const h = open({ onDocChange });
		h.client.open({ docKey: 'b' });
		h.post(1, { type: 'surface.doc', doc: EDITED });
		expect(onDocChange).toHaveBeenCalledWith(EDITED, { docKey: 'a', epoch: 1 });
		// It is not the new document's content: a crash now must not rebuild `b` from it.
		expect(h.client.getDoc()).toBeNull();
	});

	it('re-sends nothing set for the previous document', () => {
		const h = open();
		h.client.setReadonly(true);
		h.take();
		h.client.open({ docKey: 'b' });
		expect(h.sent[0]?.msg).not.toHaveProperty('readonly', true);
	});
});

describe('crash recovery', () => {
	const open = (options?: BridgeClientOptions) => {
		const h = harness(options);
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a', doc: DOC, placeholder: 'Write…' });
		h.ready();
		h.hydrate(1, 'a');
		h.take();
		return h;
	};

	it('rebuilds the page from the last document the surface posted', () => {
		const onHydrated = vi.fn();
		const h = open({ onHydrated });
		h.post(1, { type: 'surface.doc', doc: EDITED });
		expect(h.client.getDoc()).toEqual(EDITED);
		onHydrated.mockClear();

		h.client.handleCrash();
		expect(h.client.ready).toBe(false);
		expect(h.client.hydrated).toBe(false);
		expect(h.client.getState()).toBe(INITIAL_STATE);
		expect(h.sent).toEqual([]);

		// The reloaded page announces itself: it gets the edited document, not the first one.
		h.ready();
		expect(h.types()).toEqual(['host.init']);
		expect(h.sent[0]).toMatchObject({
			epoch: 2,
			msg: { type: 'host.init', epoch: 2, docKey: 'a', doc: EDITED, placeholder: 'Write…' }
		});
		h.hydrate(2, 'a');
		expect(onHydrated).toHaveBeenCalledWith(
			expect.objectContaining({ docKey: 'a', epoch: 2, recovered: true })
		);
	});

	it('falls back to the document it was given when the surface never posted one', () => {
		const h = open();
		h.client.handleCrash();
		h.ready();
		expect(h.sent[0]?.msg).toMatchObject({ type: 'host.init', doc: DOC });
	});

	it('rejects what was waiting and keeps commands sent while the page is down', async () => {
		const h = open();
		const waiting = h.client.request({ name: 'export', format: 'json' });
		h.take();
		h.client.handleCrash();
		await expect(waiting).rejects.toMatchObject({ code: 'crashed' });

		h.client.command({ name: 'toggleMark', mark: 'bold' });
		expect(h.commands()).toEqual([]);
		h.ready();
		expect(h.commands()).toEqual([]);
		h.hydrate(2, 'a');
		expect(h.commands().map((msg) => msg.cmd.name)).toEqual(['toggleMark']);
	});

	it('keeps the theme, readonly and insets set since the document opened', () => {
		const h = open();
		h.client.setReadonly(true);
		h.client.setInsets({ keyboard: 300 });
		h.client.handleCrash();
		h.take();
		h.ready();
		expect(h.sent[0]?.msg).toMatchObject({
			type: 'host.init',
			readonly: true,
			insets: { keyboard: 300 }
		});
	});

	it('takes nothing from the dead page for the rebuilt one', () => {
		const h = open();
		h.client.handleCrash();
		h.ready();
		h.post(1, { type: 'surface.state', patch: { doc: { ...INITIAL_STATE.doc, version: 7 } } });
		h.hydrate(1, 'a');
		expect(h.client.hydrated).toBe(false);
		expect(h.client.getState()).toBe(INITIAL_STATE);
	});

	it('recovers only once: the next hydration is an ordinary one', () => {
		const onHydrated = vi.fn();
		const h = open({ onHydrated });
		h.client.handleCrash();
		h.ready();
		h.hydrate(2, 'a');
		h.client.open({ docKey: 'b' });
		h.hydrate(3, 'b');
		expect(onHydrated).toHaveBeenLastCalledWith(
			expect.objectContaining({ docKey: 'b', recovered: false })
		);
	});

	it('Mode B: rebuilds from the CRDT state, and holds peer updates until hydrated', () => {
		const onCrdtUpdate = vi.fn();
		const h = harness({ onCrdtUpdate });
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a', collab: { mode: 'host' } });
		h.ready();

		const early = Uint8Array.from([1, 2, 3]);
		h.client.applyCrdtUpdate(early);
		expect(h.types()).toEqual(['host.init']);
		h.hydrate(1, 'a');
		expect(h.sent.at(-1)?.msg).toEqual({ type: 'crdt.apply', updates: [encodeBase64(early)] });

		const update = Uint8Array.from([9, 8, 7, 255]);
		h.post(1, { type: 'crdt.update', updates: [encodeBase64(update)] });
		expect(onCrdtUpdate).toHaveBeenCalledWith([update], { docKey: 'a', epoch: 1 });

		const state = encodeBase64(Uint8Array.from([4, 5, 6]));
		h.post(1, { type: 'surface.doc', doc: EDITED, state });
		h.client.handleCrash();
		h.take();
		h.ready();
		expect(h.sent[0]?.msg).toMatchObject({
			type: 'host.init',
			collab: { mode: 'host', state }
		});
	});

	it('Mode A: a room restores itself, the page is not rebuilt from a local copy', () => {
		const h = harness();
		h.client.attach(h.inject);
		h.client.open({
			docKey: 'a',
			collab: { mode: 'webview', room: 'a', url: 'wss://room.example' }
		});
		h.ready();
		h.hydrate(1, 'a');
		h.post(1, { type: 'surface.doc', doc: EDITED });
		h.client.handleCrash();
		h.take();
		h.ready();
		expect(h.sent[0]?.msg).not.toHaveProperty('doc');
		expect(h.sent[0]?.msg).toMatchObject({ collab: { mode: 'webview' } });
	});
});

describe('intents', () => {
	const open = (options: BridgeClientOptions) => {
		const h = harness(options);
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a' });
		h.ready();
		h.hydrate(1, 'a');
		h.take();
		return h;
	};

	it("answers a trigger search with the app's items, sync or async", async () => {
		const onTriggerSearch = vi
			.fn()
			.mockReturnValueOnce([{ id: 'u1', label: 'Ada' }])
			.mockReturnValueOnce(Promise.resolve([{ id: 'u2', label: 'Grace' }]));
		const h = open({ onTriggerSearch });
		h.post(1, { type: 'intent.triggerSearch', searchId: 1, trigger: '@', query: 'a' });
		h.post(1, { type: 'intent.triggerSearch', searchId: 2, trigger: '@', query: 'g' });
		await vi.runAllTimersAsync();
		expect(onTriggerSearch).toHaveBeenNthCalledWith(1, '@', 'a', h.client.session);
		expect(h.sent.map((entry) => entry.msg)).toEqual([
			{ type: 'host.triggerResults', searchId: 1, items: [{ id: 'u1', label: 'Ada' }] },
			{ type: 'host.triggerResults', searchId: 2, items: [{ id: 'u2', label: 'Grace' }] }
		]);
	});

	it("answers with no items when the app's search throws or rejects", async () => {
		const onTriggerSearch = vi
			.fn()
			.mockImplementationOnce(() => {
				throw new Error('offline');
			})
			.mockReturnValueOnce(Promise.reject(new Error('offline')));
		const h = open({ onTriggerSearch });
		h.post(1, { type: 'intent.triggerSearch', searchId: 1, trigger: '@', query: 'a' });
		h.post(1, { type: 'intent.triggerSearch', searchId: 2, trigger: '@', query: 'b' });
		await vi.runAllTimersAsync();
		expect(h.sent.map((entry) => entry.msg)).toEqual([
			{ type: 'host.triggerResults', searchId: 1, items: [] },
			{ type: 'host.triggerResults', searchId: 2, items: [] }
		]);
	});

	it('a search answered after its document was left is not sent', async () => {
		let resolve!: (items: { id: string; label: string }[]) => void;
		const onTriggerSearch = vi.fn(
			() => new Promise<{ id: string; label: string }[]>((r) => (resolve = r))
		);
		const h = open({ onTriggerSearch });
		h.post(1, { type: 'intent.triggerSearch', searchId: 1, trigger: '@', query: 'a' });
		h.client.open({ docKey: 'b' });
		h.take();
		resolve([{ id: 'u1', label: 'Ada' }]);
		await vi.runAllTimersAsync();
		expect(h.sent).toEqual([]);
	});

	it('forwards links, pages, tokens, refusals and errors', () => {
		const events = {
			onOpenLink: vi.fn(),
			onOpenPage: vi.fn(),
			onTokenRequest: vi.fn(),
			onReseed: vi.fn(),
			onRefused: vi.fn(),
			onError: vi.fn()
		};
		const h = open(events);
		h.post(
			1,
			{ type: 'intent.openLink', href: 'https://example.com' },
			{ type: 'intent.openPage', blockId: 'p1', data: { pageId: 'x' } },
			{ type: 'intent.token' },
			{ type: 'intent.reseed' },
			{ type: 'intent.refused', code: 4403, reason: 'forbidden' }
		);
		// An error is the page's, not a session's: it is reported whatever session it names.
		h.post(0, { type: 'surface.error', message: 'boom', stack: 'at x' });
		expect(events.onOpenLink).toHaveBeenCalledWith('https://example.com', h.client.session);
		expect(events.onOpenPage).toHaveBeenCalledWith('p1', { pageId: 'x' }, h.client.session);
		expect(events.onTokenRequest).toHaveBeenCalledTimes(1);
		expect(events.onReseed).toHaveBeenCalledTimes(1);
		expect(events.onRefused).toHaveBeenCalledWith(
			{ code: 4403, reason: 'forbidden' },
			h.client.session
		);
		expect(events.onError).toHaveBeenCalledWith({ message: 'boom', stack: 'at x' });
	});

	it('focus asks the WebView for the native focus, then the editor for the caret', () => {
		const h = harness();
		const order: string[] = [];
		h.client.attach(
			(script) => {
				order.push('inject');
				h.inject(script);
			},
			() => order.push('requestFocus')
		);
		h.client.open({ docKey: 'a' });
		h.ready();
		h.hydrate(1, 'a');
		order.length = 0;
		h.take();
		h.client.focus();
		expect(order).toEqual(['requestFocus', 'inject']);
		expect(h.commands().map((msg) => msg.cmd)).toEqual([{ name: 'focus' }]);
	});

	it('delivers intent.dnd events to both onDndEvent and subscribeDnd listeners', () => {
		const onDndEvent = vi.fn();
		const subscribed = vi.fn();
		const h = open({ onDndEvent });
		const off = h.client.subscribeDnd(subscribed);
		h.post(
			1,
			{ type: 'intent.dnd', phase: 'pickup', blockIds: ['b1'] },
			{
				type: 'intent.dnd',
				phase: 'drop',
				blockIds: ['b1'],
				targetBlockId: 'b2',
				placement: 'after'
			}
		);
		expect(onDndEvent).toHaveBeenNthCalledWith(
			1,
			{ phase: 'pickup', blockIds: ['b1'] },
			h.client.session
		);
		expect(onDndEvent).toHaveBeenNthCalledWith(
			2,
			{
				phase: 'drop',
				blockIds: ['b1'],
				targetBlockId: 'b2',
				placement: 'after'
			},
			h.client.session
		);
		expect(subscribed).toHaveBeenCalledTimes(2);
		off();
		h.post(1, { type: 'intent.dnd', phase: 'select', blockIds: ['b1'] });
		expect(subscribed).toHaveBeenCalledTimes(2);
		expect(onDndEvent).toHaveBeenCalledTimes(3);
	});

	it('sends host.flush with reqId on flushDoc(), resolves with the latest doc, and rejects on crash', async () => {
		const onOpenLink = vi.fn();
		const onCrdtUpdate = vi.fn();
		const onDocChange = vi.fn();
		const h = open({ onOpenLink, onCrdtUpdate, onDocChange });
		const flushed = h.client.flushDoc();
		const flushMsg = h.sent.at(-1)?.msg;
		expect(flushMsg).toMatchObject({ type: 'host.flush', reqId: expect.any(Number) });
		const reqId = (flushMsg as { reqId: number }).reqId;
		const nextDoc = { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Saved!' }] }] };
		h.post(
			1,
			{ type: 'surface.doc', doc: nextDoc },
			{ type: 'surface.ack', reqId, ok: true, result: nextDoc, revision: 2 }
		);
		expect(await flushed).toEqual(nextDoc);
		expect(onDocChange).toHaveBeenCalledWith(nextDoc, { docKey: 'a', epoch: 1 });

		const crashFlush = h.client.flushDoc();
		h.client.handleCrash();
		await expect(crashFlush).rejects.toMatchObject({
			code: 'crashed',
			ref: { docKey: 'a', epoch: 1 }
		});
		await expect(h.client.flushDoc()).rejects.toMatchObject({ code: 'unavailable' });
		expect(h.client.getDoc()).toEqual(nextDoc);

		// Rehydrate to verify security guards on openLink & crdt.update.
		h.ready();
		h.hydrate(2, 'a');
		h.post(
			2,
			{ type: 'intent.openLink', href: 'javascript:alert(1)' },
			{ type: 'intent.openLink', href: 'file:///etc/passwd' },
			{ type: 'intent.openLink', href: 'https://edytor.dev/docs' },
			{ type: 'intent.openLink', href: 'mailto:hello@edytor.dev' },
			{ type: 'crdt.update', updates: ['!!!invalid-base64!!!'] }
		);
		expect(onOpenLink.mock.calls).toEqual([
			['https://edytor.dev/docs', h.client.session],
			['mailto:hello@edytor.dev', h.client.session]
		]);
		expect(onCrdtUpdate).not.toHaveBeenCalled();
	});
});

describe('strict delivery', () => {
	it.each(['reset', 'timeout', 'crashed'] as const)(
		'rejects stale flushDoc on %s',
		async (code) => {
			const h = harness({ timeoutMs: 100 });
			h.client.attach(h.inject);
			h.client.open({ docKey: 'a', doc: DOC });
			h.ready();
			h.hydrate(1, 'a');
			const waiting = h.client.flushDoc();
			if (code === 'reset') h.client.open({ docKey: 'b' });
			else if (code === 'timeout') vi.advanceTimersByTime(101);
			else h.client.handleCrash();
			await expect(waiting).rejects.toMatchObject({ code });
		}
	);
});

it('waits for the exact flush receipt before detaching, including the outgoing snapshot', async () => {
	const save = vi.fn();
	const h = harness({ onDocChange: save });
	h.client.attach(h.inject);
	h.client.open({ docKey: 'a', doc: DOC });
	h.ready();
	h.hydrate(1, 'a');
	const scope = h.client.session!;
	const closing = h.client.flushAndDetach();
	const msg = h.sent.at(-1)!.msg;
	if (msg.type !== 'host.flush') throw Error();
	const ack = {
		type: 'surface.ack',
		ok: true,
		reqId: msg.reqId!,
		result: EDITED,
		revision: 7
	} as const;
	h.post(0, ack);
	expect(scope.signal.aborted).toBe(false);
	h.post(1, { type: 'surface.doc', doc: EDITED }, ack);
	await vi.advanceTimersByTimeAsync(0);
	const close = h.sent.at(-1)!.msg;
	if (close.type !== 'host.close') throw Error('Missing close');
	expect(scope.signal.aborted).toBe(false);
	h.post(1, { type: 'surface.ack', ok: true, reqId: close.reqId! });
	await expect(closing).resolves.toEqual({
		status: 'fresh',
		doc: EDITED,
		epoch: 1,
		docKey: 'a',
		revision: 7,
		barrier: 'bridge'
	});
	expect(save).toHaveBeenCalledWith(EDITED, { docKey: 'a', epoch: 1 });
	expect(scope.signal.aborted).toBe(true);
	expect(h.client.ready).toBe(false);
	expect(vi.getTimerCount()).toBe(0);
});

it('does not send a departing snapshot to the next handler or accept a receipt with another docKey', async () => {
	const a = vi.fn(),
		b = vi.fn();
	const h = harness({ onDocChange: a });
	h.client.attach(h.inject);
	h.client.open({ docKey: 'a' });
	h.ready();
	h.hydrate(1, 'a');
	const scope = h.client.session!;
	h.client.open({ docKey: 'b' });
	h.client.setEvents({ onDocChange: b });
	h.hydrate(2, 'b');
	h.post(1, { type: 'surface.doc', doc: EDITED });
	expect(a).toHaveBeenCalledWith(EDITED, { epoch: 1, docKey: 'a' });
	expect(b).not.toHaveBeenCalled();
	expect(scope.signal.aborted).toBe(true);
	const waiting = h.client.flush();
	h.client.handleMessage(
		envelope([{ type: 'surface.ack', ok: true, reqId: 1, result: DOC, revision: 1 }], 2, 'a')
	);
	h.client.handleCrash();
	await expect(waiting).rejects.toMatchObject({ code: 'crashed', ref: { docKey: 'b', epoch: 2 } });
});

it('reports a failed injection immediately and clears the pending timer', async () => {
	const h = harness();
	h.client.attach(h.inject);
	h.client.open({ docKey: 'a', doc: DOC });
	h.ready();
	h.hydrate(1, 'a');
	h.client.attach(() => {
		throw Error('page gone');
	});
	await expect(h.client.prepareToClose()).rejects.toMatchObject({ code: 'unavailable' });
	expect(vi.getTimerCount()).toBe(0);
});

it('publishes the locked room from open and after a crash, including before hydration', () => {
	const h = harness();
	h.client.attach(h.inject);
	h.client.open({
		docKey: 'a',
		collab: {
			mode: 'webview',
			room: 'x',
			url: 'wss://room.test',
			initialAccess: 'write',
			storageNamespace: 'me'
		}
	});
	const locked = {
		doc: { readonly: true },
		collab: {
			mode: 'webview',
			access: 'read',
			accessConfirmed: 'pending',
			saved: false,
			roomSynced: false,
			localReady: false
		},
		documentData: { access: 'pending' }
	};
	expect(h.client.getState()).toMatchObject(locked);
	h.ready();
	h.hydrate(1, 'a');
	h.post(1, {
		type: 'surface.state',
		patch: {
			doc: { ...INITIAL_STATE.doc, readonly: false },
			collab: { ...INITIAL_STATE.collab, mode: 'webview' }
		}
	});
	h.client.handleCrash();
	expect(h.client.getState()).toMatchObject(locked);
});

it('reloads a replacement surface under a fresh epoch and aborts old intents', async () => {
	const h = harness();
	h.client.attach(h.inject);
	h.client.open({ docKey: 'a', doc: DOC });
	h.ready();
	h.hydrate(1, 'a');
	const signal = h.client.session!.signal;
	const pending = h.client.flush();
	h.ready();
	expect(signal.aborted).toBe(true);
	expect(h.client.current?.epoch).toBe(2);
	await expect(pending).rejects.toMatchObject({ code: 'crashed', ref: { docKey: 'a', epoch: 1 } });
	h.post(1, { type: 'surface.doc', doc: EDITED });
	expect(h.client.getDoc()).toEqual(DOC);
});

it('accepts a pending refresh across presence updates but never overwrites newer credentials', async () => {
	let complete!: (value: { url: string; token: string }) => void;
	const h = harness({
		onTokenRequest: () =>
			new Promise((resolve) => {
				complete = resolve;
			})
	});
	h.client.attach(h.inject);
	h.client.open({ docKey: 'a', collab: { mode: 'webview', room: 'x', url: 'wss://room.test' } });
	h.ready();
	h.hydrate(1, 'a');
	h.post(1, { type: 'intent.token' });
	h.client.setUser({ name: 'Anna', color: '#abcdef' });
	const ticket = { url: 'wss://fresh.test', token: 'fresh' };
	complete(ticket);
	await vi.advanceTimersByTimeAsync(0);
	expect(h.sent.at(-1)?.msg).toEqual({ type: 'collab.setCredentials', credentials: ticket });
	h.post(1, { type: 'intent.token' });
	h.client.setCredentials(ticket);
	complete({ url: 'wss://old.test', token: 'too-late' });
	await vi.advanceTimersByTimeAsync(0);
	expect(h.sent.at(-1)?.msg).toEqual({ type: 'collab.setCredentials', credentials: ticket });
});

it('restores an unpersisted CRDT snapshot on crash and never replays it on a server reseed', () => {
	const h = harness();
	h.client.attach(h.inject);
	h.client.open({
		docKey: 'a',
		collab: { mode: 'webview', room: 'x', url: 'wss://room.test', offline: false }
	});
	h.ready();
	h.hydrate(1, 'a');
	const state = encodeBase64(Uint8Array.from([1, 2, 3]));
	h.post(1, { type: 'surface.doc', doc: EDITED, state });
	h.client.handleCrash();
	h.ready();
	expect(h.sent.at(-1)?.msg).toMatchObject({ type: 'host.init', recoveryState: state });
	expect(h.sent.at(-1)?.msg).not.toHaveProperty('doc');
	h.hydrate(2, 'a');
	h.post(2, { type: 'intent.reseed', reopen: true });
	expect(h.sent.at(-1)?.msg).toMatchObject({ type: 'host.reset', epoch: 3 });
	expect(h.sent.at(-1)?.msg).not.toHaveProperty('recoveryState');
});

it('offline-only Mode A never reports ready in the gap before the first state frame', () => {
	const reads: { readonly: boolean; ready: boolean }[] = [];
	const h = harness({
		onHydrated: () => {
			const state = h.client.getState();
			reads.push({ readonly: state.doc.readonly, ready: state.collab.localReady });
		}
	});
	h.client.attach(h.inject);
	h.ready();
	for (const [i, key] of ['a', 'b', 'a'].entries()) {
		h.client.open({
			docKey: key,
			collab: { mode: 'webview', room: 'room', storageNamespace: key }
		});
		h.hydrate(i + 1, key);
		h.post(i + 1, {
			type: 'surface.state',
			patch: {
				doc: { ...INITIAL_STATE.doc, readonly: false },
				collab: { ...INITIAL_STATE.collab, mode: 'webview', localReady: true }
			}
		});
	}
	expect(reads).toEqual(Array(3).fill({ readonly: true, ready: false }));
});

it('rejects bridge snapshots while the session is still reading the local document', async () => {
	const h = harness();
	h.client.attach(h.inject);
	h.ready();
	h.client.open({
		docKey: 'a',
		doc: DOC,
		collab: { mode: 'webview', storageNamespace: 'acct', room: 'notes' }
	});
	h.hydrate(1, 'a');
	const p = h.client.flush();
	const sent = h.sent.at(-1)?.msg;
	if (sent?.type === 'host.flush')
		h.post(1, {
			type: 'surface.ack',
			ok: true,
			reqId: sent.reqId!,
			result: { children: [] },
			revision: 0
		});
	await expect(p).rejects.toMatchObject({ code: 'unavailable', ref: { docKey: 'a', epoch: 1 } });
});

describe('rc2 audit regressions', () => {
	it('flush retains doc and crdt state from surface.ack without duplicate surface.doc and preserves departing delivery', async () => {
		const aSave = vi.fn();
		const bSave = vi.fn();
		const h = harness({ onDocChange: aSave });
		h.client.attach(h.inject);
		h.client.open({
			docKey: 'a',
			doc: DOC,
			collab: { mode: 'webview', room: 'r', url: 'wss://room.test', offline: false }
		});
		h.ready();
		h.hydrate(1, 'a');
		const p = h.client.flush();
		const sent = h.sent.at(-1)?.msg;
		if (sent?.type !== 'host.flush') throw new Error('expected host.flush');
		const state = encodeBase64(Uint8Array.from([9, 8, 7]));
		h.post(1, {
			type: 'surface.ack',
			ok: true,
			reqId: sent.reqId!,
			result: EDITED,
			retain: true,
			state,
			revision: 3
		});
		const receipt = await p;
		expect(receipt.doc).toEqual(EDITED);
		expect(h.client.getDoc()).toEqual(EDITED);
		expect(aSave).toHaveBeenCalledTimes(1);
		expect(aSave).toHaveBeenCalledWith(EDITED, { docKey: 'a', epoch: 1 });
		// Crash recovery uses the CRDT binary state retained from the ack.
		h.client.handleCrash();
		h.ready();
		expect(h.sent.at(-1)?.msg).toMatchObject({ type: 'host.init', recoveryState: state });
		h.hydrate(2, 'a');

		// Departing epoch ack with retain: true still delivers to the departing handler only.
		h.client.open({ docKey: 'b', doc: DOC });
		h.client.setEvents({ onDocChange: bSave });
		h.hydrate(3, 'b');
		const depDoc = { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Departing' }] }] };
		h.post(2, {
			type: 'surface.ack',
			ok: true,
			reqId: 99,
			result: depDoc,
			retain: true,
			revision: 4
		});
		expect(aSave).toHaveBeenLastCalledWith(depDoc, { docKey: 'a', epoch: 2 });
		expect(bSave).not.toHaveBeenCalled();

		// Without retain: true (e.g. retainDoc: false), surface.ack does not call onDocChange.
		const noRetainSave = vi.fn();
		const h2 = harness({ onDocChange: noRetainSave });
		h2.client.attach(h2.inject);
		h2.client.open({ docKey: 'x', doc: DOC, retainDoc: false });
		h2.ready();
		h2.hydrate(1, 'x');
		const p2 = h2.client.flush();
		const sent2 = h2.sent.at(-1)?.msg;
		if (sent2?.type !== 'host.flush') throw new Error('expected host.flush');
		h2.post(1, {
			type: 'surface.ack',
			ok: true,
			reqId: sent2.reqId!,
			result: EDITED,
			revision: 1
		});
		expect((await p2).doc).toEqual(EDITED);
		expect(noRetainSave).not.toHaveBeenCalled();
	});

	it('intent.reseed with reopen keeps durable insets and never bakes transient chrome overlap into wanted', () => {
		const h = harness();
		h.client.attach(h.inject);
		h.client.open({
			docKey: 'a',
			insets: { top: 10, bottom: 20 },
			collab: { mode: 'webview', room: 'r', url: 'wss://room.test', reseed: 'preserve' }
		});
		h.ready();
		h.hydrate(1, 'a');
		h.client.setChromeInset(320);
		h.take();
		h.post(1, { type: 'intent.reseed', reopen: true });
		const reset = h.sent.find((e) => e.msg.type === 'host.reset')?.msg;
		expect(reset).toBeDefined();
		if (reset?.type === 'host.reset') {
			expect(reset.insets).toEqual({ top: 10, bottom: 20, keyboard: 320 });
		}
		// Closing the keyboard after reseed must restore keyboard=0 (not baked 320).
		h.hydrate(2, 'a');
		h.take();
		h.client.setChromeInset(0);
		expect(h.sent.at(-1)?.msg).toEqual({
			type: 'host.insets',
			insets: { top: 10, bottom: 20, keyboard: 0 }
		});
	});

	it('command timeout aborts linked native intent signal immediately and sends host.cancel', async () => {
		let capturedSignal!: AbortSignal;
		const h = harness({
			timeoutMs: 100,
			onEditBlock: (_edit, session) => {
				capturedSignal = session.signal;
				return new Promise(() => {});
			}
		});
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a', doc: DOC });
		h.ready();
		h.hydrate(1, 'a');
		const exec = h.client.execute({ name: 'block.edit', blockId: 'p1' });
		const cmdMsg = h.sent.at(-1)?.msg;
		if (cmdMsg?.type !== 'host.cmd') throw new Error('expected host.cmd');
		const reqId = cmdMsg.reqId!;
		h.post(1, {
			type: 'intent.native',
			id: 1,
			reqId,
			action: {
				kind: 'edit',
				edit: { blockId: 'p1', kind: 'equation', inserting: false, data: { tex: 'a' } }
			}
		});
		expect(capturedSignal.aborted).toBe(false);
		h.take();
		vi.advanceTimersByTime(101);
		await expect(exec).rejects.toMatchObject({ code: 'timeout' });
		expect(capturedSignal.aborted).toBe(true);
		expect(h.sent.some((e) => e.msg.type === 'host.cancel' && e.msg.reqId === reqId)).toBe(true);
	});

	it('a throwing onDocChange listener never causes flush() to time out', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const h = harness({
				timeoutMs: 100,
				onDocChange: () => {
					throw new Error('observer boom');
				}
			});
			h.client.attach(h.inject);
			h.client.open({ docKey: 'a', doc: DOC });
			h.ready();
			h.hydrate(1, 'a');
			const p = h.client.flush();
			const sent = h.sent.at(-1)?.msg;
			if (sent?.type !== 'host.flush') throw new Error('expected host.flush');
			h.post(1, {
				type: 'surface.ack',
				ok: true,
				reqId: sent.reqId!,
				result: EDITED,
				retain: true,
				revision: 2
			});
			const receipt = await p;
			expect(receipt.doc).toEqual(EDITED);
			expect(h.client.getDoc()).toEqual(EDITED);
		} finally {
			errSpy.mockRestore();
		}
	});

	it('rejects a delayed intent.native arriving after its command timed out without starting the store write', async () => {
		const send = vi.fn();
		const h = harness({
			timeoutMs: 50,
			commentsStore: {
				list: async () => ({ seq: 0, threads: [] }),
				send
			}
		});
		h.client.attach(h.inject);
		h.client.open({ docKey: 'a', doc: DOC });
		h.ready();
		h.hydrate(1, 'a');
		const exec = h.client.execute({ name: 'comments.remove', threadId: 't1' });
		const cmdMsg = h.sent.at(-1)?.msg;
		if (cmdMsg?.type !== 'host.cmd') throw new Error('expected host.cmd');
		const reqId = cmdMsg.reqId!;
		vi.advanceTimersByTime(51);
		await expect(exec).rejects.toMatchObject({ code: 'timeout' });
		h.take();
		// Buffered intent.native arrives AFTER timeout
		h.post(1, {
			type: 'intent.native',
			id: 7,
			reqId,
			action: { kind: 'comments.send', request: { op: 'delete', thread: 't1' } }
		});
		expect(send).not.toHaveBeenCalled();
		expect(h.sent.at(-1)?.msg).toEqual({ type: 'host.result', id: 7, error: 'Cancelled' });
	});
});
