/**
 * This oracle owns `edytor/migrate`'s idempotent, Worker-safe v8 → v9
 * migration promises across `migrateV8Json`, `needsV8JsonMigration`,
 * `migrateV8Backend`, `needsV8BackendMigration`, and `migrateV8Doc`. It owns
 * `src/lib/crdt/v9/migrate.ts#migrateV8Json`,
 * `src/lib/crdt/v9/migrate.ts#needsV8JsonMigration`,
 * `src/lib/crdt/v9/migrate.ts#migrateV8Backend`,
 * `src/lib/crdt/v9/migrate.ts#needsV8BackendMigration`, and
 * `src/lib/crdt/v9/migrate.ts#migrateV8Doc`.
 *
 * ```ts
 * const { doc, report } = migrateV8Json(v8Doc, opts)
 * // → needsV8JsonMigration(v8Doc, opts) === report.changed
 * // → migrateV8Json(doc, opts) returns identical doc with changed: false and zero counters
 * // → preserves all visible text and extra unnamed table cells without data loss
 *
 * migrateV8Backend(local, opts); migrateV8Doc(ydoc, opts)
 * // → canonical JsonDoc and V8MigrateReport match migrateV8Json(v8Doc, opts)
 * // → needsV8BackendMigration(backend, opts) === report.changed
 * ```
 *
 * The easy mistake in a dual-path migrator (pure JSON transformer vs live
 * backend/CRDT operation planner) is letting the two implementations drift on
 * ragged tables, width arrays, or report counters. A table row carrying an
 * unnamed cell beyond the declared `data.columns` list keeps that cell on
 * `migrateV8Backend` while a fixed-length `colOrder.map(...)` in
 * `migrateV8Json` silently drops user content.
 *
 * Three moving parts govern the contract: the **schema normalizer** (block
 * types, heading levels, equations, marks, columns, and code flattening), the
 * **table normalizer** (preserving canonical `number[]` or `{ id, width? }[]`
 * tables untouched, and normalizing ragged/out-of-order/invalid object or
 * cell-column tables into canonical `{ id, width? }[]` + rectangular rows with
 * `cell.data.column`), and the **image policy** (`mapImageSrc` overriding
 * `clearUnsafeSvgImages`).
 *
 * Laws:
 * - For every v8 or mixed `JsonDoc`, `migrateV8Json` does not mutate its
 *   input, agrees with `needsV8JsonMigration`, preserves all visible text, and
 *   is strictly idempotent on a second pass (`README.md`, "9.0";
 *   `src/lib/crdt/v9/migrate.ts`, `migrateV8Json`).
 * - For every v8 or mixed document loaded into `createLocalBackend` and
 *   `createCrdtBackend`, `migrateV8Json`, `migrateV8Backend`, and
 *   `migrateV8Doc` converge to the exact same canonical `JsonDoc` (modulo
 *   minted placeholder cell ids), report identical `V8MigrateReport` counters,
 *   agree with `needsV8BackendMigration`, keep table width arrays aligned with
 *   row cell counts, and are idempotent on a second pass.
 * - For every image source and option combination (`clearUnsafeSvgImages` and
 *   `mapImageSrc`), `migrateV8Json` and `migrateV8Backend` apply `mapImageSrc`
 *   with priority over `clearUnsafeSvgImages`, clear `data:image/svg+xml` by
 *   default, and report `imagesCleared` accurately.
 * - For every legacy v8 `JSONDoc` using `content` arrays and `kind: 'inline'`
 *   items, `migrateV8Json` converts them into canonical v9 `runs` with zero
 *   lost text and strict second-pass idempotency.
 *
 * The oracle uses pure, independent text-preservation, table-alignment, and
 * cross-path differential checks without importing migration internals.
 *
 * Limits: Cross-path checks compare trees modulo randomly minted ids on newly
 * inserted empty padding `tableCell`s. Live v8 `EdytorDocument` role
 * projection (`hasV8RoleProjection`) is exercised separately in the v8/v9
 * interop suite.
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { createLocalBackend } from '../../lib/core/local.js';
import type { BlockSpec, ContentRun, JsonDoc, Marks, TextRun } from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import {
	migrateV8Backend,
	migrateV8Doc,
	migrateV8Json,
	needsV8BackendMigration,
	needsV8JsonMigration,
	type V8MigrateOptions,
	type V8MigrateReport
} from '../../lib/crdt/v9/migrate.js';
import type { JSONDoc } from '../../lib/utils/json.js';

// ── Independent helpers (zero migration internals) ──────────────────────────

const ZERO_REPORT: V8MigrateReport = {
	changed: false,
	blocksConverted: 0,
	codeBlocksFlattened: 0,
	tablesNormalized: 0,
	equationsNormalized: 0,
	marksNormalized: 0,
	imagesCleared: 0,
	suggestionsMigrated: 0
};

const canonicalStripIds = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(canonicalStripIds);
	if (v && typeof v === 'object') {
		const rec = v as Record<string, unknown>;
		const isBlockOrAtom = typeof rec.type === 'string';
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(rec).sort()) {
			if (k === 'id' && isBlockOrAtom) continue;
			const val = rec[k];
			if (val !== undefined) out[k] = canonicalStripIds(val);
		}
		return out;
	}
	return v;
};

const extractAllText = (doc: JsonDoc): string[] => {
	const out: string[] = [];
	const walk = (blocks: readonly BlockSpec[]) => {
		for (const b of blocks) {
			let t = '';
			for (const r of b.runs ?? []) {
				if (!('atom' in r)) t += r.text;
			}
			if (t) out.push(t);
			if (b.children?.length) walk(b.children);
		}
	};
	walk(doc.children);
	return out;
};

const LEGACY_BLOCK_TYPES = new Set([
	'bulleted-list-item',
	'numbered-list-item',
	'todo-item',
	'toggle-heading',
	'codeLine'
]);

const findLegacyResidue = (doc: JsonDoc): string[] => {
	const issues: string[] = [];
	const walk = (blocks: readonly BlockSpec[]) => {
		for (const b of blocks) {
			if (LEGACY_BLOCK_TYPES.has(b.type)) issues.push(`legacy block type ${b.type}`);
			if (b.type === 'heading' && typeof b.data?.level === 'string') {
				issues.push(`legacy heading level ${b.data.level}`);
			}
			if (b.type === 'equation' && b.data && 'expression' in b.data) {
				issues.push('legacy equation expression');
			}
			if (b.type === 'columns' && b.children?.length && b.data?.count !== b.children.length) {
				issues.push(`columns count ${String(b.data?.count)} !== ${b.children.length}`);
			}
			if (b.type === 'column' && b.data && 'weight' in b.data) {
				issues.push('legacy column weight');
			}
			if (b.type === 'table') {
				const cols = b.data?.columns;
				const rows = b.children ?? [];
				const anyCellHasCol = rows.some((row) =>
					(row.children ?? []).some((cell) => cell.data && 'column' in cell.data)
				);
				if (Array.isArray(cols) && cols.some((c) => c !== null && typeof c === 'object')) {
					const ids: string[] = [];
					const seen = new Set<string>();
					for (const c of cols) {
						if (
							c === null ||
							typeof c !== 'object' ||
							Array.isArray(c) ||
							typeof (c as { id?: unknown }).id !== 'string' ||
							!(c as { id: string }).id ||
							seen.has((c as { id: string }).id)
						) {
							issues.push(`non-canonical table column object ${JSON.stringify(c)}`);
							continue;
						}
						const rec = c as Record<string, unknown>;
						if (
							'width' in rec &&
							(typeof rec.width !== 'number' || !Number.isFinite(rec.width) || rec.width < 60)
						) {
							issues.push(`non-canonical table column width ${JSON.stringify(c)}`);
						}
						seen.add(rec.id as string);
						ids.push(rec.id as string);
					}
					for (const row of rows) {
						const cells = row.children ?? [];
						if (cells.length !== ids.length) {
							issues.push(`ragged table row: ${cells.length} !== ${ids.length}`);
						}
						for (let i = 0; i < Math.min(cells.length, ids.length); i++) {
							if (cells[i]?.data?.column !== ids[i]) {
								issues.push(
									`table cell column mismatch at ${i}: ${String(cells[i]?.data?.column)} !== ${ids[i]}`
								);
							}
						}
					}
				} else {
					if (
						Array.isArray(cols) &&
						cols.some((c) => typeof c !== 'number' || !Number.isFinite(c) || c < 60)
					) {
						issues.push(`non-canonical table columns ${JSON.stringify(cols)}`);
					}
					if (anyCellHasCol) {
						issues.push('tableCell has column key without canonical object columns');
					}
				}
			}
			if (
				b.type === 'image' &&
				typeof b.data?.src === 'string' &&
				/^data:image\/svg\+xml\b/i.test(b.data.src.trim())
			) {
				issues.push('uncleared svg data image src');
			}
			for (const r of b.runs ?? []) {
				if ('atom' in r) {
					if (r.type === 'inlineEquation') issues.push('legacy inlineEquation atom');
					if (r.type === 'equation' && r.data && 'expression' in r.data) {
						issues.push('legacy inline equation expression');
					}
				} else if (r.marks) {
					if ('color' in r.marks) issues.push('legacy color mark');
					if (typeof r.marks.link === 'object' && r.marks.link !== null) {
						issues.push('legacy object link mark');
					}
				}
			}
			if (b.children?.length) walk(b.children);
		}
	};
	walk(doc.children);
	return issues;
};

// ── Shared Generator for v8/mixed Documents ─────────────────────────────────

const wordArb = fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/);

type MigBlockGene =
	| {
			kind: 'legacy-list';
			variant:
				| 'bulleted-list-item'
				| 'numbered-list-item'
				| 'todo-item'
				| 'toggle-heading'
				| 'codeLine';
			text: string;
	  }
	| { kind: 'heading'; legacyLevel: boolean; level: 1 | 2 | 3; text: string }
	| { kind: 'code-container'; ownText: string; lines: readonly string[] }
	| {
			kind: 'table';
			colCount: number;
			withWidths: boolean;
			rows: readonly {
				cells: readonly { col: 'c1' | 'c2' | 'c3' | 'extra' | 'none'; text: string }[];
			}[];
	  }
	| { kind: 'equation'; legacyExpr: boolean; tex: string }
	| {
			kind: 'rich-para';
			text: string;
			legacyColor: boolean;
			hasTextColor: boolean;
			legacyLink: 'none' | 'valid' | 'empty';
			inlineEq: 'none' | 'legacy-type' | 'legacy-both' | 'v9';
	  }
	| { kind: 'columns'; weights: readonly number[] }
	| { kind: 'image'; srcKind: 'svg' | 'https' | 'png' }
	| { kind: 'clean-para'; text: string };

type MigDocHistory = {
	blocks: readonly MigBlockGene[];
};

const migBlockArb: fc.Arbitrary<MigBlockGene> = fc.oneof(
	fc.record({
		kind: fc.constant('legacy-list' as const),
		variant: fc.constantFrom(
			'bulleted-list-item' as const,
			'numbered-list-item' as const,
			'todo-item' as const,
			'toggle-heading' as const,
			'codeLine' as const
		),
		text: wordArb
	}),
	fc.record({
		kind: fc.constant('heading' as const),
		legacyLevel: fc.boolean(),
		level: fc.constantFrom(1 as const, 2 as const, 3 as const),
		text: wordArb
	}),
	fc.record({
		kind: fc.constant('code-container' as const),
		ownText: fc.option(wordArb, { nil: '' }),
		lines: fc.array(wordArb, { minLength: 1, maxLength: 3 })
	}),
	fc.record({
		kind: fc.constant('table' as const),
		colCount: fc.integer({ min: 1, max: 3 }),
		withWidths: fc.boolean(),
		rows: fc.array(
			fc.record({
				cells: fc.array(
					fc.record({
						col: fc.constantFrom(
							'c1' as const,
							'c2' as const,
							'c3' as const,
							'extra' as const,
							'none' as const
						),
						text: wordArb
					}),
					{ minLength: 1, maxLength: 3 }
				)
			}),
			{ minLength: 1, maxLength: 2 }
		)
	}),
	fc.record({
		kind: fc.constant('equation' as const),
		legacyExpr: fc.boolean(),
		tex: wordArb
	}),
	fc.record({
		kind: fc.constant('rich-para' as const),
		text: wordArb,
		legacyColor: fc.boolean(),
		hasTextColor: fc.boolean(),
		legacyLink: fc.constantFrom('none' as const, 'valid' as const, 'empty' as const),
		inlineEq: fc.constantFrom(
			'none' as const,
			'legacy-type' as const,
			'legacy-both' as const,
			'v9' as const
		)
	}),
	fc.record({
		kind: fc.constant('columns' as const),
		weights: fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 2, maxLength: 3 })
	}),
	fc.record({
		kind: fc.constant('image' as const),
		srcKind: fc.constantFrom('svg' as const, 'https' as const, 'png' as const)
	}),
	fc.record({
		kind: fc.constant('clean-para' as const),
		text: wordArb
	})
);

const migDocHistoryArb: fc.Arbitrary<MigDocHistory> = fc.record({
	blocks: fc.array(migBlockArb, { minLength: 0, maxLength: 5 })
});

const buildV8Doc = (h: MigDocHistory): JsonDoc => {
	let seq = 0;
	const id = (p = 'b') => `${p}_${++seq}`;
	const children: BlockSpec[] = h.blocks.map((g): BlockSpec => {
		switch (g.kind) {
			case 'legacy-list':
				return {
					id: id(),
					type: g.variant,
					...(g.variant === 'todo-item'
						? { data: { checked: true } }
						: g.variant === 'toggle-heading'
							? { data: { level: 'h2', open: false } }
							: {}),
					runs: [{ text: g.text }]
				};
			case 'heading':
				return {
					id: id(),
					type: 'heading',
					data: { level: g.legacyLevel ? `h${g.level}` : g.level },
					runs: [{ text: g.text }]
				};
			case 'code-container':
				return {
					id: id('code'),
					type: 'code',
					data: { language: 'ts' },
					...(g.ownText ? { runs: [{ text: g.ownText }] } : {}),
					children: g.lines.map((line) => ({
						id: id('cl'),
						type: 'codeLine',
						runs: [{ text: line }]
					}))
				};
			case 'table': {
				const colDefs = Array.from({ length: g.colCount }, (_, i) => ({
					id: `c${i + 1}`,
					...(g.withWidths ? { width: 100 + i * 40 } : {})
				}));
				return {
					id: id('tbl'),
					type: 'table',
					data: { columns: colDefs },
					children: g.rows.map((row) => ({
						id: id('row'),
						type: 'tableRow',
						children: row.cells.map((cell) => ({
							id: id('cell'),
							type: 'tableCell',
							...(cell.col !== 'none' ? { data: { column: cell.col } } : {}),
							runs: [{ text: cell.text }]
						}))
					}))
				};
			}
			case 'equation':
				return {
					id: id('eq'),
					type: 'equation',
					data: g.legacyExpr ? { expression: g.tex } : { tex: g.tex }
				};
			case 'rich-para': {
				const marks: Marks = { bold: true };
				if (g.legacyColor) marks.color = 'red';
				if (g.hasTextColor) marks.textColor = 'blue';
				if (g.legacyLink === 'valid') marks.link = { href: 'https://edytor.dev' };
				if (g.legacyLink === 'empty') marks.link = { href: '' };
				const runs: ContentRun[] = [{ text: g.text, marks }];
				if (g.inlineEq === 'legacy-type') {
					runs.push({ atom: true, id: id('a'), type: 'inlineEquation', data: { tex: 'a+b' } });
				} else if (g.inlineEq === 'legacy-both') {
					runs.push({
						atom: true,
						id: id('a'),
						type: 'inlineEquation',
						data: { expression: 'x^2' }
					});
				} else if (g.inlineEq === 'v9') {
					runs.push({ atom: true, id: id('a'), type: 'equation', data: { tex: 'y=1' } });
				}
				return { id: id('p'), type: 'paragraph', runs };
			}
			case 'columns':
				return {
					id: id('cols'),
					type: 'columns',
					children: g.weights.map((w, i) => ({
						id: id('col'),
						type: 'column',
						data: { weight: w },
						children: [{ id: id('cp'), type: 'paragraph', runs: [{ text: `col${i}` }] }]
					}))
				};
			case 'image':
				return {
					id: id('img'),
					type: 'image',
					data: {
						src:
							g.srcKind === 'svg'
								? 'data:image/svg+xml,<svg onload=1>'
								: g.srcKind === 'png'
									? 'data:image/png;base64,iVBORw0KGgo='
									: 'https://edytor.dev/pic.png'
					}
				};
			case 'clean-para':
				return { id: id('p'), type: 'paragraph', runs: [{ text: g.text }] };
		}
	});
	return { children };
};

// ── Law 1: JSON idempotency, immutability & detector agreement ──────────────

oracleProperty({
	id: 'migrate-json-idempotency-and-detector',
	owns: [
		'src/lib/crdt/v9/migrate.ts#migrateV8Json',
		'src/lib/crdt/v9/migrate.ts#needsV8JsonMigration'
	],
	law: {
		statement:
			'For every v8 or mixed JsonDoc, migrateV8Json does not mutate its input, agrees with needsV8JsonMigration, preserves every non-empty text token (including extra unnamed table cells), and is strictly idempotent on a second pass with changed: false and all report counters equal to 0.',
		authority:
			'README.md ("9.0") and src/lib/crdt/v9/migrate.ts (migrateV8Json, needsV8JsonMigration).',
		limits: 'Covers all documented v8 block, table, code, column, equation, mark, and image shapes.'
	},
	histories: {
		arbitrary: migDocHistoryArb,
		runs: 80,
		fixedSeeds: [505],
		bases: 3,
		states: ['clean-v9', 'code-flattened', 'table-extra-unnamed', 'inline-eq-both', 'svg-cleared'],
		constructed: [
			{
				name: 'already-clean-v9-doc',
				enters: ['clean-v9'],
				build: (): MigDocHistory => ({
					blocks: [{ kind: 'clean-para', text: 'already' }]
				})
			},
			{
				name: 'code-container-flattened',
				enters: ['code-flattened'],
				build: (): MigDocHistory => ({
					blocks: [{ kind: 'code-container', ownText: 'top', lines: ['a', 'b'] }]
				})
			},
			{
				name: 'table-with-extra-unnamed-cell',
				enters: ['table-extra-unnamed'],
				build: (): MigDocHistory => ({
					blocks: [
						{
							kind: 'table',
							colCount: 1,
							withWidths: true,
							rows: [
								{
									cells: [
										{ col: 'c1', text: 'A' },
										{ col: 'none', text: 'EXTRA' }
									]
								}
							]
						}
					]
				})
			},
			{
				name: 'inline-equation-legacy-both',
				enters: ['inline-eq-both'],
				build: (): MigDocHistory => ({
					blocks: [
						{
							kind: 'rich-para',
							text: 'eq',
							legacyColor: true,
							hasTextColor: false,
							legacyLink: 'valid',
							inlineEq: 'legacy-both'
						}
					]
				})
			},
			{
				name: 'svg-image-cleared',
				enters: ['svg-cleared'],
				build: (): MigDocHistory => ({
					blocks: [{ kind: 'image', srcKind: 'svg' }]
				})
			}
		]
	},
	model: (h) => {
		const doc = buildV8Doc(h);
		const expectedTokens = extractAllText(doc);
		return { expectedTokens };
	},
	reached: (h) => {
		const tags = new Set<string>();
		if (h.blocks.length > 0 && h.blocks.every((b) => b.kind === 'clean-para')) tags.add('clean-v9');
		if (h.blocks.some((b) => b.kind === 'code-container')) tags.add('code-flattened');
		if (
			h.blocks.some(
				(b) =>
					b.kind === 'table' &&
					b.rows.some((r) => r.cells.length > b.colCount && r.cells.some((c) => c.col === 'none'))
			)
		)
			tags.add('table-extra-unnamed');
		if (h.blocks.some((b) => b.kind === 'rich-para' && b.inlineEq === 'legacy-both'))
			tags.add('inline-eq-both');
		if (h.blocks.some((b) => b.kind === 'image' && b.srcKind === 'svg')) tags.add('svg-cleared');
		return tags;
	},
	driver: (h, observe) => {
		const input = buildV8Doc(h);
		const beforeSnapshot = structuredClone(input);
		let err: string | null = null;
		let needs1 = false;
		let needs2 = false;
		let doc1: JsonDoc = { children: [] };
		let doc2: JsonDoc = { children: [] };
		let rep1: V8MigrateReport = ZERO_REPORT;
		let rep2: V8MigrateReport = ZERO_REPORT;
		let joinedAfter = '';
		let legacyResidue: string[] = [];
		try {
			needs1 = needsV8JsonMigration(input);
			const r1 = migrateV8Json(input);
			doc1 = r1.doc;
			rep1 = r1.report;
			needs2 = needsV8JsonMigration(doc1);
			const r2 = migrateV8Json(doc1);
			doc2 = r2.doc;
			rep2 = r2.report;
			joinedAfter = extractAllText(doc1).join('\n');
			legacyResidue = findLegacyResidue(doc1);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}
		observe('migrated', {
			err,
			inputMutated: JSON.stringify(input) !== JSON.stringify(beforeSnapshot),
			needs1,
			changed1: rep1.changed,
			needs2,
			rep2,
			doc1: canonicalStripIds(doc1),
			doc2: canonicalStripIds(doc2),
			joinedAfter,
			legacyResidue
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('migrated', 'missing observation', 'migrate-json-idempotency-and-detector');
		const val = obs.value as {
			err: string | null;
			inputMutated: boolean;
			needs1: boolean;
			changed1: boolean;
			needs2: boolean;
			rep2: V8MigrateReport;
			doc1: unknown;
			doc2: unknown;
			joinedAfter: string;
			legacyResidue: string[];
		};
		if (val.err)
			return violation(
				'migrated',
				`migrateV8Json threw: ${val.err}`,
				'migrate-json-idempotency-and-detector'
			);
		if (val.inputMutated)
			return violation(
				'migrated',
				'migrateV8Json mutated its input document',
				'migrate-json-idempotency-and-detector'
			);
		if (val.legacyResidue.length > 0) {
			return violation(
				'migrated',
				`legacy v8 schema survived migration: ${val.legacyResidue.join('; ')}`,
				'migrate-json-idempotency-and-detector',
				{ actual: val.legacyResidue, expected: [] }
			);
		}
		for (const token of expected.expectedTokens) {
			if (!val.joinedAfter.includes(token)) {
				return violation(
					'migrated',
					`migration dropped text token "${token}"`,
					'migrate-json-idempotency-and-detector',
					{ actual: val.joinedAfter, expected: expected.expectedTokens }
				);
			}
		}
		return (
			differs(
				'migrated',
				'migrate-json-idempotency-and-detector',
				val.needs1,
				val.changed1,
				'needsV8JsonMigration disagreed with report.changed'
			) ??
			differs(
				'migrated',
				'migrate-json-idempotency-and-detector',
				val.needs2,
				false,
				'needsV8JsonMigration still true after migration'
			) ??
			differs(
				'migrated',
				'migrate-json-idempotency-and-detector',
				val.rep2,
				ZERO_REPORT,
				'second migrateV8Json pass reported changes'
			) ??
			differs(
				'migrated',
				'migrate-json-idempotency-and-detector',
				val.doc2,
				val.doc1,
				'second migrateV8Json pass altered document'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-non-idempotent-report',
			law: 'migrate-json-idempotency-and-detector',
			history: { constructed: 'code-container-flattened' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						rep2: { ...ZERO_REPORT, changed: true, codeBlocksFlattened: 1 }
					}
				}))
		}
	]
});

// ── Law 2: Cross-path equivalence (JSON vs LocalBackend vs YDoc) ────────────

oracleProperty({
	id: 'migrate-cross-path-equivalence',
	owns: [
		'src/lib/crdt/v9/migrate.ts#migrateV8Json',
		'src/lib/crdt/v9/migrate.ts#migrateV8Backend',
		'src/lib/crdt/v9/migrate.ts#needsV8BackendMigration',
		'src/lib/crdt/v9/migrate.ts#migrateV8Doc'
	],
	law: {
		statement:
			'For every v8 or mixed JsonDoc, migrating via migrateV8Json, migrateV8Backend(createLocalBackend), and migrateV8Doc(createCrdtBackend.ydoc) yields identical canonical v9 JsonDoc trees (modulo minted placeholder cell ids) and identical V8MigrateReport counters, agrees with needsV8BackendMigration, and is idempotent on all three paths.',
		authority:
			'src/lib/crdt/v9/migrate.ts module JSDoc (migrateV8Json, migrateV8Backend, migrateV8Doc).',
		limits: 'Compares structure modulo minted ids on empty padding tableCells.'
	},
	histories: {
		arbitrary: migDocHistoryArb,
		runs: 60,
		fixedSeeds: [606],
		bases: 3,
		states: ['table-unlisted-widths', 'inline-eq-counter', 'table-extra-unnamed-cell'],
		constructed: [
			{
				name: 'table-widths-with-unlisted-col',
				enters: ['table-unlisted-widths'],
				build: (): MigDocHistory => ({
					blocks: [
						{
							kind: 'table',
							colCount: 1,
							withWidths: true,
							rows: [
								{
									cells: [
										{ col: 'c1', text: 'A' },
										{ col: 'extra', text: 'B' }
									]
								}
							]
						}
					]
				})
			},
			{
				name: 'inline-eq-counter-parity',
				enters: ['inline-eq-counter'],
				build: (): MigDocHistory => ({
					blocks: [
						{
							kind: 'rich-para',
							text: 'p',
							legacyColor: false,
							hasTextColor: false,
							legacyLink: 'none',
							inlineEq: 'legacy-both'
						}
					]
				})
			},
			{
				name: 'table-extra-unnamed-cell-parity',
				enters: ['table-extra-unnamed-cell'],
				build: (): MigDocHistory => ({
					blocks: [
						{
							kind: 'table',
							colCount: 1,
							withWidths: false,
							rows: [
								{
									cells: [
										{ col: 'c1', text: 'A' },
										{ col: 'none', text: 'EXTRA' }
									]
								}
							]
						}
					]
				})
			}
		]
	},
	model: () => true,
	reached: (h) => {
		const tags = new Set<string>();
		if (
			h.blocks.some(
				(b) =>
					b.kind === 'table' &&
					b.withWidths &&
					b.rows.some((r) => r.cells.some((c) => c.col === 'extra'))
			)
		)
			tags.add('table-unlisted-widths');
		if (h.blocks.some((b) => b.kind === 'rich-para' && b.inlineEq === 'legacy-both'))
			tags.add('inline-eq-counter');
		if (
			h.blocks.some(
				(b) =>
					b.kind === 'table' &&
					b.rows.some((r) => r.cells.length > b.colCount && r.cells.some((c) => c.col === 'none'))
			)
		)
			tags.add('table-extra-unnamed-cell');
		return tags;
	},
	driver: (h, observe) => {
		const input = buildV8Doc(h);
		const local = createLocalBackend({ initial: input });
		const crdt = createCrdtBackend({ initial: input });
		let err: string | null = null;
		let jsonDoc: unknown = null;
		let localDoc: unknown = null;
		let ydocDoc: unknown = null;
		let repJson: V8MigrateReport = ZERO_REPORT;
		let repLocal: V8MigrateReport = ZERO_REPORT;
		let repYdoc: V8MigrateReport = ZERO_REPORT;
		let repLocal2: V8MigrateReport = ZERO_REPORT;
		let repYdoc2: V8MigrateReport = ZERO_REPORT;
		let needsLocal1 = false;
		let needsLocal2 = false;
		let needsCrdt1 = false;
		let needsCrdt2 = false;
		try {
			const rj = migrateV8Json(input);
			jsonDoc = canonicalStripIds(rj.doc);
			repJson = rj.report;

			needsLocal1 = needsV8BackendMigration(local);
			repLocal = migrateV8Backend(local);
			localDoc = canonicalStripIds(local.toJSON());
			needsLocal2 = needsV8BackendMigration(local);
			repLocal2 = migrateV8Backend(local);

			needsCrdt1 = needsV8BackendMigration(crdt);
			repYdoc = migrateV8Doc(crdt.ydoc);
			ydocDoc = canonicalStripIds(crdt.toJSON());
			needsCrdt2 = needsV8BackendMigration(crdt);
			repYdoc2 = migrateV8Doc(crdt.ydoc);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			local.destroy();
			crdt.destroy();
		}
		observe('cross-path', {
			err,
			jsonDoc,
			localDoc,
			ydocDoc,
			repJson,
			repLocal,
			repYdoc,
			repLocal2,
			repYdoc2,
			needsLocal1,
			needsLocal2,
			needsCrdt1,
			needsCrdt2
		});
	},
	check: (_h, observations) => {
		const obs = observations[0];
		if (!obs)
			return violation('cross-path', 'missing observation', 'migrate-cross-path-equivalence');
		const val = obs.value as {
			err: string | null;
			jsonDoc: unknown;
			localDoc: unknown;
			ydocDoc: unknown;
			repJson: V8MigrateReport;
			repLocal: V8MigrateReport;
			repYdoc: V8MigrateReport;
			repLocal2: V8MigrateReport;
			repYdoc2: V8MigrateReport;
			needsLocal1: boolean;
			needsLocal2: boolean;
			needsCrdt1: boolean;
			needsCrdt2: boolean;
		};
		if (val.err)
			return violation(
				'cross-path',
				`cross-path migration threw: ${val.err}`,
				'migrate-cross-path-equivalence'
			);
		return (
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.localDoc,
				val.jsonDoc,
				'migrateV8Backend(local) diverged from migrateV8Json'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.ydocDoc,
				val.jsonDoc,
				'migrateV8Doc(ydoc) diverged from migrateV8Json'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.repLocal,
				val.repJson,
				'local V8MigrateReport diverged from JSON report'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.repYdoc,
				val.repJson,
				'ydoc V8MigrateReport diverged from JSON report'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.needsLocal1,
				val.repLocal.changed,
				'needsV8BackendMigration(local) disagreed with report.changed'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.needsCrdt1,
				val.repYdoc.changed,
				'needsV8BackendMigration(crdt) disagreed with report.changed'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.needsLocal2,
				false,
				'needsV8BackendMigration(local) still true after migration'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.needsCrdt2,
				false,
				'needsV8BackendMigration(crdt) still true after migration'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.repLocal2,
				ZERO_REPORT,
				'second migrateV8Backend pass not idempotent'
			) ??
			differs(
				'cross-path',
				'migrate-cross-path-equivalence',
				val.repYdoc2,
				ZERO_REPORT,
				'second migrateV8Doc pass not idempotent'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-json-vs-local-drift',
			law: 'migrate-cross-path-equivalence',
			history: { constructed: 'table-extra-unnamed-cell-parity' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						localDoc: { children: [] }
					}
				}))
		}
	]
});

// ── Law 3: Image safety & mapImageSrc precedence ────────────────────────────

type ImagePolicyHistory = {
	src: 'data:image/svg+xml,<svg onload=1>' | 'old://pic.png' | 'https://edytor.dev/ok.png' | '';
	clearUnsafeSvgImages: boolean;
	mapMode: 'none' | 'rewrite-old' | 'clear-all' | 'keep-all';
};

const imagePolicyArb: fc.Arbitrary<ImagePolicyHistory> = fc.record({
	src: fc.constantFrom(
		'data:image/svg+xml,<svg onload=1>' as const,
		'old://pic.png' as const,
		'https://edytor.dev/ok.png' as const,
		'' as const
	),
	clearUnsafeSvgImages: fc.boolean(),
	mapMode: fc.constantFrom(
		'none' as const,
		'rewrite-old' as const,
		'clear-all' as const,
		'keep-all' as const
	)
});

const buildImageOpts = (h: ImagePolicyHistory): V8MigrateOptions => {
	const base: V8MigrateOptions = { clearUnsafeSvgImages: h.clearUnsafeSvgImages };
	if (h.mapMode === 'rewrite-old') {
		base.mapImageSrc = (s) => (s.startsWith('old://') ? `https://cdn.edytor.dev/${s.slice(6)}` : s);
	} else if (h.mapMode === 'clear-all') {
		base.mapImageSrc = () => undefined;
	} else if (h.mapMode === 'keep-all') {
		base.mapImageSrc = (s) => s;
	}
	return base;
};

oracleProperty({
	id: 'migrate-image-policy',
	owns: ['src/lib/crdt/v9/migrate.ts#migrateV8Json', 'src/lib/crdt/v9/migrate.ts#migrateV8Backend'],
	law: {
		statement:
			'For every image source and V8MigrateOptions combination, mapImageSrc overrides clearUnsafeSvgImages when supplied, clearUnsafeSvgImages clears data:image/svg+xml by default while incrementing imagesCleared, and migrateV8Json agrees with migrateV8Backend.',
		authority: 'src/lib/crdt/v9/migrate.ts (V8MigrateOptions JSDoc).',
		limits:
			'Tests single-image documents over representative SVG, legacy, https, and empty sources.'
	},
	histories: {
		arbitrary: imagePolicyArb,
		runs: 60,
		fixedSeeds: [707],
		bases: 3,
		states: ['svg-cleared-default', 'map-overrides-svg', 'map-rewrites-src', 'map-clears-src'],
		constructed: [
			{
				name: 'svg-cleared-by-default',
				enters: ['svg-cleared-default'],
				build: (): ImagePolicyHistory => ({
					src: 'data:image/svg+xml,<svg onload=1>',
					clearUnsafeSvgImages: true,
					mapMode: 'none'
				})
			},
			{
				name: 'map-overrides-clear-svg',
				enters: ['map-overrides-svg'],
				build: (): ImagePolicyHistory => ({
					src: 'data:image/svg+xml,<svg onload=1>',
					clearUnsafeSvgImages: true,
					mapMode: 'keep-all'
				})
			},
			{
				name: 'map-rewrites-old-src',
				enters: ['map-rewrites-src'],
				build: (): ImagePolicyHistory => ({
					src: 'old://pic.png',
					clearUnsafeSvgImages: true,
					mapMode: 'rewrite-old'
				})
			},
			{
				name: 'map-clears-src',
				enters: ['map-clears-src'],
				build: (): ImagePolicyHistory => ({
					src: 'https://edytor.dev/ok.png',
					clearUnsafeSvgImages: false,
					mapMode: 'clear-all'
				})
			}
		]
	},
	model: (h) => {
		if (!h.src) return { nextSrc: undefined, changed: false, imagesCleared: 0 };
		if (h.mapMode === 'keep-all') return { nextSrc: h.src, changed: false, imagesCleared: 0 };
		if (h.mapMode === 'clear-all') return { nextSrc: undefined, changed: true, imagesCleared: 1 };
		if (h.mapMode === 'rewrite-old') {
			return h.src.startsWith('old://')
				? { nextSrc: `https://cdn.edytor.dev/${h.src.slice(6)}`, changed: true, imagesCleared: 0 }
				: { nextSrc: h.src, changed: false, imagesCleared: 0 };
		}
		if (h.clearUnsafeSvgImages && /^data:image\/svg\+xml\b/i.test(h.src)) {
			return { nextSrc: undefined, changed: true, imagesCleared: 1 };
		}
		return { nextSrc: h.src, changed: false, imagesCleared: 0 };
	},
	reached: (h) => {
		const tags = new Set<string>();
		if (h.src.startsWith('data:image/svg+xml') && h.clearUnsafeSvgImages && h.mapMode === 'none')
			tags.add('svg-cleared-default');
		if (
			h.src.startsWith('data:image/svg+xml') &&
			h.clearUnsafeSvgImages &&
			h.mapMode === 'keep-all'
		)
			tags.add('map-overrides-svg');
		if (h.src.startsWith('old://') && h.mapMode === 'rewrite-old') tags.add('map-rewrites-src');
		if (h.src.length > 0 && h.mapMode === 'clear-all') tags.add('map-clears-src');
		return tags;
	},
	driver: (h, observe) => {
		const input: JsonDoc = {
			children: [{ id: 'img1', type: 'image', ...(h.src ? { data: { src: h.src } } : {}) }]
		};
		const opts = buildImageOpts(h);
		const local = createLocalBackend({ initial: input });
		try {
			const rj = migrateV8Json(input, opts);
			const rl = migrateV8Backend(local, opts);
			observe('image-policy', {
				json: {
					nextSrc: rj.doc.children[0]?.data?.src as string | undefined,
					changed: rj.report.changed,
					imagesCleared: rj.report.imagesCleared
				},
				local: {
					nextSrc: local.block('img1')?.data.src as string | undefined,
					changed: rl.changed,
					imagesCleared: rl.imagesCleared
				}
			});
		} finally {
			local.destroy();
		}
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs) return violation('image-policy', 'missing observation', 'migrate-image-policy');
		const val = obs.value as { json: unknown; local: unknown };
		return (
			differs(
				'image-policy',
				'migrate-image-policy',
				val.json,
				expected,
				'migrateV8Json violated image policy'
			) ??
			differs(
				'image-policy',
				'migrate-image-policy',
				val.local,
				expected,
				'migrateV8Backend violated image policy'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-kept-svg-src',
			law: 'migrate-image-policy',
			history: { constructed: 'svg-cleared-by-default' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						json: { nextSrc: 'data:image/svg+xml,<svg onload=1>', changed: false, imagesCleared: 0 }
					}
				}))
		}
	]
});

// ── Law 4: v8 JSON `content` + `kind: 'inline'` format conversion ───────────

type V8ContentHistory = {
	text: string;
	includeInlineAtom: boolean;
	inlineEqLegacy: boolean;
};

const v8ContentArb: fc.Arbitrary<V8ContentHistory> = fc.record({
	text: wordArb,
	includeInlineAtom: fc.boolean(),
	inlineEqLegacy: fc.boolean()
});

oracleProperty({
	id: 'migrate-v8-content-field-conversion',
	owns: ['src/lib/crdt/v9/migrate.ts#migrateV8Json'],
	law: {
		statement:
			'For every legacy v8 JSONDoc using content arrays and kind: "inline" atoms, migrateV8Json converts content into canonical v9 runs, normalizes inlineEquation/expression atoms, preserves all text, reports changed: true, and is strictly idempotent on a second pass.',
		authority: 'src/lib/crdt/v9/migrate.ts (migrateV8Json JSDoc).',
		limits: 'Covers v8 JSON content arrays with text runs and inline atoms.'
	},
	histories: {
		arbitrary: v8ContentArb,
		runs: 40,
		fixedSeeds: [808],
		bases: 3,
		states: ['legacy-content-only', 'legacy-inline-atom'],
		constructed: [
			{
				name: 'legacy-content-text',
				enters: ['legacy-content-only'],
				build: (): V8ContentHistory => ({
					text: 'hello',
					includeInlineAtom: false,
					inlineEqLegacy: false
				})
			},
			{
				name: 'legacy-content-inline-eq',
				enters: ['legacy-inline-atom'],
				build: (): V8ContentHistory => ({
					text: 'math',
					includeInlineAtom: true,
					inlineEqLegacy: true
				})
			}
		]
	},
	model: (h) => ({
		expectedText: h.text,
		expectedAtomType: h.includeInlineAtom ? (h.inlineEqLegacy ? 'equation' : 'mention') : null
	}),
	reached: (h) => {
		const tags = new Set<string>();
		if (!h.includeInlineAtom) tags.add('legacy-content-only');
		if (h.includeInlineAtom && h.inlineEqLegacy) tags.add('legacy-inline-atom');
		return tags;
	},
	driver: (h, observe) => {
		const v8Doc = {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					content: [
						{ text: h.text, marks: { color: 'red' } },
						...(h.includeInlineAtom
							? [
									{
										kind: 'inline' as const,
										id: 'a1',
										type: h.inlineEqLegacy ? 'inlineEquation' : 'mention',
										data: h.inlineEqLegacy ? { expression: 'E=mc^2' } : { label: 'Ada' }
									}
								]
							: [])
					]
				}
			]
		} as unknown as JSONDoc;
		const r1 = migrateV8Json(v8Doc);
		const r2 = migrateV8Json(r1.doc);
		const runs = r1.doc.children[0]?.runs ?? [];
		const atomRun = runs.find((r) => 'atom' in r);
		observe('content-converted', {
			changed1: r1.report.changed,
			rep2: r2.report,
			hasContentKey: 'content' in (r1.doc.children[0] ?? {}),
			text: runs
				.filter((r): r is TextRun => !('atom' in r))
				.map((r) => r.text)
				.join(''),
			atomType: atomRun && 'atom' in atomRun ? atomRun.type : null,
			doc1: r1.doc,
			doc2: r2.doc
		});
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'content-converted',
				'missing observation',
				'migrate-v8-content-field-conversion'
			);
		const val = obs.value as {
			changed1: boolean;
			rep2: V8MigrateReport;
			hasContentKey: boolean;
			text: string;
			atomType: string | null;
			doc1: JsonDoc;
			doc2: JsonDoc;
		};
		return (
			differs(
				'content-converted',
				'migrate-v8-content-field-conversion',
				val.changed1,
				true,
				'v8 content doc must report changed: true'
			) ??
			differs(
				'content-converted',
				'migrate-v8-content-field-conversion',
				val.hasContentKey,
				false,
				'migrated block still carries v8 content key'
			) ??
			differs(
				'content-converted',
				'migrate-v8-content-field-conversion',
				val.text,
				expected.expectedText,
				'v8 content text was lost'
			) ??
			differs(
				'content-converted',
				'migrate-v8-content-field-conversion',
				val.atomType,
				expected.expectedAtomType,
				'v8 inline atom type mismatch'
			) ??
			differs(
				'content-converted',
				'migrate-v8-content-field-conversion',
				val.rep2,
				ZERO_REPORT,
				'second pass not idempotent'
			) ??
			differs(
				'content-converted',
				'migrate-v8-content-field-conversion',
				val.doc2,
				val.doc1,
				'second pass altered doc'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-lost-text',
			law: 'migrate-v8-content-field-conversion',
			history: { constructed: 'legacy-content-text' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), text: '' }
				}))
		}
	]
});

// ── Law 5: Canonical `{ id, width? }[]` table preservation & normalization ───

type TableVariant =
	| 'canonical-objects'
	| 'canonical-numbers'
	| 'out-of-order-cells'
	| 'clamped-width'
	| 'mixed-cols'
	| 'duplicate-col-id';

type TableCanonicalHistory = {
	variant: TableVariant;
	aText: string;
	bText: string;
};

const tableCanonicalArb: fc.Arbitrary<TableCanonicalHistory> = fc.record({
	variant: fc.constantFrom(
		'canonical-objects' as const,
		'canonical-numbers' as const,
		'out-of-order-cells' as const,
		'clamped-width' as const,
		'mixed-cols' as const,
		'duplicate-col-id' as const
	),
	aText: wordArb,
	bText: wordArb
});

const buildTableVariantDoc = (h: TableCanonicalHistory): JsonDoc => {
	switch (h.variant) {
		case 'canonical-objects':
			return {
				children: [
					{
						id: 't1',
						type: 'table',
						data: { columns: [{ id: 'colA', width: 120 }, { id: 'colB' }] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'c1',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: h.aText }]
									},
									{
										id: 'c2',
										type: 'tableCell',
										data: { column: 'colB' },
										runs: [{ text: h.bText }]
									}
								]
							}
						]
					}
				]
			};
		case 'canonical-numbers':
			return {
				children: [
					{
						id: 't1',
						type: 'table',
						data: { columns: [120, 180] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c1', type: 'tableCell', runs: [{ text: h.aText }] },
									{ id: 'c2', type: 'tableCell', runs: [{ text: h.bText }] }
								]
							}
						]
					}
				]
			};
		case 'out-of-order-cells':
			return {
				children: [
					{
						id: 't1',
						type: 'table',
						data: { columns: [{ id: 'colA', width: 120 }, { id: 'colB' }] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'c2',
										type: 'tableCell',
										data: { column: 'colB' },
										runs: [{ text: h.bText }]
									},
									{
										id: 'c1',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: h.aText }]
									}
								]
							}
						]
					}
				]
			};
		case 'clamped-width':
			return {
				children: [
					{
						id: 't1',
						type: 'table',
						data: {
							columns: [
								{ id: 'colA', width: 30 },
								{ id: 'colB', width: 160 }
							]
						},
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'c1',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: h.aText }]
									},
									{
										id: 'c2',
										type: 'tableCell',
										data: { column: 'colB' },
										runs: [{ text: h.bText }]
									}
								]
							}
						]
					}
				]
			};
		case 'mixed-cols':
			return {
				children: [
					{
						id: 't1',
						type: 'table',
						data: { columns: [{ id: 'colA', width: 100 }, 150] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'c1',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: h.aText }]
									},
									{ id: 'c2', type: 'tableCell', runs: [{ text: h.bText }] }
								]
							}
						]
					}
				]
			};
		case 'duplicate-col-id':
			return {
				children: [
					{
						id: 't1',
						type: 'table',
						data: {
							columns: [
								{ id: 'colA', width: 100 },
								{ id: 'colA', width: 200 }
							]
						},
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'c1',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: h.aText }]
									},
									{
										id: 'c2',
										type: 'tableCell',
										data: { column: 'colA' },
										runs: [{ text: h.bText }]
									}
								]
							}
						]
					}
				]
			};
	}
};

oracleProperty({
	id: 'migrate-table-canonical-preservation',
	owns: [
		'src/lib/crdt/v9/migrate-json.ts#migrateV8Json',
		'src/lib/crdt/v9/migrate.ts#migrateV8Backend',
		'src/lib/crdt/v9/migrate.ts#migrateV8Doc'
	],
	law: {
		statement:
			'For every table already using canonical { id, width? }[] columns with rectangular ordered cells or canonical number[] columns without cell.data.column, migrateV8Json, migrateV8Backend, and migrateV8Doc leave it untouched (changed: false, tablesNormalized: 0); for every non-canonical object/cell-column table (out-of-order, clamped width < 60, mixed objects/numbers, duplicate column IDs), all three paths normalize it identically to canonical { id, width? }[] + rectangular rows with cell.data.column and are idempotent on pass 2.',
		authority: 'src/lib/crdt/v9/migrate-json.ts (planTableMigration).',
		limits:
			'Covers canonical and non-canonical 2-column table layouts across JSON, LocalBackend, and YDoc.'
	},
	histories: {
		arbitrary: tableCanonicalArb,
		runs: 40,
		fixedSeeds: [909],
		bases: 3,
		states: [
			'canonical-objects',
			'canonical-numbers',
			'out-of-order-cells',
			'clamped-width',
			'mixed-cols',
			'duplicate-col-id'
		],
		constructed: [
			{
				name: 'canonical-object-table-untouched',
				enters: ['canonical-objects'],
				build: (): TableCanonicalHistory => ({
					variant: 'canonical-objects',
					aText: 'alpha',
					bText: 'beta'
				})
			},
			{
				name: 'canonical-number-table-untouched',
				enters: ['canonical-numbers'],
				build: (): TableCanonicalHistory => ({
					variant: 'canonical-numbers',
					aText: 'alpha',
					bText: 'beta'
				})
			},
			{
				name: 'out-of-order-normalized',
				enters: ['out-of-order-cells'],
				build: (): TableCanonicalHistory => ({
					variant: 'out-of-order-cells',
					aText: 'alpha',
					bText: 'beta'
				})
			},
			{
				name: 'clamped-width-normalized',
				enters: ['clamped-width'],
				build: (): TableCanonicalHistory => ({
					variant: 'clamped-width',
					aText: 'alpha',
					bText: 'beta'
				})
			},
			{
				name: 'mixed-cols-normalized',
				enters: ['mixed-cols'],
				build: (): TableCanonicalHistory => ({
					variant: 'mixed-cols',
					aText: 'alpha',
					bText: 'beta'
				})
			},
			{
				name: 'duplicate-col-id-normalized',
				enters: ['duplicate-col-id'],
				build: (): TableCanonicalHistory => ({
					variant: 'duplicate-col-id',
					aText: 'alpha',
					bText: 'beta'
				})
			}
		]
	},
	model: (h) => ({
		shouldChange: h.variant !== 'canonical-objects' && h.variant !== 'canonical-numbers',
		expectedTexts: [h.aText, h.bText]
	}),
	reached: (h) => new Set([h.variant]),
	driver: (h, observe) => {
		const input = buildTableVariantDoc(h);
		const local = createLocalBackend({ initial: input });
		const crdt = createCrdtBackend({ initial: input });
		try {
			const rj = migrateV8Json(input);
			const rj2 = migrateV8Json(rj.doc);
			const rl = migrateV8Backend(local);
			const ry = migrateV8Doc(crdt.ydoc);
			observe('table-canonical', {
				changedJson: rj.report.changed,
				tablesJson: rj.report.tablesNormalized,
				repLocal: rl,
				repYdoc: ry,
				repJson: rj.report,
				repJson2: rj2.report,
				jsonDoc: canonicalStripIds(rj.doc),
				localDoc: canonicalStripIds(local.toJSON()),
				ydocDoc: canonicalStripIds(crdt.toJSON()),
				residue: findLegacyResidue(rj.doc),
				texts: extractAllText(rj.doc)
			});
		} finally {
			local.destroy();
			crdt.destroy();
		}
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'table-canonical',
				'missing observation',
				'migrate-table-canonical-preservation'
			);
		const val = obs.value as {
			changedJson: boolean;
			tablesJson: number;
			repLocal: V8MigrateReport;
			repYdoc: V8MigrateReport;
			repJson: V8MigrateReport;
			repJson2: V8MigrateReport;
			jsonDoc: unknown;
			localDoc: unknown;
			ydocDoc: unknown;
			residue: string[];
			texts: string[];
		};
		if (val.residue.length > 0) {
			return violation(
				'table-canonical',
				`table left non-canonical residue: ${val.residue.join('; ')}`,
				'migrate-table-canonical-preservation',
				{ actual: val.residue, expected: [] }
			);
		}
		for (const t of expected.expectedTexts) {
			if (!val.texts.includes(t)) {
				return violation(
					'table-canonical',
					`table migration dropped text "${t}"`,
					'migrate-table-canonical-preservation'
				);
			}
		}
		return (
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.changedJson,
				expected.shouldChange,
				'changed flag disagreed with table canonical status'
			) ??
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.tablesJson,
				expected.shouldChange ? 1 : 0,
				'tablesNormalized counter mismatch'
			) ??
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.repLocal,
				val.repJson,
				'local report diverged from JSON report'
			) ??
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.repYdoc,
				val.repJson,
				'ydoc report diverged from JSON report'
			) ??
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.localDoc,
				val.jsonDoc,
				'local doc diverged from JSON doc'
			) ??
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.ydocDoc,
				val.jsonDoc,
				'ydoc doc diverged from JSON doc'
			) ??
			differs(
				'table-canonical',
				'migrate-table-canonical-preservation',
				val.repJson2,
				ZERO_REPORT,
				'second pass not idempotent'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-mutating-canonical-object-table',
			law: 'migrate-table-canonical-preservation',
			history: { constructed: 'canonical-object-table-untouched' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), changedJson: true, tablesJson: 1 }
				}))
		}
	]
});
