import { isString, newMap, newSet } from '../../utils/collections.js';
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
	clientsOf,
	collectable,
	collectNow,
	collects,
	dropSearchMarkers,
	engineOps,
	structAt,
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
	readonly meta = newMap<string, unknown>();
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

const inContent = (it: StoreStruct) =>
	it.parentSub === null && (it.parent as { name?: string } | undefined)?.name === CONTENT_NODE;

/** A unit of a block's text: a character or an inline atom (what a hold record holds). */
const isUnit = (it: StoreStruct): boolean => {
	const content = (it as { content?: { str?: unknown; type?: { name?: string } } }).content;
	return inContent(it) && (isString(content?.str) || content?.type?.name === INLINE_NODE);
};

const claimArr = (it: StoreStruct) =>
	inContent(it) ? (it.content as { arr?: { m?: unknown }[] } | undefined)?.arr : undefined;

const isClaim = (v?: { m?: unknown }) => isString(v?.m);

const addIds = (set: IdSetOf, st: StoreStruct): boolean => {
	const ids = (st as { content?: { ids?: number[] } }).content?.ids;
	if (!ids) return false;
	for (let i = 0; i < ids.length; i += 3) set.add(ids[i]!, ids[i + 1]!, ids[i + 2]!);
	return true;
};

const hasId = (set: IdSetOf, id: { client: number; clock: number }): boolean =>
	set.has(id.client, id.clock);

type HistoryImpl = {
	release: (steps: StackItem[]) => void;
	observe: (f: (event: StepEvent, added: boolean) => void) => () => void;
	replay: (redo: boolean) => StackItem | null;
	clear: () => void;
	end: () => void;
	destroy: () => void;
};

const impls = new WeakMap<UndoManager, HistoryImpl>();

export const releaseSteps = (manager: UndoManager, steps: StackItem[]) =>
	impls.get(manager)!.release(steps);
const bindHistory = (self: UndoManager, rules: Rules): HistoryImpl => {
	const { Y, doc, scope, records, withdraw, repair } = rules;
	const ops = engineOps(Y);
	const observers = newSet<(event: StepEvent, added: boolean) => void>();
	const released = ops.idSet();
	const horizon = doc.get(HORIZON_ROOT);
	let marked = false;
	let ended = false;

	const stacks = () => [self.undoStack, self.redoStack];
	const drain = (): StackItem[] => stacks().flatMap((s) => s.splice(0));
	const inScope = (item: StoreStruct): boolean => scope.some((node) => ops.inside(node, item));

	const openStep = (now = getUnixTime()): StackItem | undefined => {
		const top = self.undoStack.at(-1);
		return top &&
			!self.undoing &&
			!self.redoing &&
			self.lastChange > 0 &&
			now - self.lastChange < self.captureTimeout
			? top
			: undefined;
	};
	const open = (): IdSetOf | null => openStep()?.inserts ?? null;

	const release = (dropped: StackItem[]): void => {
		if (!dropped.length) return;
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
				if (!st.deleted && addIds(held, st)) ops.remove(tr, st);
			});
			ops.iterate(tr, held, (it) => {
				if (it.removed !== false) return;
				ops.remove(tr, it);
				dropSearchMarkers(it.parent);
			});
		}, HISTORY_TRIM);
	};

	const prune = (): void => {
		const h = readHorizon(doc);
		if (!h) return;
		const sv = Y.decodeStateVector(h.sv) as Map<number, number>;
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
		for (const stack of stacks())
			stack.splice(0, stack.length, ...stack.filter((step) => !past(step) || !dropped.push(step)));
		release(dropped);
	};

	const capture = (tr: Tr): void => {
		const origin = tr.origin as { constructor?: unknown } | null;
		if (
			!self.captureTransaction(tr) ||
			!changedUnder(tr, scope) ||
			(!self.trackedOrigins.has(origin) &&
				(!origin || !self.trackedOrigins.has(origin.constructor)))
		)
			return;
		const own = ownTextIds.get(doc);
		const inserts = own ? ops.diff(tr.insertSet, own) : tr.insertSet;
		if (!inserts.clients.size && !tr.deleteSet.clients.size) return;
		const isSelf = tr.origin === self,
			undoing = isSelf && self.undoing,
			redoing = isSelf && self.redoing;
		const stack = undoing ? self.redoStack : self.undoStack;
		if (undoing) self.lastChange = 0;
		else if (!redoing) release(self.redoStack.splice(0));
		const now = getUnixTime();
		const rawOpen = openStep(now);
		const openItem = rawOpen?.writer === tr.writer ? rawOpen : undefined;
		if (openItem) {
			openItem.deletes = ops.merge([openItem.deletes, tr.deleteSet]);
			openItem.inserts = ops.merge([openItem.inserts, inserts]);
		} else stack.push(new StackItem(inserts, tr.deleteSet));
		if (!undoing && !redoing) self.lastChange = now;
		if (!marked)
			for (const keys of tr.changed.values())
				for (const key of keys)
					if (isString(key) && (key.startsWith(DEL_PREFIX) || key.startsWith(WITHDRAW_PREFIX)))
						marked = true;
		ops.iterate(tr, tr.deleteSet, (item) => {
			if (ops.isItem(item) && inScope(item)) ops.keep(item);
		});
		const step = stack.at(-1)!;
		if (tr.writer) step.writer = tr.writer;
		const over = self.undoStack.length - self.limit;
		if (!openItem && !undoing && over > 0) release(self.undoStack.splice(0, over));
		const event: StepEvent = {
			stackItem: step,
			origin: tr.origin,
			type: undoing ? 'redo' : 'undo'
		};
		for (const f of observers) f(event, !openItem);
	};

	const pop = (stack: StackItem[]): StackItem | null => {
		const deletedByHistory = (id: { client: number; clock: number }) =>
			stacks().some((s) => s.some((step) => hasId(step.deletes, id)));
		const local = doc.clientID,
			prevItem = self.currStackItem;
		const writer = stack.at(-1)?.writer;
		let popped: StackItem | null = null;
		self.currStackItem = null;
		doc.clientID = writer ?? local;
		try {
			doc.transact((transaction: unknown) => {
				const tr = transaction as Tr;
				tr.writer = writer;
				while (stack.length > 0 && !popped) {
					const step = stack.pop()!;
					doc.clientID = step.writer ?? local;
					tr.writer = step.writer;
					const restore = newSet<StoreStruct>();
					const remove: StoreStruct[] = [];
					const held: number[] = [];
					const claims = step.meta.get('claims') as [number, number, string][] | undefined;
					const ime = step.meta.get('ime');
					const clients = claims ? clientsOf(doc) : null;
					const structOf = (c: number, k: number) => structAt(Y, clients!.get(c) ?? [], k);
					const unheld = self.redoing && claims ? ops.idSet() : null;
					const pushClaims = (item: StoreStruct, arr: { m?: unknown }[]) => {
						for (let j = 0; j < arr.length; j++)
							if (isClaim(arr[j])) held.push(item.id.client, item.id.clock + j, 1);
					};
					let changed = false;
					const redoOne = (item: StoreStruct, set: Set<StoreStruct>) => {
						if (ops.redo(tr, item, set, step.inserts, deletedByHistory) !== null) changed = true;
					};
					const removeItem = (item: StoreStruct) => {
						if (withdraw(item, step)) return;
						if (unheld && item.parent === records) addIds(unheld, item);
						ops.remove(tr, item);
					};
					ops.iterate(tr, step.inserts, (struct) => {
						if (!ops.isItem(struct)) return;
						const item = ops.latest(tr, struct);
						const atom = (item.parent as EngineNode | undefined)?._item;
						if (atom?.id && isUnit(atom as StoreStruct) && hasId(step.inserts, atom.id)) return;
						if (!inScope(item)) return;
						if (!item.deleted) remove.push(item);
						else if ((ime || (atom?.id && hasId(step.inserts, atom.id))) && isUnit(item))
							held.push(item.id.client, item.id.clock, item.length);
						else if (self.undoing) {
							const arr = claimArr(item);
							if (arr) pushClaims(item, arr);
						}
					});
					if (claims && self.undoing) {
						for (const [c, k] of claims) {
							const st = structOf(c, k);
							if (
								st &&
								(st.deleted || (ops.isItem(st) && inScope(st) && !step.inserts.has(c, k)))
							) {
								held.push(c, k, 1);
								if (!st.deleted) changed = true;
							}
						}
					}
					ops.iterate(tr, step.deletes, (struct) => {
						if (
							ops.isItem(struct) &&
							inScope(struct) &&
							!hasId(step.inserts, struct.id) &&
							!(struct.holds ?? 0)
						)
							restore.add(struct);
					});
					for (const item of restore) redoOne(item, restore);
					for (let i = remove.length; i--; ) {
						const item = remove[i]!,
							{ client, clock } = item.id;
						let isMergeSep = false;
						if (item.length === 1 && (item.content as { str?: unknown }).str === '\n') {
							let j = i + 1,
								want = clock + 1;
							while (
								remove[j]?.id.client === client &&
								remove[j]!.id.clock === want &&
								isString((remove[j]!.content as { key?: unknown }).key)
							)
								want += remove[j++]!.length;
							const next = remove[j];
							isMergeSep =
								next?.id.client === client &&
								next.id.clock === want &&
								isClaim((next.content as { arr?: { m?: unknown }[] }).arr?.[0]);
						}
						const arr = self.undoing && ime ? claimArr(item) : undefined;
						if (isUnit(item) && !isMergeSep) held.push(client, clock, item.length);
						else if (arr?.some(isClaim)) {
							if (arr.every(isClaim)) held.push(client, clock, item.length);
							else {
								pushClaims(item, arr);
								removeItem(item);
							}
						} else removeItem(item);
						changed = true;
					}
					if (unheld?.clients.size && claims) {
						const byM = newMap<string, [number, number][]>();
						for (const [c, k, m] of claims) getOr(byM, m, () => []).push([c, k]);
						for (const list of byM.values()) {
							let alive = false;
							let target: StoreStruct | undefined;
							for (const [c, k] of list) {
								const st = structOf(c, k);
								if (!st) continue;
								if (!st.deleted) {
									alive = true;
									break;
								}
								if (
									!target &&
									unheld.has(c, k) &&
									ops.isItem(st) &&
									inScope(st) &&
									!(st.holds ?? 0) &&
									!st.redone
								)
									target = st;
							}
							if (!alive && target) redoOne(target, newSet([target]));
						}
					}
					if (held.length) {
						records.hold(held);
						changed = true;
					}
					popped = self.currStackItem = changed ? step : null;
					if (changed) repair(step);
				}
				for (const [node, keys] of tr.changed) if (keys.has(null)) dropSearchMarkers(node);
			}, self);
		} finally {
			doc.clientID = local;
			self.currStackItem = prevItem;
		}
		return popped;
	};

	const afterTransaction = (transaction: unknown): void => {
		const tr = transaction as Tr;
		capture(tr);
		if (tr.changed.has(horizon)) prune();
	};

	const destroy = (): void => {
		self.trackedOrigins.delete(self);
		openSteps.get(doc)?.delete(open);
		ops.off(doc, 'afterTransaction', afterTransaction);
		ops.off(doc, 'destroy', destroy);
		observers.clear();
	};

	ops.on(doc, 'afterTransaction', afterTransaction);
	ops.on(doc, 'destroy', destroy);
	getOr(openSteps, doc, newSet).add(open);

	return {
		release,
		observe: (f) => (observers.add(f), () => observers.delete(f)),
		replay: (redo) => {
			const pu = self.undoing,
				pr = self.redoing;
			self.undoing = !redo;
			self.redoing = redo;
			try {
				return pop(redo ? self.redoStack : self.undoStack);
			} finally {
				self.undoing = pu;
				self.redoing = pr;
			}
		},
		clear: () => release(drain()),
		end: () => {
			if (ended) return;
			ended = true;
			const dropped = drain();
			if (dropped.length || marked)
				doc.transact(() => {
					release(dropped);
					if (marked) {
						const rel = doc.get(RELEASE_ROOT);
						rel.insert(rel.length, [true]);
					}
				}, HISTORY_TRIM);
			destroy();
		},
		destroy
	};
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
	destroy: () => void;

	constructor(rules: Rules, options: HistoryOptions = {}) {
		this.doc = rules.doc;
		this.captureTimeout = options.captureTimeout ?? 500;
		this.limit = options.limit ?? DEFAULT_HISTORY_LIMIT;
		this.captureTransaction = options.captureTransaction ?? (() => true);
		this.trackedOrigins = options.trackedOrigins ?? newSet([null]);
		this.trackedOrigins.add(this);
		const impl = bindHistory(this, rules);
		impls.set(this, impl);
		this.destroy = impl.destroy;
	}

	/** Be told of every step taken into a stack (added, or the open one updated). Returns the unsubscribe. */
	observe(f: (event: StepEvent, added: boolean) => void): () => void {
		return impls.get(this)!.observe(f);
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

	/** Replay the top undo step; the step, or `null` when nothing changed. */
	undo(): StackItem | null {
		return impls.get(this)!.replay(false);
	}

	/** Replay the top redo step; the step, or `null` when nothing changed. */
	redo(): StackItem | null {
		return impls.get(this)!.replay(true);
	}

	/** Drop every step (undo and redo) and release what they kept for their replay. */
	clear(): void {
		impls.get(this)!.clear();
	}

	/**
	 * The session ends: its page left for good (`hist.release.end`). Every
	 * step is dropped and released as a dropped step is, in one transaction
	 * that, when a step marked a block deleted or withdrawn, also appends one
	 * release record (the {@link RELEASE_ROOT} list).
	 */
	end(): void {
		impls.get(this)!.end();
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
			const lost = newMap<EngineNode, Map<string, unknown>>();
			walkIdSet(Y, doc, step.deletes, (s) => {
				const node = s.parent as EngineNode;
				const key = s.parentSub;
				if (
					!isString(key) ||
					(!key.startsWith(DATA_LEAF_PREFIX) && !REPAIRED[node?.name]?.includes(key)) ||
					hasId(step.inserts, s.id)
				)
					return;
				getOr(lost, node, newMap).set(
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
