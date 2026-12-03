import { DEV } from 'esm-env';
import type { Component } from 'svelte';
import type { BlockId, DocAnchor, OpResult } from '../crdt/index.js';
import type { Flow, FlowLine, FlowTarget } from '../crdt/flow.js';
import type { Prepared } from '../crdt/edytor-doc.js';
import { REFUSED } from '../crdt/doc/plan.js';
import type { SuggestedChange } from '../crdt/doc/suggest.js';
import type { Edytor } from '../edytor.svelte.js';
import { textToBlocks } from '../clipboard/textBlocks.js';
import { selectedMembers, viewOf } from '../selection/visibility.js';
import { project, textSelection } from './selection.js';
import { cloneJson, jsonBlockToSpec, type JSONBlock } from '../utils/json.js';
import { getOr, id as mint } from '../utils.js';

/** A text range, by its anchors (a text selection's). */
export type SuggestionRange = { readonly anchor: DocAnchor; readonly focus: DocAnchor };

/** Where a suggestion goes. `replace: 'selection'` resolves at creation (see {@link Suggestion.at}). */
export type SuggestionAt =
	| { readonly after: BlockId }
	| { readonly before: BlockId }
	| { readonly inside: BlockId }
	| { readonly end: BlockId }
	| { readonly replace: readonly BlockId[] | 'selection' | SuggestionRange };

/** A position as resolved: block ids, or a text range's anchors. */
export type ResolvedAt = Exclude<SuggestionAt, { replace: 'selection' }>;

/** Blocks, or a string: paragraphs split on blank lines (one text run at an `end`). */
export type SuggestionContent = string | JSONBlock[];

export type SuggestionStatus = 'streaming' | 'ready';

export type SuggestionOptions = {
	/** The suggestion's id (default: minted). Adding one with a listed id replaces it. */
	id?: string;
	/** Default `ready` with content, `streaming` without. */
	status?: SuggestionStatus;
	/** A name for the UI (an app's suggestion bar shows it). */
	label?: string;
	/** Offer "Try again": called by `retry()` once the content is emptied. */
	onRetry?: (suggestion: Suggestion) => void;
};

/** What a block position shows: before it, after it, as its last children, after its text. */
export type SuggestionsAt = {
	readonly before: readonly Suggestion[];
	readonly after: readonly Suggestion[];
	readonly inside: readonly Suggestion[];
	readonly end: readonly Suggestion[];
	/** A `replace` removes this block. */
	readonly replaced: boolean;
	/** It removes only blocks that hold nothing (an empty line): the preview shows in their place. */
	readonly inPlace: boolean;
};

/** The block's `data-edytor-suggestion-replaced` (`empty`: folded, the preview stands in its place). */
export const replacedMark = ({ replaced, inPlace }: SuggestionsAt) =>
	replaced ? (inPlace ? 'empty' : '') : null;

type Place = {
	-readonly [K in keyof SuggestionsAt]: K extends 'replaced' | 'inPlace' ? boolean : Suggestion[];
};
const place = (): Place => ({
	before: [],
	after: [],
	inside: [],
	end: [],
	replaced: false,
	inPlace: false
});
const NONE: SuggestionsAt = Object.freeze(place());
/** The block positions, in the order a position names its side. */
const SIDES = ['after', 'before', 'inside', 'end'] as const;
/** The side and block a block position names (none: a `replace`). */
const sideOf = (at: ResolvedAt) => {
	const side = SIDES.find((s) => s in at);
	return side && ([side, (at as Record<typeof side, BlockId>)[side]] as const);
};

/** A view-local suggestion: shown in this view only, until it is accepted. */
export class Suggestion {
	readonly id: string;
	/** The position, resolved: `replace: 'selection'` is the selection's blocks or text range. */
	readonly at: ResolvedAt;
	readonly label: string | undefined;
	/** View-local: a {@link SharedSuggestion} is in the document. */
	readonly shared = false as const;
	#content = $state.raw<readonly JSONBlock[]>([]);
	#status = $state<SuggestionStatus>('ready');
	#layer: Suggestions;
	/** The kind a string's paragraphs take: the anchor's parent's default child. */
	#kind: string;
	#onRetry: SuggestionOptions['onRetry'];

	constructor(
		layer: Suggestions,
		at: ResolvedAt,
		kind: string,
		options: SuggestionOptions,
		status: SuggestionStatus
	) {
		this.#layer = layer;
		this.#status = status;
		this.id = options.id ?? mint('s');
		this.at = at;
		this.#kind = kind;
		this.label = options.label;
		this.#onRetry = options.onRetry;
	}

	/** The proposed blocks (reactive). */
	get content(): readonly JSONBlock[] {
		return this.#content;
	}
	get status(): SuggestionStatus {
		return this.#status;
	}
	/** An `onRetry` was given: the UI offers "Try again". */
	get retryable(): boolean {
		return this.#onRetry !== undefined;
	}
	/** Listed: not accepted, discarded or dropped. */
	get live(): boolean {
		return this.#layer.get(this.id) === this;
	}

	/** Replace the content (call it on each streamed chunk); no-op once not live. */
	update = (content: SuggestionContent) => {
		if (!this.live) return;
		this.#content =
			typeof content !== 'string'
				? cloneJson(content)
				: 'end' in this.at
					? [{ type: this.#kind, content: [{ text: content }] }]
					: textToBlocks(content, { markdown: false, type: this.#kind });
		this.#layer.revision++;
	};

	/**
	 * Append streamed text to the last block's text (a new paragraph when
	 * there is none); away from an `end`, a blank line starts a new paragraph.
	 */
	append = (text: string) => {
		if (!this.live || !text) return;
		const blocks = [...this.#content];
		const last = blocks.pop() ?? { type: this.#kind, content: [] };
		const content = [...(last.content ?? [])];
		const tail = content.at(-1);
		const plain = tail && !('type' in tail) && !tail.marks ? tail.text : null;
		if (plain !== null) content.pop();
		const [head, ...rest] = (
			'end' in this.at
				? [(plain ?? '') + text]
				: ((plain ?? '') + text).split(/\n[ \t]*(?:\n[ \t]*)+/)
		) as [string, ...string[]];
		blocks.push({ ...last, content: [...content, { text: head }] });
		for (const part of rest) blocks.push({ type: this.#kind, content: [{ text: part }] });
		this.#content = blocks;
		this.#layer.revision++;
	};

	/** The stream ended: `status` is `ready`. */
	done = () => {
		if (this.live) this.#status = 'ready';
	};

	/** Accept it: one command, one undo step, placing it in the document (see {@link Suggestions}). */
	accept = (): OpResult => this.#layer.accept(this);

	/** Drop it (writes nothing). */
	discard = (): void => this.#layer.drop(this);

	/** Empty it, stream again, and ask the app for another answer (`onRetry`). */
	retry = () => {
		if (!this.live || !this.#onRetry) return;
		this.#content = [];
		this.#status = 'streaming';
		this.#layer.revision++;
		this.#onRetry(this);
	};
}

/**
 * A shared suggestion (`createSharedSuggestionsPlugin`): in the document,
 * so every collaborator sees it with its author and reviews it. Its
 * `accept()` and `reject()` are one command each (`acceptSuggestion`,
 * `rejectSuggestion`) of a view that may decide; `discard()` rejects it
 * (its author's withdrawal too).
 */
export interface SharedSuggestion extends Omit<Suggestion, 'shared' | 'at'> {
	readonly shared: true;
	/** Its position as this view added it; `null` for one another view made (its `changes` say where it is). */
	readonly at: ResolvedAt | null;
	/** Its author (an actor id). */
	readonly by: string | undefined;
	/** Who wrote it for its author (`'ai'`): a reviewer sees "Ada (AI)". */
	readonly via: string | undefined;
	/** Its pending changes, in document order (reactive). */
	readonly changes: readonly SuggestedChange[];
	/** This view may accept or reject it. */
	readonly canDecide: boolean;
	/** Its author is this view's actor (it may reject it). */
	readonly mine: boolean;
	/** Reject its changes: one command (`rejectSuggestion`). */
	reject(): OpResult;
}

/** A suggestion of the list: view-local, or shared (with the shared suggestions plugin). */
export type AnySuggestion = Suggestion | SharedSuggestion;

/** The view's suggestions (`edytor.suggestions`). */
export class Suggestions {
	#list = $state.raw<readonly Suggestion[]>([]);
	/** Bumped by every change of a suggestion (and of the document's): the surface's passes re-run. */
	revision = $state(0);
	/** @internal */
	/**
	 * @internal The shared suggestions plugin's part (`createSharedSuggestionsPlugin`):
	 * the list with the shared ones after this view's own.
	 */
	shared: ((mine: readonly Suggestion[]) => readonly AnySuggestion[]) | undefined;
	/** @internal The preview component mounted for suggestions (`Suggestion.svelte`). */
	previewComponent?: Component<{ suggestion: Suggestion; blockId?: string }>;
	/** @internal The `data-edytor-suggestion-replaced` mark for block `id`. */
	replacedMark = (id: BlockId) => replacedMark(this.at(id));
	/** Every suggestion, view-local and shared, oldest first (reactive). */
	get list(): readonly AnySuggestion[] {
		return this.shared?.(this.#list) ?? this.#list;
	}
	/** The newest view-local one: what the keys act on. */
	get latest(): Suggestion | undefined {
		return this.#list.at(-1);
	}
	get = (id: string): AnySuggestion | undefined => this.list.find((s) => s.id === id);

	/**
	 * Propose `content` at `at`. Throws when the position names no shown
	 * block, a block that holds no children (`inside` a void or a code line),
	 * or no selection (`replace: 'selection'` with none).
	 */
	add!: (at: SuggestionAt, content?: SuggestionContent, options?: SuggestionOptions) => Suggestion;
	/** Discard every suggestion. */
	clear!: () => void;
	/** @internal Drop `suggestion` from the list. */
	drop!: (suggestion: Suggestion) => void;
	/** After a commit: a suggestion whose block (or range) died is dropped. */
	prune!: () => void;
	/** The suggestions shown at block `id`. */
	at!: (id: BlockId) => SuggestionsAt;
	/** @internal */
	/**
	 * Sibling blocks `ids` in the flow with the suggestions shown before and
	 * after each, then those shown inside `parent` (its last children): `ids`
	 * itself while none is listed, so a children list reads one fact.
	 * @internal
	 */
	around!: (ids: readonly BlockId[], parent?: BlockId) => readonly (BlockId | Suggestion)[];
	/**
	 * The one command (`acceptSuggestion`) that writes a suggestion: refused
	 * by a readonly view or a vetoing hook (the suggestion stays); else the
	 * content goes in with fresh ids, the suggestion goes, and the caret ends
	 * the content.
	 */
	accept!: (suggestion: Suggestion) => OpResult;
	/** @internal */
	/** @internal `at` resolved: a selection read, a position checked (throws when it names nothing shown). */
	resolve!: (at: SuggestionAt) => ResolvedAt;

	/** @internal */
	constructor(readonly edytor: Edytor) {
		const rangeOf = ({ anchor, focus }: SuggestionRange) => {
			const { start, end } = project(textSelection(anchor, focus), edytor.facade);
			return start && end ? { start, end } : null;
		};
		const blocksOf = (at: ResolvedAt): BlockId[] => {
			const named = sideOf(at);
			if (named) return [named[1]];
			const { replace } = at as { replace: readonly BlockId[] | SuggestionRange };
			if (Array.isArray(replace)) return [...replace];
			const r = rangeOf(replace as SuggestionRange);
			return r ? [r.start.block, r.end.block] : [];
		};
		const alive = (at: ResolvedAt) => {
			const ids = blocksOf(at);
			return ids.length > 0 && ids.every((id) => edytor.facade.isVisibleBlock(id));
		};
		const places = $derived.by(() => {
			const map = new Map<BlockId, Place>();
			if (!this.#list.length) return map;
			void edytor.valueRevision;
			const at = (id: BlockId) => getOr(map, id, place);
			for (const s of this.#list) {
				const where = s.at;
				const named = sideOf(where);
				if (named) {
					at(named[1])[named[0]].push(s);
					if (named[0] === 'end' && s.content.length > 1) at(named[1]).after.push(s);
				} else if ('replace' in where) {
					const ids = blocksOf(where);
					if (Array.isArray(where.replace)) {
						const inPlace = ids.every((id) => edytor.idToBlock.get(id)?.isEmpty);
						for (const id of ids) Object.assign(at(id), { replaced: true, inPlace });
					}
					const last = ids.toSorted(edytor.facade.compare).at(-1);
					if (last) at(last).after.push(s);
				}
			}
			return map;
		});

		const drop = (s: Suggestion) => {
			if (!this.#list.includes(s)) return;
			this.#list = this.#list.filter((x) => x !== s);
			this.revision++;
		};
		const resolve = (at: SuggestionAt): ResolvedAt => {
			const fail = (why: string): never => {
				throw new RangeError(`[edytor] suggestions.add: ${why}`);
			};
			let resolved: ResolvedAt;
			if ('replace' in at && at.replace === 'selection') {
				const { value, projection } = edytor.selection;
				if (value.kind === 'blocks')
					resolved = { replace: selectedMembers(edytor).map((b) => b.id) };
				else if (value.kind === 'text' && !projection.isCollapsed)
					resolved = { replace: { anchor: value.anchor, focus: value.focus } };
				else {
					const block = value.kind === 'atom' ? value.blockId : projection.start?.block;
					resolved = block ? { after: block } : fail(DEV ? 'no selection to replace' : '');
				}
			} else resolved = at as ResolvedAt;
			if (!alive(resolved)) fail(DEV ? 'the position names no shown block' : '');
			if (
				'inside' in resolved &&
				!('writes' in edytor.facade.prepare.insertBlocks({ parent: resolved.inside, index: 0 }, []))
			)
				fail(DEV ? `block "${resolved.inside}" holds no children` : '');
			return resolved;
		};
		this.resolve = resolve;
		this.drop = drop;
		this.add = (at, content, options = {}) => {
			const resolved = resolve(at);
			const { facade, document } = edytor;
			const anchor = blocksOf(resolved)[0]!;
			const parent = 'inside' in resolved ? anchor : (facade.parentOf(anchor) ?? null);
			const kind = document.defaultChild(
				parent === null ? null : (facade.blockTypeOf(parent) ?? null)
			);
			const s = new Suggestion(
				this,
				resolved,
				kind,
				options,
				options.status ?? (content === undefined ? 'streaming' : 'ready')
			);
			this.#list = [...this.#list.filter((x) => x.id !== s.id), s];
			if (content !== undefined) s.update(content);
			this.revision++;
			return s;
		};
		this.clear = () => {
			this.#list = [];
			this.revision++;
		};
		this.prune = () => {
			if (!this.#list.length) return;
			const kept = this.#list.filter((s) => alive(s.at));
			if (kept.length !== this.#list.length) {
				this.#list = kept;
				this.revision++;
			}
		};
		this.at = (id) => places.get(id) ?? NONE;
		this.around = (ids, parent) => {
			if (!places.size) return ids;
			const flow: (BlockId | Suggestion)[] = [];
			for (const id of ids) {
				const p = places.get(id);
				if (p) flow.push(...p.before, id, ...p.after);
				else flow.push(id);
			}
			if (parent !== undefined) flow.push(...(places.get(parent)?.inside ?? []));
			return flow;
		};
		this.accept = (s) => {
			if (!s.live) return REFUSED;
			const { at } = s;
			const { facade, dispatcher } = edytor;
			const flow: Flow = { lines: s.content.map((b) => jsonBlockToSpec(b, true)) };
			const range =
				'replace' in at && !Array.isArray(at.replace)
					? rangeOf(at.replace as SuggestionRange)
					: null;
			const view = viewOf(edytor);
			let ids: readonly BlockId[] = [];
			const placeFlow = (target: FlowTarget) => {
				const plan = facade.prepare.insertFlow(target, flow, view);
				ids = plan.ids;
				return plan;
			};
			const targetOf = (): FlowTarget => {
				const [side, id] = sideOf(at) ?? [];
				if (side === 'end') {
					const [first, ...rest] = flow.lines;
					if (first)
						flow.lines = [
							{ id: first.id, content: first.content, children: first.children } as FlowLine,
							...rest
						];
					return { block: id!, offset: facade.displayLength(id!) };
				}
				if (!id) return { replace: (at as { replace: readonly BlockId[] }).replace };
				if (side === 'inside')
					return { slot: { parent: id, index: facade.childrenIds(id).length } };
				const { parent, index } = facade.positionOf(id) ?? { parent: null, index: 0 };
				return { slot: { parent, index: index + (side === 'after' ? 1 : 0) } };
			};
			const prepare = (): Prepared =>
				range ? facade.prepare.replaceRange(range.start, range.end, view) : placeFlow(targetOf());
			const target = blocksOf(at)[0];
			const block = (target && edytor.idToBlock.get(target)) || edytor.root!;
			const out = dispatcher.dispatch(
				'acceptSuggestion',
				{ suggestion: { id: s.id, at, content: s.content } },
				{ block },
				(_p, plan = prepare()) => {
					const write = (pl: Prepared) => {
						if (!('writes' in pl) || !pl.at) return null;
						dispatcher.write(pl);
						return pl.at;
					};
					const caret = write(plan);
					return range && caret ? write(placeFlow(caret)) : caret;
				},
				prepare
			);
			if (out === undefined || (out === null && dispatcher.last?.status === 'refused'))
				return REFUSED;
			drop(s);
			if (out) dispatcher.caret(out);
			const status = dispatcher.last?.status === 'applied' ? 'applied' : 'noop';
			return { status, ids: status === 'applied' ? ids : [] };
		};
	}
}
