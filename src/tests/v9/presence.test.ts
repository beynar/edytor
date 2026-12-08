// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import {
	Awareness,
	applyAwarenessUpdate,
	encodeAwarenessUpdate,
	removeAwarenessStates
} from '../../lib/crdt/protocols/awareness.js';
import {
	caret,
	createEditor,
	insertText,
	rangeSelection,
	splitBlock
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { createPresence, type RemotePeer } from '../../lib/crdt/v9/sync.js';
import CollaborativeEdytor from '../../lib/svelte/CollaborativeEdytor.svelte';
import { createView } from '../../lib/view/view.js';
import { mountRemoteCarets } from '../../lib/view/remoteCarets.js';

const syncAwareness = (from: Awareness, to: Awareness, clients = [from.clientID]) => {
	const update = encodeAwarenessUpdate(from, clients);
	applyAwarenessUpdate(to, update, 'remote');
};

describe('v9 collaborative presence & remote carets', () => {
	test('syncs remote selection anchors across 2 CRDT peers and tracks concurrent offset shifts', () => {
		const bA = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }] }
		});
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');

		const edA = createEditor({ backend: bA });
		const edB = createEditor({ backend: bB });
		const awA = new Awareness(bA.ydoc);
		const awB = new Awareness(bB.ydoc);

		const pA = createPresence(edA, awA, { name: 'Alice', color: '#3b82f6' });
		const pB = createPresence(edB, awB, { name: 'Bob' });

		// Deterministic fallback color is populated on local awareness when omitted
		const bobState = awB.getLocalState()?.user as { name: string; color: string };
		expect(bobState.name).toBe('Bob');
		expect(bobState.color).toMatch(/^#[0-9a-f]{6}$/i);

		const snapshots: RemotePeer[][] = [];
		const offSub = pB.subscribe((peers) => snapshots.push(peers));

		// Peer A parks caret before "world" (offset 6)
		edA.setSelection(caret('p1', 6));
		syncAwareness(awA, awB);

		expect(pB.peers()).toEqual([
			{
				clientId: awA.clientID,
				name: 'Alice',
				color: '#3b82f6',
				selection: { anchor: { block: 'p1', offset: 6 }, focus: { block: 'p1', offset: 6 } }
			}
		]);
		expect(snapshots.length).toBeGreaterThanOrEqual(1);

		// Peer B concurrently inserts ">>> " at offset 0 — Peer A's anchor re-resolves immediately to offset 10!
		edB.setSelection(caret('p1', 0));
		insertText(edB, '>>> ');
		expect(edB.doc.textOf('p1')).toBe('>>> Hello world');
		expect(pB.peers()[0]?.selection).toEqual({
			anchor: { block: 'p1', offset: 10 },
			focus: { block: 'p1', offset: 10 }
		});

		// Peer A selects "world" (range 6..11 in A's doc before syncing B -> A)
		edA.setSelection(rangeSelection({ block: 'p1', offset: 6 }, { block: 'p1', offset: 11 }));
		syncAwareness(awA, awB);
		expect(pB.peers()[0]?.selection).toEqual({
			anchor: { block: 'p1', offset: 10 },
			focus: { block: 'p1', offset: 15 }
		});

		// Peer B splits after ">>> " (offset 4) — Peer A's selection ("world") tracks into the new split block!
		edB.setSelection(caret('p1', 4));
		splitBlock(edB);
		const [, secondBlock] = edB.doc.order();
		expect(secondBlock).toBeTruthy();
		expect(edB.doc.textOf(secondBlock!)).toBe('Hello world');
		expect(pB.peers()[0]?.selection).toEqual({
			anchor: { block: secondBlock!, offset: 6 },
			focus: { block: secondBlock!, offset: 11 }
		});

		// Clearing Peer A's selection broadcasts null
		edA.setSelection(null);
		syncAwareness(awA, awB);
		expect(pB.peers()[0]?.selection).toBeNull();

		offSub();
		pA.destroy();
		pB.destroy();
		awA.destroy();
		awB.destroy();
		edA.destroy();
		edB.destroy();
		bA.destroy();
		bB.destroy();
	});

	test('mountRemoteCarets renders peer caret, label, color, range rects, and cleans up on leave', () => {
		const bA = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }] }
		});
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');

		const edA = createEditor({ backend: bA });
		const edB = createEditor({ backend: bB });
		const awA = new Awareness(bA.ydoc);
		const awB = new Awareness(bB.ydoc);

		const pA = createPresence(edA, awA, { name: 'Alice', color: '#ef4444' });
		const pB = createPresence(edB, awB, { name: 'Bob' });

		const wrapper = document.createElement('div');
		const hostB = document.createElement('div');
		wrapper.appendChild(hostB);
		document.body.appendChild(wrapper);

		const viewB = createView(edB, hostB);
		const carets = mountRemoteCarets(edB, hostB, viewB.renderer.contentOf, pB);

		const overlay = wrapper.querySelector('[data-edytor-remote-carets]') as HTMLElement | null;
		expect(overlay).toBeTruthy();
		expect(overlay?.getAttribute('aria-hidden')).toBe('true');
		expect(overlay?.style.pointerEvents).toBe('none');

		// Peer A sets caret — Peer B's DOM renders Alice's caret bar and label pill
		edA.setSelection(caret('p1', 6));
		syncAwareness(awA, awB);

		const caretEl = wrapper.querySelector(
			`[data-edytor-remote-caret="${awA.clientID}"]`
		) as HTMLElement | null;
		expect(caretEl).toBeTruthy();
		expect(caretEl?.getAttribute('data-edytor-peer-name')).toBe('Alice');
		expect(caretEl?.style.background).toBeTruthy();
		expect(caretEl?.querySelector('[data-edytor-remote-label]')?.textContent).toBe('Alice');

		// Local block edits (splitBlock) must NOT remove the remote carets overlay
		edB.setSelection(caret('p1', 5));
		splitBlock(edB);
		expect(wrapper.querySelector(`[data-edytor-remote-caret="${awA.clientID}"]`)).toBeTruthy();

		// Expanded range selection renders translucent selection rects when Range.getClientRects returns boxes
		const origGetClientRects = Range.prototype.getClientRects;
		Range.prototype.getClientRects = (() => [
			{ left: 10, top: 20, width: 45, height: 16 }
		]) as unknown as typeof origGetClientRects;
		try {
			edA.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 }));
			syncAwareness(awA, awB);
			const selRects = wrapper.querySelectorAll(`[data-edytor-remote-selection="${awA.clientID}"]`);
			expect(selRects.length).toBe(1);
			expect((selRects[0] as HTMLElement).style.width).toBe('45px');
			expect((selRects[0] as HTMLElement).style.height).toBe('16px');
		} finally {
			Range.prototype.getClientRects = origGetClientRects;
		}

		// Peer A leaves — caret and selection rects disappear immediately from Peer B's DOM
		removeAwarenessStates(awA, [awA.clientID], 'leave');
		syncAwareness(awA, awB, [awA.clientID]);
		expect(pB.peers()).toEqual([]);
		expect(wrapper.querySelector(`[data-edytor-remote-caret="${awA.clientID}"]`)).toBeNull();
		expect(wrapper.querySelector(`[data-edytor-remote-selection="${awA.clientID}"]`)).toBeNull();

		carets.destroy();
		expect(wrapper.querySelector('[data-edytor-remote-carets]')).toBeNull();

		viewB.destroy();
		pA.destroy();
		pB.destroy();
		awA.destroy();
		awB.destroy();
		edA.destroy();
		edB.destroy();
		bA.destroy();
		bB.destroy();
		wrapper.remove();
	});

	test('CollaborativeEdytor wires presence and mounts remote carets overlay cleanly', () => {
		const origWS = globalThis.WebSocket;
		class FakeWebSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			readyState = 0;
			binaryType = 'arraybuffer';
			onopen: (() => void) | null = null;
			onmessage: ((e: MessageEvent) => void) | null = null;
			onerror: ((e: Event) => void) | null = null;
			onclose: ((e: CloseEvent) => void) | null = null;
			send() {}
			close() {
				this.readyState = 3;
			}
		}
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

		const target = document.createElement('div');
		document.body.appendChild(target);
		try {
			const app = mount(CollaborativeEdytor, {
				target,
				props: {
					room: 'test-room',
					url: 'ws://localhost:1234',
					offline: false,
					user: { name: 'Carol', color: '#8b5cf6' },
					initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Collab' }] }] }
				}
			});
			flushSync();

			expect(target.querySelector('[data-edytor]')).toBeTruthy();
			const overlay = target.querySelector('[data-edytor-remote-carets]') as HTMLElement | null;
			expect(overlay).toBeTruthy();
			expect(overlay?.getAttribute('aria-hidden')).toBe('true');

			void unmount(app);
			flushSync();
			expect(target.querySelector('[data-edytor-remote-carets]')).toBeNull();
		} finally {
			globalThis.WebSocket = origWS;
			target.remove();
		}
	});
});
