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
import type { BlockId, BlockRecord, DocBackend, DocView, Marks, Op } from '../../core/types.js';
import { Y } from '../engine.js';
import type { EngineDoc, YDoc } from '../engine-api.js';
import { getMarkEdges, setMarkEdges } from '../text/marks.js';
import { indexOf } from '../text/runs.js';
import { createCrdtBackend } from './backend.js';
import {
	classifySuggestionMarks,
	finalizeReport,
	makeReport,
	normalizeHeadingLevel,
	normalizeMarksObj,
	planTableMigration,
	resolveImageSrc,
	stripSuggestionMarks,
	TYPE_MAP,
	type TableRowInput,
	type V8MigrateOptions,
	type V8MigrateReport
} from './migrate-json.js';

export {
	migrateV8Json,
	needsV8JsonMigration,
	type JSONBlock,
	type JSONDoc,
	type JSONInlineBlock,
	type JSONText,
	type V8MigrateOptions,
	type V8MigrateReport
} from './migrate-json.js';

// ── Live DocBackend & YDoc migration ──────────────────────────────────────

const planBackendMigration = (
	doc: DocView,
	options: V8MigrateOptions
): { ops: Op[]; report: V8MigrateReport } => {
	const report = makeReport();
	const ops: Op[] = [];
	const removedIds = new Set<BlockId>();
	const flattenedCodeIds = new Set<BlockId>();
	const suggestionMode = options.suggestions ?? 'reject';

	const filterCodeRuns = (bid: BlockId): { text: string; hadSug: boolean } => {
		const runs = doc.block(bid)?.runs ?? [];
		let text = '';
		let hadSug = false;
		for (const run of runs) {
			const marks = 'atom' in run ? (run as { marks?: Marks }).marks : run.marks;
			const sug = classifySuggestionMarks(marks, suggestionMode);
			if (sug.action === 'drop') {
				report.suggestionsMigrated++;
				hadSug = true;
				continue;
			}
			if (sug.action === 'unwrap') {
				report.suggestionsMigrated++;
				hadSug = true;
			}
			if (!('atom' in run)) text += run.text;
		}
		return { text, hadSug };
	};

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
		const { text: ownFiltered, hadSug: ownHadSug } = filterCodeRuns(id);
		if (ownFiltered) parts.push(ownFiltered);
		for (const cid of codeLineIds) {
			parts.push(filterCodeRuns(cid).text);
			removedIds.add(cid);
		}
		const joined = parts.join('\n');
		if (ownText && (ownFiltered !== ownText || ownHadSug)) {
			ops.push({ op: 'splice', block: id, offset: 0, del: ownText.length, ins: joined });
		} else if (ownText) {
			const tail = joined.slice(ownText.length);
			if (tail) ops.push({ op: 'splice', block: id, offset: ownText.length, del: 0, ins: tail });
		} else if (joined) {
			ops.push({ op: 'splice', block: id, offset: 0, del: 0, ins: joined });
		}
		ops.push({ op: 'remove', ids: codeLineIds, promote: false });
		flattenedCodeIds.add(id);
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
		const hasTypeChange = nextType !== rawType;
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
			const rowInputs: TableRowInput<BlockId>[] = rows.map((rid) => ({
				cells: doc.children(rid).map((cid) => {
					const cd = doc.block(cid)?.data;
					return {
						ref: cid,
						hasColKey: !!cd && 'column' in cd,
						col: cd?.column
					};
				})
			}));
			const plan = planTableMigration(blk.data.columns, rowInputs);
			if (plan.kind === 'widths') {
				patchData.columns = plan.columns;
				hasDataPatch = true;
				report.tablesNormalized++;
			} else if (plan.kind === 'canonical') {
				patchData.columns = plan.columns;
				hasDataPatch = true;
				report.tablesNormalized++;

				for (let ri = 0; ri < rows.length; ri++) {
					const rid = rows[ri]!;
					const cellIds = doc.children(rid);
					const desiredSlots = plan.rows[ri]!;
					const existingOrder = desiredSlots.filter((x): x is BlockId => x !== null);
					const needsReorder =
						existingOrder.length === cellIds.length
							? existingOrder.some((cid, i) => cellIds[i] !== cid)
							: existingOrder.length > 0;
					if (needsReorder) {
						ops.push({ op: 'move', ids: existingOrder, parent: rid, index: 0 });
					}
					for (let ci = 0; ci < desiredSlots.length; ci++) {
						const colId = plan.columns[ci]!.id;
						const cid = desiredSlots[ci];
						if (cid === null) {
							ops.push({
								op: 'insert',
								parent: rid,
								index: ci,
								blocks: [{ id: nextId('b'), type: 'tableCell', data: { column: colId } }]
							});
						} else if (doc.block(cid)?.data.column !== colId) {
							ops.push({ op: 'patch', target: cid, data: { column: colId } });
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

		// Inline atoms & marks on runs (skip code containers already flattened in Pass 1)
		if (!flattenedCodeIds.has(id)) {
			const nonShrinkOps: Op[] = [];
			const dropSpans: Array<{ offset: number; len: number }> = [];
			let offset = 0;
			for (const run of blk.runs) {
				if ('atom' in run) {
					const atomMarks = (run as { marks?: Marks }).marks;
					const sug = classifySuggestionMarks(atomMarks, suggestionMode);
					if (sug.action === 'drop') {
						report.suggestionsMigrated++;
						dropSpans.push({ offset, len: 1 });
						offset += 1;
						continue;
					}
					const isLegacyEq =
						run.type === 'inlineEquation' ||
						(run.type === 'equation' && 'expression' in (run.data ?? {}));
					if (sug.action === 'unwrap' || isLegacyEq) {
						if (sug.action === 'unwrap') report.suggestionsMigrated++;
						let nextAtomType = run.type;
						const nextAtomData = { ...(run.data ?? {}) };
						if (isLegacyEq) {
							nextAtomType = 'equation';
							if (
								typeof nextAtomData.tex !== 'string' &&
								typeof nextAtomData.expression === 'string'
							) {
								nextAtomData.tex = nextAtomData.expression;
							}
							delete nextAtomData.expression;
							report.equationsNormalized++;
						}
						nonShrinkOps.push({
							op: 'splice',
							block: id,
							offset,
							del: 1,
							ins: {
								id: run.id,
								type: nextAtomType,
								...(Object.keys(nextAtomData).length ? { data: nextAtomData } : {})
							}
						});
					}
					offset += 1;
					continue;
				}
				const len = run.text.length;
				const sug = classifySuggestionMarks(run.marks, suggestionMode);
				if (sug.action === 'drop') {
					if (len > 0) {
						dropSpans.push({ offset, len });
						report.suggestionsMigrated++;
					}
					offset += len;
					continue;
				}
				let marksForNorm = run.marks;
				const formatPatch: Marks = {};
				let hasFormatPatch = false;
				if (sug.action === 'unwrap' && len > 0) {
					report.suggestionsMigrated++;
					marksForNorm = stripSuggestionMarks(run.marks!, sug.stripKeys!);
					for (const k of sug.stripKeys!) formatPatch[k] = null;
					hasFormatPatch = true;
				}
				const norm = normalizeMarksObj(marksForNorm);
				if (norm.changed && norm.patch && len > 0) {
					Object.assign(formatPatch, norm.patch);
					hasFormatPatch = true;
					report.marksNormalized++;
				}
				if (hasFormatPatch && len > 0) {
					nonShrinkOps.push({
						op: 'format',
						block: id,
						offset,
						len,
						marks: formatPatch
					});
				}
				offset += len;
			}
			for (const op of nonShrinkOps) ops.push(op);
			for (let i = dropSpans.length - 1; i >= 0; i--) {
				const span = dropSpans[i]!;
				ops.push({ op: 'splice', block: id, offset: span.offset, del: span.len, ins: '' });
			}
		}
	}

	return { ops, report: finalizeReport(report) };
};

const ydocOf = (doc: DocView): YDoc | undefined =>
	'ydoc' in doc && (doc as { ydoc?: unknown }).ydoc ? (doc as { ydoc: YDoc }).ydoc : undefined;

const needsYDocDirect = (ydoc: YDoc, options: V8MigrateOptions): boolean => {
	const eng = ydoc as unknown as EngineDoc;
	const prevEdges = getMarkEdges(eng);
	const backend = createCrdtBackend({ ydoc, semantics: {} });
	try {
		return planBackendMigration(backend, options).ops.length > 0;
	} finally {
		backend.destroy();
		setMarkEdges(eng, prevEdges);
	}
};

/** Fast check: returns `true` if a live `DocView` / `DocBackend` holds any v8 structures. */
export const needsV8BackendMigration = (doc: DocView, options: V8MigrateOptions = {}): boolean => {
	const ydoc = ydocOf(doc);
	if (ydoc && hasV8RoleProjection(ydoc)) {
		const scratch = new Y.Doc();
		try {
			Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
			return needsYDocDirect(scratch, options);
		} finally {
			scratch.destroy();
		}
	}
	return planBackendMigration(doc, options).ops.length > 0;
};

/**
 * Migrate any live v9 `DocBackend` (local or CRDT) from v8 block/data/mark
 * shapes to canonical v9 in a single atomic, idempotent commit.
 */
export const migrateV8Backend = (
	backend: DocBackend,
	options: V8MigrateOptions = {}
): V8MigrateReport => {
	const ydoc = ydocOf(backend);
	if (ydoc && hasV8RoleProjection(ydoc)) {
		return migrateV8Doc(ydoc, options);
	}
	const { ops, report } = planBackendMigration(backend, options);
	if (ops.length > 0) {
		backend.stopCapturing();
		backend.commit(ops, options.origin ?? 'v8-migrate');
		backend.stopCapturing();
	}
	return report;
};

const migrateYDocDirect = (ydoc: YDoc, options: V8MigrateOptions): V8MigrateReport => {
	const eng = ydoc as unknown as EngineDoc;
	const prevEdges = getMarkEdges(eng);
	const backend = createCrdtBackend({ ydoc, semantics: {} });
	try {
		return migrateV8Backend(backend, options);
	} finally {
		backend.destroy();
		setMarkEdges(eng, prevEdges);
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
