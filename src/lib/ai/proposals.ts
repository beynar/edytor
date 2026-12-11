import { clamp0, clone, isSurrSplit, nextId, portsOf, runsLen, runsText } from '../core/local.js';
import { caret } from '../core/selection.js';
import type {
	Anchor,
	AtomRun,
	BlockDecorator,
	BlockDecorations,
	BlockId,
	BlockSpec,
	ContentRun,
	DocView,
	Editor,
	InlineDecoration,
	Marks,
	Plugin,
	Tx
} from '../core/types.js';
import { diffText, streamMarkdownBlocks, toWellFormed } from './diff.js';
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

type BlockSnap = readonly [id: BlockId, parent: BlockId | null, subtree: string];

type Entry = {
	readonly id: string;
	target: ProposalTarget;
	readonly label?: string;
	status: ProposalStatus;
	stale: boolean;
	markdown: string;
	blocks: BlockSpec[];
	readonly useMd: boolean;
	readonly createdAt: number;
	a0: Anchor | null;
	a1: Anchor | null;
	bType: string;
	bData: string;
	bRuns: string;
	snaps: BlockSnap[];
	gaps: string;
};

const MAX_SETTLED = 64;
const ST = 'streaming';
const RD = 'ready';
const SL = 'stale';
const AC = 'accepted';
const RJ = 'rejected';
const RG = 'range';
const BK = 'blocks';
const PG = 'paragraph';
const TC = 'tableCell';
const TR = 'tableRow';
const PFX = 'data-edytor-ai-';
const PROP_ATTR = `${PFX}proposal`;
const BLOCK_PREFIX_RE = /^[ \t]*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|~~~|\|)/;
const CHILD_OF: Record<string, string> = { table: TR, [TR]: TC, columns: 'column' };
const STRUCT_RE = /^(?:tableRow|tableCell|column)$/;

const isActive = (s: ProposalStatus) => s === ST || s === RD || s === SL;
const isDeco = (s: ProposalStatus) => s === ST || s === RD;
const isSettled = (s: ProposalStatus) => s === AC || s === RJ;
const snapOffset = (text: string, off: number, dir: -1 | 1) =>
	isSurrSplit(text, off) ? off + dir : off;

const canon = (v: unknown): string =>
	JSON.stringify(v, (_, x) =>
		x && typeof x === 'object' && !Array.isArray(x)
			? Object.fromEntries(
					Object.keys(x as Record<string, unknown>)
						.sort()
						.map((k) => [k, (x as Record<string, unknown>)[k]])
				)
			: x
	);

const cleanM = (m?: Marks): Marks | undefined => {
	let o: Marks | undefined;
	for (const k in m) if (m[k] != null && m[k] !== false) (o ??= {})[k] = m[k];
	return o;
};

const cutRuns = (runs: readonly ContentRun[], from: number, to: number): ContentRun[] => {
	if (from >= to) return [];
	const out: ContentRun[] = [];
	let pos = 0;
	for (const r of runs) {
		const len = 'atom' in r ? 1 : r.text.length;
		const end = pos + len;
		if (end > from && pos < to)
			out.push(
				'atom' in r
					? r
					: { text: r.text.slice(Math.max(0, from - pos), Math.min(len, to - pos)), marks: r.marks }
			);
		if ((pos = end) >= to) break;
	}
	return out;
};

const serRuns = (rs: readonly ContentRun[]): string => {
	const out: unknown[] = [];
	for (const r of rs) {
		if ('atom' in r) out.push([1, r.id, r.type, r.data ?? null]);
		else if (r.text) {
			const m = cleanM(r.marks) ?? null;
			const prev = out.at(-1) as [number, string, unknown] | undefined;
			if (prev && !prev[0] && canon(prev[2]) === canon(m)) prev[1] += r.text;
			else out.push([0, r.text, m]);
		}
	}
	return canon(out);
};

const serTree = (d: DocView, id: BlockId): string => {
	const b = d.block(id);
	return b
		? canon([b.id, b.type, b.data, serRuns(b.runs), d.children(id).map((c) => serTree(d, c))])
		: '';
};

const sibGaps = (d: DocView, p: BlockId | null, ids: readonly BlockId[]): string => {
	const sibs = d.children(p);
	const f = sibs.indexOf(ids[0]!);
	return f < 0 ? '' : ids.map((id) => sibs.indexOf(id) - f).join(',');
};

const atomSpecOf = (r: AtomRun) => ({
	id: r.id || nextId('a'),
	type: r.type,
	...(r.data ? { data: clone(r.data) } : {})
});

const cloneSpec = (s: BlockSpec, fresh: boolean): BlockSpec => ({
	...(fresh ? { id: nextId('b') } : s.id !== undefined ? { id: s.id } : {}),
	type: s.type,
	...(s.data ? { data: clone(s.data) } : {}),
	...(s.runs?.length
		? {
				runs: s.runs.map((r) =>
					'atom' in r
						? fresh
							? { ...clone(r), id: nextId('a') }
							: clone(r)
						: { ...clone(r), text: toWellFormed(r.text) }
				)
			}
		: {}),
	...(s.children?.length ? { children: s.children.map((c) => cloneSpec(c, fresh)) } : {})
});

const cloneSpecs = (specs: readonly BlockSpec[], fresh = false): BlockSpec[] =>
	specs.map((s) => cloneSpec(s, fresh));

const insertRuns = (tx: Tx, bid: BlockId, off: number, runs: readonly ContentRun[]): number => {
	let cur = off;
	for (const r of runs) {
		if ('atom' in r) tx.splice(bid, cur++, 0, atomSpecOf(r));
		else if (r.text) {
			const clean = toWellFormed(r.text);
			tx.splice(bid, cur, 0, clean, r.marks ? clone(r.marks) : undefined);
			cur += clean.length;
		}
	}
	return cur;
};

const applyInlineDiff = (
	tx: Tx,
	bid: BlockId,
	from: number,
	to: number,
	propRuns: readonly ContentRun[]
): number => {
	const orig = tx.doc.block(bid)?.runs;
	if (!orig) return from;
	const propText = runsText(propRuns);
	const raw = diffText(runsText(orig).slice(from, to), propText);
	let a1 = propText.length;
	for (let i = raw.length - 1; i >= 0; i--) {
		const p = raw[i]!;
		if (p.kind === 'delete') {
			tx.splice(bid, from + p.beforeStart, p.beforeEnd - p.beforeStart);
			continue;
		}
		const a0 = a1 - p.text.length;
		const seg = cutRuns(propRuns, a0, a1);
		a1 = a0;
		if (p.kind === 'insert') {
			const prev = raw[i - 1];
			if (prev?.kind === 'delete') {
				tx.splice(bid, from + prev.beforeStart, prev.beforeEnd - prev.beforeStart);
				insertRuns(tx, bid, from + prev.beforeStart, seg);
				i--;
			} else insertRuns(tx, bid, from + p.beforeStart, seg);
		} else {
			let rel = 0;
			for (const r of seg) {
				const abs = from + p.beforeStart + rel;
				if ('atom' in r) {
					const ex = cutRuns(orig, abs, abs + 1)[0];
					if (!ex || !('atom' in ex) || ex.type !== r.type || canon(ex.data) !== canon(r.data))
						tx.splice(bid, abs, 1, atomSpecOf(r));
					rel++;
				} else {
					const cm = cleanM(r.marks);
					if (cm) {
						const ex = cutRuns(orig, abs, abs + r.text.length);
						const add: Marks = {};
						let any = 0;
						for (const [k, v] of Object.entries(cm))
							if (
								!ex.length ||
								ex.some((er) => !('atom' in er) && canon(er.marks?.[k]) !== canon(v))
							)
								((add[k] = v), (any = 1));
						if (any) tx.format(bid, abs, r.text.length, add);
					}
					rel += r.text.length;
				}
			}
		}
	}
	return from + propText.length;
};

const padEdge = (runs: ContentRun[], ws: string, end: boolean) => {
	if (!ws || (end ? runsText(runs).endsWith(ws) : runsText(runs).startsWith(ws))) return;
	const i = end ? runs.length - 1 : 0;
	const r = runs[i];
	if (r && !('atom' in r) && !cleanM(r.marks)) runs[i] = { text: end ? r.text + ws : ws + r.text };
	else if (end) runs.push({ text: ws });
	else runs.unshift({ text: ws });
};

const affectedOf = (t: ProposalTarget): BlockId[] =>
	t.kind === BK ? [...t.blockIds] : [t.blockId];

const toSnap = (e: Entry): Proposal => ({
	id: e.id,
	target: e.target.kind === BK ? { kind: BK, blockIds: [...e.target.blockIds] } : { ...e.target },
	...(e.label !== undefined ? { label: e.label } : {}),
	status: e.status,
	stale: e.stale,
	markdown: e.markdown,
	blocks: e.blocks,
	createdAt: e.createdAt
});

const selTail = (tx: Tx, ids: readonly BlockId[], specs: readonly BlockSpec[]) => {
	if (ids.length) tx.select(caret(ids.at(-1)!, runsLen(specs.at(-1)!.runs ?? [])));
};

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
	const d = editor.doc;
	const bk = editor.backend;
	const entries = new Map<string, Entry>();
	const listeners = new Set<(proposals: readonly Proposal[]) => void>();
	if (opts.onChange) listeners.add(opts.onChange);

	const overlay = createGhostOverlay({ host: opts.host });
	let destroyed = false;
	let acceptingId: string | null = null;
	let decoBlocks = new Set<BlockId>();

	const dropAnchors = (a0: Anchor | null, a1: Anchor | null) => {
		const set = portsOf(bk).anchors as Set<Anchor> | undefined;
		if (set) {
			if (a0 != null) set.delete(a0);
			if (a1 != null) set.delete(a1);
		}
	};
	const releaseAnchors = (e: Entry) => (dropAnchors(e.a0, e.a1), (e.a0 = e.a1 = null));

	const settle = (e: Entry, status: 'accepted' | 'rejected') => {
		e.status = status;
		releaseAnchors(e);
		if (entries.get(e.id) === e) (entries.delete(e.id), entries.set(e.id, e));
		const ks = [...entries.keys()].filter((k) => isSettled(entries.get(k)!.status));
		while (ks.length > MAX_SETTLED) entries.delete(ks.shift()!);
	};

	const ptOf = (p: BlockId | null) => (p ? (d.block(p)?.type ?? null) : null);
	const isStruct = (t: string) =>
		t !== editor.defaultBlockType &&
		(STRUCT_RE.test(t) ||
			[...editor.blocks.values()].some((x) => x.role?.container && x.defaultChild === t));
	const isLayout = (t: string) => t === 'columns' || !!editor.roleOf(t)?.layout;
	const isInlineSpec = (s?: BlockSpec) =>
		!!s && !s.children?.length && (s.type === PG || s.type === editor.defaultBlockType);
	const isInline = (e: Entry) =>
		e.target.kind === RG &&
		(!e.blocks.length || (e.blocks.length === 1 && isInlineSpec(e.blocks[0])));

	const canPlace = (pt: string | null, ct: string, inLay: boolean): boolean => {
		if (inLay && isLayout(ct)) return false;
		if (!pt) return !isStruct(ct);
		const def = editor.blocks.get(pt);
		const r = def?.role;
		if (r?.void || r?.island || pt === TC) return false;
		const req =
			r?.container && def?.defaultChild && def.defaultChild !== editor.defaultBlockType
				? def.defaultChild
				: CHILD_OF[pt];
		return req ? ct === req : !isStruct(ct);
	};

	const hasLayoutAnc = (p: BlockId | null): boolean => {
		for (let c = p; c; c = d.parentOf(c)) {
			const t = d.block(c)?.type;
			if (t && isLayout(t)) return true;
		}
		return false;
	};

	const canPlaceTree = (pt: string | null, specs: readonly BlockSpec[], inLay: boolean): boolean =>
		specs.every(
			(s) =>
				canPlace(pt, s.type, inLay) &&
				(!s.children?.length || canPlaceTree(s.type, s.children, inLay || isLayout(s.type)))
		);

	const useMdOf = (t: ProposalTarget, o?: ProposalCreateOptions) =>
		o?.markdown ?? !(t.kind === RG && d.block(t.blockId)?.type === 'code');

	const parseMd = (
		md: string,
		t: ProposalTarget,
		useMd: boolean,
		streaming: boolean
	): BlockSpec[] => {
		if (!md) return [];
		const src = toWellFormed(
			streaming && (md.charCodeAt(md.length - 1) & 0xfc00) === 0xd800 ? md.slice(0, -1) : md
		);
		if (!src) return [];
		if (t.kind === RG && ((!useMd && d.block(t.blockId)?.type === 'code') || /^[ \t]+$/.test(src)))
			return [{ type: PG, runs: [{ text: src }] }];
		const blocks = streamMarkdownBlocks(src, { streaming, markdown: useMd });
		if (t.kind === RG && useMd && blocks.length === 1) {
			const only = blocks[0]!;
			if (only.type === PG && !only.children?.length && !BLOCK_PREFIX_RE.test(src)) {
				const lead = /^([ \t]+)/.exec(src)?.[1] ?? '';
				const trail = /(?<!\\)([ \t]+)$/.exec(src)?.[1] ?? '';
				if (lead || trail) {
					const runs: ContentRun[] = [...(only.runs ?? [])];
					padEdge(runs, lead, false);
					padEdge(runs, trail, true);
					blocks[0] = { ...only, runs };
				}
			}
		}
		return blocks;
	};

	const resolveRange = (e: Entry) => {
		if (e.target.kind !== RG || !e.a0 || !e.a1) return null;
		const a = bk.resolveAnchor(e.a0);
		const b = bk.resolveAnchor(e.a1);
		if (!a || !b || a.block !== b.block || a.offset > b.offset || !d.block(a.block)) return null;
		const text = d.textOf(a.block);
		const lo = clamp0(a.offset, text.length);
		const hi = clamp0(b.offset, text.length);
		const from = snapOffset(text, lo, -1);
		return {
			blockId: a.block,
			from,
			to: Math.max(from, lo === hi ? from : snapOffset(text, hi, 1))
		};
	};

	const checkStale = (e: Entry): boolean => {
		if (e.stale) return true;
		const t = e.target;
		if (t.kind === RG) {
			const r = resolveRange(e);
			const b = r && d.block(r.blockId);
			if (
				!r ||
				!b ||
				b.type !== e.bType ||
				canon(b.data) !== e.bData ||
				serRuns(cutRuns(b.runs, r.from, r.to)) !== e.bRuns
			)
				return true;
			if (t.blockId !== r.blockId || t.start !== r.from || t.end !== r.to)
				e.target = { kind: RG, blockId: r.blockId, start: r.from, end: r.to };
			return false;
		}
		if (t.kind === BK) {
			if (!e.snaps.length) return true;
			for (const [id, p, sub] of e.snaps)
				if (!d.block(id) || d.parentOf(id) !== p || serTree(d, id) !== sub) return true;
			return !!e.gaps && sibGaps(d, e.snaps[0]![1], t.blockIds) !== e.gaps;
		}
		return !d.block(t.blockId);
	};

	const activeSnaps = () => [...entries.values()].filter((e) => isActive(e.status)).map(toSnap);
	const emit = () => {
		if (listeners.size) {
			const snap = activeSnaps();
			for (const fn of listeners) fn(snap);
		}
	};

	const syncOverlay = () => {
		if (destroyed) return;
		const list: GhostOverlayEntry[] = [];
		for (const e of entries.values()) {
			if (!isDeco(e.status) || isInline(e) || !e.blocks.length) continue;
			const anchorBlockId = e.target.kind === BK ? e.target.blockIds.at(-1) : e.target.blockId;
			if (anchorBlockId && d.block(anchorBlockId))
				list.push({
					id: e.id,
					anchorBlockId,
					...(e.label !== undefined ? { label: e.label } : {}),
					blocks: e.blocks
				});
		}
		overlay.render(list);
	};

	const syncVisuals = (extra: readonly BlockId[] = []) => {
		if (destroyed) return;
		const next = new Set<BlockId>();
		for (const e of entries.values())
			if (isDeco(e.status)) for (const id of affectedOf(e.target)) next.add(id);
		const inv = new Set<BlockId>([...decoBlocks, ...next, ...extra]);
		decoBlocks = next;
		if (inv.size) editor.invalidate([...inv]);
		syncOverlay();
	};

	const markStale = (e: Entry) => {
		const prev = affectedOf(e.target);
		e.stale = true;
		e.status = SL;
		releaseAnchors(e);
		syncVisuals(prev);
	};

	const decorator: BlockDecorator = (block): BlockDecorations | null => {
		if (destroyed) return null;
		const inlines: InlineDecoration[] = [];
		let attrs: Record<string, string> | undefined;
		const addAttr = (k: string, v: string) => {
			attrs ??= {};
			attrs[k] = k === 'class' && attrs.class ? `${attrs.class} ${v}` : v;
		};
		const markReplace = (id: string) => (
			addAttr('class', 'edytor-ai-replace'),
			addAttr(PROP_ATTR, id),
			addAttr(`${PFX}target`, '')
		);
		const blockText = runsText(block.runs);

		for (const e of entries.values()) {
			if (!isDeco(e.status)) continue;
			const t = e.target;
			if (t.kind === RG) {
				const r = resolveRange(e);
				if (!r || r.blockId !== block.id) continue;
				if (!isInline(e)) {
					markReplace(e.id);
					continue;
				}
				addAttr(PROP_ATTR, e.id);
				if (e.status === ST && !e.markdown) continue;
				const parts = diffText(
					blockText.slice(r.from, r.to),
					e.blocks.length ? runsText(e.blocks[0]!.runs ?? []) : ''
				);
				const delAttrs = { [PROP_ATTR]: e.id, [`${PFX}del`]: '' };
				for (let i = 0; i < parts.length; i++) {
					const p = parts[i]!;
					if (p.kind === 'equal') continue;
					if (p.kind === 'delete') {
						const after = parts[i + 1]?.kind === 'insert' ? parts[++i]!.text : undefined;
						if (after !== undefined || p.beforeStart < p.beforeEnd)
							inlines.push({
								from: r.from + p.beforeStart,
								to: r.from + p.beforeEnd,
								class: 'edytor-ai-del',
								attrs: delAttrs,
								...(after !== undefined ? { after } : {})
							});
					} else {
						const pos = r.from + p.beforeStart;
						inlines.push(
							pos === 0 && blockText.length > 0
								? { from: pos, to: pos, before: p.text }
								: { from: pos, to: pos, after: p.text }
						);
					}
				}
			} else if (t.kind === BK) {
				if (t.blockIds.includes(block.id)) markReplace(e.id);
			} else if (t.blockId === block.id) {
				addAttr(PROP_ATTR, e.id);
				addAttr(`${PFX}after`, '');
			}
		}
		return inlines.length || attrs
			? { ...(inlines.length ? { inline: inlines } : {}), ...(attrs ? { attrs } : {}) }
			: null;
	};

	const decos = portsOf(editor).decos as Set<BlockDecorator> | undefined;
	decos?.add(decorator);

	const offChange = editor.onChange(() => {
		if (destroyed) return;
		let changed = false;
		const extra: BlockId[] = [];
		for (const e of entries.values()) {
			if (!isDeco(e.status) || e.id === acceptingId) continue;
			const prev = affectedOf(e.target);
			if (checkStale(e)) {
				e.stale = true;
				e.status = SL;
				releaseAnchors(e);
				extra.push(...prev);
				changed = true;
			} else if (prev[0] !== affectedOf(e.target)[0]) extra.push(...prev, ...affectedOf(e.target));
		}
		if (changed || extra.length) (syncVisuals(extra), changed && emit());
		else syncOverlay();
	});

	const createEntry = (
		target: ProposalTarget,
		status: 'streaming' | 'ready',
		markdown: string,
		blocks: BlockSpec[],
		useMd: boolean,
		co?: ProposalCreateOptions
	): Entry => {
		const id = co?.id ?? nextId('ai');
		const old = entries.get(id);
		if (old) ((old.status = RJ), releaseAnchors(old), entries.delete(id));
		let norm: ProposalTarget = target;
		let a0: Anchor | null = null;
		let a1: Anchor | null = null;
		let bType = '';
		let bData = '';
		let bRuns = '';
		const snaps: BlockSnap[] = [];
		let gaps = '';
		let stale = false;

		if (target.kind === RG) {
			const b = d.block(target.blockId);
			if (!b) stale = true;
			else {
				const text = d.textOf(target.blockId);
				const r0 = clamp0(Math.min(target.start, target.end), text.length);
				const r1 = clamp0(Math.max(target.start, target.end), text.length);
				const lo = snapOffset(text, r0, -1);
				const hi = Math.max(lo, r0 === r1 ? lo : snapOffset(text, r1, 1));
				norm = { kind: RG, blockId: target.blockId, start: lo, end: hi };
				a0 = bk.anchorAt({ block: target.blockId, offset: lo });
				a1 = bk.anchorAt({ block: target.blockId, offset: hi });
				bType = b.type;
				bData = canon(b.data);
				bRuns = serRuns(cutRuns(b.runs, lo, hi));
				if (!a0 || !a1) stale = true;
			}
		} else if (target.kind === BK) {
			const ids = [...new Set(target.blockIds)];
			norm = { kind: BK, blockIds: ids };
			if (!ids.length) stale = true;
			else {
				const fp = d.parentOf(ids[0]!);
				let sameP = true;
				for (const bid of ids) {
					if (!d.block(bid)) {
						stale = true;
						break;
					}
					const p = d.parentOf(bid);
					if (p !== fp) sameP = false;
					snaps.push([bid, p, serTree(d, bid)]);
				}
				if (!stale && sameP) gaps = sibGaps(d, fp, ids);
			}
		} else {
			norm = { kind: 'after', blockId: target.blockId };
			if (!d.block(target.blockId)) stale = true;
		}

		if (stale) dropAnchors(a0, a1);
		const e: Entry = {
			id,
			target: norm,
			...(co?.label !== undefined ? { label: co.label } : {}),
			status: stale ? SL : status,
			stale,
			markdown,
			blocks,
			useMd,
			createdAt: Date.now(),
			a0: stale ? null : a0,
			a1: stale ? null : a1,
			bType,
			bData,
			bRuns,
			snaps,
			gaps
		};
		entries.set(id, e);
		syncVisuals(old ? affectedOf(old.target) : []);
		emit();
		return e;
	};

	const reject = (id: string): boolean => {
		const e = !destroyed ? entries.get(id) : undefined;
		if (!e || !isActive(e.status)) return false;
		const prev = affectedOf(e.target);
		settle(e, RJ);
		syncVisuals(prev);
		emit();
		return true;
	};

	const canAccept = (
		e: Entry,
		cloned: readonly BlockSpec[],
		range: ReturnType<typeof resolveRange>,
		inline: boolean
	): boolean => {
		const t = e.target;
		if (t.kind === RG) {
			const b = range && d.block(range.blockId);
			if (!range || !b) return false;
			if (inline) return true;
			if (b.type === TC || (!!editor.roleOf(b.type)?.island && isStruct(b.type))) return false;
			const p = d.parentOf(range.blockId);
			const pt = ptOf(p);
			const inLay = hasLayoutAnc(p);
			if (range.from === 0) return canPlaceTree(pt, cloned, inLay);
			return (
				canPlaceTree(pt, isInlineSpec(cloned[0]) ? cloned.slice(1) : cloned, inLay) &&
				(range.to >= d.lengthOf(range.blockId) || canPlace(pt, b.type, inLay))
			);
		}
		if (t.kind === BK) {
			const ids = t.blockIds;
			if (!ids.length || !d.block(ids[0]!)) return false;
			const p = d.parentOf(ids[0]!);
			if (ids.some((bid) => !d.block(bid) || d.parentOf(bid) !== p)) return false;
			const pt = ptOf(p);
			if (!canPlaceTree(pt, cloned, hasLayoutAnc(p))) return false;
			if (!cloned.length) {
				const set = new Set(ids);
				const empties = d.children(p).every((c) => set.has(c));
				if (!p) return !empties || canPlace(null, editor.defaultBlockType, false);
				const r = pt ? editor.roleOf(pt) : undefined;
				if (
					pt === TR ||
					(empties &&
						!!pt &&
						(pt in CHILD_OF ||
							pt === 'column' ||
							pt === TC ||
							!!(r?.container || r?.table || r?.layout || r?.island)))
				)
					return false;
			}
			return true;
		}
		return (
			!!d.block(t.blockId) &&
			canPlaceTree(ptOf(d.parentOf(t.blockId)), cloned, hasLayoutAnc(d.parentOf(t.blockId)))
		);
	};

	const accept = (id: string): boolean => {
		if (destroyed || editor.readonly) return false;
		const e = entries.get(id);
		if (!e || !isDeco(e.status)) return false;
		if (e.status === ST) {
			if (!e.markdown && !e.blocks.length) return false;
			e.blocks = parseMd(e.markdown, e.target, e.useMd, false);
		}
		if (checkStale(e)) return (markStale(e), emit(), false);
		const prev = affectedOf(e.target);
		const cloned = cloneSpecs(e.blocks, true);
		const range = e.target.kind === RG ? resolveRange(e) : null;
		const inline = isInline(e);
		if (!canAccept(e, cloned, range, inline)) return false;

		let applied: boolean;
		bk.stopCapturing();
		acceptingId = id;
		try {
			applied =
				editor.transact((tx) => {
					const t = e.target;
					if (t.kind === RG) {
						if (!range) return false;
						const { blockId, from, to } = range;
						if (inline) {
							tx.select(
								caret(
									blockId,
									applyInlineDiff(
										tx,
										blockId,
										from,
										to,
										cloned.length === 1 ? (cloned[0]!.runs ?? []) : []
									)
								)
							);
							return true;
						}
						const pos = tx.doc.positionOf(blockId);
						if (!pos) return false;
						const total = tx.doc.lengthOf(blockId);
						if (from === 0) {
							if (to < total) (to > 0 && tx.splice(blockId, 0, to), tx.split(blockId, 0));
							const ins = cloned.length ? tx.insert(pos.parent, pos.index, cloned) : [];
							tx.remove([blockId], tx.doc.children(blockId).length > 0);
							selTail(tx, ins, cloned);
							return true;
						}
						if (to > from) tx.splice(blockId, from, to - from);
						if (to < total) tx.split(blockId, from);
						const head = isInlineSpec(cloned[0]) ? cloned[0]! : null;
						const rest = head ? cloned.slice(1) : cloned;
						const end = head?.runs?.length ? insertRuns(tx, blockId, from, head.runs) : from;
						if (rest.length) selTail(tx, tx.insert(pos.parent, pos.index + 1, rest), rest);
						else if (head) tx.select(caret(blockId, end));
						return true;
					}
					if (t.kind === BK) {
						const sorted = [...t.blockIds].sort((a, b) => tx.doc.indexOf(a) - tx.doc.indexOf(b));
						const pos = sorted[0] ? tx.doc.positionOf(sorted[0]) : undefined;
						if (!pos) return false;
						const ins = cloned.length ? tx.insert(pos.parent, pos.index, cloned) : [];
						tx.remove(sorted);
						if (!ins.length && pos.parent === null) {
							const set = new Set(sorted);
							if (tx.doc.children(null).every((rid) => set.has(rid))) {
								const [fb] = tx.insert(null, 0, [{ type: editor.defaultBlockType }]);
								if (fb) tx.select(caret(fb, 0));
							}
						} else selTail(tx, ins, cloned);
						return true;
					}
					const pos = tx.doc.positionOf(t.blockId);
					if (!pos) return false;
					if (cloned.length) selTail(tx, tx.insert(pos.parent, pos.index + 1, cloned), cloned);
					return true;
				}, 'ai-accept') === true;
		} finally {
			acceptingId = null;
			bk.stopCapturing();
		}
		if (!applied) return false;
		settle(e, AC);
		syncVisuals(prev);
		emit();
		return true;
	};

	const sortKey = (e: Entry): [number, number] => {
		const t = e.target;
		if (t.kind === RG) {
			const r = resolveRange(e);
			return [d.indexOf(r?.blockId ?? t.blockId), r?.from ?? t.start];
		}
		if (t.kind === BK) {
			const idxs = t.blockIds.map((bid) => d.indexOf(bid));
			return [idxs.length ? Math.max(...idxs) : -1, Number.MAX_SAFE_INTEGER - 1];
		}
		return [d.indexOf(t.blockId), Number.MAX_SAFE_INTEGER];
	};

	const controller: ProposalsController = {
		stream: (target, co) => {
			const e = createEntry(target, ST, '', [], useMdOf(target, co), co);
			const id = e.id;
			const live = () => (!destroyed && entries.get(id) === e && e.status === ST ? e : null);
			const pushMd = (cur: Entry) => {
				cur.blocks = parseMd(cur.markdown, cur.target, cur.useMd, true);
				syncVisuals();
				emit();
			};
			return {
				id,
				append: (chunk) => {
					const cur = chunk ? live() : null;
					if (cur) ((cur.markdown += chunk), pushMd(cur));
				},
				set: (md) => {
					const cur = live();
					if (cur) ((cur.markdown = md), pushMd(cur));
				},
				finish: () => {
					const cur = live();
					if (!cur) return;
					if (!cur.markdown && !cur.blocks.length) {
						const prev = affectedOf(cur.target);
						settle(cur, RJ);
						syncVisuals(prev);
						emit();
						return;
					}
					cur.blocks = parseMd(cur.markdown, cur.target, cur.useMd, false);
					if (checkStale(cur)) markStale(cur);
					else ((cur.status = RD), syncVisuals());
					emit();
				},
				abort: () => {
					if (entries.get(id) === e) reject(id);
				},
				accept: () => (entries.get(id) === e ? accept(id) : false),
				reject: () => (entries.get(id) === e ? reject(id) : false)
			};
		},
		propose: (target, content, co) => {
			const useMd = useMdOf(target, co);
			const isStr = typeof content === 'string';
			const blocks = isStr ? parseMd(content, target, useMd, false) : cloneSpecs(content);
			return toSnap(createEntry(target, RD, isStr ? content : '', blocks, useMd, co));
		},
		get: (id) => {
			const e = entries.get(id);
			return e ? toSnap(e) : undefined;
		},
		list: activeSnaps,
		accept,
		reject,
		acceptAll: () => {
			if (destroyed || editor.readonly) return 0;
			const list = [...entries.values()]
				.filter((e) => e.status === RD)
				.sort((a, b) => {
					const ka = sortKey(a);
					const kb = sortKey(b);
					return kb[0] !== ka[0] ? kb[0] - ka[0] : kb[1] - ka[1];
				});
			let n = 0;
			for (const e of list) if (accept(e.id)) n++;
			return n;
		},
		rejectAll: () => {
			if (destroyed) return 0;
			const active = [...entries.values()].filter((e) => isActive(e.status));
			if (!active.length) return 0;
			const inv = new Set<BlockId>();
			for (const e of active) {
				for (const bid of affectedOf(e.target)) inv.add(bid);
				settle(e, RJ);
			}
			syncVisuals([...inv]);
			emit();
			return active.length;
		},
		attachHost: (host) => overlay.attachHost(host),
		subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offChange();
			for (const e of entries.values()) releaseAnchors(e);
			entries.clear();
			decos?.delete(decorator);
			if (decoBlocks.size) editor.invalidate([...decoBlocks]);
			decoBlocks.clear();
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
		return { onDestroy: () => ctrl.destroy() };
	};
