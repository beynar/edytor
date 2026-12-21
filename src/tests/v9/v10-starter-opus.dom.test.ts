// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { writeAccess, writeReadOnly } from '../../lib/crdt/protocols/auth.js';
import { messageAuth } from '../../lib/crdt/providers/room.js';
import { frame } from '../../lib/crdt/protocols/envelope.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	commentsPlugin,
	createCommentsController,
	createEditor,
	type CommentAuthor,
	type CommentThread,
	type Editor,
	type Plugin
} from '../../lib/core-entry.js';
import { getReviewController } from '../../lib/review/index.js';
import CommentCard from '../../../registry/edytor/chrome/CommentCard.svelte';
import StarterEditor from '../../../registry/edytor/starter/StarterEditor.svelte';

const flush = async () => {
	flushSync();
	await tick();
	flushSync();
};

class StubWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readonly CONNECTING = 0;
	readonly OPEN = 1;
	readonly CLOSING = 2;
	readonly CLOSED = 3;
	readyState = StubWebSocket.CONNECTING;
	binaryType = 'arraybuffer';
	url: string;
	onopen: ((ev: Event) => void) | null = null;
	onmessage: ((ev: MessageEvent) => void) | null = null;
	onerror: ((ev: Event) => void) | null = null;
	onclose: ((ev: CloseEvent) => void) | null = null;
	static last: StubWebSocket;
	constructor(url: string) {
		StubWebSocket.last = this;
		this.url = url;
	}
	send() {}
	close() {
		this.readyState = StubWebSocket.CLOSED;
	}
	addEventListener() {}
	removeEventListener() {}
}

describe('v10 StarterEditor & CommentCard Opus regressions (DOM)', () => {
	const cleanups: Array<() => void> = [];
	const origWebSocket = globalThis.WebSocket;

	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
		globalThis.WebSocket = origWebSocket;
		vi.restoreAllMocks();
	});

	const mountContainer = () => {
		const container = document.createElement('div');
		document.body.appendChild(container);
		cleanups.push(() => container.remove());
		return container;
	};

	test('P0: room mode skips reviewPlugin without explicit user (even with people), warns when review={true}, and enables with explicit user', async () => {
		globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;

		// 1. Room mode without explicit user (even when people is supplied) -> NO reviewPlugin
		const c1 = mountContainer();
		let ed1!: Editor;
		const cap1: Plugin = (ed) => {
			ed1 = ed;
			return {};
		};
		const app1 = mount(StarterEditor, {
			target: c1,
			props: {
				url: 'ws://example.test',
				room: 'doc-no-user',
				offline: false,
				people: [{ id: 'ada', label: 'Ada' }],
				extraPlugins: [cap1]
			}
		});
		cleanups.push(() => void unmount(app1));
		await flush();

		expect(ed1.backend.isCrdt).toBe(true);
		expect(getReviewController(ed1)).toBeUndefined();
		expect(c1.querySelector('[data-edytor-starter-suggesting]')).toBeNull();

		// 2. Room mode with review={true} and no explicit user -> warns and still keeps review off
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const c2 = mountContainer();
		let ed2!: Editor;
		const cap2: Plugin = (ed) => {
			ed2 = ed;
			return {};
		};
		const app2 = mount(StarterEditor, {
			target: c2,
			props: {
				url: 'ws://example.test',
				room: 'doc-review-no-user',
				offline: false,
				review: true,
				extraPlugins: [cap2]
			}
		});
		cleanups.push(() => void unmount(app2));
		await flush();

		expect(getReviewController(ed2)).toBeUndefined();
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('authorize().userId');

		// 3. Room mode with explicit user -> installs reviewPlugin and shows review toolbar
		const c3 = mountContainer();
		let ed3!: Editor;
		const cap3: Plugin = (ed) => {
			ed3 = ed;
			return {};
		};
		const app3 = mount(StarterEditor, {
			target: c3,
			props: {
				url: 'ws://example.test',
				room: 'doc-with-user',
				offline: false,
				user: { id: 'ada', name: 'Ada' },
				extraPlugins: [cap3]
			}
		});
		cleanups.push(() => void unmount(app3));
		await flush();

		expect(getReviewController(ed3)).toBeDefined();
		expect(ed3.readonly).toBe(true);
		expect(c3.querySelector('[data-edytor-starter-suggesting]')).toBeNull();
		const ws = StubWebSocket.last;
		ws.readyState = StubWebSocket.OPEN;
		ws.onopen?.(new Event('open'));
		ws.onmessage?.(
			new MessageEvent('message', {
				data: frame(messageAuth, (e) => writeAccess(e, 'write')).slice().buffer
			})
		);
		await flush();
		expect(ed3.readonly).toBe(false);
		expect(c3.querySelector('[data-edytor-starter-suggesting]')).toBeTruthy();
		ws.onmessage?.(
			new MessageEvent('message', { data: frame(messageAuth, writeReadOnly).slice().buffer })
		);
		await flush();
		expect(ed3.readonly).toBe(true);
		expect(c3.querySelector('[data-edytor-starter-suggesting]')).toBeNull();

		// 4. Room mode with explicit user + review={false} -> disables reviewPlugin
		const c4 = mountContainer();
		let ed4!: Editor;
		const cap4: Plugin = (ed) => {
			ed4 = ed;
			return {};
		};
		const app4 = mount(StarterEditor, {
			target: c4,
			props: {
				url: 'ws://example.test',
				room: 'doc-review-off',
				offline: false,
				user: { id: 'ada', name: 'Ada' },
				review: false,
				extraPlugins: [cap4]
			}
		});
		cleanups.push(() => void unmount(app4));
		await flush();

		expect(getReviewController(ed4)).toBeUndefined();
		expect(c4.querySelector('[data-edytor-starter-suggesting]')).toBeNull();
	});

	test('P2: local <StarterEditor /> defaults to LocalBackend; review={true} opts into CrdtBackend + reviewPlugin', async () => {
		// 1. Default local <StarterEditor /> -> lightweight zero-CRDT LocalBackend, no reviewPlugin
		const c1 = mountContainer();
		let ed1!: Editor;
		const cap1: Plugin = (ed) => {
			ed1 = ed;
			return {};
		};
		const app1 = mount(StarterEditor, {
			target: c1,
			props: { extraPlugins: [cap1] }
		});
		cleanups.push(() => void unmount(app1));
		await flush();

		expect(Boolean(ed1.backend.isCrdt)).toBe(false);
		expect(getReviewController(ed1)).toBeUndefined();
		expect(c1.querySelector('[data-edytor-starter-suggesting]')).toBeNull();

		// 2. Local <StarterEditor review /> -> owns CrdtBackend and mounts reviewPlugin
		const c2 = mountContainer();
		let ed2!: Editor;
		const cap2: Plugin = (ed) => {
			ed2 = ed;
			return {};
		};
		const app2 = mount(StarterEditor, {
			target: c2,
			props: { review: true, extraPlugins: [cap2] }
		});
		cleanups.push(() => void unmount(app2));
		await flush();

		expect(Boolean(ed2.backend.isCrdt)).toBe(true);
		expect(getReviewController(ed2)).toBeDefined();
		expect(c2.querySelector('[data-edytor-starter-suggesting]')).toBeTruthy();

		// 3. Explicit CRDT backend -> auto-enables reviewPlugin unless review={false}
		const crdtBackend = createCrdtBackend();
		cleanups.push(() => crdtBackend.destroy());
		const c3 = mountContainer();
		let ed3!: Editor;
		const cap3: Plugin = (ed) => {
			ed3 = ed;
			return {};
		};
		const app3 = mount(StarterEditor, {
			target: c3,
			props: { backend: crdtBackend, extraPlugins: [cap3] }
		});
		cleanups.push(() => void unmount(app3));
		await flush();

		expect(Boolean(ed3.backend.isCrdt)).toBe(true);
		expect(getReviewController(ed3)).toBeDefined();
		expect(c3.querySelector('[data-edytor-starter-suggesting]')).toBeTruthy();
	});

	test('P2: StarterEditor resolves people labels as display names in CommentCard', async () => {
		const container = mountContainer();
		const thread: CommentThread = {
			id: 't1',
			block: 'p1',
			quote: 'hello',
			createdBy: 'bob',
			createdAt: Date.now(),
			resolved: null,
			rev: 1,
			comments: [
				{
					id: 'c1',
					author: 'bob',
					body: 'Looks good to me',
					createdAt: Date.now()
				}
			]
		};

		const app = mount(StarterEditor, {
			target: container,
			props: {
				initial: {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
				},
				people: [
					{ id: 'ada', label: 'Ada Lovelace' },
					{ id: 'bob', label: 'Bob' }
				],
				user: 'ada',
				comments: { initialThreads: [thread] }
			}
		});
		cleanups.push(() => void unmount(app));
		await flush();

		const authorEl = container.querySelector('[data-edytor-comment-author]');
		const avatarEl = container.querySelector('[data-edytor-comment-avatar]');
		expect(authorEl?.textContent).toBe('Bob');
		expect(avatarEl?.textContent).toBe('B');
	});

	test('P1-3: CommentCard renders legacy 9.6 initialThreads and malformed/empty author names without throwing TypeError', async () => {
		const editor = createEditor({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
			},
			plugins: [commentsPlugin()]
		});
		cleanups.push(() => editor.destroy());

		// 1. Legacy 9.6 stored thread shape passed through initialThreads
		const legacyThread = {
			id: 't-legacy',
			blockId: 'p1',
			quote: 'hello',
			author: { id: 'ada', name: 'Ada', color: '#2563eb' },
			createdAt: Date.now(),
			resolved: false,
			comments: [
				{
					id: 'cm-legacy',
					author: { id: 'ada', name: 'Ada', color: '#2563eb' },
					body: 'Legacy 9.6 comment body',
					createdAt: Date.now()
				}
			]
		};
		const ctrl = createCommentsController(editor, {
			initialThreads: [legacyThread as unknown as CommentThread]
		});
		cleanups.push(() => ctrl.destroy());

		const c1 = mountContainer();
		const card1 = mount(CommentCard, {
			target: c1,
			props: {
				controller: ctrl,
				thread: ctrl.threads()[0]!,
				active: true
			}
		});
		cleanups.push(() => void unmount(card1));
		await flush();

		expect(c1.querySelector('[data-edytor-comment-body]')?.textContent).toBe(
			'Legacy 9.6 comment body'
		);
		expect(c1.querySelector('[data-edytor-comment-avatar]')?.textContent).toBeTruthy();

		// 2. Defensive guard when authorOf returns undefined / empty name directly
		const c2 = mountContainer();
		const malformedThread: CommentThread = {
			id: 't-bad',
			block: 'p1',
			quote: 'world',
			createdBy: 'ghost',
			createdAt: Date.now(),
			resolved: null,
			rev: 1,
			comments: [
				{
					id: 'cm-bad',
					author: 'ghost',
					body: 'Empty name test',
					createdAt: Date.now()
				}
			]
		};
		const fakeCtrl = {
			...ctrl,
			authorOf: () => ({ id: 'ghost', name: undefined }) as unknown as CommentAuthor
		};
		const card2 = mount(CommentCard, {
			target: c2,
			props: {
				controller: fakeCtrl,
				thread: malformedThread,
				active: false
			}
		});
		cleanups.push(() => void unmount(card2));
		await flush();

		expect(c2.querySelector('[data-edytor-comment-avatar]')?.textContent).toBe('?');
		expect(c2.querySelector('[data-edytor-comment-body]')?.textContent).toBe('Empty name test');
	});
});
