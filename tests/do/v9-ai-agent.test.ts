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
import { createCrdtBackend } from '../../src/lib/crdt/v9/backend.js';
import { SUGGEST_ROOT } from '../../src/lib/crdt/schema.js';
import {
	applyRoomAccess,
	connectSync,
	type RoomAccess,
	type SyncHandle
} from '../../src/lib/crdt/v9/sync.js';
import { getReviewController, reviewPlugin } from '../../src/lib/review/index.js';
import { SelfWebSocket } from './client';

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
});
