/**
 * This oracle owns Edytor's zero-DOM server-side rendering tree builder and
 * Svelte SSR entrypoints across `staticTree`, `staticTreeFromEditor`,
 * `<Edytor>`, `<EdytorView>`, `<CollaborativeEdytor>`, and `<SsrNodes>`. It
 * owns `src/lib/ssr/tree.ts#staticTree`, `src/lib/ssr/tree.ts#staticTreeFromEditor`,
 * `src/lib/svelte/Edytor.svelte`, `src/lib/svelte/EdytorView.svelte`,
 * `src/lib/svelte/CollaborativeEdytor.svelte`, and `src/lib/svelte/SsrNodes.svelte`.
 *
 * ```ts
 * staticTree(doc, editor) // → StaticNode[] with 1-to-1 block, tag, content, children, and text parity with createRenderer
 * staticTree(maliciousDoc, maliciousKinds) // → zero forbidden tags, zero on* / srcdoc / formaction attrs, zero unsafe URL schemes, literal HTML text
 * render(Edytor, { props: { initial, plugins } }) // → semantic SSR HTML containing data-edytor-block, headings, marks, tables, and columns
 * render(Edytor, { props: { initial, ssr: false } }) // → host div only, zero data-edytor-block markup
 * render(CollaborativeEdytor, { props: { room, url, initial } }) // → full SSR HTML of initial with 0 setInterval timers and 0 WebSockets
 * ```
 *
 * The obvious SSR mistake is treating `staticTree` as a separate HTML template
 * instead of mirroring `createRenderer`'s exact block shell, content tag,
 * children wrapper, and void-element rules, or trusting plugin-supplied `tag`
 * and `attrs` callbacks during server render. Any tag or container mismatch
 * causes layout shift during hydration; any unguarded tag, attribute, URL
 * scheme, or prototype-chain lookup turns untrusted document JSON into stored
 * XSS during SSR.
 *
 * Three moving parts govern the contract: the **static tree builder**
 * (`staticTree` / `staticTreeFromEditor`, running purely in Node with no DOM
 * or Svelte dependencies), the **XSS and prototype sanitizer** (enforcing tag
 * allowlists, attribute filtering, URL scheme checks, and own-property kind
 * lookups), and the **Svelte SSR boundary** (`<Edytor>` default-on SSR,
 * `ssr={false}` opt-out, and `<CollaborativeEdytor>` zero-side-effect server
 * rendering).
 *
 * Laws:
 * - For every valid `JsonDoc` mixing paragraphs, headings (1–3), bullet,
 *   ordered, and todo lists, blockquotes, code blocks, dividers, tables,
 *   2-column layouts, callouts, toggles, nested children, rich marks, inline
 *   atoms, and RTL text, `staticTree` runs purely in Node without throwing,
 *   never attaches `children` to void HTML tags, agrees with
 *   `staticTreeFromEditor`, and matches `createRenderer`'s block ids, block
 *   types, content tags, children structure, atom runs, direction, and plain
 *   text 1-to-1 (`src/lib/ssr/tree.ts` header comment).
 * - For every malicious `JsonDoc` and hostile `BlockDef`/`MarkDef` carrying
 *   raw HTML text, forbidden tags (`script`, `style`, `iframe`, `object`,
 *   `embed`, `link`, `meta`, `base`), event/active attributes (`on*`,
 *   `srcdoc`, `formaction`, unsafe `style`), unsafe URL schemes (`javascript:`,
 *   `vbscript:`, `data:text/html`, `data:image/svg+xml`), and prototype-chain
 *   keys (`__proto__`, `constructor`, `toString`), `staticTree` emits zero
 *   forbidden tags, zero active attributes, zero unsafe URLs, and preserves
 *   raw HTML strings verbatim as text leaves (`src/lib/ssr/tree.ts` security
 *   contract).
 * - For every rich document rendered via `svelte/server`, `<Edytor>` emits
 *   full semantic SSR HTML by default, `<Edytor ssr={false}>` emits zero
 *   `data-edytor-block` markup, and `<CollaborativeEdytor>` emits full SSR
 *   HTML of `initial` while starting zero `setInterval` timers and zero
 *   `WebSocket` connections (`src/lib/svelte/Edytor.svelte`,
 *   `src/lib/svelte/CollaborativeEdytor.svelte`).
 *
 * The oracle computes expected block structure, void-tag cleanliness, and XSS
 * bounds from independent pure models over the generated plan, compares
 * `staticTree` directly against a live `createRenderer` DOM built with
 * `linkedom`, and loads real Svelte 5 server-compiled components through a
 * shared Vite SSR runner so the same oracle passes under both Node and DOM
 * Vitest lanes.
 *
 * Limits: `createRenderer` eagerly attaches an empty `[data-edytor-children]`
 * slot on mounted control blocks (`todo`, `toggle`, `callout`) while
 * `staticTree` omits empty children wrappers on non-container blocks, so
 * children-wrapper parity checks container blocks and blocks with children.
 */
import fc from 'fast-check';
import { afterAll, describe, expect, test } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import {
	codePlugin,
	columnsPlugin,
	createEditor,
	createRenderer,
	equationPlugin,
	mediaPlugin,
	mentionPlugin,
	pageLinkPlugin,
	richTextPlugin,
	tablePlugin,
	tocPlugin
} from '../../lib/core-entry.js';
import type {
	BlockDef,
	BlockRecord,
	BlockSpec,
	ContentRun,
	JsonDoc,
	MarkDef,
	Marks,
	Plugin
} from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import {
	staticTree,
	staticTreeFromEditor,
	type StaticElementNode,
	type StaticNode
} from '../../lib/ssr/tree.js';

// ── Independent pure constants (zero production runtime imports) ────────────

const VOID_HTML_TAGS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr'
]);

const FORBIDDEN_HTML_TAGS = new Set([
	'script',
	'style',
	'iframe',
	'object',
	'embed',
	'link',
	'meta',
	'base',
	'applet',
	'form',
	'frame',
	'frameset',
	'noscript',
	'template',
	'title',
	'head',
	'html',
	'body'
]);

const CONTAINER_TYPES = new Set(['table', 'tableRow', 'columns', 'column']);
const RTL_CHAR_RE = /[\u0591-\u07FF\u200F\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const LTR_CHAR_RE = /[A-Za-z\u00C0-\u02B8\u0370-\u0590\u0800-\u1FFF\u2C00-\uFB1C]/;
const UNSAFE_URL_RE = /^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml)/i;
const UNSAFE_STYLE_RE = /(?:url|expression)\s*\(|@import|behavior\s*:|-moz-binding|[<>]/i;

const safeWordArb = fc.stringMatching(/^[A-Za-z0-9]{1,10}$/);

const expectedDirOf = (text: string): 'rtl' | null => {
	const rtl = RTL_CHAR_RE.exec(text);
	const ltr = LTR_CHAR_RE.exec(text);
	return rtl && (!ltr || rtl.index < ltr.index) ? 'rtl' : null;
};

// ── Law 1: staticTree structure, void-tag invariant, and createRenderer parity

type MarkKind = 'none' | 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'link' | 'combo';

type SimpleBlockKind =
	| 'paragraph'
	| 'heading1'
	| 'heading2'
	| 'heading3'
	| 'bullet'
	| 'ordered'
	| 'todo'
	| 'quote'
	| 'code'
	| 'divider'
	| 'callout'
	| 'toggle';

type GeneratedBlockPlan = {
	kind: SimpleBlockKind;
	text: string;
	mark: MarkKind;
	flag: boolean;
	hasNested: boolean;
	nestedText: string;
	withAtom: 'none' | 'mention' | 'equation';
	rtl: boolean;
};

type TableWidthMode =
	| 'full-default'
	| 'full-false'
	| 'id-widths'
	| 'numeric-widths'
	| 'mixed-invalid'
	| 'ragged';

type TableSpanMode =
	| 'none'
	| 'colspan'
	| 'rowspan'
	| 'merged-2x2'
	| 'overlapping-spans'
	| 'non-empty-covered';

type StructureHistory = {
	blocks: readonly GeneratedBlockPlan[];
	includeTable: boolean;
	tableMode: TableWidthMode;
	tableSpan: TableSpanMode;
	tableCells: readonly [string, string, string, string];
	includeColumns: boolean;
	columnTexts: readonly [string, string];
};

const simpleBlockKindArb: fc.Arbitrary<SimpleBlockKind> = fc.constantFrom(
	'paragraph' as const,
	'heading1' as const,
	'heading2' as const,
	'heading3' as const,
	'bullet' as const,
	'ordered' as const,
	'todo' as const,
	'quote' as const,
	'code' as const,
	'divider' as const,
	'callout' as const,
	'toggle' as const
);

const markKindArb: fc.Arbitrary<MarkKind> = fc.constantFrom(
	'none' as const,
	'bold' as const,
	'italic' as const,
	'underline' as const,
	'strike' as const,
	'code' as const,
	'link' as const,
	'combo' as const
);

const atomKindArb: fc.Arbitrary<'none' | 'mention' | 'equation'> = fc.constantFrom(
	'none' as const,
	'mention' as const,
	'equation' as const
);

const blockPlanArb: fc.Arbitrary<GeneratedBlockPlan> = fc.record({
	kind: simpleBlockKindArb,
	text: safeWordArb,
	mark: markKindArb,
	flag: fc.boolean(),
	hasNested: fc.boolean(),
	nestedText: safeWordArb,
	withAtom: atomKindArb,
	rtl: fc.boolean()
});

const tableWidthModeArb: fc.Arbitrary<TableWidthMode> = fc.constantFrom(
	'full-default' as const,
	'full-false' as const,
	'id-widths' as const,
	'numeric-widths' as const,
	'mixed-invalid' as const,
	'ragged' as const
);

const tableSpanModeArb: fc.Arbitrary<TableSpanMode> = fc.constantFrom(
	'none' as const,
	'colspan' as const,
	'rowspan' as const,
	'merged-2x2' as const,
	'overlapping-spans' as const,
	'non-empty-covered' as const
);

const structureHistoryArb: fc.Arbitrary<StructureHistory> = fc.record({
	blocks: fc.array(blockPlanArb, { minLength: 1, maxLength: 6 }),
	includeTable: fc.boolean(),
	tableMode: tableWidthModeArb,
	tableSpan: tableSpanModeArb,
	tableCells: fc.tuple(safeWordArb, safeWordArb, safeWordArb, safeWordArb),
	includeColumns: fc.boolean(),
	columnTexts: fc.tuple(safeWordArb, safeWordArb)
});

const marksFor = (kind: MarkKind): Marks | undefined => {
	switch (kind) {
		case 'none':
			return undefined;
		case 'bold':
			return { bold: true };
		case 'italic':
			return { italic: true };
		case 'underline':
			return { underline: true };
		case 'strike':
			return { strike: true };
		case 'code':
			return { code: true };
		case 'link':
			return { link: 'https://edytor.dev/docs' };
		case 'combo':
			return { bold: true, italic: true, underline: true };
	}
};

const buildRuns = (plan: GeneratedBlockPlan, index: number): ContentRun[] => {
	const prefix = plan.rtl ? `שלום ${plan.text}` : plan.text;
	const marks = marksFor(plan.mark);
	const runs: ContentRun[] = [marks ? { text: prefix, marks } : { text: prefix }];
	if (plan.withAtom === 'mention') {
		runs.push({
			atom: true,
			id: `at-${index}`,
			type: 'mention',
			data: { id: `u${index}`, label: 'Ada' }
		});
		runs.push({ text: ' end' });
	} else if (plan.withAtom === 'equation') {
		runs.push({ atom: true, id: `eq-${index}`, type: 'equation', data: { tex: 'E=mc^2' } });
		runs.push({ text: ' end' });
	}
	return runs;
};

const buildDocFromStructureHistory = (h: StructureHistory): JsonDoc => {
	const children: BlockSpec[] = [];

	h.blocks.forEach((plan, i) => {
		const id = `b${i}`;
		const nested: BlockSpec[] | undefined =
			plan.hasNested && plan.kind !== 'divider' && plan.kind !== 'code'
				? [{ id: `${id}-c0`, type: 'paragraph', runs: [{ text: plan.nestedText }] }]
				: undefined;

		switch (plan.kind) {
			case 'divider':
				children.push({ id, type: 'divider' });
				break;
			case 'heading1':
				children.push({
					id,
					type: 'heading',
					data: { level: 1 },
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
			case 'heading2':
				children.push({
					id,
					type: 'heading',
					data: { level: 2 },
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
			case 'heading3':
				children.push({
					id,
					type: 'heading',
					data: { level: 3 },
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
			case 'todo':
				children.push({
					id,
					type: 'todo',
					data: { checked: plan.flag },
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
			case 'toggle':
				children.push({
					id,
					type: 'toggle',
					data: { open: plan.flag },
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
			case 'callout':
				children.push({
					id,
					type: 'callout',
					data: { icon: '💡', tone: plan.flag ? 'info' : 'warn' },
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
			case 'code':
				children.push({
					id,
					type: 'code',
					data: { language: plan.flag ? 'ts' : 'plain' },
					runs: [{ text: plan.rtl ? `שלום ${plan.text}` : `const x = "${plan.text}";` }]
				});
				break;
			default:
				children.push({
					id,
					type: plan.kind,
					runs: buildRuns(plan, i),
					...(nested ? { children: nested } : {})
				});
				break;
		}
	});

	if (h.includeTable) {
		const needsThreeCols =
			h.tableMode === 'ragged' ||
			h.tableSpan === 'merged-2x2' ||
			h.tableSpan === 'overlapping-spans' ||
			h.tableSpan === 'non-empty-covered';
		const c3 = needsThreeCols ? [{ id: 'c3' }] : [];
		const tableDataByMode: Record<TableWidthMode, Record<string, unknown>> = {
			'full-default': { columns: [{ id: 'c1' }, { id: 'c2' }, ...c3], headerRow: true },
			'full-false': {
				columns: [{ id: 'c1' }, { id: 'c2' }, ...c3],
				headerRow: true,
				fullWidth: false
			},
			'id-widths': {
				columns: [{ id: 'c1', width: 190 }, { id: 'c2', width: 110 }, ...c3],
				headerRow: true
			},
			'numeric-widths': { columns: [160, 210], fullWidth: true },
			'mixed-invalid': {
				columns: [
					{ id: 'c1', width: 25 },
					{ id: 'c2', width: -5 },
					{ id: 'c3', width: Number.NaN }
				],
				fullWidth: true
			},
			ragged: {
				columns: [{ id: 'c1', width: 150 }, { id: 'c2', width: 180 }, { id: 'c3' }],
				headerRow: false
			}
		};
		const cell = (
			id: string,
			col: string,
			text: string | null,
			span?: { colspan?: number; rowspan?: number }
		): BlockSpec => ({
			id,
			type: 'tableCell',
			data: { column: col, ...(span ?? {}) },
			...(text !== null ? { runs: [{ text }] } : {})
		});
		let tableRows: BlockSpec[];
		switch (h.tableSpan) {
			case 'colspan':
				tableRows = [
					{
						id: 'tr0',
						type: 'tableRow',
						children: [cell('tc0', 'c1', h.tableCells[0], { colspan: 2 }), cell('tc1', 'c2', null)]
					},
					{
						id: 'tr1',
						type: 'tableRow',
						children: [
							cell('tc2', 'c1', h.tableCells[2]),
							cell('tc3', 'c2', h.tableCells[3]),
							...(h.tableMode === 'ragged' ? [cell('tc4', 'c3', h.tableCells[1])] : [])
						]
					}
				];
				break;
			case 'rowspan':
				tableRows = [
					{
						id: 'tr0',
						type: 'tableRow',
						children: [
							cell('tc0', 'c1', h.tableCells[0], { rowspan: 2 }),
							cell('tc1', 'c2', h.tableCells[1])
						]
					},
					{
						id: 'tr1',
						type: 'tableRow',
						children: [
							cell('tc2', 'c1', null),
							cell('tc3', 'c2', h.tableCells[3]),
							...(h.tableMode === 'ragged' ? [cell('tc4', 'c3', h.tableCells[2])] : [])
						]
					}
				];
				break;
			case 'merged-2x2':
				tableRows = [
					{
						id: 'tr0',
						type: 'tableRow',
						children: [
							cell('tc0', 'c1', h.tableCells[0], { colspan: 2, rowspan: 2 }),
							cell('tc1', 'c2', null),
							cell('tc2', 'c3', h.tableCells[1])
						]
					},
					{
						id: 'tr1',
						type: 'tableRow',
						children: [
							cell('tc3', 'c1', null),
							cell('tc4', 'c2', null),
							cell('tc5', 'c3', h.tableCells[2])
						]
					},
					{
						id: 'tr2',
						type: 'tableRow',
						children: [
							cell('tc6', 'c1', h.tableCells[3]),
							cell('tc7', 'c2', h.tableCells[0]),
							cell('tc8', 'c3', h.tableCells[1])
						]
					}
				];
				break;
			case 'overlapping-spans':
				tableRows = [
					{
						id: 'tr0',
						type: 'tableRow',
						children: [
							cell('tc0', 'c1', h.tableCells[0], { colspan: 2 }),
							cell('tc1', 'c2', null, { colspan: 2, rowspan: 2 }),
							cell('tc2', 'c3', h.tableCells[1], { rowspan: 2 })
						]
					},
					{
						id: 'tr1',
						type: 'tableRow',
						children: [
							cell('tc3', 'c1', h.tableCells[2]),
							cell('tc4', 'c2', h.tableCells[3], { colspan: 2 }),
							cell('tc5', 'c3', null)
						]
					}
				];
				break;
			case 'non-empty-covered':
				tableRows = [
					{
						id: 'tr0',
						type: 'tableRow',
						children: [
							cell('tc0', 'c1', h.tableCells[0], { colspan: 2, rowspan: 2 }),
							cell('tc1', 'c2', h.tableCells[1]),
							cell('tc2', 'c3', h.tableCells[2], { rowspan: 2 })
						]
					},
					{
						id: 'tr1',
						type: 'tableRow',
						children: [
							cell('tc3', 'c1', null),
							cell('tc4', 'c2', h.tableCells[3]),
							cell('tc5', 'c3', h.tableCells[0])
						]
					}
				];
				break;
			default: {
				const row1Cells: BlockSpec[] = [
					cell('tc2', 'c1', h.tableCells[2]),
					cell('tc3', 'c2', h.tableCells[3])
				];
				if (h.tableMode === 'ragged') {
					row1Cells.push(cell('tc4', 'c3', h.tableCells[0]));
				}
				tableRows = [
					{
						id: 'tr0',
						type: 'tableRow',
						children: [cell('tc0', 'c1', h.tableCells[0]), cell('tc1', 'c2', h.tableCells[1])]
					},
					{
						id: 'tr1',
						type: 'tableRow',
						children: row1Cells
					}
				];
				break;
			}
		}
		children.push({
			id: 'tbl',
			type: 'table',
			data: tableDataByMode[h.tableMode],
			children: tableRows
		});
	}

	if (h.includeColumns) {
		children.push({
			id: 'cols',
			type: 'columns',
			data: { count: 2 },
			children: [
				{
					id: 'col0',
					type: 'column',
					data: { width: 1 },
					children: [{ id: 'col0-p', type: 'paragraph', runs: [{ text: h.columnTexts[0] }] }]
				},
				{
					id: 'col1',
					type: 'column',
					data: { width: 1 },
					children: [{ id: 'col1-p', type: 'paragraph', runs: [{ text: h.columnTexts[1] }] }]
				}
			]
		});
	}

	return { children };
};

type BlockSummary = {
	id: string;
	type: string;
	contentTag: string | null;
	hasChildrenContainer: boolean;
	childBlockIds: string[];
	plainText: string;
	atoms: { id: string; type: string }[];
	dir: 'rtl' | null;
	tableGridWidth: string | null;
	tableGridColumns: string | null;
	colspan: string | null;
	rowspan: string | null;
	covered: boolean;
	ariaHidden: string | null;
	cellContenteditable: string | null;
	gridColumn: string | null;
	gridRow: string | null;
};

const extractCssProp = (style: string | undefined | null, prop: string): string | null => {
	if (!style) return null;
	const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
	const m = re.exec(style);
	return m ? m[1]!.trim() : null;
};

const normGridExpr = (v: string | null | undefined): string | null =>
	v ? v.trim().replace(/\s*([,/])\s*/g, '$1') : null;

type ExpectedTableLayout = {
	gridWidth: string | null;
	gridColumns: string | null;
	hasSpans: boolean;
	spans: Map<BlockSpec, { r: number; c: number; cs: number; rs: number }>;
	covered: Set<BlockSpec>;
};

const expectedTableLayout = (spec: BlockSpec): ExpectedTableLayout => {
	const rows = (spec.children ?? []).map((r) => r.children ?? []);
	const R = rows.length;
	let cols = 0;
	for (const row of rows) if (row.length > cols) cols = row.length;
	const owner: (BlockSpec | undefined)[][] = Array.from({ length: R }, () => Array(cols));
	const spans = new Map<BlockSpec, { r: number; c: number; cs: number; rs: number }>();
	const covered = new Set<BlockSpec>();
	const parseSpan = (v: unknown) =>
		typeof v === 'number' && Number.isFinite(v) && v >= 2 ? Math.trunc(v) : 1;
	const isEmptyCell = (c: BlockSpec) =>
		!(Array.isArray(c.runs) && c.runs.some((r) => ('atom' in r ? true : !!r.text)));
	let hasSpans = false;
	for (let r = 0; r < R; r++) {
		const row = rows[r]!;
		for (let c = 0; c < row.length; c++) {
			const cell = row[c]!;
			if (owner[r]![c] !== undefined) {
				covered.add(cell);
				continue;
			}
			const mcs = Math.min(parseSpan(cell.data?.colspan), row.length - c);
			const mrs = Math.min(parseSpan(cell.data?.rowspan), R - r);
			let cs = 1;
			let rs = 1;
			while (cs < mcs && owner[r]![c + cs] === undefined && isEmptyCell(row[c + cs]!)) cs++;
			outer: while (rs < mrs) {
				for (let dc = 0; dc < cs; dc++) {
					const nb = rows[r + rs]![c + dc];
					if (nb === undefined || owner[r + rs]![c + dc] !== undefined || !isEmptyCell(nb))
						break outer;
				}
				rs++;
			}
			if (cs > 1 || rs > 1) hasSpans = true;
			spans.set(cell, { r, c, cs, rs });
			for (let dr = 0; dr < rs; dr++) for (let dc = 0; dc < cs; dc++) owner[r + dr]![c + dc] = cell;
		}
	}
	const raw = spec.data?.columns;
	const colW = (e: unknown): number | undefined => {
		const v =
			typeof e === 'number'
				? e
				: e && typeof e === 'object'
					? (e as { width?: unknown }).width
					: undefined;
		return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
	};
	const explicitCols = Array.isArray(raw) && raw.some(colW) ? raw : null;
	const ws =
		cols && (explicitCols || spec.data?.fullWidth === false)
			? Array.from({ length: cols }, (_, i) =>
					Math.max(60, Math.round(colW(explicitCols?.[i]) ?? 120))
				)
			: null;
	return {
		gridWidth: ws ? `${ws.reduce((a, b) => a + b, 0)}px` : null,
		gridColumns: ws
			? ws.map((w) => `${w}px`).join(' ')
			: cols
				? `repeat(${cols},minmax(0,1fr))`
				: null,
		hasSpans,
		spans,
		covered
	};
};

/** Pure independent expectation derived solely from the `JsonDoc` plan. */
const expectedBlockSummaries = (doc: JsonDoc): BlockSummary[] => {
	const out: BlockSummary[] = [];
	const tagFor = (spec: BlockSpec): string | null => {
		if (CONTAINER_TYPES.has(spec.type)) return null;
		if (spec.type === 'heading') {
			const lvl = spec.data?.level === 2 ? 2 : spec.data?.level === 3 ? 3 : 1;
			return `h${lvl}`;
		}
		if (spec.type === 'quote') return 'blockquote';
		if (spec.type === 'code') return 'pre';
		if (spec.type === 'divider') return 'hr';
		if (
			spec.type === 'bullet' ||
			spec.type === 'ordered' ||
			spec.type === 'todo' ||
			spec.type === 'toggle' ||
			spec.type === 'callout' ||
			spec.type === 'tableCell'
		)
			return 'div';
		return 'p';
	};

	const walk = (specs: readonly BlockSpec[], activeTable: ExpectedTableLayout | null = null) => {
		specs.forEach((spec) => {
			const runs = spec.runs ?? [];
			let plainText = '';
			const atoms: { id: string; type: string }[] = [];
			for (const r of runs) {
				if ('atom' in r) atoms.push({ id: r.id, type: r.type });
				else plainText += r.text;
			}
			const childSpecs = spec.children ?? [];
			const isContainer = CONTAINER_TYPES.has(spec.type);
			const isVoid = spec.type === 'divider';
			const nextTable =
				spec.type === 'table'
					? expectedTableLayout(spec)
					: spec.type === 'tableRow'
						? activeTable
						: null;
			const isCell = spec.type === 'tableCell' && activeTable !== null;
			const covered = isCell && activeTable.hasSpans && activeTable.covered.has(spec);
			const sp = isCell && activeTable.hasSpans && !covered ? activeTable.spans.get(spec) : null;
			out.push({
				id: spec.id ?? '',
				type: spec.type,
				contentTag: tagFor(spec),
				hasChildrenContainer: isContainer || (!isVoid && childSpecs.length > 0),
				childBlockIds: !isVoid ? childSpecs.map((c) => c.id ?? '') : [],
				plainText: isContainer || isVoid ? '' : plainText,
				atoms: isContainer || isVoid ? [] : atoms,
				dir: !isContainer && !isVoid ? expectedDirOf(plainText) : null,
				tableGridWidth: spec.type === 'table' && nextTable ? nextTable.gridWidth : null,
				tableGridColumns: spec.type === 'table' && nextTable ? nextTable.gridColumns : null,
				colspan: sp && sp.cs > 1 ? `${sp.cs}` : null,
				rowspan: sp && sp.rs > 1 ? `${sp.rs}` : null,
				covered,
				ariaHidden: covered ? 'true' : null,
				cellContenteditable: covered ? 'false' : null,
				gridColumn: sp ? `${sp.c + 1}/span ${sp.cs}` : null,
				gridRow: sp ? `${sp.r + 1}/span ${sp.rs}` : null
			});
			if (!isVoid && childSpecs.length) walk(childSpecs, nextTable);
		});
	};
	walk(doc.children);
	return out;
};

const isElementNode = (n: StaticNode): n is StaticElementNode => typeof n !== 'string';

const findDirectStaticContent = (
	nodes: readonly StaticNode[] | undefined
): StaticElementNode | null => {
	if (!nodes) return null;
	for (const n of nodes) {
		if (!isElementNode(n)) continue;
		if (n.attrs && 'data-edytor-block' in n.attrs) continue;
		if (n.attrs && 'data-edytor-content' in n.attrs) return n;
		const nested = findDirectStaticContent(n.children);
		if (nested) return nested;
	}
	return null;
};

const findDirectStaticChildren = (
	nodes: readonly StaticNode[] | undefined
): StaticElementNode | null => {
	if (!nodes) return null;
	for (const n of nodes) {
		if (!isElementNode(n)) continue;
		if (n.attrs && 'data-edytor-block' in n.attrs) continue;
		if (n.attrs && 'data-edytor-children' in n.attrs) return n;
		const nested = findDirectStaticChildren(n.children);
		if (nested) return nested;
	}
	return null;
};

const collectStaticPlainTextAndAtoms = (
	node: StaticElementNode | null
): { plainText: string; atoms: { id: string; type: string }[] } => {
	let plainText = '';
	const atoms: { id: string; type: string }[] = [];
	const walk = (nodes: readonly StaticNode[] | undefined) => {
		if (!nodes) return;
		for (const n of nodes) {
			if (typeof n === 'string') {
				plainText += n;
				continue;
			}
			if (n.attrs && 'data-edytor-atom' in n.attrs) {
				atoms.push({
					id: n.attrs['data-edytor-atom'] ?? '',
					type: n.attrs['data-edytor-atom-type'] ?? ''
				});
				continue;
			}
			walk(n.children);
		}
	};
	walk(node?.children);
	return { plainText, atoms };
};

const summarizeStaticTree = (nodes: readonly StaticNode[]): BlockSummary[] => {
	const out: BlockSummary[] = [];
	const walk = (list: readonly StaticNode[] | undefined) => {
		if (!list) return;
		for (const n of list) {
			if (!isElementNode(n)) continue;
			if (n.attrs && 'data-edytor-block' in n.attrs) {
				const contentEl = findDirectStaticContent(n.children);
				const childrenEl = findDirectStaticChildren(n.children);
				const childBlockIds: string[] = [];
				if (childrenEl?.children) {
					for (const child of childrenEl.children) {
						if (isElementNode(child) && child.attrs && 'data-edytor-block' in child.attrs) {
							childBlockIds.push(child.attrs['data-edytor-block'] ?? '');
						}
					}
				}
				const { plainText, atoms } = collectStaticPlainTextAndAtoms(contentEl);
				const type = n.attrs['data-edytor-type'] ?? '';
				const isCell = type === 'tableCell';
				out.push({
					id: n.attrs['data-edytor-block'] ?? '',
					type,
					contentTag: contentEl ? contentEl.tag : null,
					hasChildrenContainer: childrenEl !== null,
					childBlockIds,
					plainText,
					atoms,
					dir: n.attrs.dir === 'rtl' ? 'rtl' : null,
					tableGridWidth:
						type === 'table' ? extractCssProp(childrenEl?.attrs?.style, 'width') : null,
					tableGridColumns:
						type === 'table'
							? normGridExpr(extractCssProp(childrenEl?.attrs?.style, 'grid-template-columns'))
							: null,
					colspan: isCell ? (n.attrs['data-edytor-table-colspan'] ?? null) : null,
					rowspan: isCell ? (n.attrs['data-edytor-table-rowspan'] ?? null) : null,
					covered: isCell && n.attrs['data-edytor-table-covered'] === 'true',
					ariaHidden: isCell ? (n.attrs['aria-hidden'] ?? null) : null,
					cellContenteditable: isCell ? (n.attrs.contenteditable ?? null) : null,
					gridColumn: isCell ? normGridExpr(extractCssProp(n.attrs.style, 'grid-column')) : null,
					gridRow: isCell ? normGridExpr(extractCssProp(n.attrs.style, 'grid-row')) : null
				});
				if (childrenEl) walk(childrenEl.children);
			} else {
				walk(n.children);
			}
		}
	};
	walk(nodes);
	return out;
};

const findVoidWithChildren = (nodes: readonly StaticNode[]): string[] => {
	const bad: string[] = [];
	const walk = (list: readonly StaticNode[] | undefined) => {
		if (!list) return;
		for (const n of list) {
			if (!isElementNode(n)) continue;
			if (VOID_HTML_TAGS.has(n.tag) && n.children && n.children.length > 0) {
				bad.push(n.tag);
			}
			walk(n.children);
		}
	};
	walk(nodes);
	return bad;
};

const summarizeRenderedDom = (host: Element): BlockSummary[] => {
	const out: BlockSummary[] = [];
	const blockEls = [...host.querySelectorAll('[data-edytor-block]')];
	for (const blockEl of blockEls) {
		const id = blockEl.getAttribute('data-edytor-block') ?? '';
		const type = blockEl.getAttribute('data-edytor-type') ?? '';
		const contentEl =
			[...blockEl.querySelectorAll('[data-edytor-content]')].find(
				(el) => el.closest('[data-edytor-block]') === blockEl
			) ?? null;
		const childrenEl =
			[...blockEl.querySelectorAll('[data-edytor-children]')].find(
				(el) => el.closest('[data-edytor-block]') === blockEl
			) ?? null;
		const childBlockIds = childrenEl
			? [...childrenEl.children]
					.filter((el) => el.hasAttribute('data-edytor-block'))
					.map((el) => el.getAttribute('data-edytor-block') ?? '')
			: [];
		let plainText = '';
		const atoms: { id: string; type: string }[] = [];
		const walkDom = (node: Node | null) => {
			if (!node) return;
			for (const child of [...node.childNodes]) {
				if (child.nodeType === 3) {
					plainText += child.nodeValue ?? '';
				} else if (child.nodeType === 1) {
					const el = child as Element;
					if (el.hasAttribute('data-edytor-atom')) {
						atoms.push({
							id: el.getAttribute('data-edytor-atom') ?? '',
							type: el.getAttribute('data-edytor-atom-type') ?? ''
						});
					} else {
						walkDom(el);
					}
				}
			}
		};
		walkDom(contentEl);
		const isContainer = CONTAINER_TYPES.has(type);
		const isCell = type === 'tableCell';
		const gridStyle = (childrenEl as HTMLElement | null)?.style;
		const cellStyle = (blockEl as HTMLElement).style;
		out.push({
			id,
			type,
			contentTag: contentEl ? contentEl.tagName.toLowerCase() : null,
			// Control blocks eagerly attach an empty children slot in `createRenderer`,
			// whereas `staticTree` only renders `[data-edytor-children]` for containers or populated children.
			hasChildrenContainer: childrenEl !== null && (isContainer || childBlockIds.length > 0),
			childBlockIds,
			plainText,
			atoms,
			dir: blockEl.getAttribute('dir') === 'rtl' ? 'rtl' : null,
			tableGridWidth: type === 'table' ? gridStyle?.width || null : null,
			tableGridColumns:
				type === 'table'
					? normGridExpr(
							gridStyle?.gridTemplateColumns ||
								extractCssProp(childrenEl?.getAttribute('style'), 'grid-template-columns')
						)
					: null,
			colspan: isCell ? blockEl.getAttribute('data-edytor-table-colspan') : null,
			rowspan: isCell ? blockEl.getAttribute('data-edytor-table-rowspan') : null,
			covered: isCell && blockEl.getAttribute('data-edytor-table-covered') === 'true',
			ariaHidden: isCell ? blockEl.getAttribute('aria-hidden') : null,
			cellContenteditable: isCell ? blockEl.getAttribute('contenteditable') : null,
			gridColumn: isCell
				? normGridExpr(
						cellStyle?.gridColumn || extractCssProp(blockEl.getAttribute('style'), 'grid-column')
					)
				: null,
			gridRow: isCell
				? normGridExpr(
						cellStyle?.gridRow || extractCssProp(blockEl.getAttribute('style'), 'grid-row')
					)
				: null
		});
	}
	return out;
};

const fullPlugins = (): Plugin[] => [
	richTextPlugin(),
	codePlugin(),
	tablePlugin(),
	columnsPlugin(),
	mentionPlugin({ search: () => [] }),
	equationPlugin()
];

type JsdomWindow = {
	document: Document;
	HTMLElement: typeof HTMLElement;
	Element: typeof Element;
	Node: typeof Node;
	close: () => void;
};

let cachedJsdom: { window: JsdomWindow } | null = null;

const getDomWindow = async (): Promise<{ win: JsdomWindow; ephemeralGlobals: boolean }> => {
	if (typeof document !== 'undefined' && typeof HTMLElement !== 'undefined') {
		return {
			win: { document, HTMLElement, Element, Node, close: () => {} },
			ephemeralGlobals: false
		};
	}
	if (!cachedJsdom) {
		const modName = 'jsdom';
		const mod = (await import(/* @vite-ignore */ modName)) as {
			JSDOM: new (html: string) => { window: JsdomWindow };
		};
		cachedJsdom = new mod.JSDOM('<!doctype html><html><body></body></html>');
	}
	return { win: cachedJsdom.window, ephemeralGlobals: true };
};

const renderWithCreateRenderer = async (doc: JsonDoc, useCrdt = false): Promise<BlockSummary[]> => {
	const { win, ephemeralGlobals } = await getDomWindow();
	const g = globalThis as Record<string, unknown>;
	const prev = ephemeralGlobals
		? { HTMLElement: g.HTMLElement, Element: g.Element, Node: g.Node, document: g.document }
		: null;
	if (ephemeralGlobals) {
		g.HTMLElement = win.HTMLElement;
		g.Element = win.Element;
		g.Node = win.Node;
		g.document = win.document;
	}
	const host = win.document.createElement('div');
	const editor = useCrdt
		? createEditor({ backend: createCrdtBackend({ initial: doc }), plugins: fullPlugins() })
		: createEditor({ initial: doc, plugins: fullPlugins() });
	const renderer = createRenderer(editor, host);
	try {
		renderer.renderAll();
		await Promise.resolve();
		return summarizeRenderedDom(host);
	} finally {
		renderer.destroy();
		editor.destroy();
		if (prev) {
			for (const [k, v] of Object.entries(prev)) {
				if (v === undefined) delete g[k];
				else g[k] = v;
			}
		}
	}
};

type StructureObs = {
	staticSummary: BlockSummary[];
	editorStaticMatches: boolean;
	defaultKindsCount: number;
	voidWithChildren: string[];
	rendererSummary: BlockSummary[];
	crdtRendererSummary: BlockSummary[];
};

oracleProperty({
	id: 'ssr-static-tree-structure-and-parity',
	owns: ['src/lib/ssr/tree.ts#staticTree', 'src/lib/ssr/tree.ts#staticTreeFromEditor'],
	law: {
		statement:
			'For every rich JsonDoc over standard, container, void, nested, marked, atom, and RTL blocks, staticTree runs purely in Node without throwing, omits children on void HTML tags, agrees with staticTreeFromEditor, and matches createRenderer 1-to-1.',
		authority: 'src/lib/ssr/tree.ts module contract and createRenderer DOM parity requirement',
		limits:
			'Empty children containers eagerly created on mounted control blocks in createRenderer are normalized when childBlockIds is empty.'
	},
	histories: {
		arbitrary: structureHistoryArb,
		runs: 40,
		fixedSeeds: [9601],
		bases: 3,
		states: ['rich-blocks-and-marks', 'table-and-columns', 'table-spans', 'atoms-and-rtl'],
		constructed: [
			{
				name: 'rich-blocks-and-marks',
				enters: ['rich-blocks-and-marks'],
				build: (base): StructureHistory => ({
					...base,
					blocks: [
						{
							kind: 'heading1',
							text: 'Title',
							mark: 'bold',
							flag: false,
							hasNested: false,
							nestedText: 'sub',
							withAtom: 'none',
							rtl: false
						},
						{
							kind: 'paragraph',
							text: 'Body',
							mark: 'link',
							flag: false,
							hasNested: true,
							nestedText: 'Child',
							withAtom: 'none',
							rtl: false
						},
						{
							kind: 'todo',
							text: 'Check',
							mark: 'strike',
							flag: true,
							hasNested: false,
							nestedText: 'sub',
							withAtom: 'none',
							rtl: false
						},
						{
							kind: 'toggle',
							text: 'Details',
							mark: 'italic',
							flag: true,
							hasNested: true,
							nestedText: 'Inside',
							withAtom: 'none',
							rtl: false
						},
						{
							kind: 'callout',
							text: 'Notice',
							mark: 'underline',
							flag: true,
							hasNested: false,
							nestedText: 'sub',
							withAtom: 'none',
							rtl: false
						},
						{
							kind: 'divider',
							text: 'x',
							mark: 'none',
							flag: false,
							hasNested: false,
							nestedText: 'sub',
							withAtom: 'none',
							rtl: false
						}
					],
					includeTable: false,
					includeColumns: false
				})
			},
			{
				name: 'table-and-columns',
				enters: ['table-and-columns'],
				build: (base): StructureHistory => ({
					...base,
					blocks: [
						{
							kind: 'code',
							text: 'snippet',
							mark: 'none',
							flag: true,
							hasNested: false,
							nestedText: 'n',
							withAtom: 'none',
							rtl: false
						},
						{
							kind: 'quote',
							text: 'Quoted',
							mark: 'combo',
							flag: false,
							hasNested: false,
							nestedText: 'n',
							withAtom: 'none',
							rtl: false
						}
					],
					includeTable: true,
					tableSpan: 'none',
					includeColumns: true
				})
			},
			{
				name: 'table-spans',
				enters: ['table-spans'],
				build: (base): StructureHistory => ({
					...base,
					blocks: [
						{
							kind: 'paragraph',
							text: 'Before',
							mark: 'none',
							flag: false,
							hasNested: false,
							nestedText: 'n',
							withAtom: 'none',
							rtl: false
						}
					],
					includeTable: true,
					tableSpan: base.tableSpan === 'none' ? 'merged-2x2' : base.tableSpan,
					includeColumns: false
				})
			},
			{
				name: 'atoms-and-rtl',
				enters: ['atoms-and-rtl'],
				build: (base): StructureHistory => ({
					...base,
					blocks: [
						{
							kind: 'paragraph',
							text: 'hello',
							mark: 'bold',
							flag: false,
							hasNested: false,
							nestedText: 'n',
							withAtom: 'mention',
							rtl: true
						},
						{
							kind: 'bullet',
							text: 'math',
							mark: 'code',
							flag: false,
							hasNested: false,
							nestedText: 'n',
							withAtom: 'equation',
							rtl: false
						}
					],
					includeTable: false,
					includeColumns: false
				})
			}
		]
	},
	reached: (h) => {
		const s = new Set<string>();
		if (
			h.blocks.some(
				(b) => b.kind === 'heading1' || b.kind === 'heading2' || b.kind === 'heading3'
			) &&
			h.blocks.some((b) => b.kind === 'divider') &&
			h.blocks.some((b) => b.mark !== 'none')
		)
			s.add('rich-blocks-and-marks');
		if (h.includeTable && h.includeColumns) s.add('table-and-columns');
		if (h.includeTable && h.tableSpan !== 'none') s.add('table-spans');
		if (h.blocks.some((b) => b.withAtom !== 'none') && h.blocks.some((b) => b.rtl))
			s.add('atoms-and-rtl');
		return s;
	},
	model: (h) => {
		const doc = buildDocFromStructureHistory(h);
		const expected = expectedBlockSummaries(doc);
		return {
			staticSummary: expected,
			editorStaticMatches: true,
			defaultKindsCount: expected.length,
			voidWithChildren: [] as string[],
			rendererSummary: expected,
			crdtRendererSummary: expected
		};
	},
	driver: async (h, observe) => {
		const doc = buildDocFromStructureHistory(h);
		const defaultTree = staticTree(doc);
		const editor = createEditor({ initial: doc, plugins: fullPlugins() });
		let treeDirect: StaticNode[];
		let treeFromEd: StaticNode[];
		try {
			treeDirect = staticTree(doc, editor);
			treeFromEd = staticTreeFromEditor(editor);
		} finally {
			editor.destroy();
		}
		const rendererSummary = await renderWithCreateRenderer(doc, false);
		const crdtRendererSummary = await renderWithCreateRenderer(doc, true);
		observe('result', {
			staticSummary: summarizeStaticTree(treeDirect),
			editorStaticMatches: JSON.stringify(treeDirect) === JSON.stringify(treeFromEd),
			defaultKindsCount: summarizeStaticTree(defaultTree).length,
			voidWithChildren: findVoidWithChildren(treeDirect),
			rendererSummary,
			crdtRendererSummary
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'result',
				'missing result observation',
				'ssr-static-tree-structure-and-parity'
			);
		const actual = obs.value as StructureObs;
		if (actual.voidWithChildren.length > 0) {
			return violation(
				'result',
				`void tags carried children: ${actual.voidWithChildren.join(', ')}`,
				'ssr-static-tree-structure-and-parity'
			);
		}
		if (!actual.editorStaticMatches) {
			return violation(
				'result',
				'staticTree(doc, editor) diverged from staticTreeFromEditor(editor)',
				'ssr-static-tree-structure-and-parity'
			);
		}
		return (
			differs(
				'result',
				'ssr-static-tree-structure-and-parity',
				actual.staticSummary,
				expected.staticSummary,
				'staticTree summary matches independent model'
			) ??
			differs(
				'result',
				'ssr-static-tree-structure-and-parity',
				actual.staticSummary,
				actual.rendererSummary,
				'staticTree matches createRenderer LocalBackend DOM 1-to-1'
			) ??
			differs(
				'result',
				'ssr-static-tree-structure-and-parity',
				actual.staticSummary,
				actual.crdtRendererSummary,
				'staticTree matches createRenderer CrdtBackend DOM 1-to-1'
			) ??
			differs(
				'result',
				'ssr-static-tree-structure-and-parity',
				actual.defaultKindsCount,
				expected.defaultKindsCount,
				'staticTree without kinds renders all blocks'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-void-tag-children-and-parity-drift',
			law: 'ssr-static-tree-structure-and-parity',
			history: { constructed: 'rich-blocks-and-marks' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), voidWithChildren: ['hr'] }
				}))
		}
	]
});

// ── Law 2: XSS sanitization and prototype safety ────────────────────────────

type XssPayloadKind =
	| 'raw-script'
	| 'raw-img-onerror'
	| 'js-href'
	| 'vbscript-href'
	| 'data-html-href'
	| 'data-svg-img'
	| 'bookmark-xss'
	| 'embed-xss'
	| 'file-xss'
	| 'video-audio-xss'
	| 'page-pagelink-xss'
	| 'highlight-css-xss'
	| 'malicious-block-def'
	| 'malicious-mark-def'
	| 'proto-keys';

type XssHistory = {
	token: string;
	payloads: readonly XssPayloadKind[];
};

const xssPayloadArb: fc.Arbitrary<XssPayloadKind> = fc.constantFrom(
	'raw-script' as const,
	'raw-img-onerror' as const,
	'js-href' as const,
	'vbscript-href' as const,
	'data-html-href' as const,
	'data-svg-img' as const,
	'bookmark-xss' as const,
	'embed-xss' as const,
	'file-xss' as const,
	'video-audio-xss' as const,
	'page-pagelink-xss' as const,
	'highlight-css-xss' as const,
	'malicious-block-def' as const,
	'malicious-mark-def' as const,
	'proto-keys' as const
);

const xssHistoryArb: fc.Arbitrary<XssHistory> = fc.record({
	token: safeWordArb,
	payloads: fc.array(xssPayloadArb, { minLength: 1, maxLength: 8 })
});

const buildXssInputs = (
	h: XssHistory
): {
	doc: JsonDoc;
	blocks: Record<string, BlockDef>;
	marks: Record<string, MarkDef>;
	expectedLiteralTexts: string[];
} => {
	const children: BlockSpec[] = [];
	const blocks: Record<string, BlockDef> = {};
	const marks: Record<string, MarkDef> = {};
	const expectedLiteralTexts: string[] = [];

	h.payloads.forEach((p, i) => {
		const id = `x${i}`;
		switch (p) {
			case 'raw-script': {
				const raw = `<script>alert("${h.token}")</script>`;
				expectedLiteralTexts.push(raw);
				children.push({ id, type: 'paragraph', runs: [{ text: raw }] });
				break;
			}
			case 'raw-img-onerror': {
				const raw = `<img src=x onerror=alert("${h.token}")>`;
				expectedLiteralTexts.push(raw);
				children.push({ id, type: 'paragraph', runs: [{ text: raw }] });
				break;
			}
			case 'js-href':
				children.push({
					id,
					type: 'paragraph',
					runs: [{ text: h.token, marks: { link: 'javascript:alert(1)' } }]
				});
				break;
			case 'vbscript-href':
				children.push({
					id,
					type: 'paragraph',
					runs: [{ text: h.token, marks: { link: 'vbscript:foo' } }]
				});
				break;
			case 'data-html-href':
				children.push({
					id,
					type: 'paragraph',
					runs: [{ text: h.token, marks: { link: 'data:text/html,<script>alert(1)</script>' } }]
				});
				break;
			case 'data-svg-img':
				children.push({
					id,
					type: 'image',
					data: { src: 'data:image/svg+xml,<svg onload=alert(1)>', alt: h.token }
				});
				break;
			case 'bookmark-xss':
				children.push({
					id,
					type: 'bookmark',
					data: {
						url: 'javascript:alert(1)',
						icon: 'vbscript:msgbox(1)',
						cover: 'data:text/html,<script>alert(1)</script>',
						title: h.token
					}
				});
				break;
			case 'embed-xss':
				children.push({
					id,
					type: 'embed',
					data: { url: 'javascript:alert(1)', src: 'vbscript:msgbox(1)' }
				});
				children.push({
					id: `${id}-src`,
					type: 'embed',
					data: { src: 'data:text/html,<script>alert(1)</script>' }
				});
				break;
			case 'file-xss':
				children.push({
					id,
					type: 'file',
					data: { src: 'javascript:alert(1)', name: h.token }
				});
				break;
			case 'video-audio-xss':
				children.push({
					id: `${id}-vid`,
					type: 'video',
					data: { src: 'javascript:alert(1)' }
				});
				children.push({
					id: `${id}-aud`,
					type: 'audio',
					data: { src: 'data:text/html,<script>alert(1)</script>' }
				});
				break;
			case 'page-pagelink-xss':
				children.push({
					id: `${id}-pg`,
					type: 'page',
					data: { title: h.token, href: 'javascript:alert(1)', url: 'vbscript:msgbox(1)' }
				});
				children.push({
					id: `${id}-pl`,
					type: 'paragraph',
					runs: [
						{
							atom: true,
							id: `pl-${i}`,
							type: 'pageLink',
							data: {
								id: `p-${i}`,
								title: h.token,
								href: 'javascript:alert(1)',
								url: 'data:text/html,<script>alert(1)</script>'
							}
						}
					]
				});
				break;
			case 'highlight-css-xss':
				children.push({
					id,
					type: 'paragraph',
					runs: [
						{
							text: h.token,
							marks: { highlight: 'red;background-image:url(javascript:alert(1))' }
						},
						{
							text: 'expr',
							marks: { highlight: 'expression(alert(1))' }
						}
					]
				});
				break;
			case 'malicious-block-def':
				blocks.evilBlock = {
					tag: () => 'script',
					blockAttrs: () => ({
						onmouseover: 'evil()',
						srcdoc: '<script>1</script>',
						style: 'expression(alert(1))'
					}),
					attrs: () => ({
						onclick: 'evil()',
						srcdoc: 'x',
						formaction: 'javascript:bad',
						href: 'javascript:bad',
						src: 'data:image/svg+xml,<svg>',
						style: 'background:url(javascript:bad)'
					})
				};
				children.push({ id, type: 'evilBlock', runs: [{ text: h.token }] });
				break;
			case 'malicious-mark-def':
				marks.evilMark = {
					tag: 'iframe',
					attrs: () => ({
						onclick: 'evil()',
						href: 'javascript:alert(1)',
						src: 'vbscript:bad',
						formaction: 'javascript:bad',
						style: 'background:url(javascript:bad)'
					})
				};
				children.push({
					id,
					type: 'paragraph',
					runs: [{ text: h.token, marks: { evilMark: true } }]
				});
				break;
			case 'proto-keys': {
				const protoMarks: Record<string, unknown> = {};
				Object.defineProperty(protoMarks, '__proto__', {
					value: 'javascript:alert(1)',
					enumerable: true
				});
				Object.defineProperty(protoMarks, 'constructor', { value: true, enumerable: true });
				Object.defineProperty(protoMarks, 'toString', { value: true, enumerable: true });
				children.push({
					id,
					type: '__proto__',
					runs: [
						{ text: h.token, marks: protoMarks as Marks },
						{ atom: true, id: `pa-${i}`, type: 'constructor', data: { label: 'safe' } }
					]
				});
				children.push({
					id: `${id}-ctor`,
					type: 'constructor',
					runs: [{ text: h.token }]
				});
				break;
			}
		}
	});

	return { doc: { children }, blocks, marks, expectedLiteralTexts };
};

type XssAudit = {
	forbiddenTags: string[];
	forbiddenAttrs: string[];
	unsafeUrls: string[];
	missingLiteralTexts: string[];
};

const auditStaticTreeSecurity = (
	nodes: readonly StaticNode[],
	expectedLiteralTexts: readonly string[]
): XssAudit => {
	const forbiddenTags: string[] = [];
	const forbiddenAttrs: string[] = [];
	const unsafeUrls: string[] = [];
	const textLeaves: string[] = [];

	const walk = (list: readonly StaticNode[] | undefined) => {
		if (!list) return;
		for (const n of list) {
			if (typeof n === 'string') {
				textLeaves.push(n);
				continue;
			}
			const tag = n.tag.toLowerCase();
			if (FORBIDDEN_HTML_TAGS.has(tag)) forbiddenTags.push(tag);
			if (n.attrs) {
				for (const [k, v] of Object.entries(n.attrs)) {
					const lower = k.toLowerCase();
					if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'formaction') {
						forbiddenAttrs.push(`${k}=${v}`);
					}
					if (lower === 'style' && UNSAFE_STYLE_RE.test(v)) {
						forbiddenAttrs.push(`style=${v}`);
					}
					if (
						(lower === 'href' || lower === 'xlink:href' || lower === 'src') &&
						UNSAFE_URL_RE.test(v.trim())
					) {
						unsafeUrls.push(`${k}=${v}`);
					}
				}
			}
			walk(n.children);
		}
	};
	walk(nodes);

	const missingLiteralTexts = expectedLiteralTexts.filter(
		(raw) => !textLeaves.some((leaf) => leaf.includes(raw))
	);
	return { forbiddenTags, forbiddenAttrs, unsafeUrls, missingLiteralTexts };
};

oracleProperty({
	id: 'ssr-xss-and-prototype-safety',
	owns: ['src/lib/ssr/tree.ts#staticTree'],
	law: {
		statement:
			'For every malicious document, custom BlockDef/MarkDef, unsafe URL scheme, raw HTML string, and prototype-chain key, staticTree emits zero forbidden tags, zero event/active attributes, zero unsafe URLs, and retains raw HTML strings literally as text nodes.',
		authority: 'src/lib/ssr/tree.ts XSS sanitization and own-property lookup contract',
		limits:
			'Covers staticTree element, attribute, URL, style, and own-property kind resolution; browser-side DOM serialization is verified by the hydration spec.'
	},
	histories: {
		arbitrary: xssHistoryArb,
		runs: 50,
		fixedSeeds: [9602],
		bases: 4,
		states: [
			'raw-html-and-url-schemes',
			'void-blocks-and-highlight-xss',
			'malicious-custom-defs',
			'prototype-keys'
		],
		constructed: [
			{
				name: 'raw-html-and-url-schemes',
				enters: ['raw-html-and-url-schemes'],
				build: (base): XssHistory => ({
					...base,
					payloads: ['raw-script', 'raw-img-onerror', 'js-href', 'vbscript-href', 'data-svg-img']
				})
			},
			{
				name: 'void-blocks-and-highlight-xss',
				enters: ['void-blocks-and-highlight-xss'],
				build: (base): XssHistory => ({
					...base,
					payloads: [
						'bookmark-xss',
						'embed-xss',
						'file-xss',
						'video-audio-xss',
						'page-pagelink-xss',
						'highlight-css-xss'
					]
				})
			},
			{
				name: 'malicious-custom-defs',
				enters: ['malicious-custom-defs'],
				build: (base): XssHistory => ({
					...base,
					payloads: ['malicious-block-def', 'malicious-mark-def', 'data-html-href']
				})
			},
			{
				name: 'prototype-keys',
				enters: ['prototype-keys'],
				build: (base): XssHistory => ({
					...base,
					payloads: ['proto-keys']
				})
			}
		]
	},
	reached: (h) => {
		const s = new Set<string>();
		if (
			h.payloads.includes('raw-script') &&
			h.payloads.includes('js-href') &&
			h.payloads.includes('data-svg-img')
		)
			s.add('raw-html-and-url-schemes');
		if (
			h.payloads.includes('bookmark-xss') &&
			h.payloads.includes('embed-xss') &&
			h.payloads.includes('file-xss') &&
			h.payloads.includes('video-audio-xss') &&
			h.payloads.includes('page-pagelink-xss') &&
			h.payloads.includes('highlight-css-xss')
		)
			s.add('void-blocks-and-highlight-xss');
		if (h.payloads.includes('malicious-block-def') && h.payloads.includes('malicious-mark-def'))
			s.add('malicious-custom-defs');
		if (h.payloads.includes('proto-keys')) s.add('prototype-keys');
		return s;
	},
	model: (): XssAudit => ({
		forbiddenTags: [],
		forbiddenAttrs: [],
		unsafeUrls: [],
		missingLiteralTexts: []
	}),
	driver: (h, observe) => {
		const { doc, blocks, marks, expectedLiteralTexts } = buildXssInputs(h);
		const tree = staticTree(doc, { blocks, marks });
		observe('audit', auditStaticTreeSecurity(tree, expectedLiteralTexts));
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('audit', 'missing audit observation', 'ssr-xss-and-prototype-safety');
		const actual = obs.value as XssAudit;
		return (
			differs(
				'audit',
				'ssr-xss-and-prototype-safety',
				actual,
				expected,
				'XSS and prototype audit'
			) ?? pass
		);
	},
	calibrations: [
		{
			name: 'rejects-script-tag-and-onclick-leak',
			law: 'ssr-xss-and-prototype-safety',
			history: { constructed: 'malicious-custom-defs' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						forbiddenTags: ['script'],
						forbiddenAttrs: ['onclick=evil()'],
						unsafeUrls: [],
						missingLiteralTexts: []
					}
				}))
		}
	]
});

// ── Law 3: Svelte SSR default-on, ssr={false} opt-out, and CollaborativeEdytor

type SvelteSsrRuntime = {
	server: ViteDevServer;
	render: (component: unknown, options?: { props?: Record<string, unknown> }) => { body: string };
	Edytor: unknown;
	CollaborativeEdytor: unknown;
	richTextPlugin: () => Plugin;
	tablePlugin: () => Plugin;
	columnsPlugin: () => Plugin;
};

let ssrRuntimePromise: Promise<SvelteSsrRuntime> | null = null;

const loadSvelteSsrRuntime = (): Promise<SvelteSsrRuntime> => {
	if (!ssrRuntimePromise) {
		ssrRuntimePromise = (async () => {
			const server = await createServer({
				configFile: false,
				logLevel: 'silent',
				server: { middlewareMode: true, hmr: false },
				appType: 'custom',
				plugins: [svelte({ compilerOptions: { runes: true } })],
				ssr: {
					noExternal: ['esm-env'],
					resolve: { conditions: ['node', 'development', 'default'] }
				}
			});
			const resolvePath = (rel: string) => new URL(rel, import.meta.url).pathname;
			const [{ render }, { default: Edytor }, { default: CollaborativeEdytor }, coreEntry] =
				await Promise.all([
					server.ssrLoadModule('svelte/server'),
					server.ssrLoadModule(resolvePath('../../lib/svelte/Edytor.svelte')),
					server.ssrLoadModule(resolvePath('../../lib/svelte/CollaborativeEdytor.svelte')),
					server.ssrLoadModule(resolvePath('../../lib/core-entry.ts'))
				]);
			return {
				server,
				render,
				Edytor,
				CollaborativeEdytor,
				richTextPlugin: coreEntry.richTextPlugin,
				tablePlugin: coreEntry.tablePlugin,
				columnsPlugin: coreEntry.columnsPlugin
			};
		})();
	}
	return ssrRuntimePromise;
};

afterAll(async () => {
	if (cachedJsdom) {
		cachedJsdom.window.close();
		cachedJsdom = null;
	}
	if (ssrRuntimePromise) {
		const rt = await ssrRuntimePromise;
		ssrRuntimePromise = null;
		await rt.server.close();
	}
});

type SvelteSsrHistory = {
	heading: string;
	boldWord: string;
	linkLabel: string;
	cellText: string;
	leftCol: string;
	rightCol: string;
	room: string;
};

const svelteSsrHistoryArb: fc.Arbitrary<SvelteSsrHistory> = fc.record({
	heading: safeWordArb,
	boldWord: safeWordArb,
	linkLabel: safeWordArb,
	cellText: safeWordArb,
	leftCol: safeWordArb,
	rightCol: safeWordArb,
	room: safeWordArb
});

const buildSvelteSsrDoc = (h: SvelteSsrHistory): JsonDoc => ({
	children: [
		{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: h.heading }] },
		{
			id: 'p1',
			type: 'paragraph',
			runs: [
				{ text: h.boldWord, marks: { bold: true } },
				{ text: ' ' },
				{ text: h.linkLabel, marks: { link: 'https://edytor.dev' } },
				{ text: ' ' },
				{ text: 'safe', marks: { link: 'javascript:alert(1)' } }
			]
		},
		{
			id: 't1',
			type: 'table',
			data: { columns: [{ id: 'c1' }] },
			children: [
				{
					id: 'r1',
					type: 'tableRow',
					children: [
						{ id: 'cell1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: h.cellText }] }
					]
				}
			]
		},
		{
			id: 'cols1',
			type: 'columns',
			data: { count: 2 },
			children: [
				{
					id: 'col1',
					type: 'column',
					children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: h.leftCol }] }]
				},
				{
					id: 'col2',
					type: 'column',
					children: [{ id: 'cp2', type: 'paragraph', runs: [{ text: h.rightCol }] }]
				}
			]
		}
	]
});

type SvelteSsrObs = {
	defaultHasHost: boolean;
	defaultBlockCount: number;
	defaultHasHeading: boolean;
	defaultHasBold: boolean;
	defaultHasSafeLink: boolean;
	defaultHasTable: boolean;
	defaultHasColumns: boolean;
	defaultHasJsHref: boolean;
	optOutHasHost: boolean;
	optOutBlockCount: number;
	collabHasHost: boolean;
	collabBlockCount: number;
	collabHasHeading: boolean;
	collabIntervals: number;
	collabWebSockets: number;
};

const countMatches = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

oracleProperty({
	id: 'svelte-ssr-default-and-opt-out',
	owns: [
		'src/lib/svelte/Edytor.svelte',
		'src/lib/svelte/EdytorView.svelte',
		'src/lib/svelte/CollaborativeEdytor.svelte',
		'src/lib/svelte/SsrNodes.svelte'
	],
	law: {
		statement:
			'For every rich JsonDoc rendered via svelte/server, <Edytor> emits full semantic SSR HTML by default, <Edytor ssr={false}> emits zero data-edytor-block markup, and <CollaborativeEdytor> renders initial with zero setInterval timers and zero WebSockets.',
		authority: 'src/lib/svelte/Edytor.svelte and CollaborativeEdytor.svelte SSR contract',
		limits:
			'Tests server rendering output and zero timer/WebSocket side effects via svelte/server; browser hydration and CLS are checked by tests/editor-dom/ssr-hydration.spec.ts.'
	},
	histories: {
		arbitrary: svelteSsrHistoryArb,
		runs: 15,
		fixedSeeds: [9603],
		bases: 2,
		states: ['default-rich-ssr', 'collab-zero-side-effects'],
		constructed: [
			{
				name: 'default-rich-ssr',
				enters: ['default-rich-ssr'],
				build: (base): SvelteSsrHistory => ({
					...base,
					heading: 'HeadingSSR',
					boldWord: 'StrongWord',
					linkLabel: 'DocsLink',
					cellText: 'TableCell',
					leftCol: 'LeftPane',
					rightCol: 'RightPane',
					room: 'ssrRoom'
				})
			},
			{
				name: 'collab-zero-side-effects',
				enters: ['collab-zero-side-effects'],
				build: (base): SvelteSsrHistory => ({
					...base,
					heading: 'CollabDoc',
					boldWord: 'BoldSync',
					linkLabel: 'EdytorSite',
					cellText: 'GridVal',
					leftCol: 'ColA',
					rightCol: 'ColB',
					room: 'ssrTest'
				})
			}
		]
	},
	reached: (h) => {
		const s = new Set<string>();
		if (h.heading.length > 0 && h.boldWord.length > 0) s.add('default-rich-ssr');
		if (h.room.length > 0) s.add('collab-zero-side-effects');
		return s;
	},
	model: (): SvelteSsrObs => ({
		defaultHasHost: true,
		defaultBlockCount: 10,
		defaultHasHeading: true,
		defaultHasBold: true,
		defaultHasSafeLink: true,
		defaultHasTable: true,
		defaultHasColumns: true,
		defaultHasJsHref: false,
		optOutHasHost: true,
		optOutBlockCount: 0,
		collabHasHost: true,
		collabBlockCount: 10,
		collabHasHeading: true,
		collabIntervals: 0,
		collabWebSockets: 0
	}),
	driver: async (h, observe) => {
		const rt = await loadSvelteSsrRuntime();
		const doc = buildSvelteSsrDoc(h);
		const plugins = [rt.richTextPlugin(), rt.tablePlugin(), rt.columnsPlugin()];

		const defOut = rt.render(rt.Edytor, { props: { initial: doc, plugins } }).body;
		const optOut = rt.render(rt.Edytor, { props: { initial: doc, plugins, ssr: false } }).body;

		let collabIntervals = 0;
		let collabWebSockets = 0;
		const origSetInterval = globalThis.setInterval;
		const origWebSocket = globalThis.WebSocket;
		const g = globalThis as Record<string, unknown>;
		g.setInterval = (...args: Parameters<typeof setInterval>) => {
			collabIntervals++;
			return origSetInterval(...args);
		};
		g.WebSocket = class CountingWebSocket {
			constructor() {
				collabWebSockets++;
			}
		};
		let collabOut: string;
		try {
			collabOut = rt.render(rt.CollaborativeEdytor, {
				props: {
					room: h.room,
					url: 'wss://example.com',
					initial: doc,
					plugins
				}
			}).body;
		} finally {
			g.setInterval = origSetInterval;
			g.WebSocket = origWebSocket;
		}

		observe('ssr', {
			defaultHasHost: defOut.includes('data-edytor'),
			defaultBlockCount: countMatches(defOut, /data-edytor-block="/g),
			defaultHasHeading: defOut.includes('<h1') && defOut.includes(h.heading),
			defaultHasBold: defOut.includes('<strong') && defOut.includes(h.boldWord),
			defaultHasSafeLink:
				defOut.includes('<a ') &&
				defOut.includes('href="https://edytor.dev"') &&
				defOut.includes(h.linkLabel),
			defaultHasTable: defOut.includes('data-edytor-type="table"') && defOut.includes(h.cellText),
			defaultHasColumns:
				defOut.includes('data-edytor-type="columns"') &&
				defOut.includes(h.leftCol) &&
				defOut.includes(h.rightCol),
			defaultHasJsHref: /href\s*=\s*["']\s*javascript:/i.test(defOut),
			optOutHasHost: optOut.includes('data-edytor'),
			optOutBlockCount: countMatches(optOut, /data-edytor-block="/g),
			collabHasHost: collabOut.includes('data-edytor'),
			collabBlockCount: countMatches(collabOut, /data-edytor-block="/g),
			collabHasHeading: collabOut.includes('<h1') && collabOut.includes(h.heading),
			collabIntervals,
			collabWebSockets
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs) return violation('ssr', 'missing ssr observation', 'svelte-ssr-default-and-opt-out');
		const actual = obs.value as SvelteSsrObs;
		return (
			differs('ssr', 'svelte-ssr-default-and-opt-out', actual, expected, 'Svelte SSR output') ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-collab-interval-or-optout-leak',
			law: 'svelte-ssr-default-and-opt-out',
			history: { constructed: 'collab-zero-side-effects' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						collabIntervals: 1,
						optOutBlockCount: 1
					}
				}))
		}
	]
});

// ── Hardened Regression Suites (Opus Round-1: P1-5, P1-6 XSS mutants, P2) ───

const collectElements = (nodes: readonly StaticNode[] | undefined): StaticElementNode[] => {
	const out: StaticElementNode[] = [];
	const walk = (list: readonly StaticNode[] | undefined) => {
		if (!list) return;
		for (const n of list) {
			if (!isElementNode(n)) continue;
			out.push(n);
			walk(n.children);
		}
	};
	walk(nodes);
	return out;
};

const allAttrValues = (nodes: readonly StaticNode[]): string[] =>
	collectElements(nodes).flatMap((el) => (el.attrs ? Object.values(el.attrs) : []));

const findBlockNode = (nodes: readonly StaticNode[], id: string): StaticElementNode | undefined =>
	collectElements(nodes).find((el) => el.attrs?.['data-edytor-block'] === id);

const MALICIOUS_URLS = [
	'javascript:alert(1)',
	'vbscript:msgbox(1)',
	'data:text/html,<script>alert(1)</script>'
] as const;

const MALICIOUS_COLORS = [
	'red;background-image:url(javascript:alert(1))',
	'expression(alert(1))'
] as const;

const createFullSsrEditor = () =>
	createEditor({
		plugins: [
			richTextPlugin(),
			codePlugin(),
			tablePlugin(),
			columnsPlugin(),
			mediaPlugin(),
			equationPlugin(),
			tocPlugin(),
			mentionPlugin({ search: () => [] }),
			pageLinkPlugin({ search: () => [] })
		]
	});

describe('P1-6: SSR XSS sanitizer mutants (reject malicious AND preserve safe)', () => {
	const runBothModes = (doc: JsonDoc): StaticNode[][] => {
		const editor = createFullSsrEditor();
		try {
			return [staticTree(doc), staticTree(doc, editor)];
		} finally {
			editor.destroy();
		}
	};

	const assertNoMaliciousAttrs = (tree: readonly StaticNode[]) => {
		const audit = auditStaticTreeSecurity(tree, []);
		expect(audit.forbiddenTags).toEqual([]);
		expect(audit.forbiddenAttrs).toEqual([]);
		expect(audit.unsafeUrls).toEqual([]);
		for (const v of allAttrValues(tree)) {
			expect(v).not.toMatch(/javascript:|vbscript:|data:text\/html|expression\s*\(/i);
		}
	};

	test('1. bookmark block strips malicious url/icon/cover and preserves safe https url', () => {
		const doc: JsonDoc = {
			children: [
				...MALICIOUS_URLS.map((bad, i) => ({
					id: `bm-bad-${i}`,
					type: 'bookmark',
					data: { url: bad, icon: bad, cover: bad, title: `Bad ${i}` }
				})),
				{
					id: 'bm-safe',
					type: 'bookmark',
					data: {
						url: 'https://edytor.dev/bookmark',
						icon: 'javascript:alert(1)',
						cover: 'vbscript:msgbox(1)',
						title: 'Edytor Guide',
						description: 'Safe bookmark'
					}
				}
			]
		};

		for (const tree of runBothModes(doc)) {
			assertNoMaliciousAttrs(tree);
			for (let i = 0; i < MALICIOUS_URLS.length; i++) {
				const badBlock = findBlockNode(tree, `bm-bad-${i}`);
				expect(badBlock).toBeDefined();
				expect(collectElements(badBlock!.children).filter((e) => e.tag === 'a')).toEqual([]);
			}
			const safeBlock = findBlockNode(tree, 'bm-safe');
			const safeLinks = collectElements(safeBlock?.children).filter((e) => e.tag === 'a');
			expect(safeLinks).toHaveLength(1);
			expect(safeLinks[0]!.attrs?.href).toBe('https://edytor.dev/bookmark');
			expect(safeLinks[0]!.attrs?.class).toBe('v9-bookmark-link');
		}
	});

	test('2. embed block strips malicious url/src and preserves safe fallback https url/src', () => {
		const doc: JsonDoc = {
			children: [
				...MALICIOUS_URLS.flatMap((bad, i) => [
					{ id: `emb-bad-url-${i}`, type: 'embed', data: { url: bad } },
					{ id: `emb-bad-src-${i}`, type: 'embed', data: { src: bad } }
				]),
				{ id: 'emb-safe-url', type: 'embed', data: { url: 'https://example.com/safe-embed' } },
				{ id: 'emb-safe-src', type: 'embed', data: { src: 'https://example.com/safe-src' } }
			]
		};

		for (const tree of runBothModes(doc)) {
			assertNoMaliciousAttrs(tree);
			for (let i = 0; i < MALICIOUS_URLS.length; i++) {
				for (const id of [`emb-bad-url-${i}`, `emb-bad-src-${i}`]) {
					const blk = findBlockNode(tree, id);
					expect(blk).toBeDefined();
					expect(collectElements(blk!.children).filter((e) => e.tag === 'a')).toEqual([]);
					expect(collectElements(blk!.children).filter((e) => e.tag === 'iframe')).toEqual([]);
				}
			}
			const safeUrlLinks = collectElements(findBlockNode(tree, 'emb-safe-url')?.children).filter(
				(e) => e.tag === 'a'
			);
			expect(safeUrlLinks).toHaveLength(1);
			expect(safeUrlLinks[0]!.attrs?.href).toBe('https://example.com/safe-embed');

			const safeSrcLinks = collectElements(findBlockNode(tree, 'emb-safe-src')?.children).filter(
				(e) => e.tag === 'a'
			);
			expect(safeSrcLinks).toHaveLength(1);
			expect(safeSrcLinks[0]!.attrs?.href).toBe('https://example.com/safe-src');
		}
	});

	test('3. file block strips malicious src and preserves safe https src', () => {
		const doc: JsonDoc = {
			children: [
				...MALICIOUS_URLS.map((bad, i) => ({
					id: `file-bad-${i}`,
					type: 'file',
					data: { src: bad, name: `bad-${i}.pdf` }
				})),
				{
					id: 'file-safe',
					type: 'file',
					data: { src: 'https://edytor.dev/report.pdf', name: 'report.pdf' }
				}
			]
		};

		for (const tree of runBothModes(doc)) {
			assertNoMaliciousAttrs(tree);
			for (let i = 0; i < MALICIOUS_URLS.length; i++) {
				const blk = findBlockNode(tree, `file-bad-${i}`);
				expect(blk).toBeDefined();
				expect(collectElements(blk!.children).filter((e) => e.tag === 'a')).toEqual([]);
			}
			const safeLinks = collectElements(findBlockNode(tree, 'file-safe')?.children).filter(
				(e) => e.tag === 'a'
			);
			expect(safeLinks).toHaveLength(1);
			expect(safeLinks[0]!.attrs?.href).toBe('https://edytor.dev/report.pdf');
			expect(safeLinks[0]!.attrs?.class).toBe('v9-file-link');
		}
	});

	test('4. video and audio blocks strip malicious src and preserve safe https src', () => {
		const doc: JsonDoc = {
			children: [
				...MALICIOUS_URLS.flatMap((bad, i) => [
					{ id: `vid-bad-${i}`, type: 'video', data: { src: bad } },
					{ id: `aud-bad-${i}`, type: 'audio', data: { src: bad } }
				]),
				{ id: 'vid-safe', type: 'video', data: { src: 'https://edytor.dev/demo.mp4' } },
				{ id: 'aud-safe', type: 'audio', data: { src: 'https://edytor.dev/clip.mp3' } }
			]
		};

		for (const tree of runBothModes(doc)) {
			assertNoMaliciousAttrs(tree);
			for (let i = 0; i < MALICIOUS_URLS.length; i++) {
				expect(
					collectElements(findBlockNode(tree, `vid-bad-${i}`)?.children).filter(
						(e) => e.tag === 'video'
					)
				).toEqual([]);
				expect(
					collectElements(findBlockNode(tree, `aud-bad-${i}`)?.children).filter(
						(e) => e.tag === 'audio'
					)
				).toEqual([]);
			}
			const safeVids = collectElements(findBlockNode(tree, 'vid-safe')?.children).filter(
				(e) => e.tag === 'video'
			);
			expect(safeVids).toHaveLength(1);
			expect(safeVids[0]!.attrs?.src).toBe('https://edytor.dev/demo.mp4');

			const safeAuds = collectElements(findBlockNode(tree, 'aud-safe')?.children).filter(
				(e) => e.tag === 'audio'
			);
			expect(safeAuds).toHaveLength(1);
			expect(safeAuds[0]!.attrs?.src).toBe('https://edytor.dev/clip.mp3');
		}
	});

	test('5. page block and pageLink atom strip malicious href/url and preserve safe href', () => {
		const doc: JsonDoc = {
			children: [
				...MALICIOUS_URLS.map((bad, i) => ({
					id: `page-bad-${i}`,
					type: 'page',
					data: { title: `Bad Page ${i}`, href: bad, url: bad }
				})),
				{
					id: 'page-safe',
					type: 'page',
					data: { title: 'Subpage', icon: '📘', href: 'https://edytor.dev/subpage' }
				},
				{
					id: 'pl-bad',
					type: 'paragraph',
					runs: MALICIOUS_URLS.map((bad, i) => ({
						atom: true as const,
						id: `pl-bad-a-${i}`,
						type: 'pageLink',
						data: { id: `pg-${i}`, title: `Unsafe ${i}`, href: bad, url: bad }
					}))
				},
				{
					id: 'pl-safe',
					type: 'paragraph',
					runs: [
						{
							atom: true as const,
							id: 'pl-safe-a',
							type: 'pageLink',
							data: { id: 'pg-ok', title: 'Safe Page', href: 'https://edytor.dev/pages/ok' }
						}
					]
				}
			]
		};

		for (const tree of runBothModes(doc)) {
			assertNoMaliciousAttrs(tree);
			for (let i = 0; i < MALICIOUS_URLS.length; i++) {
				const pgBad = findBlockNode(tree, `page-bad-${i}`);
				expect(pgBad).toBeDefined();
				expect(
					collectElements(pgBad!.children).filter((e) => e.attrs?.href || e.attrs?.src)
				).toEqual([]);
			}
			const pgSafeBtns = collectElements(findBlockNode(tree, 'page-safe')?.children).filter(
				(e) => e.tag === 'button' && e.attrs?.class === 'v9-page-btn'
			);
			expect(pgSafeBtns).toHaveLength(1);

			const badPlLinks = collectElements(findBlockNode(tree, 'pl-bad')?.children).filter(
				(e) => e.tag === 'a'
			);
			expect(badPlLinks).toEqual([]);

			const safePlLinks = collectElements(findBlockNode(tree, 'pl-safe')?.children).filter(
				(e) => e.tag === 'a'
			);
			expect(safePlLinks).toHaveLength(1);
			expect(safePlLinks[0]!.attrs?.href).toBe('https://edytor.dev/pages/ok');
		}
	});

	test('6. highlight mark strips malicious CSS colors and preserves safe CSS color', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 'hl-bad',
					type: 'paragraph',
					runs: MALICIOUS_COLORS.map((bad, i) => ({
						text: `bad-${i}`,
						marks: { highlight: bad }
					}))
				},
				{
					id: 'hl-safe',
					type: 'paragraph',
					runs: [{ text: 'highlighted', marks: { highlight: '#fef08a' } }]
				}
			]
		};

		for (const tree of runBothModes(doc)) {
			assertNoMaliciousAttrs(tree);
			const badMarks = collectElements(findBlockNode(tree, 'hl-bad')?.children).filter(
				(e) => e.tag === 'mark'
			);
			expect(badMarks).toHaveLength(MALICIOUS_COLORS.length);
			for (const m of badMarks) {
				expect(m.attrs?.style).toBeUndefined();
			}

			const safeMarks = collectElements(findBlockNode(tree, 'hl-safe')?.children).filter(
				(e) => e.tag === 'mark'
			);
			expect(safeMarks).toHaveLength(1);
			expect(safeMarks[0]!.attrs?.style).toMatch(/^background:\s*#fef08a$/i);
		}
	});
});

describe('P1-5: SSR parity for embed, toggle, equation, toc, and renderSpecialVoid def.class', () => {
	test('YouTube embed renders .v9-embed-frame with aspect-ratio:16 / 9, class v9-embed, and 0 iframes', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 'yt1',
					type: 'embed',
					data: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }
				}
			]
		};
		const editor = createFullSsrEditor();
		try {
			for (const tree of [staticTree(doc), staticTree(doc, editor)]) {
				const blk = findBlockNode(tree, 'yt1');
				expect(blk).toBeDefined();
				const els = collectElements(blk!.children);
				expect(els.filter((e) => e.tag === 'iframe')).toEqual([]);
				const content = findDirectStaticContent(blk!.children);
				expect(content?.attrs?.class).toBe('v9-embed');
				const frame = els.find((e) => e.attrs?.class === 'v9-embed-frame');
				expect(frame).toBeDefined();
				expect(frame!.attrs?.style).toContain('aspect-ratio:16 / 9');
			}
		} finally {
			editor.destroy();
		}
	});

	test('closed toggle emits hidden="true" in staticTree and hidden attribute in Svelte render(); empty open toggle emits [data-edytor-empty-body]', async () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 'tg-closed',
					type: 'toggle',
					data: { open: false },
					runs: [{ text: 'Closed summary' }],
					children: [{ id: 'tg-child', type: 'paragraph', runs: [{ text: 'Hidden body' }] }]
				},
				{
					id: 'tg-open-empty',
					type: 'toggle',
					data: { open: true },
					runs: [{ text: 'Open empty summary' }]
				}
			]
		};

		const editor = createFullSsrEditor();
		try {
			for (const tree of [staticTree(doc), staticTree(doc, editor)]) {
				const closed = findBlockNode(tree, 'tg-closed');
				const closedKids = findDirectStaticChildren(closed?.children);
				expect(closedKids).not.toBeNull();
				expect(closedKids!.attrs?.hidden).toBe('true');

				const openEmpty = findBlockNode(tree, 'tg-open-empty');
				const emptyBody = collectElements(openEmpty?.children).find(
					(e) => e.attrs && 'data-edytor-empty-body' in e.attrs
				);
				expect(emptyBody).toBeDefined();
			}
		} finally {
			editor.destroy();
		}

		// Verify Svelte server render() outputs the HTML hidden attribute on the closed toggle's children
		const rt = await loadSvelteSsrRuntime();
		const svelteHtml = rt.render(rt.Edytor, {
			props: { initial: doc, plugins: [rt.richTextPlugin()] }
		}).body;
		expect(svelteHtml).toMatch(/<div[^>]*data-edytor-children[^>]*\bhidden\b/);
		expect(svelteHtml).toContain('data-edytor-empty-body');
	});

	test('equation preserves class="v9-equation", katex-display for non-empty tex, and placeholder for empty tex', () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'eq-full', type: 'equation', data: { tex: 'E = mc^2' } },
				{ id: 'eq-empty', type: 'equation', data: { tex: '' } }
			]
		};
		const editor = createFullSsrEditor();
		try {
			for (const tree of [staticTree(doc), staticTree(doc, editor)]) {
				const full = findBlockNode(tree, 'eq-full');
				const fullContent = findDirectStaticContent(full?.children);
				expect(fullContent?.attrs?.class).toBe('v9-equation');
				const katexDisplay = collectElements(full?.children).find(
					(e) => e.attrs?.class === 'katex-display'
				);
				expect(katexDisplay).toBeDefined();

				const empty = findBlockNode(tree, 'eq-empty');
				const emptyContent = findDirectStaticContent(empty?.children);
				expect(emptyContent?.attrs?.class).toBe('v9-equation');
				const ph = collectElements(empty?.children).find(
					(e) => e.attrs && 'data-edytor-equation-placeholder' in e.attrs
				);
				expect(ph).toBeDefined();
			}
		} finally {
			editor.destroy();
		}
	});

	test('toc renders <nav data-edytor-toc> listing all document headings in order', () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'toc1', type: 'toc' },
				{ id: 'h-intro', type: 'heading', data: { level: 1 }, runs: [{ text: 'Introduction' }] },
				{ id: 'h-details', type: 'heading', data: { level: 2 }, runs: [{ text: 'Details' }] }
			]
		};
		const editor = createFullSsrEditor();
		try {
			for (const tree of [staticTree(doc), staticTree(doc, editor)]) {
				const toc = findBlockNode(tree, 'toc1');
				const nav = collectElements(toc?.children).find(
					(e) => e.tag === 'nav' && e.attrs && 'data-edytor-toc' in e.attrs
				);
				expect(nav).toBeDefined();
				const links = collectElements(nav!.children).filter(
					(e) => e.tag === 'a' && e.attrs && 'data-edytor-toc-link' in e.attrs
				);
				expect(links.map((a) => a.attrs!['data-edytor-toc-link'])).toEqual([
					'h-intro',
					'h-details'
				]);
				expect(links.map((a) => a.children?.[0])).toEqual(['Introduction', 'Details']);
			}
		} finally {
			editor.destroy();
		}
	});

	test('renderSpecialVoid preserves def.class across plugin void blocks and custom overrides', () => {
		const doc: JsonDoc = {
			children: [
				{ id: 'v1', type: 'video', data: { src: 'https://edytor.dev/a.mp4' } },
				{ id: 'a1', type: 'audio', data: { src: 'https://edytor.dev/a.mp3' } },
				{ id: 'f1', type: 'file', data: { src: 'https://edytor.dev/a.pdf', name: 'a.pdf' } },
				{ id: 'b1', type: 'bookmark', data: { url: 'https://edytor.dev' } },
				{
					id: 'e1',
					type: 'embed',
					data: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }
				},
				{ id: 'pg1', type: 'page', data: { title: 'Sub' } },
				{ id: 'eq1', type: 'equation', data: { tex: 'x^2' } }
			]
		};

		const expectedClasses: ReadonlyArray<readonly [string, string]> = [
			['v1', 'v9-video'],
			['a1', 'v9-audio'],
			['f1', 'v9-file'],
			['b1', 'v9-bookmark'],
			['e1', 'v9-embed'],
			['pg1', 'v9-page'],
			['eq1', 'v9-equation']
		];

		const editor = createFullSsrEditor();
		try {
			for (const tree of [staticTree(doc), staticTree(doc, editor)]) {
				for (const [id, cls] of expectedClasses) {
					const content = findDirectStaticContent(findBlockNode(tree, id)?.children);
					expect(content?.attrs?.class, `block ${id}`).toBe(cls);
				}
			}
		} finally {
			editor.destroy();
		}

		// Custom def.class override is also preserved by voidSlot
		const customTree = staticTree(
			{ children: [{ id: 'v-custom', type: 'video', data: { src: 'https://edytor.dev/a.mp4' } }] },
			{ blocks: { video: { tag: 'figure', class: 'custom-video-cls', role: { void: true } } } }
		);
		expect(
			findDirectStaticContent(findBlockNode(customTree, 'v-custom')?.children)?.attrs?.class
		).toBe('custom-video-cls');
	});
});

describe('P2: malformed data resilience, depth cap, and <pre> leading newline wrapping', () => {
	test('staticTree never throws on null/primitive runs & children, { toString: 1 } fields, or 3,000 nested blocks', () => {
		const hostileObj = { toString: 1 } as unknown as string;
		const malformedDoc = {
			children: [
				null,
				undefined,
				42,
				'primitive-block',
				{
					id: 'm-runs',
					type: 'paragraph',
					runs: [
						null,
						undefined,
						123,
						'str-run',
						{ text: 'ok' },
						{ atom: true, id: 'a1', type: 'mention', data: { label: hostileObj, id: hostileObj } },
						{
							atom: true,
							id: 'a2',
							type: 'pageLink',
							data: { title: hostileObj, label: hostileObj, href: hostileObj, icon: hostileObj }
						},
						{ atom: true, id: 'a3', type: 'customAtom', data: { label: hostileObj } }
					],
					children: [null, 'bad-child', 99]
				},
				{
					id: 'm-img',
					type: 'image',
					data: { src: hostileObj, alt: hostileObj, caption: hostileObj, width: hostileObj }
				},
				{ id: 'm-vid', type: 'video', data: { src: hostileObj, caption: hostileObj } },
				{ id: 'm-file', type: 'file', data: { src: hostileObj, name: hostileObj } },
				{ id: 'm-emb', type: 'embed', data: { url: hostileObj, src: hostileObj } },
				{
					id: 'm-bm',
					type: 'bookmark',
					data: { url: hostileObj, title: hostileObj, description: hostileObj }
				},
				{ id: 'm-pg', type: 'page', data: { title: hostileObj, icon: hostileObj } },
				{ id: 'm-eq', type: 'equation', data: { tex: hostileObj, expression: hostileObj } },
				{ id: 'm-toc', type: 'toc' }
			]
		} as unknown as JsonDoc;

		let out!: StaticNode[];
		expect(() => {
			out = staticTree(malformedDoc);
		}).not.toThrow();
		expect(out.length).toBeGreaterThan(0);

		// 3,000 nested blocks: must complete without stack overflow and cap depth <= 64
		let deep: BlockSpec = { id: 'leaf', type: 'paragraph', runs: [{ text: 'bottom' }] };
		for (let i = 2999; i >= 0; i--) {
			deep = { id: `d-${i}`, type: 'paragraph', runs: [{ text: `L${i}` }], children: [deep] };
		}
		let deepTree!: StaticNode[];
		expect(() => {
			deepTree = staticTree({ children: [deep] });
		}).not.toThrow();

		const maxBlockDepth = (nodes: readonly StaticNode[] | undefined, depth = 0): number => {
			if (!nodes) return depth;
			let best = depth;
			for (const n of nodes) {
				if (!isElementNode(n)) continue;
				const next = n.attrs && 'data-edytor-block' in n.attrs ? depth + 1 : depth;
				const childDepth = maxBlockDepth(n.children, next);
				if (childDepth > best) best = childDepth;
			}
			return best;
		};
		const observedDepth = maxBlockDepth(deepTree);
		expect(observedDepth).toBeGreaterThan(0);
		expect(observedDepth).toBeLessThanOrEqual(64);
	});

	test('code block starting with \\n followed by a marked run wraps the leading \\n text node in <span> inside <pre>', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 'code-nl',
					type: 'code',
					data: { language: 'ts' },
					runs: [{ text: '\nconst ' }, { text: 'value', marks: { bold: true } }, { text: ' = 1;' }]
				}
			]
		};

		const tree = staticTree(doc);
		const pre = findDirectStaticContent(findBlockNode(tree, 'code-nl')?.children);
		expect(pre?.tag).toBe('pre');
		expect(pre?.children?.length).toBeGreaterThanOrEqual(2);
		const first = pre!.children![0]!;
		expect(isElementNode(first)).toBe(true);
		expect((first as StaticElementNode).tag).toBe('span');
		expect((first as StaticElementNode).children).toEqual(['\nconst ']);
	});

	test('table SSR emits column widths matching live tablePlugin when columns have explicit widths or fullWidth is false, and omits them for full-width tables', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 'tbl-sized',
					type: 'table',
					data: {
						columns: [{ id: 'c1', width: 190 }, { id: 'c2', width: 110 }, { id: 'c3' }]
					},
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A' }] },
								{ id: 'b1', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B' }] },
								{ id: 'c1c', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'C' }] }
							]
						}
					]
				},
				{
					id: 'tbl-auto',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }], fullWidth: false },
					children: [
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{ id: 'a2', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A' }] },
								{ id: 'b2', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B' }] }
							]
						}
					]
				},
				{
					id: 'tbl-full',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'r3',
							type: 'tableRow',
							children: [
								{ id: 'a3', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'A' }] },
								{ id: 'b3', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'B' }] }
							]
						}
					]
				}
			]
		};

		const tree = staticTree(doc);
		const gridOf = (tid: string): StaticElementNode | undefined => {
			const blk = findBlockNode(tree, tid);
			const scroll = blk?.children?.[0];
			return scroll &&
				isElementNode(scroll) &&
				scroll.children?.[0] &&
				isElementNode(scroll.children[0])
				? (scroll.children[0] as StaticElementNode)
				: undefined;
		};

		// Explicit widths: 190 + 110 + default 120 = 420px on grid, no inline width on unspanned cells
		expect(gridOf('tbl-sized')?.attrs?.style).toBe(
			'width:420px;grid-template-columns:190px 110px 120px'
		);
		expect(findBlockNode(tree, 'a1')?.attrs?.style).toBeUndefined();
		expect(findBlockNode(tree, 'b1')?.attrs?.style).toBeUndefined();
		expect(findBlockNode(tree, 'c1c')?.attrs?.style).toBeUndefined();

		// fullWidth: false without explicit widths: 2 * 120 = 240px on grid
		expect(gridOf('tbl-auto')?.attrs?.style).toBe('width:240px;grid-template-columns:120px 120px');
		expect(findBlockNode(tree, 'a2')?.attrs?.style).toBeUndefined();

		// Full-width table without explicit widths: repeat(2,minmax(0,1fr)), no fixed width
		expect(gridOf('tbl-full')?.attrs?.style).toBe('grid-template-columns:repeat(2,minmax(0,1fr))');
		expect(findBlockNode(tree, 'a3')?.attrs?.style).toBeUndefined();
	});

	test('merged tables (colspan, rowspan, 2x2, overlapping, non-empty covered) achieve 100% SSR vs live LocalBackend & CrdtBackend parity', async () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 'tbl-merged',
					type: 'table',
					data: {
						columns: [{ id: 'c1', width: 150 }, { id: 'c2', width: 200 }, { id: 'c3' }],
						headerRow: true
					},
					children: [
						{
							id: 'mr0',
							type: 'tableRow',
							children: [
								{
									id: 'mc00',
									type: 'tableCell',
									data: { column: 'c1', colspan: 2, rowspan: 2 },
									runs: [{ text: 'Merged2x2' }]
								},
								{
									id: 'mc01',
									type: 'tableCell',
									data: { column: 'c2', colspan: 2 }
								},
								{
									id: 'mc02',
									type: 'tableCell',
									data: { column: 'c3', rowspan: 2 },
									runs: [{ text: 'RightTall' }]
								}
							]
						},
						{
							id: 'mr1',
							type: 'tableRow',
							children: [
								{ id: 'mc10', type: 'tableCell', data: { column: 'c1' } },
								{ id: 'mc11', type: 'tableCell', data: { column: 'c2', rowspan: 2 } },
								{ id: 'mc12', type: 'tableCell', data: { column: 'c3' } }
							]
						},
						{
							id: 'mr2',
							type: 'tableRow',
							children: [
								{
									id: 'mc20',
									type: 'tableCell',
									data: { column: 'c1', colspan: 2 },
									runs: [{ text: 'Blocked' }]
								},
								{
									id: 'mc21',
									type: 'tableCell',
									data: { column: 'c2' },
									runs: [{ text: 'NonEmptyRefusesCover' }]
								},
								{
									id: 'mc22',
									type: 'tableCell',
									data: { column: 'c3' },
									runs: [{ text: 'Corner' }]
								}
							]
						}
					]
				}
			]
		};

		const tree = staticTree(doc);
		const editor = createEditor({ initial: doc, plugins: fullPlugins() });
		let treeFromEd: StaticNode[];
		try {
			treeFromEd = staticTreeFromEditor(editor);
		} finally {
			editor.destroy();
		}

		// Grid style: 150 + 200 + 120 = 470px
		const tbl = findBlockNode(tree, 'tbl-merged');
		const scroll = tbl?.children?.[0] as StaticElementNode | undefined;
		const grid = scroll?.children?.[0] as StaticElementNode | undefined;
		expect(grid?.attrs?.['data-edytor-table-grid']).toBe('');
		expect(grid?.attrs?.style).toBe('width:470px;grid-template-columns:150px 200px 120px');

		// 2x2 anchor cell
		const mc00 = findBlockNode(tree, 'mc00')!.attrs!;
		expect(mc00['data-edytor-table-colspan']).toBe('2');
		expect(mc00['data-edytor-table-rowspan']).toBe('2');
		expect(mc00.style).toBe('grid-column:1/span 2;grid-row:1/span 2');
		expect(mc00['data-edytor-table-covered']).toBeUndefined();

		// Vertical span anchor cell
		const mc02 = findBlockNode(tree, 'mc02')!.attrs!;
		expect(mc02['data-edytor-table-colspan']).toBeUndefined();
		expect(mc02['data-edytor-table-rowspan']).toBe('2');
		expect(mc02.style).toBe('grid-column:3/span 1;grid-row:1/span 2');

		// Covered cells (including overlapping spans on mc01 and mc11)
		for (const covId of ['mc01', 'mc10', 'mc11', 'mc12']) {
			const attrs = findBlockNode(tree, covId)!.attrs!;
			expect(attrs['data-edytor-table-covered'], covId).toBe('true');
			expect(attrs['aria-hidden'], covId).toBe('true');
			expect(attrs.contenteditable, covId).toBe('false');
			expect(attrs['data-edytor-table-colspan'], covId).toBeUndefined();
			expect(attrs['data-edytor-table-rowspan'], covId).toBeUndefined();
			expect(attrs.style, covId).toBeUndefined();
		}

		// Non-empty neighbor refuses to be covered: mc20 colspan clamped to 1, mc21 stays visible
		const mc20 = findBlockNode(tree, 'mc20')!.attrs!;
		expect(mc20['data-edytor-table-colspan']).toBeUndefined();
		expect(mc20.style).toBe('grid-column:1/span 1;grid-row:3/span 1');
		const mc21 = findBlockNode(tree, 'mc21')!.attrs!;
		expect(mc21['data-edytor-table-covered']).toBeUndefined();
		expect(mc21['aria-hidden']).toBeUndefined();
		expect(mc21.contenteditable).toBeUndefined();
		expect(mc21.style).toBe('grid-column:2/span 1;grid-row:3/span 1');

		// 100% parity across staticTree, staticTreeFromEditor, live LocalBackend, and live CrdtBackend
		const expected = expectedBlockSummaries(doc);
		const staticSum = summarizeStaticTree(tree);
		const fromEdSum = summarizeStaticTree(treeFromEd);
		const localSum = await renderWithCreateRenderer(doc, false);
		const crdtSum = await renderWithCreateRenderer(doc, true);
		expect(staticSum).toEqual(expected);
		expect(fromEdSum).toEqual(expected);
		expect(localSum).toEqual(expected);
		expect(crdtSum).toEqual(expected);
	});
});
