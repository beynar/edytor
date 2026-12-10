/**
 * This oracle owns Edytor v9's dual-backend equivalence and editing history
 * promises across `createLocalBackend`, `createCrdtBackend`, `createEditor`,
 * and `repairSelection`, checked after each commit, history step, command, and
 * peer sync. It owns `src/lib/core/local.ts#createLocalBackend`,
 * `src/lib/crdt/v9/backend.ts#createCrdtBackend`, and
 * `src/lib/core/selection.ts#repairSelection`.
 *
 * ```ts
 * local.commit(ops); crdt.commit(ops)
 * // → identical JsonDoc, order, and marks matching an independent tree model
 * // → no-op and no throw when targets are missing or would form a cycle
 * // → clearing a mark with false, null, or undefined removes that mark key
 * // → remove(..., promote: true) preserves sibling order regardless of id order
 *
 * local.undo(); crdt.undo() // → identical restored JsonDoc and canUndo/canRedo
 * peerA.applyUpdate(peerB.encodeState()); peerB.applyUpdate(peerA.encodeState())
 * // → identical converged JsonDoc and acyclic parent/child tree on both peers
 * ```
 *
 * The obvious mistake when implementing a second backend over a CRDT is
 * trusting callers to pass already-validated targets and canonical mark values.
 * A caller that clears bold with `{ bold: false }`, removes a nested parent and
 * child in child-first order with `promote: true`, or passes a stale target id
 * gets a clean normalized state on `createLocalBackend` while a naive CRDT
 * backend stores `bold: false`, reverses promoted siblings, creates a spurious
 * undo entry, or crashes.
 *
 * Three moving parts govern the contract: the **document tree** (ordered block
 * nodes with normalized inline runs and document metadata), the **history
 * stack** (sealed undo/redo groups), and the **peer state** (encoded Yjs
 * updates exchanged across concurrent CRDT peers).
 *
 * Laws:
 * - For every sequence of the 8 atomic operations (including boundary offsets,
 *   falsy mark clears, missing targets, cycle-forming moves/merges, and
 *   multi-id promoted removals), `createLocalBackend` and `createCrdtBackend`
 *   both return without throwing, match the independent tree model, and agree
 *   on `toJSON()` and `order()` (`README.md`, "Dual backend, one API";
 *   `src/lib/core/types.ts`, `Op`).
 * - For every sequence of sealed edits followed by `undo()` and `redo()`, both
 *   backends agree on `canUndo()`, `canRedo()`, and restore the exact snapshot
 *   from before the undone group (`src/lib/core/types.ts`, `DocBackend`).
 * - For every sequence of core editor commands (`insertText`, `deleteBackward`,
 *   `deleteForward`, `splitBlock`, `toggleMark`, `nestBlock`, `unnestBlock`,
 *   `undo`, `redo`), `createEditor` on both backends agrees on normalized
 *   document structure, selection coordinates, and `repairSelection` validity.
 * - For every pair of concurrent operation sequences on two `createCrdtBackend`
 *   peers seeded from the same document, full state exchange converges both
 *   peers to identical `toJSON()` and an acyclic tree.
 *
 * The model maintains an independent plain-object tree and snapshot stack
 * without importing any production runtime code. Histories use symbolic block
 * indices resolved against the current model tree so every generated and shrunk
 * history stays structurally meaningful while explicitly exercising boundary
 * and invalid-target states through constructed histories.
 *
 * Limits: CRDT random-key merge order for concurrent moves to the exact same
 * sibling slot is checked for peer convergence rather than a fixed
 * deterministic order.
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { caret, rangeSelection, repairSelection } from '../../lib/core/selection.js';
import type {
	BlockId,
	BlockSpec,
	ContentRun,
	DocBackend,
	DocView,
	JsonDoc,
	Marks,
	Op,
	Selection,
	TextRun
} from '../../lib/core/types.js';
import {
	deleteBackward,
	deleteForward,
	insertText,
	splitBlock,
	toggleMark
} from '../../lib/commands/text.js';
import { nestBlock, unnestBlock } from '../../lib/commands/blocks.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';

// ── Independent Pure Model (zero production runtime imports) ────────────────

type ModelNode = {
	id: string;
	type: string;
	parent: string | null;
	data: Record<string, unknown>;
	runs: ContentRun[];
	children: string[];
};

type ModelState = {
	nodes: Map<string, ModelNode>;
	roots: string[];
	docData: Record<string, unknown>;
};

const modelCleanMarks = (m?: Marks): Marks | undefined => {
	if (!m) return undefined;
	const out: Marks = {};
	let count = 0;
	for (const k of Object.keys(m).sort()) {
		const v = m[k];
		if (v !== undefined && v !== null && v !== false) {
			out[k] = v;
			count++;
		}
	}
	return count > 0 ? out : undefined;
};

const modelSameMarks = (a?: Marks, b?: Marks): boolean => {
	const ca = modelCleanMarks(a);
	const cb = modelCleanMarks(b);
	if (!ca && !cb) return true;
	if (!ca || !cb) return false;
	const ka = Object.keys(ca);
	const kb = Object.keys(cb);
	return ka.length === kb.length && ka.every((k) => ca[k] === cb[k]);
};

const modelNormalizeRuns = (runs: readonly ContentRun[]): ContentRun[] => {
	const out: ContentRun[] = [];
	for (const r of runs) {
		if ('atom' in r) {
			out.push({
				atom: true,
				id: r.id,
				type: r.type,
				...(r.data && Object.keys(r.data).length ? { data: structuredClone(r.data) } : {})
			});
		} else if (r.text.length > 0) {
			const marks = modelCleanMarks(r.marks);
			const prev = out.at(-1);
			if (prev && !('atom' in prev) && modelSameMarks(prev.marks, marks)) {
				out[out.length - 1] = marks
					? { text: prev.text + r.text, marks }
					: { text: prev.text + r.text };
			} else {
				out.push(marks ? { text: r.text, marks } : { text: r.text });
			}
		}
	}
	return out;
};

const modelRunLen = (r: ContentRun): number => ('atom' in r ? 1 : r.text.length);
const modelRunsLen = (runs: readonly ContentRun[]): number =>
	runs.reduce((acc, r) => acc + modelRunLen(r), 0);

const modelSliceRuns = (runs: readonly ContentRun[], from: number, to: number): ContentRun[] => {
	if (from >= to) return [];
	const out: ContentRun[] = [];
	let pos = 0;
	for (const r of runs) {
		const len = modelRunLen(r);
		const end = pos + len;
		if (end > from && pos < to) {
			if ('atom' in r) {
				out.push(r);
			} else {
				const text = r.text.slice(Math.max(0, from - pos), Math.min(len, to - pos));
				if (text) out.push(r.marks ? { text, marks: { ...r.marks } } : { text });
			}
		}
		pos = end;
		if (pos >= to) break;
	}
	return modelNormalizeRuns(out);
};

const modelCloneState = (st: ModelState): ModelState => ({
	nodes: new Map(
		[...st.nodes.entries()].map(([id, n]) => [
			id,
			{
				id: n.id,
				type: n.type,
				parent: n.parent,
				data: structuredClone(n.data),
				runs: structuredClone(n.runs),
				children: [...n.children]
			}
		])
	),
	roots: [...st.roots],
	docData: structuredClone(st.docData)
});

const modelFromJson = (doc: JsonDoc): ModelState => {
	const nodes = new Map<string, ModelNode>();
	const add = (spec: BlockSpec, parent: string | null): string => {
		const id = spec.id!;
		const node: ModelNode = {
			id,
			type: spec.type,
			parent,
			data: spec.data ? structuredClone(spec.data) : {},
			runs: modelNormalizeRuns(spec.runs ?? []),
			children: []
		};
		nodes.set(id, node);
		for (const c of spec.children ?? []) node.children.push(add(c, id));
		return id;
	};
	const roots = doc.children.map((c) => add(c, null));
	return { nodes, roots, docData: doc.data ? structuredClone(doc.data) : {} };
};

const canonicalObj = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(canonicalObj);
	if (v && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			const val = (v as Record<string, unknown>)[k];
			if (val !== undefined) out[k] = canonicalObj(val);
		}
		return out;
	}
	return v;
};

const modelOrder = (st: ModelState): string[] => {
	const out: string[] = [];
	const walk = (ids: readonly string[]) => {
		for (const id of ids) {
			const n = st.nodes.get(id);
			if (!n) continue;
			out.push(id);
			walk(n.children);
		}
	};
	walk(st.roots);
	return out;
};

const modelToJson = (st: ModelState): JsonDoc => {
	const toSpec = (id: string): BlockSpec => {
		const n = st.nodes.get(id)!;
		const dataKeys = Object.keys(n.data);
		return {
			id: n.id,
			type: n.type,
			...(dataKeys.length ? { data: canonicalObj(n.data) as Record<string, unknown> } : {}),
			...(n.runs.length ? { runs: canonicalObj(n.runs) as ContentRun[] } : {}),
			...(n.children.length ? { children: n.children.map(toSpec) } : {})
		};
	};
	const docDataKeys = Object.keys(st.docData);
	return {
		...(docDataKeys.length ? { data: canonicalObj(st.docData) as Record<string, unknown> } : {}),
		children: st.roots.map(toSpec)
	};
};

const clampNum = (n: number, max: number): number => (n < 0 ? 0 : n > max ? max : n);

const modelKidsOf = (st: ModelState, p: string | null): string[] =>
	p === null ? st.roots : (st.nodes.get(p)?.children ?? []);

const modelHasAnc = (
	st: ModelState,
	start: string | null,
	match: (id: string) => boolean
): boolean => {
	let cur = start;
	while (cur !== null) {
		if (match(cur)) return true;
		cur = st.nodes.get(cur)?.parent ?? null;
	}
	return false;
};

const modelDepth = (st: ModelState, id: string): number => {
	let d = 0;
	let cur = st.nodes.get(id)?.parent ?? null;
	while (cur !== null) {
		d++;
		cur = st.nodes.get(cur)?.parent ?? null;
	}
	return d;
};

const modelApplyOp = (st: ModelState, op: Op): boolean => {
	switch (op.op) {
		case 'splice': {
			const n = st.nodes.get(op.block);
			if (!n) return false;
			const total = modelRunsLen(n.runs);
			const a = clampNum(op.offset, total);
			const b = Math.max(a, clampNum(a + op.del, total));
			const ins: ContentRun[] =
				op.ins === undefined
					? []
					: typeof op.ins === 'string'
						? [{ text: op.ins, marks: modelCleanMarks(op.marks) }]
						: [
								{
									atom: true,
									id: op.ins.id!,
									type: op.ins.type,
									...(op.ins.data && Object.keys(op.ins.data).length
										? { data: structuredClone(op.ins.data) }
										: {})
								}
							];
			const next = modelNormalizeRuns([
				...modelSliceRuns(n.runs, 0, a),
				...ins,
				...modelSliceRuns(n.runs, b, total)
			]);
			const changed = JSON.stringify(canonicalObj(n.runs)) !== JSON.stringify(canonicalObj(next));
			n.runs = next;
			return changed || op.del > 0 || ins.length > 0;
		}
		case 'format': {
			const n = st.nodes.get(op.block);
			if (!n || op.len <= 0) return false;
			const total = modelRunsLen(n.runs);
			const a = clampNum(op.offset, total);
			const b = Math.max(a, clampNum(a + op.len, total));
			if (a >= b) return false;
			const mid = modelSliceRuns(n.runs, a, b).map((r): ContentRun => {
				if ('atom' in r) return r;
				const merged = modelCleanMarks({ ...r.marks, ...op.marks });
				return merged ? ({ text: r.text, marks: merged } satisfies TextRun) : { text: r.text };
			});
			n.runs = modelNormalizeRuns([
				...modelSliceRuns(n.runs, 0, a),
				...mid,
				...modelSliceRuns(n.runs, b, total)
			]);
			return true;
		}
		case 'insert': {
			if (!op.blocks.length || (op.parent !== null && !st.nodes.has(op.parent))) return false;
			const kids = modelKidsOf(st, op.parent);
			const addTree = (spec: BlockSpec, parent: string | null): string => {
				const id = spec.id!;
				const node: ModelNode = {
					id,
					type: spec.type,
					parent,
					data: spec.data ? structuredClone(spec.data) : {},
					runs: modelNormalizeRuns(spec.runs ?? []),
					children: []
				};
				st.nodes.set(id, node);
				for (const c of spec.children ?? []) node.children.push(addTree(c, id));
				return id;
			};
			const ids = op.blocks.map((s) => addTree(s, op.parent));
			kids.splice(clampNum(op.index, kids.length), 0, ...ids);
			return true;
		}
		case 'remove': {
			const set = new Set(op.ids.filter((id) => st.nodes.has(id)));
			if (!set.size) return false;
			const order = op.promote
				? [...set].sort((a, b) => modelDepth(st, b) - modelDepth(st, a))
				: [...set];
			const collectSubtree = (id: string, out: string[] = []): string[] => {
				const node = st.nodes.get(id);
				if (!node) return out;
				out.push(id);
				for (const c of node.children) collectSubtree(c, out);
				return out;
			};
			for (const id of order) {
				const n = st.nodes.get(id);
				if (!n) continue;
				const promoted = op.promote ? n.children.filter((c) => !set.has(c)) : [];
				const parentKids = modelKidsOf(st, n.parent);
				const idx = parentKids.indexOf(id);
				if (idx >= 0) parentKids.splice(idx, 1, ...promoted);
				for (const cid of promoted) st.nodes.get(cid)!.parent = n.parent;
				for (const sid of op.promote ? [id] : collectSubtree(id)) st.nodes.delete(sid);
			}
			return true;
		}
		case 'move': {
			const live = [...new Set(op.ids.filter((id) => st.nodes.has(id)))];
			const pruned = live.filter(
				(id) => !modelHasAnc(st, st.nodes.get(id)!.parent, (anc) => live.includes(anc))
			);
			if (
				!pruned.length ||
				(op.parent !== null && !st.nodes.has(op.parent)) ||
				modelHasAnc(st, op.parent, (anc) => pruned.includes(anc))
			) {
				return false;
			}
			let dest = op.index;
			for (const id of pruned) {
				const oldP = st.nodes.get(id)!.parent;
				const oldKids = modelKidsOf(st, oldP);
				const at = oldKids.indexOf(id);
				if (at >= 0) {
					oldKids.splice(at, 1);
					if (oldP === op.parent && at < dest) dest--;
				}
			}
			for (const id of pruned) st.nodes.get(id)!.parent = op.parent;
			const targetKids = modelKidsOf(st, op.parent);
			targetKids.splice(clampNum(dest, targetKids.length), 0, ...pruned);
			return true;
		}
		case 'patch': {
			if (op.target === null) {
				if (!op.data) return false;
				for (const [k, v] of Object.entries(op.data)) {
					if (v === undefined) delete st.docData[k];
					else st.docData[k] = structuredClone(v);
				}
				return true;
			}
			const n = st.nodes.get(op.target);
			if (!n) return false;
			if (op.type !== undefined) n.type = op.type;
			if (op.data) {
				for (const [k, v] of Object.entries(op.data)) {
					if (v === undefined) delete n.data[k];
					else n.data[k] = structuredClone(v);
				}
			}
			return true;
		}
		case 'split': {
			const n = st.nodes.get(op.block);
			if (!n) return false;
			const total = modelRunsLen(n.runs);
			const at = clampNum(op.offset, total);
			const tail = modelSliceRuns(n.runs, at, total);
			n.runs = modelSliceRuns(n.runs, 0, at);
			st.nodes.set(op.newId, {
				id: op.newId,
				type: op.type ?? n.type,
				parent: n.parent,
				data: {},
				runs: tail,
				children: []
			});
			const kids = modelKidsOf(st, n.parent);
			const pos = kids.indexOf(n.id);
			kids.splice(pos >= 0 ? pos + 1 : kids.length, 0, op.newId);
			return true;
		}
		case 'merge': {
			const from = st.nodes.get(op.from);
			const into = st.nodes.get(op.into);
			if (
				!from ||
				!into ||
				from.id === into.id ||
				modelHasAnc(st, into.parent, (c) => c === from.id)
			) {
				return false;
			}
			into.runs = modelNormalizeRuns([...into.runs, ...from.runs]);
			const fromParentKids = modelKidsOf(st, from.parent);
			const fromIdx = fromParentKids.indexOf(from.id);
			if (from.parent === into.id) {
				if (fromIdx >= 0) fromParentKids.splice(fromIdx, 1, ...from.children);
			} else {
				if (fromIdx >= 0) fromParentKids.splice(fromIdx, 1);
				if (from.children.length) into.children.push(...from.children);
			}
			for (const cid of from.children) st.nodes.get(cid)!.parent = into.id;
			st.nodes.delete(from.id);
			return true;
		}
	}
};

// ── Shared Symbolic Action Grammar for Law 1 & Law 2 ────────────────────────

type MarkActionVal = 'true' | 'false' | 'null' | 'undefined';

type OpStep =
	| {
			kind: 'splice';
			blockIdx: number;
			missing: boolean;
			offsetMode: 'inbounds' | 'neg' | 'oob';
			offsetNum: number;
			del: number;
			insText: string | null;
			insAtom: boolean;
			bold: boolean;
	  }
	| {
			kind: 'format';
			blockIdx: number;
			offset: number;
			len: number;
			markKey: 'bold' | 'italic';
			markVal: MarkActionVal;
	  }
	| {
			kind: 'insert';
			parentIdx: number | null;
			missingParent: boolean;
			index: number;
			text: string;
			type: 'paragraph' | 'heading' | 'todo';
	  }
	| {
			kind: 'remove';
			targetIdxs: readonly number[];
			promote: boolean;
			includeMissing: boolean;
	  }
	| {
			kind: 'move';
			targetIdxs: readonly number[];
			parentMode: 'root' | 'block' | 'self' | 'descendant' | 'missing';
			parentIdx: number;
			index: number;
	  }
	| {
			kind: 'patch';
			targetDoc: boolean;
			blockIdx: number;
			setKey: 'title' | 'level' | 'checked';
			clearKey: boolean;
			newType: 'paragraph' | 'heading' | null;
	  }
	| {
			kind: 'split';
			blockIdx: number;
			missing: boolean;
			offset: number;
	  }
	| {
			kind: 'merge';
			fromIdx: number;
			intoIdx: number;
			mode: 'normal' | 'self' | 'ancestor-into-desc' | 'missing-from' | 'missing-into';
	  };

type OpsHistory = {
	initialTexts: readonly string[];
	nested: boolean;
	steps: readonly OpStep[];
};

type ResolvedOpsPlan = {
	initial: JsonDoc;
	ops: readonly { op: Op; stateTags: readonly string[] }[];
};

const opStepArb: fc.Arbitrary<OpStep> = fc.oneof(
	fc.record({
		kind: fc.constant('splice' as const),
		blockIdx: fc.integer({ min: 0, max: 6 }),
		missing: fc.boolean(),
		offsetMode: fc.constantFrom('inbounds' as const, 'neg' as const, 'oob' as const),
		offsetNum: fc.integer({ min: 0, max: 12 }),
		del: fc.integer({ min: 0, max: 5 }),
		insText: fc.option(fc.string({ minLength: 0, maxLength: 6 }), { nil: null }),
		insAtom: fc.boolean(),
		bold: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('format' as const),
		blockIdx: fc.integer({ min: 0, max: 6 }),
		offset: fc.integer({ min: 0, max: 10 }),
		len: fc.integer({ min: 0, max: 6 }),
		markKey: fc.constantFrom('bold' as const, 'italic' as const),
		markVal: fc.constantFrom(
			'true' as const,
			'false' as const,
			'null' as const,
			'undefined' as const
		)
	}),
	fc.record({
		kind: fc.constant('insert' as const),
		parentIdx: fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }),
		missingParent: fc.boolean(),
		index: fc.integer({ min: -2, max: 10 }),
		text: fc.string({ minLength: 0, maxLength: 6 }),
		type: fc.constantFrom('paragraph' as const, 'heading' as const, 'todo' as const)
	}),
	fc.record({
		kind: fc.constant('remove' as const),
		targetIdxs: fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 3 }),
		promote: fc.boolean(),
		includeMissing: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('move' as const),
		targetIdxs: fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 2 }),
		parentMode: fc.constantFrom(
			'root' as const,
			'block' as const,
			'self' as const,
			'descendant' as const,
			'missing' as const
		),
		parentIdx: fc.integer({ min: 0, max: 6 }),
		index: fc.integer({ min: -2, max: 10 })
	}),
	fc.record({
		kind: fc.constant('patch' as const),
		targetDoc: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 6 }),
		setKey: fc.constantFrom('title' as const, 'level' as const, 'checked' as const),
		clearKey: fc.boolean(),
		newType: fc.option(fc.constantFrom('paragraph' as const, 'heading' as const), { nil: null })
	}),
	fc.record({
		kind: fc.constant('split' as const),
		blockIdx: fc.integer({ min: 0, max: 6 }),
		missing: fc.boolean(),
		offset: fc.integer({ min: 0, max: 14 })
	}),
	fc.record({
		kind: fc.constant('merge' as const),
		fromIdx: fc.integer({ min: 0, max: 6 }),
		intoIdx: fc.integer({ min: 0, max: 6 }),
		mode: fc.constantFrom(
			'normal' as const,
			'self' as const,
			'ancestor-into-desc' as const,
			'missing-from' as const,
			'missing-into' as const
		)
	})
);

const opsHistoryArb: fc.Arbitrary<OpsHistory> = fc.record({
	initialTexts: fc.array(fc.string({ minLength: 0, maxLength: 12 }), {
		minLength: 2,
		maxLength: 4
	}),
	nested: fc.boolean(),
	steps: fc.array(opStepArb, { minLength: 1, maxLength: 10 })
});

const decodeMarkVal = (v: MarkActionVal): unknown =>
	v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : undefined;

const resolveOpsHistory = (h: OpsHistory): ResolvedOpsPlan => {
	let seq = 0;
	const mint = () => `n_${++seq}`;
	const initialChildren: BlockSpec[] = h.nested
		? [
				{
					id: 'init_0',
					type: 'paragraph',
					data: { tag: 'root' },
					...(h.initialTexts[0]
						? {
								runs: [
									{ text: h.initialTexts[0], marks: { bold: true } },
									{ atom: true, id: 'init_a0', type: 'mention', data: { label: 'Ada' } }
								]
							}
						: {}),
					children: [
						{
							id: 'init_1',
							type: 'paragraph',
							...(h.initialTexts[1] ? { runs: [{ text: h.initialTexts[1] }] } : {}),
							children: [{ id: 'init_2', type: 'paragraph', runs: [{ text: 'leaf' }] }]
						},
						{ id: 'init_3', type: 'paragraph', runs: [{ text: 'sib' }] }
					]
				},
				...h.initialTexts.slice(2).map((t, i) => ({
					id: `init_${i + 4}`,
					type: 'paragraph',
					...(t ? { runs: [{ text: t }] } : {})
				}))
			]
		: h.initialTexts.map((t, i) => ({
				id: `init_${i}`,
				type: 'paragraph',
				...(t ? { runs: [{ text: t }] } : {})
			}));
	const initial: JsonDoc = { children: initialChildren };
	const st = modelFromJson(initial);
	const resolved: { op: Op; stateTags: string[] }[] = [];

	for (const step of h.steps) {
		const order = modelOrder(st);
		const pick = (i: number): string | null =>
			order.length ? order[Math.abs(i) % order.length]! : null;
		const tags: string[] = [];
		let op: Op;

		switch (step.kind) {
			case 'splice': {
				const target = step.missing ? 'missing_blk' : (pick(step.blockIdx) ?? 'missing_blk');
				const len = st.nodes.get(target) ? modelRunsLen(st.nodes.get(target)!.runs) : 0;
				const offset =
					step.offsetMode === 'neg'
						? -2
						: step.offsetMode === 'oob'
							? len + 5
							: Math.min(step.offsetNum, len);
				if (step.missing || !st.nodes.has(target)) tags.push('missing-target');
				if (step.offsetMode === 'neg') tags.push('splice-neg-offset');
				if (step.insAtom) tags.push('inline-atom');
				op = {
					op: 'splice',
					block: target,
					offset,
					del: step.del,
					...(step.insAtom
						? { ins: { id: `a_${++seq}`, type: 'mention', data: { label: 'u' } } }
						: step.insText !== null
							? { ins: step.insText, ...(step.bold ? { marks: { bold: true } } : {}) }
							: {})
				};
				break;
			}
			case 'format': {
				const target = pick(step.blockIdx) ?? 'missing_blk';
				if (step.markVal === 'false') tags.push('format-clear-false');
				op = {
					op: 'format',
					block: target,
					offset: step.offset,
					len: Math.max(1, step.len),
					marks: { [step.markKey]: decodeMarkVal(step.markVal) }
				};
				break;
			}
			case 'insert': {
				const parent = step.missingParent
					? 'missing_parent'
					: step.parentIdx === null
						? null
						: pick(step.parentIdx);
				if (step.missingParent) tags.push('missing-target');
				op = {
					op: 'insert',
					parent,
					index: step.index,
					blocks: [
						{
							id: mint(),
							type: step.type,
							...(step.text ? { runs: [{ text: step.text }] } : {})
						}
					]
				};
				break;
			}
			case 'remove': {
				const ids = step.targetIdxs.map(pick).filter((id): id is string => id !== null);
				if (step.includeMissing) ids.push('missing_blk');
				if (step.promote && ids.length >= 2) {
					const unique = [...new Set(ids)];
					const hasChildBeforeParent = unique.some((id, idx) => {
						const p = st.nodes.get(id)?.parent;
						return p !== null && p !== undefined && unique.indexOf(p) > idx;
					});
					if (hasChildBeforeParent) tags.push('promote-child-before-parent');
				}
				op = { op: 'remove', ids, promote: step.promote };
				break;
			}
			case 'move': {
				const ids = step.targetIdxs.map(pick).filter((id): id is string => id !== null);
				let parent: string | null = null;
				if (step.parentMode === 'missing') {
					parent = 'missing_parent';
					tags.push('missing-target');
				} else if (step.parentMode === 'self' && ids.length) {
					parent = ids[0]!;
					tags.push('cycle-guard');
				} else if (step.parentMode === 'descendant' && ids.length) {
					const withChild = order.find((id) => (st.nodes.get(id)?.children.length ?? 0) > 0);
					if (withChild) {
						ids.splice(0, ids.length, withChild);
						parent = st.nodes.get(withChild)!.children[0]!;
						tags.push('cycle-guard');
					} else {
						parent = pick(step.parentIdx);
					}
				} else if (step.parentMode === 'block') {
					parent = pick(step.parentIdx);
				}
				op = { op: 'move', ids, parent, index: step.index };
				break;
			}
			case 'patch': {
				const target = step.targetDoc ? null : (pick(step.blockIdx) ?? 'missing_blk');
				const val = step.clearKey
					? undefined
					: step.setKey === 'title'
						? 'Doc'
						: step.setKey === 'level'
							? 2
							: true;
				op = {
					op: 'patch',
					target,
					...(!step.targetDoc && step.newType ? { type: step.newType } : {}),
					data: { [step.setKey]: val }
				};
				break;
			}
			case 'split': {
				const target = step.missing ? 'missing_blk' : (pick(step.blockIdx) ?? 'missing_blk');
				if (step.missing || !st.nodes.has(target)) tags.push('missing-target');
				op = { op: 'split', block: target, offset: step.offset, newId: mint() };
				break;
			}
			case 'merge': {
				let from = pick(step.fromIdx) ?? 'missing_blk';
				let into = pick(step.intoIdx) ?? 'missing_blk';
				if (step.mode === 'self') {
					into = from;
					tags.push('cycle-guard');
				} else if (step.mode === 'ancestor-into-desc') {
					const withChild = order.find((id) => (st.nodes.get(id)?.children.length ?? 0) > 0);
					if (withChild) {
						from = withChild;
						into = st.nodes.get(withChild)!.children[0]!;
						tags.push('cycle-guard');
					}
				} else if (step.mode === 'missing-from') {
					from = 'missing_from';
					tags.push('missing-target');
				} else if (step.mode === 'missing-into') {
					into = 'missing_into';
					tags.push('missing-target');
				}
				op = { op: 'merge', from, into };
				break;
			}
		}

		modelApplyOp(st, op);
		resolved.push({ op, stateTags: tags });
	}
	return { initial, ops: resolved };
};

const snapshotBackend = (b: DocBackend) => ({
	doc: canonicalObj(b.toJSON()),
	order: [...b.order()],
	canUndo: b.canUndo(),
	canRedo: b.canRedo()
});

// ── Law 1: Dual-backend atomic operations parity & independent tree model ───

oracleProperty({
	id: 'dual-backend-ops-parity',
	owns: [
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend'
	],
	law: {
		statement:
			'For every sequence of the 8 atomic operations (including boundary offsets, falsy mark clears, missing targets, cycle-forming moves/merges, and multi-id promoted removals), createLocalBackend and createCrdtBackend return without throwing, match the independent tree model, and agree on toJSON() and order().',
		authority: 'README.md ("Dual backend, one API") and src/lib/core/types.ts (Op, DocBackend).',
		limits:
			'Does not assert anchor resolution at exact split boundaries or object key ordering inside JSON data maps.'
	},
	histories: {
		arbitrary: opsHistoryArb,
		runs: 60,
		fixedSeeds: [42],
		bases: 3,
		states: [
			'format-clear-false',
			'splice-neg-offset',
			'missing-target',
			'cycle-guard',
			'promote-child-before-parent',
			'inline-atom'
		],
		constructed: [
			{
				name: 'format-clear-with-false',
				enters: ['format-clear-false'],
				build: (base): OpsHistory => ({
					...base,
					initialTexts: ['hello world', 'second'],
					steps: [
						{
							kind: 'format',
							blockIdx: 0,
							offset: 0,
							len: 5,
							markKey: 'bold',
							markVal: 'true'
						},
						{
							kind: 'format',
							blockIdx: 0,
							offset: 0,
							len: 5,
							markKey: 'bold',
							markVal: 'false'
						}
					]
				})
			},
			{
				name: 'splice-negative-offset',
				enters: ['splice-neg-offset'],
				build: (base): OpsHistory => ({
					...base,
					initialTexts: ['hello world', 'second'],
					steps: [
						{
							kind: 'splice',
							blockIdx: 0,
							missing: false,
							offsetMode: 'neg',
							offsetNum: 0,
							del: 2,
							insText: 'X',
							insAtom: false,
							bold: false
						}
					]
				})
			},
			{
				name: 'missing-targets-all-ops',
				enters: ['missing-target'],
				build: (base): OpsHistory => ({
					...base,
					steps: [
						{
							kind: 'splice',
							blockIdx: 0,
							missing: true,
							offsetMode: 'inbounds',
							offsetNum: 0,
							del: 1,
							insText: 'x',
							insAtom: false,
							bold: false
						},
						{
							kind: 'split',
							blockIdx: 0,
							missing: true,
							offset: 0
						},
						{
							kind: 'insert',
							parentIdx: 0,
							missingParent: true,
							index: 0,
							text: 'x',
							type: 'paragraph'
						},
						{
							kind: 'move',
							targetIdxs: [0],
							parentMode: 'missing',
							parentIdx: 0,
							index: 0
						},
						{
							kind: 'merge',
							fromIdx: 0,
							intoIdx: 1,
							mode: 'missing-into'
						}
					]
				})
			},
			{
				name: 'cycle-forming-move-and-merge',
				enters: ['cycle-guard'],
				build: (base): OpsHistory => ({
					...base,
					nested: true,
					steps: [
						{
							kind: 'move',
							targetIdxs: [0],
							parentMode: 'descendant',
							parentIdx: 0,
							index: 0
						},
						{
							kind: 'merge',
							fromIdx: 0,
							intoIdx: 1,
							mode: 'ancestor-into-desc'
						}
					]
				})
			},
			{
				name: 'promote-child-before-parent',
				enters: ['promote-child-before-parent'],
				build: (base): OpsHistory => ({
					...base,
					nested: true,
					steps: [
						{
							kind: 'remove',
							targetIdxs: [1, 0],
							promote: true,
							includeMissing: false
						}
					]
				})
			},
			{
				name: 'inline-atom-splice-and-seed',
				enters: ['inline-atom'],
				build: (base): OpsHistory => ({
					...base,
					nested: true,
					initialTexts: ['hello', 'world'],
					steps: [
						{
							kind: 'splice',
							blockIdx: 0,
							missing: false,
							offsetMode: 'inbounds',
							offsetNum: 2,
							del: 0,
							insText: null,
							insAtom: true,
							bold: false
						}
					]
				})
			}
		],
		fixed: [
			{
				name: 'merge-then-remove-no-zombie-resurrection',
				history: {
					initialTexts: ['', ''],
					nested: false,
					steps: [
						{ kind: 'merge', fromIdx: 2, intoIdx: 1, mode: 'normal' },
						{ kind: 'remove', targetIdxs: [0], promote: false, includeMissing: false }
					]
				}
			}
		]
	},
	resolve: resolveOpsHistory,
	model: (plan) => {
		const st = modelFromJson(plan.initial);
		const readSummary = (s: ModelState) => {
			const order = modelOrder(s);
			const first = order[0];
			const firstLen = first ? modelRunsLen(s.nodes.get(first)!.runs) : 0;
			const firstText = first
				? s.nodes
						.get(first)!
						.runs.map((r) => ('atom' in r ? '\uFFFC' : r.text))
						.join('')
				: '';
			const firstPos = first
				? {
						parent: s.nodes.get(first)!.parent,
						index: modelKidsOf(s, s.nodes.get(first)!.parent).indexOf(first)
					}
				: null;
			return {
				doc: canonicalObj(modelToJson(s)),
				order,
				firstLen,
				firstText,
				firstPos
			};
		};
		const expectedSteps = [];
		for (const { op } of plan.ops) {
			modelApplyOp(st, op);
			expectedSteps.push(readSummary(st));
		}
		return expectedSteps;
	},
	reached: (plan) => {
		const tags = new Set<string>();
		for (const item of plan.ops) for (const t of item.stateTags) tags.add(t);
		return tags;
	},
	driver: (plan, observe) => {
		let local: DocBackend | null = null;
		let crdt: DocBackend | null = null;
		let initErrLocal: string | null = null;
		let initErrCrdt: string | null = null;
		try {
			local = createLocalBackend({ initial: plan.initial });
		} catch (e) {
			initErrLocal = e instanceof Error ? e.message : String(e);
		}
		try {
			crdt = createCrdtBackend({ initial: plan.initial });
		} catch (e) {
			initErrCrdt = e instanceof Error ? e.message : String(e);
		}
		const readB = (b: DocBackend | null) => {
			if (!b) return null;
			const order = [...b.order()];
			const first = order[0];
			return {
				doc: canonicalObj(b.toJSON()),
				order,
				firstLen: first ? b.lengthOf(first) : 0,
				firstText: first ? b.textOf(first) : '',
				firstPos: first ? (b.positionOf(first) ?? null) : null
			};
		};
		try {
			if (initErrLocal || initErrCrdt) {
				observe('step-0', {
					errLocal: initErrLocal,
					errCrdt: initErrCrdt,
					local: readB(local),
					crdt: readB(crdt)
				});
				return;
			}
			for (let i = 0; i < plan.ops.length; i++) {
				const { op } = plan.ops[i]!;
				let errLocal: string | null = null;
				let errCrdt: string | null = null;
				try {
					local!.commit([op]);
				} catch (e) {
					errLocal = e instanceof Error ? e.message : String(e);
				}
				try {
					crdt!.commit([op]);
				} catch (e) {
					errCrdt = e instanceof Error ? e.message : String(e);
				}
				observe(`step-${i}`, {
					errLocal,
					errCrdt,
					local: readB(local),
					crdt: readB(crdt)
				});
			}
		} finally {
			local?.destroy();
			crdt?.destroy();
		}
	},
	check: (_plan, observations, expected) => {
		for (let i = 0; i < observations.length; i++) {
			const obs = observations[i]!;
			const val = obs.value as {
				errLocal: string | null;
				errCrdt: string | null;
				local: { doc: unknown; order: string[] };
				crdt: { doc: unknown; order: string[] };
			};
			if (val.errLocal !== null || val.errCrdt !== null) {
				return violation(
					obs.checkpoint,
					`backend threw: local=${val.errLocal ?? 'ok'}, crdt=${val.errCrdt ?? 'ok'}`,
					'dual-backend-ops-parity',
					{
						actual: { errLocal: val.errLocal, errCrdt: val.errCrdt },
						expected: { errLocal: null, errCrdt: null }
					}
				);
			}
			const exp = expected[i];
			if (!exp) continue;
			const v1 = differs(
				obs.checkpoint,
				'dual-backend-ops-parity',
				val.local,
				exp,
				'local backend diverged from independent model'
			);
			if (v1) return v1;
			const v2 = differs(
				obs.checkpoint,
				'dual-backend-ops-parity',
				val.crdt,
				exp,
				'crdt backend diverged from independent model'
			);
			if (v2) return v2;
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-crdt-drift',
			law: 'dual-backend-ops-parity',
			history: { constructed: 'format-clear-with-false' },
			corrupt: (trace) =>
				trace.map((obs, idx) =>
					idx === trace.length - 1
						? {
								...obs,
								value: {
									...(obs.value as Record<string, unknown>),
									crdt: { doc: { children: [] }, order: [] }
								}
							}
						: obs
				)
		}
	]
});

// ── Law 2: Sealed undo / redo round-trip parity ─────────────────────────────

type HistoryAction = { kind: 'edit'; step: OpStep } | { kind: 'undo' } | { kind: 'redo' };

type UndoHistory = {
	initialTexts: readonly string[];
	nested: boolean;
	actions: readonly HistoryAction[];
};

const undoHistoryArb: fc.Arbitrary<UndoHistory> = fc.record({
	initialTexts: fc.array(fc.string({ minLength: 1, maxLength: 6 }), { minLength: 2, maxLength: 3 }),
	nested: fc.boolean(),
	actions: fc.array(
		fc.oneof(
			fc.record({ kind: fc.constant('edit' as const), step: opStepArb }),
			fc.record({ kind: fc.constant('undo' as const) }),
			fc.record({ kind: fc.constant('redo' as const) })
		),
		{ minLength: 2, maxLength: 12 }
	)
});

type ResolvedUndoAction = { kind: 'edit'; op: Op } | { kind: 'undo' } | { kind: 'redo' };

type ResolvedUndoPlan = {
	initial: JsonDoc;
	actions: readonly ResolvedUndoAction[];
};

const resolveUndoHistory = (h: UndoHistory): ResolvedUndoPlan => {
	// Resolve concrete ops cleanly by running edits through the same resolver
	const editSteps = h.actions
		.filter((a): a is Extract<HistoryAction, { kind: 'edit' }> => a.kind === 'edit')
		.map((a) => a.step);
	const resolvedEdits = resolveOpsHistory({
		initialTexts: h.initialTexts,
		nested: h.nested,
		steps: editSteps
	});
	let ei = 0;
	const actions: ResolvedUndoAction[] = h.actions.map((a) =>
		a.kind === 'edit' ? { kind: 'edit', op: resolvedEdits.ops[ei++]!.op } : a
	);
	return { initial: resolvedEdits.initial, actions };
};

oracleProperty({
	id: 'dual-backend-history-parity',
	owns: [
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend'
	],
	law: {
		statement:
			'For every sequence of sealed edits interleaved with undo() and redo(), createLocalBackend and createCrdtBackend agree on the document snapshot, block order, canUndo(), and canRedo() at every step, and no-op commits never push a spurious undo entry.',
		authority: 'README.md ("Dual backend, one API") and src/lib/core/types.ts (DocBackend).',
		limits:
			'Seals each commit with stopCapturing() so coalescing time windows are not wall-clock dependent.'
	},
	histories: {
		arbitrary: undoHistoryArb,
		runs: 50,
		fixedSeeds: [7],
		bases: 3,
		states: ['undo-restored', 'redo-restored', 'noop-no-undo'],
		constructed: [
			{
				name: 'edit-undo-redo-cycle',
				enters: ['undo-restored', 'redo-restored'],
				build: (base): UndoHistory => ({
					...base,
					initialTexts: ['alpha', 'beta'],
					actions: [
						{
							kind: 'edit',
							step: {
								kind: 'splice',
								blockIdx: 0,
								missing: false,
								offsetMode: 'inbounds',
								offsetNum: 2,
								del: 0,
								insText: 'Z',
								insAtom: false,
								bold: false
							}
						},
						{ kind: 'undo' },
						{ kind: 'redo' }
					]
				})
			},
			{
				name: 'noop-commit-creates-no-undo',
				enters: ['noop-no-undo'],
				build: (base): UndoHistory => ({
					...base,
					initialTexts: ['alpha', 'beta'],
					actions: [
						{
							kind: 'edit',
							step: {
								kind: 'merge',
								fromIdx: 0,
								intoIdx: 0,
								mode: 'self'
							}
						},
						{ kind: 'undo' }
					]
				})
			}
		]
	},
	resolve: resolveUndoHistory,
	model: (plan) => {
		let cur = modelFromJson(plan.initial);
		const undoStack: ModelState[] = [];
		const redoStack: ModelState[] = [];
		const out = [];
		for (const act of plan.actions) {
			if (act.kind === 'edit') {
				const before = modelCloneState(cur);
				const beforeJson = JSON.stringify(canonicalObj(modelToJson(before)));
				modelApplyOp(cur, act.op);
				const afterJson = JSON.stringify(canonicalObj(modelToJson(cur)));
				if (afterJson !== beforeJson) {
					undoStack.push(before);
					redoStack.length = 0;
				}
			} else if (act.kind === 'undo') {
				const prev = undoStack.pop();
				if (prev) {
					redoStack.push(cur);
					cur = prev;
				}
			} else if (act.kind === 'redo') {
				const next = redoStack.pop();
				if (next) {
					undoStack.push(cur);
					cur = next;
				}
			}
			out.push({
				doc: canonicalObj(modelToJson(cur)),
				order: modelOrder(cur),
				canUndo: undoStack.length > 0,
				canRedo: redoStack.length > 0
			});
		}
		return out;
	},
	reached: (plan, trace) => {
		const tags = new Set<string>();
		let prevUndo = false;
		let prevRedo = false;
		for (let i = 0; i < plan.actions.length; i++) {
			const act = plan.actions[i]!;
			const obs = trace[i]?.value as { local: { canUndo: boolean; canRedo: boolean } } | undefined;
			if (!obs) break;
			if (act.kind === 'undo' && prevUndo) tags.add('undo-restored');
			if (act.kind === 'redo' && prevRedo) tags.add('redo-restored');
			if (act.kind === 'edit' && !prevUndo && !obs.local.canUndo) tags.add('noop-no-undo');
			prevUndo = obs.local.canUndo;
			prevRedo = obs.local.canRedo;
		}
		return tags;
	},
	driver: (plan, observe) => {
		const local = createLocalBackend({ initial: plan.initial });
		const crdt = createCrdtBackend({ initial: plan.initial });
		try {
			for (let i = 0; i < plan.actions.length; i++) {
				const act = plan.actions[i]!;
				let errLocal: string | null = null;
				let errCrdt: string | null = null;
				const runOne = (b: DocBackend) => {
					if (act.kind === 'edit') {
						b.stopCapturing();
						b.commit([act.op]);
						b.stopCapturing();
					} else if (act.kind === 'undo') {
						b.undo();
					} else {
						b.redo();
					}
				};
				try {
					runOne(local);
				} catch (e) {
					errLocal = e instanceof Error ? e.message : String(e);
				}
				try {
					runOne(crdt);
				} catch (e) {
					errCrdt = e instanceof Error ? e.message : String(e);
				}
				observe(`hist-${i}`, {
					errLocal,
					errCrdt,
					local: snapshotBackend(local),
					crdt: snapshotBackend(crdt)
				});
			}
		} finally {
			local.destroy();
			crdt.destroy();
		}
	},
	check: (_plan, observations) => {
		for (const obs of observations) {
			const val = obs.value as {
				errLocal: string | null;
				errCrdt: string | null;
				local: ReturnType<typeof snapshotBackend>;
				crdt: ReturnType<typeof snapshotBackend>;
			};
			if (val.errLocal !== null || val.errCrdt !== null) {
				return violation(
					obs.checkpoint,
					`history step threw: local=${val.errLocal ?? 'ok'}, crdt=${val.errCrdt ?? 'ok'}`,
					'dual-backend-history-parity'
				);
			}
			const v = differs(
				obs.checkpoint,
				'dual-backend-history-parity',
				val.crdt,
				val.local,
				'crdt history state diverged from local backend'
			);
			if (v) return v;
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-spurious-undo',
			law: 'dual-backend-history-parity',
			history: { constructed: 'noop-commit-creates-no-undo' },
			corrupt: (trace) =>
				trace.map((obs, idx) =>
					idx === 0
						? {
								...obs,
								value: {
									...(obs.value as Record<string, unknown>),
									crdt: {
										...(obs.value as { crdt: Record<string, unknown> }).crdt,
										canUndo: true
									}
								}
							}
						: obs
				)
		}
	]
});

// ── Law 3: Editor commands & selection repair parity ────────────────────────

type EditorCmd =
	| { kind: 'select-caret'; blockIdx: number; offset: number }
	| { kind: 'select-range'; aBlock: number; aOff: number; fBlock: number; fOff: number }
	| { kind: 'insert-text'; text: string }
	| { kind: 'delete-backward' }
	| { kind: 'delete-forward' }
	| { kind: 'split-block' }
	| { kind: 'toggle-bold' }
	| { kind: 'nest' }
	| { kind: 'unnest' }
	| { kind: 'undo' }
	| { kind: 'redo' };

type EditorHistory = {
	initialTexts: readonly string[];
	commands: readonly EditorCmd[];
};

const editorCmdArb: fc.Arbitrary<EditorCmd> = fc.oneof(
	fc.record({
		kind: fc.constant('select-caret' as const),
		blockIdx: fc.integer({ min: 0, max: 5 }),
		offset: fc.integer({ min: 0, max: 12 })
	}),
	fc.record({
		kind: fc.constant('select-range' as const),
		aBlock: fc.integer({ min: 0, max: 5 }),
		aOff: fc.integer({ min: 0, max: 12 }),
		fBlock: fc.integer({ min: 0, max: 5 }),
		fOff: fc.integer({ min: 0, max: 12 })
	}),
	fc.record({
		kind: fc.constant('insert-text' as const),
		text: fc.string({ minLength: 1, maxLength: 4 })
	}),
	fc.record({ kind: fc.constant('delete-backward' as const) }),
	fc.record({ kind: fc.constant('delete-forward' as const) }),
	fc.record({ kind: fc.constant('split-block' as const) }),
	fc.record({ kind: fc.constant('toggle-bold' as const) }),
	fc.record({ kind: fc.constant('nest' as const) }),
	fc.record({ kind: fc.constant('unnest' as const) }),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) })
);

const editorHistoryArb: fc.Arbitrary<EditorHistory> = fc.record({
	initialTexts: fc.array(fc.string({ minLength: 1, maxLength: 12 }), {
		minLength: 2,
		maxLength: 4
	}),
	commands: fc.array(editorCmdArb, { minLength: 2, maxLength: 12 })
});

const stripIds = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(stripIds);
	if (v && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			if (k === 'id') continue;
			const val = (v as Record<string, unknown>)[k];
			if (val !== undefined) out[k] = stripIds(val);
		}
		return out;
	}
	return v;
};

const selectionCoords = (doc: DocView, sel: Selection) => {
	if (!sel) return null;
	if (sel.kind === 'blocks') return { kind: 'blocks', ids: sel.ids.map((id) => doc.indexOf(id)) };
	return {
		kind: 'range',
		anchor: [doc.indexOf(sel.anchor.block), sel.anchor.offset],
		focus: [doc.indexOf(sel.focus.block), sel.focus.offset]
	};
};

const isSelectionValid = (doc: DocView, sel: Selection): boolean => {
	if (!sel) return true;
	if (sel.kind === 'blocks') return sel.ids.every((id) => doc.block(id) !== undefined);
	const a = doc.block(sel.anchor.block);
	const f = doc.block(sel.focus.block);
	if (!a || !f) return false;
	return (
		sel.anchor.offset >= 0 &&
		sel.anchor.offset <= doc.lengthOf(sel.anchor.block) &&
		sel.focus.offset >= 0 &&
		sel.focus.offset <= doc.lengthOf(sel.focus.block)
	);
};

oracleProperty({
	id: 'dual-backend-editor-commands',
	owns: [
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend'
	],
	law: {
		statement:
			'For every sequence of core editor commands (insertText, deleteBackward, deleteForward, splitBlock, toggleMark, nestBlock, unnestBlock, undo, redo), createEditor backed by createLocalBackend and createCrdtBackend agrees on normalized document content/structure and selection coordinates, and every repaired selection points only to live blocks within bounds.',
		authority:
			'README.md ("Dual backend, one API") and src/lib/core/selection.ts (repairSelection).',
		limits: 'Compares structure without comparing randomly minted block ids created by splitBlock.'
	},
	histories: {
		arbitrary: editorHistoryArb,
		runs: 40,
		fixedSeeds: [19],
		bases: 3,
		states: ['split-and-undo', 'cross-block-delete', 'nest-and-unnest'],
		constructed: [
			{
				name: 'split-and-undo-flow',
				enters: ['split-and-undo'],
				build: (base): EditorHistory => ({
					...base,
					initialTexts: ['hello world', 'second'],
					commands: [
						{ kind: 'select-caret', blockIdx: 0, offset: 5 },
						{ kind: 'split-block' },
						{ kind: 'undo' },
						{ kind: 'redo' }
					]
				})
			},
			{
				name: 'cross-block-delete-flow',
				enters: ['cross-block-delete'],
				build: (base): EditorHistory => ({
					...base,
					initialTexts: ['alpha', 'beta', 'gamma'],
					commands: [
						{ kind: 'select-range', aBlock: 0, aOff: 2, fBlock: 2, fOff: 3 },
						{ kind: 'delete-backward' },
						{ kind: 'undo' }
					]
				})
			},
			{
				name: 'nest-and-unnest-flow',
				enters: ['nest-and-unnest'],
				build: (base): EditorHistory => ({
					...base,
					initialTexts: ['parent', 'child'],
					commands: [
						{ kind: 'select-caret', blockIdx: 1, offset: 0 },
						{ kind: 'nest' },
						{ kind: 'unnest' },
						{ kind: 'undo' }
					]
				})
			},
			{
				name: 'nest-noop-redo-unnest-undo',
				enters: ['nest-and-unnest'],
				build: (base): EditorHistory => ({
					...base,
					initialTexts: [' ', ' '],
					commands: [
						{ kind: 'select-range', aBlock: 1, aOff: 0, fBlock: 0, fOff: 0 },
						{ kind: 'nest' },
						{ kind: 'redo' },
						{ kind: 'unnest' },
						{ kind: 'undo' },
						{ kind: 'undo' }
					]
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		const kinds = plan.commands.map((c) => c.kind);
		if (kinds.includes('split-block') && kinds.includes('undo')) tags.add('split-and-undo');
		if (
			plan.commands.some((c) => c.kind === 'select-range' && c.aBlock !== c.fBlock) &&
			kinds.includes('delete-backward')
		)
			tags.add('cross-block-delete');
		if (kinds.includes('nest') && kinds.includes('unnest')) tags.add('nest-and-unnest');
		return tags;
	},
	driver: (plan, observe) => {
		const initial: JsonDoc = {
			children: plan.initialTexts.map((t, i) => ({
				id: `b_${i}`,
				type: 'paragraph',
				runs: [{ text: t }]
			}))
		};
		const edL = createEditor({ backend: createLocalBackend({ initial }) });
		const edC = createEditor({ backend: createCrdtBackend({ initial }) });
		try {
			const runCmd = (ed: ReturnType<typeof createEditor>, cmd: EditorCmd) => {
				const ord = ed.doc.order();
				const pick = (i: number) => ord[Math.abs(i) % ord.length]!;
				switch (cmd.kind) {
					case 'select-caret': {
						if (!ord.length) break;
						const id = pick(cmd.blockIdx);
						ed.setSelection(caret(id, Math.min(cmd.offset, ed.doc.lengthOf(id))));
						break;
					}
					case 'select-range': {
						if (!ord.length) break;
						const aId = pick(cmd.aBlock);
						const fId = pick(cmd.fBlock);
						ed.setSelection(
							rangeSelection(
								{ block: aId, offset: Math.min(cmd.aOff, ed.doc.lengthOf(aId)) },
								{ block: fId, offset: Math.min(cmd.fOff, ed.doc.lengthOf(fId)) }
							)
						);
						break;
					}
					case 'insert-text':
						ed.backend.stopCapturing();
						insertText(ed, cmd.text);
						ed.backend.stopCapturing();
						break;
					case 'delete-backward':
						ed.backend.stopCapturing();
						deleteBackward(ed);
						ed.backend.stopCapturing();
						break;
					case 'delete-forward':
						ed.backend.stopCapturing();
						deleteForward(ed);
						ed.backend.stopCapturing();
						break;
					case 'split-block':
						splitBlock(ed);
						break;
					case 'toggle-bold':
						toggleMark(ed, 'bold');
						break;
					case 'nest': {
						const cur = ed.selection?.kind === 'range' ? ed.selection.anchor.block : null;
						if (cur) nestBlock(ed, cur);
						break;
					}
					case 'unnest': {
						const cur = ed.selection?.kind === 'range' ? ed.selection.anchor.block : null;
						if (cur) unnestBlock(ed, cur);
						break;
					}
					case 'undo':
						ed.undo();
						break;
					case 'redo':
						ed.redo();
						break;
				}
			};

			for (let i = 0; i < plan.commands.length; i++) {
				const cmd = plan.commands[i]!;
				let errL: string | null = null;
				let errC: string | null = null;
				try {
					runCmd(edL, cmd);
				} catch (e) {
					errL = e instanceof Error ? e.message : String(e);
				}
				try {
					runCmd(edC, cmd);
				} catch (e) {
					errC = e instanceof Error ? e.message : String(e);
				}
				const repL = repairSelection(edL.doc, edL.selection);
				const repC = repairSelection(edC.doc, edC.selection);
				observe(`cmd-${i}`, {
					errL,
					errC,
					local: {
						doc: stripIds(edL.doc.toJSON()),
						sel: selectionCoords(edL.doc, edL.selection),
						validSel: isSelectionValid(edL.doc, repL)
					},
					crdt: {
						doc: stripIds(edC.doc.toJSON()),
						sel: selectionCoords(edC.doc, edC.selection),
						validSel: isSelectionValid(edC.doc, repC)
					}
				});
			}
		} finally {
			edL.destroy();
			edC.destroy();
		}
	},
	check: (_plan, observations) => {
		for (const obs of observations) {
			const val = obs.value as {
				errL: string | null;
				errC: string | null;
				local: { doc: unknown; sel: unknown; validSel: boolean };
				crdt: { doc: unknown; sel: unknown; validSel: boolean };
			};
			if (val.errL || val.errC) {
				return violation(
					obs.checkpoint,
					`editor command threw: local=${val.errL ?? 'ok'}, crdt=${val.errC ?? 'ok'}`,
					'dual-backend-editor-commands'
				);
			}
			if (!val.local.validSel || !val.crdt.validSel) {
				return violation(
					obs.checkpoint,
					'repaired selection points outside live document bounds',
					'dual-backend-editor-commands'
				);
			}
			const v = differs(
				obs.checkpoint,
				'dual-backend-editor-commands',
				val.crdt,
				val.local,
				'crdt editor state diverged from local editor'
			);
			if (v) return v;
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-invalid-selection',
			law: 'dual-backend-editor-commands',
			history: { constructed: 'split-and-undo-flow' },
			corrupt: (trace) =>
				trace.map((obs, idx) =>
					idx === 0
						? {
								...obs,
								value: {
									...(obs.value as Record<string, unknown>),
									local: {
										...(obs.value as { local: Record<string, unknown> }).local,
										validSel: false
									}
								}
							}
						: obs
				)
		}
	]
});

// ── Law 4: Two-peer CRDT convergence ────────────────────────────────────────

type PeerOp =
	| { kind: 'splice'; blockIdx: number; offset: number; del: number; ins: string }
	| { kind: 'format'; blockIdx: number; offset: number; len: number; bold: boolean }
	| { kind: 'insert'; text: string; index: number }
	| { kind: 'patch'; blockIdx: number; level: number }
	| { kind: 'split'; blockIdx: number; offset: number };

type TwoPeerHistory = {
	initialTexts: readonly string[];
	opsA: readonly PeerOp[];
	opsB: readonly PeerOp[];
};

const peerOpArb: fc.Arbitrary<PeerOp> = fc.oneof(
	fc.record({
		kind: fc.constant('splice' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 8 }),
		del: fc.integer({ min: 0, max: 3 }),
		ins: fc.string({ minLength: 0, maxLength: 4 })
	}),
	fc.record({
		kind: fc.constant('format' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 6 }),
		len: fc.integer({ min: 1, max: 4 }),
		bold: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('insert' as const),
		text: fc.string({ minLength: 0, maxLength: 5 }),
		index: fc.integer({ min: 0, max: 5 })
	}),
	fc.record({
		kind: fc.constant('patch' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		level: fc.integer({ min: 1, max: 3 })
	}),
	fc.record({
		kind: fc.constant('split' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 6 })
	})
);

const twoPeerArb: fc.Arbitrary<TwoPeerHistory> = fc.record({
	initialTexts: fc.array(fc.string({ minLength: 1, maxLength: 12 }), {
		minLength: 2,
		maxLength: 3
	}),
	opsA: fc.array(peerOpArb, { minLength: 1, maxLength: 5 }),
	opsB: fc.array(peerOpArb, { minLength: 1, maxLength: 5 })
});

const treeValid = (b: DocBackend): boolean => {
	const seen = new Set<BlockId>();
	const walk = (parent: BlockId | null): boolean => {
		for (const id of b.children(parent)) {
			if (seen.has(id)) return false;
			seen.add(id);
			const rec = b.block(id);
			if (!rec || rec.parent !== parent) return false;
			if (!walk(id)) return false;
		}
		return true;
	};
	return walk(null) && seen.size === b.order().length;
};

oracleProperty({
	id: 'crdt-two-peer-convergence',
	owns: ['src/lib/crdt/v9/backend.ts#createCrdtBackend'],
	law: {
		statement:
			'For every pair of concurrent edit sequences applied independently to two createCrdtBackend peers seeded from the same initial document, exchanging encodeState() via applyUpdate() converges both peers to identical toJSON() and an acyclic valid tree.',
		authority: 'README.md ("Dual backend, one API" / real-time sync with Yjs v14 CRDT backend).',
		limits:
			'Tests two peers with full-state exchange; network partition drop/reorder is tested separately.'
	},
	histories: {
		arbitrary: twoPeerArb,
		runs: 40,
		fixedSeeds: [99],
		bases: 3,
		states: ['concurrent-text-and-split'],
		constructed: [
			{
				name: 'concurrent-splice-and-split',
				enters: ['concurrent-text-and-split'],
				build: (base): TwoPeerHistory => ({
					...base,
					initialTexts: ['hello world', 'second'],
					opsA: [{ kind: 'splice', blockIdx: 0, offset: 0, del: 0, ins: 'A:' }],
					opsB: [{ kind: 'split', blockIdx: 0, offset: 5 }]
				})
			}
		],
		fixed: [
			{
				name: 'empty-splice-does-not-corrupt-encodeState',
				history: {
					initialTexts: [' ', ' '],
					opsA: [{ kind: 'splice', blockIdx: 0, offset: 0, del: 0, ins: '' }],
					opsB: [{ kind: 'patch', blockIdx: 0, level: 1 }]
				}
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		const hasSplice =
			plan.opsA.some((o) => o.kind === 'splice') || plan.opsB.some((o) => o.kind === 'splice');
		const hasSplit =
			plan.opsA.some((o) => o.kind === 'split') || plan.opsB.some((o) => o.kind === 'split');
		if (hasSplice && hasSplit) tags.add('concurrent-text-and-split');
		return tags;
	},
	driver: (plan, observe) => {
		const initial: JsonDoc = {
			children: plan.initialTexts.map((t, i) => ({
				id: `b_${i}`,
				type: 'paragraph',
				runs: [{ text: t }]
			}))
		};
		const peerA = createCrdtBackend({ initial });
		const peerB = createCrdtBackend({ initial });
		try {
			const applyPeerOps = (peer: DocBackend, prefix: string, ops: readonly PeerOp[]) => {
				let n = 0;
				for (const item of ops) {
					const ord = peer.order();
					if (!ord.length && item.kind !== 'insert') continue;
					const pick = (i: number) => ord[Math.abs(i) % ord.length]!;
					switch (item.kind) {
						case 'splice': {
							const id = pick(item.blockIdx);
							const len = peer.lengthOf(id);
							peer.commit([
								{
									op: 'splice',
									block: id,
									offset: Math.min(item.offset, len),
									del: item.del,
									ins: item.ins
								}
							]);
							break;
						}
						case 'format': {
							const id = pick(item.blockIdx);
							peer.commit([
								{
									op: 'format',
									block: id,
									offset: item.offset,
									len: item.len,
									marks: { bold: item.bold }
								}
							]);
							break;
						}
						case 'insert':
							peer.commit([
								{
									op: 'insert',
									parent: null,
									index: item.index,
									blocks: [
										{ id: `${prefix}_${++n}`, type: 'paragraph', runs: [{ text: item.text }] }
									]
								}
							]);
							break;
						case 'patch':
							peer.commit([
								{ op: 'patch', target: pick(item.blockIdx), data: { level: item.level } }
							]);
							break;
						case 'split': {
							const id = pick(item.blockIdx);
							const len = peer.lengthOf(id);
							peer.commit([
								{
									op: 'split',
									block: id,
									offset: Math.min(item.offset, len),
									newId: `${prefix}_s${++n}`
								}
							]);
							break;
						}
					}
				}
			};

			let err: string | null = null;
			try {
				applyPeerOps(peerA, 'pa', plan.opsA);
				applyPeerOps(peerB, 'pb', plan.opsB);
				const uA = peerA.encodeState();
				const uB = peerB.encodeState();
				peerA.applyUpdate(uB, 'remote');
				peerB.applyUpdate(uA, 'remote');
			} catch (e) {
				err = e instanceof Error ? e.message : String(e);
			}
			const docA = canonicalObj(peerA.toJSON());
			const docB = canonicalObj(peerB.toJSON());
			const converged = JSON.stringify(docA) === JSON.stringify(docB);
			observe('converged', {
				err,
				converged,
				validA: treeValid(peerA),
				validB: treeValid(peerB),
				...(converged ? {} : { peerA: docA, peerB: docB })
			});
		} finally {
			peerA.destroy();
			peerB.destroy();
		}
	},
	check: (_plan, observations) => {
		const obs = observations[0];
		if (!obs) return violation('converged', 'missing observation', 'crdt-two-peer-convergence');
		const val = obs.value as {
			err: string | null;
			converged: boolean;
			validA: boolean;
			validB: boolean;
			peerA?: unknown;
			peerB?: unknown;
		};
		if (val.err) {
			return violation('converged', `peer sync threw: ${val.err}`, 'crdt-two-peer-convergence');
		}
		if (!val.validA || !val.validB) {
			return violation(
				'converged',
				'converged peer has invalid tree structure',
				'crdt-two-peer-convergence'
			);
		}
		if (!val.converged) {
			return violation(
				'converged',
				'concurrent CRDT peers failed to converge',
				'crdt-two-peer-convergence',
				{
					actual: val.peerA,
					expected: val.peerB
				}
			);
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-diverged-peers',
			law: 'crdt-two-peer-convergence',
			history: { constructed: 'concurrent-splice-and-split' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						converged: false,
						peerA: { children: [{ id: 'a' }] },
						peerB: { children: [] }
					}
				}))
		}
	]
});

// ── Law 5: Selection repair contract (`repairSelection`) ────────────────────

type RepairPointSpec = { liveIdx: number | null; offset: number };
type RepairSelSpec =
	| { kind: 'null' }
	| { kind: 'blocks'; idSpecs: readonly (number | null)[] }
	| { kind: 'range'; anchor: RepairPointSpec; focus: RepairPointSpec; hasMarks: boolean };

type RepairHistory = {
	lengths: readonly number[];
	sel: RepairSelSpec;
};

const repairPointArb: fc.Arbitrary<RepairPointSpec> = fc.record({
	liveIdx: fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }),
	offset: fc.integer({ min: -3, max: 10 })
});

const repairSelArb: fc.Arbitrary<RepairSelSpec> = fc.oneof(
	fc.record({ kind: fc.constant('null' as const) }),
	fc.record({
		kind: fc.constant('blocks' as const),
		idSpecs: fc.array(fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }), {
			minLength: 1,
			maxLength: 3
		})
	}),
	fc.record({
		kind: fc.constant('range' as const),
		anchor: repairPointArb,
		focus: repairPointArb,
		hasMarks: fc.boolean()
	})
);

const repairHistoryArb: fc.Arbitrary<RepairHistory> = fc.record({
	lengths: fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 0, maxLength: 3 }),
	sel: repairSelArb
});

const buildRepairInput = (h: RepairHistory) => {
	const ids = h.lengths.map((_, i) => `b_${i}`);
	const doc: JsonDoc = {
		children: h.lengths.map((len, i) => ({
			id: ids[i]!,
			type: 'paragraph',
			...(len > 0 ? { runs: [{ text: 'a'.repeat(len) }] } : {})
		}))
	};
	const toId = (idx: number | null) =>
		idx !== null && idx < ids.length ? ids[idx]! : `dead_${idx ?? 'x'}`;
	let sel: Selection;
	if (h.sel.kind === 'null') {
		sel = null;
	} else if (h.sel.kind === 'blocks') {
		sel = { kind: 'blocks', ids: h.sel.idSpecs.map(toId) };
	} else {
		sel = {
			kind: 'range',
			anchor: { block: toId(h.sel.anchor.liveIdx), offset: h.sel.anchor.offset },
			focus: { block: toId(h.sel.focus.liveIdx), offset: h.sel.focus.offset },
			...(h.sel.hasMarks ? { marks: { bold: true } } : {})
		};
	}
	return { doc, ids, lengths: h.lengths, sel };
};

oracleProperty({
	id: 'repair-selection-contract',
	owns: ['src/lib/core/selection.ts#repairSelection'],
	law: {
		statement:
			'For every document (including empty) and selection (null, block selection with live/dead ids, or range selection with live/dead endpoints, out-of-bounds offsets, and marks), repairSelection returns null on null input, filters dead block ids (falling back to caret at first block offset 0 or null on empty doc), clamps live range endpoints while preserving marks, collapses to the surviving endpoint when one endpoint is dead, and preserves object identity when unchanged.',
		authority: 'src/lib/core/selection.ts (repairSelection, clampPoint).',
		limits:
			'Evaluated on flat paragraph documents; repairSelection depends only on doc.order, doc.block, and doc.lengthOf.'
	},
	histories: {
		arbitrary: repairHistoryArb,
		runs: 80,
		fixedSeeds: [11],
		bases: 3,
		states: [
			'null-sel',
			'blocks-partial-dead',
			'blocks-all-dead',
			'range-clamped-marks',
			'range-one-dead',
			'range-both-dead-empty-doc',
			'identity-preserved'
		],
		constructed: [
			{
				name: 'null-selection',
				enters: ['null-sel'],
				build: (base): RepairHistory => ({ ...base, sel: { kind: 'null' } })
			},
			{
				name: 'blocks-partial-dead',
				enters: ['blocks-partial-dead'],
				build: (base): RepairHistory => ({
					...base,
					lengths: [3, 4],
					sel: { kind: 'blocks', idSpecs: [0, null] }
				})
			},
			{
				name: 'blocks-all-dead',
				enters: ['blocks-all-dead'],
				build: (base): RepairHistory => ({
					...base,
					lengths: [3],
					sel: { kind: 'blocks', idSpecs: [null] }
				})
			},
			{
				name: 'range-clamped-with-marks',
				enters: ['range-clamped-marks'],
				build: (base): RepairHistory => ({
					...base,
					lengths: [4, 2],
					sel: {
						kind: 'range',
						anchor: { liveIdx: 0, offset: -2 },
						focus: { liveIdx: 1, offset: 9 },
						hasMarks: true
					}
				})
			},
			{
				name: 'range-one-endpoint-dead',
				enters: ['range-one-dead'],
				build: (base): RepairHistory => ({
					...base,
					lengths: [5],
					sel: {
						kind: 'range',
						anchor: { liveIdx: null, offset: 1 },
						focus: { liveIdx: 0, offset: 3 },
						hasMarks: false
					}
				})
			},
			{
				name: 'range-both-dead-empty-doc',
				enters: ['range-both-dead-empty-doc'],
				build: (base): RepairHistory => ({
					...base,
					lengths: [],
					sel: {
						kind: 'range',
						anchor: { liveIdx: null, offset: 0 },
						focus: { liveIdx: null, offset: 0 },
						hasMarks: false
					}
				})
			},
			{
				name: 'unchanged-selection-identity',
				enters: ['identity-preserved'],
				build: (base): RepairHistory => ({
					...base,
					lengths: [5],
					sel: {
						kind: 'range',
						anchor: { liveIdx: 0, offset: 1 },
						focus: { liveIdx: 0, offset: 4 },
						hasMarks: false
					}
				})
			}
		]
	},
	model: (h) => {
		const { ids, lengths, sel } = buildRepairInput(h);
		const lenById = new Map(ids.map((id, i) => [id, lengths[i]!]));
		const firstCaret = (): Selection =>
			ids.length > 0
				? {
						kind: 'range',
						anchor: { block: ids[0]!, offset: 0 },
						focus: { block: ids[0]!, offset: 0 }
					}
				: null;
		if (!sel) return { repaired: null, sameRef: true, err: null };
		if (sel.kind === 'blocks') {
			const live = sel.ids.filter((id) => lenById.has(id));
			if (live.length === 0) return { repaired: firstCaret(), sameRef: false, err: null };
			if (live.length === sel.ids.length) return { repaired: sel, sameRef: true, err: null };
			return { repaired: { kind: 'blocks', ids: live }, sameRef: false, err: null };
		}
		const clampPt = (p: { block: string; offset: number }) => {
			const max = lenById.get(p.block);
			if (max === undefined) return null;
			const off = p.offset < 0 ? 0 : p.offset > max ? max : p.offset;
			return { pt: { block: p.block, offset: off }, same: off === p.offset };
		};
		const a = clampPt(sel.anchor);
		const f = clampPt(sel.focus);
		if (a && f) {
			if (a.same && f.same) return { repaired: sel, sameRef: true, err: null };
			return {
				repaired: sel.marks
					? { kind: 'range', anchor: a.pt, focus: f.pt, marks: sel.marks }
					: { kind: 'range', anchor: a.pt, focus: f.pt },
				sameRef: false,
				err: null
			};
		}
		const fb = a ?? f;
		return {
			repaired: fb ? { kind: 'range', anchor: fb.pt, focus: fb.pt } : firstCaret(),
			sameRef: false,
			err: null
		};
	},
	reached: (h) => {
		const tags = new Set<string>();
		const { ids, lengths, sel } = buildRepairInput(h);
		const lenById = new Map(ids.map((id, i) => [id, lengths[i]!]));
		if (!sel) tags.add('null-sel');
		else if (sel.kind === 'blocks') {
			const live = sel.ids.filter((id) => lenById.has(id));
			if (live.length === 0) tags.add('blocks-all-dead');
			else if (live.length < sel.ids.length) tags.add('blocks-partial-dead');
			else tags.add('identity-preserved');
		} else {
			const aLive = lenById.has(sel.anchor.block);
			const fLive = lenById.has(sel.focus.block);
			if (aLive && fLive) {
				const aOk = sel.anchor.offset >= 0 && sel.anchor.offset <= lenById.get(sel.anchor.block)!;
				const fOk = sel.focus.offset >= 0 && sel.focus.offset <= lenById.get(sel.focus.block)!;
				if (aOk && fOk) tags.add('identity-preserved');
				else if (sel.marks) tags.add('range-clamped-marks');
			} else if (aLive !== fLive) {
				tags.add('range-one-dead');
			} else if (ids.length === 0) {
				tags.add('range-both-dead-empty-doc');
			}
		}
		return tags;
	},
	driver: (h, observe) => {
		const { doc, sel } = buildRepairInput(h);
		const backend = createLocalBackend({ initial: doc });
		try {
			let repaired: Selection = null;
			let err: string | null = null;
			try {
				repaired = repairSelection(backend, sel);
			} catch (e) {
				err = e instanceof Error ? e.message : String(e);
			}
			observe('repaired', {
				repaired,
				sameRef: repaired === sel,
				err
			});
		} finally {
			backend.destroy();
		}
	},
	check: (_plan, observations, expected) => {
		const obs = observations[0];
		if (!obs) return violation('repaired', 'missing observation', 'repair-selection-contract');
		return (
			differs(
				'repaired',
				'repair-selection-contract',
				obs.value,
				expected,
				'repairSelection output differed from contract'
			) ?? pass
		);
	},
	calibrations: [
		{
			name: 'rejects-wrong-repair',
			law: 'repair-selection-contract',
			history: { constructed: 'blocks-partial-dead' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { repaired: null, sameRef: false, err: null }
				}))
		}
	]
});

// ── Law 6: Undo coalescing, untracked origins, and onChange reports ─────────

type CoalesceHistory = {
	chars: readonly string[];
	breakBetween: boolean;
	untrackedOrigin: 'media-upload' | 'comments' | 'v8-migrate';
	removeChild: boolean;
};

const coalesceHistoryArb: fc.Arbitrary<CoalesceHistory> = fc.record({
	chars: fc.array(fc.stringMatching(/^[a-z]$/), { minLength: 2, maxLength: 4 }),
	breakBetween: fc.boolean(),
	untrackedOrigin: fc.constantFrom(
		'media-upload' as const,
		'comments' as const,
		'v8-migrate' as const
	),
	removeChild: fc.boolean()
});

oracleProperty({
	id: 'dual-backend-coalescing-origins-and-reports',
	owns: [
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend'
	],
	law: {
		statement:
			'Consecutive adjacent typing splices coalesce into a single undo step on both local and CRDT backends while stopCapturing() separates them, untracked origins (media-upload, comments, v8-migrate) never push an undo entry, and onChange reports agree on local, origin, removed ids, and dataChanged.',
		authority:
			'src/lib/core/local.ts (canCoalesce, UNTRACKED_ORIGIN) and src/lib/crdt/v9/backend.ts.',
		limits:
			'Runs synchronously within captureTimeout so adjacent inserts coalesce without wall-clock flakiness.'
	},
	histories: {
		arbitrary: coalesceHistoryArb,
		runs: 50,
		fixedSeeds: [1707],
		bases: 3,
		states: ['coalesced-single-undo', 'separated-by-stopCapturing', 'untracked-no-undo'],
		constructed: [
			{
				name: 'coalesced-typing-single-undo',
				enters: ['coalesced-single-undo'],
				build: (): CoalesceHistory => ({
					chars: ['a', 'b', 'c'],
					breakBetween: false,
					untrackedOrigin: 'comments',
					removeChild: true
				})
			},
			{
				name: 'separated-typing-two-undos',
				enters: ['separated-by-stopCapturing', 'untracked-no-undo'],
				build: (): CoalesceHistory => ({
					chars: ['x', 'y'],
					breakBetween: true,
					untrackedOrigin: 'media-upload',
					removeChild: false
				})
			}
		]
	},
	model: (h) => ({
		expectedAfterFirstUndo: h.breakBetween ? h.chars.slice(0, -1).join('') : '',
		expectedCanUndoAfterUntracked: false,
		expectedDataChanged: true,
		expectedRemoved: h.removeChild ? ['b1', 'c1'] : []
	}),
	reached: (h) => {
		const tags = new Set<string>(['untracked-no-undo']);
		if (h.breakBetween) tags.add('separated-by-stopCapturing');
		else tags.add('coalesced-single-undo');
		return tags;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: [
				{ id: 'b0', type: 'paragraph', runs: [] },
				{
					id: 'b1',
					type: 'paragraph',
					runs: [{ text: 'parent' }],
					children: [{ id: 'c1', type: 'paragraph', runs: [{ text: 'child' }] }]
				}
			]
		};
		const runOn = (crdt: boolean) => {
			const b = crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial });
			const reports: {
				local: boolean;
				origin: unknown;
				removed: string[];
				dataChanged: boolean;
			}[] = [];
			const off = b.onChange((r) => {
				reports.push({
					local: r.local,
					origin: r.origin,
					removed: [...r.removed].sort(),
					dataChanged: r.dataChanged
				});
			});
			try {
				// 1. Untracked origin must NOT create an undo entry
				b.commit([{ op: 'patch', target: 'b1', data: { meta: 'ok' } }], h.untrackedOrigin);
				const canUndoAfterUntracked = b.canUndo();

				// 2. Doc data patch must fire dataChanged: true
				b.commit([{ op: 'patch', target: null, data: { title: 'T' } }], h.untrackedOrigin);
				const dataChanged = reports.at(-1)?.dataChanged ?? false;

				// 3. Remove parent+child must report both in removed
				let removed: string[] = [];
				if (h.removeChild) {
					b.commit([{ op: 'remove', ids: ['b1'], promote: false }], h.untrackedOrigin);
					removed = reports.at(-1)?.removed ?? [];
				}

				// 4. Coalescing typing on b0
				b.stopCapturing();
				for (let i = 0; i < h.chars.length; i++) {
					if (h.breakBetween && i === h.chars.length - 1) b.stopCapturing();
					b.commit([{ op: 'splice', block: 'b0', offset: i, del: 0, ins: h.chars[i]! }]);
				}
				b.undo();
				const afterFirstUndo = b.textOf('b0');
				return {
					expectedAfterFirstUndo: afterFirstUndo,
					expectedCanUndoAfterUntracked: canUndoAfterUntracked,
					expectedDataChanged: dataChanged,
					expectedRemoved: removed
				};
			} finally {
				off();
				b.destroy();
			}
		};

		observe('coalesce-and-reports', { local: runOn(false), crdt: runOn(true) });
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'coalesce-and-reports',
				'missing observation',
				'dual-backend-coalescing-origins-and-reports'
			);
		const val = obs.value as { local: unknown; crdt: unknown };
		return (
			differs(
				'coalesce-and-reports',
				'dual-backend-coalescing-origins-and-reports',
				val.local,
				expected,
				'local coalescing/report deviated from contract'
			) ??
			differs(
				'coalesce-and-reports',
				'dual-backend-coalescing-origins-and-reports',
				val.crdt,
				expected,
				'crdt coalescing/report deviated from contract'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-untracked-undo-leak',
			law: 'dual-backend-coalescing-origins-and-reports',
			history: { constructed: 'coalesced-typing-single-undo' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						local: {
							...(obs.value as { local: Record<string, unknown> }).local,
							expectedCanUndoAfterUntracked: true
						}
					}
				}))
		}
	]
});

// ── Law 7: Anchor stability & parity across splice, split, merge, remove ────

type AnchorEditKind =
	| 'splice-before'
	| 'splice-at'
	| 'splice-delete-before'
	| 'split-before'
	| 'split-at'
	| 'split-after'
	| 'merge-into-prev'
	| 'remove-block';

type AnchorHistory = {
	anchorOffset: number;
	edit: AnchorEditKind;
};

const anchorHistoryArb: fc.Arbitrary<AnchorHistory> = fc.record({
	anchorOffset: fc.integer({ min: 1, max: 7 }),
	edit: fc.constantFrom(
		'splice-before' as const,
		'splice-at' as const,
		'splice-delete-before' as const,
		'split-before' as const,
		'split-at' as const,
		'split-after' as const,
		'merge-into-prev' as const,
		'remove-block' as const
	)
});

oracleProperty({
	id: 'dual-backend-anchors-contract',
	owns: [
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend'
	],
	law: {
		statement:
			'For every left-affine anchor created via anchorAt(point) and followed by splice, split (before, at, or after the anchor), merge, or remove, createLocalBackend and createCrdtBackend resolve the anchor to the exact same Point or null.',
		authority:
			'src/lib/core/types.ts (DocBackend anchorAt/resolveAnchor) and left-affine stream anchors.',
		limits: 'Tests anchors placed at positive offsets in non-empty blocks.'
	},
	histories: {
		arbitrary: anchorHistoryArb,
		runs: 60,
		fixedSeeds: [1808],
		bases: 3,
		states: ['split-at-anchor', 'merge-anchor', 'remove-anchor'],
		constructed: [
			{
				name: 'split-at-exact-anchor-offset',
				enters: ['split-at-anchor'],
				build: (): AnchorHistory => ({ anchorOffset: 4, edit: 'split-at' })
			},
			{
				name: 'merge-shifts-anchor-into-target',
				enters: ['merge-anchor'],
				build: (): AnchorHistory => ({ anchorOffset: 3, edit: 'merge-into-prev' })
			},
			{
				name: 'remove-invalidates-anchor',
				enters: ['remove-anchor'],
				build: (): AnchorHistory => ({ anchorOffset: 2, edit: 'remove-block' })
			}
		]
	},
	model: (h) => {
		switch (h.edit) {
			case 'splice-before':
				return { block: 'b1', offset: h.anchorOffset + 2 };
			case 'splice-at':
				return { block: 'b1', offset: h.anchorOffset };
			case 'splice-delete-before':
				return { block: 'b1', offset: h.anchorOffset - 1 };
			case 'split-before':
				return { block: 'b2', offset: 1 };
			case 'split-at':
				return { block: 'b1', offset: h.anchorOffset };
			case 'split-after':
				return { block: 'b1', offset: h.anchorOffset };
			case 'merge-into-prev':
				return { block: 'b0', offset: 5 + h.anchorOffset };
			case 'remove-block':
				return null;
		}
	},
	reached: (h) => {
		const tags = new Set<string>();
		if (h.edit === 'split-at') tags.add('split-at-anchor');
		if (h.edit === 'merge-into-prev') tags.add('merge-anchor');
		if (h.edit === 'remove-block') tags.add('remove-anchor');
		return tags;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: [
				{ id: 'b0', type: 'paragraph', runs: [{ text: 'hello' }] },
				{ id: 'b1', type: 'paragraph', runs: [{ text: '0123456789' }] }
			]
		};
		const runOn = (crdt: boolean) => {
			const b = crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial });
			try {
				const a = b.anchorAt({ block: 'b1', offset: h.anchorOffset });
				switch (h.edit) {
					case 'splice-before':
						b.commit([{ op: 'splice', block: 'b1', offset: 0, del: 0, ins: 'XX' }]);
						break;
					case 'splice-at':
						b.commit([{ op: 'splice', block: 'b1', offset: h.anchorOffset, del: 0, ins: 'XX' }]);
						break;
					case 'splice-delete-before':
						b.commit([{ op: 'splice', block: 'b1', offset: 0, del: 1 }]);
						break;
					case 'split-before':
						b.commit([{ op: 'split', block: 'b1', offset: h.anchorOffset - 1, newId: 'b2' }]);
						break;
					case 'split-at':
						b.commit([{ op: 'split', block: 'b1', offset: h.anchorOffset, newId: 'b2' }]);
						break;
					case 'split-after':
						b.commit([{ op: 'split', block: 'b1', offset: h.anchorOffset + 1, newId: 'b2' }]);
						break;
					case 'merge-into-prev':
						b.commit([{ op: 'merge', from: 'b1', into: 'b0' }]);
						break;
					case 'remove-block':
						b.commit([{ op: 'remove', ids: ['b1'], promote: false }]);
						break;
				}
				return a ? b.resolveAnchor(a) : null;
			} finally {
				b.destroy();
			}
		};
		observe('anchor', { local: runOn(false), crdt: runOn(true) });
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs) return violation('anchor', 'missing observation', 'dual-backend-anchors-contract');
		const val = obs.value as { local: unknown; crdt: unknown };
		return (
			differs(
				'anchor',
				'dual-backend-anchors-contract',
				val.local,
				expected,
				'local anchor diverged from left-affine model'
			) ??
			differs(
				'anchor',
				'dual-backend-anchors-contract',
				val.crdt,
				expected,
				'crdt anchor diverged from left-affine model'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-wrong-anchor-resolution',
			law: 'dual-backend-anchors-contract',
			history: { constructed: 'split-at-exact-anchor-offset' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), local: { block: 'b2', offset: 0 } }
				}))
		}
	]
});
