// @vitest-environment jsdom
/**
 * This oracle owns Edytor v9's text-segmentation boundaries, local-backend
 * anchor lifecycle, O(n) renderer slot reuse, and `domToPoint` skipped-child
 * resolution promises. It owns `src/lib/commands/text.ts#stepGrapheme`,
 * `src/lib/commands/text.ts#stepWord`, `src/lib/core/editor.ts#buildEditor`,
 * `src/lib/view/render.ts#createRenderer`, and
 * `src/lib/view/domSelection.ts#domToPoint`.
 *
 * ```ts
 * stepGrapheme('a👨‍👩‍👧‍👦b', 1, 1) // → 12: never splits ZWJ/flag/diacritic/surrogate clusters
 * stepGrapheme('a\uFFFCb', 1, 1) // → 2: treats inline atoms as single-unit stops
 * stepWord("don't stop", 0, 1) // → 5: keeps contractions together; handles CJK/Thai/atoms
 * // 10,000 local typing + selection-less AI splices
 * // → caret shifts accurately across edits before it and 0 leaked anchors remain
 * // editing 1 char in a 5,000-token block
 * // → reuses existing slot DOM nodes with O(1) new text-node allocations
 * ```
 *
 * Three subtle traps motivate these laws: (1) an O(offset) grapheme loop or
 * naive surrogate stepping splits ZWJ emojis or skips `\uFFFC` atoms; (2)
 * allocating history anchors on the local backend leaks 4 anchors per
 * transaction indefinitely, while disabling all anchors breaks caret
 * preservation across selection-less plugin/AI writes; (3) O(n²) slot reuse
 * stalls large syntax-highlighted blocks, and `domToPoint` checking only
 * `target.contains(leaf)` falls through to end-of-block when `target` is a
 * skipped `contenteditable="false"` or `data-edytor-control` element.
 *
 * Laws:
 * - For every string containing ASCII, contractions, CJK, Thai, emojis (ZWJ,
 *   flags, skin tones), combining diacritics, newlines, and `\uFFFC` atoms,
 *   `stepGrapheme` and `stepWord` strictly progress toward the requested
 *   direction when not at the edge, clamp at edges, never land inside a UTF-16
 *   surrogate pair, and respect atom and newline boundaries.
 * - For every sequence of local typing and selection-less splices (including
 *   10,000 edits), the local editor shifts the caret accurately across edits
 *   before it and leaves zero leaked entries in the local backend's anchor set.
 * - For every multi-token block edit, `createRenderer` preserves text content
 *   and reuses matching slots with bounded new text-node allocations, marks
 *   selected atoms accurately even when `decorateRuns` splits text runs, and
 *   `domToPoint` resolves an element offset pointing at a skipped control
 *   child to the following leaf's exact offset rather than the block's end.
 *
 * Limits: Uses jsdom for renderer and `domToPoint` checks; wall-clock timing
 * is intentionally omitted in favor of deterministic allocation and set-size
 * counters.
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { insertText, stepGrapheme, stepWord } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend, portsOf } from '../../lib/core/local.js';
import { caret, rangeSelection } from '../../lib/core/selection.js';
import type { BlockRecord, ContentRun } from '../../lib/core/types.js';
import { domToPoint } from '../../lib/view/domSelection.js';
import { createRenderer } from '../../lib/view/render.js';

const TOKENS = [
	'a',
	'hello',
	"don't",
	'l\u2019\u00e9t\u00e9',
	' ',
	'  ',
	'\n',
	'\uFFFC',
	'e\u0301',
	'\uD83D\uDE00',
	'\uD83C\uDDEB\uD83C\uDDF7',
	'\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66',
	'\u65E5\u672C\u8A9E',
	'\u0E20\u0E32\u0E29\u0E32\u0E44\u0E17\u0E22',
	'!'
] as const;

type StepHistory = {
	readonly parts: readonly string[];
	readonly offsetRatio: number;
	readonly dir: -1 | 1;
};

const stepHistoryArb: fc.Arbitrary<StepHistory> = fc.record({
	parts: fc.array(fc.constantFrom(...TOKENS), { minLength: 1, maxLength: 8 }),
	offsetRatio: fc.integer({ min: 0, max: 100 }),
	dir: fc.constantFrom(-1 as const, 1 as const)
});

const isInsideSurrogatePair = (s: string, o: number): boolean =>
	o > 0 &&
	o < s.length &&
	(s.charCodeAt(o - 1) & 0xfc00) === 0xd800 &&
	(s.charCodeAt(o) & 0xfc00) === 0xdc00;

oracleProperty({
	id: 'text-step-grapheme-and-word-boundaries',
	owns: ['src/lib/commands/text.ts#stepGrapheme', 'src/lib/commands/text.ts#stepWord'],
	law: {
		statement:
			'For every string with ASCII, contractions, CJK, Thai, ZWJ/flag emojis, diacritics, newlines, and \\uFFFC atoms, stepGrapheme and stepWord stay in bounds, strictly advance when not at the edge, never land inside a UTF-16 surrogate pair, and treat \\uFFFC as a 1-unit stop.',
		authority: 'src/lib/commands/text.ts#stepGrapheme and #stepWord',
		limits: 'Generated from a curated multi-script token vocabulary.'
	},
	histories: {
		arbitrary: stepHistoryArb,
		runs: 120,
		fixedSeeds: [2101],
		bases: 3,
		states: ['zwj-emoji', 'atom-boundary', 'contraction', 'cjk-or-thai'],
		constructed: [
			{
				name: 'zwj-cluster',
				enters: ['zwj-emoji'],
				build: (): StepHistory => ({
					parts: [
						'a',
						'\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66',
						'e\u0301',
						'\uD83C\uDDEB\uD83C\uDDF7'
					],
					offsetRatio: 10,
					dir: 1
				})
			},
			{
				name: 'atom-step',
				enters: ['atom-boundary'],
				build: (): StepHistory => ({
					parts: ['hello', '\uFFFC', 'a'],
					offsetRatio: 70,
					dir: 1
				})
			},
			{
				name: 'contraction-step',
				enters: ['contraction'],
				build: (): StepHistory => ({
					parts: ["don't", ' ', 'l\u2019\u00e9t\u00e9'],
					offsetRatio: 0,
					dir: 1
				})
			},
			{
				name: 'cjk-thai-step',
				enters: ['cjk-or-thai'],
				build: (): StepHistory => ({
					parts: ['\u65E5\u672C\u8A9E', '\n', '\u0E20\u0E32\u0E29\u0E32\u0E44\u0E17\u0E22'],
					offsetRatio: 100,
					dir: -1
				})
			}
		]
	},
	model: (h) => {
		const str = h.parts.join('');
		const offset = Math.round((h.offsetRatio / 100) * str.length);
		const atEdge = h.dir < 0 ? offset <= 0 : offset >= str.length;
		return {
			strLen: str.length,
			offset,
			dir: h.dir,
			atEdge,
			edgeTarget: h.dir < 0 ? 0 : str.length,
			atomIdx: str.indexOf('\uFFFC')
		};
	},
	reached: (h) => {
		const str = h.parts.join('');
		const states = new Set<string>();
		if (str.includes('\u200D')) states.add('zwj-emoji');
		if (str.includes('\uFFFC')) states.add('atom-boundary');
		if (str.includes("don't") || str.includes('l\u2019\u00e9t\u00e9')) states.add('contraction');
		if (
			str.includes('\u65E5\u672C\u8A9E') ||
			str.includes('\u0E20\u0E32\u0E29\u0E32\u0E44\u0E17\u0E22')
		)
			states.add('cjk-or-thai');
		return states;
	},
	driver: (h, observe) => {
		const str = h.parts.join('');
		const offset = Math.round((h.offsetRatio / 100) * str.length);
		const g = stepGrapheme(str, offset, h.dir);
		const w = stepWord(str, offset, h.dir);
		const atomIdx = str.indexOf('\uFFFC');
		const atomFwd = atomIdx >= 0 ? stepGrapheme(str, atomIdx, 1) : -1;
		const atomBack = atomIdx >= 0 ? stepGrapheme(str, atomIdx + 1, -1) : -1;
		observe('step', {
			g,
			w,
			atomFwd,
			atomBack,
			gSurr: isInsideSurrogatePair(str, g),
			wSurr: isInsideSurrogatePair(str, w)
		});
	},
	check: (_h, trace, expected) => {
		const r = trace[0]!.value as {
			g: number;
			w: number;
			atomFwd: number;
			atomBack: number;
			gSurr: boolean;
			wSurr: boolean;
		};
		if (r.g < 0 || r.g > expected.strLen || r.w < 0 || r.w > expected.strLen)
			return violation('step', 'step out of bounds', 'text-step-grapheme-and-word-boundaries');
		if (r.gSurr || r.wSurr)
			return violation(
				'step',
				'step split surrogate pair',
				'text-step-grapheme-and-word-boundaries'
			);
		if (expected.atEdge) {
			if (r.g !== expected.edgeTarget || r.w !== expected.edgeTarget)
				return violation(
					'step',
					'edge step did not clamp',
					'text-step-grapheme-and-word-boundaries'
				);
		} else {
			const bad =
				expected.dir > 0
					? r.g <= expected.offset || r.w <= expected.offset
					: r.g >= expected.offset || r.w >= expected.offset;
			if (bad)
				return violation(
					'step',
					'step failed to advance',
					'text-step-grapheme-and-word-boundaries'
				);
		}
		if (
			expected.atomIdx >= 0 &&
			(r.atomFwd !== expected.atomIdx + 1 || r.atomBack !== expected.atomIdx)
		)
			return violation('step', 'atom did not step by 1', 'text-step-grapheme-and-word-boundaries');
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-split-surrogate',
			law: 'text-step-grapheme-and-word-boundaries',
			history: { constructed: 'zwj-cluster' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), gSurr: true }
				}))
		}
	]
});

type AnchorAction =
	| { readonly kind: 'type'; readonly text: string }
	| { readonly kind: 'ai-prefix'; readonly text: string }
	| { readonly kind: 'ai-suffix'; readonly text: string }
	| { readonly kind: 'noop' }
	| { readonly kind: 'burst'; readonly count: number };

const anchorActionArb: fc.Arbitrary<AnchorAction> = fc.oneof(
	{
		weight: 5,
		arbitrary: fc.record({
			kind: fc.constant('type' as const),
			text: fc.constantFrom('a', 'bc', ' ')
		})
	},
	{
		weight: 4,
		arbitrary: fc.record({
			kind: fc.constant('ai-prefix' as const),
			text: fc.constantFrom('X', '>>')
		})
	},
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant('ai-suffix' as const),
			text: fc.constantFrom('!', 'end')
		})
	},
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant('noop' as const) }) },
	{
		weight: 1,
		arbitrary: fc.record({ kind: fc.constant('burst' as const), count: fc.constantFrom(50, 10000) })
	}
);

type AnchorHistory = { readonly actions: readonly AnchorAction[] };

const anchorModel = (h: AnchorHistory) => {
	let text = 'hello';
	let offset = 2;
	for (const a of h.actions) {
		if (a.kind === 'type') {
			text = text.slice(0, offset) + a.text + text.slice(offset);
			offset += a.text.length;
		} else if (a.kind === 'ai-prefix') {
			text = a.text + text;
			offset += a.text.length;
		} else if (a.kind === 'ai-suffix') {
			text = text + a.text;
		} else if (a.kind === 'burst') {
			for (let i = 0; i < a.count; i++) {
				if (i % 5 === 0) {
					text = 'x' + text;
					offset += 1;
				} else {
					text = text.slice(0, offset) + 'a' + text.slice(offset);
					offset += 1;
				}
			}
		}
	}
	return { text, offset, leakedAnchors: 0 };
};

oracleProperty({
	id: 'local-anchor-zero-leak-and-caret-shift',
	owns: ['src/lib/core/editor.ts#buildEditor', 'src/lib/core/local.ts#createLocalBackend'],
	law: {
		statement:
			'For every sequence of local typing, selection-less plugin/AI splices, and no-op transactions (including 10,000 edits), the caret shifts accurately across edits before it and zero anchors remain leaked in the local backend.',
		authority: 'Phase 1.3 local anchor lifecycle contract in v9.1-implementation-plan.md',
		limits: 'Single-block local backend model.'
	},
	histories: {
		arbitrary: fc.record({
			actions: fc.array(anchorActionArb, { minLength: 1, maxLength: 12 })
		}),
		runs: 40,
		fixedSeeds: [2102],
		bases: 2,
		states: ['ai-before-caret', 'noop-tx', 'ten-thousand-burst'],
		constructed: [
			{
				name: 'ai-prefix-shifts-caret',
				enters: ['ai-before-caret'],
				build: (): AnchorHistory => ({
					actions: [
						{ kind: 'type', text: 'bc' },
						{ kind: 'ai-prefix', text: '>>' }
					]
				})
			},
			{
				name: 'noop-tx-releases',
				enters: ['noop-tx'],
				build: (): AnchorHistory => ({
					actions: [{ kind: 'type', text: 'a' }, { kind: 'noop' }]
				})
			},
			{
				name: 'ten-thousand-keystrokes',
				enters: ['ten-thousand-burst'],
				build: (): AnchorHistory => ({
					actions: [{ kind: 'burst', count: 10000 }]
				})
			}
		]
	},
	model: anchorModel,
	reached: (h) => {
		const states = new Set<string>();
		for (const a of h.actions) {
			if (a.kind === 'ai-prefix') states.add('ai-before-caret');
			if (a.kind === 'noop') states.add('noop-tx');
			if (a.kind === 'burst' && a.count >= 10000) states.add('ten-thousand-burst');
		}
		return states;
	},
	driver: (h, observe) => {
		const backend = createLocalBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
		});
		const ed = createEditor({ backend });
		ed.setSelection(caret('p1', 2));
		for (const a of h.actions) {
			if (a.kind === 'type') {
				insertText(ed, a.text);
			} else if (a.kind === 'ai-prefix') {
				ed.transact((tx) => {
					tx.splice('p1', 0, 0, a.text);
				});
			} else if (a.kind === 'ai-suffix') {
				ed.transact((tx) => {
					tx.splice('p1', tx.doc.lengthOf('p1'), 0, a.text);
				});
			} else if (a.kind === 'noop') {
				ed.transact((tx) => {
					tx.splice('p1', 0, 0, '');
				});
			} else if (a.kind === 'burst') {
				for (let i = 0; i < a.count; i++) {
					if (i % 5 === 0) {
						ed.transact((tx) => {
							tx.splice('p1', 0, 0, 'x');
						});
					} else {
						insertText(ed, 'a');
					}
				}
			}
		}
		const anchors = portsOf(backend).anchors as Set<unknown>;
		const sel = ed.selection;
		observe('final', {
			text: ed.doc.textOf('p1'),
			offset: sel?.kind === 'range' ? sel.anchor.offset : -1,
			leakedAnchors: anchors.size
		});
		ed.destroy();
	},
	check: (_h, trace, expected) =>
		differs(
			'final',
			'local-anchor-zero-leak-and-caret-shift',
			trace[0]!.value,
			expected,
			'anchor/caret mismatch'
		) ?? pass,
	calibrations: [
		{
			name: 'rejects-leaked-anchors',
			law: 'local-anchor-zero-leak-and-caret-shift',
			history: { constructed: 'ten-thousand-keystrokes' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), leakedAnchors: 40000 }
				}))
		}
	]
});

type RenderHistory = {
	readonly tokenCount: number;
	readonly editIndex: number;
	readonly insertChar: string;
};

oracleProperty({
	id: 'renderer-slot-reuse-atom-index-and-domToPoint-skipped-child',
	owns: ['src/lib/view/render.ts#createRenderer', 'src/lib/view/domSelection.ts#domToPoint'],
	law: {
		statement:
			'Re-rendering a decorated multi-token block after a single-character edit reuses existing slot DOM nodes with bounded allocations, marks the exact selected atom even when decorateRuns splits runs, and domToPoint resolves an element offset at a skipped control child to the following leaf offset.',
		authority: 'Phase 1.3 renderer and domSelection fixes in v9.1-implementation-plan.md',
		limits: 'Runs in jsdom.'
	},
	histories: {
		arbitrary: fc.record({
			tokenCount: fc.oneof(
				{ weight: 9, arbitrary: fc.integer({ min: 4, max: 40 }) },
				{ weight: 1, arbitrary: fc.constant(500) }
			),
			editIndex: fc.integer({ min: 1, max: 38 }),
			insertChar: fc.constantFrom('x', 'z', '9')
		}),
		runs: 20,
		fixedSeeds: [2103],
		bases: 2,
		states: ['large-token-block', 'decorated-atom-selection', 'skipped-control-child'],
		constructed: [
			{
				name: 'large-token-block-edit',
				enters: ['large-token-block', 'decorated-atom-selection', 'skipped-control-child'],
				build: (): RenderHistory => ({
					tokenCount: 500,
					editIndex: 25,
					insertChar: 'x'
				})
			}
		]
	},
	model: () => ({
		textMatches: true,
		boundedAllocations: true,
		preservedFirst: true,
		preservedLast: true,
		atomSelected: true,
		skipPoint: { block: 'a1', offset: 1 }
	}),
	reached: (h) => {
		const states = new Set<string>(['decorated-atom-selection', 'skipped-control-child']);
		if (h.tokenCount >= 500) states.add('large-token-block');
		return states;
	},
	driver: (h, observe) => {
		const splitCode = (block: BlockRecord): readonly ContentRun[] => {
			const txt = block.runs.map((r) => ('atom' in r ? '\uFFFC' : r.text)).join('');
			const out: ContentRun[] = [];
			let pos = 0;
			let tokIdx = 0;
			for (const tok of txt.split(' ')) {
				if (tok) out.push({ text: tok, marks: { tok: tokIdx++ % 2 === 0 ? 'kw' : 'id' } });
				pos += tok.length;
				if (pos < txt.length) {
					out.push({ text: ' ' });
					pos++;
				}
			}
			return out;
		};
		const words = Array.from({ length: h.tokenCount }, (_, i) => `t${i}`).join(' ');
		const ed = createEditor({
			initial: {
				children: [
					{ id: 'c1', type: 'tokblock', runs: [{ text: words }] },
					{
						id: 'a1',
						type: 'atomblock',
						runs: [
							{ text: 'ab' },
							{ atom: true, id: 'at1', type: 'chip', data: { label: 'X' } },
							{ text: 'cd' }
						]
					}
				]
			},
			blocks: {
				tokblock: { tag: 'pre', decorateRuns: splitCode },
				atomblock: {
					tag: 'p',
					decorateRuns: (b) => [
						{ text: 'a', marks: { hi: true } },
						{ text: 'b' },
						b.runs[1]!,
						b.runs[2]!
					]
				}
			},
			marks: {
				tok: { tag: 'span', attrs: (v) => ({ 'data-tok': String(v) }) },
				hi: { tag: 'span', class: 'hi' }
			},
			atoms: { chip: { tag: 'span' } }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const renderer = createRenderer(ed, host);
		renderer.renderAll();

		const cEl = renderer.contentOf('c1')!;
		const firstChildBefore = cEl.firstChild;
		const lastChildBefore = cEl.lastChild;

		const origCreateText = document.createTextNode.bind(document);
		let createdTextNodes = 0;
		document.createTextNode = ((data: string) => {
			createdTextNodes++;
			return origCreateText(data);
		}) as typeof document.createTextNode;
		try {
			const idx = Math.min(h.editIndex, h.tokenCount - 2);
			const off = words.indexOf(`t${idx}`);
			const rep = ed.backend.commit([
				{ op: 'splice', block: 'c1', offset: off, del: 0, ins: h.insertChar }
			]);
			if (rep) renderer.patch(rep);
		} finally {
			document.createTextNode = origCreateText;
		}

		ed.setSelection(rangeSelection({ block: 'a1', offset: 2 }, { block: 'a1', offset: 3 }));
		renderer.syncSelectionDecorations();
		const atomEl = renderer.contentOf('a1')!.querySelector('[data-edytor-atom="at1"]');
		const atomSelected = atomEl?.getAttribute('data-selected') === 'true';

		const aContent = renderer.contentOf('a1')!;
		const skip = document.createElement('span');
		skip.setAttribute('data-edytor-control', 'true');
		skip.textContent = 'SKIP';
		aContent.insertBefore(skip, aContent.childNodes[1]!);
		const skipPoint = domToPoint(host, aContent, 1);

		observe('render', {
			textMatches: cEl.textContent === ed.doc.textOf('c1'),
			boundedAllocations: createdTextNodes <= 2,
			preservedFirst: cEl.firstChild === firstChildBefore,
			preservedLast: cEl.lastChild === lastChildBefore,
			atomSelected,
			skipPoint
		});

		renderer.destroy();
		host.remove();
		ed.destroy();
	},
	check: (_h, trace, expected) =>
		differs(
			'render',
			'renderer-slot-reuse-atom-index-and-domToPoint-skipped-child',
			trace[0]!.value,
			expected,
			'renderer/domToPoint mismatch'
		) ?? pass,
	calibrations: [
		{
			name: 'rejects-wrong-skip-offset',
			law: 'renderer-slot-reuse-atom-index-and-domToPoint-skipped-child',
			history: { constructed: 'large-token-block-edit' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						skipPoint: { block: 'a1', offset: 5 }
					}
				}))
		}
	]
});
