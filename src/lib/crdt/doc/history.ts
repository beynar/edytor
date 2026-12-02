import { getUnixTime } from 'lib0-v14/time';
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

export const DEFAULT_HISTORY_LIMIT = 200;
const HISTORY_TRIM = Symbol('edytor.history.trim');

export class StackItem {
	readonly meta = new Map<string, unknown>();
	writer?: number;
	constructor(
		public inserts: IdSetOf,
		public deletes: IdSetOf
	) {}
}

export type StepEvent = { stackItem: StackItem; origin: unknown; type: 'undo' | 'redo' };

type Tr = {
	origin: unknown;
	local: boolean;
	writer?: number;
	insertSet: IdSetOf;
	deleteSet: IdSetOf;
	changed: Map<unknown, Set<string | null>>;
};

export type HistoryOptions = {
	trackedOrigins?: Set<unknown>;
	captureTimeout?: number;
	limit?: number;
	captureTransaction?: (tr: { local?: boolean; origin?: unknown }) => boolean;
};

export type Rules = {
	Y: EngineApi;
	doc: EngineDoc;
	scope: EngineNode[];
	records: EngineNode;
	withdraw(item: StoreStruct, step: StackItem): boolean;
	repair(step: StackItem): void;
};

const REPAIRED: Record<string, readonly string[]> = {
	[BLOCK_NODE]: [TYPE, LAST_CHANGED_ATTR],
	[INLINE_NODE]: [TYPE]
};

const isUnit = (it: StoreStruct): boolean => {
	const content = (it as { content?: { str?: unknown; type?: { name?: string } } }).content;
	return (
		it.parentSub === null &&
		(it.parent as { name?: string } | undefined)?.name === CONTENT_NODE &&
		(typeof content?.str === 'string' || content?.type?.name === INLINE_NODE)
	);
};

export class UndoManager {
	undoStack: StackItem[] = [];
	redoStack: StackItem[] = [];
	undoing = false;
	redoing = false;
	currStackItem: StackItem | null = null;
	lastChange = 0;
	captureTimeout: number;
	readonly trackedOrigins: Set<unknown>;
	captureTransaction: (tr: { local?: boolean; origin?: unknown }) => boolean;
	readonly limit: number;
	readonly doc: EngineDoc;
	readonly #rules: Rules;
	readonly #ops: ReturnType<typeof engineOps>;
	readonly #observers = new Set<(event: StepEvent, added: boolean) => void>();
	readonly #released: IdSetOf;
	readonly #horizon: EngineNode;
	#marked = false;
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
		return top && !this.undoing && !this.redoing && this.lastChange > 0 && now - this.lastChange < this.captureTimeout
			? top
			: undefined;
	}

	#open = (): IdSetOf | null => this.#openStep()?.inserts ?? null;

	observe(f: (event: StepEvent, added: boolean) => void): () => void {
		this.#observers.add(f);
		return () => this.#observers.delete(f);
	}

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

	undo(): StackItem | null {
		return this.#replay(false);
	}

	redo(): StackItem | null {
		return this.#replay(true);
	}

	#drain(): StackItem[] {
		return [...this.undoStack.splice(0), ...this.redoStack.splice(0)];
	}

	clear(): void {
		this.#release(this.#drain());
	}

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
			(!this.trackedOrigins.has(origin) && (!origin || !this.trackedOrigins.has(origin.constructor)))
		)
			return;
		const { undoing, redoing } = this;
		const stack = undoing ? this.redoStack : this.undoStack;
		if (undoing) this.lastChange = 0;
		else if (!redoing) this.#release(this.redoStack.splice(0));
		const now = getUnixTime();
		const open = this.#openStep(now);
		if (open) {
			open.deletes = ops.merge([open.deletes, tr.deleteSet]);
			open.inserts = ops.merge([open.inserts, tr.insertSet]);
		} else stack.push(new StackItem(tr.insertSet, tr.deleteSet));
		if (!undoing && !redoing) this.lastChange = now;
		if (!this.#marked)
			for (const keys of tr.changed.values())
				for (const key of keys)
					if (typeof key === 'string' && (key.startsWith(DEL_PREFIX) || key.startsWith(WITHDRAW_PREFIX)))
						this.#marked = true;
		ops.iterate(tr, tr.deleteSet, (item) => {
			if (ops.isItem(item) && this.#inScope(item)) ops.keep(item);
		});
		const step = stack.at(-1)!;
		if (tr.writer) step.writer = tr.writer;
		const own = ownTextIds.get(this.doc);
		if (own) step.inserts = ops.diff(step.inserts, own);
		const over = this.undoStack.length - this.limit;
		if (!open && !undoing && over > 0) this.#release(this.undoStack.splice(0, over));
		const event: StepEvent = { stackItem: step, origin: tr.origin, type: undoing ? 'redo' : 'undo' };
		for (const f of this.#observers) f(event, !open);
	}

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
					const restore = new Set<StoreStruct>();
					const remove: StoreStruct[] = [];
					const held: number[] = [];
					let changed = false;
					ops.iterate(tr, step.inserts, (struct) => {
						if (!ops.isItem(struct)) return;
						const item = ops.latest(tr, struct);
						const atom = (item.parent as EngineNode | undefined)?._item;
						if (atom?.id && isUnit(atom as StoreStruct) && step.inserts.has(atom.id.client, atom.id.clock))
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
						changed = ops.redo(tr, item, restore, step.inserts, deletedByHistory) !== null || changed;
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

export type HistoryContext = DocBase &
	Pick<WriteFunnel, 'write' | 'disposed'> & {
		init: (doc: EngineDoc) => void;
	};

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

export const docHistory = ({ Y, doc, init, write, disposed }: HistoryContext) => ({
	createUndoManager(options: HistoryOptions = {}): UndoManager {
		if (disposed()) throw new DocumentDestroyedError('createUndoManager');
		write(() => {
			if (!isInitialized(doc)) init(doc);
		});
		return new UndoManager(historyRules(Y, doc), options);
	}
});
