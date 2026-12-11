import { ACTOR_PREFIX, sanitizeProfile } from '../crdt/attribution/attribution.js';
import {
	suggestionsOf,
	type DocSuggest,
	type SuggestedChange,
	type SuggestionRecord
} from '../crdt/doc/suggest.js';
import type { DocAnchor, EdytorDocConfig } from '../crdt/doc/types.js';
import { docFacade, type DocFacade } from '../crdt/edytor-doc.js';
import { Y } from '../crdt/engine.js';
import type { EngineDoc, EngineNode } from '../crdt/engine-api.js';
import { ATTRIBUTION_ROOT, isNodeLike, SUGGEST_ROOT } from '../crdt/schema.js';
import type { CrdtBackend } from '../crdt/v9/backend.js';
import { toRuns, type JsonDoc } from '../crdt/v9/json.js';
import { hasKeys, nextId, portsOf, type HistoryHook } from '../core/local.js';
import type {
	BlockDecorations,
	BlockId,
	Editor,
	InlineDecoration,
	Marks,
	Op,
	Plugin
} from '../core/types.js';
import { sanitizeCssColorValue } from '../utils/sanitize.js';
import {
	captureSel,
	createReviewBridge,
	ensureWriterBound,
	FORMAT_ATTR_PREFIX,
	FORMAT_SETTLED_PREFIX,
	normalizeMarksForCrdt,
	runAsWriter,
	type FormatSuggestionEntry
} from './bridge.js';

export type ReviewMode = 'edit' | 'suggest';
export type ReviewAccess = 'write' | 'suggest' | 'comment' | 'read';

export type ReviewAuthor = {
	readonly id: string;
	readonly name?: string;
	readonly color?: string;
};

export type ReviewChangeKind = 'insert' | 'delete' | 'block' | 'split' | 'remove' | 'format';

export type ReviewChange = {
	readonly suggestion: string;
	readonly kind: ReviewChangeKind;
	readonly block: BlockId;
	readonly offset: number;
	readonly length: number;
	readonly text: string;
	readonly marks?: Marks;
	readonly formatId?: string;
	readonly author?: ReviewAuthor;
	readonly via?: string;
	readonly label?: string;
	readonly at: number;
};

export type ReviewItem = {
	readonly id: string;
	readonly mode: 'tracked';
	readonly kind: 'insert' | 'delete' | 'replace' | 'format' | 'block';
	readonly blockId: BlockId;
	readonly offset: number;
	readonly content: string;
	readonly deletedText?: string;
	readonly author?: ReviewAuthor;
	readonly via?: string;
	readonly label?: string;
	readonly at: number;
	readonly meta?: Record<string, unknown>;
	readonly canAccept?: boolean;
	readonly canReject?: boolean;
	readonly changes: readonly ReviewChange[];
};

export type ReviewState = {
	readonly mode: ReviewMode;
	readonly suggesting: boolean;
	readonly access: ReviewAccess;
	readonly items: readonly ReviewItem[];
	readonly changes: readonly ReviewChange[];
};

export type ReviewPluginOptions = {
	readonly backend?: CrdtBackend;
	readonly user: ReviewAuthor;
	readonly mode?: ReviewMode;
	readonly label?: string;
	readonly via?: string;
	readonly onRefuse?: (reason: string, ops: readonly Op[]) => void;
};

export type ReviewController = {
	mode: ReviewMode;
	suggesting: boolean;
	readonly access: ReviewAccess;
	setMode(mode: ReviewMode): void;
	setAccess(access: ReviewAccess): void;
	canAccept(id?: string): boolean;
	canReject(id?: string): boolean;
	canRetype(blockId: BlockId): boolean;
	readonly state: ReviewState;
	list(): readonly ReviewItem[];
	changes(): readonly ReviewChange[];
	changesIn(blockId: BlockId): readonly ReviewChange[];
	newSuggestion(opts?: { label?: string; via?: string }): string;
	proposeFormat(blockId: BlockId, from: number, len: number, marks: Marks): string | null;
	accept(id: string): boolean;
	reject(id: string): boolean;
	acceptChange(change: ReviewChange): boolean;
	rejectChange(change: ReviewChange): boolean;
	acceptAll(): boolean;
	rejectAll(): boolean;
	baseJSON(): JsonDoc;
	subscribe(fn: (state: ReviewState) => void): () => void;
	destroy(): void;
};

type Snapshot = {
	readonly changes: readonly ReviewChange[];
	readonly items: readonly ReviewItem[];
	readonly byBlock: ReadonlyMap<BlockId, readonly ReviewChange[]>;
	readonly blocks: ReadonlySet<BlockId>;
	readonly fingerprint: string;
};

const makeFacade = docFacade(Y, { model: undefined, text: undefined });

const isFormatEntry = (v: unknown): v is FormatSuggestionEntry => {
	if (!v || typeof v !== 'object') return false;
	const rec = v as Record<string, unknown>;
	return (
		!!rec.s &&
		typeof rec.s === 'object' &&
		!!rec.e &&
		typeof rec.e === 'object' &&
		!!rec.m &&
		typeof rec.m === 'object' &&
		!Array.isArray(rec.m) &&
		Object.keys(rec.m as Record<string, unknown>).length > 0
	);
};

const resolveAuthor = (
	doc: EngineDoc,
	suggest: DocSuggest,
	rec: SuggestionRecord,
	localUser: ReviewAuthor
): ReviewAuthor | undefined => {
	const by = rec.by ?? (suggest.writers.has(rec.writer) ? localUser.id : undefined);
	if (!by) return undefined;
	const attr = doc.get(ATTRIBUTION_ROOT);
	const profile = sanitizeProfile(attr.getAttr(ACTOR_PREFIX + by));
	const name = profile.name ?? (by === localUser.id ? localUser.name : undefined);
	const rawColor = profile.color ?? (by === localUser.id ? localUser.color : undefined);
	const color = sanitizeCssColorValue(rawColor);
	return {
		id: by,
		...(name ? { name } : {}),
		...(color ? { color } : {})
	};
};

const buildItems = (
	changes: readonly ReviewChange[],
	canAcceptItem: (id: string) => boolean,
	canRejectItem: (id: string) => boolean
): ReviewItem[] => {
	const groups = new Map<string, ReviewChange[]>();
	for (const ch of changes) {
		let list = groups.get(ch.suggestion);
		if (!list) groups.set(ch.suggestion, (list = []));
		list.push(ch);
	}
	const items: ReviewItem[] = [];
	for (const [id, list] of groups) {
		const first = list[0]!;
		const hasIns = list.some((c) => c.kind === 'insert');
		const hasDel = list.some((c) => c.kind === 'delete');
		const hasFmt = list.some((c) => c.kind === 'format');
		const hasBlk = list.some(
			(c) => c.kind === 'block' || c.kind === 'split' || c.kind === 'remove'
		);
		const kind: ReviewItem['kind'] =
			hasIns && hasDel
				? 'replace'
				: hasBlk
					? 'block'
					: hasIns
						? 'insert'
						: hasDel
							? 'delete'
							: hasFmt
								? 'format'
								: 'block';
		let content = '';
		if (hasIns) {
			content = list
				.filter((c) => c.kind === 'insert')
				.map((c) => c.text)
				.join('');
		} else if (list.some((c) => c.kind === 'block' || c.kind === 'split')) {
			content = list
				.filter((c) => c.kind === 'block' || c.kind === 'split')
				.map((c) => c.text)
				.join('\n');
		} else if (hasFmt) {
			content = list
				.filter((c) => c.kind === 'format')
				.map((c) => c.text)
				.join('');
		}
		const delParts = list.filter((c) => c.kind === 'delete' || c.kind === 'remove');
		const hasRemove = delParts.some((c) => c.kind === 'remove');
		const deletedText = delParts.length
			? delParts.map((c) => c.text).join(hasRemove ? '\n' : '')
			: undefined;
		const meta: Record<string, unknown> | undefined =
			first.label || first.via
				? {
						...(first.label ? { label: first.label } : {}),
						...(first.via ? { via: first.via } : {})
					}
				: undefined;
		items.push({
			id,
			mode: 'tracked',
			kind,
			blockId: first.block,
			offset: first.offset,
			content,
			...(deletedText !== undefined ? { deletedText } : {}),
			...(first.author ? { author: first.author } : {}),
			...(first.via ? { via: first.via } : {}),
			...(first.label ? { label: first.label } : {}),
			at: first.at,
			...(meta ? { meta } : {}),
			canAccept: canAcceptItem(id),
			canReject: canRejectItem(id),
			changes: list
		});
	}
	return items;
};

const EMPTY_BLOCKS = new Set<BlockId>();
const EMPTY_BY_BLOCK = new Map<BlockId, readonly ReviewChange[]>();
const EMPTY_SNAPSHOT: Snapshot = {
	changes: [],
	items: [],
	byBlock: EMPTY_BY_BLOCK,
	blocks: EMPTY_BLOCKS,
	fingerprint: ''
};

const fingerprintOf = (changes: readonly ReviewChange[], access: ReviewAccess): string => {
	if (!changes.length) return '';
	let out = `${access}\n`;
	for (const c of changes) {
		out += `${c.suggestion}|${c.kind}|${c.block}|${c.offset}|${c.length}|${c.text}|${c.formatId ?? ''}|${c.author?.id ?? ''}|${c.author?.name ?? ''}|${c.author?.color ?? ''}|${c.label ?? ''}|${c.via ?? ''}\n`;
	}
	return out;
};

/** Retrieve the `ReviewController` attached to `editor` by {@link reviewPlugin}, if any. */
export const getReviewController = (editor: Editor): ReviewController | undefined =>
	portsOf(editor).review as ReviewController | undefined;

/**
 * Shared CRDT review / suggesting-mode plugin for Edytor v9 (`edytor/review`).
 * Bridges v9 `Editor` + `CrdtBackend` directly onto Edytor's wire-generation-12
 * shared suggestions engine (`SUGGEST_ROOT`), including format suggestions (`fmt/<fid>`),
 * pull decorations, undo/redo under minted writers, and `DocumentRoom(access: 'suggest')`.
 */
export const reviewPlugin = (options: ReviewPluginOptions): Plugin => {
	const { label: defaultLabel, via: defaultVia, onRefuse } = options;
	const safeUserColor = sanitizeCssColorValue(options.user.color);
	const user: ReviewAuthor = {
		id: options.user.id,
		...(options.user.name ? { name: options.user.name } : {}),
		...(safeUserColor ? { color: safeUserColor } : {})
	};

	return (editor: Editor) => {
		const backend = options.backend ?? (editor.backend as CrdtBackend | undefined);
		if (!backend?.isCrdt || !('ydoc' in backend)) {
			throw new TypeError(
				'[edytor/review] reviewPlugin requires a CRDT backend (pass createCrdtBackend() to createEditor or options.backend).'
			);
		}
		const doc = backend.ydoc as unknown as EngineDoc;
		const semCfg = (portsOf(backend).semantics as EdytorDocConfig | undefined) ?? {};
		const facade: DocFacade = makeFacade(doc, {
			...semCfg,
			actor: () => ({
				id: user.id,
				...(user.name ? { name: user.name } : {}),
				...(user.color ? { color: user.color } : {})
			})
		});
		const suggest = suggestionsOf(facade);

		let mode: ReviewMode = options.mode ?? 'edit';
		let access: ReviewAccess = (portsOf(editor).roomAccess as ReviewAccess | undefined) ?? 'write';
		let activeId: string | null = null;
		let selfRejectWriter: number | null = null;
		let destroyed = false;

		const subscribers = new Set<(state: ReviewState) => void>();
		const rawChangeMap = new WeakMap<ReviewChange, SuggestedChange>();

		const isOwnRecord = (rec: SuggestionRecord): boolean =>
			rec.by === user.id || suggest.writers.has(rec.writer);

		const isOwnRecordById = (id: string): boolean => {
			const rec = suggest.records().find((r) => r.id === id);
			return !!rec && isOwnRecord(rec);
		};

		const isOwnPendingBlock = (blockId: BlockId): boolean => {
			const atBlock = suggest.at(blockId);
			if (!atBlock.length) return false;
			const recs = suggest.records();
			for (const ch of atBlock) {
				if (ch.kind !== 'block' && ch.kind !== 'split') continue;
				const rec = recs.find((r) => r.id === ch.suggestion);
				if (rec && isOwnRecord(rec)) return true;
			}
			return false;
		};

		const getSelfRejectWriter = (excludeWriters: ReadonlySet<number>): number => {
			if (
				selfRejectWriter !== null &&
				suggest.writers.has(selfRejectWriter) &&
				!excludeWriters.has(selfRejectWriter)
			) {
				return selfRejectWriter;
			}
			let w = suggest.writer();
			while (excludeWriters.has(w)) w = suggest.writer();
			suggest.open({ writer: w });
			selfRejectWriter = w;
			return w;
		};

		const ensureActive = (): SuggestionRecord => {
			if (activeId !== null) {
				const existing = suggest.records().find((r) => r.id === activeId);
				if (existing) return existing;
				activeId = null;
			}
			const id = suggest.open({
				...(defaultLabel ? { label: defaultLabel } : {}),
				...(defaultVia ? { via: defaultVia } : {})
			});
			activeId = id;
			return suggest.records().find((r) => r.id === id)!;
		};

		const computeSnapshot = (): Snapshot => {
			if (!suggest.any()) return EMPTY_SNAPSHOT;
			const recs = suggest.records();
			if (!recs.length) return EMPTY_SNAPSHOT;
			const recById = new Map<string, SuggestionRecord>();
			const authorById = new Map<string, ReviewAuthor | undefined>();
			for (const r of recs) {
				recById.set(r.id, r);
				authorById.set(r.id, resolveAuthor(doc, suggest, r, user));
			}

			const all: ReviewChange[] = [];
			for (const raw of suggest.changes()) {
				const rec = recById.get(raw.suggestion);
				const author = authorById.get(raw.suggestion);
				const change: ReviewChange = {
					suggestion: raw.suggestion,
					kind: raw.kind,
					block: raw.block,
					offset: raw.offset,
					length: raw.length,
					text: raw.text,
					...(author ? { author } : {}),
					...(rec?.via ? { via: rec.via } : {}),
					...(rec?.label ? { label: rec.label } : {}),
					at: rec?.at ?? 0
				};
				rawChangeMap.set(change, raw);
				all.push(change);
			}

			// Walk pending format suggestions (`fmt/<fid>` without `fs/<fid> === 0 | 1`).
			const suggestRoot = doc.get(SUGGEST_ROOT);
			const order = editor.doc.order();
			for (const rec of recs) {
				const node = suggestRoot.getAttr(rec.id) as EngineNode | undefined;
				if (!node || !isNodeLike(node)) continue;
				const author = authorById.get(rec.id);
				for (const key of node.attrKeys()) {
					if (!key.startsWith(FORMAT_ATTR_PREFIX)) continue;
					const fid = key.slice(FORMAT_ATTR_PREFIX.length);
					const settled = node.getAttr(FORMAT_SETTLED_PREFIX + fid);
					if (settled === 1 || settled === 0) continue;
					const val = node.getAttr(key);
					if (!isFormatEntry(val)) continue;
					const start = facade.resolveAnchor(val.s as DocAnchor);
					const end = facade.resolveAnchor(val.e as DocAnchor);
					if (!start || !end) continue;
					if (start.blockId === end.blockId) {
						if (!editor.doc.block(start.blockId)) continue;
						const text = editor.doc.textOf(start.blockId);
						const from = Math.max(0, Math.min(start.offset, text.length));
						const to = Math.max(0, Math.min(end.offset, text.length));
						if (to <= from) continue;
						all.push({
							suggestion: rec.id,
							kind: 'format',
							block: start.blockId,
							offset: from,
							length: to - from,
							text: text.slice(from, to),
							marks: { ...val.m },
							formatId: fid,
							...(author ? { author } : {}),
							...(rec.via ? { via: rec.via } : {}),
							...(rec.label ? { label: rec.label } : {}),
							at: rec.at
						});
					} else {
						const si = editor.doc.indexOf(start.blockId);
						const ei = editor.doc.indexOf(end.blockId);
						if (si < 0 || ei < 0 || si >= ei) continue;
						for (let i = si; i <= ei; i++) {
							const bid = order[i]!;
							if (!editor.doc.block(bid)) continue;
							const text = editor.doc.textOf(bid);
							const from = i === si ? Math.max(0, Math.min(start.offset, text.length)) : 0;
							const to = i === ei ? Math.max(0, Math.min(end.offset, text.length)) : text.length;
							if (to <= from) continue;
							all.push({
								suggestion: rec.id,
								kind: 'format',
								block: bid,
								offset: from,
								length: to - from,
								text: text.slice(from, to),
								marks: { ...val.m },
								formatId: fid,
								...(author ? { author } : {}),
								...(rec.via ? { via: rec.via } : {}),
								...(rec.label ? { label: rec.label } : {}),
								at: rec.at
							});
						}
					}
				}
			}

			if (!all.length) return EMPTY_SNAPSHOT;

			all.sort(
				(a, b) =>
					editor.doc.indexOf(a.block) - editor.doc.indexOf(b.block) ||
					a.offset - b.offset ||
					a.at - b.at ||
					(a.suggestion < b.suggestion ? -1 : a.suggestion > b.suggestion ? 1 : 0) ||
					(a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
					((a.formatId ?? '') < (b.formatId ?? '')
						? -1
						: (a.formatId ?? '') > (b.formatId ?? '')
							? 1
							: 0) ||
					a.length - b.length
			);

			const byBlock = new Map<BlockId, ReviewChange[]>();
			const blocks = new Set<BlockId>();
			for (const ch of all) {
				blocks.add(ch.block);
				let list = byBlock.get(ch.block);
				if (!list) byBlock.set(ch.block, (list = []));
				list.push(ch);
			}

			const canAcceptItem = () => access === 'write';
			const canRejectItem = (id: string) => {
				if (access === 'write') return true;
				if (access === 'suggest') {
					const r = recById.get(id);
					return !!r && isOwnRecord(r);
				}
				return false;
			};

			return {
				changes: all,
				items: buildItems(all, canAcceptItem, canRejectItem),
				byBlock,
				blocks,
				fingerprint: fingerprintOf(all, access)
			};
		};

		const stateKey = () => `${suggest.version()}:${editor.doc.version}:${access}`;
		let snap: Snapshot = computeSnapshot();
		let lastSyncedKey = stateKey();
		let cachedState: ReviewState = {
			mode,
			suggesting: mode === 'suggest',
			access,
			items: snap.items,
			changes: snap.changes
		};

		const emitState = () => {
			cachedState = {
				mode,
				suggesting: mode === 'suggest',
				access,
				items: snap.items,
				changes: snap.changes
			};
			for (const fn of subscribers) fn(cachedState);
		};

		const syncState = (remote = false) => {
			if (destroyed) return;
			if (!suggest.any() && snap.blocks.size === 0) return;
			const key = stateKey();
			if (!remote && key === lastSyncedKey) return;
			lastSyncedKey = key;
			const next = computeSnapshot();
			if (activeId !== null) {
				const recExists = suggest.records().some((r) => r.id === activeId);
				if (
					!recExists ||
					(remote &&
						snap.changes.some((c) => c.suggestion === activeId) &&
						!next.changes.some((c) => c.suggestion === activeId))
				) {
					activeId = null;
				}
			}
			if (next.fingerprint === snap.fingerprint) return;
			const affected = new Set<BlockId>(snap.blocks);
			for (const b of next.blocks) affected.add(b);
			snap = next;
			if (affected.size > 0) editor.invalidate([...affected]);
			emitState();
		};

		const bridge = createReviewBridge({
			editor,
			backend,
			doc,
			facade,
			suggest,
			user,
			getMode: () => mode,
			hasActive: () => activeId !== null,
			ensureActive,
			isOwnPendingBlock,
			isOwnRecord,
			...(onRefuse ? { onRefuse } : {})
		});

		const offSuggest = suggest.onChange(() => syncState(false));

		const matchRawChange = (
			ch: ReviewChange,
			live: readonly SuggestedChange[]
		): SuggestedChange | undefined => {
			const direct = rawChangeMap.get(ch);
			if (direct && live.includes(direct)) return direct;
			return live.find(
				(r) =>
					r.suggestion === ch.suggestion &&
					r.kind === ch.kind &&
					r.block === ch.block &&
					r.offset === ch.offset &&
					r.length === ch.length
			);
		};

		const settleChanges = (
			targets: readonly ReviewChange[],
			accept: boolean,
			extraRecIds?: readonly string[]
		): boolean => {
			if (destroyed) return false;
			if (access === 'read' || access === 'comment') return false;
			if (access === 'suggest' && accept) return false;
			if (!targets.length && !extraRecIds?.length) return false;
			const liveCrdt = suggest.changes();
			const suggestRoot = doc.get(SUGGEST_ROOT);

			const crdtSet = new Set<SuggestedChange>();
			const fmtTargets: {
				readonly suggestion: string;
				readonly formatId: string;
				readonly node: EngineNode;
				readonly payload: FormatSuggestionEntry;
			}[] = [];
			const seenFmt = new Set<string>();
			const involvedRecIds = new Set<string>();

			const addFmtTarget = (suggestion: string, formatId: string, node: EngineNode): void => {
				const fk = `${suggestion}:${formatId}`;
				if (seenFmt.has(fk)) return;
				const settled = node.getAttr(FORMAT_SETTLED_PREFIX + formatId);
				if (settled === 1 || settled === 0) return;
				const val = node.getAttr(FORMAT_ATTR_PREFIX + formatId);
				if (!isFormatEntry(val)) return;
				seenFmt.add(fk);
				fmtTargets.push({ suggestion, formatId, node, payload: val });
				involvedRecIds.add(suggestion);
			};

			for (const ch of targets) {
				if (ch.kind === 'format' && ch.formatId) {
					const node = suggestRoot.getAttr(ch.suggestion) as EngineNode | undefined;
					if (!node || !isNodeLike(node)) continue;
					addFmtTarget(ch.suggestion, ch.formatId, node);
				} else {
					const raw = matchRawChange(ch, liveCrdt);
					if (raw) {
						crdtSet.add(raw);
						involvedRecIds.add(raw.suggestion);
					}
				}
			}

			if (extraRecIds?.length) {
				for (const recId of extraRecIds) {
					const node = suggestRoot.getAttr(recId) as EngineNode | undefined;
					if (!node || !isNodeLike(node)) continue;
					for (const key of node.attrKeys()) {
						if (!key.startsWith(FORMAT_ATTR_PREFIX)) continue;
						addFmtTarget(recId, key.slice(FORMAT_ATTR_PREFIX.length), node);
					}
				}
			}

			const crdtChanges = [...crdtSet];
			if (!crdtChanges.length && !fmtTargets.length) return false;

			// Determine writer: accept uses doc.clientID; rejecting own suggestions uses a distinct
			// minted writer of the same author (`w !== doc.clientID && w !== rec.writer`) so both
			// `suggest.ts` (settled vs proposed) and `DocumentRoom(access: 'suggest')` admit it.
			let writer = doc.clientID;
			if (!accept) {
				const recs = suggest.records();
				const involvedWriters = new Set<number>();
				let allOwn = involvedRecIds.size > 0;
				for (const sid of involvedRecIds) {
					const rec = recs.find((r) => r.id === sid);
					if (!rec || !isOwnRecord(rec)) {
						allOwn = false;
						break;
					}
					involvedWriters.add(rec.writer);
				}
				if (access === 'suggest' && !allOwn) return false;
				if (allOwn) {
					writer = getSelfRejectWriter(involvedWriters);
				}
			}

			backend.stopCapturing();
			bridge.resetTrack();
			const h = portsOf(backend).hist as HistoryHook | undefined;
			if (h) {
				h.before = captureSel(backend, editor.selection);
				h.last = undefined;
			}

			try {
				const localClient = doc.clientID;
				const parts = crdtChanges.length ? suggest.decide(crdtChanges, accept) : [];
				runAsWriter(facade, doc, writer, () => {
					if (writer !== localClient) ensureWriterBound(doc, writer, user);
					if (parts.length) {
						suggest.run(parts, undefined, writer);
					}
					for (const ft of fmtTargets) {
						if (accept) {
							const start = facade.resolveAnchor(ft.payload.s as DocAnchor);
							const end = facade.resolveAnchor(ft.payload.e as DocAnchor);
							if (start && end) {
								if (start.blockId === end.blockId) {
									if (end.offset > start.offset && facade.isVisibleBlock(start.blockId)) {
										facade.formatRange(
											start.blockId,
											start.offset,
											end.offset - start.offset,
											ft.payload.m
										);
									}
								} else {
									const ord = facade.order();
									const si = ord.indexOf(start.blockId);
									const ei = ord.indexOf(end.blockId);
									if (si >= 0 && ei >= 0 && si < ei) {
										for (let i = si; i <= ei; i++) {
											const bid = ord[i]!;
											if (!facade.isVisibleBlock(bid)) continue;
											const len = facade.displayLength(bid);
											const from = i === si ? Math.max(0, Math.min(start.offset, len)) : 0;
											const to = i === ei ? Math.max(0, Math.min(end.offset, len)) : len;
											if (to > from) facade.formatRange(bid, from, to - from, ft.payload.m);
										}
									}
								}
							}
							ft.node.setAttr(FORMAT_SETTLED_PREFIX + ft.formatId, 1);
						} else {
							ft.node.setAttr(FORMAT_SETTLED_PREFIX + ft.formatId, 0);
						}
					}
				});
			} finally {
				backend.stopCapturing();
				bridge.resetTrack();
			}

			if (h?.last) h.last.after = captureSel(backend, editor.selection);
			syncState(false);

			if (
				activeId !== null &&
				involvedRecIds.has(activeId) &&
				!snap.changes.some((c) => c.suggestion === activeId)
			) {
				activeId = null;
			}
			return true;
		};

		const setMode = (next: ReviewMode) => {
			if (destroyed || next === mode) return;
			mode = next;
			if (next !== 'suggest') activeId = null;
			backend.stopCapturing();
			bridge.resetTrack();
			emitState();
		};

		const setAccess = (next: ReviewAccess) => {
			if (destroyed || next === access) return;
			access = next;
			snap = computeSnapshot();
			lastSyncedKey = stateKey();
			emitState();
		};

		const canAccept = (): boolean => access === 'write';

		const canReject = (id?: string): boolean => {
			if (access === 'write') return true;
			if (access === 'suggest') {
				return id !== undefined
					? isOwnRecordById(id)
					: snap.items.some((it) => isOwnRecordById(it.id));
			}
			return false;
		};

		const canRetype = (blockId: BlockId): boolean =>
			mode !== 'suggest' || isOwnPendingBlock(blockId);

		const proposeFormat = (
			blockId: BlockId,
			from: number,
			len: number,
			marks: Marks
		): string | null => {
			if (destroyed || access === 'read' || access === 'comment' || !facade.isVisibleBlock(blockId))
				return null;
			const total = facade.displayLength(blockId);
			const clampedFrom = Math.max(0, Math.min(from, total));
			const clampedLen = Math.min(Math.max(0, len), total - clampedFrom);
			if (clampedLen <= 0) return null;
			const norm = normalizeMarksForCrdt(marks);
			if (!hasKeys(norm)) return null;
			const s = facade.anchorAt(blockId, clampedFrom, 'right');
			const e = facade.anchorAt(blockId, clampedFrom + clampedLen, 'left');
			if (!s || !e) return null;

			backend.stopCapturing();
			bridge.resetTrack();
			const h = portsOf(backend).hist as HistoryHook | undefined;
			if (h) {
				h.before = captureSel(backend, editor.selection);
				h.last = undefined;
			}

			const rec = ensureActive();
			const recNode = doc.get(SUGGEST_ROOT).getAttr(rec.id) as EngineNode | undefined;
			if (!recNode) return null;
			const fid = nextId('f');
			try {
				runAsWriter(facade, doc, rec.writer, () => {
					ensureWriterBound(doc, rec.writer, user);
					recNode.setAttr(FORMAT_ATTR_PREFIX + fid, { s, e, m: norm });
				});
			} finally {
				backend.stopCapturing();
				bridge.resetTrack();
			}
			if (h?.last) h.last.after = captureSel(backend, editor.selection);
			syncState(false);
			return fid;
		};

		const controller: ReviewController = {
			get mode() {
				return mode;
			},
			set mode(v: ReviewMode) {
				setMode(v);
			},
			get suggesting() {
				return mode === 'suggest';
			},
			set suggesting(v: boolean) {
				setMode(v ? 'suggest' : 'edit');
			},
			get access() {
				return access;
			},
			setMode,
			setAccess,
			canAccept,
			canReject,
			canRetype,
			get state() {
				return cachedState;
			},
			list: () => snap.items,
			changes: () => snap.changes,
			changesIn: (blockId) => snap.byBlock.get(blockId) ?? [],
			newSuggestion: (opts) => {
				const id = suggest.open({
					...(opts?.label !== undefined
						? { label: opts.label }
						: defaultLabel
							? { label: defaultLabel }
							: {}),
					...(opts?.via !== undefined ? { via: opts.via } : defaultVia ? { via: defaultVia } : {})
				});
				activeId = id;
				bridge.resetTrack();
				return id;
			},
			proposeFormat,
			accept: (id) =>
				settleChanges(
					snap.changes.filter((c) => c.suggestion === id),
					true,
					[id]
				),
			reject: (id) =>
				settleChanges(
					snap.changes.filter((c) => c.suggestion === id),
					false,
					[id]
				),
			acceptChange: (ch) => settleChanges([ch], true),
			rejectChange: (ch) => settleChanges([ch], false),
			acceptAll: () =>
				settleChanges(
					snap.changes,
					true,
					suggest.records().map((r) => r.id)
				),
			rejectAll: () => {
				if (access === 'suggest') {
					const ownIds = suggest
						.records()
						.filter(isOwnRecord)
						.map((r) => r.id);
					if (!ownIds.length) return false;
					const ownSet = new Set(ownIds);
					return settleChanges(
						snap.changes.filter((c) => ownSet.has(c.suggestion)),
						false,
						ownIds
					);
				}
				return settleChanges(
					snap.changes,
					false,
					suggest.records().map((r) => r.id)
				);
			},
			baseJSON: () => toRuns(facade.toJSON({ suggestions: false })),
			subscribe: (fn) => (subscribers.add(fn), () => void subscribers.delete(fn)),
			destroy: () => {
				if (destroyed) return;
				destroyed = true;
				offSuggest();
				subscribers.clear();
				suggest.dispose();
				facade.dispose();
				if (portsOf(editor).review === controller) {
					delete portsOf(editor).review;
				}
			}
		};

		portsOf(editor).review = controller;

		return {
			onBeforeCommit: bridge.onBeforeCommit,
			onChange: (change) => syncState(!change.local),
			decorate: (block): BlockDecorations | null => {
				const list = snap.byBlock.get(block.id);
				if (!list?.length) return null;
				const inline: InlineDecoration[] = [];
				let attrs: Record<string, string> | undefined;
				for (const ch of list) {
					if (ch.kind === 'insert' || ch.kind === 'delete' || ch.kind === 'format') {
						if (ch.length <= 0) continue;
						const dAttrs: Record<string, string> = {
							'data-review-id': ch.suggestion,
							'data-review-kind': ch.kind
						};
						if (ch.author?.id) dAttrs['data-review-author'] = ch.author.id;
						if (ch.author?.color) dAttrs.style = `--edytor-review-color:${ch.author.color}`;
						if (ch.formatId) dAttrs['data-review-format-id'] = ch.formatId;
						inline.push({
							from: ch.offset,
							to: ch.offset + ch.length,
							class: `v9-review-${ch.kind}`,
							attrs: dAttrs
						});
					} else {
						const cls = `v9-review-block-${ch.kind}`;
						attrs = attrs
							? {
									...attrs,
									class: `${attrs.class} ${cls}`,
									'data-review-block': ch.kind,
									'data-review-id': ch.suggestion
								}
							: {
									class: cls,
									'data-review-block': ch.kind,
									'data-review-id': ch.suggestion,
									...(ch.author?.id ? { 'data-review-author': ch.author.id } : {}),
									...(ch.author?.color ? { style: `--edytor-review-color:${ch.author.color}` } : {})
								};
					}
				}
				return inline.length || attrs
					? { ...(inline.length ? { inline } : {}), ...(attrs ? { attrs } : {}) }
					: null;
			},
			onDestroy: () => controller.destroy()
		};
	};
};
