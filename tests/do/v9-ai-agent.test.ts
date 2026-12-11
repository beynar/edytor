/// <reference lib="dom" />
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	agentTools,
	createAgentPeer,
	type AgentPeer,
	type AgentToolDefinition
} from '../../src/lib/ai/agent.js';
import type { DocumentRoom as Room } from '../../src/lib/cloudflare/index.js';
import { createEditor } from '../../src/lib/core/editor.js';
import type { BlockSpec, JsonDoc } from '../../src/lib/core/types.js';
import * as bin from '../../src/lib/crdt/bin.js';
import { createCrdtBackend } from '../../src/lib/crdt/v9/backend.js';
import { CLIENT_PREFIX } from '../../src/lib/crdt/attribution/attribution.js';
import type { EngineDoc, EngineNode } from '../../src/lib/crdt/engine-api.js';
import {
	ATTRIBUTION_ROOT,
	CONTENT,
	REGISTRY_KEY,
	SUGGEST_ROOT
} from '../../src/lib/crdt/schema.js';
import {
	applyRoomAccess,
	connectSync,
	type RoomAccess,
	type SyncHandle
} from '../../src/lib/crdt/v9/sync.js';
import { getReviewController, reviewPlugin } from '../../src/lib/review/index.js';
import { E, RawClient, SelfWebSocket, Y, crdt, readFacade } from './client';

declare global {
	namespace Cloudflare {
		interface Env {
			ROOM: DurableObjectNamespace<Room>;
		}
	}
}

const WAIT = { timeout: 15_000, interval: 25 };

const peerWsUrl = (peer: string) => `wss://${peer}.test/rooms`;

const inRoom = <T>(name: string, fn: (r: Room) => T) =>
	runInDurableObject(env.ROOM.getByName(name), (r: Room) => fn(r));

const blockText = (block: BlockSpec | null | undefined): string =>
	(block?.runs ?? []).map((r) => ('text' in r ? r.text : '\uFFFC')).join('');

const cleanups: Array<() => void> = [];
const track = <T extends { destroy(): void }>(item: T): T => {
	cleanups.push(() => item.destroy());
	return item;
};

afterEach(() => {
	while (cleanups.length > 0) {
		try {
			cleanups.pop()!();
		} catch {
			// Best-effort teardown even if a test already destroyed the peer.
		}
	}
});

const openHumanPeer = async (opts: {
	room: string;
	user: string;
	name?: string;
	access?: RoomAccess;
	initial?: JsonDoc;
	withReview?: boolean;
}) => {
	const backend = track(createCrdtBackend(opts.initial ? { initial: opts.initial } : undefined));
	const editor = track(
		createEditor({
			backend,
			plugins: opts.withReview
				? [
						reviewPlugin({
							backend,
							user: { id: opts.user, name: opts.name ?? opts.user, color: '#2563eb' },
							mode: 'edit'
						})
					]
				: []
		})
	);
	let synced = false;
	const sync: SyncHandle = track(
		connectSync(backend, {
			room: opts.room,
			url: peerWsUrl(`${opts.user}-${opts.room}`),
			offline: false,
			WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket,
			params: {
				user: opts.user,
				access: opts.access ?? 'write',
				replica: String(backend.ydoc.clientID)
			},
			onSynced: () => {
				synced = true;
			}
		})
	);
	const offAccess = applyRoomAccess(editor, sync);
	cleanups.push(offAccess);

	await vi.waitFor(() => expect(synced).toBe(true), WAIT);
	if (opts.initial) {
		const expectedFirstId = opts.initial.children[0]?.id;
		await vi.waitFor(async () => {
			const doc = await inRoom(opts.room, (r) => r.read({ schema: 9 }));
			expect(doc.children.length).toBeGreaterThanOrEqual(opts.initial!.children.length);
			if (expectedFirstId) expect(doc.children[0]?.id).toBe(expectedFirstId);
		}, WAIT);
	}

	return {
		backend,
		editor,
		sync,
		review: opts.withReview ? getReviewController(editor)! : null
	};
};

describe('v9.5 AI AgentPeer end-to-end with DocumentRoom (workerd)', () => {
	it("access: 'write' — direct apply(ops, { expect }) + waitForSaved() converges across peers and room, and rejects stale expect", async () => {
		const room = `v9-ai-write-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
		};
		const human = await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`claude-${room}`),
				token: 'write-tok-1',
				actor: { id: 'claude-agent', name: 'Claude', color: '#7c3aed' },
				params: { user: 'claude-agent', access: 'write' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.connected).toBe(true);
			expect(agent.access).toBe('write');
			expect(blockText(agent.readBlock('p1'))).toBe('The quick brown fox');
		}, WAIT);

		// Direct apply with matching optimistic concurrency expect
		const okRes = agent.apply(
			[
				{ op: 'replaceText', blockId: 'p1', offset: 4, length: 5, text: 'agile' },
				{ op: 'formatText', blockId: 'p1', offset: 4, length: 5, marks: { bold: true } },
				{
					op: 'insertBlock',
					index: 1,
					block: { id: 'p2', type: 'paragraph', runs: [{ text: 'Added by AI' }] }
				}
			],
			{ expect: { blockId: 'p1', text: 'The quick brown fox' } }
		);
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			expect(okRes.changed).toContain('p1');
			expect(okRes.changed).toContain('p2');
		}

		await agent.waitForSaved();

		const expectedDoc: JsonDoc = {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'The ' }, { text: 'agile', marks: { bold: true } }, { text: ' brown fox' }]
				},
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Added by AI' }] }
			]
		};

		await vi.waitFor(async () => {
			expect(human.editor.doc.toJSON()).toEqual(expectedDoc);
			const roomDoc = await inRoom(room, (r) => r.read({ schema: 9 }));
			expect(roomDoc).toEqual(expectedDoc);
		}, WAIT);
		expect(agent.read()).toEqual(expectedDoc);

		// Mismatched expect returns stale and writes nothing to the room
		const staleRes = agent.apply(
			[{ op: 'insertText', blockId: 'p1', offset: 0, text: 'SHOULD NOT WRITE ' }],
			{ expect: { blockId: 'p1', text: 'The quick brown fox' } }
		);
		expect(staleRes).toMatchObject({
			ok: false,
			reason: 'stale',
			blockId: 'p1'
		});

		const missingRes = agent.apply(
			[{ op: 'insertText', blockId: 'p1', offset: 0, text: 'NOOP ' }],
			{ expect: { blockId: 'missing-block', text: '' } }
		);
		expect(missingRes).toMatchObject({
			ok: false,
			reason: 'stale',
			blockId: 'missing-block'
		});

		await agent.waitForSaved();
		expect(agent.read()).toEqual(expectedDoc);
		expect(human.editor.doc.toJSON()).toEqual(expectedDoc);
		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(expectedDoc);
	});

	it("access: 'suggest' — streams multi-chunk via: 'ai' proposal (replace, insert, block, format) with 0 room refusals and human accept converges", async () => {
		const room = `v9-ai-suggest-accept-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
		};
		const human = await openHumanPeer({
			room,
			user: 'ada',
			name: 'Ada',
			initial: seed,
			withReview: true
		});
		const review = human.review!;

		const observedAccess: RoomAccess[] = [];
		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`claude-sug-${room}`),
				token: 'suggest-tok-1',
				actor: { id: 'claude-ai', name: 'Claude AI', color: '#7c3aed' },
				params: { user: 'claude-ai', access: 'suggest' },
				initialAccess: 'read',
				onAccess: (a) => observedAccess.push(a),
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.access).toBe('suggest');
			expect(blockText(agent.readBlock('p1'))).toBe('The quick brown fox');
		}, WAIT);
		expect(observedAccess).toContain('suggest');

		// Direct apply must fail closed as readonly under suggest access
		expect(
			agent.apply([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Forbidden ' }])
		).toMatchObject({ ok: false, reason: 'readonly' });

		// Stream chunk 1: text replacement ("quick" -> "swift")
		const c1 = agent.propose(
			[{ op: 'replaceText', blockId: 'p1', offset: 4, length: 5, text: 'swift' }],
			{ label: 'AI rewrite' }
		);
		expect(c1.ok).toBe(true);
		if (!c1.ok) throw new Error('expected chunk 1 to succeed');
		const suggestionId = c1.suggestionId;

		// Stream chunk 2: append text to end of p1 reusing suggestionId
		const p1LenAfterC1 = blockText(agent.readBlock('p1')).length;
		const c2 = agent.propose(
			[{ op: 'insertText', blockId: 'p1', offset: p1LenAfterC1, text: ' leaps' }],
			{ suggestionId }
		);
		expect(c2).toMatchObject({ ok: true, suggestionId });

		// Stream chunk 3: insert a new block reusing suggestionId
		const c3 = agent.propose(
			[
				{
					op: 'insertBlock',
					index: 1,
					block: { id: 'p2', type: 'paragraph', runs: [{ text: 'AI follow-up' }] }
				}
			],
			{ suggestionId }
		);
		expect(c3).toMatchObject({ ok: true, suggestionId });

		// Stream chunk 4: format suggestion ("The" -> bold) reusing suggestionId
		const c4 = agent.propose(
			[{ op: 'formatText', blockId: 'p1', offset: 0, length: 3, marks: { bold: true } }],
			{ suggestionId }
		);
		expect(c4).toMatchObject({ ok: true, suggestionId });

		await agent.waitForSaved();

		// Verify 0 room refusals for the AI agent and 0 suggest-only/permission refusals
		const refusals = await inRoom(room, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason !== 'relayed' ||
					(x.detail as { user?: string } | undefined)?.user === 'claude-ai'
			)
		);
		expect(refusals).toEqual([]);

		// Human reviewer sees pending suggestion with via: 'ai', label: 'AI rewrite', and all change kinds
		await vi.waitFor(() => {
			const item = review.list().find((it) => it.id === suggestionId);
			expect(item).toBeDefined();
			expect(item?.via).toBe('ai');
			expect(item?.label).toBe('AI rewrite');
			expect(item?.author?.id).toBe('claude-ai');
			const kinds = review
				.changes()
				.filter((ch) => ch.suggestion === suggestionId)
				.map((ch) => ch.kind);
			expect(kinds).toContain('insert');
			expect(kinds).toContain('delete');
			expect(kinds).toContain('block');
			expect(kinds).toContain('format');
		}, WAIT);

		// Base document is still untouched while suggestion is pending
		expect(review.baseJSON()).toEqual(seed);
		expect(agent.listSuggestions().some((r) => r.id === suggestionId && r.via === 'ai')).toBe(true);
		expect(agent.pendingChanges().length).toBeGreaterThan(0);

		// Human accepts the AI suggestion; both peers and room converge on the accepted doc
		expect(review.accept(suggestionId)).toBe(true);

		const acceptedDoc: JsonDoc = {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'The', marks: { bold: true } }, { text: ' swift brown fox leaps' }]
				},
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'AI follow-up' }] }
			]
		};

		await vi.waitFor(async () => {
			expect(review.list()).toHaveLength(0);
			expect(human.editor.doc.toJSON()).toEqual(acceptedDoc);
			expect(agent.read()).toEqual(acceptedDoc);
			expect(agent.pendingChanges()).toHaveLength(0);
			expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(acceptedDoc);
		}, WAIT);
	});

	it("access: 'suggest' — human reject of streamed via: 'ai' proposal restores original document across peers and room", async () => {
		const room = `v9-ai-suggest-reject-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Original draft text' }] }]
		};
		const human = await openHumanPeer({
			room,
			user: 'ada',
			name: 'Ada',
			initial: seed,
			withReview: true
		});
		const review = human.review!;

		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`claude-rej-${room}`),
				token: 'suggest-tok-2',
				actor: { id: 'claude-ai', name: 'Claude AI', color: '#7c3aed' },
				params: { user: 'claude-ai', access: 'suggest' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.access).toBe('suggest');
			expect(blockText(agent.readBlock('p1'))).toBe('Original draft text');
		}, WAIT);

		const c1 = agent.propose(
			[{ op: 'replaceText', blockId: 'p1', offset: 9, length: 5, text: 'polished' }],
			{ label: 'AI rewrite' }
		);
		expect(c1.ok).toBe(true);
		if (!c1.ok) throw new Error('expected chunk 1 to succeed');
		const suggestionId = c1.suggestionId;

		const c2 = agent.propose(
			[
				{
					op: 'insertBlock',
					index: 1,
					block: { id: 'p2', type: 'paragraph', runs: [{ text: 'Extra paragraph' }] }
				},
				{ op: 'formatText', blockId: 'p1', offset: 0, length: 8, marks: { italic: true } }
			],
			{ suggestionId }
		);
		expect(c2).toMatchObject({ ok: true, suggestionId });

		await agent.waitForSaved();
		const refusals = await inRoom(room, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason !== 'relayed' ||
					(x.detail as { user?: string } | undefined)?.user === 'claude-ai'
			)
		);
		expect(refusals).toEqual([]);

		await vi.waitFor(() => {
			const item = review.list().find((it) => it.id === suggestionId);
			expect(item?.via).toBe('ai');
			expect(item?.label).toBe('AI rewrite');
		}, WAIT);
		expect(review.baseJSON()).toEqual(seed);

		// Human rejects the AI suggestion; both peers and room converge back to original doc
		expect(review.reject(suggestionId)).toBe(true);

		await vi.waitFor(async () => {
			expect(review.list()).toHaveLength(0);
			expect(human.editor.doc.toJSON()).toEqual(seed);
			expect(agent.read()).toEqual(seed);
			expect(agent.pendingChanges()).toHaveLength(0);
			expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(seed);
		}, WAIT);
	});

	it("access: 'read' and 'comment' — both apply() and propose() return readonly while receiving live updates", async () => {
		const room = `v9-ai-readonly-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared spec' }] }]
		};
		const human = await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		const readUpdates = vi.fn();
		const reader = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`reader-${room}`),
				token: 'read-tok',
				actor: { id: 'ai-reader', name: 'AI Reader' },
				params: { user: 'ai-reader', access: 'read' },
				onUpdate: readUpdates,
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);
		const commenter = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`commenter-${room}`),
				token: 'comment-tok',
				actor: { id: 'ai-commenter', name: 'AI Commenter' },
				params: { user: 'ai-commenter', access: 'comment' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await Promise.all([reader.ready, commenter.ready]);
		await vi.waitFor(() => {
			expect(reader.access).toBe('read');
			expect(commenter.access).toBe('comment');
			expect(blockText(reader.readBlock('p1'))).toBe('Shared spec');
			expect(blockText(commenter.readBlock('p1'))).toBe('Shared spec');
		}, WAIT);

		for (const peer of [reader, commenter]) {
			expect(
				peer.apply([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Nope ' }])
			).toMatchObject({ ok: false, reason: 'readonly' });
			expect(
				peer.propose([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Nope ' }])
			).toMatchObject({ ok: false, reason: 'readonly' });
		}

		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(seed);
		const refusals = await inRoom(room, (r) =>
			r.refusals.filter(
				(x) =>
					x.reason !== 'relayed' ||
					['ai-reader', 'ai-commenter'].includes(
						(x.detail as { user?: string } | undefined)?.user ?? ''
					)
			)
		);
		expect(refusals).toEqual([]);

		// Human edit still streams live to both read and comment agents
		const updatesBefore = readUpdates.mock.calls.length;
		human.editor.transact((tx) => tx.splice('p1', 11, 0, ' v2'));

		await vi.waitFor(() => {
			expect(blockText(reader.readBlock('p1'))).toBe('Shared spec v2');
			expect(blockText(commenter.readBlock('p1'))).toBe('Shared spec v2');
			expect(readUpdates.mock.calls.length).toBeGreaterThan(updatesBefore);
		}, WAIT);
	});

	it('4410 room re-seed (cutDocument / reseed()) — fires onReseed, swaps YDoc, reconnects, and subsequent propose() & apply() succeed', async () => {
		const room = `v9-ai-reseed-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Before reseed' }] }]
		};
		await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		let reseedCount = 0;
		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`reseed-agent-${room}`),
				token: 'reseed-tok',
				actor: { id: 'ai-reseed', name: 'AI Reseed' },
				params: { user: 'ai-reseed', access: 'write' },
				onReseed: () => {
					reseedCount++;
				},
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.connected).toBe(true);
			expect(blockText(agent.readBlock('p1'))).toBe('Before reseed');
		}, WAIT);

		// Write once before re-seed and wait for persistence so the room has clean state
		expect(agent.apply([{ op: 'insertText', blockId: 'p1', offset: 13, text: '!' }])).toMatchObject(
			{ ok: true }
		);
		await agent.waitForSaved();
		await vi.waitFor(async () => {
			expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual({
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Before reseed!' }] }]
			});
		}, WAIT);

		const oldYdoc = agent.ydoc;

		// Trigger room re-seed (cutDocument) -> room cuts epoch 1 and closes sockets with 4410
		const epoch = await inRoom(room, (r) => r.reseed());
		expect(epoch).toBe(1);

		await vi.waitFor(() => {
			expect(reseedCount).toBe(1);
			expect(agent.ydoc).not.toBe(oldYdoc);
			expect(agent.connected).toBe(true);
			expect(agent.read()).toEqual({
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Before reseed!' }] }]
			});
		}, WAIT);

		// Subsequent propose() succeeds on the fresh epoch and syncs to the room
		const prop = agent.propose(
			[{ op: 'insertText', blockId: 'p1', offset: 14, text: ' (suggested)' }],
			{ label: 'Post-reseed proposal' }
		);
		expect(prop.ok).toBe(true);
		if (!prop.ok) throw new Error('expected post-reseed propose to succeed');
		await agent.waitForSaved();
		expect(
			agent.listSuggestions().some((s) => s.via === 'ai' && s.label === 'Post-reseed proposal')
		).toBe(true);
		await vi.waitFor(async () => {
			const hasRec = await inRoom(room, (r) =>
				Boolean(r.doc?.get(SUGGEST_ROOT).getAttr(prop.suggestionId))
			);
			expect(hasRec).toBe(true);
		}, WAIT);

		// Subsequent direct apply() succeeds on the fresh epoch and converges in the room
		const applied = agent.apply([
			{
				op: 'insertBlock',
				index: 1,
				block: { id: 'p2', type: 'paragraph', runs: [{ text: 'After reseed' }] }
			}
		]);
		expect(applied.ok).toBe(true);
		await agent.waitForSaved();

		await vi.waitFor(async () => {
			const doc = await inRoom(room, (r) => r.read({ schema: 9 }));
			expect(doc.children.map((b) => b.id)).toEqual(['p1', 'p2']);
			expect(blockText(doc.children[1])).toBe('After reseed');
		}, WAIT);
	});

	it('4401 token expiry refresh — async token getter refreshes on expired handshake and live 4401 close, reconnecting cleanly', async () => {
		const room = `v9-ai-expiry-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }]
		};
		await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		const dialedTokens: string[] = [];
		class TokenAwareSocket extends SelfWebSocket {
			constructor(url: string) {
				const parsed = new URL(url.replace(/^ws/, 'http'));
				const tok = parsed.searchParams.get('token') ?? '';
				dialedTokens.push(tok);
				// Map expired token to worker.ts's `user=expired` branch -> real router 4401 close
				if (tok === 'expired-initial') {
					parsed.searchParams.set('user', 'expired');
				}
				super(parsed.toString().replace(/^http/, 'ws'));
			}
		}

		const tokenSequence = ['expired-initial', 'tok-v1', 'tok-v2'];
		let tokenCalls = 0;
		const tokenGetter = vi.fn(async () => {
			const idx = Math.min(tokenCalls++, tokenSequence.length - 1);
			return tokenSequence[idx]!;
		});

		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`expiry-agent-${room}`),
				token: tokenGetter,
				actor: { id: 'ai-expiry', name: 'AI Expiry' },
				params: { user: 'ai-expiry', access: 'write' },
				WebSocketPolyfill: TokenAwareSocket as unknown as typeof WebSocket
			})
		);

		// First dial gets 4401 from router, agent refreshes to tok-v1 and syncs cleanly
		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.connected).toBe(true);
			expect(dialedTokens).toEqual(['expired-initial', 'tok-v1']);
			expect(blockText(agent.readBlock('p1'))).toBe('Hello');
		}, WAIT);

		// Now expire the active session with a live 4401 close from DocumentRoom
		const closed = await env.ROOM.getByName(room).closeUser('ai-expiry', 4401, 'expired');
		expect(closed).toEqual({ sockets: 1 });

		// Agent calls async token getter again and reconnects with tok-v2
		await vi.waitFor(() => {
			expect(dialedTokens).toEqual(['expired-initial', 'tok-v1', 'tok-v2']);
			expect(agent.connected).toBe(true);
		}, WAIT);
		expect(tokenGetter).toHaveBeenCalledTimes(3);

		// Post-refresh write succeeds and persists in the room
		expect(
			agent.apply([{ op: 'insertText', blockId: 'p1', offset: 5, text: ' refreshed' }])
		).toMatchObject({ ok: true });
		await agent.waitForSaved();

		await vi.waitFor(async () => {
			const doc = await inRoom(room, (r) => r.read({ schema: 9 }));
			expect(doc).toEqual({
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello refreshed' }] }]
			});
		}, WAIT);
	});

	it('agentTools(peer) against live DocumentRoom — executes all 5 tools and rejects invalid LLM inputs cleanly', async () => {
		const room = `v9-ai-tools-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Tool test' }] }]
		};
		await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		const agent: AgentPeer = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`tools-agent-${room}`),
				token: 'tools-tok',
				actor: { id: 'ai-tools', name: 'AI Tools' },
				params: { user: 'ai-tools', access: 'write' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(blockText(agent.readBlock('p1'))).toBe('Tool test');
		}, WAIT);

		const tools = agentTools(agent);
		expect(tools.map((t) => t.name)).toEqual([
			'edytor_read',
			'edytor_read_block',
			'edytor_apply',
			'edytor_propose',
			'edytor_list_suggestions'
		]);
		for (const tool of tools) {
			expect(typeof tool.description).toBe('string');
			expect(tool.description.length).toBeGreaterThan(0);
			expect(tool.inputSchema.type).toBe('object');
		}

		const byName = new Map<string, AgentToolDefinition>(tools.map((t) => [t.name, t]));
		const runTool = (name: string, input: unknown) => byName.get(name)!.execute(input);

		// 1. edytor_read
		expect(await runTool('edytor_read', {})).toEqual(seed);

		// 2. edytor_read_block
		expect(await runTool('edytor_read_block', { blockId: 'p1' })).toEqual(seed.children[0]);
		expect(await runTool('edytor_read_block', { blockId: 'does-not-exist' })).toBeNull();

		// 3. edytor_propose + 4. edytor_list_suggestions
		const propRes = (await runTool('edytor_propose', {
			ops: [{ op: 'insertText', blockId: 'p1', offset: 9, text: ' proposed' }],
			label: 'Tool suggestion'
		})) as { ok: true; suggestionId: string; changed: string[] };
		expect(propRes.ok).toBe(true);
		expect(propRes.changed).toContain('p1');

		const listed = (await runTool('edytor_list_suggestions', {})) as Array<{
			id: string;
			via?: string;
			label?: string;
		}>;
		expect(
			listed.some(
				(r) => r.id === propRes.suggestionId && r.via === 'ai' && r.label === 'Tool suggestion'
			)
		).toBe(true);

		// 5. edytor_apply
		const applyRes = await runTool('edytor_apply', {
			ops: [
				{
					op: 'insertBlock',
					index: 1,
					block: { id: 'p2', type: 'paragraph', runs: [{ text: 'Applied via tool' }] }
				}
			],
			expect: { blockId: 'p1', text: 'Tool test proposed' }
		});
		expect(applyRes).toMatchObject({ ok: true });
		await agent.waitForSaved();

		await vi.waitFor(async () => {
			const doc = await inRoom(room, (r) => r.read({ schema: 9 }));
			expect(doc.children.map((b) => b.id)).toEqual(['p1', 'p2']);
			expect(blockText(doc.children[1])).toBe('Applied via tool');
		}, WAIT);

		const roomBeforeInvalid = await inRoom(room, (r) => r.read({ schema: 9 }));

		// Invalid LLM inputs must never throw or mutate the room
		const badReadBlockInputs: unknown[] = [
			null,
			undefined,
			'p1',
			42,
			[],
			{},
			{ blockId: '' },
			{ blockId: 123 }
		];
		for (const bad of badReadBlockInputs) {
			expect(await runTool('edytor_read_block', bad)).toMatchObject({
				ok: false,
				reason: 'invalid-input',
				error: expect.any(String)
			});
		}

		const badWriteInputs: unknown[] = [
			null,
			undefined,
			'apply',
			123,
			[],
			{},
			{ ops: 'not-an-array' },
			{ ops: [null] },
			{ ops: [{ op: 'bogusOp', blockId: 'p1' }] },
			{ ops: [{ op: 'insertText', blockId: '', offset: 0, text: 'x' }] },
			{ ops: [{ op: 'insertText', blockId: 'p1', offset: -1, text: 'x' }] },
			{ ops: [{ op: 'insertText', blockId: 'p1', offset: 0, text: 42 }] },
			{ ops: [{ op: 'deleteText', blockId: 'p1', offset: 0, length: -2 }] },
			{ ops: [{ op: 'formatText', blockId: 'p1', offset: 0, length: 1, marks: 'bold' }] },
			{ ops: [{ op: 'insertBlock', index: 0, block: { type: '' } }] },
			{ ops: [], expect: 'bad-expect' },
			{ ops: [], expect: { blockId: '', text: 'x' } }
		];
		for (const bad of badWriteInputs) {
			expect(await runTool('edytor_apply', bad)).toMatchObject({
				ok: false,
				reason: 'invalid-input',
				error: expect.any(String)
			});
			expect(await runTool('edytor_propose', bad)).toMatchObject({
				ok: false,
				reason: 'invalid-input',
				error: expect.any(String)
			});
		}

		const badProposeOnlyInputs: unknown[] = [
			{ ops: [], suggestionId: '' },
			{ ops: [], suggestionId: 99 },
			{ ops: [], label: 99 }
		];
		for (const bad of badProposeOnlyInputs) {
			expect(await runTool('edytor_propose', bad)).toMatchObject({
				ok: false,
				reason: 'invalid-input',
				error: expect.any(String)
			});
		}

		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(roomBeforeInvalid);
	});

	it('P0-1: real room surrogate guard blocks both honest agent split offsets and raw malicious suggest-only frames', async () => {
		const hasLoneSurrogate = (s: string): boolean => {
			for (let i = 0; i < s.length; i++) {
				const c = s.charCodeAt(i);
				if (c >= 0xd800 && c <= 0xdbff) {
					if (i + 1 >= s.length) return true;
					const next = s.charCodeAt(i + 1);
					if (next < 0xdc00 || next > 0xdfff) return true;
					i++;
				} else if (c >= 0xdc00 && c <= 0xdfff) {
					return true;
				}
			}
			return false;
		};

		const reloadRoomP1Text = async (roomName: string): Promise<string> => {
			const bytes = await inRoom(roomName, (r) => Y.encodeStateAsUpdate(r.doc!));
			const fresh = crdt.createDoc();
			try {
				Y.applyUpdate(fresh, bytes);
				return readFacade(fresh, (f) =>
					f
						.runs('p1')
						.map((r) => (r.kind === 'inline' ? '\uFFFC' : r.text))
						.join('')
				);
			} finally {
				fresh.destroy();
			}
		};

		const malloryRefusals = (roomName: string) =>
			inRoom(roomName, (r) =>
				r.refusals.filter(
					(x) =>
						x.reason === 'suggest-only' &&
						(x.detail as { user?: string } | undefined)?.user === 'mallory'
				)
			);

		type DecodedStruct = ReturnType<typeof Y.decodeUpdate>['structs'][number];
		const encodeStructs = (structs: readonly DecodedStruct[], ds = Y.createIdSet()): Uint8Array => {
			const enc = new Y.UpdateEncoder();
			const byClient = new Map<number, DecodedStruct[]>();
			for (const s of structs) {
				const list = byClient.get(s.id.client) ?? [];
				list.push(s);
				byClient.set(s.id.client, list);
			}
			bin.writeVarUint(enc.restEncoder, byClient.size);
			for (const [c, run] of byClient) {
				bin.writeVarUint(enc.restEncoder, run.length);
				enc.writeClient(c);
				bin.writeVarUint(enc.restEncoder, run[0]!.id.clock);
				for (const s of run) s.write(enc, 0, 0);
			}
			Y.writeIdSet(enc, ds);
			return enc.toUint8Array();
		};

		const cloneDoc = (src: typeof raw.doc) => {
			const copy = crdt.createDoc();
			Y.applyUpdate(copy, Y.encodeStateAsUpdate(src));
			return copy;
		};

		const findUnitAt = (
			doc: EngineDoc,
			blockId: string,
			targetOffset: number
		): { client: number; clock: number; charCode: number } => {
			const pNode = doc.get(REGISTRY_KEY).getAttr(blockId) as EngineNode;
			const content = pNode.getAttr(CONTENT) as EngineNode & {
				_start?: {
					id: { client: number; clock: number };
					deleted: boolean;
					length: number;
					right?: unknown;
					content?: { str?: string };
				} | null;
			};
			let pos = 0;
			for (let it = content._start; it; it = it.right as typeof it) {
				if (it.deleted) continue;
				const str = it.content?.str;
				if (str !== undefined) {
					if (targetOffset < pos + str.length) {
						const idx = targetOffset - pos;
						return {
							client: it.id.client,
							clock: it.id.clock + idx,
							charCode: str.charCodeAt(idx)
						};
					}
					pos += str.length;
				}
			}
			throw new Error(`Offset ${targetOffset} not found in ${blockId}`);
		};

		const room = `v9-ai-r1-p0-1-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hi 😀 there' }] }]
		};
		const human = await openHumanPeer({
			room,
			user: 'ada',
			name: 'Ada',
			initial: seed,
			withReview: true
		});

		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`surr-agent-${room}`),
				token: 'surr-tok',
				actor: { id: 'ai-surr', name: 'AI Surr' },
				params: { user: 'ai-surr', access: 'suggest' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.access).toBe('suggest');
			expect(blockText(agent.readBlock('p1'))).toBe('Hi 😀 there');
		}, WAIT);

		// Honest suggest-only agent rejects offset 4 (mid-😀: 0=H,1=i,2=' ',3=\uD83D,4=\uDE00)
		const badRes = agent.propose([{ op: 'insertText', blockId: 'p1', offset: 4, text: 'X' }]);
		expect(badRes).toMatchObject({ ok: false, reason: 'invalid-input' });
		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(seed);

		// Raw suggest-only client as 'mallory'
		const raw = await RawClient.connect(room, undefined, {
			user: 'mallory',
			access: 'suggest',
			replica: 1001
		});
		cleanups.push(() => raw.close());
		await vi.waitFor(() => {
			expect(raw.synced).toBe(true);
			const p1 = (raw.doc as unknown as EngineDoc).get(REGISTRY_KEY).getAttr('p1');
			expect(p1).toBeTruthy();
		}, WAIT);

		const malDoc = raw.doc as unknown as EngineDoc;
		const writer = 2002;
		const sugId = 's-mallory';

		// POSITIVE CONTROL FIRST: properly bind minted writer (ATTRIBUTION_ROOT + SUGGEST_ROOT)
		// and insert 'Z' at harmless offset 2 -> 'HiZ 😀 there' with ZERO refusals!
		const prevClient = malDoc.clientID;
		malDoc.clientID = writer;
		try {
			malDoc.transact(() => {
				malDoc.get(ATTRIBUTION_ROOT).setAttr(CLIENT_PREFIX + writer, 'mallory');
				const sugNode = new Y.Node('suggestion') as unknown as EngineNode;
				malDoc.get(SUGGEST_ROOT).setAttr(sugId, sugNode);
				(malDoc.get(SUGGEST_ROOT).getAttr(sugId) as EngineNode).setAttr('at', 1);
				const p1Content = (malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode).getAttr(
					CONTENT
				) as EngineNode;
				p1Content.insert(2, 'Z');
			});
		} finally {
			malDoc.clientID = prevClient;
		}

		await vi.waitFor(() => {
			expect(raw.stored()).toBe(true);
			expect(human.editor.doc.textOf('p1')).toBe('HiZ 😀 there');
		}, WAIT);
		expect(raw.denied).toEqual([]);
		expect(await malloryRefusals(room)).toEqual([]);
		expect(await reloadRoomP1Text(room)).toBe('HiZ 😀 there');

		// Locate high (\uD83D at offset 4) and low (\uDE00 at offset 5) surrogates of 😀 in 'HiZ 😀 there'
		const highSurr = findUnitAt(malDoc, 'p1', 4);
		const lowSurr = findUnitAt(malDoc, 'p1', 5);
		expect(highSurr.charCode).toBe(0xd83d);
		expect(lowSurr.charCode).toBe(0xde00);
		expect(lowSurr.client).toBe(highSurr.client);
		expect(lowSurr.clock).toBe(highSurr.clock + 1);
		const lowSurrId = Y.createID(lowSurr.client, lowSurr.clock);

		const sendUpdate = (update: Uint8Array) =>
			raw.send(E.frame(E.messageSync, (e) => crdt.sync.writeUpdate(e, update)));

		// ATTACK 1: Direct insert mid-😀 (offset 5 in 'HiZ 😀 there', origin=highSurr, rightOrigin=lowSurr)
		{
			const scratch = cloneDoc(raw.doc);
			try {
				const sv = Y.encodeStateVector(scratch);
				const sDoc = scratch as unknown as EngineDoc;
				const prev = sDoc.clientID;
				sDoc.clientID = writer;
				try {
					sDoc.transact(() => {
						const p1Content = (sDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode).getAttr(
							CONTENT
						) as EngineNode;
						p1Content.insert(5, 'B');
					});
				} finally {
					sDoc.clientID = prev;
				}
				sendUpdate(Y.encodeStateAsUpdate(scratch, sv));
			} finally {
				scratch.destroy();
			}
			await vi.waitFor(async () => {
				expect((await malloryRefusals(room)).length).toBe(1);
			}, WAIT);
			const reloaded = await reloadRoomP1Text(room);
			expect(reloaded).toBe('HiZ 😀 there');
			expect(reloaded).not.toContain('\uFFFD');
			expect(hasLoneSurrogate(reloaded)).toBe(false);
		}

		// ATTACK 2: Crafted item rewriting an attr on Mallory's own 'suggestion' record whose rightOrigin points mid-😀
		{
			const scratch = cloneDoc(raw.doc);
			try {
				const sv = Y.encodeStateVector(scratch);
				const sDoc = scratch as unknown as EngineDoc;
				const prev = sDoc.clientID;
				sDoc.clientID = writer;
				try {
					sDoc.transact(() => {
						(sDoc.get(SUGGEST_ROOT).getAttr(sugId) as EngineNode).setAttr('at', 2);
					});
				} finally {
					sDoc.clientID = prev;
				}
				const dec = Y.decodeUpdate(Y.encodeStateAsUpdate(scratch, sv));
				expect(dec.structs).toHaveLength(1);
				(dec.structs[0] as unknown as { rightOrigin: unknown }).rightOrigin = lowSurrId;
				sendUpdate(encodeStructs(dec.structs, dec.ds));
			} finally {
				scratch.destroy();
			}
			await vi.waitFor(async () => {
				expect((await malloryRefusals(room)).length).toBe(2);
			}, WAIT);
			const reloaded = await reloadRoomP1Text(room);
			expect(reloaded).toBe('HiZ 😀 there');
			expect(reloaded).not.toContain('\uFFFD');
			expect(hasLoneSurrogate(reloaded)).toBe(false);
		}

		// ATTACK 3: Crafted item rewriting Mallory's own c/<writer> binding in ATTRIBUTION_ROOT whose rightOrigin points mid-😀
		{
			const scratch = cloneDoc(raw.doc);
			try {
				const sv = Y.encodeStateVector(scratch);
				const sDoc = scratch as unknown as EngineDoc;
				const prev = sDoc.clientID;
				sDoc.clientID = writer;
				try {
					sDoc.transact(() => {
						sDoc.get(ATTRIBUTION_ROOT).setAttr(CLIENT_PREFIX + writer, 'mallory');
					});
				} finally {
					sDoc.clientID = prev;
				}
				const dec = Y.decodeUpdate(Y.encodeStateAsUpdate(scratch, sv));
				expect(dec.structs).toHaveLength(1);
				(dec.structs[0] as unknown as { rightOrigin: unknown }).rightOrigin = lowSurrId;
				sendUpdate(encodeStructs(dec.structs, dec.ds));
			} finally {
				scratch.destroy();
			}
			await vi.waitFor(async () => {
				expect((await malloryRefusals(room)).length).toBe(3);
			}, WAIT);
			const reloaded = await reloadRoomP1Text(room);
			expect(reloaded).toBe('HiZ 😀 there');
			expect(reloaded).not.toContain('\uFFFD');
			expect(hasLoneSurrogate(reloaded)).toBe(false);
		}

		// ATTACK 4: Overlapping resend ('X' stored at harmless offset 0, then 'XY' resent at same clock with rightOrigin mid-😀)
		{
			// First legitimately store 'X' at harmless offset 0 (non-adjacent to 'Z' so it has its own struct) -> 'XHiZ 😀 there' with 0 new refusals
			const prev = malDoc.clientID;
			malDoc.clientID = writer;
			try {
				malDoc.transact(() => {
					const p1Content = (malDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode).getAttr(
						CONTENT
					) as EngineNode;
					p1Content.insert(0, 'X');
				});
			} finally {
				malDoc.clientID = prev;
			}
			await vi.waitFor(() => {
				expect(raw.stored()).toBe(true);
				expect(human.editor.doc.textOf('p1')).toBe('XHiZ 😀 there');
			}, WAIT);
			expect((await malloryRefusals(room)).length).toBe(3);

			const xUnit = findUnitAt(malDoc, 'p1', 0);
			expect(xUnit.client).toBe(writer);
			expect(xUnit.charCode).toBe('X'.charCodeAt(0));

			// Build pre-X doc (stripping writer's clocks >= xUnit.clock), write 'XY' at same clock, point rightOrigin mid-😀
			const preX = crdt.createDoc();
			try {
				const fullDec = Y.decodeUpdate(Y.encodeStateAsUpdate(raw.doc));
				const kept = fullDec.structs.filter(
					(s) => !(s.id.client === writer && s.id.clock >= xUnit.clock)
				);
				Y.applyUpdate(preX, encodeStructs(kept));
				const svPre = Y.encodeStateVector(preX);
				const preDoc = preX as unknown as EngineDoc;
				const prevPre = preDoc.clientID;
				preDoc.clientID = writer;
				try {
					preDoc.transact(() => {
						const p1Content = (preDoc.get(REGISTRY_KEY).getAttr('p1') as EngineNode).getAttr(
							CONTENT
						) as EngineNode;
						p1Content.insert(0, 'XY');
					});
				} finally {
					preDoc.clientID = prevPre;
				}
				const overlapDec = Y.decodeUpdate(Y.encodeStateAsUpdate(preX, svPre));
				expect(overlapDec.structs).toHaveLength(1);
				expect(overlapDec.structs[0]!.id.clock).toBe(xUnit.clock);
				(overlapDec.structs[0] as unknown as { rightOrigin: unknown }).rightOrigin = lowSurrId;
				sendUpdate(encodeStructs(overlapDec.structs));
			} finally {
				preX.destroy();
			}
			await vi.waitFor(async () => {
				expect((await malloryRefusals(room)).length).toBe(4);
			}, WAIT);
			const reloaded = await reloadRoomP1Text(room);
			expect(reloaded).toBe('XHiZ 😀 there');
			expect(reloaded).not.toContain('\uFFFD');
			expect(hasLoneSurrogate(reloaded)).toBe(false);
		}

		// ATTACK 5: Half-pair ContentHold in Mallory's own suggestion record proposing deletion of ONLY the high surrogate (len 1)
		// (and also verify low-surrogate-only hold) — refused, and human acceptAll() does NOT corrupt 😀!
		for (const [idx, target] of [highSurr, lowSurr].entries()) {
			const scratch = cloneDoc(raw.doc);
			try {
				const sv = Y.encodeStateVector(scratch);
				const sDoc = scratch as unknown as EngineDoc;
				const prev = sDoc.clientID;
				sDoc.clientID = writer;
				try {
					sDoc.transact(() => {
						(sDoc.get(SUGGEST_ROOT).getAttr(sugId) as EngineNode).hold([
							target.client,
							target.clock,
							1
						]);
					});
				} finally {
					sDoc.clientID = prev;
				}
				sendUpdate(Y.encodeStateAsUpdate(scratch, sv));
			} finally {
				scratch.destroy();
			}
			await vi.waitFor(async () => {
				expect((await malloryRefusals(room)).length).toBe(5 + idx);
			}, WAIT);
		}

		expect(raw.denied.filter((d) => d === 'suggest-only').length).toBe(6);

		// Human accepts Mallory's legitimate suggestions ('Z' and 'X') — 😀 remains 100% intact!
		expect(human.review!.acceptAll()).toBe(true);
		await vi.waitFor(async () => {
			const doc = await inRoom(room, (r) => r.read({ schema: 9 }));
			expect(blockText(doc.children[0])).toBe('XHiZ 😀 there');
		}, WAIT);

		const finalReloaded = await reloadRoomP1Text(room);
		expect(finalReloaded).toBe('XHiZ 😀 there');
		expect(finalReloaded).not.toContain('\uFFFD');
		expect(hasLoneSurrogate(finalReloaded)).toBe(false);
		expect(human.editor.doc.textOf('p1')).toBe('XHiZ 😀 there');
		expect(human.editor.doc.textOf('p1')).not.toContain('\uFFFD');
		expect(hasLoneSurrogate(human.editor.doc.textOf('p1'))).toBe(false);
	});

	it('P1-1: real room atomic propose dry-run leaks zero text, blocks, or suggestion records on mid-batch refusal', async () => {
		const room = `v9-ai-r1-p1-1-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Clean base' }] }]
		};
		const human = await openHumanPeer({
			room,
			user: 'ada',
			name: 'Ada',
			initial: seed,
			withReview: true
		});

		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`dryrun-agent-${room}`),
				token: 'dryrun-tok',
				actor: { id: 'ai-dryrun', name: 'AI DryRun' },
				params: { user: 'ai-dryrun', access: 'suggest' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.access).toBe('suggest');
			expect(blockText(agent.readBlock('p1'))).toBe('Clean base');
		}, WAIT);

		const res = agent.propose([
			{ op: 'insertText', blockId: 'p1', offset: 0, text: 'LEAK ' },
			{ op: 'insertBlock', index: 1, block: { id: 'v1', type: 'divider' } },
			{ op: 'splitBlock', blockId: 'v1', offset: 0 }
		]);
		expect(res).toMatchObject({ ok: false, reason: 'refused' });

		await agent.waitForSaved();

		// Zero leaked text, zero divider, zero open suggestion records anywhere
		expect(agent.read()).toEqual(seed);
		expect(agent.listSuggestions()).toEqual([]);
		expect(agent.pendingChanges()).toEqual([]);
		expect(human.editor.doc.toJSON()).toEqual(seed);
		expect(human.review!.list()).toEqual([]);
		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(seed);
		expect(await inRoom(room, (r) => [...(r.doc?.get(SUGGEST_ROOT).attrKeys() ?? [])].length)).toBe(
			0
		);
	});

	it('P1-4: real room readiness gate, actor.id mismatch denial rejects waitForSaved() promptly, and unseeded suggest room refuses cleanly', async () => {
		const room = `v9-ai-r1-p1-4-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Guarded text' }] }]
		};
		await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		// 1. Calling apply() BEFORE await agent.ready on read-access and suggest-access rooms returns readonly
		const readAgent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`early-read-${room}`),
				token: 'read-tok',
				actor: { id: 'ai-early-read' },
				params: { user: 'ai-early-read', access: 'read' },
				initialAccess: 'write',
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);
		expect(
			readAgent.apply([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'EARLY ' }])
		).toMatchObject({ ok: false, reason: 'readonly' });

		const suggestAgent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`early-suggest-${room}`),
				token: 'sug-tok',
				actor: { id: 'ai-early-suggest' },
				params: { user: 'ai-early-suggest', access: 'suggest' },
				initialAccess: 'write',
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);
		expect(
			suggestAgent.apply([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'EARLY ' }])
		).toMatchObject({ ok: false, reason: 'readonly' });

		await Promise.all([readAgent.ready, suggestAgent.ready]);
		await vi.waitFor(() => {
			expect(readAgent.access).toBe('read');
			expect(suggestAgent.access).toBe('suggest');
		}, WAIT);
		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(seed);

		// 2. actor.id mismatching authenticated token user triggers permission-denied -> waitForSaved() rejects promptly & onRefused fires
		const refusals: Array<{ code: number; reason: string }> = [];
		const spoofAgent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`spoof-agent-${room}`),
				token: 'spoof-tok',
				actor: { id: 'spoofed-actor-id', name: 'Spoof' },
				params: { user: 'authenticated-user', access: 'suggest' },
				onRefused: (r) => refusals.push(r),
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await spoofAgent.ready;
		await vi.waitFor(() => {
			expect(spoofAgent.access).toBe('suggest');
			expect(blockText(spoofAgent.readBlock('p1'))).toBe('Guarded text');
		}, WAIT);

		const spoofProp = spoofAgent.propose([
			{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Spoof ' }
		]);
		expect(spoofProp.ok).toBe(true);
		await expect(spoofAgent.waitForSaved(5_000)).rejects.toThrow(/Permission denied/i);
		expect(refusals).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: 4403, reason: 'suggest-only' })])
		);
		expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(seed);

		// 3. Suggest-only agent connected to a NEVER-seeded empty room refuses propose() without hanging waitForSaved()
		const emptyRoom = `v9-ai-r1-unseeded-${crypto.randomUUID()}`;
		const unseededAgent = track(
			createAgentPeer({
				room: emptyRoom,
				url: peerWsUrl(`unseeded-${emptyRoom}`),
				token: 'unseeded-tok',
				actor: { id: 'ai-unseeded' },
				params: { user: 'ai-unseeded', access: 'suggest' },
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await unseededAgent.ready;
		await vi.waitFor(() => expect(unseededAgent.access).toBe('suggest'), WAIT);

		expect(
			unseededAgent.propose([
				{
					op: 'insertBlock',
					index: 0,
					block: { id: 'p1', type: 'paragraph', runs: [{ text: 'Dangling' }] }
				}
			])
		).toMatchObject({ ok: false, reason: 'refused' });
		expect(unseededAgent.listSuggestions()).toEqual([]);
		await expect(unseededAgent.waitForSaved(5_000)).resolves.toBeUndefined();
	});

	it('P1-5: 4410 re-seed with failing token refresher fires onRefused(4401), disconnects, and refuses subsequent writes', async () => {
		const room = `v9-ai-r1-p1-5-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Before reseed failure' }] }]
		};
		await openHumanPeer({ room, user: 'ada', name: 'Ada', initial: seed });

		let tokenCalls = 0;
		const tokenGetter = vi.fn(async () => {
			if (++tokenCalls === 1) return 'initial-ok-token';
			throw new Error('token refresher unavailable');
		});
		const refusals: Array<{ code: number; reason: string }> = [];

		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`reseed-fail-${room}`),
				token: tokenGetter,
				actor: { id: 'ai-reseed-fail', name: 'AI Reseed Fail' },
				params: { user: 'ai-reseed-fail', access: 'write' },
				onRefused: (r) => refusals.push(r),
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.connected).toBe(true);
			expect(blockText(agent.readBlock('p1'))).toBe('Before reseed failure');
		}, WAIT);

		// Trigger 4410 re-seed while the token getter will reject on reconnect
		const epoch = await inRoom(room, (r) => r.reseed());
		expect(epoch).toBe(1);

		await vi.waitFor(() => {
			expect(refusals).toEqual(
				expect.arrayContaining([{ code: 4401, reason: 'token refresher unavailable' }])
			);
			expect(agent.connected).toBe(false);
		}, WAIT);

		// Subsequent apply() and propose() fail closed as refused (no zombie peer)
		expect(
			agent.apply([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Zombie ' }])
		).toMatchObject({ ok: false, reason: 'refused' });
		expect(
			agent.propose([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Zombie ' }])
		).toMatchObject({ ok: false, reason: 'refused' });
	});

	it('P1-6: real room streamed multi-chunk propose converges to "goodbye world" and refuses pre-reseed suggestionId after 4410', async () => {
		const room = `v9-ai-r1-p1-6-${crypto.randomUUID()}`;
		const seed: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
		};
		const human = await openHumanPeer({
			room,
			user: 'ada',
			name: 'Ada',
			initial: seed,
			withReview: true
		});
		const review = human.review!;

		let reseedCount = 0;
		const agent = track(
			createAgentPeer({
				room,
				url: peerWsUrl(`stream-p1-6-${room}`),
				token: 'stream-tok',
				actor: { id: 'ai-stream-p1-6', name: 'AI Stream' },
				params: { user: 'ai-stream-p1-6', access: 'suggest' },
				onReseed: () => {
					reseedCount++;
				},
				WebSocketPolyfill: SelfWebSocket as unknown as typeof WebSocket
			})
		);

		await agent.ready;
		await vi.waitFor(() => {
			expect(agent.access).toBe('suggest');
			expect(blockText(agent.readBlock('p1'))).toBe('hello world');
		}, WAIT);

		// Chunk 1: replace "hello" -> "good"
		const c1 = agent.propose(
			[{ op: 'replaceText', blockId: 'p1', offset: 0, length: 5, text: 'good' }],
			{ label: 'Streamed rewrite' }
		);
		expect(c1.ok).toBe(true);
		if (!c1.ok) throw new Error('expected chunk 1 to succeed');

		// Chunk 2 (same suggestionId): insert "bye" at logical offset 4 -> "goodbye world"
		const c2 = agent.propose([{ op: 'insertText', blockId: 'p1', offset: 4, text: 'bye' }], {
			suggestionId: c1.suggestionId
		});
		expect(c2).toMatchObject({ ok: true, suggestionId: c1.suggestionId });
		expect(blockText(agent.readBlock('p1'))).toBe('goodbye world');

		await agent.waitForSaved();

		await vi.waitFor(() => {
			expect(review.list().some((it) => it.id === c1.suggestionId)).toBe(true);
		}, WAIT);

		// Human reviewer accepts -> room & both peers converge to "goodbye world"
		expect(review.accept(c1.suggestionId)).toBe(true);

		const expectedDoc: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'goodbye world' }] }]
		};
		await vi.waitFor(async () => {
			expect(human.editor.doc.toJSON()).toEqual(expectedDoc);
			expect(agent.read()).toEqual(expectedDoc);
			expect(await inRoom(room, (r) => r.read({ schema: 9 }))).toEqual(expectedDoc);
		}, WAIT);

		// Propose a pre-reseed suggestion, then trigger 4410 re-seed
		const pre = agent.propose([{ op: 'insertText', blockId: 'p1', offset: 13, text: '!' }], {
			label: 'Before reseed'
		});
		expect(pre.ok).toBe(true);
		if (!pre.ok) throw new Error('expected pre-reseed propose to succeed');
		await agent.waitForSaved();

		const epoch = await inRoom(room, (r) => r.reseed());
		expect(epoch).toBe(1);

		await vi.waitFor(() => {
			expect(reseedCount).toBe(1);
			expect(agent.connected).toBe(true);
			expect(agent.access).toBe('suggest');
			expect(blockText(agent.readBlock('p1'))).toContain('goodbye world');
		}, WAIT);

		// Reusing a pre-reseed suggestionId after 4410 re-seed must be refused
		expect(
			agent.propose([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'Stale ' }], {
				suggestionId: pre.suggestionId
			})
		).toMatchObject({ ok: false, reason: 'refused' });
	});
});
