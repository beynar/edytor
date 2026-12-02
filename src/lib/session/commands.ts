import type { Block } from '$lib/block/block.svelte.js';
import type { BlockId } from '$lib/crdt/index.js';
import type { DocumentWrites } from '$lib/crdt/operations.js';
import type { OpResult, Plan, PlanStep, Prepared } from '$lib/crdt/edytor-doc.js';
import type { DocPosition } from '$lib/crdt/rangeDelete.js';
import { refused } from '$lib/crdt/doc/plan.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { AfterOperationPayload, ChangePayload, InitializedPlugin } from '$lib/plugins.js';
import type { SelectionValue } from '$lib/session/selection.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { Caret } from '$lib/selection/selection.svelte.js';
import { pointOf } from './selection.js';
import { viewOf } from '$lib/selection/visibility.js';
import { reveal } from '$lib/selection/replaceSelection.js';
import { DEV } from 'esm-env';
import { PreventionError, vetoable } from '$lib/utils.js';
import { kindOf } from './attempt.js';
import { insertionMarksAt } from './editing/text.js';
import { diffText } from '$lib/utils/diffText.js';

/**
 * The result of the last command a view ran (`edytor.dispatcher.last`): its
 * operation and its status.
 */
export type CommandResult = {
	operation: string;
	status: 'refused' | 'noop' | 'applied' | 'failed';
	error?: unknown;
	/** The result selection the command authored, selected once. */
	selection?: SelectionValue;
};

/** A document write's name. */
export type Write = keyof DocumentWrites;

/** A command the view refused (readonly, a read-only document) or a hook prevented. */
const PREVENTED = refused('view');
/**
 * What a hook sees: an operation name, its payload, the block (and text) it
 * is about and, on a prepared command, its effect.
 */
type Change = {
	operation: string;
	payload: unknown;
	block: unknown;
	text?: Text;
	effect?: Plan['effect'];
};
const CUT_BOTH = new Set(['insertParagraph', 'moveText', 'acceptSuggestion', 'foreignChange']);
/** The origin of `Dispatcher.outside`'s transactions: no history tracks it. */
const OUTSIDE_HISTORY = Symbol('edytor.outsideHistory');
/**
 * The kinds that may continue a step: the input types that insert text
 * (`insertText`, the operation too), a soft break, an atom and a link.
 */
const insertion = (k: string) =>
	kindOf(k) === 'text' || k === 'insertLineBreak' || k === 'insertInline' || k === 'insertLink';
type Policy = 'before' | 'both' | 'continue' | undefined;
/**
 * Whether a `kind` command's writes are text editing an insertion may
 * continue (`history.continues`): the insertions, a composition and a text
 * deletion (Delete then typing is one step), never a led conversion.
 * Anything else — a paste, a structural edit, a data write such as a
 * column resize — ends the step for the typing after it.
 */
const inserts = (k: string, led: boolean) =>
	!led && (k.includes('Composition') || insertion(k) || kindOf(k) === 'delete');
const policyOf = (k: string): Policy =>
	CUT_BOTH.has(k)
		? 'both'
		: k.includes('Composition')
			? undefined
			: insertion(k)
				? 'continue'
				: 'before';

/** The one place a `prevent()` is recognized; anything else propagates. */
const prevented = (e: unknown): PreventionError => {
	if (e instanceof PreventionError) return e;
	throw e;
};

/** A text `patchData`: its target and paths (`key`) and the strings it sets. */
type TextPatch = { key: string; values: string[] };
/**
 * What a text `patchData` writes, or `null`: only a patch setting strings can
 * be typing into a bound field; a flag, a number, a delete or an object is a
 * discrete edit, its own step.
 */
const textPatch = (args: unknown): TextPatch | null => {
	const [target, ops] = args as [unknown, { path?: unknown; value?: unknown }[]];
	if (!Array.isArray(ops) || !ops.length || ops.some((o) => typeof o?.value !== 'string'))
		return null;
	return {
		key: JSON.stringify([target, ops.map((o) => o.path)]),
		values: ops.map((o) => o.value as string)
	};
};
/**
 * `patch` continues `previous`: the same paths, each string edited by typing
 * (one contiguous run typed in or deleted, what typing and Backspace produce;
 * another value, 'todo' → 'done', is not).
 */
const continuesTyping = (prev: TextPatch | null, patch: TextPatch | null) =>
	!!patch &&
	!!prev &&
	patch.key === prev.key &&
	patch.values.every((v, i) => {
		const edit = diffText(prev.values[i]!, v);
		return !edit || !edit.remove || !edit.insert;
	});

/** A kind's normalizer (`BlockDefinition.normalizeContent`/`normalizeChildren`). */
export type Normalizer = 'normalizeContent' | 'normalizeChildren';
type Pass = [id: string, normalize: Normalizer];
/** Passes one normalizer may take on one block per command: the first and 50 re-requests. */
const MAX_PASSES = 51;

/**
 * The block a write's first argument names: a block, a list's first, a
 * destination's parent, a position's or a target's block (`null`: the root).
 */
const subjectOf = (arg: unknown): BlockId | null => {
	if (typeof arg === 'string') return arg;
	if (Array.isArray(arg)) return subjectOf(arg[0]);
	if (!arg || typeof arg !== 'object') return null;
	const a = arg as { block?: unknown; parent?: unknown; replace?: unknown; slot?: unknown };
	return subjectOf(a.block ?? a.parent ?? a.replace ?? a.slot);
};

const stepArgs = (w: PlanStep, keepChildren: boolean): unknown[] => {
	switch (w.op) {
		case 'insertBlocks':
			return [{ parent: w.parent, index: w.index }, w.specs];
		case 'moveBlocks':
			return [w.ids, { parent: w.parent, index: w.index }];
		case 'deleteBlock':
			return [w.id, { keepChildren }];
		case 'splitBlock':
			return [w.id, w.offset, w.newId, w.tail];
		case 'mergeBlocks':
			return [w.from, w.into];
		case 'setBlockType':
			return [w.id, w.type];
		case 'patchData':
			return [w.inlineId !== undefined ? { block: w.id, atom: w.inlineId } : (w.id ?? null), w.ops];
		case 'insertText':
			return [w.id, w.offset, w.text, w.marks];
		case 'insertInline':
			return [w.id, w.offset, w.atom];
		case 'deleteText':
			return [w.id, w.offset, w.length];
		case 'removeInline':
			return [w.id, w.inlineId];
		case 'formatRange':
			return [w.id, w.offset, w.length, w.marks];
	}
};

export class Dispatcher {
	/** The last operation's result (read-only: the dispatcher records it). */
	get last(): CommandResult | null {
		return this.#getLast();
	}
	#getLast!: () => CommandResult | null;
	/** @internal */
	/**
	 * Record `result` as the last operation's: a refusal or result decided
	 * outside a dispatch (a key or input no command took, a gesture the
	 * layout refused, a history replay).
	 * @internal
	 */
	record!: (result: CommandResult | null) => void;
	/** @internal */
	/**
	 * The result selection a command in flight declared before its operations: the seam repair leaves this view's endpoints to it.
	 * @internal
	 */
	authoring: SelectionValue | null = null;
	/** @internal */
	/**
	 * A plugin that writes plans itself (the shared suggestions' suggesting
	 * mode): a plan's result (its `at` set to where its caret stands now),
	 * or `null` to write it as prepared. Set by the plugin.
	 * @internal
	 */
	writer?: (plan: Plan) => OpResult | null;
	/**
	 * Run `body`'s commands outside the undo history (one transaction of
	 * their own, under an origin no history tracks): admitted, shown to hooks
	 * and recorded in `last` as any command, but they cut no step and enter
	 * none. For a write that completes a step already taken, whose undo
	 * already covers it: an upload's URL filling the image block its paste
	 * placed. That step's undo withdraws the block, URL included
	 * (`hist.undo.withdraw`), and its redo shows it again, so the paste stays
	 * one step whatever the upload's delay, and the typing around it groups
	 * as if it never came. In development, throws, writing nothing, when a
	 * transaction is already open: its writes would take that transaction's
	 * origin and join its step (call it from a later task, as an upload's
	 * answer is).
	 */
	outside!: <T>(body: () => T) => T;
	/** @internal */
	/**
	 * The plan `lead` holds for the next dispatched operation (a slash trigger's removal), if any.
	 * @internal
	 */
	get pendingLead(): Plan | null {
		return this.#getLead();
	}
	#getLead!: () => Plan | null;
	/**
	 * Whether this view accepts writes now: not readonly, its document
	 * writable, and decided when it requires hydration. Every command asks
	 * it first; a plugin's own write outside a command asks it too.
	 */
	permits!: () => boolean;
	/** @internal */
	/**
	 * Apply the undo policy's cut before a `kind` command writes.
	 * @internal
	 */
	cut!: (kind: string, phase?: 'before' | 'after') => void;
	/** @internal */
	/**
	 * Run `body` as a prevention scope: a `prevent()` from a hook in it, or a
	 * veto of an operation it issues, aborts it; `onPrevent` runs, then the
	 * replacement callback.
	 * @internal
	 */
	scope!: <T>(body: () => T, onPrevent?: () => void) => T | undefined;
	/** @internal */
	/**
	 * Run every extension's `call`; answer whether one of them prevented.
	 * @internal
	 */
	intercept!: (call: (plugin: InitializedPlugin) => void, onPrevent?: () => void) => boolean;
	/**
	 * A user command: admission, the undo policy around it, and one
	 * prevention scope. Its result is its steps': one that applied is not
	 * overwritten by a later step refused or changing nothing (a Tab over
	 * several sibling groups where one cannot move).
	 */
	run!: <T>(kind: string, body: () => T) => T | undefined;
	/**
	 * A user command over several parts (Turn into over several blocks, Tab
	 * over several runs of siblings): each part is its own prevention scope,
	 * so a part the document refuses or an extension vetoes is skipped and
	 * the others still run, as one undo step. Answers each part's
	 * result (`undefined` when vetoed).
	 */
	each!: <T, R>(kind: string, parts: readonly T[], part: (item: T) => R) => (R | undefined)[];
	/**
	 * Dispatch one operation. `prepare` (when the operation is one document
	 * plan) makes its steps visible to hooks; `body` applies it (with the
	 * plan) inside the command's one transaction.
	 */
	dispatch!: <P, R>(
		operation: string,
		payload: P,
		context: { block: unknown; text?: Text },
		body: (payload: P, plan?: Prepared) => R,
		prepare?: (payload: P) => Prepared
	) => R | undefined;
	/**
	 * Dispatch `operation` as the plan `prepare` makes of `payload` (a hook's
	 * replacement payload is prepared again), about `block` (the root by
	 * default): hooks see it and each planned step before any write; one
	 * transaction; the blocks it touched normalized and the blocks it moved
	 * shown (closed toggles open); the caret it decides (`plan.at`: a range
	 * deletion, a placed flow) selected. Answers its result: `refused` when
	 * the document refused it, `refused` with the reason `'view'` when the
	 * view did (readonly, a read-only document) or a hook prevented it.
	 */
	plan!: <P>(
		operation: string,
		payload: P,
		prepare: (payload: P) => Prepared,
		block?: Block,
		text?: Text
	) => OpResult;
	/** @internal */
	/**
	 * Dispatch the document write `operation` with `args` (`edytor.<op>(…)`):
	 * the view's own arguments filled in — an insertion without marks takes
	 * the insertion's (`marksForInsertion`), a range or a flow is read in
	 * this view (`viewOf`) — then {@link plan}.
	 * @internal
	 */
	operate!: <K extends Write>(operation: K, args: Parameters<DocumentWrites[K]>) => OpResult;
	/** @internal */
	/**
	 * Write `plan` in the running command's transaction (a composed command's
	 * body writes its stages here): request the normalization of what its
	 * steps touch (read before the write), apply it, and show the blocks it
	 * moved. The caret's pending marks are a text insertion's at the caret,
	 * which consumes them; an atom inserted at the caret passes them to the
	 * caret after it. A refusal passes through.
	 * @internal
	 */
	write!: (plan: Prepared) => OpResult;
	/**
	 * Run `body` with `lead` (a plan prepared now) composed into the first
	 * operation it dispatches: one plan, so a veto of any step, or a refusal,
	 * refuses both (a slash or markdown trigger removal with its conversion).
	 * Answers `body`'s result and whether an operation took the lead.
	 */
	lead!: <T>(lead: Prepared, body: () => T) => { out: T | undefined; taken: boolean };
	/** @internal */
	/**
	 * @internal Run `body` with the first operation it dispatches a step of
	 * its own, as a led one is, even inside a command: an input rule's
	 * replacement of the typed text alone, which no removal leads.
	 */
	alone!: <T>(body: () => T) => T;
	/** @internal */
	/** @internal The running user command's kind (`insertText`, `insertFromPaste`, …), `null` outside one. */
	get command(): string | null {
		return this.#getCmd();
	}
	#getCmd!: () => string | null;
	/**
	 * A command's result caret, `{ block, offset }` in block offsets (an
	 * inline atom counting 1): selected once and recorded on the result;
	 * the projector displays it after the flush. With `ops`, the caret is
	 * declared before the command's operations run — minted while its text
	 * is live, so it survives them — and written only when they applied;
	 * meanwhile the seam repair leaves this view's endpoints to it.
	 */
	caret!: (
		caret: Caret | DocPosition | null | undefined,
		ops?: () => OpResult
	) => OpResult | undefined;
	/** @internal */
	/** @internal `caret` at an offset inside a text segment. */
	caretIn!: (
		text: Text | null | undefined,
		offset: number,
		ops?: () => OpResult
	) => OpResult | undefined;
	/** @internal */
	/**
	 * Request a normalization pass of block `id` (deduped against the pending
	 * ones): it runs at the end of the command's transaction, inside it.
	 * @internal
	 */
	request!: (id: string, normalize: Normalizer) => void;
	/** @internal */
	/**
	 * Run the requested normalization at the end of the outermost transaction,
	 * inside it, also when the transaction's callback threw: its writes stay.
	 * A pass is the block's kind's normalizer, over handles that read the
	 * index, so it sees what the command (and the previous pass) wrote; the
	 * work it answers runs in the same transaction (its operations are
	 * steps), and the block is normalized again, at most {@link MAX_PASSES}
	 * times.
	 * @internal
	 */
	drain!: () => void;

	/** @internal */
	constructor(edytor: Edytor) {
		let last: CommandResult | null = null;
		let active = false;
		let running = false;
		let kind: string | null = null;
		let applied: CommandResult | null = null;
		let depth = 0;
		const replacing = new Set<unknown>();
		let queue: Pass[] = [];
		let current: Pass | null = null;
		let draining = false;
		let leading: Plan | null = null;
		let isAlone = false;
		let patched: TextPatch | null = null;
		let untracked = false;

		const markRefused = (operation: string): CommandResult =>
			(last = { operation, status: 'refused' });
		const decide = (p: Policy) =>
			p !== 'continue'
				? p
				: edytor.history.continues(edytor.selection.value)
					? undefined
					: 'before';
		const opPolicy = (op: string, led: boolean) =>
			edytor.composition.live || untracked
				? undefined
				: led
					? 'before'
					: running
						? undefined
						: decide(policyOf(op));
		const settle = (err: unknown, onPrevent?: () => void): undefined => {
			const stop = prevented(err);
			onPrevent?.();
			replace(stop);
			return undefined;
		};
		const replace = ({ cb, by }: PreventionError) => {
			if (!cb) return;
			const fresh = by !== undefined && !replacing.has(by);
			if (fresh) replacing.add(by);
			const saved = depth;
			depth = 0;
			try {
				const out: unknown = cb();
				if (out instanceof Promise) out.catch((e) => settle(e));
			} catch (e) {
				settle(e);
			} finally {
				depth = saved;
				if (fresh) replacing.delete(by);
			}
		};
		const steps = (
			writes: readonly PlanStep[],
			creates: readonly BlockId[],
			command: Change
		): Change[] => {
			const { idToBlock, root, facade } = edytor;
			const created = new Set(creates);
			const out: Change[] = [];
			for (const w of writes) {
				const keeps =
					w.op === 'deleteBlock' && facade.childrenIds(w.id).some((c) => !w.removes.includes(c));
				const args = stepArgs(w, keeps);
				const target = subjectOf(args[0]);
				const block = target === null ? root : idToBlock.get(target);
				if ((target !== null && created.has(target)) || !block) continue;
				if (w.op === command.operation && block === command.block) continue;
				const text = typeof args[1] === 'number' ? block.textAtOffset(args[1])?.text : undefined;
				out.push({ operation: w.op, block, payload: args, ...(text && { text }) });
			}
			return out;
		};
		const touchedOf = (writes: readonly PlanStep[]): Pass[] => {
			const { facade } = edytor;
			const out: Pass[] = [];
			const addC = (id: BlockId) => out.push([id, 'normalizeContent']);
			const addK = (id: BlockId | null) => out.push([id ?? 'root', 'normalizeChildren']);
			for (const w of writes) {
				if (w.op === 'insertBlocks') {
					addK(w.parent);
					for (const s of w.specs) addC(s.id);
				} else if (w.op === 'moveBlocks') {
					addK(w.parent);
					for (const i of w.ids) addK(facade.parentOf(i));
				} else if (w.op === 'deleteBlock') addK(facade.parentOf(w.id));
				else if (w.op === 'splitBlock') {
					addC(w.id);
					addK(w.parent);
					addK(facade.parentOf(w.id));
				} else if (w.op === 'mergeBlocks') {
					addC(w.into);
					addK(facade.parentOf(w.from));
				} else if (w.op === 'setBlockType') {
					addC(w.id);
					addK(w.id);
				} else if (w.id !== undefined) addC(w.id);
			}
			return out;
		};
		const caretAt = (
			point: DocPosition | null | undefined,
			ops?: () => OpResult
		): OpResult | undefined => {
			const { selection } = edytor;
			const value = point ? selection.valueAt(point) : null;
			let out: OpResult | undefined;
			if (ops) {
				const outer = this.authoring;
				this.authoring = value;
				try {
					out = ops();
				} finally {
					this.authoring = outer;
				}
				if (out.status === 'refused') return out;
			}
			if (!value || value.kind === 'none') return out;
			selection.select(value);
			if (!selection.projection.start) selection.restoreDeadSelectionEndpoints();
			if (last) last = { ...last, selection: selection.value };
			return out;
		};

		this.#getLast = () => last;
		this.#getLead = () => leading;
		this.#getCmd = () => (running ? kind : null);
		this.record = (r) => (last = r);
		this.outside = (body) => {
			if (DEV && edytor.doc._transaction)
				throw new Error(
					'dispatcher.outside: called inside a transaction, where its writes would join that step'
				);
			const outer = untracked;
			untracked = true;
			try {
				return edytor.doc.transact(body, OUTSIDE_HISTORY);
			} finally {
				untracked = outer;
			}
		};
		const permits = () => {
			const { readonly, document } = edytor;
			return !readonly && document.writable && (document.ready || !document.requireHydration);
		};
		this.permits = permits;
		const cut = (k: string, phase: 'before' | 'after' = 'before') => {
			if (untracked) return;
			const p = decide(policyOf(k));
			if (p === 'both' || (phase === 'before' && p === 'before'))
				edytor.undoManager?.stopCapturing();
		};
		this.cut = cut;
		const scope = <T>(body: () => T, onPrevent?: () => void): T | undefined => {
			let out: T;
			depth++;
			try {
				out = body();
			} catch (e) {
				depth--;
				return settle(e, onPrevent);
			}
			depth--;
			return out instanceof Promise ? (out.catch((e) => settle(e, onPrevent)) as T) : out;
		};
		this.scope = scope;
		this.intercept = (call, onPrevent) => {
			let hit = false;
			scope(
				() => edytor.plugins.forEach(call),
				() => {
					hit = true;
					onPrevent?.();
				}
			);
			return hit;
		};
		const run = <T>(k: string, body: () => T): T | undefined => {
			if (running) return body();
			if (!permits()) return void markRefused(k);
			cut(k);
			applied = null;
			const out = scope(() => {
				running = true;
				kind = k;
				try {
					return body();
				} finally {
					running = false;
					kind = null;
				}
			});
			if (applied && last?.status !== 'applied' && last?.status !== 'failed') last = applied;
			applied = null;
			const after = () => cut(k, 'after');
			if (out instanceof Promise) return out.finally(after) as T;
			after();
			return out;
		};
		this.run = run;
		this.each = (k, parts, part) =>
			run(k, () => parts.map((item) => scope(() => part(item)))) ?? [];
		const dispatch = <P, R>(
			operation: string,
			payload: P,
			context: { block: unknown; text?: Text },
			body: (payload: P, plan?: Prepared) => R,
			prepare?: (payload: P) => Prepared
		): R | undefined => {
			if (active) return body(payload);
			const { facade, plugins } = edytor;
			const lead = leading;
			leading = null;
			const led = !!lead || isAlone;
			isAlone = false;
			if (!permits()) return void markRefused(operation);
			const original = payload;
			const replaced = new Set<unknown>();
			const prepared = (p: P) => {
				const own = prepare?.(p);
				if (!lead || !own || !('writes' in own)) return own;
				const whole = own.writes.flatMap((w) =>
					w.op === 'deleteText' && w.offset === 0 && w.length === facade.displayLength(w.id)
						? [w.id]
						: []
				);
				return facade.compose(
					{
						...lead,
						writes: lead.writes.filter((w) => !('id' in w && w.id && whole.includes(w.id)))
					},
					own
				);
			};
			let plan = prepared(payload);
			let planned: Plan | undefined;
			hooks: for (;;) {
				planned = plan && 'writes' in plan ? plan : undefined;
				const command: Change = { operation, payload, ...context, effect: planned?.effect };
				const changes = [
					command,
					...steps(
						[...(lead && !plan ? lead.writes : []), ...(planned?.writes ?? [])],
						planned?.effect.creates ?? [],
						command
					)
				];
				for (const change of changes) {
					for (const plugin of plugins) {
						let out: unknown;
						try {
							out = vetoable((prevent) =>
								plugin.onBeforeOperation?.({ ...change, prevent } as ChangePayload)
							);
						} catch (error) {
							const stop = prevented(error);
							if (stop.cb && replacing.has(plugin)) {
								if (DEV)
									console.warn(`[edytor] ${operation}: an extension replaces a command once`);
								continue;
							}
							stop.by = plugin;
							markRefused(operation);
							if (depth > 0) throw stop;
							replace(stop);
							return undefined;
						}
						if (!out) continue;
						if (change !== command) {
							if (DEV)
								console.warn(`[edytor] ${change.operation}: a nested step's payload is ignored`);
						} else if (!replaced.has(plugin) && !replacing.has(plugin)) {
							replaced.add(plugin);
							payload = out as P;
							plan = prepared(payload);
							continue hooks;
						}
					}
				}
				break;
			}
			if (plan && !planned) {
				markRefused(operation);
				return body(payload, plan);
			}
			const version = facade.version;
			const patch = operation === 'patchData' ? textPatch(payload) : null;
			const again = continuesTyping(patched, patch) && last?.operation === operation;
			if (!untracked) patched = patch;
			const c = again ? undefined : opPolicy(operation, led);
			if (c) edytor.undoManager?.stopCapturing();
			let result: R;
			try {
				result = edytor.transact(() => {
					edytor.history.wrote(inserts(kind ?? operation, led));
					active = true;
					try {
						if (lead && !plan) void (this.writer?.(lead) ?? facade.apply(lead));
						return body(payload, plan);
					} finally {
						active = false;
					}
				});
			} catch (error) {
				last = { operation, status: 'failed', error };
				throw error;
			}
			if (c === 'both') edytor.undoManager?.stopCapturing();
			const own: CommandResult = {
				operation,
				status: facade.version === version ? 'noop' : 'applied'
			};
			last = own;
			if (running && own.status === 'applied') applied = own;
			const change = {
				operation,
				payload: original,
				...context,
				effect: planned?.effect
			} as AfterOperationPayload;
			for (const plugin of plugins) plugin.onAfterOperation?.(change);
			return result;
		};
		this.dispatch = dispatch;
		const request = (id: string, normalize: Normalizer) => {
			const pending = queue.slice(current ? queue.indexOf(current) + 1 : 0);
			if (!pending.some(([i, n]) => i === id && n === normalize)) queue.push([id, normalize]);
		};
		this.request = request;
		const write = (plan: Prepared): OpResult => {
			if (!('writes' in plan)) return plan;
			const { facade, idToBlock, selection } = edytor;
			const touched = touchedOf(plan.writes);
			const { caret, pending } = selection;
			const atOp = (op: 'insertText' | 'insertInline') =>
				!!pending &&
				!!caret &&
				plan.writes.some(
					(w) => w.op === op && w.id === caret.block.id && w.offset === caret.offset
				);
			const [typed, atom] = [atOp('insertText'), atOp('insertInline')];
			const result = this.writer?.(plan) ?? facade.apply(plan);
			for (const [id, hook] of touched) request(id, hook);
			if (typed) selection.stage(undefined);
			const value = atom
				? selection.valueAt({ block: caret!.block.id, offset: caret!.offset + 1 })
				: null;
			if (value?.kind === 'text') selection.select(Object.freeze({ ...value, pending }));
			for (const id of plan.effect.moves) {
				const block = idToBlock.get(id);
				if (block) reveal(block);
			}
			return result;
		};
		this.write = write;
		const plan = <P>(
			operation: string,
			payload: P,
			prepare: (payload: P) => Prepared,
			block?: Block,
			text?: Text
		): OpResult => {
			let at: DocPosition | undefined;
			const out = dispatch(
				operation,
				payload,
				{ block: block ?? edytor.root, ...(text && { text }) },
				(p, pl = prepare(p)) => {
					const r = write(pl);
					at = (pl as Plan).at;
					return r;
				},
				prepare
			);
			if (at && !active && out!.status !== 'refused') this.caret(at);
			return out ?? PREVENTED;
		};
		this.plan = plan;
		this.operate = (operation, args) => {
			edytor.dataWrites.flush();
			const own = (
				edytor.facade.prepare as unknown as Record<string, (...a: unknown[]) => Prepared>
			)[operation]!;
			const prepare = (a: unknown[]) =>
				operation === 'insertText' && a[3] === undefined
					? own(a[0], a[1], a[2], insertionMarksAt(edytor, a[0] as BlockId, a[1] as number))
					: /^(deleteRange|replaceRange|insertFlow)$/.test(operation) && a[2] === undefined
						? own(a[0], a[1], viewOf(edytor))
						: own(...a);
			const block = edytor.idToBlock.block(subjectOf(args[0]) ?? 'root');
			const text =
				typeof args[0] === 'string' && typeof args[1] === 'number'
					? block.textAtOffset(args[1])?.text
					: undefined;
			return plan(operation, args as unknown[], prepare, block, text);
		};
		this.lead = (l, body) => {
			if (!('writes' in l)) return { out: undefined, taken: false };
			leading = l;
			try {
				return { out: body(), taken: leading === null };
			} finally {
				leading = null;
			}
		};
		this.alone = (body) => {
			isAlone = true;
			try {
				return body();
			} finally {
				isAlone = false;
			}
		};
		this.caret = (c, ops) => {
			const block = typeof c?.block === 'string' ? edytor.idToBlock.get(c.block) : c?.block;
			return caretAt(block && { block: block.id, offset: Math.max(0, c!.offset) }, ops);
		};
		this.caretIn = (text, offset, ops) =>
			caretAt(text && pointOf(text, Math.max(0, Math.min(offset, text.length))), ops);
		this.drain = () => {
			if (draining) return;
			draining = true;
			const passes = new Map<string, number>();
			try {
				for (let i = 0; i < queue.length; i++) {
					if (i === 1000) {
						if (DEV)
							console.warn('[edytor] normalization is not converging; skipping further passes');
						break;
					}
					const entry = queue[i]!;
					const [id, normalize] = entry;
					const block = edytor.idToBlock.get(id);
					if (!block) continue;
					const count = (passes.get(normalize + id) ?? 0) + 1;
					passes.set(normalize + id, count);
					if (count > MAX_PASSES) {
						if (DEV && count === MAX_PASSES + 1)
							console.warn(
								`edytor: ${normalize} on block "${id}" exceeded ${MAX_PASSES - 1} passes — a plugin normalizer is not converging; skipping further passes`
							);
						continue;
					}
					current = entry;
					active = true;
					try {
						const work = edytor.definitionOf(block.type)[normalize]?.({ block });
						if (work) {
							edytor.transact(work);
							request(id, normalize);
						}
					} finally {
						active = false;
					}
				}
			} finally {
				queue = [];
				current = null;
				draining = false;
			}
		};
	}
}
