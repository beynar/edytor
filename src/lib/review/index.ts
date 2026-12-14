import { newMap, newSet } from '../utils/collections.js';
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
import { hasKeys, nextId, portsOf } from '../core/local.js';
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
	clamp,
	createReviewBridge,
	eachPendingFormat,
	ensureWriterBound,
	FORMAT_ATTR_PREFIX,
	FORMAT_SETTLED_PREFIX,
	isFormatEntry,
	normalizeMarksForCrdt,
	runAsWriter,
	withHistorySel,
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

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const buildItems = (
	changes: readonly ReviewChange[],
	canAcceptItem: (id: string) => boolean,
	canRejectItem: (id: string) => boolean
): ReviewItem[] => {
	const groups = newMap<string, ReviewChange[]>();
	for (const ch of changes) {
		const list = groups.get(ch.suggestion) ?? [];
		if (!list.length) groups.set(ch.suggestion, list);
		list.push(ch);
	}
	const items: ReviewItem[] = [];
	for (const [id, list] of groups) {
		const first = list[0]!;
		let hasDel = false,
			hasRemove = false;
		const ins: string[] = [],
			blk: string[] = [],
			fmt: string[] = [],
			del: string[] = [];
		for (const c of list) {
			if (c.kind === 'insert') ins.push(c.text);
			else if (c.kind === 'delete') ((hasDel = true), del.push(c.text));
			else if (c.kind === 'format') fmt.push(c.text);
			else if (c.kind === 'remove') ((hasRemove = true), del.push(c.text));
			else blk.push(c.text);
		}
		const hasIns = ins.length > 0;
		const hasBlk = blk.length > 0 || hasRemove;
		const kind: ReviewItem['kind'] =
			hasIns && hasDel
				? 'replace'
				: hasBlk
					? 'block'
					: hasIns
						? 'insert'
						: hasDel
							? 'delete'
							: fmt.length
								? 'format'
								: 'block';
		const meta =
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
			content: hasIns ? ins.join('') : blk.length ? blk.join('\n') : fmt.join(''),
			...(del.length ? { deletedText: del.join(hasRemove ? '\n' : '') } : {}),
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

const walkAnchorRange = (
	start: { blockId: BlockId; offset: number },
	end: { blockId: BlockId; offset: number },
	order: readonly BlockId[],
	lenOf: (id: BlockId) => number | null,
	onSpan: (id: BlockId, from: number, to: number) => void
): void => {
	const si = start.blockId === end.blockId ? 0 : order.indexOf(start.blockId);
	const ei = start.blockId === end.blockId ? 0 : order.indexOf(end.blockId);
	if (si < 0 || ei < 0 || si > ei) return;
	for (let i = si; i <= ei; i++) {
		const bid = start.blockId === end.blockId ? start.blockId : order[i]!;
		const len = lenOf(bid);
		if (len === null) continue;
		const from = i === si ? clamp(start.offset, len) : 0;
		const to = i === ei ? clamp(end.offset, len) : len;
		if (to > from) onSpan(bid, from, to);
	}
};

const EMPTY_SNAPSHOT: Snapshot = {
	changes: [],
	items: [],
	byBlock: newMap(),
	blocks: newSet(),
	fingerprint: ''
};

const fingerprintOf = (changes: readonly ReviewChange[], access: ReviewAccess): string =>
	changes.length
		? `${access}\n${changes
				.map(
					(c) =>
						`${c.suggestion}|${c.kind}|${c.block}|${c.offset}|${c.length}|${c.text}|${c.formatId ?? ''}|${c.author?.id ?? ''}|${c.author?.name ?? ''}|${c.author?.color ?? ''}|${c.label ?? ''}|${c.via ?? ''}`
				)
				.join('\n')}`
		: '';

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
			throw new TypeError('[edytor/review] reviewPlugin requires a CRDT backend');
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

		const subscribers = newSet<(state: ReviewState) => void>();
		const rawChangeMap = new WeakMap<ReviewChange, SuggestedChange>();

		const suggestNode = (id: string): EngineNode | undefined => {
			const n = doc.get(SUGGEST_ROOT).getAttr(id);
			return isNodeLike(n) ? (n as EngineNode) : undefined;
		};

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
			return atBlock.some((ch) => {
				if (ch.kind !== 'block' && ch.kind !== 'split') return false;
				const rec = recs.find((r) => r.id === ch.suggestion);
				return !!rec && isOwnRecord(rec);
			});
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
			const recById = newMap<string, SuggestionRecord>();
			const authorById = newMap<string, ReviewAuthor | undefined>();
			for (const r of recs) {
				recById.set(r.id, r);
				authorById.set(r.id, resolveAuthor(doc, suggest, r, user));
			}

			const changeMeta = (rec: SuggestionRecord | undefined, author: ReviewAuthor | undefined) => ({
				...(author ? { author } : {}),
				...(rec?.via ? { via: rec.via } : {}),
				...(rec?.label ? { label: rec.label } : {}),
				at: rec?.at ?? 0
			});
			const all: ReviewChange[] = [];
			for (const raw of suggest.changes()) {
				const change: ReviewChange = {
					suggestion: raw.suggestion,
					kind: raw.kind,
					block: raw.block,
					offset: raw.offset,
					length: raw.length,
					text: raw.text,
					...changeMeta(recById.get(raw.suggestion), authorById.get(raw.suggestion))
				};
				rawChangeMap.set(change, raw);
				all.push(change);
			}
			const order = editor.doc.order();
			const textLenOf = (id: BlockId) =>
				editor.doc.block(id) ? editor.doc.textOf(id).length : null;

			for (const rec of recs) {
				const node = suggestNode(rec.id);
				if (!node) continue;
				const meta = changeMeta(rec, authorById.get(rec.id));
				eachPendingFormat(node, (fid, val) => {
					const start = facade.resolveAnchor(val.s);
					const end = facade.resolveAnchor(val.e);
					if (!start || !end) return;
					walkAnchorRange(start, end, order, textLenOf, (bid, from, to) => {
						all.push({
							suggestion: rec.id,
							kind: 'format',
							block: bid,
							offset: from,
							length: to - from,
							text: editor.doc.textOf(bid).slice(from, to),
							marks: { ...val.m },
							formatId: fid,
							...meta
						});
					});
				});
			}

			if (!all.length) return EMPTY_SNAPSHOT;

			all.sort(
				(a, b) =>
					editor.doc.indexOf(a.block) - editor.doc.indexOf(b.block) ||
					a.offset - b.offset ||
					a.at - b.at ||
					cmpStr(a.suggestion, b.suggestion) ||
					cmpStr(a.kind, b.kind) ||
					cmpStr(a.formatId ?? '', b.formatId ?? '') ||
					a.length - b.length
			);

			const byBlock = newMap<BlockId, ReviewChange[]>();
			const blocks = newSet<BlockId>();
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

		const attrRoot = doc.get(ATTRIBUTION_ROOT);
		let attrVersion = 0;
		const stateKey = () => `${suggest.version()}:${editor.doc.version}:${attrVersion}:${access}`;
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
			const affected = newSet<BlockId>(snap.blocks);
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
		const onDocUpdate = (_u: Uint8Array, _origin: unknown, _d: EngineDoc, tr: unknown) => {
			if (destroyed) return;
			if (!suggest.any() && snap.blocks.size === 0) return;
			if ((tr as { changed?: Map<unknown, unknown> } | undefined)?.changed?.has(attrRoot)) {
				attrVersion++;
			}
			syncState(!(tr as { local?: boolean } | undefined)?.local);
		};
		doc.on('update', onDocUpdate);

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

			const crdtSet = newSet<SuggestedChange>();
			const fmtTargets: {
				readonly suggestion: string;
				readonly formatId: string;
				readonly node: EngineNode;
				readonly payload: FormatSuggestionEntry;
			}[] = [];
			const seenFmt = newSet<string>();
			const involvedRecIds = newSet<string>();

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
					const node = suggestNode(ch.suggestion);
					if (node) addFmtTarget(ch.suggestion, ch.formatId, node);
				} else {
					const raw = matchRawChange(ch, liveCrdt);
					if (raw) {
						crdtSet.add(raw);
						involvedRecIds.add(raw.suggestion);
					}
				}
			}

			for (const recId of extraRecIds ?? []) {
				const node = suggestNode(recId);
				if (node) eachPendingFormat(node, (fid) => addFmtTarget(recId, fid, node));
			}

			const crdtChanges = [...crdtSet];
			if (!crdtChanges.length && !fmtTargets.length) return false;

			// Determine writer: accept uses doc.clientID; rejecting own suggestions uses a distinct
			// minted writer of the same author (`w !== doc.clientID && w !== rec.writer`) so both
			// `suggest.ts` (settled vs proposed) and `DocumentRoom(access: 'suggest')` admit it.
			let writer = doc.clientID;
			if (!accept) {
				const recs = suggest.records();
				const involvedWriters = newSet<number>();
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
				if (allOwn) writer = getSelfRejectWriter(involvedWriters);
			}

			withHistorySel(backend, editor, bridge.resetTrack, () => {
				const localClient = doc.clientID;
				const parts = crdtChanges.length ? suggest.decide(crdtChanges, accept) : [];
				runAsWriter(facade, doc, writer, () => {
					if (writer !== localClient) ensureWriterBound(doc, writer, user);
					if (parts.length) suggest.run(parts, undefined, writer);
					const fmtLenOf = (id: BlockId) =>
						facade.isVisibleBlock(id) ? facade.displayLength(id) : null;
					for (const ft of fmtTargets) {
						if (accept) {
							const start = facade.resolveAnchor(ft.payload.s as DocAnchor);
							const end = facade.resolveAnchor(ft.payload.e as DocAnchor);
							if (start && end) {
								walkAnchorRange(start, end, facade.order(), fmtLenOf, (bid, from, to) =>
									facade.formatRange(bid, from, to - from, ft.payload.m)
								);
							}
							ft.node.setAttr(FORMAT_SETTLED_PREFIX + ft.formatId, 1);
						} else ft.node.setAttr(FORMAT_SETTLED_PREFIX + ft.formatId, 0);
					}
				});
			});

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
			if (next === 'edit' && access === 'suggest') return;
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
			const clampedFrom = clamp(from, total);
			const clampedLen = Math.min(Math.max(0, len), total - clampedFrom);
			if (clampedLen <= 0) return null;
			const norm = normalizeMarksForCrdt(marks);
			if (!hasKeys(norm)) return null;
			const s = facade.anchorAt(blockId, clampedFrom, 'right');
			const e = facade.anchorAt(blockId, clampedFrom + clampedLen, 'left');
			if (!s || !e) return null;

			let fid: string | null = null;
			withHistorySel(backend, editor, bridge.resetTrack, () => {
				const rec = ensureActive();
				const recNode = suggestNode(rec.id);
				if (!recNode) return;
				fid = nextId('f');
				runAsWriter(facade, doc, rec.writer, () => {
					ensureWriterBound(doc, rec.writer, user);
					recNode.setAttr(FORMAT_ATTR_PREFIX + fid, { s, e, m: norm });
				});
			});
			if (fid !== null) syncState(false);
			return fid;
		};

		const settleById = (id: string, accept: boolean) =>
			settleChanges(
				snap.changes.filter((c) => c.suggestion === id),
				accept,
				[id]
			);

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
				const label = opts?.label !== undefined ? opts.label : defaultLabel;
				const via = opts?.via !== undefined ? opts.via : defaultVia;
				const id = suggest.open({ ...(label ? { label } : {}), ...(via ? { via } : {}) });
				activeId = id;
				bridge.resetTrack();
				return id;
			},
			proposeFormat,
			accept: (id) => settleById(id, true),
			reject: (id) => settleById(id, false),
			acceptChange: (ch) => settleChanges([ch], true),
			rejectChange: (ch) => settleChanges([ch], false),
			acceptAll: () =>
				settleChanges(
					snap.changes,
					true,
					suggest.records().map((r) => r.id)
				),
			rejectAll: () => {
				const ids = suggest
					.records()
					.filter((r) => access !== 'suggest' || isOwnRecord(r))
					.map((r) => r.id);
				if (access === 'suggest' && !ids.length) return false;
				const ownSet = access === 'suggest' ? newSet(ids) : null;
				return settleChanges(
					ownSet ? snap.changes.filter((c) => ownSet.has(c.suggestion)) : snap.changes,
					false,
					ids
				);
			},
			baseJSON: () => toRuns(facade.toJSON({ suggestions: false })),
			subscribe: (fn) => (subscribers.add(fn), () => void subscribers.delete(fn)),
			destroy: () => {
				if (destroyed) return;
				destroyed = true;
				offSuggest();
				doc.off('update', onDocUpdate);
				subscribers.clear();
				suggest.dispose();
				facade.dispose();
				if (portsOf(editor).review === controller) delete portsOf(editor).review;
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
					const authorAttrs = {
						...(ch.author?.id ? { 'data-review-author': ch.author.id } : {}),
						...(ch.author?.color ? { style: `--edytor-review-color:${ch.author.color}` } : {})
					};
					if (ch.kind === 'insert' || ch.kind === 'delete' || ch.kind === 'format') {
						if (ch.length <= 0) continue;
						inline.push({
							from: ch.offset,
							to: ch.offset + ch.length,
							class: `v9-review-${ch.kind}`,
							attrs: {
								'data-review-id': ch.suggestion,
								'data-review-kind': ch.kind,
								...authorAttrs,
								...(ch.formatId ? { 'data-review-format-id': ch.formatId } : {})
							}
						});
					} else {
						const cls = `v9-review-block-${ch.kind}`;
						attrs = {
							...(attrs ?? authorAttrs),
							class: attrs ? `${attrs.class} ${cls}` : cls,
							'data-review-block': ch.kind,
							'data-review-id': ch.suggestion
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
