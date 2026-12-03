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

export type CommandResult = {
	operation: string;
	status: 'refused' | 'noop' | 'applied' | 'failed';
	error?: unknown;
	selection?: SelectionValue;
};
export type Write = keyof DocumentWrites;
export type Normalizer = 'normalizeContent' | 'normalizeChildren';

type Change = {
	operation: string;
	payload: unknown;
	block: unknown;
	text?: Text;
	effect?: Plan['effect'];
};
type Policy = 'before' | 'both' | 'continue' | undefined;
type TextPatch = { k: string; v: string[] };
type Pass = [id: string, normalize: Normalizer];

const PREVENTED = refused('view');
const CUT_BOTH = new Set(['insertParagraph', 'moveText', 'acceptSuggestion', 'foreignChange']);
const OUTSIDE_HISTORY = Symbol('edytor.outsideHistory');
const MAX_PASSES = 51;

const insertion = (k: string) =>
	kindOf(k) === 'text' || k === 'insertLineBreak' || k === 'insertInline' || k === 'insertLink';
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

const prevented = (e: unknown): PreventionError => {
	if (e instanceof PreventionError) return e;
	throw e;
};

const textPatch = (args: unknown): TextPatch | null => {
	const [target, ops] = args as [unknown, { path?: unknown; value?: unknown }[]];
	if (!Array.isArray(ops) || !ops.length || ops.some((o) => typeof o?.value !== 'string'))
		return null;
	return {
		k: JSON.stringify([target, ops.map((o) => o.path)]),
		v: ops.map((o) => o.value as string)
	};
};

const continuesTyping = (prev: TextPatch | null, patch: TextPatch | null) =>
	!!patch &&
	!!prev &&
	patch.k === prev.k &&
	patch.v.every((v, i) => {
		const edit = diffText(prev.v[i]!, v);
		return !edit || !edit.remove || !edit.insert;
	});

const subjectOf = (arg: unknown): BlockId | null => {
	if (typeof arg === 'string') return arg;
	if (Array.isArray(arg)) return subjectOf(arg[0]);
	if (!arg || typeof arg !== 'object') return null;
	const a = arg as { block?: unknown; parent?: unknown; replace?: unknown; slot?: unknown };
	return subjectOf(a.block ?? a.parent ?? a.replace ?? a.slot);
};

const STEP_KEYS: Record<string, string> = {
	splitBlock: 'id offset newId tail',
	mergeBlocks: 'from into',
	setBlockType: 'id type',
	insertText: 'id offset text marks',
	insertInline: 'id offset atom',
	deleteText: 'id offset length',
	removeInline: 'id inlineId',
	formatRange: 'id offset length marks'
};

const stepArgs = (w: PlanStep, keepChildren: boolean): unknown[] => {
	const keys = STEP_KEYS[w.op];
	if (keys) return keys.split(' ').map((k) => (w as unknown as Record<string, unknown>)[k]);
	if (w.op === 'insertBlocks') return [{ parent: w.parent, index: w.index }, w.specs];
	if (w.op === 'moveBlocks') return [w.ids, { parent: w.parent, index: w.index }];
	if (w.op === 'deleteBlock') return [w.id, { keepChildren }];
	if (w.op === 'patchData')
		return [w.inlineId !== undefined ? { block: w.id, atom: w.inlineId } : (w.id ?? null), w.ops];
	return [];
};

export const createDispatcher = (edytor: Edytor) => {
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
		p !== 'continue' ? p : edytor.history.continues(edytor.selection.value) ? undefined : 'before';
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
			if (w.op === 'insertBlocks') (addK(w.parent), w.specs.forEach((s) => addC(s.id)));
			else if (w.op === 'moveBlocks')
				(addK(w.parent), w.ids.forEach((i) => addK(facade.parentOf(i))));
			else if (w.op === 'deleteBlock') addK(facade.parentOf(w.id));
			else if (w.op === 'splitBlock') (addC(w.id), addK(w.parent), addK(facade.parentOf(w.id)));
			else if (w.op === 'mergeBlocks') (addC(w.into), addK(facade.parentOf(w.from)));
			else if (w.op === 'setBlockType') (addC(w.id), addK(w.id));
			else if (w.id !== undefined) addC(w.id);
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
			const outer = api.authoring;
			api.authoring = value;
			try {
				out = ops();
			} finally {
				api.authoring = outer;
			}
			if (out.status === 'refused') return out;
		}
		if (!value || value.kind === 'none') return out;
		selection.select(value);
		if (!selection.projection.start) selection.restoreDeadSelectionEndpoints();
		if (last) last = { ...last, selection: selection.value };
		return out;
	};
	const permits = () => {
		const { readonly, document } = edytor;
		return !readonly && document.writable && (document.ready || !document.requireHydration);
	};
	const cut = (k: string, phase: 'before' | 'after' = 'before') => {
		if (untracked) return;
		const p = decide(policyOf(k));
		if (p === 'both' || (phase === 'before' && p === 'before')) edytor.undoManager?.stopCapturing();
	};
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
							if (DEV) console.warn(`[edytor] ${operation}: an extension replaces a command once`);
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
					if (lead && !plan) void (api.writer?.(lead) ?? facade.apply(lead));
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
	const request = (id: string, normalize: Normalizer) => {
		const pending = queue.slice(current ? queue.indexOf(current) + 1 : 0);
		if (!pending.some(([i, n]) => i === id && n === normalize)) queue.push([id, normalize]);
	};
	const write = (plan: Prepared): OpResult => {
		if (!('writes' in plan)) return plan;
		const { facade, idToBlock, selection } = edytor;
		const touched = touchedOf(plan.writes);
		const { caret, pending } = selection;
		const atOp = (op: 'insertText' | 'insertInline') =>
			!!pending &&
			!!caret &&
			plan.writes.some((w) => w.op === op && w.id === caret.block.id && w.offset === caret.offset);
		const [typed, atom] = [atOp('insertText'), atOp('insertInline')];
		const result = api.writer?.(plan) ?? facade.apply(plan);
		for (const [id, hook] of touched) request(id, hook);
		if (typed) selection.stage(undefined);
		const value = atom
			? selection.valueAt({ block: caret!.block.id, offset: caret!.offset + 1 })
			: null;
		if (value?.kind === 'text') selection.select(Object.freeze({ ...value, pending }));
		for (const id of plan.effect.moves) {
			const b = idToBlock.get(id);
			if (b) reveal(b);
		}
		return result;
	};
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
		if (at && !active && out!.status !== 'refused') api.caret(at);
		return out ?? PREVENTED;
	};

	const api = {
		get last() {
			return last;
		},
		get pendingLead() {
			return leading;
		},
		get command() {
			return running ? kind : null;
		},
		authoring: null as SelectionValue | null,
		writer: undefined as ((plan: Plan) => OpResult | null) | undefined,
		record: (r: CommandResult | null) => void (last = r),
		outside<T>(body: () => T): T {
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
		},
		permits,
		cut,
		scope,
		intercept(call: (plugin: InitializedPlugin) => void, onPrevent?: () => void) {
			let hit = false;
			scope(
				() => edytor.plugins.forEach(call),
				() => ((hit = true), onPrevent?.())
			);
			return hit;
		},
		run,
		each: <T, R>(k: string, parts: readonly T[], part: (item: T) => R): (R | undefined)[] =>
			run(k, () => parts.map((item) => scope(() => part(item)))) ?? [],
		dispatch,
		plan,
		operate<K extends Write>(operation: K, args: Parameters<DocumentWrites[K]>): OpResult {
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
		},
		write,
		lead<T>(l: Prepared, body: () => T): { out: T | undefined; taken: boolean } {
			if (!('writes' in l)) return { out: undefined, taken: false };
			leading = l;
			try {
				return { out: body(), taken: leading === null };
			} finally {
				leading = null;
			}
		},
		alone<T>(body: () => T): T {
			isAlone = true;
			try {
				return body();
			} finally {
				isAlone = false;
			}
		},
		caret(c: Caret | DocPosition | null | undefined, ops?: () => OpResult): OpResult | undefined {
			const block = typeof c?.block === 'string' ? edytor.idToBlock.get(c.block) : c?.block;
			return caretAt(block && { block: block.id, offset: Math.max(0, c!.offset) }, ops);
		},
		caretIn: (text: Text | null | undefined, offset: number, ops?: () => OpResult) =>
			caretAt(text && pointOf(text, Math.max(0, Math.min(offset, text.length))), ops),
		request,
		drain() {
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
						if (work) (edytor.transact(work), request(id, normalize));
					} finally {
						active = false;
					}
				}
			} finally {
				queue = [];
				current = null;
				draining = false;
			}
		}
	};
	return api;
};
export type Dispatcher = ReturnType<typeof createDispatcher>;
