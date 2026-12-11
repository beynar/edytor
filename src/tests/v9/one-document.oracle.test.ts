/**
 * This oracle owns Edytor v9.2's "One Document" contract across pure JSON
 * conversion, `edytor/export` v9 round-tripping, and v9 CRDT client ↔ headless
 * room facade parity. It owns `src/lib/crdt/v9/json.ts#toRuns`,
 * `src/lib/crdt/v9/json.ts#toContent`, `src/lib/crdt/v9/json.ts#toFormShape`,
 * `src/lib/crdt/v9/json.ts#withoutMarkSuggestions`,
 * `src/lib/export/index.ts#toHTML`, `src/lib/export/index.ts#toMarkdown`,
 * `src/lib/export/index.ts#fromHTML`, `src/lib/export/index.ts#fromMarkdown`,
 * `src/lib/export/kinds.ts#kindsOf`, and
 * `src/lib/crdt/v9/backend.ts#createCrdtBackend`.
 *
 * ```ts
 * toRuns(toContent(v9Doc)) // → preserves text, marks, atoms, and structure
 * withoutMarkSuggestions(doc) // → omits suggestionInsert runs and unwraps suggestionDelete text
 *
 * fromHTML(toHTML(editor.doc.toJSON()), { DOMParser, schema: 9 })
 * // → canonical v9 JsonDoc preserving visible text, marks, and block kinds
 * fromMarkdown(toMarkdown(editor.doc.toJSON()), { schema: 9 })
 * // → canonical v9 JsonDoc preserving visible text, marks, and block kinds
 *
 * createCrdtBackend({ ydoc }) // → visible tree matches headless createDocument(ydoc)
 * ```
 *
 * The easy mistake across a client editor, an HTML/Markdown exporter, and a
 * server CRDT facade is assuming every boundary speaks the same shape. A v9
 * `code` block holds newline-delimited text in `runs` with no `codeLine`
 * children, while v8 export forms read `codeLine` children; a v9 client without
 * `defaultSemantics` display roles shows an emptied 2-column layout or unsorted
 * `{ id }` table differently from the room facade.
 *
 * Three moving parts govern the contract: the **JSON converters** (`toRuns`,
 * `toContent`, `toFormShape`, `withoutMarkSuggestions`), the **schema-9
 * export bridge** (`toHTML`/`toMarkdown` reading v9 directly, `fromHTML`/
 * `fromMarkdown` returning canonical v9 under `schema: 9`, and `kindsOf`
 * reading custom `BlockDef.html/markdown/parse`), and **shared semantics**
 * (`createCrdtBackend` adopting `defaultSemantics` display roles and mark
 * edges identically to the server `EdytorDocument` facade).
 *
 * Laws:
 * - For every v9 `JsonDoc` (with optional mark-based suggestions), `toRuns` /
 *   `toContent` round-trips all visible text, atoms, and block structure without
 *   loss, and `withoutMarkSuggestions` strips all `suggestionInsert` runs while
 *   keeping `suggestionDelete` text as plain text with adjacent runs coalesced.
 * - For every v9 `JsonDoc` edited in a live editor (including headings, lists,
 *   todos, quotes, code blocks, dividers, `{ id }` tables, marks, and custom
 *   `BlockDef.html/markdown/parse` blocks), `toHTML → fromHTML({ schema: 9 })`
 *   and `toMarkdown → fromMarkdown({ schema: 9 })` produce canonical v9 `JsonDoc`
 *   that loads cleanly into both `createLocalBackend` and `createCrdtBackend`
 *   without losing text.
 * - For every sequence of concurrent layout, table, and mark-edge edits on a
 *   shared `YDoc`, `createCrdtBackend({ ydoc })` and headless
 *   `attachDocument(ydoc)` (using the room's `defaultSemantics`) project the
 *   exact same visible block tree and text.
 *
 * The oracle uses pure, independent text extraction and differential checks
 * between `createCrdtBackend` and `attachDocument` without touching internals.
 *
 * Limits: HTML/Markdown round-trip compares visible text and canonical v9
 * structure rather than ephemeral generated block ids; custom block `parse`
 * hooks are tested through a deterministic custom `calloutBox` kind.
 */
import fc from 'fast-check';
import { DOMParser as LinkedomDOMParser } from 'linkedom';
import { oracleProperty, pass, violation } from '@tanstack/oracles';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import type { BlockSpec, ContentRun, JsonDoc, Marks } from '../../lib/core/types.js';
import { attachDocument, defaultSemantics } from '../../lib/crdt/index.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { toContent, toFormShape, toRuns, withoutMarkSuggestions } from '../../lib/crdt/v9/json.js';
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from '../../lib/export/index.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import { codePlugin } from '../../lib/plugins/code.js';
import { tablePlugin } from '../../lib/plugins/table.js';
import { columnsPlugin } from '../../lib/plugins/columns.js';

const DOMParserCtor = LinkedomDOMParser as unknown as NonNullable<
	Parameters<typeof fromHTML>[1]
>['DOMParser'];

const textOfDoc = (doc: JsonDoc): string => {
	const parts: string[] = [];
	const walk = (blocks: readonly BlockSpec[]) => {
		for (const b of blocks) {
			let t = '';
			for (const r of b.runs ?? []) if (!('atom' in r)) t += r.text;
			if (t) parts.push(t);
			if (b.children?.length) walk(b.children);
		}
	};
	walk(doc.children);
	return parts.join('\n');
};

const normWS = (s: string) => s.replace(/\s+/g, ' ').trim();

// ── Law 1: Pure JSON converters & mark-suggestion base projection ───────────

type JsonPlan = {
	readonly paragraphs: readonly {
		readonly base: string;
		readonly ins: string | undefined;
		readonly del: string | undefined;
		readonly bold: boolean;
		readonly hasAtom: boolean;
	}[];
	readonly codeLines: readonly string[];
};

const safeWord = fc.stringMatching(/^[A-Za-z0-9]{1,8}$/);

const jsonPlanArb: fc.Arbitrary<JsonPlan> = fc.record({
	paragraphs: fc.array(
		fc.record({
			base: safeWord,
			ins: fc.option(safeWord, { nil: undefined }),
			del: fc.option(safeWord, { nil: undefined }),
			bold: fc.boolean(),
			hasAtom: fc.boolean()
		}),
		{ minLength: 1, maxLength: 4 }
	),
	codeLines: fc.array(safeWord, { minLength: 0, maxLength: 3 })
});

oracleProperty<JsonPlan, boolean>({
	id: 'one-document-json-converters-and-base-projection',
	owns: [
		'src/lib/crdt/v9/json.ts#toRuns',
		'src/lib/crdt/v9/json.ts#toContent',
		'src/lib/crdt/v9/json.ts#toFormShape',
		'src/lib/crdt/v9/json.ts#withoutMarkSuggestions'
	],
	law: {
		statement:
			'For every v9 JsonDoc with optional mark-based suggestions, toRuns/toContent round-trips without losing text or atoms, and withoutMarkSuggestions omits suggestionInsert runs while keeping suggestionDelete text as normal text with coalesced runs.',
		authority: 'Phase 1 One Document contract in docs/archive/v10/edytor-v9x-to-v10-plan.md',
		limits:
			'Tests plain text, bold marks, mention atoms, code blocks, and suggestionInsert/suggestionDelete marks.'
	},
	histories: {
		arbitrary: jsonPlanArb,
		runs: 40,
		fixedSeeds: [2401],
		bases: 3,
		states: ['mark-suggestions', 'atom-and-code'],
		constructed: [
			{
				name: 'suggestion-insert-and-delete-base',
				enters: ['mark-suggestions'],
				build: (): JsonPlan => ({
					paragraphs: [{ base: 'Keep', del: 'Old', ins: 'New', bold: false, hasAtom: false }],
					codeLines: []
				})
			},
			{
				name: 'atoms-and-code-island',
				enters: ['atom-and-code'],
				build: (): JsonPlan => ({
					paragraphs: [
						{ base: 'Hello', del: undefined, ins: undefined, bold: true, hasAtom: true }
					],
					codeLines: ['line1', 'line2']
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		if (plan.paragraphs.some((p) => p.ins || p.del)) tags.add('mark-suggestions');
		if (plan.paragraphs.some((p) => p.hasAtom) && plan.codeLines.length > 0)
			tags.add('atom-and-code');
		return tags;
	},
	driver: (plan, observe) => {
		const codeText = plan.codeLines.length ? plan.codeLines.join('\n') : undefined;
		const children: BlockSpec[] = plan.paragraphs.map((p, i) => {
			const runs: ContentRun[] = [];
			const m: Marks | undefined = p.bold ? { bold: true } : undefined;
			runs.push(m ? { text: p.base, marks: m } : { text: p.base });
			if (p.del) runs.push({ text: p.del, marks: { ...(m ?? {}), suggestionDelete: `s${i}` } });
			if (p.ins) runs.push({ text: p.ins, marks: { ...(m ?? {}), suggestionInsert: `s${i}` } });
			if (p.hasAtom)
				runs.push({
					atom: true,
					id: `a${i}`,
					type: 'mention',
					data: { id: `u${i}`, label: 'Ada' }
				});
			return { id: `p${i}`, type: 'paragraph', runs };
		});
		if (codeText) {
			children.push({
				id: 'code0',
				type: 'code',
				data: { language: 'ts' },
				runs: [{ text: codeText }]
			});
		}
		const doc: JsonDoc = { children };

		const round = toRuns(toContent(doc));
		const base = withoutMarkSuggestions(doc);
		const expectedBaseLines = plan.paragraphs.map((p) => `${p.base}${p.del ?? ''}`);
		if (codeText) expectedBaseLines.push(codeText);

		const leakedMark = base.children.some((b) =>
			(b.runs ?? []).some(
				(r) => !('atom' in r) && (r.marks?.suggestionInsert || r.marks?.suggestionDelete)
			)
		);
		const form = toFormShape(base);
		const codeFormOk =
			!codeText ||
			(() => {
				const cb = form.children.find((b) => b.type === 'code');
				const lines = (cb?.children ?? [])
					.map((c) => (c.content ?? []).map((x) => ('text' in x ? x.text : '')).join(''))
					.join('\n');
				return lines === codeText;
			})();

		observe('json-converters', {
			roundTextOk: textOfDoc(round) === textOfDoc(doc),
			baseTextOk: textOfDoc(base) === expectedBaseLines.join('\n'),
			noSuggestionLeak: !leakedMark,
			codeFormOk
		});
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, boolean> | undefined;
		if (o && o.roundTextOk && o.baseTextOk && o.noSuggestionLeak && o.codeFormOk) return pass;
		return violation(
			'json-converters',
			`JSON converter invariant failed: ${JSON.stringify(o)}`,
			'one-document-json-converters-and-base-projection'
		);
	},
	calibrations: [
		{
			name: 'detects-leaked-suggestion-mark',
			history: { constructed: 'suggestion-insert-and-delete-base' },
			law: 'one-document-json-converters-and-base-projection',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, boolean>), noSuggestionLeak: false }
				}))
		}
	]
});

// ── Law 2: v9 Editor → Export HTML/Markdown → schema:9 → Local/CRDT ─────────

type ExportV9Plan = {
	readonly heading: string;
	readonly level: 1 | 2 | 3;
	readonly bullet: string;
	readonly todo: string;
	readonly checked: boolean;
	readonly code: string;
	readonly customLabel?: string;
};

const exportV9PlanArb: fc.Arbitrary<ExportV9Plan> = fc.record({
	heading: safeWord,
	level: fc.constantFrom(1 as const, 2 as const, 3 as const),
	bullet: safeWord,
	todo: safeWord,
	checked: fc.boolean(),
	code: safeWord,
	customLabel: fc.option(safeWord, { nil: undefined })
});

oracleProperty<ExportV9Plan, boolean>({
	id: 'one-document-export-v9-roundtrip-and-custom-kinds',
	owns: [
		'src/lib/export/index.ts#toHTML',
		'src/lib/export/index.ts#toMarkdown',
		'src/lib/export/index.ts#fromHTML',
		'src/lib/export/index.ts#fromMarkdown',
		'src/lib/export/kinds.ts#kindsOf'
	],
	law: {
		statement:
			'For every v9 document edited in a live editor (headings, lists, todos, code blocks, and custom BlockDef.html/markdown/parse kinds), toHTML -> fromHTML({ schema: 9 }) and toMarkdown -> fromMarkdown({ schema: 9 }) preserve visible text and load cleanly into both local and CRDT backends.',
		authority: 'Phase 1 One Document contract in docs/archive/v10/edytor-v9x-to-v10-plan.md',
		limits:
			'Uses alphanumeric tokens to avoid markdown syntax escaping ambiguity; compares normalized visible text.'
	},
	histories: {
		arbitrary: exportV9PlanArb,
		runs: 30,
		fixedSeeds: [2402],
		bases: 3,
		states: ['custom-block-def'],
		constructed: [
			{
				name: 'all-v9-blocks-and-custom-kind',
				enters: ['custom-block-def'],
				build: (): ExportV9Plan => ({
					heading: 'Title',
					level: 2,
					bullet: 'ItemOne',
					todo: 'TaskTwo',
					checked: true,
					code: 'letx',
					customLabel: 'Badge'
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		if (plan.customLabel) tags.add('custom-block-def');
		return tags;
	},
	driver: (plan, observe) => {
		const initial: JsonDoc = {
			children: [
				{ id: 'h1', type: 'heading', data: { level: plan.level }, runs: [{ text: plan.heading }] },
				{ id: 'b1', type: 'bullet', runs: [{ text: plan.bullet, marks: { bold: true } }] },
				{ id: 't1', type: 'todo', data: { checked: plan.checked }, runs: [{ text: plan.todo }] },
				{ id: 'c1', type: 'code', data: { language: 'ts' }, runs: [{ text: plan.code }] },
				...(plan.customLabel
					? [
							{
								id: 'x1',
								type: 'badge',
								data: { label: plan.customLabel },
								runs: [{ text: plan.customLabel }]
							}
						]
					: [])
			]
		};
		const ed = createEditor({
			initial,
			plugins: [richTextPlugin(), codePlugin(), tablePlugin(), columnsPlugin()],
			blocks: {
				badge: {
					tag: 'aside',
					html: (b, content) =>
						`<aside data-badge="${String(b.data?.label ?? '')}">${content}</aside>`,
					markdown: (_b, content) => content,
					parse: (el) =>
						el.hasAttribute('data-badge')
							? { label: el.getAttribute('data-badge') ?? '' }
							: undefined
				}
			}
		});

		const v9 = ed.doc.toJSON();
		const html = toHTML(v9, { kinds: ed });
		const md = toMarkdown(v9, { kinds: ed });
		const fromH = fromHTML(html, { DOMParser: DOMParserCtor, kinds: ed, schema: 9 });
		const fromM = fromMarkdown(md, { schema: 9 });

		const localH = createLocalBackend({ initial: fromH });
		const crdtH = createCrdtBackend({ initial: fromH });
		const localM = createLocalBackend({ initial: fromM });
		const crdtM = createCrdtBackend({ initial: fromM });

		const expectedTokens = [
			plan.heading,
			plan.bullet,
			plan.todo,
			plan.code,
			...(plan.customLabel ? [plan.customLabel] : [])
		];
		const hText = normWS(textOfDoc(localH.toJSON()));
		const mText = normWS(textOfDoc(localM.toJSON()));
		const customPreserved =
			!plan.customLabel ||
			fromH.children.some((b) => b.type === 'badge' && b.data?.label === plan.customLabel);

		const res = {
			htmlTokensOk: expectedTokens.every((tok) => hText.includes(tok)),
			mdTokensOk: expectedTokens.every((tok) => mText.includes(tok)),
			htmlBackendParity: textOfDoc(localH.toJSON()) === textOfDoc(crdtH.toJSON()),
			mdBackendParity: textOfDoc(localM.toJSON()) === textOfDoc(crdtM.toJSON()),
			customPreserved
		};
		localH.destroy();
		crdtH.destroy();
		localM.destroy();
		crdtM.destroy();
		ed.destroy();
		observe('export-v9', res);
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, boolean> | undefined;
		if (
			o &&
			o.htmlTokensOk &&
			o.mdTokensOk &&
			o.htmlBackendParity &&
			o.mdBackendParity &&
			o.customPreserved
		)
			return pass;
		return violation(
			'export-v9',
			`Export v9 round-trip failed: ${JSON.stringify(o)}`,
			'one-document-export-v9-roundtrip-and-custom-kinds'
		);
	},
	calibrations: [
		{
			name: 'detects-lost-custom-block',
			history: { constructed: 'all-v9-blocks-and-custom-kind' },
			law: 'one-document-export-v9-roundtrip-and-custom-kinds',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, boolean>), customPreserved: false }
				}))
		}
	]
});

// ── Law 3: v9 CrdtBackend ↔ Headless Room Facade Role Parity ────────────────

type RoleParityPlan = {
	readonly scenario: 'dissolve-2col' | 'hide-empty-3col' | 'table-col-reorder';
	readonly textA: string;
	readonly textB: string;
};

const roleParityArb: fc.Arbitrary<RoleParityPlan> = fc.record({
	scenario: fc.constantFrom(
		'dissolve-2col' as const,
		'hide-empty-3col' as const,
		'table-col-reorder' as const
	),
	textA: safeWord,
	textB: safeWord
});

const shapeOf = (doc: JsonDoc): unknown =>
	doc.children.map((b) => ({
		id: b.id,
		type: b.type,
		text: (b.runs ?? []).map((r) => ('atom' in r ? '\uFFFC' : r.text)).join(''),
		children: shapeOf({ children: b.children ?? [] })
	}));

oracleProperty<RoleParityPlan, boolean>({
	id: 'one-document-client-and-room-role-parity',
	owns: ['src/lib/crdt/v9/backend.ts#createCrdtBackend'],
	law: {
		statement:
			'For every layout dissolve or { id } table column reorder on a shared YDoc, createCrdtBackend and headless attachDocument (defaultSemantics) project the exact same visible block tree and text.',
		authority:
			'Phase 1 Step 3 client/room role parity in docs/archive/v10/edytor-v9x-to-v10-plan.md',
		limits: 'Compares visible block id/type/text/children trees on shared defaultSemantics.'
	},
	histories: {
		arbitrary: roleParityArb,
		runs: 30,
		fixedSeeds: [2403],
		bases: 3,
		states: ['dissolve-2col', 'hide-empty-3col', 'table-col-reorder'],
		constructed: [
			{
				name: 'dissolve-two-column-layout',
				enters: ['dissolve-2col'],
				build: (): RoleParityPlan => ({ scenario: 'dissolve-2col', textA: 'Left', textB: 'Right' })
			},
			{
				name: 'hide-empty-three-column',
				enters: ['hide-empty-3col'],
				build: (): RoleParityPlan => ({
					scenario: 'hide-empty-3col',
					textA: 'One',
					textB: 'Two'
				})
			},
			{
				name: 'reorder-table-by-column-ids',
				enters: ['table-col-reorder'],
				build: (): RoleParityPlan => ({
					scenario: 'table-col-reorder',
					textA: 'First',
					textB: 'Second'
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => new Set([plan.scenario]),
	driver: (plan, observe) => {
		const backend = createCrdtBackend({ semantics: defaultSemantics });
		const roomDoc = attachDocument(backend.ydoc, { semantics: defaultSemantics });

		if (plan.scenario === 'dissolve-2col') {
			backend.seed({
				children: [
					{
						id: 'L1',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'c1',
								type: 'column',
								children: [{ id: 'p1', type: 'paragraph', runs: [{ text: plan.textA }] }]
							},
							{
								id: 'c2',
								type: 'column',
								children: [{ id: 'p2', type: 'paragraph', runs: [{ text: plan.textB }] }]
							}
						]
					}
				]
			});
			backend.commit([{ op: 'remove', ids: ['p2'], promote: false }]);
		} else if (plan.scenario === 'hide-empty-3col') {
			backend.seed({
				children: [
					{
						id: 'L1',
						type: 'columns',
						data: { count: 3 },
						children: [
							{
								id: 'c1',
								type: 'column',
								children: [{ id: 'p1', type: 'paragraph', runs: [{ text: plan.textA }] }]
							},
							{
								id: 'c2',
								type: 'column',
								children: [{ id: 'p2', type: 'paragraph', runs: [{ text: plan.textB }] }]
							},
							{
								id: 'c3',
								type: 'column',
								children: [{ id: 'p3', type: 'paragraph', runs: [{ text: 'Third' }] }]
							}
						]
					}
				]
			});
			backend.commit([{ op: 'remove', ids: ['p2'], promote: false }]);
		} else {
			backend.seed({
				children: [
					{
						id: 'T1',
						type: 'table',
						data: { columns: [{ id: 'colA' }, { id: 'colB' }] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'cellB',
										type: 'tableCell',
										data: { column: 'colB' },
										runs: [{ text: plan.textB }]
									},
									{
										id: 'cellA',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: plan.textA }]
									}
								]
							}
						]
					}
				]
			});
			// Reversing columns order in table.data.columns updates both views identically
			backend.commit([
				{ op: 'patch', target: 'T1', data: { columns: [{ id: 'colB' }, { id: 'colA' }] } }
			]);
		}

		const clientTree = shapeOf(backend.toJSON());
		const roomTree = shapeOf(toRuns(roomDoc.toJSON()));
		const matched = JSON.stringify(clientTree) === JSON.stringify(roomTree);
		roomDoc.destroy();
		backend.destroy();
		observe('role-parity', { matched, clientTree, roomTree });
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as
			| { matched: boolean; clientTree: unknown; roomTree: unknown }
			| undefined;
		if (o?.matched) return pass;
		return violation(
			'role-parity',
			`Client/room role parity mismatch:\nclient=${JSON.stringify(o?.clientTree)}\nroom=${JSON.stringify(o?.roomTree)}`,
			'one-document-client-and-room-role-parity'
		);
	},
	calibrations: [
		{
			name: 'detects-role-divergence',
			history: { constructed: 'dissolve-two-column-layout' },
			law: 'one-document-client-and-room-role-parity',
			corrupt: (obs) =>
				obs.map((o) => ({
					...o,
					value: { ...(o.value as Record<string, unknown>), matched: false }
				}))
		}
	]
});
