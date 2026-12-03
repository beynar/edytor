import { DEV } from 'esm-env';
import { mount, unmount } from 'svelte';
import type { ChangePayload, Plugin } from '$lib/plugins.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { NOOP, REFUSED } from '$lib/crdt/doc/plan.js';
import type { DocSuggest, SuggestedChange } from '$lib/crdt/doc/suggest.js';
import type { BlockId } from '$lib/crdt/index.js';
import type { OpResult, Plan, Prepared } from '$lib/crdt/edytor-doc.js';
import type { DocPosition } from '$lib/crdt/rangeDelete.js';
import type { BlockSpec, Destination, InlineSpec } from '$lib/crdt/placement/model.js';
import { labelsOf, suggestionsEnglish } from '$lib/labels.js';
import { jsonBlockToSpec, jsonEquals, type JSONBlock, type JSONText } from '$lib/utils/json.js';
import { project, textSelection } from '$lib/session/selection.js';
import { installSuggestions } from './suggestionsPlugin.js';
import Ranges, { type MarkedRange } from '$lib/components/Ranges.svelte';
import {
	createSuggestion,
	type Suggestion,
	type AnySuggestion,
	type ResolvedAt,
	type SharedSuggestion,
	type SuggestionAt,
	type SuggestionContent,
	type SuggestionOptions,
	type SuggestionRange,
	type SuggestionStatus,
	type Suggestions
} from '$lib/session/suggestions.svelte.js';

export type SharedSuggestionOptions = SuggestionOptions & {
	via?: string;
};

const MARKS: Record<string, string> = { block: 'inserted', remove: 'removed' };

const sameMeta = (a: JSONBlock, b: JSONBlock) =>
	a.type === b.type && jsonEquals(a.data ?? {}, b.data ?? {});

const sameList = (a?: readonly JSONBlock[], b?: readonly JSONBlock[]): boolean => {
	const x = a ?? [];
	const y = b ?? [];
	return x.length === y.length && x.every((v, i) => same(v, y[i]!));
};

const same = (a: JSONBlock, b: JSONBlock): boolean =>
	sameMeta(a, b) &&
	jsonEquals(a.content ?? [], b.content ?? []) &&
	sameList(a.children, b.children);

const withIds = (block: JSONBlock, spec: BlockSpec): JSONBlock => ({
	...block,
	id: spec.id,
	...(block.children
		? { children: block.children.map((c, i) => withIds(c, spec.children![i]!)) }
		: {})
});

const grown = (prev: JSONBlock, next: JSONBlock) => {
	const [a, b] = [prev.content ?? [], next.content ?? []];
	if (!sameMeta(prev, next) || !sameList(prev.children, next.children) || b.length < a.length)
		return null;
	const last = a.at(-1) as JSONText | undefined;
	const tail = b[a.length - 1] as JSONText | undefined;
	const head = a.length - (last && 'text' in last && tail && 'text' in tail ? 1 : 0);
	if (a.slice(0, head).some((run, i) => !jsonEquals(run, b[i]))) return null;
	if (
		head < a.length &&
		(!jsonEquals(last!.marks ?? {}, tail!.marks ?? {}) || !tail!.text.startsWith(last!.text))
	)
		return null;
	const rest = b.slice(a.length);
	return head < a.length && tail!.text.length > last!.text.length
		? [{ ...tail!, text: tail!.text.slice(last!.text.length) }, ...rest]
		: rest;
};

const blocksOf = (edytor: Edytor, at: ResolvedAt): BlockId[] => {
	if (!('replace' in at)) return [Object.values(at)[0] as BlockId];
	const { replace } = at;
	if (Array.isArray(replace)) return [...replace];
	const { anchor, focus } = replace as SuggestionRange;
	const { start, end } = project(textSelection(anchor, focus), edytor.facade);
	return start && end ? [start.block, end.block] : [];
};

const controllers = new WeakMap<Edytor, SharedSuggestionsController>();

export const sharedSuggestionsController = (
	edytor: Edytor
): SharedSuggestionsController | undefined => controllers.get(edytor);

type SharedInst = Suggestion & { written: JSONBlock[] };

const createSharedSuggestionsController = (edytor: Edytor) => {
	let suggesting = $state(false);
	let writer = 0;
	let open: string | null = null;
	let decider = 0;
	let last: BlockId | null = null;
	let deciding = false;
	let mine = $state.raw<readonly SharedInst[]>([]);
	const others = new Map<string, SharedSuggestion>();

	const part = (): DocSuggest => edytor.facade.part.suggestions!();
	const isSuggesting = () => {
		void edytor.suggestions.revision;
		return suggesting || edytor.document.access === 'suggest';
	};
	const changes = (): readonly SuggestedChange[] => {
		void [edytor.suggestions.revision, edytor.valueRevision];
		return edytor.root ? part().changes() : [];
	};
	const decides = () => edytor.dispatcher.permits() && edytor.document.access === 'write';
	const refused = () =>
		edytor.announcer.say(labelsOf(edytor, 'suggestions', suggestionsEnglish).notSuggested);

	const drop = (s: object) => {
		mine = mine.filter((x) => x !== s);
		edytor.suggestions.revision++;
	};

	const decide = (cs: readonly SuggestedChange[], accept: boolean): OpResult => {
		const p = part();
		const op = accept ? 'acceptSuggestion' : 'rejectSuggestion';
		if (!cs.length) return NOOP;
		const author =
			!decides() &&
			!accept &&
			cs.every((c) => (edytor.suggestions.get(c.suggestion) as SharedSuggestion)?.mine) &&
			(decider ||= p.writer());
		if (!decides() && !author)
			return (void edytor.dispatcher.record({ operation: op, status: 'refused' }), REFUSED);
		const block = edytor.idToBlock.get(cs[0]!.block) ?? edytor.root!;
		edytor.undoManager?.stopCapturing();
		edytor.dispatcher.dispatch(op, { changes: cs }, { block }, () => {
			deciding = true;
			try {
				p.run(
					p.decide(cs, accept),
					(name, args) =>
						(edytor as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args),
					author || undefined
				);
			} finally {
				deciding = false;
			}
		});
		edytor.undoManager?.stopCapturing();
		return edytor.dispatcher.last?.status === 'applied' ? { status: 'applied', ids: [] } : NOOP;
	};

	const slotOf = (at: ResolvedAt) => {
		const { facade } = edytor;
		if ('inside' in at) return { parent: at.inside, index: facade.childrenIds(at.inside).length };
		const before = 'before' in at;
		const ids = blocksOf(edytor, at);
		const pos = facade.positionOf((before ? ids[0] : ids.toSorted(facade.compare).at(-1))!);
		return pos && { parent: pos.parent, index: pos.index + (before ? 0 : 1) };
	};

	const sync = (
		put: (plan: Prepared) => void,
		prev: JSONBlock[],
		next: readonly JSONBlock[],
		start: () => Destination | null
	) => {
		const { facade } = edytor;
		const { prepare } = facade;
		let p = 0;
		while (p < prev.length && p < next.length && same(prev[p]!, next[p]!)) p++;
		if (p === prev.length - 1 && p < next.length) {
			const [old, now] = [prev[p]!, next[p]!];
			const block = old.id!;
			const children =
				now.children?.length &&
				sameMeta(old, now) &&
				jsonEquals(old.content ?? [], now.content ?? [])
					? [...(old.children ?? [])]
					: null;
			const runs = children ? null : grown(old, now);
			if (runs)
				for (const run of runs) {
					const offset = facade.displayLength(block);
					put(
						'text' in run
							? prepare.insertText(block, offset, run.text, run.marks ?? {})
							: prepare.insertInline(block, offset, run as InlineSpec)
					);
				}
			else if (children)
				sync(put, children, now.children ?? [], () => ({ parent: block, index: 0 }));
			if (runs || children) {
				const kept = children ?? old.children;
				prev[p++] = { ...now, id: block, ...(kept ? { children: kept } : {}) };
			}
		}
		for (const { id } of prev.splice(p)) put(prepare.deleteBlock(id!, { keepChildren: false }));
		const specs = next.slice(p).map((b) => jsonBlockToSpec(b, true));
		const dest = p ? facade.positionOf(prev[p - 1]!.id!) : start();
		if (specs.length && dest) {
			put(prepare.insertBlocks({ parent: dest.parent, index: dest.index + (p ? 1 : 0) }, specs));
			prev.push(...specs.map((spec, i) => withIds(next[p + i]!, spec)));
		}
	};

	const write = (s: SharedInst, via: string | undefined) => {
		const { facade, dispatcher } = edytor;
		const { id, at, content: next } = s;
		if (!at || !dispatcher.permits()) return;
		const { prepare } = facade;
		const p = part();
		const put = (plan: Prepared) => void p.apply(id, plan);
		dispatcher.outside(() => {
			if (!p.records().some((r) => r.id === id)) {
				p.open({ id, via, label: s.label });
				if ('replace' in at) {
					const { replace } = at;
					if (Array.isArray(replace)) put(prepare.deleteBlocks(replace));
					else {
						const { anchor, focus } = replace as SuggestionRange;
						const { start, end } = project(textSelection(anchor, focus), facade);
						if (start && end) put(prepare.replaceRange(start, end));
					}
				}
			}
			sync(put, s.written, next, () => slotOf(at));
		});
	};

	const makeShared = (
		layer: Suggestions,
		at: ResolvedAt | null,
		kind: string,
		options: SharedSuggestionOptions,
		status: SuggestionStatus
	): SharedInst => {
		const s = createSuggestion(layer, at as ResolvedAt, kind, options, status) as SharedInst;
		s.written = [];
		const fallbackVia = options.via ?? 'ai';
		const record = () => {
			void edytor.suggestions.revision;
			return part()
				.records()
				.find((r) => r.id === s.id);
		};
		const ownChanges = () => changes().filter((c) => c.suggestion === s.id);
		const { update, append } = s;
		Object.defineProperties(s, {
			shared: { value: true },
			by: { get: () => record()?.by },
			via: {
				get: () => {
					const r = record();
					return r ? r.via : fallbackVia;
				}
			},
			changes: { get: ownChanges },
			canDecide: { get: decides },
			mine: { get: () => record()?.by === edytor.document.actor.id }
		});
		s.update = (content) => {
			if (!at || !s.live) return;
			update(content);
			write(s, (s as unknown as SharedSuggestion).via);
		};
		s.append = (text) => {
			if (!at || !s.live) return;
			append(text);
			write(s, (s as unknown as SharedSuggestion).via);
		};
		s.accept = () => decide(ownChanges(), true);
		const reject = () => decide(ownChanges(), false);
		(s as unknown as { reject: () => OpResult }).reject = reject;
		s.discard = () => {
			drop(s);
			reject();
		};
		return s;
	};

	const colorOf = (id: string): string | undefined =>
		edytor.document.attribution.actors.get(
			part()
				.records()
				.find((r) => r.id === id)?.by as string
		)?.color;

	const marked = (id: string): string | undefined => {
		void [edytor.suggestions.revision, edytor.valueRevision];
		const kind = part()
			.at(id)
			.find((c) => c.kind !== 'insert' && c.kind !== 'delete')?.kind;
		return kind && (MARKS[kind] ?? kind);
	};

	return {
		edytor,
		get part() {
			return part();
		},
		get suggesting() {
			return isSuggesting();
		},
		set suggesting(on: boolean) {
			edytor.undoManager?.stopCapturing();
			open = null;
			suggesting = on;
		},
		changes,
		add: (
			at: SuggestionAt,
			content?: SuggestionContent,
			options: SharedSuggestionOptions = {}
		): AnySuggestion => {
			const { suggestions, facade, document } = edytor;
			const resolved = suggestions.resolve(at);
			if ('end' in resolved) return suggestions.add(at, content, options);
			const anchor = blocksOf(edytor, resolved)[0]!;
			const parent = 'inside' in resolved ? anchor : (facade.parentOf(anchor) ?? null);
			const kind = document.defaultChild(
				parent === null ? null : (facade.blockTypeOf(parent) ?? null)
			);
			const status = options.status ?? (content === undefined ? 'streaming' : 'ready');
			const suggestion = makeShared(suggestions, resolved, kind, options, status);
			const earlier = mine.find((s) => s.id === suggestion.id);
			if (earlier) suggestion.written = earlier.written;
			mine = [...mine.filter((s) => s !== earlier), suggestion];
			if (content !== undefined) suggestion.update(content);
			suggestions.revision++;
			return suggestion as unknown as SharedSuggestion;
		},
		drop,
		list: (local: readonly Suggestion[]): readonly AnySuggestion[] => {
			const shared = new Set(changes().map((c) => c.suggestion));
			const own = mine.filter(
				(s) =>
					s.status === 'streaming' ||
					shared.has(s.id) ||
					!(s.written.length || (s.at && 'replace' in s.at))
			) as unknown as SharedSuggestion[];
			for (const s of own) shared.delete(s.id);
			const ext = [...shared].map(
				(id) =>
					others.get(id) ??
					others
						.set(
							id,
							makeShared(
								edytor.suggestions,
								null,
								'',
								{ id },
								'ready'
							) as unknown as SharedSuggestion
						)
						.get(id)!
			);
			return [...local, ...own, ...ext];
		},
		decides,
		written: (plan: Plan): OpResult | null => {
			if (!isSuggesting() || deciding) return null;
			const { facade } = edytor;
			const p = part();
			const block = plan.effect.textRanges[0]?.block ?? plan.ids[0] ?? null;
			const near =
				block === last || (!!last && [facade.next(last), facade.previous(last)].includes(block));
			const out = p.apply(near ? open : null, plan, (writer ||= p.writer()));
			if (out.result.status === 'refused') refused();
			open = out.id ?? open;
			if (out.result.status === 'applied') last = block;
			if (out.at) (plan as { at?: DocPosition }).at = out.at;
			return out.result;
		},
		moves: ({ operation, prevent }: ChangePayload) => {
			if (operation !== 'moveBlocks' || !isSuggesting() || deciding) return;
			refused();
			prevent();
		},
		decide,
		acceptAll: () => decide(changes(), true),
		rejectAll: () => decide(changes(), false),
		marked,
		colorOf,
		attach: () => {
			const bump = () => edytor.suggestions.revision++;
			const offs = [part().onChange(bump), edytor.document.onReady(bump)];
			const runs = mount(Ranges, {
				target: edytor.overlay.layer!,
				props: {
					edytor,
					name: 'suggestion-runs',
					z: 19,
					ranges: (): MarkedRange[] =>
						changes().flatMap((c) => {
							const block = edytor.idToBlock.get(c.block);
							const [start, end] = [
								block?.textAtOffset(c.offset),
								block?.textAtOffset(c.offset + c.length)
							];
							return c.length && start && end && (c.kind === 'insert' || c.kind === 'delete')
								? [
										{
											start,
											end,
											attr: `suggestion-${c.kind === 'insert' ? 'inserted' : 'deleted'}`,
											color: colorOf(c.suggestion)
										}
									]
								: [];
						})
				}
			});
			return () => {
				for (const off of offs) off();
				void unmount(runs);
			};
		},
		mark: (node: HTMLElement, id: BlockId) =>
			$effect.root(() => {
				$effect(() => {
					const kind = marked(id);
					if (kind) node.setAttribute('data-edytor-suggested', kind);
					else node.removeAttribute('data-edytor-suggested');
				});
			})
	};
};

export type SharedSuggestionsController = ReturnType<typeof createSharedSuggestionsController>;

export const createSharedSuggestionsPlugin = (): Plugin => (edytor) => {
	if (!(edytor.facade as { part?: unknown }).part) {
		if (DEV)
			console.warn(
				'createSharedSuggestionsPlugin() requires a collaborative CRDT document: pass document={createDocument()} or render <CollaborativeEdytor>.'
			);
		return {};
	}
	const mountRanges = installSuggestions(edytor);
	const shared = createSharedSuggestionsController(edytor);
	controllers.set(edytor, shared);
	void shared.part;
	edytor.suggestions.shared = shared.list;
	edytor.dispatcher.writer = shared.written;
	const canMove = edytor.canMove;
	edytor.canMove = (request) => !shared.suggesting && canMove(request);
	return {
		onBeforeOperation: shared.moves,
		onEdytorAttached: () => {
			const offRanges = mountRanges();
			const offRuns = shared.attach();
			return () => {
				offRanges?.();
				offRuns();
			};
		},
		onBlockAttached: ({ block, node }) => shared.mark(node, block.id)
	};
};
