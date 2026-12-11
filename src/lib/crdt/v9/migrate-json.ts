/**
 * Pure, Worker-safe v8 → v9 JSON document migration utilities.
 *
 * Zero Yjs/engine or view imports: safe to import from `edytor/export`
 * (`fromHTML`/`fromMarkdown`) as well as `edytor/migrate`.
 */
import type { AtomRun, BlockSpec, ContentRun, JsonDoc, Marks } from '../../core/types.js';
import type { JSONBlock, JSONDoc, JSONInlineBlock, JSONText } from '../../utils/json.js';

export type V8MigrateOptions = {
	/**
	 * Optional rewrite callback for `image` block `data.src` values. Return a
	 * replacement URL string to keep/rewrite it, or `undefined` to clear `src`.
	 * Overrides `clearUnsafeSvgImages` when supplied.
	 */
	mapImageSrc?: (src: string, blockId?: string) => string | undefined;
	/**
	 * Clear legacy `data:image/svg+xml` image sources that v9's `safeImageSrc`
	 * blocks (so v9 renders its empty-media placeholder instead of a blank block).
	 * Default: `true`.
	 */
	clearUnsafeSvgImages?: boolean;
	/**
	 * How to resolve legacy mark-based suggestions (`suggestionInsert` /
	 * `suggestionDelete`) from the removed `suggestionsPlugin`.
	 * - `'reject'` (default): drop `suggestionInsert` spans and strip
	 *   `suggestionDelete` marks (accepted-base projection, matching
	 *   `withoutMarkSuggestions`).
	 * - `'accept'`: drop `suggestionDelete` spans and strip
	 *   `suggestionInsert` marks.
	 */
	suggestions?: 'reject' | 'accept';
	/** Transaction origin stamped when migrating a live backend/YDoc (default: `'v8-migrate'`). */
	origin?: unknown;
};

export type V8MigrateReport = {
	readonly changed: boolean;
	readonly blocksConverted: number;
	readonly codeBlocksFlattened: number;
	readonly tablesNormalized: number;
	readonly equationsNormalized: number;
	readonly marksNormalized: number;
	readonly imagesCleared: number;
	readonly suggestionsMigrated: number;
};

export type MutableReport = {
	blocksConverted: number;
	codeBlocksFlattened: number;
	tablesNormalized: number;
	equationsNormalized: number;
	marksNormalized: number;
	imagesCleared: number;
	suggestionsMigrated: number;
	touched: boolean;
};

export type CanonicalTableColumn = {
	id: string;
	width?: number;
};

export type TableCellInput<TCell> = {
	readonly ref: TCell;
	readonly hasColKey: boolean;
	readonly col: unknown;
};

export type TableRowInput<TCell> = {
	readonly cells: readonly TableCellInput<TCell>[];
};

export type TableMigrationPlan<TCell> =
	| { readonly kind: 'keep' }
	| { readonly kind: 'widths'; readonly columns: number[] }
	| {
			readonly kind: 'canonical';
			readonly columns: CanonicalTableColumn[];
			readonly rows: readonly (readonly (TCell | null)[])[];
	  };

export const TYPE_MAP: Record<string, string> = {
	'bulleted-list-item': 'bullet',
	'numbered-list-item': 'ordered',
	'todo-item': 'todo',
	'toggle-heading': 'toggle'
};

const SVG_DATA_URI_RE = /^data:image\/svg\+xml\b/i;

let atomUid = 0;
const nextAtomId = (): string => `a_${Date.now().toString(36)}_${(++atomUid).toString(36)}`;

export const makeReport = (): MutableReport => ({
	blocksConverted: 0,
	codeBlocksFlattened: 0,
	tablesNormalized: 0,
	equationsNormalized: 0,
	marksNormalized: 0,
	imagesCleared: 0,
	suggestionsMigrated: 0,
	touched: false
});

export const finalizeReport = (r: MutableReport): V8MigrateReport => ({
	changed:
		r.touched ||
		r.blocksConverted > 0 ||
		r.codeBlocksFlattened > 0 ||
		r.tablesNormalized > 0 ||
		r.equationsNormalized > 0 ||
		r.marksNormalized > 0 ||
		r.imagesCleared > 0 ||
		r.suggestionsMigrated > 0,
	blocksConverted: r.blocksConverted,
	codeBlocksFlattened: r.codeBlocksFlattened,
	tablesNormalized: r.tablesNormalized,
	equationsNormalized: r.equationsNormalized,
	marksNormalized: r.marksNormalized,
	imagesCleared: r.imagesCleared,
	suggestionsMigrated: r.suggestionsMigrated
});

export const normalizeHeadingLevel = (raw: unknown): 1 | 2 | 3 | null => {
	if (raw === 'h1') return 1;
	if (raw === 'h2') return 2;
	if (raw === 'h3') return 3;
	return null;
};

const isValidWidth = (v: unknown): v is number =>
	typeof v === 'number' && Number.isFinite(v) && v >= 60 && Math.round(v) === v;

const normalizeWidth = (v: unknown): number | undefined => {
	if (v === undefined || v === null || v === '') return undefined;
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? Math.max(60, Math.round(n)) : undefined;
};

const isCanonicalColumnObj = (entry: unknown): entry is CanonicalTableColumn => {
	if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
	const rec = entry as Record<string, unknown>;
	if (typeof rec.id !== 'string' || !rec.id) return false;
	for (const k of Object.keys(rec)) {
		if (k === 'id') continue;
		if (k === 'width') {
			if (!isValidWidth(rec.width)) return false;
			continue;
		}
		return false;
	}
	return true;
};

/**
 * Analyze a table's `data.columns` and row cells to determine whether it is
 * already canonical (`number[]` with finite widths `>= 60` and no cell
 * `data.column`, OR `{ id, width? }[]` with unique non-empty ids, optional
 * finite widths `>= 60`, rectangular rows, and matching `cell.data.column` in
 * order), or compute a lossless canonical `{ id, width? }[]` plan.
 */
export const planTableMigration = <TCell>(
	rawColumns: unknown,
	rows: readonly TableRowInput<TCell>[]
): TableMigrationPlan<TCell> => {
	const hasObjCols =
		Array.isArray(rawColumns) &&
		rawColumns.some((item) => item !== null && typeof item === 'object');
	const anyCellHasCol = rows.some((r) => r.cells.some((c) => c.hasColKey));

	if (!hasObjCols && !anyCellHasCol) {
		if (Array.isArray(rawColumns) && !rawColumns.every(isValidWidth)) {
			return {
				kind: 'widths',
				columns: rawColumns.map((c) => normalizeWidth(c) ?? 120)
			};
		}
		return { kind: 'keep' };
	}

	// Already canonical `{ id, width? }[]` + rectangular ordered cells matching each column id
	if (Array.isArray(rawColumns) && rawColumns.length > 0) {
		const seenIds = new Set<string>();
		const ids: string[] = [];
		let colsOk = true;
		for (const entry of rawColumns) {
			if (!isCanonicalColumnObj(entry) || seenIds.has(entry.id)) {
				colsOk = false;
				break;
			}
			seenIds.add(entry.id);
			ids.push(entry.id);
		}
		if (
			colsOk &&
			rows.every((r) => r.cells.length === ids.length && r.cells.every((c, i) => c.col === ids[i]))
		) {
			return { kind: 'keep' };
		}
	}

	const seen = new Set<string>();
	const columns: CanonicalTableColumn[] = [];
	const mintColId = (start: number): string => {
		let n = start;
		while (seen.has(`c${n}`)) n++;
		const cid = `c${n}`;
		seen.add(cid);
		return cid;
	};

	if (Array.isArray(rawColumns)) {
		for (let i = 0; i < rawColumns.length; i++) {
			const entry = rawColumns[i];
			if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
				const rec = entry as Record<string, unknown>;
				let cid: string;
				if (typeof rec.id === 'string' && rec.id) {
					if (seen.has(rec.id)) continue;
					cid = rec.id;
					seen.add(cid);
				} else {
					cid = mintColId(i + 1);
				}
				const width = normalizeWidth(rec.width);
				columns.push(width !== undefined ? { id: cid, width } : { id: cid });
			} else if (typeof entry === 'number') {
				const cid = mintColId(i + 1);
				const width = normalizeWidth(entry);
				columns.push(width !== undefined ? { id: cid, width } : { id: cid });
			} else {
				columns.push({ id: mintColId(i + 1) });
			}
		}
	}

	// Preserve any unlisted cell columns deterministically so zero cell content is dropped.
	const extras = new Set<string>();
	for (const row of rows) {
		for (const cell of row.cells) {
			if (typeof cell.col === 'string' && cell.col && !seen.has(cell.col)) {
				extras.add(cell.col);
			}
		}
	}
	for (const extra of [...extras].sort()) {
		seen.add(extra);
		columns.push({ id: extra });
	}

	// Partition each row into matched-by-column vs unnamed/duplicate cells and
	// extend `columns` with deterministic extra IDs if any row has leftover cells.
	const partitioned = rows.map((row) => {
		const byCol = new Map<string, TCell>();
		const unnamed: TCell[] = [];
		for (const cell of row.cells) {
			if (typeof cell.col === 'string' && cell.col && !byCol.has(cell.col)) {
				byCol.set(cell.col, cell.ref);
			} else {
				unnamed.push(cell.ref);
			}
		}
		const freeSlots = columns.length - byCol.size;
		const leftover = Math.max(0, unnamed.length - freeSlots);
		return { byCol, unnamed, leftover };
	});

	let maxExtra = 0;
	for (const p of partitioned) {
		if (p.leftover > maxExtra) maxExtra = p.leftover;
	}
	for (let i = 0; i < maxExtra; i++) {
		columns.push({ id: mintColId(columns.length + 1) });
	}

	const plannedRows: (TCell | null)[][] = partitioned.map(({ byCol, unnamed }) => {
		let uIdx = 0;
		return columns.map((col) => byCol.get(col.id) ?? unnamed[uIdx++] ?? null);
	});

	return { kind: 'canonical', columns, rows: plannedRows };
};

const isActiveMark = (v: unknown): boolean => v !== undefined && v !== null && v !== false;

const shallowEqMarks = (a?: Marks, b?: Marks): boolean => {
	if (a === b) return true;
	if (!a || !b) return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const k of ka) {
		const va = a[k];
		const vb = b[k];
		if (va !== vb) {
			if (typeof va !== 'object' || typeof vb !== 'object' || va === null || vb === null)
				return false;
			if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
		}
	}
	return true;
};

export const classifySuggestionMarks = (
	raw: Marks | undefined,
	mode: 'reject' | 'accept' = 'reject'
): {
	action: 'none' | 'drop' | 'unwrap';
	stripKeys?: readonly ('suggestionInsert' | 'suggestionDelete')[];
} => {
	if (!raw) return { action: 'none' };
	const hasIns = isActiveMark(raw.suggestionInsert);
	const hasDel = isActiveMark(raw.suggestionDelete);
	if (!hasIns && !hasDel) return { action: 'none' };
	if (mode === 'accept') {
		if (hasDel) return { action: 'drop' };
		return { action: 'unwrap', stripKeys: ['suggestionInsert'] };
	}
	if (hasIns) return { action: 'drop' };
	return { action: 'unwrap', stripKeys: ['suggestionDelete'] };
};

export const stripSuggestionMarks = (
	raw: Marks,
	stripKeys: readonly ('suggestionInsert' | 'suggestionDelete')[]
): Marks | undefined => {
	const copy: Marks = {};
	let count = 0;
	for (const [k, v] of Object.entries(raw)) {
		if (stripKeys.includes(k as 'suggestionInsert' | 'suggestionDelete')) continue;
		if (v === undefined || v === null || v === false) continue;
		copy[k] = v;
		count++;
	}
	return count > 0 ? copy : undefined;
};

export const normalizeMarksObj = (
	raw: Marks | undefined
): { next: Marks | undefined; patch: Marks | null; changed: boolean } => {
	if (!raw) return { next: undefined, patch: null, changed: false };
	let changed = false;
	const next: Marks = {};
	const patch: Marks = {};
	for (const [k, v] of Object.entries(raw)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === 'color') {
			changed = true;
			if (raw.textColor === undefined) {
				next.textColor = v;
				patch.textColor = v;
			}
			patch.color = null;
			continue;
		}
		if (k === 'link' && typeof v === 'object' && v !== null && 'href' in v) {
			changed = true;
			const href = (v as { href?: unknown }).href;
			if (typeof href === 'string' && href) {
				next.link = href;
				patch.link = href;
			} else {
				patch.link = null;
			}
			continue;
		}
		next[k] = v;
	}
	if (!changed) return { next: raw, patch: null, changed: false };
	return {
		next: Object.keys(next).length ? next : undefined,
		patch: Object.keys(patch).length ? patch : null,
		changed: true
	};
};

export const resolveImageSrc = (
	src: unknown,
	blockId: string | undefined,
	options: V8MigrateOptions
): { changed: boolean; next: string | undefined } => {
	if (typeof src !== 'string' || !src) return { changed: false, next: undefined };
	if (options.mapImageSrc) {
		const mapped = options.mapImageSrc(src, blockId);
		return mapped === src ? { changed: false, next: src } : { changed: true, next: mapped };
	}
	if (options.clearUnsafeSvgImages !== false && SVG_DATA_URI_RE.test(src.trim())) {
		return { changed: true, next: undefined };
	}
	return { changed: false, next: src };
};

// ── JSON migration ────────────────────────────────────────────────────────

type AnyBlock = Record<string, unknown>;

const extractJsonRuns = (
	block: AnyBlock,
	options: V8MigrateOptions,
	report: MutableReport
): { runs: ContentRun[]; hadContentField: boolean } => {
	const rawRuns = Array.isArray(block.runs)
		? (block.runs as readonly unknown[])
		: Array.isArray(block.content)
			? (block.content as readonly unknown[])
			: [];
	const hadContentField = 'content' in block && !('runs' in block);
	if (hadContentField) report.touched = true;
	const suggestionMode = options.suggestions ?? 'reject';

	const runs: ContentRun[] = [];
	for (const item of rawRuns) {
		if (!item || typeof item !== 'object') continue;
		const rec = item as Record<string, unknown>;
		const isInline =
			rec.kind === 'inline' ||
			rec.atom === true ||
			(typeof rec.type === 'string' && !('text' in rec));
		if (isInline) {
			const sug = classifySuggestionMarks(rec.marks as Marks | undefined, suggestionMode);
			if (sug.action === 'drop') {
				report.suggestionsMigrated++;
				continue;
			}
			if (sug.action === 'unwrap') {
				report.suggestionsMigrated++;
			}
			if (rec.atom !== true) report.touched = true;
			let atomType = typeof rec.type === 'string' ? rec.type : '';
			const atomData =
				rec.data && typeof rec.data === 'object'
					? { ...(rec.data as Record<string, unknown>) }
					: {};
			let eqNormalized = false;
			if (atomType === 'inlineEquation') {
				atomType = 'equation';
				eqNormalized = true;
			}
			if (atomType === 'equation' && 'expression' in atomData) {
				if (typeof atomData.tex !== 'string' && typeof atomData.expression === 'string') {
					atomData.tex = atomData.expression;
				}
				delete atomData.expression;
				eqNormalized = true;
			}
			if (eqNormalized) report.equationsNormalized++;
			const atom: AtomRun = {
				atom: true,
				id: typeof rec.id === 'string' && rec.id ? rec.id : nextAtomId(),
				type: atomType,
				...(Object.keys(atomData).length ? { data: atomData } : {})
			};
			runs.push(atom);
			continue;
		}
		if (typeof rec.text === 'string') {
			const rawMarks = rec.marks as Marks | undefined;
			const sug = classifySuggestionMarks(rawMarks, suggestionMode);
			if (sug.action === 'drop') {
				report.suggestionsMigrated++;
				continue;
			}
			let marksForNorm = rawMarks;
			if (sug.action === 'unwrap') {
				report.suggestionsMigrated++;
				marksForNorm = stripSuggestionMarks(rawMarks!, sug.stripKeys!);
			}
			const norm = normalizeMarksObj(marksForNorm);
			if (norm.changed) report.marksNormalized++;
			const finalMarks = norm.next;
			const prev = runs[runs.length - 1];
			if (prev && !('atom' in prev) && shallowEqMarks(prev.marks, finalMarks)) {
				runs[runs.length - 1] = finalMarks
					? { text: prev.text + rec.text, marks: finalMarks }
					: { text: prev.text + rec.text };
			} else {
				runs.push(finalMarks ? { text: rec.text, marks: finalMarks } : { text: rec.text });
			}
		}
	}
	return { runs, hadContentField };
};

const plainTextOfJsonBlock = (block: AnyBlock): string => {
	const list = Array.isArray(block.runs)
		? block.runs
		: Array.isArray(block.content)
			? block.content
			: [];
	let out = '';
	for (const item of list) {
		if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
			out += (item as { text: string }).text;
		}
	}
	return out;
};

const migrateJsonBlock = (
	raw: AnyBlock,
	options: V8MigrateOptions,
	report: MutableReport
): BlockSpec => {
	const id = typeof raw.id === 'string' && raw.id ? raw.id : undefined;
	const rawType = typeof raw.type === 'string' && raw.type ? raw.type : 'paragraph';
	let type = TYPE_MAP[rawType] ?? rawType;
	if (type !== rawType) report.blocksConverted++;
	if (type === 'codeLine') {
		// Stray codeLine outside a code container degrades cleanly to a paragraph.
		type = 'paragraph';
		report.blocksConverted++;
	}

	const data: Record<string, unknown> =
		raw.data && typeof raw.data === 'object' ? { ...(raw.data as Record<string, unknown>) } : {};

	if (rawType === 'toggle-heading') {
		data.open = Boolean(data.open);
		if ('level' in data) delete data.level;
	}

	if (type === 'heading') {
		const num = normalizeHeadingLevel(data.level);
		if (num !== null) {
			data.level = num;
			report.touched = true;
		}
	}

	if (type === 'equation' && 'expression' in data) {
		if (typeof data.tex !== 'string' && typeof data.expression === 'string') {
			data.tex = data.expression;
		}
		delete data.expression;
		report.equationsNormalized++;
	}

	if (type === 'image' && typeof data.src === 'string') {
		const imgRes = resolveImageSrc(data.src, id, options);
		if (imgRes.changed) {
			if (imgRes.next === undefined) {
				delete data.src;
				report.imagesCleared++;
			} else {
				data.src = imgRes.next;
				report.touched = true;
			}
		}
	}

	const rawChildren = Array.isArray(raw.children) ? (raw.children as AnyBlock[]) : [];

	// v8 code container (code -> codeLine[]) -> v9 single-block code island
	if (type === 'code' && rawChildren.some((c) => c?.type === 'codeLine')) {
		const { runs: ownRuns } = extractJsonRuns(raw, options, report);
		const parts: string[] = [];
		const ownText = ownRuns.map((r) => ('atom' in r ? '' : r.text)).join('');
		if (ownText) parts.push(ownText);
		const nonCodeChildren: BlockSpec[] = [];
		for (const child of rawChildren) {
			if (child?.type === 'codeLine') parts.push(plainTextOfJsonBlock(child));
			else nonCodeChildren.push(migrateJsonBlock(child, options, report));
		}
		const joined = parts.join('\n');
		report.codeBlocksFlattened++;
		return {
			...(id ? { id } : {}),
			type: 'code',
			...(Object.keys(data).length ? { data } : {}),
			...(joined ? { runs: [{ text: joined }] } : {}),
			...(nonCodeChildren.length ? { children: nonCodeChildren } : {})
		};
	}

	// Table normalization: preserve canonical `number[]` or `{ id, width? }[]` tables;
	// normalize non-canonical object/cell-column tables into canonical `{ id, width? }[]`.
	if (type === 'table') {
		const rowInputs: TableRowInput<AnyBlock>[] = rawChildren.map((r) => ({
			cells: ((Array.isArray(r?.children) ? r.children : []) as AnyBlock[]).map((c) => {
				const cd = c?.data && typeof c.data === 'object' ? (c.data as AnyBlock) : undefined;
				return {
					ref: c,
					hasColKey: !!cd && 'column' in cd,
					col: cd?.column
				};
			})
		}));
		const plan = planTableMigration(data.columns, rowInputs);
		if (plan.kind === 'widths') {
			data.columns = plan.columns;
			report.tablesNormalized++;
		} else if (plan.kind === 'canonical') {
			data.columns = plan.columns;
			report.tablesNormalized++;
			const migratedRows: BlockSpec[] = rawChildren.map((row, ri) => {
				const rowId = typeof row?.id === 'string' && row.id ? row.id : undefined;
				const rowData =
					row?.data && typeof row.data === 'object' ? { ...(row.data as AnyBlock) } : undefined;
				const orderedCells: BlockSpec[] = plan.rows[ri]!.map((rawCell, ci) => {
					const colId = plan.columns[ci]!.id;
					if (!rawCell) return { type: 'tableCell', data: { column: colId } };
					const migrated = migrateJsonBlock(rawCell, options, report);
					return { ...migrated, data: { ...migrated.data, column: colId } };
				});
				return {
					...(rowId ? { id: rowId } : {}),
					type: 'tableRow',
					...(rowData && Object.keys(rowData).length ? { data: rowData } : {}),
					children: orderedCells
				};
			});
			return {
				...(id ? { id } : {}),
				type: 'table',
				...(Object.keys(data).length ? { data } : {}),
				...(migratedRows.length ? { children: migratedRows } : {})
			};
		} else if (Array.isArray(data.columns)) {
			data.columns = data.columns.map((c) =>
				c !== null && typeof c === 'object' ? { ...(c as Record<string, unknown>) } : c
			);
		}
	}

	// v8 columns / column normalization
	if (type === 'columns' && rawChildren.length > 0 && data.count !== rawChildren.length) {
		data.count = rawChildren.length;
		report.touched = true;
	}
	if (type === 'column' && 'weight' in data) {
		const w = Number(data.weight);
		if (data.width === undefined && Number.isFinite(w) && w > 0) {
			data.width = w;
		}
		delete data.weight;
		report.touched = true;
	}

	const { runs } = extractJsonRuns(raw, options, report);
	const children = rawChildren.map((c) => migrateJsonBlock(c, options, report));

	return {
		...(id ? { id } : {}),
		type,
		...(Object.keys(data).length ? { data } : {}),
		...(runs.length ? { runs } : {}),
		...(children.length ? { children } : {})
	};
};

/**
 * Pure, non-mutating, idempotent migration of a v8 `JSONDoc` (or mixed v8/v9
 * `JsonDoc`) into canonical v9 `JsonDoc`.
 */
export const migrateV8Json = (
	doc: JSONDoc | JsonDoc,
	options: V8MigrateOptions = {}
): { doc: JsonDoc; report: V8MigrateReport } => {
	const report = makeReport();
	const raw = doc as { data?: Record<string, unknown>; children?: readonly unknown[] };
	const children = (Array.isArray(raw?.children) ? raw.children : []).map((b) =>
		migrateJsonBlock((b ?? {}) as AnyBlock, options, report)
	);
	const out: JsonDoc = {
		...(raw?.data && typeof raw.data === 'object' ? { data: { ...raw.data } } : {}),
		children
	};
	return { doc: out, report: finalizeReport(report) };
};

/** Fast check: returns `true` if `doc` contains any v8 schema structures needing migration. */
export const needsV8JsonMigration = (
	doc: JSONDoc | JsonDoc,
	options: V8MigrateOptions = {}
): boolean => migrateV8Json(doc, options).report.changed;

export type { JSONBlock, JSONDoc, JSONInlineBlock, JSONText };
