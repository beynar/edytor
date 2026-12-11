/**
 * This oracle owns Edytor v9.5's AI editing layer: code-point-safe diffing and
 * streaming markdown parsing (`diffText`, `streamMarkdownBlocks`), zero-mutation
 * local AI proposals (`createProposals`, `getProposals`, `aiPlugin`), and the
 * headless collaborative agent peer and JSON Schema tool suite (`createAgentPeer`,
 * `agentTools`). It owns `src/lib/ai/diff.ts`, `src/lib/ai/proposals.ts`, and
 * `src/lib/ai/agent.ts`.
 *
 * ```ts
 * diffText('🚀 old', '🚒 new') // → lossless parts with exact before-offsets, never splitting UTF-16 pairs
 * streamMarkdownBlocks('Hi **bol', { streaming: true }) // → holds back '**bol'; streaming: false matches full parse
 *
 * const ai = createProposals(editor); // → auto-attaches to portsOf(editor).decos; getProposals(editor) === ai
 * const s = ai.stream(target); s.append(chunk); s.finish(); // → zero doc/version/undo mutations; valid deco bounds
 * s.accept(); editor.undo(); // → atomic 1-step commit restored verbatim by one undo (Local & CRDT); false if stale
 *
 * const peer = createAgentPeer({ room, actor, initialAccess });
 * peer.apply(ops, { expect }) // → atomic write on match, zero writes on stale/non-write access
 * peer.propose(ops, { suggestionId, label }) // → CRDT suggestion with via: 'ai', synced & settled by reviewPlugin
 * agentTools(peer) // → 5 JSON-Schema tools that never throw on malformed LLM input
 * ```
 *
 * Why does a naive prefix/suffix diff corrupt emoji previews? Two astral characters
 * such as `🚀` (`\uD83D\uDE80`) and `🚒` (`\uD83D\uDE92`) share the same high
 * surrogate `\uD83D`, so a code-unit prefix loop stops mid-pair and emits lone
 * surrogates. In the proposal controller, streaming tokens must decorate the view
 * without touching `editor.doc` or leaking `LocalBackend` anchors once settled,
 * while accepting must fail closed whenever the baseline text changed or the target
 * block disappeared. On the agent peer, direct writes must obey `expect` and room
 * access atomically, while tracked suggestions must share the CRDT review record
 * format (`via: 'ai'`) so a human running `reviewPlugin` can accept or reject them
 * to exact convergence.
 *
 * Four moving parts govern the contract: the **token diff & streaming parser**
 * (`diffText` + `streamMarkdownBlocks`), the **proposal ledger** (anchored
 * outside `editor.doc` and projected via pull decorations), the **staleness &
 * commit gate** (baseline verification plus single-transaction `ai-accept`), and
 * the **agent CRDT peer** (dual `CrdtBackend` + `DocSuggest` facade with JSON
 * Schema validation in `agentTools`).
 *
 * Laws:
 * - For every pair of valid UTF-16 strings (including surrogate-pair emoji sharing
 *   high surrogates, ZWJ sequences, accented Latin, and CJK), `diffText(before,
 *   after)` reconstructs `before` from `equal`+`delete` parts and `after` from
 *   `equal`+`insert` parts with contiguous, exact `[beforeStart, beforeEnd]`
 *   bounds and zero split surrogate pairs; and `streamMarkdownBlocks` holds back
 *   unclosed trailing markers when `streaming: true` and matches full parsing when
 *   `streaming: false`.
 * - For every sequence of `stream`, `propose`, `append`, `set`, `finish`,
 *   `reject`, `abort`, and `rejectAll` operations over `range`, `blocks`, and
 *   `after` targets on both Local and CRDT backends (via `createProposals` or
 *   `aiPlugin`), `editor.version`, `editor.doc.toJSON()`, and `backend.canUndo`
 *   never change before `accept()`, every `collectBlockDecos` inline decoration
 *   satisfies `0 <= from <= to <= textOf(block).length`, and settling or
 *   destroying leaves zero anchors in `LocalBackend`.
 * - For every `range` (single- and multi-block), `blocks`, and `after` proposal
 *   on both Local and CRDT backends, mutating or deleting the target marks
 *   `proposal.stale === true` and makes `accept()` return `false` without mutating
 *   the doc; `editor.readonly = true` refuses `accept()`; and accepting a fresh
 *   proposal commits atomically so one `editor.undo()` restores the exact
 *   pre-accept `toJSON()` and one `editor.redo()` reapplies it.
 * - For every offline `createAgentPeer` history across room access levels, `apply`
 *   commits atomically on matching `expect` and writes nothing on stale `expect`
 *   or non-write access; `propose` records `via: 'ai'`, streams multiple chunks
 *   into one `suggestionId`, works on `'suggest'`/`'write'` and refuses
 *   `'comment'`/`'read'`; syncing with a human `reviewPlugin` peer exposes
 *   text/block/format changes with `via === 'ai'`, excludes pending AI edits from
 *   `baseJSON()`, and converges identically on `acceptAll()`/`rejectAll()`; and
 *   all 5 `agentTools` schemas have `type: 'object'` and never throw on malformed
 *   inputs.
 *
 * Law 1 verifies `diffText` against an independent UTF-16 reconstruction and
 * surrogate-boundary checker and verifies `streamMarkdownBlocks` against an
 * independent expected-holdback/parsed-structure model. Laws 2 and 3 run against
 * both `LocalBackend` and `CrdtBackend`, comparing step-by-step zero-mutation,
 * decoration bounds, anchor counts, staleness, and 1-step undo/redo round trips
 * against pure reference expectations. Law 4 runs an offline dual-YDoc loop with
 * an independent access/expect state machine and checks human `reviewPlugin`
 * convergence and malformed-input tool responses.
 *
 * Limits: Law 4 exercises offline `YDoc` sync rather than live WebSocket framing
 * or Durable Object admission (covered by `tests/do/` and `tests/hosted/`). Ghost
 * overlay DOM rendering is covered in `src/tests/v9/v95-ai-ghost.dom.test.ts`.
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import { agentTools, createAgentPeer, type AgentOp } from '../../lib/ai/agent.js';
import { diffText, streamMarkdownBlocks } from '../../lib/ai/diff.js';
import {
	aiPlugin,
	createProposals,
	getProposals,
	type ProposalStream,
	type ProposalTarget
} from '../../lib/ai/proposals.js';
import { deleteBlocks } from '../../lib/commands/blocks.js';
import { insertText } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend, portsOf, runsText } from '../../lib/core/local.js';
import { caret } from '../../lib/core/selection.js';
import type {
	Anchor,
	BlockDecorator,
	BlockId,
	BlockSpec,
	DocBackend,
	Editor,
	JsonDoc
} from '../../lib/core/types.js';
import { Y } from '../../lib/crdt/engine.js';
import { createCrdtBackend, type CrdtBackend } from '../../lib/crdt/v9/backend.js';
import type { RoomAccess } from '../../lib/crdt/v9/sync.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';
import { collectBlockDecos } from '../../lib/view/decorations.js';

// ── Shared pure helpers ─────────────────────────────────────────────────────

const canonicalObj = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(canonicalObj);
	if (v && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			const val = (v as Record<string, unknown>)[k];
			if (val !== undefined) out[k] = canonicalObj(val);
		}
		return out;
	}
	return v;
};

const canonicalJson = (doc: JsonDoc): string => JSON.stringify(canonicalObj(doc));

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Independent UTF-16 surrogate-pair boundary check (does not import production `isSurrSplit`). */
const splitsSurrogatePair = (s: string, index: number): boolean =>
	index > 0 &&
	index < s.length &&
	isHighSurrogate(s.charCodeAt(index - 1)) &&
	isLowSurrogate(s.charCodeAt(index));

/** True if `s` contains any unpaired UTF-16 surrogate code unit. */
const hasLoneSurrogate = (s: string): boolean => {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (isHighSurrogate(c)) {
			if (i + 1 >= s.length || !isLowSurrogate(s.charCodeAt(i + 1))) return true;
			i++;
		} else if (isLowSurrogate(c)) {
			return true;
		}
	}
	return false;
};

const checkAiDecoBounds = (ed: Editor): string | null => {
	const decos = portsOf(ed).decos as ReadonlySet<BlockDecorator> | undefined;
	for (const id of ed.doc.order()) {
		const blk = ed.doc.block(id);
		if (!blk) continue;
		const text = ed.doc.textOf(id);
		const max = text.length;
		const collected = collectBlockDecos(blk, decos);
		if (!collected) continue;
		for (const d of collected[0]) {
			if (
				!Number.isInteger(d.from) ||
				!Number.isInteger(d.to) ||
				d.from < 0 ||
				d.from > d.to ||
				d.to > max
			) {
				return `block ${id} inline deco [${d.from}, ${d.to}] outside [0, ${max}]`;
			}
			if (splitsSurrogatePair(text, d.from) || splitsSurrogatePair(text, d.to)) {
				return `block ${id} inline deco [${d.from}, ${d.to}] splits UTF-16 surrogate pair`;
			}
		}
	}
	return null;
};

const localAnchorCount = (backend: DocBackend): number => {
	const anchors = portsOf(backend).anchors as Set<Anchor> | undefined;
	return anchors ? anchors.size : 0;
};

const makeBackend = (kind: 'local' | 'crdt', initial: JsonDoc): DocBackend =>
	kind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });

const plainBlockText = (blocks: readonly BlockSpec[]): string =>
	blocks.map((b) => runsText(b.runs ?? [])).join('\n');

// ── Law 1: diffText & streamMarkdownBlocks ──────────────────────────────────

const DIFF_TOKENS = [
	'hello',
	'world',
	'quick',
	'fox',
	' ',
	'  ',
	',',
	'.',
	'!',
	'é',
	'café',
	'日本語',
	'中文',
	// Astral characters sharing high surrogate \uD83D (and ZWJ family emoji)
	'🚀',
	'🚒',
	'😀',
	'😂',
	'👨‍👩‍👧‍👦',
	'🎉'
] as const;

type MdSampleKind =
	| 'unclosed-bold'
	| 'unclosed-code'
	| 'trailing-heading'
	| 'table-header-only'
	| 'plain-mode'
	| 'empty';

type DiffAndMdHistory = {
	readonly beforeTokens: readonly string[];
	readonly afterTokens: readonly string[];
	readonly mdKind: MdSampleKind;
	readonly mdWord: string;
};

const diffAndMdArb: fc.Arbitrary<DiffAndMdHistory> = fc.record({
	beforeTokens: fc.array(fc.constantFrom(...DIFF_TOKENS), { minLength: 0, maxLength: 10 }),
	afterTokens: fc.array(fc.constantFrom(...DIFF_TOKENS), { minLength: 0, maxLength: 10 }),
	mdKind: fc.constantFrom<MdSampleKind>(
		'unclosed-bold',
		'unclosed-code',
		'trailing-heading',
		'table-header-only',
		'plain-mode',
		'empty'
	),
	mdWord: fc.constantFrom('alpha', 'beta', 'café', '日本語', '🚀rocket')
});

const buildMdPair = (
	kind: MdSampleKind,
	word: string
): { partial: string; complete: string; markdownOpt: boolean } => {
	switch (kind) {
		case 'unclosed-bold':
			return { partial: `Intro **${word}`, complete: `Intro **${word}**`, markdownOpt: true };
		case 'unclosed-code':
			return { partial: `Run \`${word}`, complete: `Run \`${word}\``, markdownOpt: true };
		case 'trailing-heading':
			return { partial: `Intro\n\n## `, complete: `Intro\n\n## ${word}`, markdownOpt: true };
		case 'table-header-only':
			return {
				partial: `Intro\n\n| ColA | ColB |`,
				complete: `Intro\n\n| ColA | ColB |\n| --- | --- |\n| ${word} | ok |`,
				markdownOpt: true
			};
		case 'plain-mode':
			return {
				partial: `**${word}**\n\nSecond line`,
				complete: `**${word}**\n\nSecond line`,
				markdownOpt: false
			};
		case 'empty':
			return { partial: '', complete: '', markdownOpt: true };
	}
};

type DiffMdExpected = {
	readonly err: null;
	readonly beforeReconstructed: boolean;
	readonly afterReconstructed: boolean;
	readonly boundsExactAndContiguous: boolean;
	readonly noSplitSurrogates: boolean;
	readonly noEmptyOrUnmergedParts: boolean;
	readonly streamingHeldBack: boolean;
	readonly completeParseMatches: boolean;
};

const expectedDiffMd: DiffMdExpected = {
	err: null,
	beforeReconstructed: true,
	afterReconstructed: true,
	boundsExactAndContiguous: true,
	noSplitSurrogates: true,
	noEmptyOrUnmergedParts: true,
	streamingHeldBack: true,
	completeParseMatches: true
};

oracleProperty({
	id: 'ai-diff-and-streaming-markdown',
	owns: ['src/lib/ai/diff.ts#diffText', 'src/lib/ai/diff.ts#streamMarkdownBlocks'],
	law: {
		statement:
			'For every pair of valid UTF-16 strings including surrogate-pair emoji, accented Latin, and CJK, diffText(before, after) reconstructs before and after with exact contiguous [beforeStart, beforeEnd] bounds without splitting surrogate pairs; and streamMarkdownBlocks holds back unclosed trailing markers when streaming: true while matching full parsing when streaming: false.',
		authority:
			'Phase 4 v9.5.0 `edytor/ai` diff & streaming markdown contract (`src/lib/ai/diff.ts`).',
		limits:
			'Tests bounded token combinations over valid UTF-16 code points (no lone input surrogates).'
	},
	histories: {
		arbitrary: diffAndMdArb,
		runs: 120,
		fixedSeeds: [9501],
		bases: 2,
		states: [
			'shared-high-surrogate-emoji',
			'zwj-and-cjk',
			'empty-sides',
			'identical-strings',
			'unclosed-inline-held-back',
			'unclosed-block-marker-held-back',
			'table-header-held-back',
			'plain-text-mode'
		],
		constructed: [
			{
				name: 'shared-high-surrogate-emoji-seq',
				enters: ['shared-high-surrogate-emoji', 'unclosed-inline-held-back'],
				build: (): DiffAndMdHistory => ({
					beforeTokens: ['🚀', ' ', '😀', ' ', 'hello'],
					afterTokens: ['🚒', ' ', '😂', ' ', 'hello'],
					mdKind: 'unclosed-bold',
					mdWord: '🚀rocket'
				})
			},
			{
				name: 'zwj-and-cjk-seq',
				enters: ['zwj-and-cjk', 'unclosed-block-marker-held-back'],
				build: (): DiffAndMdHistory => ({
					beforeTokens: ['👨‍👩‍👧‍👦', ' ', 'café', ' ', '日本語'],
					afterTokens: ['👨‍👩‍👧‍👦', ' ', 'é', ' ', '中文', '🎉'],
					mdKind: 'trailing-heading',
					mdWord: '日本語'
				})
			},
			{
				name: 'empty-before-and-table-seq',
				enters: ['empty-sides', 'table-header-held-back'],
				build: (): DiffAndMdHistory => ({
					beforeTokens: [],
					afterTokens: ['🚀', ' ', 'world'],
					mdKind: 'table-header-only',
					mdWord: 'alpha'
				})
			},
			{
				name: 'identical-and-plain-seq',
				enters: ['identical-strings', 'plain-text-mode'],
				build: (): DiffAndMdHistory => ({
					beforeTokens: ['🚀', ' ', 'café'],
					afterTokens: ['🚀', ' ', 'café'],
					mdKind: 'plain-mode',
					mdWord: 'beta'
				})
			},
			{
				name: 'empty-after-and-code-seq',
				enters: ['empty-sides', 'unclosed-inline-held-back'],
				build: (): DiffAndMdHistory => ({
					beforeTokens: ['👨‍👩‍👧‍👦', ' ', 'hello'],
					afterTokens: [],
					mdKind: 'unclosed-code',
					mdWord: 'café'
				})
			}
		]
	},
	model: () => expectedDiffMd,
	reached: (h) => {
		const tags = new Set<string>();
		const b = h.beforeTokens.join('');
		const a = h.afterTokens.join('');
		if ((b.includes('🚀') && a.includes('🚒')) || (b.includes('😀') && a.includes('😂'))) {
			tags.add('shared-high-surrogate-emoji');
		}
		if ((b.includes('👨‍👩‍👧‍👦') || a.includes('👨‍👩‍👧‍👦')) && (b.includes('日本語') || a.includes('中文'))) {
			tags.add('zwj-and-cjk');
		}
		if (b.length === 0 || a.length === 0) tags.add('empty-sides');
		if (b === a && b.length > 0) tags.add('identical-strings');
		if (h.mdKind === 'unclosed-bold' || h.mdKind === 'unclosed-code')
			tags.add('unclosed-inline-held-back');
		if (h.mdKind === 'trailing-heading') tags.add('unclosed-block-marker-held-back');
		if (h.mdKind === 'table-header-only') tags.add('table-header-held-back');
		if (h.mdKind === 'plain-mode') tags.add('plain-text-mode');
		return tags;
	},
	driver: (h, observe) => {
		const before = h.beforeTokens.join('');
		const after = h.afterTokens.join('');
		let err: string | null = null;
		let beforeReconstructed = false;
		let afterReconstructed = false;
		let boundsExactAndContiguous = false;
		let noSplitSurrogates = false;
		let noEmptyOrUnmergedParts = false;
		let streamingHeldBack = false;
		let completeParseMatches = false;
		let detail: unknown = null;

		try {
			const parts = diffText(before, after);
			const rebuiltBefore = parts
				.filter((p) => p.kind === 'equal' || p.kind === 'delete')
				.map((p) => p.text)
				.join('');
			const rebuiltAfter = parts
				.filter((p) => p.kind === 'equal' || p.kind === 'insert')
				.map((p) => p.text)
				.join('');
			beforeReconstructed = rebuiltBefore === before;
			afterReconstructed = rebuiltAfter === after;

			let boundsOk = true;
			let surrOk = true;
			let mergeOk = true;
			let cursor = 0;
			for (let i = 0; i < parts.length; i++) {
				const p = parts[i]!;
				if (!p.text.length) mergeOk = false;
				if (i > 0 && parts[i - 1]!.kind === p.kind) mergeOk = false;
				if (
					p.beforeStart !== cursor ||
					p.beforeStart < 0 ||
					p.beforeEnd < p.beforeStart ||
					p.beforeEnd > before.length
				) {
					boundsOk = false;
				}
				if (p.kind === 'insert') {
					if (p.beforeStart !== p.beforeEnd) boundsOk = false;
				} else if (before.slice(p.beforeStart, p.beforeEnd) !== p.text) {
					boundsOk = false;
				}
				if (
					splitsSurrogatePair(before, p.beforeStart) ||
					splitsSurrogatePair(before, p.beforeEnd) ||
					hasLoneSurrogate(p.text)
				) {
					surrOk = false;
				}
				cursor = p.beforeEnd;
			}
			if (cursor !== before.length) boundsOk = false;
			if (!before && !after && parts.length !== 0) mergeOk = false;

			boundsExactAndContiguous = boundsOk;
			noSplitSurrogates = surrOk;
			noEmptyOrUnmergedParts = mergeOk;

			const md = buildMdPair(h.mdKind, h.mdWord);
			const streamOut = streamMarkdownBlocks(md.partial, {
				streaming: true,
				markdown: md.markdownOpt
			});
			const fullOut = streamMarkdownBlocks(md.complete, {
				streaming: false,
				markdown: md.markdownOpt
			});
			const closedStreamOut = streamMarkdownBlocks(md.complete, {
				streaming: true,
				markdown: md.markdownOpt
			});

			switch (h.mdKind) {
				case 'unclosed-bold': {
					const partialText = plainBlockText(streamOut);
					streamingHeldBack = !partialText.includes('**') && partialText.trim() === 'Intro';
					const runs = fullOut[0]?.runs ?? [];
					const hasBold = runs.some(
						(r) => !('atom' in r) && r.text === h.mdWord && r.marks?.bold === true
					);
					completeParseMatches =
						fullOut.length === 1 &&
						hasBold &&
						JSON.stringify(fullOut) === JSON.stringify(closedStreamOut);
					break;
				}
				case 'unclosed-code': {
					const partialText = plainBlockText(streamOut);
					streamingHeldBack = !partialText.includes('`') && partialText.trim() === 'Run';
					const runs = fullOut[0]?.runs ?? [];
					const hasCode = runs.some(
						(r) => !('atom' in r) && r.text === h.mdWord && r.marks?.code === true
					);
					completeParseMatches =
						fullOut.length === 1 &&
						hasCode &&
						JSON.stringify(fullOut) === JSON.stringify(closedStreamOut);
					break;
				}
				case 'trailing-heading': {
					streamingHeldBack =
						streamOut.length === 1 &&
						streamOut[0]!.type === 'paragraph' &&
						plainBlockText(streamOut) === 'Intro';
					completeParseMatches =
						fullOut.length === 2 &&
						fullOut[1]!.type === 'heading' &&
						runsText(fullOut[1]!.runs ?? []) === h.mdWord;
					break;
				}
				case 'table-header-only': {
					streamingHeldBack =
						streamOut.length === 1 &&
						streamOut[0]!.type === 'paragraph' &&
						!plainBlockText(streamOut).includes('|');
					completeParseMatches = fullOut.length === 2 && fullOut[1]!.type === 'table';
					break;
				}
				case 'plain-mode': {
					const streamText = plainBlockText(streamOut);
					const noBold = fullOut.every((b) =>
						(b.runs ?? []).every((r) => 'atom' in r || !r.marks?.bold)
					);
					streamingHeldBack = streamOut.length === 2 && streamText.includes(`**${h.mdWord}**`);
					completeParseMatches =
						fullOut.length === 2 && noBold && JSON.stringify(streamOut) === JSON.stringify(fullOut);
					break;
				}
				case 'empty': {
					streamingHeldBack = streamOut.length === 0;
					completeParseMatches = fullOut.length === 0;
					break;
				}
			}

			if (
				!beforeReconstructed ||
				!afterReconstructed ||
				!boundsExactAndContiguous ||
				!noSplitSurrogates ||
				!noEmptyOrUnmergedParts ||
				!streamingHeldBack ||
				!completeParseMatches
			) {
				detail = { before, after, parts, mdKind: h.mdKind, streamOut, fullOut };
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}

		const result: DiffMdExpected & { detail?: unknown } = {
			err: err as null,
			beforeReconstructed,
			afterReconstructed,
			boundsExactAndContiguous,
			noSplitSurrogates,
			noEmptyOrUnmergedParts,
			streamingHeldBack,
			completeParseMatches,
			...(detail !== null ? { detail } : {})
		};
		observe('diff-md', result);
	},
	check: (_h, observations, expected) => {
		const actual = observations[0]?.value;
		return differs('diff-md', 'ai-diff-and-streaming-markdown', actual, expected) ?? pass;
	},
	calibrations: [
		{
			name: 'rejects-surrogate-split',
			law: 'ai-diff-and-streaming-markdown',
			history: { constructed: 'shared-high-surrogate-emoji-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), noSplitSurrogates: false }
				}))
		},
		{
			name: 'rejects-unheld-streaming-marker',
			law: 'ai-diff-and-streaming-markdown',
			history: { constructed: 'shared-high-surrogate-emoji-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), streamingHeldBack: false }
				}))
		}
	]
});

// ── Law 2: Zero-mutation streaming, pull decoration bounds & anchor cleanup ─

type ProposalTargetChoice =
	| {
			readonly kind: 'range';
			readonly blockIdx: number;
			readonly start: number;
			readonly end: number;
	  }
	| { readonly kind: 'blocks'; readonly startIdx: number; readonly count: number }
	| { readonly kind: 'after'; readonly blockIdx: number };

type StreamLifecycleOp =
	| { readonly kind: 'stream'; readonly target: ProposalTargetChoice; readonly markdown: boolean }
	| { readonly kind: 'propose'; readonly target: ProposalTargetChoice; readonly text: string }
	| { readonly kind: 'append'; readonly streamIdx: number; readonly chunk: string }
	| { readonly kind: 'set'; readonly streamIdx: number; readonly text: string }
	| { readonly kind: 'finish'; readonly streamIdx: number }
	| { readonly kind: 'reject'; readonly streamIdx: number }
	| { readonly kind: 'abort'; readonly streamIdx: number };

type StreamingHistory = {
	readonly backend: 'local' | 'crdt';
	readonly usePlugin: boolean;
	readonly initialTexts: readonly string[];
	readonly ops: readonly StreamLifecycleOp[];
	readonly finalCleanup: 'rejectAll' | 'abort-all' | 'destroy';
};

const targetChoiceArb: fc.Arbitrary<ProposalTargetChoice> = fc.oneof(
	fc.record({
		kind: fc.constant('range' as const),
		blockIdx: fc.integer({ min: 0, max: 2 }),
		start: fc.integer({ min: 0, max: 16 }),
		end: fc.integer({ min: 0, max: 16 })
	}),
	fc.record({
		kind: fc.constant('blocks' as const),
		startIdx: fc.integer({ min: 0, max: 2 }),
		count: fc.integer({ min: 1, max: 2 })
	}),
	fc.record({
		kind: fc.constant('after' as const),
		blockIdx: fc.integer({ min: 0, max: 2 })
	})
);

const CHUNKS = [
	'updated ',
	'**bold** ',
	'**unclosed',
	'🚀 emoji',
	'First\n\nSecond',
	'## Heading\n\nBody',
	''
] as const;

const streamOpArb: fc.Arbitrary<StreamLifecycleOp> = fc.oneof(
	fc.record({
		kind: fc.constant('stream' as const),
		target: targetChoiceArb,
		markdown: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('propose' as const),
		target: targetChoiceArb,
		text: fc.constantFrom(...CHUNKS)
	}),
	fc.record({
		kind: fc.constant('append' as const),
		streamIdx: fc.integer({ min: 0, max: 3 }),
		chunk: fc.constantFrom(...CHUNKS)
	}),
	fc.record({
		kind: fc.constant('set' as const),
		streamIdx: fc.integer({ min: 0, max: 3 }),
		text: fc.constantFrom(...CHUNKS)
	}),
	fc.record({
		kind: fc.constant('finish' as const),
		streamIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({
		kind: fc.constant('reject' as const),
		streamIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({
		kind: fc.constant('abort' as const),
		streamIdx: fc.integer({ min: 0, max: 3 })
	})
);

const streamingHistoryArb: fc.Arbitrary<StreamingHistory> = fc.record({
	backend: fc.constantFrom<'local' | 'crdt'>('local', 'crdt'),
	usePlugin: fc.boolean(),
	initialTexts: fc.array(
		fc.constantFrom('The quick brown fox', 'Hello 🚀 world', 'café 日本語 text', ''),
		{ minLength: 1, maxLength: 3 }
	),
	ops: fc.array(streamOpArb, { minLength: 2, maxLength: 10 }),
	finalCleanup: fc.constantFrom<'rejectAll' | 'abort-all' | 'destroy'>(
		'rejectAll',
		'abort-all',
		'destroy'
	)
});

const resolveTargetChoice = (doc: Editor['doc'], choice: ProposalTargetChoice): ProposalTarget => {
	const order = doc.order();
	const safeIdx = (i: number) => order[i % order.length]!;
	if (choice.kind === 'range') {
		const blockId = safeIdx(choice.blockIdx);
		const text = doc.textOf(blockId);
		const rawStart = Math.min(choice.start, text.length);
		const rawEnd = Math.min(choice.end, text.length);
		let start = Math.min(rawStart, rawEnd);
		let end = Math.max(rawStart, rawEnd);
		if (splitsSurrogatePair(text, start)) start--;
		if (splitsSurrogatePair(text, end)) end++;
		return { kind: 'range', blockId, start, end };
	}
	if (choice.kind === 'blocks') {
		const ids: BlockId[] = [];
		const s = choice.startIdx % order.length;
		for (let i = 0; i < choice.count && s + i < order.length; i++) {
			ids.push(order[s + i]!);
		}
		return { kind: 'blocks', blockIds: ids };
	}
	return { kind: 'after', blockId: safeIdx(choice.blockIdx) };
};

type ZeroMutExpected = {
	readonly err: null;
	readonly attachedAndRegistered: boolean;
	readonly zeroDocMutations: boolean;
	readonly zeroVersionChange: boolean;
	readonly zeroUndoHistory: boolean;
	readonly decosValidAtEveryStep: boolean;
	readonly zeroAnchorsAfterCleanup: boolean;
	readonly detachedAfterDestroy: boolean;
};

const expectedZeroMut: ZeroMutExpected = {
	err: null,
	attachedAndRegistered: true,
	zeroDocMutations: true,
	zeroVersionChange: true,
	zeroUndoHistory: true,
	decosValidAtEveryStep: true,
	zeroAnchorsAfterCleanup: true,
	detachedAfterDestroy: true
};

oracleProperty({
	id: 'ai-proposals-zero-mutation-and-cleanup',
	owns: ['src/lib/ai/proposals.ts#createProposals', 'src/lib/ai/proposals.ts#aiPlugin'],
	law: {
		statement:
			'For every history of stream, propose, append, set, finish, reject, abort, and destroy over range, blocks, and after targets on Local and CRDT backends, createProposals and aiPlugin auto-attach to portsOf(editor).decos, never change editor.version, editor.doc.toJSON(), or backend.canUndo before accept(), keep all inline decorations within [0, textOf(block).length], and leave zero anchors on LocalBackend after cleanup.',
		authority:
			'Phase 4 v9.5.0 `edytor/ai` zero-mutation proposals contract (`src/lib/ai/proposals.ts`).',
		limits: 'Local anchor count check reads LocalBackend internal anchor set via portsOf(backend).'
	},
	histories: {
		arbitrary: streamingHistoryArb,
		runs: 80,
		fixedSeeds: [9502],
		bases: 2,
		states: [
			'local-direct-auto-attach',
			'crdt-ai-plugin-lifecycle',
			'all-three-target-kinds',
			'abort-and-reject-cleanup'
		],
		constructed: [
			{
				name: 'local-direct-all-targets-seq',
				enters: ['local-direct-auto-attach', 'all-three-target-kinds', 'abort-and-reject-cleanup'],
				build: (): StreamingHistory => ({
					backend: 'local',
					usePlugin: false,
					initialTexts: ['The quick brown fox', 'Hello 🚀 world'],
					ops: [
						{
							kind: 'stream',
							target: { kind: 'range', blockIdx: 0, start: 4, end: 9 },
							markdown: true
						},
						{ kind: 'append', streamIdx: 0, chunk: '**bold** ' },
						{ kind: 'set', streamIdx: 0, text: '🚀 emoji' },
						{ kind: 'finish', streamIdx: 0 },
						{
							kind: 'stream',
							target: { kind: 'blocks', startIdx: 0, count: 2 },
							markdown: true
						},
						{ kind: 'append', streamIdx: 1, chunk: 'First\n\nSecond' },
						{ kind: 'abort', streamIdx: 1 },
						{
							kind: 'propose',
							target: { kind: 'after', blockIdx: 1 },
							text: '## Heading\n\nBody'
						},
						{ kind: 'reject', streamIdx: 0 }
					],
					finalCleanup: 'rejectAll'
				})
			},
			{
				name: 'crdt-plugin-streaming-seq',
				enters: ['crdt-ai-plugin-lifecycle', 'all-three-target-kinds'],
				build: (): StreamingHistory => ({
					backend: 'crdt',
					usePlugin: true,
					initialTexts: ['Hello 🚀 world', 'café 日本語 text'],
					ops: [
						{
							kind: 'stream',
							target: { kind: 'range', blockIdx: 0, start: 0, end: 8 },
							markdown: true
						},
						{ kind: 'append', streamIdx: 0, chunk: 'updated ' },
						{
							kind: 'propose',
							target: { kind: 'blocks', startIdx: 1, count: 1 },
							text: 'First\n\nSecond'
						},
						{
							kind: 'stream',
							target: { kind: 'after', blockIdx: 1 },
							markdown: false
						},
						{ kind: 'append', streamIdx: 1, chunk: '**unclosed' }
					],
					finalCleanup: 'destroy'
				})
			},
			{
				name: 'local-plugin-abort-cleanup-seq',
				enters: ['abort-and-reject-cleanup'],
				build: (): StreamingHistory => ({
					backend: 'local',
					usePlugin: true,
					initialTexts: ['The quick brown fox'],
					ops: [
						{
							kind: 'stream',
							target: { kind: 'range', blockIdx: 0, start: 0, end: 3 },
							markdown: true
						},
						{ kind: 'append', streamIdx: 0, chunk: 'updated ' },
						{ kind: 'abort', streamIdx: 0 },
						{
							kind: 'stream',
							target: { kind: 'range', blockIdx: 0, start: 4, end: 9 },
							markdown: true
						},
						{ kind: 'append', streamIdx: 1, chunk: '🚀 emoji' }
					],
					finalCleanup: 'abort-all'
				})
			}
		]
	},
	model: () => expectedZeroMut,
	reached: (h) => {
		const tags = new Set<string>();
		if (h.backend === 'local' && !h.usePlugin) tags.add('local-direct-auto-attach');
		if (h.backend === 'crdt' && h.usePlugin) tags.add('crdt-ai-plugin-lifecycle');
		const targetKinds = new Set<string>();
		for (const op of h.ops) {
			if (op.kind === 'stream' || op.kind === 'propose') targetKinds.add(op.target.kind);
		}
		if (targetKinds.has('range') && targetKinds.has('blocks') && targetKinds.has('after')) {
			tags.add('all-three-target-kinds');
		}
		if (h.ops.some((o) => o.kind === 'abort' || o.kind === 'reject')) {
			tags.add('abort-and-reject-cleanup');
		}
		return tags;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: h.initialTexts.map((t, i) => ({
				id: `p${i}`,
				type: 'paragraph',
				runs: t ? [{ text: t }] : []
			}))
		};
		const backend = makeBackend(h.backend, initial);
		const editor = createEditor({
			backend,
			plugins: h.usePlugin ? [richTextPlugin(), aiPlugin()] : [richTextPlugin()]
		});
		const decosBefore = (portsOf(editor).decos as Set<BlockDecorator>).size;
		const ctrl = h.usePlugin ? getProposals(editor)! : createProposals(editor);

		let err: string | null = null;
		let attachedAndRegistered = false;
		let zeroDocMutations = true;
		let zeroVersionChange = true;
		let zeroUndoHistory = true;
		let decosValidAtEveryStep = true;
		let zeroAnchorsAfterCleanup = false;
		let detachedAfterDestroy = false;
		let detail: unknown = null;

		try {
			const decosWithAi = (portsOf(editor).decos as Set<BlockDecorator>).size;
			attachedAndRegistered =
				ctrl !== undefined &&
				getProposals(editor) === ctrl &&
				(h.usePlugin ? decosWithAi >= 1 : decosWithAi === decosBefore + 1);

			const initialJson = canonicalJson(editor.doc.toJSON());
			const initialVersion = editor.version;
			const streams: ProposalStream[] = [];

			const verifyInvariant = (phase: string) => {
				if (canonicalJson(editor.doc.toJSON()) !== initialJson) {
					zeroDocMutations = false;
					detail ??= { phase, reason: 'doc-mutated', doc: editor.doc.toJSON() };
				}
				if (editor.version !== initialVersion) {
					zeroVersionChange = false;
					detail ??= { phase, reason: 'version-changed', version: editor.version, initialVersion };
				}
				if (editor.backend.canUndo()) {
					zeroUndoHistory = false;
					detail ??= { phase, reason: 'canUndo-became-true' };
				}
				const decoErr = checkAiDecoBounds(editor);
				if (decoErr) {
					decosValidAtEveryStep = false;
					detail ??= { phase, decoErr };
				}
			};

			verifyInvariant('init');

			for (let i = 0; i < h.ops.length; i++) {
				const op = h.ops[i]!;
				switch (op.kind) {
					case 'stream': {
						const target = resolveTargetChoice(editor.doc, op.target);
						streams.push(ctrl.stream(target, { markdown: op.markdown }));
						break;
					}
					case 'propose': {
						const target = resolveTargetChoice(editor.doc, op.target);
						ctrl.propose(target, op.text);
						break;
					}
					case 'append': {
						if (streams.length) streams[op.streamIdx % streams.length]!.append(op.chunk);
						break;
					}
					case 'set': {
						if (streams.length) streams[op.streamIdx % streams.length]!.set(op.text);
						break;
					}
					case 'finish': {
						if (streams.length) streams[op.streamIdx % streams.length]!.finish();
						break;
					}
					case 'reject': {
						if (streams.length) streams[op.streamIdx % streams.length]!.reject();
						break;
					}
					case 'abort': {
						if (streams.length) streams[op.streamIdx % streams.length]!.abort();
						break;
					}
				}
				verifyInvariant(`op-${i}-${op.kind}`);
			}

			if (h.finalCleanup === 'rejectAll') {
				ctrl.rejectAll();
				verifyInvariant('rejectAll');
				zeroAnchorsAfterCleanup = h.backend === 'crdt' ? true : localAnchorCount(backend) === 0;
				if (!zeroAnchorsAfterCleanup) {
					detail ??= { reason: 'anchors-leaked-after-rejectAll', count: localAnchorCount(backend) };
				}
			} else if (h.finalCleanup === 'abort-all') {
				for (const s of streams) s.abort();
				ctrl.rejectAll();
				verifyInvariant('abort-all');
				zeroAnchorsAfterCleanup = h.backend === 'crdt' ? true : localAnchorCount(backend) === 0;
				if (!zeroAnchorsAfterCleanup) {
					detail ??= { reason: 'anchors-leaked-after-abort', count: localAnchorCount(backend) };
				}
			} else {
				if (h.usePlugin) {
					editor.destroy();
				} else {
					ctrl.destroy();
				}
				zeroAnchorsAfterCleanup = h.backend === 'crdt' ? true : localAnchorCount(backend) === 0;
				if (!zeroAnchorsAfterCleanup) {
					detail ??= { reason: 'anchors-leaked-after-destroy', count: localAnchorCount(backend) };
				}
			}

			if (h.finalCleanup !== 'destroy') {
				if (h.usePlugin) editor.destroy();
				else ctrl.destroy();
			}

			const decosAfterDestroy = (portsOf(editor).decos as Set<BlockDecorator>).size;
			detachedAfterDestroy =
				getProposals(editor) === undefined &&
				(h.usePlugin ? decosAfterDestroy === 0 : decosAfterDestroy === decosBefore) &&
				(h.backend === 'crdt' || localAnchorCount(backend) === 0);
			if (!detachedAfterDestroy) {
				detail ??= {
					reason: 'not-cleanly-detached',
					hasAi: getProposals(editor) !== undefined,
					decosAfterDestroy,
					decosBefore,
					anchors: localAnchorCount(backend)
				};
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			editor.destroy();
			if (h.backend === 'crdt') (backend as CrdtBackend).destroy();
		}

		observe('zero-mut', {
			err,
			attachedAndRegistered,
			zeroDocMutations,
			zeroVersionChange,
			zeroUndoHistory,
			decosValidAtEveryStep,
			zeroAnchorsAfterCleanup,
			detachedAfterDestroy,
			...(detail !== null ? { detail } : {})
		});
	},
	check: (_h, observations, expected) => {
		const actual = observations[0]?.value;
		return differs('zero-mut', 'ai-proposals-zero-mutation-and-cleanup', actual, expected) ?? pass;
	},
	calibrations: [
		{
			name: 'rejects-doc-mutation-during-stream',
			law: 'ai-proposals-zero-mutation-and-cleanup',
			history: { constructed: 'local-direct-all-targets-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), zeroDocMutations: false }
				}))
		},
		{
			name: 'rejects-leaked-local-anchor',
			law: 'ai-proposals-zero-mutation-and-cleanup',
			history: { constructed: 'local-plugin-abort-cleanup-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), zeroAnchorsAfterCleanup: false }
				}))
		}
	]
});

// ── Law 3: Staleness, readonly guard & atomic 1-step undoable accept() ──────

type AcceptScenario =
	| 'range-inline-replace'
	| 'range-inline-insert'
	| 'range-multiblock-full'
	| 'range-multiblock-mid'
	| 'blocks-replace'
	| 'after-insert'
	| 'streaming-direct-accept';

type InterferenceKind = 'none' | 'edit-target' | 'delete-target' | 'readonly';

type AcceptUndoHistory = {
	readonly backend: 'local' | 'crdt';
	readonly scenario: AcceptScenario;
	readonly interference: InterferenceKind;
	readonly replacementText: string;
};

const acceptUndoArb: fc.Arbitrary<AcceptUndoHistory> = fc.record({
	backend: fc.constantFrom<'local' | 'crdt'>('local', 'crdt'),
	scenario: fc.constantFrom<AcceptScenario>(
		'range-inline-replace',
		'range-inline-insert',
		'range-multiblock-full',
		'range-multiblock-mid',
		'blocks-replace',
		'after-insert',
		'streaming-direct-accept'
	),
	interference: fc.constantFrom<InterferenceKind>(
		'none',
		'edit-target',
		'delete-target',
		'readonly'
	),
	replacementText: fc.constantFrom('swift', '🚀 bright', '**bold** fix', 'café')
});

type AcceptUndoExpected = {
	readonly err: null;
	readonly staleMatchesExpectation: boolean;
	readonly acceptReturnMatches: boolean;
	readonly docUnchangedOnRefusal: boolean;
	readonly undoRestoresExactPreAccept: boolean;
	readonly redoRestoresExactPostAccept: boolean;
	readonly zeroAnchorsAfterAccept: boolean;
};

const expectedAcceptUndo: AcceptUndoExpected = {
	err: null,
	staleMatchesExpectation: true,
	acceptReturnMatches: true,
	docUnchangedOnRefusal: true,
	undoRestoresExactPreAccept: true,
	redoRestoresExactPostAccept: true,
	zeroAnchorsAfterAccept: true
};

oracleProperty({
	id: 'ai-proposals-staleness-and-atomic-undo',
	owns: ['src/lib/ai/proposals.ts#createProposals'],
	law: {
		statement:
			'For every range (single- or multi-block), blocks, or after proposal on Local and CRDT backends, editing or deleting the target before accept() marks proposal.stale === true and makes accept() return false without mutating the doc; readonly refuses accept(); and accepting a non-stale proposal commits atomically so a single editor.undo() restores the exact pre-accept toJSON() and editor.redo() reapplies it.',
		authority:
			'Phase 4 v9.5.0 `edytor/ai` staleness & atomic 1-step undo contract (`src/lib/ai/proposals.ts`).',
		limits:
			'Interference edits mutate inside the target range/block; outside-range anchor drift stays valid.'
	},
	histories: {
		arbitrary: acceptUndoArb,
		runs: 80,
		fixedSeeds: [9503],
		bases: 2,
		states: [
			'local-range-inline-undo-redo',
			'crdt-range-multiblock-undo-redo',
			'crdt-blocks-replace-undo-redo',
			'crdt-after-insert-undo-redo',
			'stale-on-edit-target',
			'stale-on-delete-target',
			'readonly-refuses-accept'
		],
		constructed: [
			{
				name: 'local-range-inline-seq',
				enters: ['local-range-inline-undo-redo'],
				build: (): AcceptUndoHistory => ({
					backend: 'local',
					scenario: 'range-inline-replace',
					interference: 'none',
					replacementText: 'swift'
				})
			},
			{
				name: 'crdt-range-multiblock-seq',
				enters: ['crdt-range-multiblock-undo-redo'],
				build: (): AcceptUndoHistory => ({
					backend: 'crdt',
					scenario: 'range-multiblock-mid',
					interference: 'none',
					replacementText: '**bold** fix'
				})
			},
			{
				name: 'crdt-blocks-replace-seq',
				enters: ['crdt-blocks-replace-undo-redo'],
				build: (): AcceptUndoHistory => ({
					backend: 'crdt',
					scenario: 'blocks-replace',
					interference: 'none',
					replacementText: '🚀 bright'
				})
			},
			{
				name: 'crdt-after-insert-seq',
				enters: ['crdt-after-insert-undo-redo'],
				build: (): AcceptUndoHistory => ({
					backend: 'crdt',
					scenario: 'after-insert',
					interference: 'none',
					replacementText: 'café'
				})
			},
			{
				name: 'stale-on-edit-seq',
				enters: ['stale-on-edit-target'],
				build: (): AcceptUndoHistory => ({
					backend: 'crdt',
					scenario: 'range-inline-replace',
					interference: 'edit-target',
					replacementText: 'swift'
				})
			},
			{
				name: 'stale-on-delete-seq',
				enters: ['stale-on-delete-target'],
				build: (): AcceptUndoHistory => ({
					backend: 'local',
					scenario: 'after-insert',
					interference: 'delete-target',
					replacementText: 'swift'
				})
			},
			{
				name: 'readonly-refuses-seq',
				enters: ['readonly-refuses-accept'],
				build: (): AcceptUndoHistory => ({
					backend: 'crdt',
					scenario: 'streaming-direct-accept',
					interference: 'readonly',
					replacementText: 'swift'
				})
			}
		]
	},
	model: () => expectedAcceptUndo,
	reached: (h) => {
		const tags = new Set<string>();
		if (
			h.backend === 'local' &&
			h.interference === 'none' &&
			(h.scenario === 'range-inline-replace' || h.scenario === 'range-inline-insert')
		) {
			tags.add('local-range-inline-undo-redo');
		}
		if (
			h.backend === 'crdt' &&
			h.interference === 'none' &&
			(h.scenario === 'range-multiblock-full' || h.scenario === 'range-multiblock-mid')
		) {
			tags.add('crdt-range-multiblock-undo-redo');
		}
		if (h.backend === 'crdt' && h.interference === 'none' && h.scenario === 'blocks-replace') {
			tags.add('crdt-blocks-replace-undo-redo');
		}
		if (h.backend === 'crdt' && h.interference === 'none' && h.scenario === 'after-insert') {
			tags.add('crdt-after-insert-undo-redo');
		}
		if (
			h.interference === 'edit-target' &&
			h.scenario !== 'after-insert' &&
			h.scenario !== 'range-inline-insert'
		) {
			tags.add('stale-on-edit-target');
		}
		if (h.interference === 'delete-target') tags.add('stale-on-delete-target');
		if (h.interference === 'readonly') tags.add('readonly-refuses-accept');
		return tags;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: [
				{ id: 'p0', type: 'paragraph', runs: [{ text: 'The quick brown fox jumps' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Second paragraph here' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Third stable paragraph' }] }
			]
		};
		const backend = makeBackend(h.backend, initial);
		const editor = createEditor({ backend, plugins: [richTextPlugin()] });
		const ctrl = createProposals(editor);

		let err: string | null = null;
		let staleMatchesExpectation = false;
		let acceptReturnMatches = false;
		let docUnchangedOnRefusal = true;
		let undoRestoresExactPreAccept = true;
		let redoRestoresExactPostAccept = true;
		let zeroAnchorsAfterAccept = false;
		let detail: unknown = null;

		try {
			let proposalId: string;
			let targetBlockId: BlockId = 'p0';
			let editOffset = 12; // inside "brown" (10..15)

			switch (h.scenario) {
				case 'range-inline-replace': {
					const p = ctrl.propose(
						{ kind: 'range', blockId: 'p0', start: 10, end: 15 },
						h.replacementText
					);
					proposalId = p.id;
					break;
				}
				case 'range-inline-insert': {
					const p = ctrl.propose(
						{ kind: 'range', blockId: 'p0', start: 10, end: 10 },
						`${h.replacementText} `
					);
					proposalId = p.id;
					editOffset = 10;
					break;
				}
				case 'range-multiblock-full': {
					const p = ctrl.propose(
						{ kind: 'range', blockId: 'p0', start: 0, end: 25 },
						`## ${h.replacementText}\n\nFollow-up paragraph`
					);
					proposalId = p.id;
					break;
				}
				case 'range-multiblock-mid': {
					const p = ctrl.propose(
						{ kind: 'range', blockId: 'p0', start: 4, end: 15 },
						`${h.replacementText}\n\nInserted second block`
					);
					proposalId = p.id;
					editOffset = 8;
					break;
				}
				case 'blocks-replace': {
					const p = ctrl.propose(
						{ kind: 'blocks', blockIds: ['p0', 'p1'] },
						`# ${h.replacementText}\n\nReplaced body`
					);
					proposalId = p.id;
					editOffset = 5;
					break;
				}
				case 'after-insert': {
					const p = ctrl.propose(
						{ kind: 'after', blockId: 'p0' },
						`${h.replacementText} first\n\nSecond appended`
					);
					proposalId = p.id;
					break;
				}
				case 'streaming-direct-accept': {
					const stream = ctrl.stream({ kind: 'range', blockId: 'p0', start: 10, end: 15 });
					stream.append(h.replacementText);
					proposalId = stream.id;
					break;
				}
			}

			// Pure contract rule for staleness (never reads production):
			// - deleting the target block always marks range/blocks/after proposals stale
			// - editing inside a non-empty range or target block marks range/blocks proposals stale
			// - editing text on an `after` block or at a collapsed 0-width range preserves baselineText
			let expectStale = false;
			if (h.interference === 'edit-target') {
				editor.setSelection(caret(targetBlockId, editOffset));
				insertText(editor, 'X');
				expectStale = h.scenario !== 'after-insert' && h.scenario !== 'range-inline-insert';
			} else if (h.interference === 'delete-target') {
				deleteBlocks(editor, [targetBlockId]);
				expectStale = true;
			} else if (h.interference === 'readonly') {
				editor.readonly = true;
			}

			const beforeAcceptProp = ctrl.get(proposalId)!;
			staleMatchesExpectation = beforeAcceptProp.stale === expectStale;
			if (!staleMatchesExpectation) {
				detail ??= {
					reason: 'stale-mismatch',
					expected: expectStale,
					actual: beforeAcceptProp.stale,
					status: beforeAcceptProp.status
				};
			}

			const preAcceptJson = canonicalJson(editor.doc.toJSON());
			const shouldAccept = !expectStale && h.interference !== 'readonly';
			const accepted = ctrl.accept(proposalId);
			acceptReturnMatches = accepted === shouldAccept;
			if (!acceptReturnMatches) {
				detail ??= { reason: 'accept-return-mismatch', expected: shouldAccept, actual: accepted };
			}

			if (!shouldAccept) {
				const afterRefusalJson = canonicalJson(editor.doc.toJSON());
				docUnchangedOnRefusal = afterRefusalJson === preAcceptJson;
				if (!docUnchangedOnRefusal) {
					detail ??= { reason: 'doc-changed-on-refusal', preAcceptJson, afterRefusalJson };
				}
				// Clean up remaining proposal if still active (readonly case) so anchor check verifies zero leaks.
				if (h.interference === 'readonly') ctrl.reject(proposalId);
			} else {
				const postAcceptJson = canonicalJson(editor.doc.toJSON());
				const undone = editor.undo();
				const afterUndoJson = canonicalJson(editor.doc.toJSON());
				undoRestoresExactPreAccept = undone && afterUndoJson === preAcceptJson;
				if (!undoRestoresExactPreAccept) {
					detail ??= {
						reason: 'undo-did-not-restore-pre-accept',
						undone,
						preAcceptJson,
						afterUndoJson
					};
				}

				const redone = editor.redo();
				const afterRedoJson = canonicalJson(editor.doc.toJSON());
				redoRestoresExactPostAccept = redone && afterRedoJson === postAcceptJson;
				if (!redoRestoresExactPostAccept) {
					detail ??= {
						reason: 'redo-did-not-restore-post-accept',
						redone,
						postAcceptJson,
						afterRedoJson
					};
				}
			}

			zeroAnchorsAfterAccept = h.backend === 'crdt' ? true : localAnchorCount(backend) === 0;
			if (!zeroAnchorsAfterAccept) {
				detail ??= { reason: 'anchors-leaked', count: localAnchorCount(backend) };
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			ctrl.destroy();
			editor.destroy();
			if (h.backend === 'crdt') (backend as CrdtBackend).destroy();
		}

		observe('accept-undo', {
			err,
			staleMatchesExpectation,
			acceptReturnMatches,
			docUnchangedOnRefusal,
			undoRestoresExactPreAccept,
			redoRestoresExactPostAccept,
			zeroAnchorsAfterAccept,
			...(detail !== null ? { detail } : {})
		});
	},
	check: (_h, observations, expected) => {
		const actual = observations[0]?.value;
		return (
			differs('accept-undo', 'ai-proposals-staleness-and-atomic-undo', actual, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: 'rejects-broken-1-step-undo',
			law: 'ai-proposals-staleness-and-atomic-undo',
			history: { constructed: 'crdt-range-multiblock-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), undoRestoresExactPreAccept: false }
				}))
		},
		{
			name: 'rejects-missed-staleness',
			law: 'ai-proposals-staleness-and-atomic-undo',
			history: { constructed: 'stale-on-edit-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), staleMatchesExpectation: false }
				}))
		}
	]
});

// ── Law 4: AgentPeer offline dual-YDoc + reviewPlugin interop + agentTools ─

type AgentModeCase = 'apply' | 'propose-stream' | 'propose-mixed-interop' | 'tools-valid-and-bad';

type AgentHistory = {
	readonly access: RoomAccess;
	readonly mode: AgentModeCase;
	readonly expectMatches: boolean;
	readonly humanDecision: 'acceptAll' | 'rejectAll';
	readonly editText: string;
};

const agentHistoryArb: fc.Arbitrary<AgentHistory> = fc.record({
	access: fc.constantFrom<RoomAccess>('write', 'suggest', 'comment', 'read'),
	mode: fc.constantFrom<AgentModeCase>(
		'apply',
		'propose-stream',
		'propose-mixed-interop',
		'tools-valid-and-bad'
	),
	expectMatches: fc.boolean(),
	humanDecision: fc.constantFrom<'acceptAll' | 'rejectAll'>('acceptAll', 'rejectAll'),
	editText: fc.constantFrom('AI edit', '🚀 update', 'café note')
});

const MALFORMED_COMMON_TOOL_INPUTS: readonly unknown[] = [
	null,
	undefined,
	42,
	'raw string',
	[],
	{},
	{ ops: 'not-an-array' },
	{ ops: [{ op: 'nonexistentOp' }] },
	{ ops: [{ op: 'insertText', blockId: '', offset: -1, text: 123 }] },
	{ ops: [{ op: 'formatText', blockId: 'p0', offset: 0, length: 2, marks: 'bold' }] },
	{ ops: [], expect: 'bad-expect' },
	{ ops: [], expect: { blockId: '', text: 99 } }
];

const MALFORMED_PROPOSE_TOOL_INPUTS: readonly unknown[] = [
	{ ops: [], suggestionId: '' },
	{ ops: [], label: 999 }
];

type AgentExpected = {
	readonly err: null;
	readonly accessAndExpectRespected: boolean;
	readonly viaAiTagged: boolean;
	readonly streamedSingleSuggestionId: boolean;
	readonly baseExcludesPendingAi: boolean;
	readonly convergedAfterDecision: boolean;
	readonly toolsSchemaValid: boolean;
	readonly toolsNeverThrowOnBadInput: boolean;
};

const expectedAgent: AgentExpected = {
	err: null,
	accessAndExpectRespected: true,
	viaAiTagged: true,
	streamedSingleSuggestionId: true,
	baseExcludesPendingAi: true,
	convergedAfterDecision: true,
	toolsSchemaValid: true,
	toolsNeverThrowOnBadInput: true
};

oracleProperty({
	id: 'ai-agent-peer-and-tools',
	owns: ['src/lib/ai/agent.ts#createAgentPeer', 'src/lib/ai/agent.ts#agentTools'],
	law: {
		statement:
			'For every offline AgentPeer history across room access levels, apply() writes atomically on matching expect and refuses stale expect or non-write access with zero writes; propose() tags records with via: "ai", streams chunks into one suggestionId, succeeds on suggest/write and refuses comment/read; syncing with a human reviewPlugin peer exposes text, block, and format proposals with via === "ai", excludes them from baseJSON(), and converges identically after acceptAll()/rejectAll(); and all 5 agentTools have type: "object" schemas and return invalid-input without throwing on malformed inputs.',
		authority:
			'Phase 4 v9.5.0 `edytor/ai/agent` peer & tool suite contract (`src/lib/ai/agent.ts`).',
		limits: 'Syncs two in-memory YDocs directly rather than over WebSocket transport.'
	},
	histories: {
		arbitrary: agentHistoryArb,
		runs: 80,
		fixedSeeds: [9504],
		bases: 2,
		states: [
			'apply-atomic-write',
			'apply-stale-zero-writes',
			'apply-refused-non-write',
			'propose-suggest-access-stream',
			'propose-refused-read-or-comment',
			'human-review-accept-all-converges',
			'human-review-reject-all-converges',
			'agent-tools-malformed-inputs'
		],
		constructed: [
			{
				name: 'apply-write-ok-seq',
				enters: ['apply-atomic-write'],
				build: (): AgentHistory => ({
					access: 'write',
					mode: 'apply',
					expectMatches: true,
					humanDecision: 'acceptAll',
					editText: 'AI edit'
				})
			},
			{
				name: 'apply-stale-seq',
				enters: ['apply-stale-zero-writes'],
				build: (): AgentHistory => ({
					access: 'write',
					mode: 'apply',
					expectMatches: false,
					humanDecision: 'rejectAll',
					editText: '🚀 update'
				})
			},
			{
				name: 'apply-suggest-refused-seq',
				enters: ['apply-refused-non-write'],
				build: (): AgentHistory => ({
					access: 'suggest',
					mode: 'apply',
					expectMatches: true,
					humanDecision: 'acceptAll',
					editText: 'AI edit'
				})
			},
			{
				name: 'propose-stream-suggest-seq',
				enters: ['propose-suggest-access-stream', 'human-review-accept-all-converges'],
				build: (): AgentHistory => ({
					access: 'suggest',
					mode: 'propose-stream',
					expectMatches: true,
					humanDecision: 'acceptAll',
					editText: '🚀 update'
				})
			},
			{
				name: 'propose-mixed-reject-seq',
				enters: ['human-review-reject-all-converges'],
				build: (): AgentHistory => ({
					access: 'suggest',
					mode: 'propose-mixed-interop',
					expectMatches: true,
					humanDecision: 'rejectAll',
					editText: 'café note'
				})
			},
			{
				name: 'propose-read-refused-seq',
				enters: ['propose-refused-read-or-comment'],
				build: (): AgentHistory => ({
					access: 'read',
					mode: 'propose-mixed-interop',
					expectMatches: true,
					humanDecision: 'acceptAll',
					editText: 'AI edit'
				})
			},
			{
				name: 'tools-valid-and-bad-seq',
				enters: ['agent-tools-malformed-inputs'],
				build: (): AgentHistory => ({
					access: 'write',
					mode: 'tools-valid-and-bad',
					expectMatches: true,
					humanDecision: 'acceptAll',
					editText: 'AI edit'
				})
			}
		]
	},
	model: () => expectedAgent,
	reached: (h) => {
		const tags = new Set<string>();
		if (h.mode === 'apply' && h.access === 'write' && h.expectMatches) {
			tags.add('apply-atomic-write');
		}
		if (h.mode === 'apply' && h.access === 'write' && !h.expectMatches) {
			tags.add('apply-stale-zero-writes');
		}
		if (h.mode === 'apply' && h.access !== 'write') {
			tags.add('apply-refused-non-write');
		}
		if (h.mode === 'propose-stream' && h.access === 'suggest' && h.expectMatches) {
			tags.add('propose-suggest-access-stream');
		}
		if (
			(h.mode === 'propose-stream' || h.mode === 'propose-mixed-interop') &&
			(h.access === 'read' || h.access === 'comment')
		) {
			tags.add('propose-refused-read-or-comment');
		}
		if (
			(h.mode === 'propose-stream' || h.mode === 'propose-mixed-interop') &&
			(h.access === 'write' || h.access === 'suggest') &&
			h.expectMatches
		) {
			if (h.humanDecision === 'acceptAll') tags.add('human-review-accept-all-converges');
			else tags.add('human-review-reject-all-converges');
		}
		if (h.mode === 'tools-valid-and-bad') tags.add('agent-tools-malformed-inputs');
		return tags;
	},
	driver: async (h, observe) => {
		const initial: JsonDoc = {
			children: [
				{ id: 'p0', type: 'paragraph', runs: [{ text: 'Hello world from doc' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Second block content' }] }
			]
		};

		const humanBackend = createCrdtBackend({ initial });
		const humanEditor = createEditor({
			backend: humanBackend,
			plugins: [
				richTextPlugin(),
				reviewPlugin({
					backend: humanBackend,
					user: { id: 'ada', name: 'Ada', color: '#2563eb' }
				})
			]
		});
		const review = getReviewController(humanEditor)!;

		const agent = createAgentPeer({
			room: 'oracle-room',
			actor: { id: 'ai-bot', name: 'Claude', color: '#7c3aed' },
			initialAccess: h.access
		});

		const syncBothWays = () => {
			const hToA = humanBackend.encodeState();
			const aToH = Y.encodeStateAsUpdate(agent.ydoc);
			Y.applyUpdate(agent.ydoc, hToA, 'remote');
			humanBackend.applyUpdate(aToH, 'remote');
			// Second pass guarantees full closure after any concurrent writes
			Y.applyUpdate(agent.ydoc, humanBackend.encodeState(), 'remote');
		};

		let err: string | null = null;
		let accessAndExpectRespected = true;
		let viaAiTagged = true;
		let streamedSingleSuggestionId = true;
		let baseExcludesPendingAi = true;
		let convergedAfterDecision = true;
		let toolsSchemaValid = true;
		let toolsNeverThrowOnBadInput = true;
		let detail: unknown = null;

		try {
			await agent.ready;
			syncBothWays();

			const preJson = canonicalJson(agent.read());
			const expectArg = h.expectMatches
				? { blockId: 'p0', text: 'Hello world from doc' }
				: { blockId: 'p0', text: 'STALE DIFFERENT TEXT' };

			if (h.mode === 'apply') {
				const ops: AgentOp[] = [
					{ op: 'replaceText', blockId: 'p0', offset: 6, length: 5, text: h.editText },
					{ op: 'formatText', blockId: 'p1', offset: 0, length: 6, marks: { bold: true } },
					{
						op: 'insertBlock',
						parentId: null,
						index: 2,
						block: { id: 'ai-b1', type: 'paragraph', runs: [{ text: 'Added by apply' }] }
					}
				];
				const res = agent.apply(ops, { expect: expectArg });
				if (h.access !== 'write') {
					accessAndExpectRespected =
						!res.ok && res.reason === 'readonly' && canonicalJson(agent.read()) === preJson;
				} else if (!h.expectMatches) {
					accessAndExpectRespected =
						!res.ok &&
						res.reason === 'stale' &&
						res.blockId === 'p0' &&
						canonicalJson(agent.read()) === preJson;
				} else {
					syncBothWays();
					const updatedP0 = agent.readBlock('p0');
					const addedBlock = agent.readBlock('ai-b1');
					accessAndExpectRespected =
						res.ok &&
						res.changed.length > 0 &&
						runsText(updatedP0?.runs ?? []) === `Hello ${h.editText} from doc` &&
						runsText(addedBlock?.runs ?? []) === 'Added by apply';
					convergedAfterDecision =
						canonicalJson(agent.read()) === canonicalJson(humanEditor.doc.toJSON());
				}
				if (!accessAndExpectRespected || !convergedAfterDecision) {
					detail ??= {
						mode: h.mode,
						res,
						agentDoc: agent.read(),
						humanDoc: humanEditor.doc.toJSON()
					};
				}
			} else if (h.mode === 'propose-stream' || h.mode === 'propose-mixed-interop') {
				const canPropose = h.access === 'write' || h.access === 'suggest';
				const sid = 'ai-sug-1';
				const firstOps: AgentOp[] =
					h.mode === 'propose-stream'
						? [{ op: 'insertText', blockId: 'p0', offset: 5, text: ` ${h.editText}` }]
						: [
								{ op: 'replaceText', blockId: 'p0', offset: 6, length: 5, text: h.editText },
								{ op: 'formatText', blockId: 'p1', offset: 0, length: 6, marks: { bold: true } },
								{
									op: 'insertBlock',
									parentId: null,
									index: 2,
									block: { id: 'ai-prop-b1', type: 'paragraph', runs: [{ text: 'Proposed block' }] }
								}
							];

				const r1 = agent.propose(firstOps, {
					suggestionId: sid,
					label: 'AI rewrite',
					expect: expectArg
				});

				if (!canPropose) {
					accessAndExpectRespected =
						!r1.ok &&
						r1.reason === 'readonly' &&
						canonicalJson(agent.read()) === preJson &&
						agent.listSuggestions().length === 0;
				} else if (!h.expectMatches) {
					accessAndExpectRespected =
						!r1.ok &&
						r1.reason === 'stale' &&
						r1.blockId === 'p0' &&
						canonicalJson(agent.read()) === preJson &&
						agent.listSuggestions().length === 0;
				} else {
					accessAndExpectRespected = r1.ok && r1.suggestionId === sid;
					if (h.mode === 'propose-stream') {
						// Stream a second chunk into the exact same suggestionId
						const r2 = agent.propose(
							[{ op: 'insertText', blockId: 'p1', offset: 0, text: '[chunk2] ' }],
							{ suggestionId: sid }
						);
						const recs = agent.listSuggestions();
						streamedSingleSuggestionId =
							r2.ok && r2.suggestionId === sid && recs.length === 1 && recs[0]!.id === sid;
					}

					syncBothWays();

					const agentRecs = agent.listSuggestions();
					const humanItems = review.list();
					viaAiTagged =
						agentRecs.length >= 1 &&
						agentRecs.every((r) => r.via === 'ai') &&
						humanItems.length >= 1 &&
						humanItems.every((it) => it.via === 'ai');

					// Human's baseJSON() must exclude all pending AI edits (matches pre-proposal doc)
					baseExcludesPendingAi = canonicalJson(review.baseJSON()) === preJson;

					if (h.mode === 'propose-mixed-interop') {
						const kinds = new Set(review.changes().map((c) => c.kind));
						if (!kinds.has('format') || !kinds.has('block')) {
							viaAiTagged = false;
							detail ??= { reason: 'missing-format-or-block-change', kinds: [...kinds] };
						}
					}

					if (h.humanDecision === 'acceptAll') review.acceptAll();
					else review.rejectAll();
					syncBothWays();

					const humanFinal = canonicalJson(humanEditor.doc.toJSON());
					const agentFinal = canonicalJson(agent.read());
					const settledClean = review.changes().length === 0 && agent.pendingChanges().length === 0;
					const rejectMatchesPre =
						h.humanDecision === 'rejectAll' ? humanFinal === preJson : humanFinal !== preJson;
					convergedAfterDecision = humanFinal === agentFinal && settledClean && rejectMatchesPre;

					if (
						!viaAiTagged ||
						!streamedSingleSuggestionId ||
						!baseExcludesPendingAi ||
						!convergedAfterDecision
					) {
						detail ??= {
							mode: h.mode,
							humanDecision: h.humanDecision,
							agentRecs,
							humanItems: humanItems.map((i) => ({ id: i.id, kind: i.kind, via: i.via })),
							baseExcludesPendingAi,
							settledClean,
							rejectMatchesPre,
							humanFinal,
							agentFinal
						};
					}
				}
			} else {
				// tools-valid-and-bad
				const tools = agentTools(agent);
				const names = tools.map((t) => t.name);
				const expectedNames = [
					'edytor_read',
					'edytor_read_block',
					'edytor_apply',
					'edytor_propose',
					'edytor_list_suggestions'
				];
				toolsSchemaValid =
					JSON.stringify(names) === JSON.stringify(expectedNames) &&
					tools.every(
						(t) =>
							t.description.length > 0 &&
							t.inputSchema.type === 'object' &&
							typeof t.inputSchema.properties === 'object' &&
							t.inputSchema.additionalProperties === false
					);

				const byName = new Map(tools.map((t) => [t.name, t]));

				// Valid tool calls
				const readRes = await byName.get('edytor_read')!.execute({});
				const blockRes = await byName.get('edytor_read_block')!.execute({ blockId: 'p0' });
				const listRes = await byName.get('edytor_list_suggestions')!.execute({});
				if (
					canonicalJson(readRes as JsonDoc) !== preJson ||
					runsText((blockRes as BlockSpec | null)?.runs ?? []) !== 'Hello world from doc' ||
					!Array.isArray(listRes)
				) {
					accessAndExpectRespected = false;
					detail ??= { reason: 'valid-read-tool-mismatch', readRes, blockRes, listRes };
				}

				const propToolRes = (await byName.get('edytor_propose')!.execute({
					ops: [{ op: 'insertText', blockId: 'p0', offset: 0, text: `${h.editText}: ` }],
					label: 'Tool suggestion',
					suggestionId: 'tool-sug-1',
					expect: expectArg
				})) as { ok: boolean; reason?: string; suggestionId?: string };

				const canPropose = h.access === 'write' || h.access === 'suggest';
				if (!canPropose) {
					accessAndExpectRespected &&= !propToolRes.ok && propToolRes.reason === 'readonly';
				} else if (!h.expectMatches) {
					accessAndExpectRespected &&= !propToolRes.ok && propToolRes.reason === 'stale';
				} else {
					accessAndExpectRespected &&= propToolRes.ok && propToolRes.suggestionId === 'tool-sug-1';
					const recs = (await byName.get('edytor_list_suggestions')!.execute({})) as {
						via?: string;
					}[];
					viaAiTagged = recs.some((r) => r.via === 'ai');
				}

				// Malformed inputs MUST NEVER throw and MUST return { ok: false, reason: 'invalid-input' }
				const docBeforeBad = canonicalJson(agent.read());
				for (const bad of MALFORMED_COMMON_TOOL_INPUTS) {
					for (const toolName of ['edytor_apply', 'edytor_propose'] as const) {
						try {
							const out = (await byName.get(toolName)!.execute(bad)) as {
								ok?: boolean;
								reason?: string;
							};
							if (!out || out.ok !== false || out.reason !== 'invalid-input') {
								toolsNeverThrowOnBadInput = false;
								detail ??= { reason: 'bad-input-not-rejected', toolName, bad, out };
							}
						} catch (e) {
							toolsNeverThrowOnBadInput = false;
							detail ??= { reason: 'tool-threw', toolName, bad, error: String(e) };
						}
					}
					// Also test edytor_read_block with malformed inputs
					try {
						const rbOut = (await byName.get('edytor_read_block')!.execute(bad)) as {
							ok?: boolean;
							reason?: string;
						};
						if (!rbOut || rbOut.ok !== false || rbOut.reason !== 'invalid-input') {
							toolsNeverThrowOnBadInput = false;
							detail ??= { reason: 'read-block-bad-input-not-rejected', bad, rbOut };
						}
					} catch (e) {
						toolsNeverThrowOnBadInput = false;
						detail ??= { reason: 'read-block-threw', bad, error: String(e) };
					}
				}
				for (const bad of MALFORMED_PROPOSE_TOOL_INPUTS) {
					try {
						const out = (await byName.get('edytor_propose')!.execute(bad)) as {
							ok?: boolean;
							reason?: string;
						};
						if (!out || out.ok !== false || out.reason !== 'invalid-input') {
							toolsNeverThrowOnBadInput = false;
							detail ??= { reason: 'bad-propose-input-not-rejected', bad, out };
						}
					} catch (e) {
						toolsNeverThrowOnBadInput = false;
						detail ??= { reason: 'propose-tool-threw', bad, error: String(e) };
					}
				}
				if (canonicalJson(agent.read()) !== docBeforeBad) {
					toolsNeverThrowOnBadInput = false;
					detail ??= { reason: 'malformed-input-mutated-doc' };
				}
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			agent.destroy();
			humanEditor.destroy();
			humanBackend.destroy();
		}

		observe('agent-peer', {
			err,
			accessAndExpectRespected,
			viaAiTagged,
			streamedSingleSuggestionId,
			baseExcludesPendingAi,
			convergedAfterDecision,
			toolsSchemaValid,
			toolsNeverThrowOnBadInput,
			...(detail !== null ? { detail } : {})
		});
	},
	check: (_h, observations, expected) => {
		const actual = observations[0]?.value;
		return differs('agent-peer', 'ai-agent-peer-and-tools', actual, expected) ?? pass;
	},
	calibrations: [
		{
			name: 'rejects-missing-via-ai-tag',
			law: 'ai-agent-peer-and-tools',
			history: { constructed: 'propose-stream-suggest-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), viaAiTagged: false }
				}))
		},
		{
			name: 'rejects-tool-throwing-on-bad-input',
			law: 'ai-agent-peer-and-tools',
			history: { constructed: 'tools-valid-and-bad-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), toolsNeverThrowOnBadInput: false }
				}))
		}
	]
});
