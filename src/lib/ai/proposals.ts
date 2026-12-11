import { clamp0, clone, nextId, portsOf, runsLen, runsText } from '../core/local.js';
import { caret } from '../core/selection.js';
import type {
	Anchor,
	BlockDecorator,
	BlockDecorations,
	BlockId,
	BlockSpec,
	ContentRun,
	Editor,
	InlineDecoration,
	Plugin,
	Tx
} from '../core/types.js';
import { diffText, streamMarkdownBlocks } from './diff.js';
import { createGhostOverlay, type GhostOverlayEntry } from './ghost.js';

/** Where an AI proposal applies in the document. */
export type ProposalTarget =
	| {
			readonly kind: 'range';
			readonly blockId: BlockId;
			readonly start: number;
			readonly end: number;
	  }
	| { readonly kind: 'blocks'; readonly blockIds: readonly BlockId[] }
	| { readonly kind: 'after'; readonly blockId: BlockId };

/** Lifecycle status of an AI proposal. */
export type ProposalStatus = 'streaming' | 'ready' | 'stale' | 'accepted' | 'rejected';

/** Immutable snapshot of an AI proposal. */
export type Proposal = {
	readonly id: string;
	readonly target: ProposalTarget;
	readonly label?: string;
	readonly status: ProposalStatus;
	readonly stale: boolean;
	readonly markdown: string;
	readonly blocks: readonly BlockSpec[];
	readonly createdAt: number;
};

/** Handle for incrementally streaming markdown into a proposal without mutating the document. */
export type ProposalStream = {
	readonly id: string;
	append(chunk: string): void;
	set(markdown: string): void;
	finish(): void;
	abort(): void;
	accept(): boolean;
	reject(): boolean;
};

/** Options for {@link createProposals} and {@link aiPlugin}. */
export type ProposalsOptions = {
	/** Optional editor host element for rendering multi-block and trailing ghost overlays. */
	host?: HTMLElement | null;
	/** Called whenever the active proposals list changes. */
	onChange?: (proposals: readonly Proposal[]) => void;
};

/** Options for creating a streamed or ready proposal. */
export type ProposalCreateOptions = {
	readonly id?: string;
	readonly label?: string;
	/** Parse content as markdown (default `true`); `false` treats content as plain text. */
	readonly markdown?: boolean;
};

/** Headless controller managing streaming and pending AI proposals for an editor. */
export type ProposalsController = {
	stream(target: ProposalTarget, opts?: ProposalCreateOptions): ProposalStream;
	propose(
		target: ProposalTarget,
		content: string | readonly BlockSpec[],
		opts?: ProposalCreateOptions
	): Proposal;
	get(id: string): Proposal | undefined;
	list(): readonly Proposal[];
	accept(id: string): boolean;
	reject(id: string): boolean;
	acceptAll(): number;
	rejectAll(): number;
	attachHost(host: HTMLElement | null): void;
	subscribe(fn: (proposals: readonly Proposal[]) => void): () => void;
	destroy(): void;
};

type BlockSnapshot = {
	readonly id: BlockId;
	readonly type: string;
	readonly text: string;
};

type InternalProposal = {
	readonly id: string;
	target: ProposalTarget;
	readonly label?: string;
	status: ProposalStatus;
	stale: boolean;
	markdown: string;
	blocks: BlockSpec[];
	readonly useMarkdown: boolean;
	readonly createdAt: number;
	startAnchor: Anchor | null;
	endAnchor: Anchor | null;
	baselineText: string;
	blockSnapshots: BlockSnapshot[];
};

const isActiveStatus = (status: ProposalStatus): boolean =>
	status === 'streaming' || status === 'ready' || status === 'stale';

const isDecoratedStatus = (status: ProposalStatus): boolean =>
	status === 'streaming' || status === 'ready';

const cloneSpec = (spec: BlockSpec, freshIds: boolean): BlockSpec => ({
	...(freshIds ? { id: nextId('b') } : spec.id !== undefined ? { id: spec.id } : {}),
	type: spec.type,
	...(spec.data ? { data: clone(spec.data) } : {}),
	...(spec.runs?.length
		? {
				runs: spec.runs.map((r) =>
					'atom' in r && freshIds ? { ...clone(r), id: nextId('a') } : clone(r)
				)
			}
		: {}),
	...(spec.children?.length ? { children: spec.children.map((c) => cloneSpec(c, freshIds)) } : {})
});

const cloneSpecs = (specs: readonly BlockSpec[], freshIds = false): BlockSpec[] =>
	specs.map((s) => cloneSpec(s, freshIds));

const insertRunsIntoBlock = (
	tx: Tx,
	blockId: BlockId,
	offset: number,
	runs: readonly ContentRun[]
): number => {
	let cursor = offset;
	for (const r of runs) {
		if ('atom' in r) {
			tx.splice(blockId, cursor, 0, {
				id: r.id || nextId('a'),
				type: r.type,
				...(r.data ? { data: clone(r.data) } : {})
			});
			cursor += 1;
		} else if (r.text.length > 0) {
			tx.splice(blockId, cursor, 0, r.text, r.marks ? clone(r.marks) : undefined);
			cursor += r.text.length;
		}
	}
	return cursor;
};

const affectedBlockIdsOf = (target: ProposalTarget): BlockId[] => {
	if (target.kind === 'blocks') return [...target.blockIds];
	return [target.blockId];
};

const toSnapshot = (entry: InternalProposal): Proposal => ({
	id: entry.id,
	target:
		entry.target.kind === 'blocks'
			? { kind: 'blocks', blockIds: [...entry.target.blockIds] }
			: { ...entry.target },
	...(entry.label !== undefined ? { label: entry.label } : {}),
	status: entry.status,
	stale: entry.stale,
	markdown: entry.markdown,
	blocks: entry.blocks,
	createdAt: entry.createdAt
});

/** Retrieve the `ProposalsController` currently registered on `editor`, if any. */
export const getProposals = (editor: Editor): ProposalsController | undefined =>
	portsOf(editor).ai as ProposalsController | undefined;

/**
 * Create and attach a headless AI proposals controller to `editor`.
 *
 * Proposals live entirely outside the document, CRDT, and undo history until accepted.
 * Inline diffs render through `editor`'s pull decoration system; multi-block and `after`
 * previews render in a read-only overlay layer. Accepting a proposal commits atomically
 * as a single undoable step.
 */
export const createProposals = (
	editor: Editor,
	opts: ProposalsOptions = {}
): ProposalsController => {
	const entries = new Map<string, InternalProposal>();
	const listeners = new Set<(proposals: readonly Proposal[]) => void>();
	if (opts.onChange) listeners.add(opts.onChange);

	const overlay = createGhostOverlay({ host: opts.host });
	let destroyed = false;
	let acceptingId: string | null = null;
	let decoratedBlocks = new Set<BlockId>();

	const releaseAnchors = (entry: InternalProposal) => {
		const set = portsOf(editor.backend).anchors as Set<Anchor> | undefined;
		if (set) {
			if (entry.startAnchor != null) set.delete(entry.startAnchor);
			if (entry.endAnchor != null) set.delete(entry.endAnchor);
		}
		entry.startAnchor = null;
		entry.endAnchor = null;
	};

	const isInlineProposal = (entry: InternalProposal): boolean => {
		if (entry.target.kind !== 'range') return false;
		if (entry.blocks.length === 0) return true;
		if (entry.blocks.length > 1) return false;
		const only = entry.blocks[0]!;
		return (
			(!only.children || only.children.length === 0) &&
			(only.type === 'paragraph' || only.type === editor.defaultBlockType)
		);
	};

	const resolveRange = (
		entry: InternalProposal
	): { blockId: BlockId; from: number; to: number } | null => {
		if (entry.target.kind !== 'range' || !entry.startAnchor || !entry.endAnchor) return null;
		const a = editor.backend.resolveAnchor(entry.startAnchor);
		const b = editor.backend.resolveAnchor(entry.endAnchor);
		if (!a || !b || a.block !== b.block || a.offset > b.offset || !editor.doc.block(a.block))
			return null;
		return { blockId: a.block, from: a.offset, to: b.offset };
	};

	const checkEntryStale = (entry: InternalProposal): boolean => {
		if (entry.stale) return true;
		if (entry.target.kind === 'range') {
			const r = resolveRange(entry);
			if (!r) return true;
			const text = editor.doc.textOf(r.blockId);
			if (text.slice(r.from, r.to) !== entry.baselineText) return true;
			if (
				entry.target.blockId !== r.blockId ||
				entry.target.start !== r.from ||
				entry.target.end !== r.to
			) {
				entry.target = { kind: 'range', blockId: r.blockId, start: r.from, end: r.to };
			}
			return false;
		}
		if (entry.target.kind === 'blocks') {
			if (!entry.blockSnapshots.length) return true;
			for (const snap of entry.blockSnapshots) {
				const b = editor.doc.block(snap.id);
				if (!b || b.type !== snap.type || editor.doc.textOf(snap.id) !== snap.text) return true;
			}
			return false;
		}
		return !editor.doc.block(entry.target.blockId);
	};

	const activeSnapshots = (): Proposal[] => {
		const out: Proposal[] = [];
		for (const entry of entries.values()) {
			if (isActiveStatus(entry.status)) out.push(toSnapshot(entry));
		}
		return out;
	};

	const emit = () => {
		if (!listeners.size) return;
		const snap = activeSnapshots();
		for (const fn of listeners) fn(snap);
	};

	const syncOverlay = () => {
		if (destroyed) return;
		const ghostEntries: GhostOverlayEntry[] = [];
		for (const entry of entries.values()) {
			if (!isDecoratedStatus(entry.status)) continue;
			if (isInlineProposal(entry)) continue;
			if (!entry.blocks.length) continue;
			const anchorBlockId =
				entry.target.kind === 'blocks'
					? entry.target.blockIds[entry.target.blockIds.length - 1]
					: entry.target.blockId;
			if (!anchorBlockId || !editor.doc.block(anchorBlockId)) continue;
			ghostEntries.push({
				id: entry.id,
				anchorBlockId,
				...(entry.label !== undefined ? { label: entry.label } : {}),
				blocks: entry.blocks
			});
		}
		overlay.render(ghostEntries);
	};

	const syncVisuals = (extraIds: readonly BlockId[] = []) => {
		if (destroyed) return;
		const next = new Set<BlockId>();
		for (const entry of entries.values()) {
			if (!isDecoratedStatus(entry.status)) continue;
			for (const id of affectedBlockIdsOf(entry.target)) next.add(id);
		}
		const toInvalidate = new Set<BlockId>([...decoratedBlocks, ...next, ...extraIds]);
		decoratedBlocks = next;
		if (toInvalidate.size) editor.invalidate([...toInvalidate]);
		syncOverlay();
	};

	const decorator: BlockDecorator = (block): BlockDecorations | null => {
		if (destroyed) return null;
		const inlines: InlineDecoration[] = [];
		let attrs: Record<string, string> | undefined;

		const addAttr = (k: string, v: string) => {
			attrs ??= {};
			if (k === 'class' && attrs.class) attrs.class = `${attrs.class} ${v}`;
			else attrs[k] = v;
		};

		const blockText = runsText(block.runs);
		const blockLen = blockText.length;

		for (const entry of entries.values()) {
			if (!isDecoratedStatus(entry.status)) continue;

			if (entry.target.kind === 'range') {
				const r = resolveRange(entry);
				if (!r || r.blockId !== block.id) continue;

				if (isInlineProposal(entry)) {
					addAttr('data-edytor-ai-proposal', entry.id);
					if (entry.status === 'streaming' && !entry.markdown) continue;
					const newText = entry.blocks.length ? runsText(entry.blocks[0]!.runs ?? []) : '';
					const currentSlice = blockText.slice(r.from, r.to);
					const parts = diffText(currentSlice, newText);
					for (let i = 0; i < parts.length; i++) {
						const p = parts[i]!;
						if (p.kind === 'equal') continue;
						if (p.kind === 'delete') {
							const next = parts[i + 1];
							if (next && next.kind === 'insert') {
								inlines.push({
									from: r.from + p.beforeStart,
									to: r.from + p.beforeEnd,
									class: 'edytor-ai-del',
									attrs: {
										'data-edytor-ai-proposal': entry.id,
										'data-edytor-ai-del': ''
									},
									after: next.text
								});
								i++;
							} else if (p.beforeStart < p.beforeEnd) {
								inlines.push({
									from: r.from + p.beforeStart,
									to: r.from + p.beforeEnd,
									class: 'edytor-ai-del',
									attrs: {
										'data-edytor-ai-proposal': entry.id,
										'data-edytor-ai-del': ''
									}
								});
							}
						} else {
							const pos = r.from + p.beforeStart;
							inlines.push(
								pos === 0 && blockLen > 0
									? { from: pos, to: pos, before: p.text }
									: { from: pos, to: pos, after: p.text }
							);
						}
					}
				} else {
					addAttr('class', 'edytor-ai-replace');
					addAttr('data-edytor-ai-proposal', entry.id);
					addAttr('data-edytor-ai-target', '');
				}
			} else if (entry.target.kind === 'blocks') {
				if (!entry.target.blockIds.includes(block.id)) continue;
				addAttr('class', 'edytor-ai-replace');
				addAttr('data-edytor-ai-proposal', entry.id);
				addAttr('data-edytor-ai-target', '');
			} else if (entry.target.kind === 'after') {
				if (entry.target.blockId !== block.id) continue;
				addAttr('data-edytor-ai-proposal', entry.id);
				addAttr('data-edytor-ai-after', '');
			}
		}

		if (!inlines.length && !attrs) return null;
		return {
			...(inlines.length ? { inline: inlines } : {}),
			...(attrs ? { attrs } : {})
		};
	};

	const decos = portsOf(editor).decos as Set<BlockDecorator> | undefined;
	decos?.add(decorator);

	const offChange = editor.onChange(() => {
		if (destroyed) return;
		let changed = false;
		const extraIds: BlockId[] = [];
		for (const entry of entries.values()) {
			if (!isDecoratedStatus(entry.status)) continue;
			if (entry.id === acceptingId) continue;
			const prevIds = affectedBlockIdsOf(entry.target);
			if (checkEntryStale(entry)) {
				entry.stale = true;
				entry.status = 'stale';
				releaseAnchors(entry);
				extraIds.push(...prevIds);
				changed = true;
			} else {
				const nextIds = affectedBlockIdsOf(entry.target);
				if (prevIds[0] !== nextIds[0]) extraIds.push(...prevIds, ...nextIds);
			}
		}
		if (changed || extraIds.length) {
			syncVisuals(extraIds);
			if (changed) emit();
		} else {
			syncOverlay();
		}
	});

	const createEntry = (
		target: ProposalTarget,
		status: 'streaming' | 'ready',
		markdown: string,
		blocks: BlockSpec[],
		opts?: ProposalCreateOptions
	): InternalProposal => {
		const id = opts?.id ?? nextId('ai');
		const existing = entries.get(id);
		if (existing) {
			releaseAnchors(existing);
			entries.delete(id);
		}

		let normalizedTarget: ProposalTarget = target;
		let startAnchor: Anchor | null = null;
		let endAnchor: Anchor | null = null;
		let baselineText = '';
		let blockSnapshots: BlockSnapshot[] = [];
		let stale = false;

		if (target.kind === 'range') {
			const b = editor.doc.block(target.blockId);
			if (!b) {
				stale = true;
			} else {
				const text = editor.doc.textOf(target.blockId);
				const lo = clamp0(Math.min(target.start, target.end), text.length);
				const hi = clamp0(Math.max(target.start, target.end), text.length);
				normalizedTarget = { kind: 'range', blockId: target.blockId, start: lo, end: hi };
				startAnchor = editor.backend.anchorAt({ block: target.blockId, offset: lo });
				endAnchor = editor.backend.anchorAt({ block: target.blockId, offset: hi });
				baselineText = text.slice(lo, hi);
				if (!startAnchor || !endAnchor) stale = true;
			}
		} else if (target.kind === 'blocks') {
			const uniqueIds = [...new Set(target.blockIds)];
			normalizedTarget = { kind: 'blocks', blockIds: uniqueIds };
			if (!uniqueIds.length) {
				stale = true;
			} else {
				for (const bid of uniqueIds) {
					const b = editor.doc.block(bid);
					if (!b) {
						stale = true;
						break;
					}
					blockSnapshots.push({ id: bid, type: b.type, text: editor.doc.textOf(bid) });
				}
			}
		} else {
			normalizedTarget = { kind: 'after', blockId: target.blockId };
			if (!editor.doc.block(target.blockId)) stale = true;
		}

		const entry: InternalProposal = {
			id,
			target: normalizedTarget,
			...(opts?.label !== undefined ? { label: opts.label } : {}),
			status: stale ? 'stale' : status,
			stale,
			markdown,
			blocks,
			useMarkdown: opts?.markdown ?? true,
			createdAt: Date.now(),
			startAnchor: stale ? null : startAnchor,
			endAnchor: stale ? null : endAnchor,
			baselineText,
			blockSnapshots
		};

		if (stale) {
			const set = portsOf(editor.backend).anchors as Set<Anchor> | undefined;
			if (set) {
				if (startAnchor != null) set.delete(startAnchor);
				if (endAnchor != null) set.delete(endAnchor);
			}
		}

		entries.set(id, entry);
		syncVisuals(existing ? affectedBlockIdsOf(existing.target) : []);
		emit();
		return entry;
	};

	const reject = (id: string): boolean => {
		if (destroyed) return false;
		const entry = entries.get(id);
		if (!entry || !isActiveStatus(entry.status)) return false;
		const prevIds = affectedBlockIdsOf(entry.target);
		entry.status = 'rejected';
		releaseAnchors(entry);
		syncVisuals(prevIds);
		emit();
		return true;
	};

	const accept = (id: string): boolean => {
		if (destroyed || editor.readonly) return false;
		const entry = entries.get(id);
		if (!entry || (entry.status !== 'ready' && entry.status !== 'streaming')) return false;

		if (entry.status === 'streaming') {
			entry.blocks = streamMarkdownBlocks(entry.markdown, {
				streaming: false,
				markdown: entry.useMarkdown
			});
		}

		if (checkEntryStale(entry)) {
			const prevIds = affectedBlockIdsOf(entry.target);
			entry.stale = true;
			entry.status = 'stale';
			releaseAnchors(entry);
			syncVisuals(prevIds);
			emit();
			return false;
		}

		const prevIds = affectedBlockIdsOf(entry.target);
		const cloned = cloneSpecs(entry.blocks, true);
		const range = entry.target.kind === 'range' ? resolveRange(entry) : null;
		const inlineRange = isInlineProposal(entry);

		let applied: boolean;
		editor.backend.stopCapturing();
		acceptingId = id;
		try {
			const res = editor.transact((tx) => {
				if (entry.target.kind === 'range') {
					if (!range) return false;
					const { blockId, from, to } = range;
					const total = tx.doc.lengthOf(blockId);

					if (inlineRange) {
						if (to > from) tx.splice(blockId, from, to - from);
						const endCursor =
							cloned.length === 1 && cloned[0]!.runs?.length
								? insertRunsIntoBlock(tx, blockId, from, cloned[0]!.runs)
								: from;
						tx.select(caret(blockId, endCursor));
						return true;
					}

					const pos = tx.doc.positionOf(blockId);
					if (!pos) return false;
					const hasChildren = tx.doc.children(blockId).length > 0;

					if (from === 0 && to === total) {
						const inserted = cloned.length ? tx.insert(pos.parent, pos.index, cloned) : [];
						tx.remove([blockId], hasChildren);
						if (inserted.length) {
							const lastSpec = cloned[cloned.length - 1]!;
							tx.select(caret(inserted[inserted.length - 1]!, runsLen(lastSpec.runs ?? [])));
						}
						return true;
					}

					if (to > from) tx.splice(blockId, from, to - from);
					const hasTail = to < total;
					if (hasTail) tx.split(blockId, from);

					if (from === 0) {
						const inserted = tx.insert(pos.parent, pos.index, cloned);
						tx.remove([blockId], hasChildren);
						if (inserted.length) {
							const lastSpec = cloned[cloned.length - 1]!;
							tx.select(caret(inserted[inserted.length - 1]!, runsLen(lastSpec.runs ?? [])));
						}
						return true;
					}

					const first = cloned[0];
					const firstInline =
						!!first &&
						(!first.children || !first.children.length) &&
						(first.type === 'paragraph' || first.type === editor.defaultBlockType);

					if (firstInline) {
						const endFirst = first.runs?.length
							? insertRunsIntoBlock(tx, blockId, from, first.runs)
							: from;
						const rest = cloned.slice(1);
						if (rest.length) {
							const inserted = tx.insert(pos.parent, pos.index + 1, rest);
							const lastSpec = rest[rest.length - 1]!;
							tx.select(caret(inserted[inserted.length - 1]!, runsLen(lastSpec.runs ?? [])));
						} else {
							tx.select(caret(blockId, endFirst));
						}
						return true;
					}

					const inserted = tx.insert(pos.parent, pos.index + 1, cloned);
					if (inserted.length) {
						const lastSpec = cloned[cloned.length - 1]!;
						tx.select(caret(inserted[inserted.length - 1]!, runsLen(lastSpec.runs ?? [])));
					}
					return true;
				}

				if (entry.target.kind === 'blocks') {
					const sortedIds = [...entry.target.blockIds].sort(
						(a, b) => tx.doc.indexOf(a) - tx.doc.indexOf(b)
					);
					const firstId = sortedIds[0];
					const pos = firstId ? tx.doc.positionOf(firstId) : undefined;
					if (!pos) return false;

					const inserted = cloned.length ? tx.insert(pos.parent, pos.index, cloned) : [];
					tx.remove(sortedIds);

					if (!inserted.length && pos.parent === null) {
						const removedSet = new Set(sortedIds);
						const allRootsRemoved = tx.doc.children(null).every((rid) => removedSet.has(rid));
						if (allRootsRemoved) {
							const [fallbackId] = tx.insert(null, 0, [{ type: editor.defaultBlockType }]);
							if (fallbackId) tx.select(caret(fallbackId, 0));
						}
					} else if (inserted.length) {
						const lastSpec = cloned[cloned.length - 1]!;
						tx.select(caret(inserted[inserted.length - 1]!, runsLen(lastSpec.runs ?? [])));
					}
					return true;
				}

				// target.kind === 'after'
				const pos = tx.doc.positionOf(entry.target.blockId);
				if (!pos) return false;
				if (cloned.length) {
					const inserted = tx.insert(pos.parent, pos.index + 1, cloned);
					const lastSpec = cloned[cloned.length - 1]!;
					tx.select(caret(inserted[inserted.length - 1]!, runsLen(lastSpec.runs ?? [])));
				}
				return true;
			}, 'ai-accept');
			applied = res === true;
		} finally {
			acceptingId = null;
			editor.backend.stopCapturing();
		}

		if (!applied) return false;

		entry.status = 'accepted';
		releaseAnchors(entry);
		syncVisuals(prevIds);
		emit();
		return true;
	};

	const sortKeyOf = (entry: InternalProposal): [number, number] => {
		if (entry.target.kind === 'range') {
			const r = resolveRange(entry);
			const bid = r?.blockId ?? entry.target.blockId;
			return [editor.doc.indexOf(bid), r?.from ?? entry.target.start];
		}
		if (entry.target.kind === 'blocks') {
			const indices = entry.target.blockIds.map((bid) => editor.doc.indexOf(bid));
			return [Math.min(...indices), 0];
		}
		return [editor.doc.indexOf(entry.target.blockId), Number.MAX_SAFE_INTEGER];
	};

	const controller: ProposalsController = {
		stream: (target, createOpts) => {
			const entry = createEntry(target, 'streaming', '', [], createOpts);
			const id = entry.id;
			return {
				id,
				append: (chunk) => {
					if (destroyed || !chunk) return;
					const cur = entries.get(id);
					if (!cur || cur.status !== 'streaming') return;
					cur.markdown += chunk;
					cur.blocks = streamMarkdownBlocks(cur.markdown, {
						streaming: true,
						markdown: cur.useMarkdown
					});
					syncVisuals();
					emit();
				},
				set: (markdown) => {
					if (destroyed) return;
					const cur = entries.get(id);
					if (!cur || cur.status !== 'streaming') return;
					cur.markdown = markdown;
					cur.blocks = streamMarkdownBlocks(cur.markdown, {
						streaming: true,
						markdown: cur.useMarkdown
					});
					syncVisuals();
					emit();
				},
				finish: () => {
					if (destroyed) return;
					const cur = entries.get(id);
					if (!cur || cur.status !== 'streaming') return;
					cur.blocks = streamMarkdownBlocks(cur.markdown, {
						streaming: false,
						markdown: cur.useMarkdown
					});
					if (checkEntryStale(cur)) {
						cur.stale = true;
						cur.status = 'stale';
						releaseAnchors(cur);
					} else {
						cur.status = 'ready';
					}
					syncVisuals();
					emit();
				},
				abort: () => {
					reject(id);
				},
				accept: () => accept(id),
				reject: () => reject(id)
			};
		},
		propose: (target, content, createOpts) => {
			const isString = typeof content === 'string';
			const markdown = isString ? content : '';
			const blocks = isString
				? streamMarkdownBlocks(content, {
						streaming: false,
						markdown: createOpts?.markdown ?? true
					})
				: cloneSpecs(content, false);
			const entry = createEntry(target, 'ready', markdown, blocks, createOpts);
			return toSnapshot(entry);
		},
		get: (id) => {
			const entry = entries.get(id);
			return entry ? toSnapshot(entry) : undefined;
		},
		list: () => activeSnapshots(),
		accept,
		reject,
		acceptAll: () => {
			if (destroyed || editor.readonly) return 0;
			const candidates = [...entries.values()]
				.filter((e) => e.status === 'ready' || e.status === 'streaming')
				.sort((a, b) => {
					const ka = sortKeyOf(a);
					const kb = sortKeyOf(b);
					return kb[0] !== ka[0] ? kb[0] - ka[0] : kb[1] - ka[1];
				});
			let count = 0;
			for (const entry of candidates) {
				if (accept(entry.id)) count++;
			}
			return count;
		},
		rejectAll: () => {
			if (destroyed) return 0;
			const active = [...entries.values()].filter((e) => isActiveStatus(e.status));
			if (!active.length) return 0;
			const invalidated = new Set<BlockId>();
			for (const entry of active) {
				for (const bid of affectedBlockIdsOf(entry.target)) invalidated.add(bid);
				entry.status = 'rejected';
				releaseAnchors(entry);
			}
			syncVisuals([...invalidated]);
			emit();
			return active.length;
		},
		attachHost: (host) => {
			overlay.attachHost(host);
		},
		subscribe: (fn) => {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offChange();
			for (const entry of entries.values()) releaseAnchors(entry);
			entries.clear();
			decos?.delete(decorator);
			if (decoratedBlocks.size) editor.invalidate([...decoratedBlocks]);
			decoratedBlocks.clear();
			overlay.destroy();
			listeners.clear();
			const p = portsOf(editor);
			if (p.ai === controller) delete p.ai;
		}
	};

	portsOf(editor).ai = controller;
	return controller;
};

/** Plugin that attaches a {@link ProposalsController} to an editor and cleans it up on destroy. */
export const aiPlugin =
	(opts?: ProposalsOptions): Plugin =>
	(editor) => {
		const ctrl = createProposals(editor, opts);
		return {
			onDestroy: () => ctrl.destroy()
		};
	};
