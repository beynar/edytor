import { mount, unmount, type Snippet } from 'svelte';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { Plugin } from '$lib/plugins.js';
import { branded } from '../brand.js';
import {
	Suggestions,
	type AnySuggestion,
	type SuggestionRange
} from '$lib/session/suggestions.svelte.js';
import SuggestionPreview from '$lib/components/Suggestion.svelte';
import Ranges from '$lib/components/Ranges.svelte';

export type SuggestionBarPayload = {
	suggestion: AnySuggestion;
	accept: () => void;
	discard: () => void;
	reject: () => void;
	retry: (() => void) | undefined;
	readonly: boolean;
	canDecide: boolean;
	author: { id: string; name?: string; color?: string } | undefined;
	mac: boolean;
};

export type SuggestionBarOptions = {
	bar: Snippet<[SuggestionBarPayload]>;
};

const replacedRanges = (edytor: Edytor) => () => {
	void edytor.suggestions.revision;
	return edytor.suggestions.list.flatMap(({ at, shared }) => {
		if (shared || !('replace' in at) || Array.isArray(at.replace)) return [];
		const { anchor, focus } = at.replace as SuggestionRange;
		const [start, end] = [anchor, focus].map(edytor.selection.resolveTextAnchor);
		return start && end ? [{ start, end }] : [];
	});
};

const mounted = new WeakSet<Edytor>();

/** @internal Install `Suggestions` on `edytor` once (idempotent). */
export const installSuggestions = (edytor: Edytor) => {
	if (!(edytor.suggestions instanceof Suggestions)) {
		const s = new Suggestions(edytor);
		s.previewComponent = SuggestionPreview;
		edytor.suggestions = s;
	}
	return () => {
		if (mounted.has(edytor)) return;
		mounted.add(edytor);
		const ranges = mount(Ranges, {
			target: edytor.overlay.layer!,
			props: { edytor, name: 'suggestion-range', z: 19, ranges: replacedRanges(edytor) }
		});
		return () => {
			mounted.delete(edytor);
			void unmount(ranges);
		};
	};
};

const endAtCaret = (edytor: Edytor) => {
	const { startText } = edytor.selection.textRange();
	const { isCollapsed } = edytor.selection.projection;
	const startBlock = startText?.parent;
	if (!startBlock || !isCollapsed || startBlock.definition.continues || startBlock.list) return;
	return edytor.suggestions.at(startBlock.id).end.at(-1);
};

/**
 * View-local suggestions (`edytor.suggestions`, Notion AI's): installs the
 * suggestions state, preview rendering, replaced-range overlay and keys
 * (Mod+Enter accepts, Escape discards, Tab accepts an `end` suggestion).
 */
export const createSuggestionsPlugin = (): Plugin =>
	branded('suggestions', (edytor) => ({
		onEdytorAttached: installSuggestions(edytor),
		hotkeys: {
			'mod+enter': ({ prevent }) => {
				const latest = edytor.suggestions.latest;
				if (latest) prevent(() => latest.accept());
			},
			escape: ({ prevent }) => {
				const latest = edytor.suggestions.latest;
				if (latest) prevent(() => latest.discard());
			},
			tab: ({ prevent }) => {
				const suggestion = endAtCaret(edytor);
				if (suggestion) prevent(() => suggestion.accept());
			}
		}
	}));
