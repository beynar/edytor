import type { EngineApi, EngineDoc, EngineNode } from '../engine-api.js';
import { openSteps, ownTextIds } from '../text/model.js';
import { readHorizon } from '../purge.js';
import {
	BLOCK_NODE,
	CONTENT_NODE,
	DATA_LEAF_PREFIX,
	DEL_PREFIX,
	DOC_DATA_ROOT,
	HORIZON_ROOT,
	INLINE_NODE,
	LAST_CHANGED_ATTR,
	RELEASE_ROOT,
	SUGGEST_ROOT,
	TEXT_DELETES_ROOT,
	TYPE,
	WITHDRAW_PREFIX
} from '../schema.js';
import {
	changedUnder,
	collectable,
	collectNow,
	collects,
	dropSearchMarkers,
	engineOps,
	walkIdSet,
	type IdSetOf,
	type StoreStruct
} from '../structs.js';
import { isInitialized } from './gate.js';
import { DocumentDestroyedError, type WriteFunnel } from './funnel.js';
import type { DocBase } from './reads.js';
import { registryOf, withdrawOnUndo } from '../placement/model.js';
import { getOr } from '../../utils.js';
import { getUnixTime } from '../bin.js';

/** The undo steps a document's history keeps by default: older ones are released. */
export const DEFAULT_HISTORY_LIMIT = 200;
/** The origin of the transaction that releases a dropped history step's content. */
const HISTORY_TRIM = Symbol('edytor.history.trim');

/** One undo or redo step: what its transactions inserted and deleted, and what the views keep on it. */
export class StackItem {
	/** Per-view metadata (`session/history.ts`: the selections around the step). */
	readonly meta = new Map<string, unknown>();
	/**
	 * The client it was written under when that is not the replica's own (a
	 * suggestion's writer: its transaction's `writer`): it replays under it,
	 * and its records release with the history's.
	 */
	writer?: number;
	constructor(
		public inserts: IdSetOf,
		public deletes: IdSetOf
	) {}
}

/** A step taken into a stack: added (a new step) or updated (the open one took a transaction). */
export type StepEvent = { stackItem: StackItem; origin: unknown; type: 'undo' | 'redo' };

/** What a history captures: its transaction view. */
type Tr = {
	origin: unknown;
	local: boolean;
	/** The client a part wrote it under, when not the replica's own (a suggestion's writer). */
	writer?: number;
	insertSet: IdSetOf;
	deleteSet: IdSetOf;
	changed: Map<unknown, Set<string | null>>;
};

export type HistoryOptions = {
	/** The origins whose transactions are captured (by identity, or by constructor). Default `{ null }`. */
	trackedOrigins?: Set<unknown>;
	/** Transactions closer together than this many milliseconds merge into one step. Default 500. */
	captureTimeout?: number;
	/** The undo steps kept; older ones are released. Default {@link DEFAULT_HISTORY_LIMIT}. */
	limit?: number;
	/** Whether a tracked transaction is captured at all. Default: every one. */
	captureTransaction?: (tr: { local?: boolean; origin?: unknown }) => boolean;
};

/** What a history is made over: the document and the rules of its replay. */
export type Rules = {
	Y: EngineApi;
	doc: EngineDoc;
	scope: EngineNode[];
	/** The records list a replay's text holds go to (fork patch YP20). */
	records: EngineNode;
	/** Whether an item a replay would delete is withdrawn instead (`hist.undo.withdraw`). */
	withdraw(item: StoreStruct, step: StackItem): boolean;
	/** Repair the attrs a replay left undefined. */
	repair(step: StackItem): void;
};

/** The single-value attrs a history step must never leave undefined. */
const REPAIRED: Record<string, readonly string[]> = {
	[BLOCK_NODE]: [TYPE, LAST_CHANGED_ATTR],
	[INLINE_NODE]: [TYPE]
};

/** A unit of a block's text: a character or an inline atom (what a hold record holds). */
const isUnit = (it: StoreStruct): boolean => {
	const content = (it as { content?: { str?: unknown; type?: { name?: string } } }).content;
	return (
		it.parentSub === null &&
		(it.parent as { name?: string } | undefined)?.name === CONTENT_NODE &&
		(typeof content?.str === 'string' || content?.type?.name === INLINE_NODE)
	);
};

/**
 * A document's undo manager: the undo and redo stacks of the tracked local
 * transactions in its scope. `undo()`/`redo()` replay the top step and
 * return it (`null`: nothing changed); `stopCapturing()` closes the open
 * step; `clear()` drops every step and releases what they kept.
 */
export class UndoManager {
	undoStack: StackItem[] = [];
	redoStack: StackItem[] = [];
	/** Whether an `undo()` is replaying (its transaction is captured into the redo stack). */
	undoing = false;
	redoing = false;
	/** The step a replay applies, while its transaction runs. */
	currStackItem: StackItem | null = null;
	/** When the open step last took a transaction (ms since the epoch; 0: no open step). */
	lastChange = 0;
	captureTimeout: number;
	readonly trackedOrigins: Set<unknown>;
	captureTransaction: (tr: { local?: boolean; origin?: unknown }) => boolean;
	readonly limit: number;
	readonly doc: EngineDoc;
	readonly #rules: Rules;
	readonly #ops: ReturnType<typeof engineOps>;
	readonly #observers = new Set<(event: StepEvent, added: boolean) => void>();
	/** What dropped steps released (an item is released once every step that deleted it is gone). */
	readonly #released: IdSetOf;
	readonly #horizon: EngineNode;
	/** A captured step wrote a block's delete or withdraw mark: the session's end records its release. */
	#marked = false;
	/** The session ended (`end()`): nothing more is released. */
	#ended = false;

	constructor(rules: Rules, options: HistoryOptions = {}) {
		this.#rules = rules;
		this.#ops = engineOps(rules.Y);
		this.#released = this.#ops.idSet();
		this.doc = rules.doc;
		this.#horizon = rules.doc.get(HORIZON_ROOT);
		this.captureTimeout = options.captureTimeout ?? 500;
		this.limit = options.limit ?? DEFAULT_HISTORY_LIMIT;
		this.captureTransaction = options.captureTransaction ?? (() => true);
		this.trackedOrigins = options.trackedOrigins ?? new Set([null]);
		this.trackedOrigins.add(this);
		this.#ops.on(rules.doc, 'afterTransaction', this.#afterTransaction);
		this.#ops.on(rules.doc, 'destroy', this.destroy);
		getOr(openSteps, rules.doc, () => new Set()).add(this.#open);
	}

	#openStep(now = getUnixTime()): StackItem | undefined {
		const top = this.undoStack.at(-1);
		return top &&
			!this.undoing &&
			!this.redoing &&
			this.lastChange > 0 &&
			now - this.lastChange < this.captureTimeout
			? top
			: undefined;
	}

	/** What the step still capturing inserted (`null`: none is open): a text delete there removes. */
	#open = (): IdSetOf | null => this.#openStep()?.inserts ?? null;

	/** Be told of every step taken into a stack (added, or the open one updated). Returns the unsubscribe. */
	observe(f: (event: StepEvent, added: boolean) => void): () => void {
		this.#observers.add(f);
		return () => this.#observers.delete(f);
	}

	/** The next transaction starts a step of its own. */
	stopCapturing(): void {
		this.lastChange = 0;
	}

	canUndo(): boolean {
		return this.undoStack.length > 0;
	}

	canRedo(): boolean {
		return this.redoStack.length > 0;
	}

	#replay(redo: boolean): StackItem | null {
		if (redo) this.redoing = true;
		else this.undoing = true;
		try {
			return this.#pop(redo ? this.redoStack : this.undoStack);
		} finally {
			this.undoing = this.redoing = false;
		}
	}

	/** Replay the top undo step; the step, or `null` when nothing changed. */
	undo(): StackItem | null {
		return this.#replay(false);
	}

	/** Replay the top redo step; the step, or `null` when nothing changed. */
	redo(): StackItem | null {
		return this.#replay(true);
	}

	#drain(): StackItem[] {
		return [...this.undoStack.splice(0), ...this.redoStack.splice(0)];
	}

	/** Drop every step (undo and redo) and release what they kept for their replay. */
	clear(): void {
		this.#release(this.#drain());
	}

	/**
	 * The session ends: its page left for good (`hist.release.end`). Every
	 * step is dropped and released as a dropped step is (`#release`: what
	 * they kept is collected, the text this writer's records hold is
	 * deleted for good), in one transaction that, when a step marked a block
	 * deleted or withdrawn, also appends one release record (the
	 * {@link RELEASE_ROOT} list): its id names this writer and the clock the
	 * history ended at, so the room's purge removes what those marks hide at
	 * its next tick, past the horizon or not. Then the manager stops
	 * capturing (it is destroyed; the document attaches a fresh one if asked).
	 * A history that captured nothing writes nothing. Only for a page that
	 * cannot come back: a page the back/forward cache keeps, or one that
	 * only lost its connection, keeps its history.
	 */
	end(): void {
		if (this.#ended) return;
		this.#ended = true;
		const dropped = this.#drain();
		const marked = this.#marked;
		if (dropped.length || marked)
			this.doc.transact(() => {
				this.#release(dropped);
				if (marked) {
					const records = this.doc.get(RELEASE_ROOT);
					records.insert(records.length, [true]);
				}
			}, HISTORY_TRIM);
		this.destroy();
	}

	destroy = (): void => {
		this.trackedOrigins.delete(this);
		openSteps.get(this.doc)?.delete(this.#open);
		this.#ops.off(this.doc, 'afterTransaction', this.#afterTransaction);
		this.#ops.off(this.doc, 'destroy', this.destroy);
		this.#observers.clear();
	};

	#inScope(item: StoreStruct): boolean {
		return this.#rules.scope.some((node) => this.#ops.inside(node, item));
	}

	#afterTransaction = (transaction: unknown): void => {
		const tr = transaction as Tr;
		this.#capture(tr);
		if (tr.changed.has(this.#horizon)) this.#prune();
	};

	#capture(tr: Tr): void {
		const ops = this.#ops;
		const origin = tr.origin as { constructor?: unknown } | null;
		if (
			!this.captureTransaction(tr) ||
			!changedUnder(tr, this.#rules.scope) ||
			(!this.trackedOrigins.has(origin) &&
				(!origin || !this.trackedOrigins.has(origin.constructor)))
		)
			return;
		const own = ownTextIds.get(this.doc);
		const inserts = own ? ops.diff(tr.insertSet, own) : tr.insertSet;
		if (!inserts.clients.size && !tr.deleteSet.clients.size) return;
		const { undoing, redoing } = this;
		const stack = undoing ? this.redoStack : this.undoStack;
		if (undoing) this.lastChange = 0;
		else if (!redoing) this.#release(this.redoStack.splice(0));
		const now = getUnixTime();
		const rawOpen = this.#openStep(now);
		const open = rawOpen && rawOpen.writer === tr.writer ? rawOpen : undefined;
		if (open) {
			open.deletes = ops.merge([open.deletes, tr.deleteSet]);
			open.inserts = ops.merge([open.inserts, inserts]);
		} else stack.push(new StackItem(inserts, tr.deleteSet));
		if (!undoing && !redoing) this.lastChange = now;
		if (!this.#marked)
			for (const keys of tr.changed.values())
				for (const key of keys)
					if (
						typeof key === 'string' &&
						(key.startsWith(DEL_PREFIX) || key.startsWith(WITHDRAW_PREFIX))
					)
						this.#marked = true;
		ops.iterate(tr, tr.deleteSet, (item) => {
			if (ops.isItem(item) && this.#inScope(item)) ops.keep(item);
		});
		const step = stack.at(-1)!;
		if (tr.writer) step.writer = tr.writer;
		const over = this.undoStack.length - this.limit;
		if (!open && !undoing && over > 0) this.#release(this.undoStack.splice(0, over));
		const event: StepEvent = {
			stackItem: step,
			origin: tr.origin,
			type: undoing ? 'redo' : 'undo'
		};
		for (const f of this.#observers) f(event, !open);
	}

	/**
	 * Replay the top step of `stack` in one transaction (origin: this
	 * manager): what it inserted is deleted (text: held by a record of this
	 * writer; a block: withdrawn), what it deleted comes back (a text delete
	 * was a record: deleting it shows the text), the overwritten attrs are
	 * repaired. A step that changes nothing is skipped for the one below.
	 */
	#pop(stack: StackItem[]): StackItem | null {
		const ops = this.#ops;
		const { records, withdraw, repair } = this.#rules;
		const deletedByHistory = (id: { client: number; clock: number }) =>
			[this.undoStack, this.redoStack].some((s) =>
				s.some((step) => step.deletes.has(id.client, id.clock))
			);
		const local = this.doc.clientID;
		const writer = stack.at(-1)?.writer;
		this.doc.clientID = writer ?? local;
		try {
			this.doc.transact((transaction: unknown) => {
				const tr = transaction as Tr;
				tr.writer = writer;
				while (stack.length > 0 && !this.currStackItem) {
					const step = stack.pop()!;
					this.doc.clientID = step.writer ?? local;
					tr.writer = step.writer;
					const restore = new Set<StoreStruct>();
					const remove: StoreStruct[] = [];
					const held: number[] = [];
					let changed = false;
					ops.iterate(tr, step.inserts, (struct) => {
						if (!ops.isItem(struct)) return;
						const item = ops.latest(tr, struct);
						const atom = (item.parent as EngineNode | undefined)?._item;
						if (
							atom?.id &&
							isUnit(atom as StoreStruct) &&
							step.inserts.has(atom.id.client, atom.id.clock)
						)
							return;
						if (!item.deleted && this.#inScope(item)) remove.push(item);
					});
					ops.iterate(tr, step.deletes, (struct) => {
						if (
							ops.isItem(struct) &&
							this.#inScope(struct) &&
							!step.inserts.has(struct.id.client, struct.id.clock) &&
							!(struct.holds ?? 0)
						)
							restore.add(struct);
					});
					for (const item of restore)
						changed =
							ops.redo(tr, item, restore, step.inserts, deletedByHistory) !== null || changed;
					for (let i = remove.length - 1; i >= 0; i--) {
						const item = remove[i]!;
						if (isUnit(item)) held.push(item.id.client, item.id.clock, item.length);
						else if (!withdraw(item, step)) ops.remove(tr, item);
						changed = true;
					}
					records.hold(held);
					this.currStackItem = changed ? step : null;
					if (changed) repair(step);
				}
				for (const [node, keys] of tr.changed) if (keys.has(null)) dropSearchMarkers(node);
			}, this);
		} finally {
			this.doc.clientID = local;
		}
		const step = this.currStackItem;
		this.currStackItem = null;
		return step;
	}

	/**
	 * Release what dropped steps kept for their replay: the engine collects
	 * that content now, as it would have at the delete without a history
	 * (the doc's `gcFilter` still decides), and the text their hold records
	 * hold is deleted for good. An item is released only
	 * once every step that deleted part of it was dropped (the engine merges
	 * deleted items across steps): never split, so the store keeps its
	 * merged items. Only the items themselves are released: a kept
	 * container's flag may guard a newer step's items inside it.
	 */
	#release(dropped: StackItem[]): void {
		if (!dropped.length) return;
		const { Y, doc, records } = this.#rules;
		const ops = this.#ops;
		const released = this.#released;
		for (const step of dropped) ops.insertInto(released, step.deletes);
		const gc = collects(doc);
		doc.transact((tr: unknown) => {
			const own = ops.idSet();
			for (const step of dropped) {
				walkIdSet(Y, doc, step.deletes, (st) => {
					const it = st as StoreStruct & { content?: unknown };
					const end = it.id.clock + it.length;
					if (
						it.content !== undefined &&
						it.keep === true &&
						(released.clients.get(it.id.client)?.getIds() ?? []).some(
							(r) => r.clock <= it.id.clock && end <= r.clock + r.len
						)
					) {
						it.keep = false;
						if (gc && it.deleted && collectable(doc, it)) collectNow(it, tr);
					}
				});
				walkIdSet(Y, doc, step.inserts, (st, from, to) => {
					if (
						st.parent === records &&
						!st.deleted &&
						(st.id.client === doc.clientID || st.id.client === step.writer)
					)
						own.add(st.id.client, from, to - from);
				});
			}
			const held = ops.idSet();
			ops.iterate(tr, own, (st) => {
				const ids = (st as { content?: { ids?: number[] } }).content?.ids;
				if (st.deleted || !ids) return;
				for (let i = 0; i < ids.length; i += 3) held.add(ids[i], ids[i + 1], ids[i + 2]);
				ops.remove(tr, st);
			});
			ops.iterate(tr, held, (it) => {
				if (it.removed !== false) return;
				ops.remove(tr, it);
				dropSearchMarkers(it.parent);
			});
		}, HISTORY_TRIM);
	}

	/**
	 * The purge horizon (`hist.purge.horizon`): every step all of whose
	 * inserts the room stored before it is dropped and released — a replay
	 * of it would bring back content the purge removed. A step that inserted
	 * nothing is kept.
	 */
	#prune(): void {
		const horizon = readHorizon(this.doc);
		if (!horizon) return;
		const sv = this.#rules.Y.decodeStateVector(horizon.sv) as Map<number, number>;
		const past = (step: StackItem): boolean => {
			let any = false;
			for (const [client, ranges] of step.inserts.clients)
				for (const r of ranges.getIds()) {
					any = true;
					if (r.clock + r.len > (sv.get(client) ?? 0)) return false;
				}
			return any;
		};
		const dropped: StackItem[] = [];
		for (const stack of [this.undoStack, this.redoStack])
			stack.splice(0, stack.length, ...stack.filter((step) => !past(step) || !dropped.push(step)));
		this.#release(dropped);
	}
}

/** What a facade's history is made over: its doc, the write funnel and the bound engine layers. */
export type HistoryContext = DocBase &
	Pick<WriteFunnel, 'write' | 'disposed'> & {
		init: (doc: EngineDoc) => void;
	};

/**
 * The document's history rules over `doc` (the one set every history of an
 * edytor document runs): its scope (the block registry, the text hold
 * records, the document's data), the records a replay's text holds go to,
 * the withdraw rule (`hist.undo.withdraw`) and the attr repair below.
 */
export const historyRules = (Y: EngineApi, doc: EngineDoc): Rules => {
	const records = doc.get(TEXT_DELETES_ROOT);
	return {
		Y,
		doc,
		scope: [registryOf(doc), records, doc.get(DOC_DATA_ROOT), doc.get(SUGGEST_ROOT)],
		records,
		withdraw: withdrawOnUndo(doc),
		repair: (step) => {
			const lost = new Map<EngineNode, Map<string, unknown>>();
			walkIdSet(Y, doc, step.deletes, (s) => {
				const node = s.parent as EngineNode;
				const key = s.parentSub;
				if (
					typeof key !== 'string' ||
					(!key.startsWith(DATA_LEAF_PREFIX) && !REPAIRED[node?.name]?.includes(key)) ||
					step.inserts.has(s.id.client, s.id.clock)
				)
					return;
				getOr(lost, node, () => new Map()).set(
					key,
					(s as StoreStruct & { content: { getContent(): unknown[] } }).content.getContent().at(-1)
				);
			});
			for (const [node, attrs] of lost)
				if (!node._item?.deleted)
					for (const [key, value] of attrs)
						if (node.getAttr(key) === undefined) node.setAttr(key, value);
		}
	};
};

/** The history factory of one facade. */
export const docHistory = ({ Y, doc, init, write, disposed }: HistoryContext) => ({
	createUndoManager(options: HistoryOptions = {}): UndoManager {
		if (disposed()) throw new DocumentDestroyedError('createUndoManager');
		write(() => {
			if (!isInitialized(doc)) init(doc);
		});
		return new UndoManager(historyRules(Y, doc), options);
	}
});
