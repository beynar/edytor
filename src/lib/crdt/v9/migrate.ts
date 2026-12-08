/**
 * Idempotent Edytor v8 → v9 document migration utilities (`edytor/migrate`).
 *
 * DOM-free, Svelte-free, and Cloudflare Worker-safe:
 * - {@link migrateV8Json} / {@link needsV8JsonMigration} — convert v8 `JSONDoc`
 *   (`content`, `bulleted-list-item`, `todo-item`, `code`/`codeLine`, v8 tables,
 *   equations, marks) into canonical v9 `JsonDoc`.
 * - {@link migrateV8Backend} / {@link needsV8BackendMigration} — migrate any
 *   live v9 `DocBackend` (local or CRDT) in a single atomic transaction.
 * - {@link migrateV8Doc} — migrate a vendored Yjs v14 `YDoc` (IndexedDB,
 *   Cloudflare Durable Object room, or Node script) in place.
 */
import { nextId } from '../../core/local.js';
import type {
	AtomRun,
	BlockId,
	BlockRecord,
	BlockSpec,
	ContentRun,
	DocBackend,
	DocView,
	JsonDoc,
	Marks,
	Op
} from '../../core/types.js';
import type { JSONBlock, JSONDoc, JSONInlineBlock, JSONText } from '../../utils/json.js';
import { Y } from '../engine.js';
import type { EngineDoc, YDoc } from '../engine-api.js';
import { indexOf } from '../text/runs.js';
import { createCrdtBackend } from './backend.js';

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
};

type MutableReport = {
	blocksConverted: number;
	codeBlocksFlattened: number;
	tablesNormalized: number;
	equationsNormalized: number;
	marksNormalized: number;
	imagesCleared: number;
	touched: boolean;
};

const TYPE_MAP: Record<string, string> = {
	'bulleted-list-item': 'bullet',
	'numbered-list-item': 'ordered',
	'todo-item': 'todo',
	'toggle-heading': 'toggle'
};

const SVG_DATA_URI_RE = /^data:image\/svg\+xml\b/i;

const makeReport = (): MutableReport => ({
	blocksConverted: 0,
	codeBlocksFlattened: 0,
	tablesNormalized: 0,
	equationsNormalized: 0,
	marksNormalized: 0,
	imagesCleared: 0,
	touched: false
});

const finalizeReport = (r: MutableReport): V8MigrateReport => ({
	changed:
		r.touched ||
		r.blocksConverted > 0 ||
		r.codeBlocksFlattened > 0 ||
		r.tablesNormalized > 0 ||
		r.equationsNormalized > 0 ||
		r.marksNormalized > 0 ||
		r.imagesCleared > 0,
	blocksConverted: r.blocksConverted,
	codeBlocksFlattened: r.codeBlocksFlattened,
	tablesNormalized: r.tablesNormalized,
	equationsNormalized: r.equationsNormalized,
	marksNormalized: r.marksNormalized,
	imagesCleared: r.imagesCleared
});

const normalizeHeadingLevel = (raw: unknown): 1 | 2 | 3 | null => {
	if (raw === 'h1') return 1;
	if (raw === 'h2') return 2;
	if (raw === 'h3') return 3;
	return null;
};

const isV8TableColumns = (raw: unknown): raw is readonly Record<string, unknown>[] =>
	Array.isArray(raw) && raw.some((item) => item !== null && typeof item === 'object');

const parseV8TableColumns = (
	raw: readonly Record<string, unknown>[]
): { ids: string[]; widths: number[] | undefined } => {
	const ids: string[] = [];
	const seen = new Set<string>();
	const widths: number[] = [];
	let hasExplicitWidth = false;
	for (let i = 0; i < raw.length; i++) {
		const entry = raw[i];
		const id =
			entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id
				? entry.id
				: `c${i + 1}`;
		if (seen.has(id)) continue;
		seen.add(id);
		ids.push(id);
		const w = entry && typeof entry === 'object' ? Number(entry.width) : NaN;
		if (Number.isFinite(w) && w > 0) {
			hasExplicitWidth = true;
			widths.push(Math.max(60, Math.round(w)));
		} else {
			widths.push(120);
		}
	}
	return { ids, widths: hasExplicitWidth ? widths : undefined };
};

const normalizeMarksObj = (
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

const resolveImageSrc = (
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
	report: MutableReport
): { runs: ContentRun[]; hadContentField: boolean } => {
	const rawRuns = Array.isArray(block.runs)
		? (block.runs as readonly unknown[])
		: Array.isArray(block.content)
			? (block.content as readonly unknown[])
			: [];
	const hadContentField = 'content' in block && !('runs' in block);
	if (hadContentField) report.touched = true;

	const runs: ContentRun[] = [];
	for (const item of rawRuns) {
		if (!item || typeof item !== 'object') continue;
		const rec = item as Record<string, unknown>;
		const isInline =
			rec.kind === 'inline' ||
			rec.atom === true ||
			(typeof rec.type === 'string' && !('text' in rec));
		if (isInline) {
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
				id: typeof rec.id === 'string' && rec.id ? rec.id : nextId('a'),
				type: atomType,
				...(Object.keys(atomData).length ? { data: atomData } : {})
			};
			runs.push(atom);
			continue;
		}
		if (typeof rec.text === 'string') {
			const norm = normalizeMarksObj(rec.marks as Marks | undefined);
			if (norm.changed) report.marksNormalized++;
			runs.push(norm.next ? { text: rec.text, marks: norm.next } : { text: rec.text });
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

const stripColumnData = (mc: BlockSpec): BlockSpec => {
	if (!mc.data || !('column' in mc.data)) return mc;
	const nextData = { ...mc.data };
	delete nextData.column;
	const { data: _old, ...rest } = mc;
	return Object.keys(nextData).length ? { ...rest, data: nextData } : rest;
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
		const { runs: ownRuns } = extractJsonRuns(raw, report);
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

	// v8 table (data.columns: { id, width? }[], cells with data.column) -> v9 rectangular table
	if (type === 'table') {
		const hasObjCols = isV8TableColumns(data.columns);
		const anyCellHasCol = rawChildren.some(
			(r) =>
				Array.isArray(r?.children) &&
				(r.children as AnyBlock[]).some(
					(c) => c?.data && typeof c.data === 'object' && 'column' in (c.data as AnyBlock)
				)
		);
		if (hasObjCols || anyCellHasCol) {
			const parsed = hasObjCols
				? parseV8TableColumns(data.columns as readonly Record<string, unknown>[])
				: { ids: [] as string[], widths: undefined };
			const colOrder = [...parsed.ids];
			const seen = new Set(colOrder);
			// Preserve any unlisted cell columns deterministically so zero cell content is dropped.
			const extras = new Set<string>();
			for (const r of rawChildren) {
				for (const c of (Array.isArray(r?.children) ? r.children : []) as AnyBlock[]) {
					const col =
						c?.data && typeof c.data === 'object' ? (c.data as AnyBlock).column : undefined;
					if (typeof col === 'string' && col && !seen.has(col)) extras.add(col);
				}
			}
			for (const extra of [...extras].sort()) colOrder.push(extra);

			const migratedRows = rawChildren.map((row) => {
				const rowId = typeof row?.id === 'string' && row.id ? row.id : undefined;
				const rowData =
					row?.data && typeof row.data === 'object' ? { ...(row.data as AnyBlock) } : undefined;
				const cells = (Array.isArray(row?.children) ? row.children : []) as AnyBlock[];
				if (!colOrder.length) {
					return {
						...(rowId ? { id: rowId } : {}),
						type: 'tableRow',
						...(rowData && Object.keys(rowData).length ? { data: rowData } : {}),
						children: cells.map((c) => stripColumnData(migrateJsonBlock(c, options, report)))
					};
				}
				const byCol = new Map<string, AnyBlock>();
				const unnamed: AnyBlock[] = [];
				for (const c of cells) {
					const col =
						c?.data && typeof c.data === 'object' ? (c.data as AnyBlock).column : undefined;
					if (typeof col === 'string' && col && !byCol.has(col)) byCol.set(col, c);
					else unnamed.push(c);
				}
				let uIdx = 0;
				const orderedCells: BlockSpec[] = colOrder.map((colId) => {
					const rawCell = byCol.get(colId) ?? unnamed[uIdx++];
					if (!rawCell) return { type: 'tableCell' };
					return stripColumnData(migrateJsonBlock(rawCell, options, report));
				});
				while (uIdx < unnamed.length) {
					orderedCells.push(stripColumnData(migrateJsonBlock(unnamed[uIdx++]!, options, report)));
				}
				return {
					...(rowId ? { id: rowId } : {}),
					type: 'tableRow',
					...(rowData && Object.keys(rowData).length ? { data: rowData } : {}),
					children: orderedCells
				};
			});

			if (parsed.widths) data.columns = parsed.widths;
			else delete data.columns;

			report.tablesNormalized++;
			return {
				...(id ? { id } : {}),
				type: 'table',
				...(Object.keys(data).length ? { data } : {}),
				...(migratedRows.length ? { children: migratedRows } : {})
			};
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

	const { runs } = extractJsonRuns(raw, report);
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

// ── Live DocBackend & YDoc migration ──────────────────────────────────────

const planBackendMigration = (
	doc: DocView,
	options: V8MigrateOptions
): { ops: Op[]; report: V8MigrateReport } => {
	const report = makeReport();
	const ops: Op[] = [];
	const removedIds = new Set<BlockId>();

	const walkIds = doc.order();

	// Pass 1: code containers (`code` -> `codeLine[]`) so removed codeLines are skipped later
	for (const id of walkIds) {
		const blk = doc.block(id);
		if (!blk || blk.type !== 'code') continue;
		const kids = doc.children(id);
		const codeLineIds = kids.filter((cid) => doc.block(cid)?.type === 'codeLine');
		if (!codeLineIds.length) continue;

		const parts: string[] = [];
		const ownText = doc.textOf(id);
		if (ownText) parts.push(ownText);
		for (const cid of codeLineIds) {
			parts.push(doc.textOf(cid));
			removedIds.add(cid);
		}
		const joined = parts.join('\n');
		if (ownText) {
			const tail = joined.slice(ownText.length);
			if (tail) ops.push({ op: 'splice', block: id, offset: ownText.length, del: 0, ins: tail });
		} else if (joined) {
			ops.push({ op: 'splice', block: id, offset: 0, del: 0, ins: joined });
		}
		ops.push({ op: 'remove', ids: codeLineIds, promote: false });
		report.codeBlocksFlattened++;
	}

	// Pass 2: block types, metadata, tables, columns, equations, marks, images
	for (const id of walkIds) {
		if (removedIds.has(id)) continue;
		const blk: BlockRecord | undefined = doc.block(id);
		if (!blk) continue;

		const rawType = blk.type;
		let nextType = TYPE_MAP[rawType] ?? rawType;
		if (nextType === 'codeLine') nextType = 'paragraph';

		const patchData: Record<string, unknown> = {};
		let hasTypeChange = nextType !== rawType;
		let hasDataPatch = false;

		if (hasTypeChange) report.blocksConverted++;

		if (rawType === 'toggle-heading') {
			patchData.open = Boolean(blk.data.open);
			if ('level' in blk.data) patchData.level = undefined;
			hasDataPatch = true;
		}

		if (nextType === 'heading') {
			const num = normalizeHeadingLevel(blk.data.level);
			if (num !== null) {
				patchData.level = num;
				hasDataPatch = true;
				report.touched = true;
			}
		}

		if (nextType === 'equation' && 'expression' in blk.data) {
			if (typeof blk.data.tex !== 'string' && typeof blk.data.expression === 'string') {
				patchData.tex = blk.data.expression;
			}
			patchData.expression = undefined;
			hasDataPatch = true;
			report.equationsNormalized++;
		}

		if (nextType === 'image' && typeof blk.data.src === 'string') {
			const imgRes = resolveImageSrc(blk.data.src, id, options);
			if (imgRes.changed) {
				patchData.src = imgRes.next;
				hasDataPatch = true;
				if (imgRes.next === undefined) report.imagesCleared++;
				else report.touched = true;
			}
		}

		if (nextType === 'columns') {
			const cols = doc.children(id);
			if (cols.length > 0 && blk.data.count !== cols.length) {
				patchData.count = cols.length;
				hasDataPatch = true;
				report.touched = true;
			}
		}

		if (nextType === 'column' && 'weight' in blk.data) {
			const w = Number(blk.data.weight);
			if (blk.data.width === undefined && Number.isFinite(w) && w > 0) {
				patchData.width = w;
			}
			patchData.weight = undefined;
			hasDataPatch = true;
			report.touched = true;
		}

		if (nextType === 'table') {
			const rows = doc.children(id);
			const hasObjCols = isV8TableColumns(blk.data.columns);
			const anyCellHasCol = rows.some((rid) =>
				doc.children(rid).some((cid) => 'column' in (doc.block(cid)?.data ?? {}))
			);
			if (hasObjCols || anyCellHasCol) {
				const parsed = hasObjCols
					? parseV8TableColumns(blk.data.columns as readonly Record<string, unknown>[])
					: { ids: [] as string[], widths: undefined };
				const colOrder = [...parsed.ids];
				const seen = new Set(colOrder);
				const extras = new Set<string>();
				for (const rid of rows) {
					for (const cid of doc.children(rid)) {
						const col = doc.block(cid)?.data.column;
						if (typeof col === 'string' && col && !seen.has(col)) extras.add(col);
					}
				}
				for (const extra of [...extras].sort()) colOrder.push(extra);

				patchData.columns = parsed.widths;
				hasDataPatch = true;
				report.tablesNormalized++;

				for (const rid of rows) {
					const cellIds = doc.children(rid);
					if (colOrder.length > 0) {
						const byCol = new Map<string, BlockId>();
						const unnamed: BlockId[] = [];
						for (const cid of cellIds) {
							const col = doc.block(cid)?.data.column;
							if (typeof col === 'string' && col && !byCol.has(col)) byCol.set(col, cid);
							else unnamed.push(cid);
						}
						let uIdx = 0;
						const desiredSlots: (BlockId | null)[] = colOrder.map(
							(colId) => byCol.get(colId) ?? unnamed[uIdx++] ?? null
						);
						const existingOrder = [
							...desiredSlots.filter((x): x is BlockId => x !== null),
							...unnamed.slice(uIdx)
						];
						const needsReorder =
							existingOrder.length === cellIds.length
								? existingOrder.some((cid, i) => cellIds[i] !== cid)
								: existingOrder.length > 0;
						if (needsReorder) {
							ops.push({ op: 'move', ids: existingOrder, parent: rid, index: 0 });
						}
						for (let ci = 0; ci < desiredSlots.length; ci++) {
							if (desiredSlots[ci] === null) {
								ops.push({
									op: 'insert',
									parent: rid,
									index: ci,
									blocks: [{ id: nextId('b'), type: 'tableCell' }]
								});
							}
						}
					}
					for (const cid of cellIds) {
						if ('column' in (doc.block(cid)?.data ?? {})) {
							ops.push({ op: 'patch', target: cid, data: { column: undefined } });
						}
					}
				}
			}
		}

		if (hasTypeChange || hasDataPatch) {
			ops.push({
				op: 'patch',
				target: id,
				...(hasTypeChange ? { type: nextType } : {}),
				...(hasDataPatch ? { data: patchData } : {})
			});
		}

		// Inline atoms & marks on runs (skip code blocks whose raw text is unformatted)
		if (nextType !== 'code') {
			let offset = 0;
			for (const run of blk.runs) {
				if ('atom' in run) {
					const isLegacyEq =
						run.type === 'inlineEquation' ||
						(run.type === 'equation' && 'expression' in (run.data ?? {}));
					if (isLegacyEq) {
						const nextData = { ...(run.data ?? {}) };
						if (typeof nextData.tex !== 'string' && typeof nextData.expression === 'string') {
							nextData.tex = nextData.expression;
						}
						delete nextData.expression;
						ops.push({
							op: 'splice',
							block: id,
							offset,
							del: 1,
							ins: { id: run.id, type: 'equation', data: nextData }
						});
						report.equationsNormalized++;
					}
					offset += 1;
					continue;
				}
				const norm = normalizeMarksObj(run.marks);
				if (norm.changed && norm.patch && run.text.length > 0) {
					ops.push({
						op: 'format',
						block: id,
						offset,
						len: run.text.length,
						marks: norm.patch
					});
					report.marksNormalized++;
				}
				offset += run.text.length;
			}
		}
	}

	return { ops, report: finalizeReport(report) };
};

/** Fast check: returns `true` if a live `DocView` / `DocBackend` holds any v8 structures. */
export const needsV8BackendMigration = (doc: DocView, options: V8MigrateOptions = {}): boolean =>
	planBackendMigration(doc, options).ops.length > 0;

/**
 * Migrate any live v9 `DocBackend` (local or CRDT) from v8 block/data/mark
 * shapes to canonical v9 in a single atomic, idempotent commit.
 */
export const migrateV8Backend = (
	backend: DocBackend,
	options: V8MigrateOptions = {}
): V8MigrateReport => {
	const { ops, report } = planBackendMigration(backend, options);
	if (ops.length > 0) {
		backend.stopCapturing();
		backend.commit(ops, options.origin ?? 'v8-migrate');
		backend.stopCapturing();
	}
	return report;
};

const migrateYDocDirect = (ydoc: YDoc, options: V8MigrateOptions): V8MigrateReport => {
	const backend = createCrdtBackend({ ydoc });
	try {
		return migrateV8Backend(backend, options);
	} finally {
		backend.destroy();
	}
};

const hasV8RoleProjection = (ydoc: YDoc): boolean => {
	const idx = indexOf(ydoc as unknown as EngineDoc);
	const v = idx.view();
	for (const id of v.blocks.keys()) {
		if (idx.displayType(id) !== undefined || idx.dissolved(id)) return true;
		const p = v.placements.get(id)?.parent ?? null;
		if (p !== null && (v.own.sheds?.(p, id) || v.own.slotRank?.(p, id, '') !== undefined)) {
			return true;
		}
	}
	return false;
};

/**
 * Migrate a vendored Yjs v14 `YDoc` (e.g. from IndexedDB or a Cloudflare
 * Durable Object room) in place from v8 block/data/mark shapes to v9.
 */
export const migrateV8Doc = (ydoc: YDoc, options: V8MigrateOptions = {}): V8MigrateReport => {
	// If a live v8 EdytorDocument installed display roles on this YDoc, its
	// projection filters/reorders table cells and masks raw block types. Run the
	// migration against an unprojected scratch doc and apply only the delta back.
	if (hasV8RoleProjection(ydoc)) {
		const sv = Y.encodeStateVector(ydoc);
		const scratch = new Y.Doc();
		try {
			Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
			const report = migrateYDocDirect(scratch, options);
			if (report.changed) {
				Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(scratch, sv), options.origin ?? 'v8-migrate');
			}
			return report;
		} finally {
			scratch.destroy();
		}
	}
	return migrateYDocDirect(ydoc, options);
};

export type { JSONBlock, JSONDoc, JSONInlineBlock, JSONText };
