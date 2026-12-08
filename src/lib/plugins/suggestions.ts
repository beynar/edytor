import { nextId, portsOf, runLen } from '../core/local.js';
import { caret, isCollapsed } from '../core/selection.js';
import type {
	Anchor,
	BlockId,
	Editor,
	Marks,
	Op,
	Plugin,
	Point,
	TextRun,
	Tx
} from '../core/types.js';

export const SUGGESTION_INSERT_MARK = 'suggestionInsert';
export const SUGGESTION_DELETE_MARK = 'suggestionDelete';
export const SUGGESTION_ORIGIN = 'suggestion';

export type SuggestionAuthor = {
	readonly id: string;
	readonly name: string;
	readonly color?: string;
};

export type SuggestionKind = 'insert' | 'delete' | 'replace';
export type SuggestionMode = 'local' | 'tracked';

export type Suggestion = {
	readonly id: string;
	readonly mode: SuggestionMode;
	readonly kind: SuggestionKind;
	readonly blockId: BlockId;
	readonly offset: number;
	readonly content: string;
	readonly deletedText?: string;
	readonly replaceLength?: number;
	readonly author?: SuggestionAuthor;
	readonly streaming?: boolean;
	readonly meta?: Record<string, unknown>;
};

export type AddSuggestionOptions = {
	id?: string;
	replaceLength?: number;
	author?: SuggestionAuthor;
	streaming?: boolean;
	meta?: Record<string, unknown>;
};

export type SuggestionsState = {
	readonly suggesting: boolean;
	readonly items: readonly Suggestion[];
};

export type SuggestionsControllerOptions = {
	suggesting?: boolean;
	author?: SuggestionAuthor;
};

export type SuggestionsController = {
	suggesting: boolean;
	readonly state: SuggestionsState;
	add(at: Point, content: string, opts?: AddSuggestionOptions): Suggestion;
	update(id: string, content: string): boolean;
	append(id: string, chunk: string): boolean;
	accept(id: string): boolean;
	reject(id: string): boolean;
	acceptAll(): boolean;
	rejectAll(): boolean;
	list(): readonly Suggestion[];
	get(id: string): Suggestion | undefined;
	subscribe(fn: (state: SuggestionsState) => void): () => void;
	destroy(): void;
};

type SuggestionBridge = {
	suggesting: boolean;
	author?: SuggestionAuthor;
};

const getBridge = (editor: Editor): SuggestionBridge =>
	(portsOf(editor.keymap).sugBridge as SuggestionBridge | undefined) ??
	((portsOf(editor.keymap).sugBridge = { suggesting: false }) as SuggestionBridge);

const stripSuggestionMarks = (marks?: Marks): Marks => {
	const out: Marks = { ...(marks ?? {}) };
	delete out[SUGGESTION_INSERT_MARK];
	delete out[SUGGESTION_DELETE_MARK];
	return out;
};

type TrackedSeg = {
	readonly blockId: BlockId;
	readonly offset: number;
	readonly len: number;
	readonly kind: 'insert' | 'delete';
	readonly id: string;
	readonly text: string;
};

/** Scan a single block for runs carrying `suggestionInsert` or `suggestionDelete` marks. */
const scanBlockTracked = (editor: Editor, blockId: BlockId): TrackedSeg[] => {
	const blk = editor.doc.block(blockId);
	if (!blk) return [];
	const segs: TrackedSeg[] = [];
	let pos = 0;
	for (const run of blk.runs) {
		const len = runLen(run);
		if (!('atom' in run)) {
			const m = (run as TextRun).marks;
			const insId = m?.[SUGGESTION_INSERT_MARK];
			const delId = m?.[SUGGESTION_DELETE_MARK];
			if (typeof insId === 'string' && insId) {
				segs.push({ blockId, offset: pos, len, kind: 'insert', id: insId, text: run.text });
			}
			if (typeof delId === 'string' && delId) {
				segs.push({ blockId, offset: pos, len, kind: 'delete', id: delId, text: run.text });
			}
		}
		pos += len;
	}
	return segs;
};

/** Aggregate tracked mark segments into logical `Suggestion` items in document order. */
const aggregateTracked = (segs: readonly TrackedSeg[]): Suggestion[] => {
	const byId = new Map<
		string,
		{
			id: string;
			blockId: BlockId;
			offset: number;
			insertText: string;
			deleteText: string;
			hasInsert: boolean;
			hasDelete: boolean;
		}
	>();

	for (const seg of segs) {
		let rec = byId.get(seg.id);
		if (!rec) {
			rec = {
				id: seg.id,
				blockId: seg.blockId,
				offset: seg.offset,
				insertText: '',
				deleteText: '',
				hasInsert: false,
				hasDelete: false
			};
			byId.set(seg.id, rec);
		}
		if (seg.kind === 'insert') {
			rec.hasInsert = true;
			rec.insertText += seg.text;
		} else {
			rec.hasDelete = true;
			rec.deleteText += seg.text;
		}
	}

	const out: Suggestion[] = [];
	for (const rec of byId.values()) {
		const kind: SuggestionKind =
			rec.hasInsert && rec.hasDelete ? 'replace' : rec.hasInsert ? 'insert' : 'delete';
		out.push({
			id: rec.id,
			mode: 'tracked',
			kind,
			blockId: rec.blockId,
			offset: rec.offset,
			content: rec.insertText,
			...(rec.hasDelete ? { deletedText: rec.deleteText } : {})
		});
	}
	return out;
};

/** Intercept edits in `onBeforeCommit` when `suggesting` mode is active (vetoes non-tracked structural ops). */
const rewriteSuggestingTx = (editor: Editor, tx: Tx): boolean | void => {
	let hasMut = false;
	let hasIns = false;
	for (const o of tx.ops) {
		if (o.op === 'splice') {
			hasMut = true;
			if (o.ins !== undefined) hasIns = true;
		} else if (o.op === 'remove') hasMut = true;
		else if (o.op !== 'format' && o.op !== 'merge') return false;
	}
	if (!hasMut) return tx.ops.some((o) => o.op === 'merge') ? false : undefined;

	const preSel = editor.selection;
	const rewritten: Op[] = [];
	const shiftByBlock = new Map<BlockId, number>();
	let txSharedId: string | null = null;
	const ensureTxId = () => (txSharedId ??= nextId('s'));
	const strMark = (m: Marks | undefined, k: string) =>
		typeof m?.[k] === 'string' && m[k] ? (m[k] as string) : '';
	let firstPureDelete: { block: BlockId; offset: number } | null = null;

	const markRangeDeleted = (blockId: BlockId, rangeStart: number, rangeEnd: number): number => {
		const blk = tx.doc.block(blockId);
		if (!blk || rangeEnd <= rangeStart) return 0;
		let actualDeleted = 0;
		let kept = 0;
		let pos = 0;
		for (const run of blk.runs) {
			const len = runLen(run);
			const end = pos + len;
			if (end > rangeStart && pos < rangeEnd) {
				const segStart = Math.max(pos, rangeStart);
				const segLen = Math.min(end, rangeEnd) - segStart;
				const tr = 'atom' in run ? null : (run as TextRun);
				if (!tr || strMark(tr.marks, SUGGESTION_INSERT_MARK)) {
					rewritten.push({
						op: 'splice',
						block: blockId,
						offset: segStart - actualDeleted,
						del: segLen
					});
					actualDeleted += segLen;
				} else {
					const delId =
						txSharedId ?? ((!hasIns && strMark(tr.marks, SUGGESTION_DELETE_MARK)) || ensureTxId());
					rewritten.push({
						op: 'format',
						block: blockId,
						offset: segStart - actualDeleted,
						len: segLen,
						marks: { [SUGGESTION_DELETE_MARK]: delId }
					});
					kept += segLen;
				}
			}
			if ((pos = end) >= rangeEnd) break;
		}
		return kept;
	};

	for (const op of tx.ops) {
		if (op.op === 'merge') continue;
		if (op.op === 'remove') {
			const seen = new Set<BlockId>();
			const q = [...op.ids];
			for (const id of q) {
				if (seen.has(id) || !tx.doc.block(id)) continue;
				seen.add(id);
				q.push(...tx.doc.children(id));
				markRangeDeleted(id, 0, tx.doc.lengthOf(id));
			}
		} else if (op.op !== 'splice') {
			rewritten.push(op);
		} else {
			let shift = shiftByBlock.get(op.block) ?? 0;
			if (op.del > 0) {
				if (!firstPureDelete && op.ins === undefined)
					firstPureDelete = { block: op.block, offset: op.offset };
				const kept = markRangeDeleted(op.block, op.offset + shift, op.offset + shift + op.del);
				if (kept > 0) shiftByBlock.set(op.block, (shift += kept));
			}
			if (op.ins !== undefined) {
				let marks: Marks | undefined;
				if (typeof op.ins === 'string') {
					marks = { ...op.marks };
					delete marks[SUGGESTION_DELETE_MARK];
					marks[SUGGESTION_INSERT_MARK] =
						txSharedId ?? (strMark(marks, SUGGESTION_INSERT_MARK) || ensureTxId());
				}
				rewritten.push({
					op: 'splice',
					block: op.block,
					offset: op.offset + shift,
					del: 0,
					ins: op.ins,
					...(marks ? { marks } : {})
				});
			}
		}
	}

	if (!rewritten.length) return false;
	tx.ops.splice(0, tx.ops.length, ...rewritten);

	const sel = tx.selection;
	if (
		shiftByBlock.size &&
		sel?.kind === 'range' &&
		(hasIns ||
			(!!firstPureDelete &&
				preSel?.kind === 'range' &&
				isCollapsed(preSel) &&
				preSel.anchor.block === firstPureDelete.block &&
				preSel.anchor.offset === firstPureDelete.offset))
	) {
		const aShift = shiftByBlock.get(sel.anchor.block) ?? 0;
		const fShift = shiftByBlock.get(sel.focus.block) ?? 0;
		if (aShift || fShift)
			tx.selection = {
				...sel,
				anchor: { block: sel.anchor.block, offset: sel.anchor.offset + aShift },
				focus: { block: sel.focus.block, offset: sel.focus.offset + fShift }
			};
	}
};

const sugMark = (tag: string, cls: string) => ({
	tag,
	class: cls,
	attrs: (v: unknown) => ({ 'data-suggestion-id': typeof v === 'string' ? v : null })
});
const SUGGESTION_MARKS = {
	[SUGGESTION_INSERT_MARK]: sugMark('ins', 'v9-suggestion-insert'),
	[SUGGESTION_DELETE_MARK]: sugMark('del', 'v9-suggestion-delete')
};

/**
 * Suggestions plugin: registers `suggestionInsert` (`<ins>`) and `suggestionDelete` (`<del>`)
 * marks and intercepts `splice` edits in `onBeforeCommit` whenever `controller.suggesting = true`.
 * Replicates seamlessly across peers via standard Yjs marks on the CRDT backend.
 */
export const suggestionsPlugin = (): Plugin => (editor) => {
	const bridge = getBridge(editor);
	return {
		marks: SUGGESTION_MARKS,
		onBeforeCommit: (tx) => {
			if (!bridge.suggesting || tx.origin === SUGGESTION_ORIGIN) return;
			return rewriteSuggestingTx(editor, tx);
		},
		onDestroy: () => {
			bridge.suggesting = false;
		}
	};
};

type LocalEntry = {
	id: string;
	blockId: BlockId;
	offset: number;
	anchor: Anchor | null;
	content: string;
	replaceLength: number;
	author?: SuggestionAuthor;
	streaming: boolean;
	meta?: Record<string, unknown>;
};

/**
 * Headless suggestions controller supporting both:
 * 1. Local ephemeral AI / streaming suggestions (`add`, `update`, `append`, `accept`, `reject`), and
 * 2. Shared / CRDT tracked suggestions (`controller.suggesting = true`).
 */
export const createSuggestionsController = (
	editor: Editor,
	opts: SuggestionsControllerOptions = {}
): SuggestionsController => {
	// Ensure suggestion mark descriptors exist even if controller is used standalone.
	for (const [k, v] of Object.entries(SUGGESTION_MARKS)) {
		if (!editor.marks.has(k)) editor.marks.set(k, v);
	}

	const bridge = getBridge(editor);
	const setSuggesting = (value: boolean) => {
		bridge.suggesting = value;
	};
	if (opts.suggesting !== undefined) setSuggesting(opts.suggesting);
	if (opts.author !== undefined) bridge.author = opts.author;

	const localMap = new Map<string, LocalEntry>();
	const listeners = new Set<(state: SuggestionsState) => void>();

	const resolveEntry = (entry: LocalEntry): Suggestion => {
		const resolved = entry.anchor ? editor.backend.resolveAnchor(entry.anchor) : null;
		const blockId = resolved?.block ?? entry.blockId;
		const offset = resolved?.offset ?? entry.offset;
		const kind: SuggestionKind =
			entry.replaceLength > 0 ? (entry.content ? 'replace' : 'delete') : 'insert';
		return {
			id: entry.id,
			mode: 'local',
			kind,
			blockId,
			offset,
			content: entry.content,
			...(entry.replaceLength ? { replaceLength: entry.replaceLength } : {}),
			...(entry.author ? { author: entry.author } : {}),
			...(entry.streaming ? { streaming: true } : {}),
			...(entry.meta ? { meta: entry.meta } : {})
		};
	};

	// Per-block incremental cache of tracked suggestion segments — O(|dirty| + |removed|) per edit.
	const trackedByBlock = new Map<BlockId, TrackedSeg[]>();
	let cachedVersion = editor.doc.version;
	const rebuildTrackedCache = () => {
		trackedByBlock.clear();
		for (const id of editor.doc.order()) {
			const segs = scanBlockTracked(editor, id);
			if (segs.length) trackedByBlock.set(id, segs);
		}
		cachedVersion = editor.doc.version;
	};
	rebuildTrackedCache();

	const orderedTracked = (filterId?: string): TrackedSeg[] => {
		if (cachedVersion !== editor.doc.version) rebuildTrackedCache();
		if (!trackedByBlock.size) return [];
		const ids = [...trackedByBlock.keys()].sort(
			(a, b) => editor.doc.indexOf(a) - editor.doc.indexOf(b)
		);
		const segs: TrackedSeg[] = [];
		for (const id of ids) {
			for (const s of trackedByBlock.get(id)!) {
				if (!filterId || s.id === filterId) segs.push(s);
			}
		}
		return segs;
	};

	const list = (): readonly Suggestion[] => {
		const locals: Suggestion[] = [];
		for (const entry of localMap.values()) {
			if (
				editor.doc.block(entry.blockId) ||
				(entry.anchor && editor.backend.resolveAnchor(entry.anchor))
			) {
				locals.push(resolveEntry(entry));
			}
		}
		const segs = orderedTracked();
		return segs.length ? [...locals, ...aggregateTracked(segs)] : locals;
	};

	const snapshot = (): SuggestionsState => ({
		suggesting: bridge.suggesting,
		items: list()
	});

	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const offChange = editor.onChange((change) => {
		let touched = false;
		if (cachedVersion !== editor.doc.version) {
			for (const id of change.removed) {
				if (trackedByBlock.delete(id)) touched = true;
			}
			for (const id of change.dirty) {
				const next = scanBlockTracked(editor, id);
				if (next.length) {
					trackedByBlock.set(id, next);
					touched = true;
				} else if (trackedByBlock.delete(id)) {
					touched = true;
				}
			}
			cachedVersion = editor.doc.version;
		}
		if (touched || localMap.size || trackedByBlock.size) emit();
	});

	const commitTracked = (action: 'accept' | 'reject', filterId?: string): boolean => {
		if (editor.readonly) return false;
		rebuildTrackedCache();
		const segs = orderedTracked(filterId);
		if (!segs.length) return false;

		const stripKind = action === 'accept' ? 'insert' : 'delete';
		const deleteKind = action === 'accept' ? 'delete' : 'insert';
		const stripMark = action === 'accept' ? SUGGESTION_INSERT_MARK : SUGGESTION_DELETE_MARK;

		const toStrip = segs.filter((s) => s.kind === stripKind);
		const toDelete = segs.filter((s) => s.kind === deleteKind);

		// Group deletions by block and apply right-to-left so earlier offsets stay valid.
		const delByBlock = new Map<BlockId, TrackedSeg[]>();
		for (const seg of toDelete) {
			const arr = delByBlock.get(seg.blockId) ?? [];
			arr.push(seg);
			delByBlock.set(seg.blockId, arr);
		}

		editor.transact((tx) => {
			for (const seg of toStrip) {
				tx.format(seg.blockId, seg.offset, seg.len, { [stripMark]: null });
			}
			for (const [blockId, listForBlock] of delByBlock) {
				listForBlock.sort((a, b) => b.offset - a.offset);
				for (const seg of listForBlock) {
					tx.splice(blockId, seg.offset, seg.len);
				}
			}
		}, SUGGESTION_ORIGIN);

		return true;
	};

	const acceptLocalEntry = (entry: LocalEntry): boolean => {
		if (editor.readonly) return false;
		const resolved = entry.anchor ? editor.backend.resolveAnchor(entry.anchor) : null;
		const target = resolved ?? { block: entry.blockId, offset: entry.offset };
		if (!editor.doc.block(target.block)) {
			localMap.delete(entry.id);
			return false;
		}
		localMap.delete(entry.id);
		const maxLen = editor.doc.lengthOf(target.block);
		const at = Math.max(0, Math.min(target.offset, maxLen));
		const del = Math.max(0, Math.min(entry.replaceLength, maxLen - at));
		const baseMarks = stripSuggestionMarks(editor.doc.marksAt({ block: target.block, offset: at }));

		editor.transact((tx) => {
			tx.splice(
				target.block,
				at,
				del,
				entry.content || undefined,
				Object.keys(baseMarks).length ? baseMarks : undefined
			);
			tx.select(caret(target.block, at + entry.content.length));
		}, SUGGESTION_ORIGIN);
		return true;
	};

	const add = (at: Point, content: string, addOpts: AddSuggestionOptions = {}): Suggestion => {
		const id = addOpts.id ?? nextId('ai');
		const entry: LocalEntry = {
			id,
			blockId: at.block,
			offset: at.offset,
			anchor: editor.backend.anchorAt(at),
			content,
			replaceLength: addOpts.replaceLength ?? 0,
			author: addOpts.author ?? bridge.author,
			streaming: addOpts.streaming ?? false,
			meta: addOpts.meta
		};
		localMap.set(id, entry);
		const sug = resolveEntry(entry);
		emit();
		return sug;
	};

	const update = (id: string, content: string): boolean => {
		const entry = localMap.get(id);
		if (!entry) return false;
		if (entry.content === content) return true;
		entry.content = content;
		emit();
		return true;
	};

	const append = (id: string, chunk: string): boolean => {
		const entry = localMap.get(id);
		if (!entry) return false;
		if (!chunk) return true;
		entry.content += chunk;
		emit();
		return true;
	};

	const accept = (id: string): boolean => {
		const local = localMap.get(id);
		if (local) {
			const ok = acceptLocalEntry(local);
			if (ok) emit();
			return ok;
		}
		return commitTracked('accept', id);
	};

	const reject = (id: string): boolean => {
		if (localMap.delete(id)) {
			emit();
			return true;
		}
		return commitTracked('reject', id);
	};

	const acceptAll = (): boolean => {
		if (editor.readonly) return false;
		let changed = false;

		// Process local suggestions in reverse document order so offsets stay stable across backends.
		const locals = [...localMap.values()]
			.map((entry) => ({ entry, resolved: resolveEntry(entry) }))
			.sort((a, b) => {
				const bi = editor.doc.indexOf(b.resolved.blockId) - editor.doc.indexOf(a.resolved.blockId);
				return bi !== 0 ? bi : b.resolved.offset - a.resolved.offset;
			});

		for (const { entry } of locals) {
			if (acceptLocalEntry(entry)) changed = true;
		}

		if (commitTracked('accept')) changed = true;
		if (changed) emit();
		return changed;
	};

	const rejectAll = (): boolean => {
		let changed = false;
		if (localMap.size > 0) {
			localMap.clear();
			changed = true;
		}
		if (commitTracked('reject')) changed = true;
		if (changed) emit();
		return changed;
	};

	return {
		get suggesting() {
			return bridge.suggesting;
		},
		set suggesting(value: boolean) {
			if (bridge.suggesting === value) return;
			setSuggesting(value);
			if (!value && editor.selection?.kind === 'range' && isCollapsed(editor.selection)) {
				const p = editor.selection.anchor;
				const curMarks = editor.selection.marks ?? editor.doc.marksAt(p);
				if (SUGGESTION_INSERT_MARK in curMarks || SUGGESTION_DELETE_MARK in curMarks) {
					editor.setSelection(caret(p.block, p.offset, stripSuggestionMarks(curMarks)));
				}
			}
			emit();
		},
		get state() {
			return snapshot();
		},
		add,
		update,
		append,
		accept,
		reject,
		acceptAll,
		rejectAll,
		list,
		get: (id) => list().find((s) => s.id === id),
		subscribe: (fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy: () => {
			offChange();
			localMap.clear();
			listeners.clear();
		}
	};
};
