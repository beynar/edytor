import { describe, expect, test, vi } from 'vitest';
import {
	agentTools,
	createAgentPeer,
	type AgentOp,
	type AgentPeer,
	type AgentToolDefinition
} from '../../lib/ai/agent.js';
import { aiPlugin, createProposals, getProposals } from '../../lib/ai/proposals.js';
import { streamMarkdownBlocks } from '../../lib/ai/diff.js';
import { insertText } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend, portsOf, runsText } from '../../lib/core/local.js';
import { caret } from '../../lib/core/selection.js';
import type {
	BlockDecorator,
	BlockSpec,
	DocBackend,
	Editor,
	JsonDoc,
	Plugin
} from '../../lib/core/types.js';
import { Y } from '../../lib/crdt/engine.js';
import { suggestionsOf } from '../../lib/crdt/doc/suggest.js';
import { bindEdytorDoc } from '../../lib/crdt/edytor-doc.js';
import { asEngineDoc } from '../../lib/crdt/structs.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { codePlugin, columnsPlugin, richTextPlugin, tablePlugin } from '../../lib/plugins/index.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';
import { collectBlockDecos } from '../../lib/view/decorations.js';

type BackendKind = 'local' | 'crdt';
const BACKENDS: readonly BackendKind[] = ['local', 'crdt'];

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

const makeBackend = (kind: BackendKind, initial: JsonDoc): DocBackend =>
	kind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });

const makeEditor = (
	kind: BackendKind,
	initial: JsonDoc,
	extraPlugins: readonly Plugin[] = []
): { editor: Editor; backend: DocBackend } => {
	const backend = makeBackend(kind, initial);
	const editor = createEditor({
		backend,
		plugins: [richTextPlugin(), ...extraPlugins]
	});
	return { editor, backend };
};

const makeAgentWithDoc = (
	initial: JsonDoc,
	opts?: {
		actor?: { id: string; name?: string; color?: string };
		access?: 'write' | 'suggest' | 'comment' | 'read';
		onUpdate?: () => void;
	}
) => {
	const seedBackend = createCrdtBackend({ initial });
	const ydoc = new Y.Doc();
	Y.applyUpdate(ydoc, seedBackend.encodeState());
	seedBackend.destroy();
	const peer = createAgentPeer({
		room: 'opus-r1-room',
		ydoc,
		actor: opts?.actor ?? { id: 'ai-agent', name: 'AI', color: '#7c3aed' },
		initialAccess: opts?.access ?? 'write',
		...(opts?.onUpdate ? { onUpdate: opts.onUpdate } : {})
	});
	return { peer, ydoc };
};

const syncYDocs = (a: InstanceType<typeof Y.Doc>, b: InstanceType<typeof Y.Doc>) => {
	const ua = Y.encodeStateAsUpdate(a);
	const ub = Y.encodeStateAsUpdate(b);
	Y.applyUpdate(a, ub, 'remote');
	Y.applyUpdate(b, ua, 'remote');
};

const blockText = (b: BlockSpec | null | undefined): string => runsText(b?.runs ?? []);

const toolMapOf = (peer: AgentPeer): Map<string, AgentToolDefinition> =>
	new Map(agentTools(peer).map((t) => [t.name, t]));

describe('v9.5 Opus Round-1 regressions (P0-1 through P2 + mutation checks)', () => {
	// ── P0-1: Proposals & Agent offline surrogate protection ───────────────────
	describe('P0-1: proposals and agent offline surrogate protection', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] proposals range [0, 2) on "a😀b" snaps cleanly without lone surrogates or U+FFFD`, () => {
				const initial: JsonDoc = {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'a😀b' }] }]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					// "a😀b": 0='a', 1=\uD83D, 2=\uDE00, 3='b' — offset 2 splits 😀
					const prop = ai.propose({ kind: 'range', blockId: 'p1', start: 0, end: 2 }, 'X');
					expect(prop.target).toEqual({ kind: 'range', blockId: 'p1', start: 0, end: 3 });

					// Decorations must not split surrogate pairs or produce lone surrogates
					const decos = portsOf(editor).decos as ReadonlySet<BlockDecorator>;
					const collected = collectBlockDecos(editor.doc.block('p1')!, decos);
					expect(collected).not.toBeNull();
					for (const d of collected![0]) {
						expect(d.from).not.toBe(2);
						expect(d.to).not.toBe(2);
						if (d.after) expect(hasLoneSurrogate(d.after)).toBe(false);
						if (d.before) expect(hasLoneSurrogate(d.before)).toBe(false);
					}

					expect(ai.accept(prop.id)).toBe(true);
					const after = editor.doc.textOf('p1');
					expect(after).toBe('Xb');
					expect(hasLoneSurrogate(after)).toBe(false);
					expect(after).not.toContain('\uFFFD');

					// Also verify start-offset snapping on [2, 4) -> [1, 4)
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('a😀b');
					const prop2 = ai.propose({ kind: 'range', blockId: 'p1', start: 2, end: 4 }, 'Y');
					expect(prop2.target).toEqual({ kind: 'range', blockId: 'p1', start: 1, end: 4 });
					expect(ai.accept(prop2.id)).toBe(true);
					const after2 = editor.doc.textOf('p1');
					expect(after2).toBe('aY');
					expect(hasLoneSurrogate(after2)).toBe(false);
					expect(after2).not.toContain('\uFFFD');
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});
		}

		test('agent apply() and propose() reject surrogate-splitting offsets on all text/split ops and normalize lone surrogates via toWellFormed()', () => {
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'a😀b' }] }]
			};
			const { peer, ydoc } = makeAgentWithDoc(initial, { access: 'write' });
			try {
				// Offset 2 splits 😀 (\uD83D at 1, \uDE00 at 2)
				const splittingOps: readonly AgentOp[] = [
					{ op: 'insertText', blockId: 'p1', offset: 2, text: 'X' },
					{ op: 'deleteText', blockId: 'p1', offset: 2, length: 1 },
					{ op: 'deleteText', blockId: 'p1', offset: 0, length: 2 },
					{ op: 'replaceText', blockId: 'p1', offset: 2, length: 1, text: 'X' },
					{ op: 'replaceText', blockId: 'p1', offset: 0, length: 2, text: 'X' },
					{ op: 'formatText', blockId: 'p1', offset: 2, length: 1, marks: { bold: true } },
					{ op: 'formatText', blockId: 'p1', offset: 0, length: 2, marks: { bold: true } },
					{ op: 'splitBlock', blockId: 'p1', offset: 2, newId: 'p2' }
				];

				for (const op of splittingOps) {
					const aRes = peer.apply([op]);
					expect(aRes, `apply ${op.op}`).toMatchObject({ ok: false, reason: 'invalid-input' });

					const pRes = peer.propose([op]);
					expect(pRes, `propose ${op.op}`).toMatchObject({ ok: false, reason: 'invalid-input' });
				}

				expect(blockText(peer.readBlock('p1'))).toBe('a😀b');
				expect(peer.listSuggestions()).toHaveLength(0);

				// Lone high surrogate '\ud83d' is normalized to '\uFFFD' via toWellFormed() on apply()
				const applyNorm = peer.apply([
					{ op: 'insertText', blockId: 'p1', offset: 4, text: 'x\ud83dy' },
					{
						op: 'insertBlock',
						index: 1,
						block: { id: 'p2', type: 'paragraph', runs: [{ text: 'bad\ud83d' }] }
					}
				]);
				expect(applyNorm.ok).toBe(true);
				const p1Text = blockText(peer.readBlock('p1'));
				const p2Text = blockText(peer.readBlock('p2'));
				expect(p1Text).toBe('a😀bx\uFFFDy');
				expect(p2Text).toBe('bad\uFFFD');
				expect(hasLoneSurrogate(p1Text)).toBe(false);
				expect(hasLoneSurrogate(p2Text)).toBe(false);

				// Lone high surrogate '\ud83d' is also normalized via toWellFormed() on propose()
				const propNorm = peer.propose([
					{ op: 'replaceText', blockId: 'p2', offset: 0, length: 4, text: 'ok\ud83d!' },
					{
						op: 'insertBlock',
						index: 2,
						block: { id: 'p3', type: 'paragraph', runs: [{ text: '\ud83d' }] }
					}
				]);
				expect(propNorm.ok).toBe(true);
				const p2Proposed = blockText(peer.readBlock('p2'));
				const p3Proposed = blockText(peer.readBlock('p3'));
				expect(p2Proposed).toBe('ok\uFFFD!');
				expect(p3Proposed).toBe('\uFFFD');
				expect(hasLoneSurrogate(p2Proposed)).toBe(false);
				expect(hasLoneSurrogate(p3Proposed)).toBe(false);
			} finally {
				peer.destroy();
				ydoc.destroy();
			}
		});
	});

	// ── P1-2: listSuggestions() & pendingChanges() JSON-serializable + format-only ─
	test('P1-2: listSuggestions() and pendingChanges() are JSON-serializable and include format-only proposals', () => {
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }]
		};
		const { peer, ydoc } = makeAgentWithDoc(initial, { access: 'suggest' });
		try {
			// Format-only proposal
			const fmtRes = peer.propose(
				[{ op: 'formatText', blockId: 'p1', offset: 0, length: 5, marks: { bold: true } }],
				{ label: 'Bold greeting' }
			);
			expect(fmtRes.ok).toBe(true);
			if (!fmtRes.ok) throw new Error('expected format-only propose to succeed');

			// Text + block proposal
			const txtRes = peer.propose(
				[
					{ op: 'insertText', blockId: 'p1', offset: 11, text: '!' },
					{
						op: 'insertBlock',
						index: 1,
						block: { id: 'p2', type: 'paragraph', runs: [{ text: 'Second' }] }
					}
				],
				{ label: 'Add punctuation' }
			);
			expect(txtRes.ok).toBe(true);

			const suggestions = peer.listSuggestions();
			const changes = peer.pendingChanges();

			// Zero circular reference errors on JSON.stringify
			const suggJson = JSON.stringify(suggestions);
			const changesJson = JSON.stringify(changes);
			expect(JSON.parse(suggJson)).toEqual(suggestions);
			expect(JSON.parse(changesJson)).toEqual(changes);

			// Format-only proposal is surfaced in pendingChanges()
			const fmtChange = changes.find(
				(c) => c.suggestion === fmtRes.suggestionId && c.kind === 'format'
			);
			expect(fmtChange).toBeDefined();
			expect(fmtChange).toMatchObject({
				suggestion: fmtRes.suggestionId,
				kind: 'format',
				block: 'p1',
				offset: 0,
				length: 5,
				text: 'Hello',
				marks: { bold: true }
			});
			expect(typeof fmtChange?.formatId).toBe('string');
		} finally {
			peer.destroy();
			ydoc.destroy();
		}
	});

	// ── P1-3: Malformed tool payloads, 20k depth cap, duplicate block IDs ──────
	test('P1-3: malformed atom runs, 20,000-level deep data, and duplicate block IDs return invalid-input without throwing or leaking', async () => {
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Safe base' }] }]
		};
		const { peer, ydoc } = makeAgentWithDoc(initial, { access: 'write' });
		try {
			const tools = toolMapOf(peer);
			const applyTool = tools.get('edytor_apply')!;
			const proposeTool = tools.get('edytor_propose')!;

			// 1. { atom: false, text: 'hi' } in insertBlock runs
			const badAtomPayload = {
				ops: [
					{
						op: 'insertBlock',
						index: 1,
						block: {
							id: 'bad-atom',
							type: 'paragraph',
							runs: [{ atom: false, text: 'hi' }]
						}
					}
				]
			};
			expect(await applyTool.execute(badAtomPayload)).toMatchObject({
				ok: false,
				reason: 'invalid-input'
			});
			expect(await proposeTool.execute(badAtomPayload)).toMatchObject({
				ok: false,
				reason: 'invalid-input'
			});

			// 2. Data nested 20,000 levels deep (built iteratively so test itself never overflows)
			let deep: Record<string, unknown> = { leaf: 1 };
			for (let i = 0; i < 20_000; i++) deep = { nested: deep };

			const deepBlockPayload = {
				ops: [
					{
						op: 'insertBlock',
						index: 1,
						block: { id: 'deep-blk', type: 'paragraph', data: deep, runs: [{ text: 'hi' }] }
					}
				]
			};
			const deepDataPayload = {
				ops: [{ op: 'updateBlockData', blockId: 'p1', data: deep }]
			};

			expect(await applyTool.execute(deepBlockPayload)).toMatchObject({
				ok: false,
				reason: 'invalid-input'
			});
			expect(await proposeTool.execute(deepBlockPayload)).toMatchObject({
				ok: false,
				reason: 'invalid-input'
			});
			expect(await applyTool.execute(deepDataPayload)).toMatchObject({
				ok: false,
				reason: 'invalid-input'
			});
			expect(await proposeTool.execute(deepDataPayload)).toMatchObject({
				ok: false,
				reason: 'invalid-input'
			});

			// 3. Duplicate block IDs in a single BlockSpec tree (ancestor/child and siblings)
			const dupParentChildPayload = {
				ops: [
					{
						op: 'insertBlock',
						index: 1,
						block: {
							id: 'dup1',
							type: 'toggle',
							runs: [{ text: 'Parent' }],
							children: [{ id: 'dup1', type: 'paragraph', runs: [{ text: 'Child' }] }]
						}
					}
				]
			};
			const dupSiblingsPayload = {
				ops: [
					{
						op: 'insertBlock',
						index: 1,
						block: {
							id: 'wrap',
							type: 'toggle',
							runs: [{ text: 'Wrap' }],
							children: [
								{ id: 'dup2', type: 'paragraph', runs: [{ text: 'A' }] },
								{ id: 'dup2', type: 'paragraph', runs: [{ text: 'B' }] }
							]
						}
					}
				]
			};

			for (const payload of [dupParentChildPayload, dupSiblingsPayload]) {
				expect(await applyTool.execute(payload)).toMatchObject({
					ok: false,
					reason: 'invalid-input'
				});
				expect(await proposeTool.execute(payload)).toMatchObject({
					ok: false,
					reason: 'invalid-input'
				});
			}

			// Zero leaked blocks, corrupt atoms, or suggestion records
			expect(peer.read()).toEqual(initial);
			expect(peer.listSuggestions()).toHaveLength(0);
			expect(peer.pendingChanges()).toHaveLength(0);
		} finally {
			peer.destroy();
			ydoc.destroy();
		}
	});

	// ── P1-6: Streamed propose offset space offline ────────────────────────────
	test('P1-6: streamed multi-chunk propose maps logical offsets cleanly and converges to "goodbye world" on accept', () => {
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
		};
		const humanBackend = createCrdtBackend({ initial });
		const humanEditor = createEditor({
			backend: humanBackend,
			plugins: [
				richTextPlugin(),
				reviewPlugin({
					backend: humanBackend,
					user: { id: 'ada', name: 'Ada', color: '#2563eb' },
					mode: 'edit'
				})
			]
		});
		const review = getReviewController(humanEditor)!;

		const agentYdoc = new Y.Doc();
		Y.applyUpdate(agentYdoc, humanBackend.encodeState());
		const peer = createAgentPeer({
			room: 'p1-6-offline',
			ydoc: agentYdoc,
			actor: { id: 'claude-ai', name: 'Claude', color: '#7c3aed' },
			initialAccess: 'suggest'
		});

		try {
			// Chunk 1: replace "hello" with "good"
			const c1 = peer.propose(
				[{ op: 'replaceText', blockId: 'p1', offset: 0, length: 5, text: 'good' }],
				{ label: 'Streamed edit' }
			);
			expect(c1.ok).toBe(true);
			if (!c1.ok) throw new Error('expected chunk 1 to succeed');

			// agent.read() exposes logical text without deleted span ("good world", not "hellogood world")
			expect(blockText(peer.readBlock('p1'))).toBe('good world');
			expect(blockText(peer.read().children[0])).toBe('good world');

			// Chunk 2 (same suggestionId): insert "bye" right after "good" at logical offset 4
			const c2 = peer.propose([{ op: 'insertText', blockId: 'p1', offset: 4, text: 'bye' }], {
				suggestionId: c1.suggestionId
			});
			expect(c2).toMatchObject({ ok: true, suggestionId: c1.suggestionId });

			// agent.read() matches logical text "goodbye world" (NOT "byegood world")
			expect(blockText(peer.readBlock('p1'))).toBe('goodbye world');
			expect(blockText(peer.read().children[0])).toBe('goodbye world');

			// Sync to human reviewer and accept
			syncYDocs(humanBackend.ydoc, agentYdoc);
			expect(review.baseJSON()).toEqual(initial);
			expect(review.accept(c1.suggestionId)).toBe(true);
			syncYDocs(humanBackend.ydoc, agentYdoc);

			expect(humanEditor.doc.textOf('p1')).toBe('goodbye world');
			expect(blockText(peer.readBlock('p1'))).toBe('goodbye world');
			expect(peer.pendingChanges()).toHaveLength(0);
		} finally {
			peer.destroy();
			agentYdoc.destroy();
			humanEditor.destroy();
			humanBackend.destroy();
		}
	});

	// ── P1-7: Empty stream / empty finish() ────────────────────────────────────
	describe('P1-7: empty stream cannot delete blocks and finish() settles as rejected', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] empty stream acceptAll(), stream.accept(), and stream.finish() keep block intact`, () => {
				const initial: JsonDoc = {
					children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'Keep me' }] }]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					const s = ai.stream({ kind: 'blocks', blockIds: ['p'] });
					expect(ai.get(s.id)?.status).toBe('streaming');

					// acceptAll() while empty returns 0 and leaves block intact
					expect(ai.acceptAll()).toBe(0);
					expect(editor.doc.toJSON()).toEqual(initial);

					// stream.accept() while empty returns false and leaves block intact
					expect(s.accept()).toBe(false);
					expect(editor.doc.toJSON()).toEqual(initial);

					// stream.finish() while empty marks status 'rejected' (NOT 'ready')
					s.finish();
					expect(ai.get(s.id)?.status).toBe('rejected');
					expect(ai.list()).toHaveLength(0);
					expect(s.accept()).toBe(false);
					expect(ai.accept(s.id)).toBe(false);
					expect(editor.doc.toJSON()).toEqual(initial);
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});

			test(`[${kind}] whitespace-only streams ('\\n', '\\n\\n', '   ', ' \\n ') cannot delete blocks and finish() settles as rejected`, () => {
				const initial: JsonDoc = {
					children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'Keep me' }] }]
				};
				for (const payload of ['\n', '\n\n', '   ', ' \n '] as const) {
					const { editor } = makeEditor(kind, initial);
					const ai = createProposals(editor);
					try {
						const s = ai.stream({ kind: 'blocks', blockIds: ['p'] });
						s.append(payload);

						expect(s.accept(), `accept while streaming ${JSON.stringify(payload)}`).toBe(false);
						expect(editor.doc.toJSON()).toEqual(initial);

						expect(ai.acceptAll(), `acceptAll while streaming ${JSON.stringify(payload)}`).toBe(0);
						expect(editor.doc.toJSON()).toEqual(initial);

						s.finish();
						expect(ai.get(s.id)?.status).toBe('rejected');
						expect(ai.acceptAll()).toBe(0);
						expect(s.accept()).toBe(false);
						expect(editor.doc.toJSON()).toEqual(initial);
					} finally {
						ai.destroy();
						editor.destroy();
					}
				}
			});
		}
	});

	// ── Round-2 Blocker 3: read() / apply() offset & expect parity after propose
	describe('Round-2 Blocker 3: agent read() / apply() offset and expect parity after propose()', () => {
		test('write agent apply() insertText with expect after propose() converges cleanly on both accept and reject', () => {
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello world' }] }]
			};
			for (const action of ['accept', 'reject'] as const) {
				const humanBackend = createCrdtBackend({ initial });
				const humanEditor = createEditor({
					backend: humanBackend,
					plugins: [
						richTextPlugin(),
						reviewPlugin({
							backend: humanBackend,
							user: { id: 'ada', name: 'Ada', color: '#2563eb' },
							mode: 'edit'
						})
					]
				});
				const review = getReviewController(humanEditor)!;

				const agentYdoc = new Y.Doc();
				Y.applyUpdate(agentYdoc, humanBackend.encodeState());
				const peer = createAgentPeer({
					room: `r2-b3-insert-${action}`,
					ydoc: agentYdoc,
					actor: { id: 'claude-ai', name: 'Claude' },
					initialAccess: 'write'
				});

				try {
					const prop = peer.propose([
						{ op: 'replaceText', blockId: 'p1', offset: 0, length: 5, text: 'good' }
					]);
					expect(prop.ok).toBe(true);
					if (!prop.ok) throw new Error('expected propose to succeed');

					// read() and readBlock('p1') reflect the agent's logical view ('good world')
					expect(blockText(peer.read().children[0])).toBe('good world');
					expect(blockText(peer.readBlock('p1'))).toBe('good world');

					// apply() uses the same logical offset space and expect text as read()
					const applied = peer.apply([{ op: 'insertText', blockId: 'p1', offset: 10, text: '!' }], {
						expect: { blockId: 'p1', text: 'good world' }
					});
					expect(applied).toMatchObject({ ok: true });
					expect(blockText(peer.readBlock('p1'))).toBe('good world!');

					syncYDocs(humanBackend.ydoc, agentYdoc);
					if (action === 'accept') {
						expect(review.accept(prop.suggestionId)).toBe(true);
						syncYDocs(humanBackend.ydoc, agentYdoc);
						expect(humanEditor.doc.textOf('p1')).toBe('good world!');
						expect(blockText(peer.readBlock('p1'))).toBe('good world!');
					} else {
						expect(review.reject(prop.suggestionId)).toBe(true);
						syncYDocs(humanBackend.ydoc, agentYdoc);
						expect(humanEditor.doc.textOf('p1')).toBe('hello world!');
						expect(blockText(peer.readBlock('p1'))).toBe('hello world!');
					}
				} finally {
					peer.destroy();
					agentYdoc.destroy();
					humanEditor.destroy();
					humanBackend.destroy();
				}
			}
		});

		test('write agent apply() replaceText spanning [2, 8) with pending deletions before and inside [2, 8) converges cleanly on accept and reject', () => {
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello big world' }] }]
			};
			for (const action of ['accept', 'reject'] as const) {
				const humanBackend = createCrdtBackend({ initial });
				const humanEditor = createEditor({
					backend: humanBackend,
					plugins: [
						richTextPlugin(),
						reviewPlugin({
							backend: humanBackend,
							user: { id: 'ada', name: 'Ada', color: '#2563eb' },
							mode: 'edit'
						})
					]
				});
				const review = getReviewController(humanEditor)!;

				const agentYdoc = new Y.Doc();
				Y.applyUpdate(agentYdoc, humanBackend.encodeState());
				const peer = createAgentPeer({
					room: `r2-b3-replace-${action}`,
					ydoc: agentYdoc,
					actor: { id: 'claude-ai', name: 'Claude' },
					initialAccess: 'write'
				});

				try {
					// Pending deletions: 'he' before [2, 8) and 'big ' inside [2, 8) -> logical 'llo world'
					const prop = peer.propose([
						{ op: 'deleteText', blockId: 'p1', offset: 0, length: 2 },
						{ op: 'deleteText', blockId: 'p1', offset: 4, length: 4 }
					]);
					expect(prop.ok).toBe(true);
					if (!prop.ok) throw new Error('expected propose to succeed');
					expect(blockText(peer.readBlock('p1'))).toBe('llo world');

					// Replace logical [2, 8) ('o worl') with 'X' -> logical 'llXd', preserving both pending deletions
					const applied = peer.apply(
						[{ op: 'replaceText', blockId: 'p1', offset: 2, length: 6, text: 'X' }],
						{ expect: { blockId: 'p1', text: 'llo world' } }
					);
					expect(applied).toMatchObject({ ok: true });
					expect(blockText(peer.readBlock('p1'))).toBe('llXd');

					syncYDocs(humanBackend.ydoc, agentYdoc);
					if (action === 'accept') {
						expect(review.accept(prop.suggestionId)).toBe(true);
						syncYDocs(humanBackend.ydoc, agentYdoc);
						expect(humanEditor.doc.textOf('p1')).toBe('llXd');
						expect(blockText(peer.readBlock('p1'))).toBe('llXd');
					} else {
						expect(review.reject(prop.suggestionId)).toBe(true);
						syncYDocs(humanBackend.ydoc, agentYdoc);
						expect(humanEditor.doc.textOf('p1')).toBe('hellbig Xd');
						expect(blockText(peer.readBlock('p1'))).toBe('hellbig Xd');
					}
				} finally {
					peer.destroy();
					agentYdoc.destroy();
					humanEditor.destroy();
					humanBackend.destroy();
				}
			}
		});
	});

	// ── P1-8: Inline range accept preserves marks, links, comment anchors & atoms
	describe('P1-8: inline range accept preserves existing marks, links, comment anchors, and inline atoms', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] editing tail of block preserves link, comment:t1 mark, and inline mention atom; bolding commented word keeps comment mark`, () => {
				const mentionAtom = {
					atom: true as const,
					id: 'm1',
					type: 'mention',
					data: { id: 'u1', label: 'mention' }
				};
				const initial: JsonDoc = {
					children: [
						{
							id: 'p1',
							type: 'paragraph',
							runs: [
								{ text: 'See ' },
								{ text: 'docs', marks: { link: 'https://example.com', 'comment:t1': true } },
								{ text: ' by ' },
								mentionAtom,
								{ text: ' plz' }
							]
						},
						{
							id: 'p2',
							type: 'paragraph',
							runs: [
								{ text: 'Say ' },
								{ text: 'hello', marks: { 'comment:t1': true } },
								{ text: ' now' }
							]
						}
					]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					// Full-block range edit changing only "plz" -> "please" (without re-specifying marks/atoms)
					const p1Len = editor.doc.lengthOf('p1');
					const prop1 = ai.propose(
						{ kind: 'range', blockId: 'p1', start: 0, end: p1Len },
						'See docs by \uFFFC please'
					);
					expect(ai.accept(prop1.id)).toBe(true);

					const runs1 = editor.doc.block('p1')!.runs;
					expect(runsText(runs1)).toBe('See docs by \uFFFC please');

					const docsRun = runs1.find((r) => !('atom' in r) && r.text === 'docs');
					expect(docsRun).toBeDefined();
					if (docsRun && !('atom' in docsRun)) {
						expect(docsRun.marks?.link).toBe('https://example.com');
						expect(docsRun.marks?.['comment:t1']).toBe(true);
					}

					const atomRun = runs1.find((r) => 'atom' in r);
					expect(atomRun).toEqual(mentionAtom);

					// Proposing bold on an existing commented word preserves comment:t1 while adding bold
					const prop2 = ai.propose(
						{ kind: 'range', blockId: 'p2', start: 0, end: editor.doc.lengthOf('p2') },
						'Say **hello** now'
					);
					expect(ai.accept(prop2.id)).toBe(true);

					const runs2 = editor.doc.block('p2')!.runs;
					expect(runsText(runs2)).toBe('Say hello now');
					const helloRun = runs2.find((r) => !('atom' in r) && r.text === 'hello');
					expect(helloRun).toBeDefined();
					if (helloRun && !('atom' in helloRun)) {
						expect(helloRun.marks?.bold).toBe(true);
						expect(helloRun.marks?.['comment:t1']).toBe(true);
					}
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});
		}
	});

	// ── P1-9: Deep stale detection ─────────────────────────────────────────────
	describe('P1-9: deep stale detection on children, inline marks, and block data', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] marks proposals stale when toggle children, range marks, or block.data mutate`, () => {
				const initial: JsonDoc = {
					children: [
						{
							id: 't',
							type: 'toggle',
							runs: [{ text: 'Section' }],
							children: [{ id: 'c1', type: 'paragraph', runs: [{ text: 'Original child' }] }]
						},
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] },
						{ id: 'p2', type: 'paragraph', runs: [{ text: 'Link target' }] },
						{ id: 'p3', type: 'paragraph', data: { align: 'left' }, runs: [{ text: 'Data block' }] }
					]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					// 1. blocks: ['t'] on toggle — user adds child inside t
					const pToggle = ai.propose({ kind: 'blocks', blockIds: ['t'] }, 'Replaced toggle');
					editor.transact((tx) => {
						tx.insert('t', 1, [
							{ id: 'c2', type: 'paragraph', runs: [{ text: 'User added child' }] }
						]);
					});
					expect(ai.get(pToggle.id)?.stale).toBe(true);
					expect(ai.get(pToggle.id)?.status).toBe('stale');
					expect(ai.accept(pToggle.id)).toBe(false);
					expect(editor.doc.block('c2')).toBeDefined();
					expect(editor.doc.textOf('c2')).toBe('User added child');

					// 2a. range proposal — user toggles bold inside range without changing plain text
					const pBold = ai.propose({ kind: 'range', blockId: 'p1', start: 0, end: 5 }, 'Hi');
					editor.transact((tx) => {
						tx.format('p1', 0, 5, { bold: true });
					});
					expect(ai.get(pBold.id)?.stale).toBe(true);
					expect(ai.accept(pBold.id)).toBe(false);
					expect(editor.doc.textOf('p1')).toBe('Hello world');

					// 2b. range proposal — user adds link mark inside range without changing plain text
					const pLink = ai.propose({ kind: 'range', blockId: 'p2', start: 0, end: 4 }, 'Href');
					editor.transact((tx) => {
						tx.format('p2', 0, 4, { link: 'https://example.com' });
					});
					expect(ai.get(pLink.id)?.stale).toBe(true);
					expect(ai.accept(pLink.id)).toBe(false);
					expect(editor.doc.textOf('p2')).toBe('Link target');

					// 3. blocks proposal — user updates block.data without changing text
					const pData = ai.propose({ kind: 'blocks', blockIds: ['p3'] }, 'Overwritten');
					editor.transact((tx) => {
						tx.patch('p3', { data: { align: 'center' } });
					});
					expect(ai.get(pData.id)?.stale).toBe(true);
					expect(ai.accept(pData.id)).toBe(false);
					expect(editor.doc.textOf('p3')).toBe('Data block');
					expect(editor.doc.block('p3')?.data.align).toBe('center');
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});

			test(`[${kind}] marks blocks proposal stale when targeted siblings are reordered or separated`, () => {
				const initial: JsonDoc = {
					children: [
						{ id: 'a', type: 'paragraph', runs: [{ text: 'Alpha' }] },
						{ id: 'b', type: 'paragraph', runs: [{ text: 'Beta' }] },
						{ id: 'c', type: 'paragraph', runs: [{ text: 'Gamma' }] }
					]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					const prop = ai.propose({ kind: 'blocks', blockIds: ['a', 'b'] }, 'Combined');
					expect(ai.get(prop.id)?.stale).toBe(false);

					// Move 'b' before 'a' -> order becomes ['b', 'a', 'c']
					editor.transact((tx) => {
						tx.move(['b'], null, 0);
					});
					expect(editor.doc.order()).toEqual(['b', 'a', 'c']);
					expect(ai.get(prop.id)?.stale).toBe(true);
					expect(ai.get(prop.id)?.status).toBe('stale');
					expect(ai.accept(prop.id)).toBe(false);
					expect(editor.doc.order()).toEqual(['b', 'a', 'c']);
					expect(editor.doc.textOf('a')).toBe('Alpha');
					expect(editor.doc.textOf('b')).toBe('Beta');

					// Also verify moving 'c' between 'b' and 'a' invalidates blocks: ['b', 'a']
					const prop2 = ai.propose({ kind: 'blocks', blockIds: ['b', 'a'] }, 'Combined 2');
					editor.transact((tx) => {
						tx.move(['c'], null, 1);
					});
					expect(editor.doc.order()).toEqual(['b', 'c', 'a']);
					expect(ai.get(prop2.id)?.stale).toBe(true);
					expect(ai.accept(prop2.id)).toBe(false);
					expect(editor.doc.order()).toEqual(['b', 'c', 'a']);
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});
		}
	});

	// ── P1-10: Table & columns placement validation on BOTH Local and CRDT ─────
	describe('P1-10: table and columns placement validation on Local and CRDT', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] refuses invalid multi-block tableCell range, cell/column replacement, and paragraph after tableRow`, () => {
				const initial: JsonDoc = {
					children: [
						{
							id: 'tbl',
							type: 'table',
							data: { columns: [{ id: 'c0' }, { id: 'c1' }] },
							children: [
								{
									id: 'tr1',
									type: 'tableRow',
									children: [
										{ id: 'tc1', type: 'tableCell', runs: [{ text: 'Cell 1' }] },
										{ id: 'tc2', type: 'tableCell', runs: [{ text: 'Cell 2' }] }
									]
								}
							]
						},
						{
							id: 'cols',
							type: 'columns',
							data: { count: 2 },
							children: [
								{
									id: 'col1',
									type: 'column',
									children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: 'Left' }] }]
								},
								{
									id: 'col2',
									type: 'column',
									children: [{ id: 'cp2', type: 'paragraph', runs: [{ text: 'Right' }] }]
								}
							]
						}
					]
				};
				const { editor } = makeEditor(kind, initial, [tablePlugin(), columnsPlugin(), aiPlugin()]);
				const ai = getProposals(editor)!;
				try {
					const before = editor.doc.toJSON();

					// 1. Multi-block range inside a tableCell
					const p1 = ai.propose(
						{ kind: 'range', blockId: 'tc1', start: 0, end: 6 },
						'First\n\nSecond'
					);
					expect(ai.accept(p1.id)).toBe(false);
					expect(editor.doc.toJSON()).toEqual(before);

					// 2. blocks: [cell] replaced with paragraph
					const p2 = ai.propose({ kind: 'blocks', blockIds: ['tc1'] }, [
						{ type: 'paragraph', runs: [{ text: 'Not a cell' }] }
					]);
					expect(ai.accept(p2.id)).toBe(false);
					expect(editor.doc.toJSON()).toEqual(before);

					// 3. after: row inserting paragraph
					const p3 = ai.propose({ kind: 'after', blockId: 'tr1' }, [
						{ type: 'paragraph', runs: [{ text: 'Not a row' }] }
					]);
					expect(ai.accept(p3.id)).toBe(false);
					expect(editor.doc.toJSON()).toEqual(before);

					// 4. blocks: [column] replaced with paragraph
					const p4 = ai.propose({ kind: 'blocks', blockIds: ['col1'] }, [
						{ type: 'paragraph', runs: [{ text: 'Not a column' }] }
					]);
					expect(ai.accept(p4.id)).toBe(false);
					expect(editor.doc.toJSON()).toEqual(before);
				} finally {
					editor.destroy();
				}
			});
		}
	});

	// ── P2: Edge whitespace, code-block range, id reuse, onUpdate, no-op propose
	describe('P2: edge whitespace, code-block range, id reuse, onUpdate isolation, and no-op propose', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] preserves leading/trailing whitespace in range proposals and raw newlines/syntax in code blocks`, () => {
				const initial: JsonDoc = {
					children: [
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] },
						{ id: 'p2', type: 'paragraph', runs: [{ text: 'one two three' }] },
						{ id: 'c1', type: 'code', data: { language: 'ts' }, runs: [{ text: 'const a = 1;' }] }
					]
				};
				const { editor } = makeEditor(kind, initial, [codePlugin()]);
				const ai = createProposals(editor);
				try {
					// Leading space preserved across streamed chunks
					const s = ai.stream({ kind: 'range', blockId: 'p1', start: 5, end: 5 });
					s.append(' wor');
					s.append('ld');
					s.finish();
					expect(s.accept()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('Hello world');

					// Trailing space preserved in range replacement
					const pTrail = ai.propose({ kind: 'range', blockId: 'p2', start: 4, end: 8 }, '2 ');
					expect(ai.accept(pTrail.id)).toBe(true);
					expect(editor.doc.textOf('p2')).toBe('one 2 three');

					// Code-block range preserves raw newline and literal *b* without italicizing
					const pCode = ai.propose(
						{ kind: 'range', blockId: 'c1', start: 0, end: editor.doc.lengthOf('c1') },
						'const a = *b*;\nconst c = 3;'
					);
					expect(ai.accept(pCode.id)).toBe(true);
					const codeBlock = editor.doc.block('c1')!;
					expect(codeBlock.type).toBe('code');
					expect(editor.doc.textOf('c1')).toBe('const a = *b*;\nconst c = 3;');
					for (const r of codeBlock.runs) {
						if (!('atom' in r)) expect(r.marks?.italic).toBeFalsy();
					}
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});
		}

		test('reusing an existing proposal id turns the superseded stream handle into a no-op', () => {
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }]
			};
			const { editor } = makeEditor('local', initial);
			const ai = createProposals(editor);
			try {
				const oldStream = ai.stream(
					{ kind: 'range', blockId: 'p1', start: 0, end: 5 },
					{ id: 'shared-id' }
				);
				oldStream.append('OLD');

				const newStream = ai.stream(
					{ kind: 'range', blockId: 'p1', start: 0, end: 5 },
					{ id: 'shared-id' }
				);
				newStream.append('NEW');

				// Every method on oldStream must be a no-op now
				oldStream.append('LATE');
				oldStream.set('EVIL');
				oldStream.finish();
				oldStream.abort();
				expect(oldStream.reject()).toBe(false);
				expect(oldStream.accept()).toBe(false);

				expect(ai.get('shared-id')?.status).toBe('streaming');
				expect(ai.get('shared-id')?.markdown).toBe('NEW');

				newStream.finish();
				expect(newStream.accept()).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('NEW');
			} finally {
				ai.destroy();
				editor.destroy();
			}
		});

		test('no-op propose returns { ok: false } with zero leaked records, and throwing onUpdate listener does not escape apply()', () => {
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }]
			};
			const healthyListener = vi.fn();
			const { peer, ydoc } = makeAgentWithDoc(initial, {
				access: 'write',
				onUpdate: () => {
					throw new Error('boom from options.onUpdate');
				}
			});
			peer.onUpdate(() => {
				throw new Error('boom from peer.onUpdate');
			});
			peer.onUpdate(healthyListener);

			try {
				// No-op propose calls leak zero suggestion records
				expect(peer.propose([])).toMatchObject({ ok: false });
				expect(
					peer.propose([{ op: 'deleteText', blockId: 'p1', offset: 0, length: 0 }])
				).toMatchObject({ ok: false });
				expect(
					peer.propose([{ op: 'insertText', blockId: 'p1', offset: 0, text: '' }])
				).toMatchObject({ ok: false });
				expect(peer.listSuggestions()).toHaveLength(0);
				expect(peer.pendingChanges()).toHaveLength(0);

				// Throwing onUpdate listeners do not escape peer.apply() and healthy listeners still fire
				const res = peer.apply([{ op: 'insertText', blockId: 'p1', offset: 5, text: '!' }]);
				expect(res.ok).toBe(true);
				expect(blockText(peer.readBlock('p1'))).toBe('hello!');
				expect(healthyListener).toHaveBeenCalled();
			} finally {
				peer.destroy();
				ydoc.destroy();
			}
		});
	});

	// ── All 7 Mutation-Check Assertions Opus flagged ───────────────────────────
	describe('Mutation-check assertions', () => {
		for (const kind of BACKENDS) {
			test(`[${kind}] #1: accept() and acceptAll() on editor.readonly === true return false / 0 without mutating`, () => {
				const initial: JsonDoc = {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Locked text' }] }]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					const prop = ai.propose({ kind: 'range', blockId: 'p1', start: 0, end: 6 }, 'Unlocked');
					editor.readonly = true;

					expect(ai.accept(prop.id)).toBe(false);
					expect(ai.acceptAll()).toBe(0);
					expect(editor.doc.toJSON()).toEqual(initial);
					expect(ai.get(prop.id)?.status).toBe('ready');
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});

			test(`[${kind}] #2: both pre- and post-stopCapturing() boundaries isolate accept() as its own 1-step undo`, () => {
				const initial: JsonDoc = {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '' }] }]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					// Part A: user typing ('user' origin) -> two consecutive contiguous accepts -> user typing
					editor.setSelection(caret('p1', 0));
					expect(insertText(editor, 'A')).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('A');

					const p1 = ai.propose({ kind: 'range', blockId: 'p1', start: 1, end: 1 }, 'B');
					expect(ai.accept(p1.id)).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('AB');

					const p2 = ai.propose({ kind: 'range', blockId: 'p1', start: 2, end: 2 }, 'D');
					expect(ai.accept(p2.id)).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('ABD');

					editor.setSelection(caret('p1', 3));
					expect(insertText(editor, 'C')).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('ABDC');

					// 4 distinct undo steps: reverts 'C', then p2 ('D'), then p1 ('B'), then 'A'
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('ABD');
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('AB');
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('A');
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('');

					// Part B: same-origin ('ai-accept') contiguous inserts immediately before and after accept()
					// kills removing EITHER the pre-accept stopCapturing() OR the post-accept stopCapturing() alone!
					editor.transact((tx) => tx.splice('p1', 0, 0, '0'), 'ai-accept');
					expect(editor.doc.textOf('p1')).toBe('0');

					const pMid = ai.propose({ kind: 'range', blockId: 'p1', start: 1, end: 1 }, '1');
					expect(ai.accept(pMid.id)).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('01');

					editor.transact((tx) => tx.splice('p1', 2, 0, '2'), 'ai-accept');
					expect(editor.doc.textOf('p1')).toBe('012');

					// 1st undo reverts ONLY '2' (proves post-accept stopCapturing)
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('01');

					// 2nd undo reverts ONLY '1' (proves pre-accept stopCapturing)
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('0');

					// 3rd undo reverts ONLY '0'
					expect(editor.undo()).toBe(true);
					expect(editor.doc.textOf('p1')).toBe('');
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});

			test(`[${kind}] #3: acceptAll() accepts same-block and structural proposals in strict reverse order`, () => {
				const initial: JsonDoc = {
					children: [
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'foo bar' }] },
						{ id: 'p2', type: 'paragraph', runs: [{ text: 'foo bar' }] },
						{ id: 'p3', type: 'paragraph', runs: [{ text: 'Replace me' }] },
						{ id: 'p4', type: 'paragraph', runs: [{ text: 'abc' }] }
					]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					// 1. Multi-block range at [0, 3) + inline range at [4, 7) on the SAME block:
					// reverse order runs [4, 7) BEFORE [0, 3) removes p1; forward order would lose 'BAR'!
					ai.propose({ kind: 'range', blockId: 'p1', start: 0, end: 3 }, 'Line1\n\nLine2');
					ai.propose({ kind: 'range', blockId: 'p1', start: 4, end: 7 }, 'BAR');

					// 2. Length-changing edits created in forward order
					ai.propose({ kind: 'range', blockId: 'p2', start: 0, end: 3 }, 'FOOOOO');
					ai.propose({ kind: 'range', blockId: 'p2', start: 4, end: 7 }, 'BAR!');

					// 3. blocks: ['p3'] + after: 'p3' on the SAME block:
					// reverse order runs 'after' BEFORE 'blocks' removes p3; forward order would stale 'after'!
					ai.propose({ kind: 'blocks', blockIds: ['p3'] }, 'Replaced');
					ai.propose({ kind: 'after', blockId: 'p3' }, 'After');

					// 4. Two proposals on 'abc' at insertion points [1, 1) and [3, 3) (same block, reverse offset order)
					ai.propose({ kind: 'range', blockId: 'p4', start: 1, end: 1 }, 'X');
					ai.propose({ kind: 'range', blockId: 'p4', start: 3, end: 3 }, 'Y');

					expect(ai.acceptAll()).toBe(8);
					expect(editor.doc.order().map((id) => editor.doc.textOf(id))).toEqual([
						'Line1',
						'Line2',
						' BAR',
						'FOOOOO BAR!',
						'Replaced',
						'After',
						'aXbcY'
					]);

					// 5. Two proposals at the exact SAME insertion point [1, 1) on 'abc' remain deterministic
					editor.transact((tx) => {
						tx.insert(null, editor.doc.children(null).length, [
							{ id: 'p5', type: 'paragraph', runs: [{ text: 'abc' }] }
						]);
					});
					ai.propose({ kind: 'range', blockId: 'p5', start: 1, end: 1 }, 'X');
					ai.propose({ kind: 'range', blockId: 'p5', start: 1, end: 1 }, 'Y');
					expect(ai.acceptAll()).toBe(2);
					expect(editor.doc.textOf('p5')).toBe('aYXbc');
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});

			test(`[${kind}] #4: full-range replacement on a parent block preserves existing children`, () => {
				const initial: JsonDoc = {
					children: [
						{
							id: 't1',
							type: 'toggle',
							runs: [{ text: 'Parent' }],
							children: [{ id: 'c1', type: 'paragraph', runs: [{ text: 'Child 1' }] }]
						},
						{
							id: 't2',
							type: 'bullet',
							runs: [{ text: 'Bullet' }],
							children: [{ id: 'c2', type: 'paragraph', runs: [{ text: 'Nested bullet child' }] }]
						}
					]
				};
				const { editor } = makeEditor(kind, initial);
				const ai = createProposals(editor);
				try {
					// Inline full-range replacement keeps child under toggle
					const p1 = ai.propose({ kind: 'range', blockId: 't1', start: 0, end: 6 }, 'New Parent');
					expect(ai.accept(p1.id)).toBe(true);
					expect(editor.doc.textOf('t1')).toBe('New Parent');
					expect(editor.doc.children('t1')).toEqual(['c1']);
					expect(editor.doc.textOf('c1')).toBe('Child 1');

					// Structural (block-replacing) full-range replacement keeps child alive via keepChildren
					const p2 = ai.propose(
						{ kind: 'range', blockId: 't2', start: 0, end: 6 },
						'## Promoted Heading'
					);
					expect(ai.accept(p2.id)).toBe(true);
					expect(editor.doc.block('c2')).toBeDefined();
					expect(editor.doc.textOf('c2')).toBe('Nested bullet child');
				} finally {
					ai.destroy();
					editor.destroy();
				}
			});
		}

		test('#5: reusing another writer suggestionId in agent.propose() returns refused without writing or reusing their writer clientId', () => {
			const initial: JsonDoc = {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared doc' }] }]
			};
			const { peer: peerA, ydoc: docA } = makeAgentWithDoc(initial, {
				actor: { id: 'agent-a', name: 'Agent A' },
				access: 'suggest'
			});
			const docB = new Y.Doc();
			Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
			const peerB = createAgentPeer({
				room: 'opus-r1-room',
				ydoc: docB,
				actor: { id: 'agent-b', name: 'Agent B' },
				initialAccess: 'suggest'
			});

			try {
				const aRes = peerA.propose([{ op: 'insertText', blockId: 'p1', offset: 10, text: ' A' }], {
					label: 'From A'
				});
				expect(aRes.ok).toBe(true);
				if (!aRes.ok) throw new Error('expected peerA propose to succeed');

				syncYDocs(docA, docB);
				const stateBefore = Y.encodeStateAsUpdate(docB);
				const changesBefore = peerB.pendingChanges();

				// Peer B attempts to append into Peer A's suggestionId
				const hijack = peerB.propose(
					[{ op: 'insertText', blockId: 'p1', offset: 0, text: 'HIJACK ' }],
					{ suggestionId: aRes.suggestionId }
				);
				expect(hijack).toMatchObject({ ok: false, reason: 'refused' });

				// Zero mutations written and Peer A's suggestion is untouched
				expect(Y.encodeStateAsUpdate(docB)).toEqual(stateBefore);
				expect(peerB.pendingChanges()).toEqual(changesBefore);
				expect(blockText(peerB.readBlock('p1'))).toBe('Shared doc A');

				// A subsequent legitimate proposal from Peer B must use its own writer clientID, not Peer A's
				const bOwn = peerB.propose([{ op: 'insertText', blockId: 'p1', offset: 0, text: 'B: ' }], {
					label: 'From B'
				});
				expect(bOwn.ok).toBe(true);
				if (!bOwn.ok) throw new Error('expected peerB own propose to succeed');
				const inspectFacade = bindEdytorDoc(Y).create(asEngineDoc(docB));
				const inspectSuggest = suggestionsOf(inspectFacade);
				try {
					const recs = inspectSuggest.records();
					const recA = recs.find((r) => r.id === aRes.suggestionId);
					const recB = recs.find((r) => r.id === bOwn.suggestionId);
					expect(recA?.writer).toBeTypeOf('number');
					expect(recB?.writer).toBeTypeOf('number');
					expect(recB?.writer).not.toBe(recA?.writer);
				} finally {
					inspectSuggest.dispose();
					inspectFacade.dispose();
				}
			} finally {
				peerA.destroy();
				peerB.destroy();
				docA.destroy();
				docB.destroy();
			}
		});

		test('#6: multi-op propose() with deleteText + splitBlock + insertText accurately maps keptSpans and splitKept onto right split half', () => {
			const cases: ReadonlyArray<{
				readonly name: string;
				readonly text: string;
				readonly ops: readonly AgentOp[];
				readonly expectedP1: string;
				readonly expectedP2: string;
			}> = [
				{
					name: 'kept-left',
					text: 'hello world',
					ops: [
						{ op: 'deleteText', blockId: 'p1', offset: 0, length: 6 },
						{ op: 'splitBlock', blockId: 'p1', offset: 2, newId: 'p2' },
						{ op: 'insertText', blockId: 'p2', offset: 3, text: '!' }
					],
					expectedP1: 'wo',
					expectedP2: 'rld!'
				},
				{
					// Pending deletion 'big ' at display [6, 4) moves onto right split half p2 at [4, 4);
					// without splitKept, insertText('p2', 9, '!') would land at display 9 ('llo w!orld') instead of logical end ('llo world!')!
					name: 'kept-right',
					text: 'hello big world',
					ops: [
						{ op: 'deleteText', blockId: 'p1', offset: 6, length: 4 },
						{ op: 'splitBlock', blockId: 'p1', offset: 2, newId: 'p2' },
						{ op: 'insertText', blockId: 'p2', offset: 9, text: '!' }
					],
					expectedP1: 'he',
					expectedP2: 'llo world!'
				}
			];

			for (const tc of cases) {
				const initial: JsonDoc = {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: tc.text }] }]
				};
				for (const action of ['accept', 'reject'] as const) {
					const humanBackend = createCrdtBackend({ initial });
					const humanEditor = createEditor({
						backend: humanBackend,
						plugins: [
							richTextPlugin(),
							reviewPlugin({
								backend: humanBackend,
								user: { id: 'ada', name: 'Ada', color: '#2563eb' },
								mode: 'edit'
							})
						]
					});
					const review = getReviewController(humanEditor)!;

					const agentYdoc = new Y.Doc();
					Y.applyUpdate(agentYdoc, humanBackend.encodeState());
					const peer = createAgentPeer({
						room: `p1-6-split-${tc.name}-${action}`,
						ydoc: agentYdoc,
						actor: { id: 'claude-ai', name: 'Claude' },
						initialAccess: 'suggest'
					});

					try {
						const res = peer.propose(tc.ops, { label: `Multi-op split (${tc.name})` });
						expect(res.ok, `${tc.name}/${action}`).toBe(true);
						if (!res.ok) throw new Error('expected multi-op propose to succeed');

						expect(blockText(peer.readBlock('p1'))).toBe(tc.expectedP1);
						expect(blockText(peer.readBlock('p2'))).toBe(tc.expectedP2);

						syncYDocs(humanBackend.ydoc, agentYdoc);
						expect(review.baseJSON()).toEqual(initial);

						if (action === 'accept') {
							expect(review.accept(res.suggestionId)).toBe(true);
							syncYDocs(humanBackend.ydoc, agentYdoc);
							expect(humanEditor.doc.order()).toEqual(['p1', 'p2']);
							expect(humanEditor.doc.textOf('p1')).toBe(tc.expectedP1);
							expect(humanEditor.doc.textOf('p2')).toBe(tc.expectedP2);
							expect(blockText(peer.readBlock('p1'))).toBe(tc.expectedP1);
							expect(blockText(peer.readBlock('p2'))).toBe(tc.expectedP2);
						} else {
							expect(review.reject(res.suggestionId)).toBe(true);
							syncYDocs(humanBackend.ydoc, agentYdoc);
							expect(humanEditor.doc.toJSON()).toEqual(initial);
							expect(peer.read()).toEqual(initial);
						}
					} finally {
						peer.destroy();
						agentYdoc.destroy();
						humanEditor.destroy();
						humanBackend.destroy();
					}
				}
			}
		});

		test('#7: agent.destroy() rejects pending ready and waitForSaved() cleanly', async () => {
			class HangingWebSocket {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readonly CONNECTING = 0;
				readonly OPEN = 1;
				readonly CLOSING = 2;
				readonly CLOSED = 3;
				binaryType = 'arraybuffer';
				readyState = 0;
				onopen: ((e: unknown) => void) | null = null;
				onclose: ((e: unknown) => void) | null = null;
				onerror: ((e: unknown) => void) | null = null;
				onmessage: ((e: unknown) => void) | null = null;
				constructor(readonly url: string) {}
				send() {}
				close() {
					this.readyState = 3;
				}
			}

			const peer = createAgentPeer({
				room: 'hang-room',
				url: 'wss://hang.test/rooms',
				actor: { id: 'ai-hang', name: 'Hang' },
				WebSocketPolyfill: HangingWebSocket as unknown as typeof WebSocket
			});

			const pendingReady = peer.ready;
			const pendingSaved = peer.waitForSaved(60_000);

			peer.destroy();

			await expect(pendingReady).rejects.toThrow(/destroyed/i);
			await expect(pendingSaved).rejects.toThrow(/destroyed/i);
			await expect(peer.waitForSaved()).rejects.toThrow(/destroyed/i);
		});

		test('P3: streamMarkdownBlocks strips empty text runs recursively (tables with empty cells, dividers, images, empty list items)', () => {
			const md = [
				'| A |  |',
				'| --- | --- |',
				'|  | B |',
				'',
				'---',
				'',
				'![photo](https://example.com/photo.png)',
				'',
				'- ',
				'- item'
			].join('\n');

			const blocks = streamMarkdownBlocks(md);
			expect(blocks.length).toBeGreaterThanOrEqual(3);

			let visited = 0;
			const assertNoEmptyTextRuns = (list: readonly BlockSpec[]) => {
				for (const b of list) {
					visited++;
					if (b.runs) {
						expect(b.runs.length).toBeGreaterThan(0);
						for (const r of b.runs) {
							if (!('atom' in r)) {
								expect(r.text.length, `block ${b.type} had empty text run`).toBeGreaterThan(0);
							}
						}
					}
					if (b.children) assertNoEmptyTextRuns(b.children);
				}
			};
			assertNoEmptyTextRuns(blocks);
			// Ensure nested table cells were actually inspected
			const table = blocks.find((b) => b.type === 'table');
			expect(table).toBeDefined();
			const emptyCell = table?.children?.[0]?.children?.[1];
			expect(emptyCell?.type).toBe('tableCell');
			expect(emptyCell?.runs).toBeUndefined();
			expect(visited).toBeGreaterThan(6);
		});
	});
});
