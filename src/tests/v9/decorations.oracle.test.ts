// @vitest-environment jsdom
import { oracleProperty, pass, violation } from '@tanstack/oracles';
import fc from 'fast-check';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	caret,
	codePlugin,
	createEditor,
	createFindController,
	createLocalBackend,
	createView,
	domToPoint,
	findControllerOf,
	findPlugin,
	insertText,
	pointToDom,
	readDomText,
	richTextPlugin,
	type BlockDecorator,
	type BlockDecorations,
	type ContentRun,
	type Editor,
	type InlineDecoration
} from '../../lib/core-entry.js';
import { applyInlineDecorations } from '../../lib/view/decorations.js';

type DecoOp =
	| {
			kind: 'inline';
			from: number;
			to: number;
			cls?: string;
			tag?: string;
			before?: string;
			after?: string;
	  }
	| { kind: 'ghost'; at: number; before?: string; after?: string }
	| { kind: 'blockAttrs'; cls?: string; flag?: string }
	| { kind: 'clear' };

type RunSpec =
	| { kind: 'text'; text: string; mark: 'none' | 'bold' | 'italic' }
	| { kind: 'atom'; id: string; label: string };

type DecoCase = {
	runs: RunSpec[];
	ops: DecoOp[];
};

const runArb: fc.Arbitrary<RunSpec> = fc.oneof(
	fc.record({
		kind: fc.constant('text' as const),
		text: fc.constantFrom('hello', ' world', 'a😀b', '👨‍👩‍👧', 'foo', 'c'),
		mark: fc.constantFrom('none' as const, 'bold' as const, 'italic' as const)
	}),
	fc.record({
		kind: fc.constant('atom' as const),
		id: fc.constantFrom('a1', 'a2'),
		label: fc.constantFrom('@ada', '@bob')
	})
);

const opArb: fc.Arbitrary<DecoOp> = fc.oneof(
	fc.record({
		kind: fc.constant('inline' as const),
		from: fc.integer({ min: -2, max: 20 }),
		to: fc.integer({ min: -2, max: 20 }),
		cls: fc.constantFrom(undefined, 'hl', 'hl err'),
		tag: fc.constantFrom(undefined, 'a', 'b'),
		before: fc.constantFrom(undefined, '[', '^', 'ghost'),
		after: fc.constantFrom(undefined, ']', '$', 'Ask AI...')
	}),
	fc.record({
		kind: fc.constant('ghost' as const),
		at: fc.integer({ min: 0, max: 12 }),
		before: fc.constantFrom(undefined, '^', 'ghost'),
		after: fc.constantFrom(undefined, 'Ask AI...', '$')
	}),
	fc.record({
		kind: fc.constant('blockAttrs' as const),
		cls: fc.constantFrom(undefined, 'focused', 'warn note'),
		flag: fc.constantFrom(undefined, '1', '2')
	}),
	fc.record({ kind: fc.constant('clear' as const) })
);

const toContentRuns = (specs: readonly RunSpec[]): ContentRun[] =>
	specs.map((r) =>
		r.kind === 'atom'
			? { atom: true, id: r.id, type: 'mention', data: { label: r.label } }
			: r.mark === 'none'
				? { text: r.text }
				: { text: r.text, marks: { [r.mark]: true } }
	);

const caseArb: fc.Arbitrary<DecoCase> = fc.record({
	runs: fc.array(runArb, { minLength: 0, maxLength: 4 }),
	ops: fc.array(opArb, { minLength: 1, maxLength: 5 })
});

const isSurrMiddle = (s: string, o: number) =>
	o > 0 &&
	o < s.length &&
	(s.charCodeAt(o - 1) & 0xfc00) === 0xd800 &&
	(s.charCodeAt(o) & 0xfc00) === 0xdc00;

const runDecoHistory = (c: DecoCase, crdt: boolean) => {
	let activeDeco: BlockDecorations | null = null;
	const targetId = 'p1';
	const sibId = 'p2';
	const host = document.createElement('div');
	document.body.appendChild(host);
	const backend = crdt ? createCrdtBackend() : createLocalBackend();
	const editor: Editor = createEditor({
		backend,
		placeholder: 'Type here',
		plugins: [
			richTextPlugin(),
			() => ({
				atoms: { mention: { tag: 'span' } },
				decorate: ((b) => (b.id === targetId ? activeDeco : null)) as BlockDecorator
			})
		],
		initial: {
			children: [
				{ id: targetId, type: 'paragraph', runs: toContentRuns(c.runs) },
				{ id: sibId, type: 'paragraph', runs: [{ text: 'sibling' }] }
			]
		}
	});
	const view = createView(editor, host);
	try {
		const sibNodeBefore = view.renderer.blockOf(sibId);
		const jsonBefore = JSON.stringify(editor.doc.toJSON());
		const versionBefore = editor.version;
		editor.setSelection(caret(targetId, 0));

		let domTextMatches = true;
		let pointsRoundtrip = true;
		let modelUntouched = true;
		let emptyPlaceholderSuppressed = true;
		let cleanRemoval = true;
		let decosLanded = true;
		let siblingPreserved = true;
		let lastFail = '';

		const checkAtomsClean = (cEl: HTMLElement) =>
			[...cEl.querySelectorAll('[data-edytor-atom]')].every(
				(a) =>
					!a.hasAttribute('data-tag') &&
					!a.hasAttribute('data-edytor-before') &&
					!a.hasAttribute('data-edytor-after') &&
					!a.classList.contains('hl') &&
					!a.classList.contains('err')
			);

		const checkAll = (step: string, expectEmptyGhost: boolean) => {
			const cEl = view.renderer.contentOf(targetId)!;
			const modelText = editor.doc.textOf(targetId);
			const domText = readDomText(cEl);
			if (domText !== modelText) {
				domTextMatches = false;
				lastFail = `${step}: domText ${JSON.stringify(domText)} !== ${JSON.stringify(modelText)}`;
			}
			if (
				JSON.stringify(editor.doc.toJSON()) !== jsonBefore ||
				editor.backend.canUndo() ||
				editor.backend.canRedo()
			) {
				modelUntouched = false;
				lastFail = `${step}: model/undo mutated`;
			}
			if (view.renderer.blockOf(sibId) !== sibNodeBefore) {
				siblingPreserved = false;
				lastFail = `${step}: sibling DOM node replaced`;
			}
			if (expectEmptyGhost && !modelText.length) {
				if (!cEl.hasAttribute('data-edytor-before') || cEl.hasAttribute('data-placeholder')) {
					emptyPlaceholderSuppressed = false;
					lastFail = `${step}: empty ghost placeholder state wrong`;
				}
			}
			for (let o = 0; o <= modelText.length; o++) {
				if (isSurrMiddle(modelText, o)) continue;
				const dp = pointToDom(view.renderer.contentOf, { block: targetId, offset: o });
				const back = dp ? domToPoint(host, dp.node, dp.offset) : null;
				if (!back || back.block !== targetId || back.offset !== o) {
					pointsRoundtrip = false;
					lastFail = `${step}: offset ${o} -> ${JSON.stringify(back)} (text=${JSON.stringify(modelText)})`;
					break;
				}
			}
		};

		const inlines: InlineDecoration[] = [];
		let attrs: Record<string, string | null> | undefined;
		for (let i = 0; i < c.ops.length; i++) {
			const op = c.ops[i]!;
			if (op.kind === 'inline') {
				inlines.push({
					from: op.from,
					to: op.to,
					class: op.cls,
					attrs: op.tag ? { 'data-tag': op.tag } : undefined,
					before: op.before,
					after: op.after
				});
				activeDeco = { inline: [...inlines], attrs };
			} else if (op.kind === 'ghost') {
				inlines.push({ from: op.at, to: op.at, before: op.before, after: op.after });
				activeDeco = { inline: [...inlines], attrs };
			} else if (op.kind === 'blockAttrs') {
				attrs = {
					...(op.cls ? { class: op.cls } : {}),
					...(op.flag ? { 'data-flag': op.flag } : {})
				};
				activeDeco = { inline: [...inlines], attrs };
			} else {
				inlines.length = 0;
				attrs = undefined;
				activeDeco = null;
			}
			editor.invalidate([targetId]);
			const hasEmptyGhost =
				!editor.doc.lengthOf(targetId) &&
				inlines.some((d) => d.from <= 0 && d.to >= 0 && !!(d.before || d.after));
			checkAll(`op#${i}:${op.kind}`, hasEmptyGhost);
			const bEl = view.renderer.blockOf(targetId)!;
			const cEl = view.renderer.contentOf(targetId)!;
			const totalLen = editor.doc.lengthOf(targetId);
			if (op.kind === 'inline' && totalLen > 0) {
				const f = Math.max(0, Math.min(op.from, totalLen));
				const t = Math.max(0, Math.min(op.to, totalLen));
				if (f < t && op.cls) {
					const cls0 = op.cls.split(' ')[0]!;
					if (!cEl.querySelector(`.${cls0}`)) {
						decosLanded = false;
						lastFail = `op#${i}: expected inline class .${cls0} on [${f},${t})`;
					}
				}
				if (f < t && op.tag && !cEl.querySelector(`[data-tag="${op.tag}"]`)) {
					decosLanded = false;
					lastFail = `op#${i}: expected inline [data-tag="${op.tag}"] on [${f},${t})`;
				}
			} else if (op.kind === 'blockAttrs') {
				if (
					(op.flag && bEl.getAttribute('data-flag') !== op.flag) ||
					(op.cls && !bEl.classList.contains(op.cls.split(' ')[0]!))
				) {
					decosLanded = false;
					lastFail = `op#${i}: expected blockAttrs ${JSON.stringify(op)} to land`;
				}
			} else if (op.kind === 'clear') {
				if (
					cEl.querySelector('[data-edytor-deco]') ||
					cEl.hasAttribute('data-edytor-before') ||
					bEl.hasAttribute('data-flag') ||
					bEl.classList.contains('focused') ||
					bEl.classList.contains('warn') ||
					!checkAtomsClean(cEl)
				) {
					cleanRemoval = false;
					lastFail = `op#${i}: stale deco attr remained after clear`;
				}
			}
		}

		activeDeco = null;
		editor.invalidate([targetId]);
		checkAll('final-clear', false);
		const bEl = view.renderer.blockOf(targetId)!;
		const cEl = view.renderer.contentOf(targetId)!;
		if (
			cEl.querySelector('[data-edytor-deco]') ||
			cEl.hasAttribute('data-edytor-before') ||
			bEl.hasAttribute('data-flag') ||
			!checkAtomsClean(cEl)
		) {
			cleanRemoval = false;
			lastFail = 'final-clear: leaked deco DOM';
		}
		if (editor.version > versionBefore + 1) {
			modelUntouched = false;
			lastFail = `editor.version jumped from ${versionBefore} to ${editor.version}`;
		}

		return {
			domTextMatches,
			pointsRoundtrip,
			modelUntouched,
			emptyPlaceholderSuppressed,
			cleanRemoval,
			decosLanded,
			siblingPreserved,
			lastFail,
			text: editor.doc.textOf(targetId)
		};
	} finally {
		view.destroy();
		editor.destroy();
		host.remove();
	}
};

type DecoObs = {
	domTextMatches: boolean;
	pointsRoundtrip: boolean;
	modelUntouched: boolean;
	emptyPlaceholderSuppressed: boolean;
	cleanRemoval: boolean;
	decosLanded: boolean;
	siblingPreserved: boolean;
	parity: boolean;
	diag: string;
};

oracleProperty({
	id: 'decorations-dom-text-and-point-roundtrip',
	owns: [
		'src/lib/view/decorations.ts#applyInlineDecorations',
		'src/lib/view/decorations.ts#collectBlockDecos',
		'src/lib/view/render.ts#createRenderer'
	],
	law: {
		statement:
			'Pull decorations preserve exact DOM text, never mutate model/version/undo, preserve pointToDom/domToPoint round-trip across surrogates/atoms/empty blocks, suppress data-placeholder when an empty block carries ghost text, remove cleanly, preserve undecorated sibling node identity, and agree across local and CRDT backends.',
		authority: 'src/lib/view/decorations.ts and src/lib/view/render.ts',
		limits:
			'Exercised in jsdom over generated text, marks, emoji surrogates, atoms, and empty blocks.'
	},
	histories: {
		arbitrary: caseArb,
		runs: 40,
		fixedSeeds: [2301],
		bases: 2,
		states: ['empty-block', 'has-atom', 'has-ghost', 'has-block-attrs', 'has-clear'],
		constructed: [
			{
				name: 'empty-block-ghost-suppresses-placeholder',
				enters: ['empty-block', 'has-ghost', 'has-clear'],
				build: (): DecoCase => ({
					runs: [],
					ops: [
						{
							kind: 'inline',
							from: 0,
							to: 0,
							cls: undefined,
							tag: undefined,
							before: undefined,
							after: 'Ask AI...'
						},
						{ kind: 'clear' }
					]
				})
			},
			{
				name: 'surrogate-and-atom-decorations',
				enters: ['has-atom', 'has-ghost', 'has-block-attrs', 'has-clear'],
				build: (): DecoCase => ({
					runs: [
						{ kind: 'text', text: 'a😀b', mark: 'none' },
						{ kind: 'atom', id: 'a1', label: '@ada' },
						{ kind: 'text', text: 'c', mark: 'none' }
					],
					ops: [
						{
							kind: 'inline',
							from: 2,
							to: 4,
							cls: 'hl',
							tag: undefined,
							before: '[',
							after: ']'
						},
						{
							kind: 'inline',
							from: 0,
							to: 0,
							cls: undefined,
							tag: undefined,
							before: '^',
							after: undefined
						},
						{
							kind: 'inline',
							from: 5,
							to: 5,
							cls: undefined,
							tag: undefined,
							before: undefined,
							after: '$'
						},
						{ kind: 'blockAttrs', cls: 'focused', flag: '1' },
						{ kind: 'clear' }
					]
				})
			}
		]
	},
	reached: (c) => {
		const s = new Set<string>();
		if (c.runs.length === 0) s.add('empty-block');
		if (c.runs.some((r) => r.kind === 'atom')) s.add('has-atom');
		if (
			c.ops.some(
				(o) =>
					(o.kind === 'ghost' && !!(o.before || o.after)) ||
					(o.kind === 'inline' && o.from === o.to && !!(o.before || o.after))
			)
		)
			s.add('has-ghost');
		if (c.ops.some((o) => o.kind === 'blockAttrs')) s.add('has-block-attrs');
		if (c.ops.some((o) => o.kind === 'clear')) s.add('has-clear');
		return s;
	},
	model: () => ({
		domTextMatches: true,
		pointsRoundtrip: true,
		modelUntouched: true,
		emptyPlaceholderSuppressed: true,
		cleanRemoval: true,
		decosLanded: true,
		siblingPreserved: true,
		parity: true
	}),
	driver: (c, observe) => {
		const loc = runDecoHistory(c, false);
		const crdt = runDecoHistory(c, true);
		observe('result', {
			domTextMatches: loc.domTextMatches && crdt.domTextMatches,
			pointsRoundtrip: loc.pointsRoundtrip && crdt.pointsRoundtrip,
			modelUntouched: loc.modelUntouched && crdt.modelUntouched,
			emptyPlaceholderSuppressed: loc.emptyPlaceholderSuppressed && crdt.emptyPlaceholderSuppressed,
			cleanRemoval: loc.cleanRemoval && crdt.cleanRemoval,
			decosLanded: loc.decosLanded && crdt.decosLanded,
			siblingPreserved: loc.siblingPreserved && crdt.siblingPreserved,
			parity: loc.text === crdt.text,
			diag: loc.lastFail || crdt.lastFail
		} satisfies DecoObs);
	},
	check: (_h, trace, exp) => {
		const obs = trace[0]!.value as DecoObs;
		for (const k of [
			'domTextMatches',
			'pointsRoundtrip',
			'modelUntouched',
			'emptyPlaceholderSuppressed',
			'cleanRemoval',
			'decosLanded',
			'siblingPreserved',
			'parity'
		] as const) {
			if (obs[k] !== exp[k]) {
				return violation('result', obs.diag || `${k} violated`, k);
			}
		}
		return pass;
	}
});

type CompositionScenario =
	| { kind: 'code-plus-find'; word: string; query: string }
	| { kind: 'legacy-decorateRuns-plus-find'; text: string; query: string }
	| { kind: 'ime-freeze-decorated'; initial: string; composed: string }
	| { kind: 'merge-style-null-and-throw'; text: string }
	| { kind: 'late-find-and-double-mount'; text: string }
	| { kind: 'large-linear-tokens'; count: number };

const compArb: fc.Arbitrary<CompositionScenario> = fc.oneof(
	fc.record({
		kind: fc.constant('code-plus-find' as const),
		word: fc.constantFrom('alpha', 'beta', 'count'),
		query: fc.constantFrom('const', 'alpha', 'beta', 'count')
	}),
	fc.record({
		kind: fc.constant('legacy-decorateRuns-plus-find' as const),
		text: fc.constantFrom('hello world hello', 'foo bar baz'),
		query: fc.constantFrom('hello', 'foo', 'bar')
	}),
	fc.record({
		kind: fc.constant('ime-freeze-decorated' as const),
		initial: fc.constantFrom('hello', 'test'),
		composed: fc.constantFrom('世界', 'é')
	}),
	fc.record({
		kind: fc.constant('merge-style-null-and-throw' as const),
		text: fc.constantFrom('abcdef', 'hello world')
	}),
	fc.record({
		kind: fc.constant('late-find-and-double-mount' as const),
		text: fc.constantFrom('xx target yy', 'a target b')
	}),
	fc.record({
		kind: fc.constant('large-linear-tokens' as const),
		count: fc.constantFrom(500, 2000)
	})
);

const runCompositionScenario = (s: CompositionScenario) => {
	const host = document.createElement('div');
	document.body.appendChild(host);
	if (s.kind === 'code-plus-find') {
		const codeText = `const ${s.word} = "${s.word}";`;
		const editor = createEditor({
			plugins: [richTextPlugin(), codePlugin(), findPlugin()],
			initial: {
				children: [
					{ id: 'c1', type: 'code', data: { language: 'javascript' }, runs: [{ text: codeText }] }
				]
			}
		});
		const view = createView(editor, host);
		try {
			const ctrl = findControllerOf(editor)!;
			ctrl.open();
			ctrl.setQuery(s.query);
			const cEl = view.renderer.contentOf('c1')!;
			const uniqueIdx = new Set(
				[...cEl.querySelectorAll('[data-edytor-find-index]')].map((el) =>
					el.getAttribute('data-edytor-find-index')
				)
			);
			const hasTokenClass = !!cEl.querySelector('[class*="th-"]');
			const hasFindMatch = uniqueIdx.size === ctrl.state().matches.length;
			const domMatches = readDomText(cEl) === codeText;
			const activeOk =
				!ctrl.state().matches.length || !!cEl.querySelector('[data-edytor-find-active="true"]');
			ctrl.close();
			const cleanAfterClose = !cEl.querySelector('[data-edytor-find-match]') && hasTokenClass;
			return {
				ok: hasTokenClass && hasFindMatch && domMatches && activeOk && cleanAfterClose,
				detail: JSON.stringify({
					hasTokenClass,
					hasFindMatch,
					domMatches,
					activeOk,
					cleanAfterClose
				})
			};
		} finally {
			view.destroy();
			editor.destroy();
			host.remove();
		}
	}

	if (s.kind === 'legacy-decorateRuns-plus-find') {
		const editor = createEditor({
			plugins: [
				richTextPlugin(),
				findPlugin(),
				() => ({
					blocks: {
						legacy: {
							tag: 'p',
							decorateRuns: (b) => {
								const t = b.runs.map((r) => ('text' in r ? r.text : '')).join('');
								return t.length > 3
									? [{ text: t.slice(0, 3), marks: { bold: true } }, { text: t.slice(3) }]
									: b.runs;
							}
						}
					}
				})
			],
			initial: { children: [{ id: 'l1', type: 'legacy', runs: [{ text: s.text }] }] }
		});
		const view = createView(editor, host);
		try {
			const ctrl = findControllerOf(editor)!;
			ctrl.open();
			ctrl.setQuery(s.query);
			const cEl = view.renderer.contentOf('l1')!;
			const uniqueIdx = new Set(
				[...cEl.querySelectorAll('[data-edytor-find-index]')].map((el) =>
					el.getAttribute('data-edytor-find-index')
				)
			);
			const hasLegacyBold = !!cEl.querySelector('[data-edytor-mark="bold"]');
			const ok =
				readDomText(cEl) === s.text &&
				hasLegacyBold &&
				uniqueIdx.size === ctrl.state().matches.length;
			return { ok, detail: JSON.stringify({ hasLegacyBold, unique: uniqueIdx.size }) };
		} finally {
			view.destroy();
			editor.destroy();
			host.remove();
		}
	}

	if (s.kind === 'merge-style-null-and-throw') {
		const origErr = console.error;
		console.error = () => {};
		const editor = createEditor({
			plugins: [
				richTextPlugin(),
				() => ({
					decorate: (b) =>
						b.id === 'p1'
							? {
									inline: [
										{ from: 0, to: 4, attrs: { style: 'color:red', 'data-keep': 'yes' } },
										{ from: 2, to: 5, attrs: { style: 'font-weight:bold', 'data-keep': null } }
									]
								}
							: null
				}),
				() => ({
					decorate: () => {
						throw new Error('deco-boom');
					}
				})
			],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: s.text }] }] }
		});
		const view = createView(editor, host);
		try {
			const cEl = view.renderer.contentOf('p1')!;
			const spans = [...cEl.querySelectorAll('[data-edytor-deco]')];
			const mid = spans.find((el) => el.textContent === s.text.slice(2, 4));
			const style = mid?.getAttribute('style') ?? '';
			const ok =
				readDomText(cEl) === s.text &&
				!!mid &&
				style.includes('color:red') &&
				style.includes('font-weight:bold') &&
				mid.getAttribute('data-keep') === 'yes';
			return { ok, detail: JSON.stringify({ style, keep: mid?.getAttribute('data-keep') }) };
		} finally {
			console.error = origErr;
			view.destroy();
			editor.destroy();
			host.remove();
		}
	}

	if (s.kind === 'late-find-and-double-mount') {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: s.text }] }] }
		});
		const view = createView(editor, host);
		const ctrl = createFindController(editor);
		try {
			const off1 = ctrl.mountHighlights(host, view.renderer.contentOf);
			const off2 = ctrl.mountHighlights(host, view.renderer.contentOf);
			ctrl.open();
			ctrl.setQuery('target');
			const cEl = view.renderer.contentOf('p1')!;
			const activeInitial = !!cEl.querySelector('[data-edytor-find-active="true"]');
			off1();
			const staysAfterFirstUnmount = !!cEl.querySelector('[data-edytor-find-active="true"]');
			off2();
			const clearsAfterSecondUnmount = !cEl.querySelector('[data-edytor-find-match]');
			return {
				ok: activeInitial && staysAfterFirstUnmount && clearsAfterSecondUnmount,
				detail: JSON.stringify({ activeInitial, staysAfterFirstUnmount, clearsAfterSecondUnmount })
			};
		} finally {
			ctrl.destroy();
			view.destroy();
			editor.destroy();
			host.remove();
		}
	}

	if (s.kind === 'large-linear-tokens') {
		host.remove();
		const text = 'ab '.repeat(s.count);
		const decos: InlineDecoration[] = Array.from({ length: s.count }, (_, i) => ({
			from: i * 3,
			to: i * 3 + 2,
			class: 'tok'
		}));
		const [runs] = applyInlineDecorations([{ text }], decos);
		const tokCount = runs.filter(
			(r) => 'marks' in r && (r.marks?.['~d'] as { class?: string })?.class === 'tok'
		).length;
		return {
			ok: tokCount === s.count && runs.map((r) => ('text' in r ? r.text : '')).join('') === text,
			detail: JSON.stringify({ tokCount, expected: s.count })
		};
	}

	let active = true;
	const editor = createEditor({
		plugins: [
			richTextPlugin(),
			() => ({
				decorate: (b) =>
					active && b.id === 'p1'
						? { inline: [{ from: 0, to: 2, attrs: { 'data-test-hl': '1' } }] }
						: null
			})
		],
		initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: s.initial }] }] }
	});
	const view = createView(editor, host);
	try {
		editor.setSelection(caret('p1', s.initial.length));
		const cEl = view.renderer.contentOf('p1')!;
		const firstChildBefore = cEl.firstChild;
		host.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
		active = false;
		editor.invalidate(['p1']);
		const frozenDuringIme = cEl.firstChild === firstChildBefore;
		active = true;
		host.dispatchEvent(new CompositionEvent('compositionend', { data: s.composed }));
		const reconciledAfter =
			editor.doc.textOf('p1') === s.initial + s.composed &&
			readDomText(cEl) === s.initial + s.composed &&
			!!cEl.querySelector('[data-test-hl="1"]');
		insertText(editor, '!');
		const typedOk = readDomText(cEl) === s.initial + s.composed + '!';
		return {
			ok: frozenDuringIme && reconciledAfter && typedOk,
			detail: JSON.stringify({ frozenDuringIme, reconciledAfter, typedOk })
		};
	} finally {
		view.destroy();
		editor.destroy();
		host.remove();
	}
};

oracleProperty({
	id: 'decorations-find-code-and-ime-composition',
	owns: [
		'src/lib/plugins/find.ts#createFindController',
		'src/lib/plugins/find.ts#findPlugin',
		'src/lib/plugins/code.ts#codePlugin',
		'src/lib/view/view.ts#createView'
	],
	law: {
		statement:
			'Find highlights compose cleanly with codePlugin syntax tokens and legacy decorateRuns, and IME composition freezes the composing block against decoration invalidation until compositionend.',
		authority: 'src/lib/plugins/find.ts, src/lib/plugins/code.ts, and src/lib/view/view.ts',
		limits:
			'Verified in jsdom across JS syntax highlighting, legacy decorateRuns, and synthetic CompositionEvent flows.'
	},
	histories: {
		arbitrary: compArb,
		runs: 24,
		fixedSeeds: [2302],
		bases: 2,
		states: [
			'code-plus-find',
			'legacy-decorateRuns',
			'ime-freeze',
			'merge-style-null-and-throw',
			'late-find-and-double-mount',
			'large-linear-tokens'
		],
		constructed: [
			{
				name: 'code-find-overlap',
				enters: ['code-plus-find'],
				build: (): CompositionScenario => ({
					kind: 'code-plus-find',
					word: 'alpha',
					query: 'alpha'
				})
			},
			{
				name: 'legacy-decorateRuns-find',
				enters: ['legacy-decorateRuns'],
				build: (): CompositionScenario => ({
					kind: 'legacy-decorateRuns-plus-find',
					text: 'hello world hello',
					query: 'hello'
				})
			},
			{
				name: 'ime-freeze-on-decorated-block',
				enters: ['ime-freeze'],
				build: (): CompositionScenario => ({
					kind: 'ime-freeze-decorated',
					initial: 'hello',
					composed: '世界'
				})
			},
			{
				name: 'overlapping-style-null-and-throwing-decorator',
				enters: ['merge-style-null-and-throw'],
				build: (): CompositionScenario => ({
					kind: 'merge-style-null-and-throw',
					text: 'abcdef'
				})
			},
			{
				name: 'late-find-controller-double-mount',
				enters: ['late-find-and-double-mount'],
				build: (): CompositionScenario => ({
					kind: 'late-find-and-double-mount',
					text: 'xx target yy'
				})
			},
			{
				name: 'large-2000-token-linear-decorations',
				enters: ['large-linear-tokens'],
				build: (): CompositionScenario => ({
					kind: 'large-linear-tokens',
					count: 2000
				})
			}
		]
	},
	reached: (s) =>
		new Set([
			s.kind === 'legacy-decorateRuns-plus-find'
				? 'legacy-decorateRuns'
				: s.kind === 'ime-freeze-decorated'
					? 'ime-freeze'
					: s.kind
		]),
	model: () => ({ ok: true }),
	driver: (s, observe) => observe('result', runCompositionScenario(s)),
	check: (_h, trace, exp) => {
		const obs = trace[0]!.value as { ok: boolean; detail: string };
		return obs.ok === exp.ok ? pass : violation('result', obs.detail, 'composition');
	}
});
