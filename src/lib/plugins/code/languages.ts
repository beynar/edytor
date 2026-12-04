/**
 * Code block languages: the languages a code block's header
 * offers, stored in its `data.language`, and their TanStack Highlight
 * grammars, loaded the first time a line of that language renders. JSX
 * (JavaScript, the default) ships with the plugin; every other grammar is
 * its own chunk.
 */
import {
	createHighlighter,
	type Highlighter,
	type LanguageDefinition
} from '@tanstack/highlight/core';
import { jsx } from '@tanstack/highlight/languages/jsx';
import { SvelteMap } from 'svelte/reactivity';
import type { JSONText } from '$lib/utils/json.js';
import type { Snippet } from 'svelte';
import type { CodeHeader } from './header.svelte.js';
import type { LanguageMenu } from './languageMenu.svelte.js';

/** A language a code block may be in. */
export type CodeLanguage = {
	/** Stored in the code block's `data.language`. */
	id: string;
	/** Shown in the header and its picker. */
	label: string;
	/**
	 * The name of the grammar its lines are tokenized with; absent, its lines
	 * are plain text (no tokens).
	 */
	grammar?: string;
	/**
	 * Loads the grammar, then the grammars it embeds (HTML's styles and
	 * scripts). Called once, the first time a line of the language renders.
	 */
	load?: () => Promise<readonly LanguageDefinition[]>;
};

/** The grammars more than one language loads. */
const css = () => import('@tanstack/highlight/languages/css');
const ts = () => import('@tanstack/highlight/languages/ts');
const html = () => import('@tanstack/highlight/languages/html');
const scripts = () =>
	Promise.all([css(), import('@tanstack/highlight/languages/js'), ts()]).then(
		([{ css }, { js }, { ts }]) => [css, js, ts]
	);

/**
 * A listed language: its lines are tokenized with `grammar` (its id unless
 * named), the definition the module `load` imports exports by that name; a
 * markup grammar (`embeds`) also loads the style and script grammars it embeds.
 */
const language = (
	id: string,
	load: () => Promise<object>,
	label?: string | 1,
	grammar = id,
	embeds = false
): CodeLanguage => ({
	id,
	label: label === 1 ? id.toUpperCase() : (label ?? id[0]!.toUpperCase() + id.slice(1)),
	grammar,
	load: () =>
		Promise.all([load(), embeds ? scripts() : []]).then(([module, embedded]) => [
			(module as Record<string, LanguageDefinition>)[grammar]!,
			...embedded
		])
});

/** The default languages, after Notion's list, sorted by label (Plain text first). */
export const CODE_LANGUAGES: readonly CodeLanguage[] = [
	{ id: 'plaintext', label: 'Plain text' },
	language('bash', () => import('@tanstack/highlight/languages/shell'), undefined, 'shell'),
	language('cpp', () => import('@tanstack/highlight/languages/cpp'), 'C++'),
	language('css', css, 1),
	language('diff', () => import('@tanstack/highlight/languages/diff')),
	language(
		'docker',
		() => import('@tanstack/highlight/languages/dockerfile'),
		undefined,
		'dockerfile'
	),
	language('go', () => import('@tanstack/highlight/languages/go')),
	language('html', html, 1, undefined, true),
	{ id: 'javascript', label: 'JavaScript', grammar: 'jsx', load: async () => [jsx] },
	language('json', () => import('@tanstack/highlight/languages/json'), 1),
	language('markdown', () => import('@tanstack/highlight/languages/markdown')),
	language('mermaid', () => import('@tanstack/highlight/languages/mermaid')),
	language('php', () => import('@tanstack/highlight/languages/php'), 1),
	language('python', () => import('@tanstack/highlight/languages/python')),
	language('sql', () => import('@tanstack/highlight/languages/sql'), 1),
	language(
		'svelte',
		() => import('@tanstack/highlight/languages/svelte'),
		undefined,
		undefined,
		true
	),
	language('toml', () => import('@tanstack/highlight/languages/toml'), 1),
	language('typescript', ts, 'TypeScript', 'ts'),
	language('vue', () => import('@tanstack/highlight/languages/vue'), undefined, undefined, true),
	language('xml', html, 1, 'html'),
	language('yaml', () => import('@tanstack/highlight/languages/yaml'), 1)
];

/**
 * The grammars loaded so far, by name, shared by every editor (a grammar is
 * pure). A line reading one tracks it: when a grammar lands, the lines that
 * rendered without it render again, highlighted.
 */
const grammars = new SvelteMap<string, LanguageDefinition>([[jsx.name, jsx]]);
let highlighter: Highlighter = createHighlighter({ languages: [jsx] });
const tokenCache = new Map<string, JSONText[]>();
/** One load per grammar name; a failed load is forgotten, so the next render tries again. */
const loading = new Map<string, Promise<void>>();

/** Load `language`'s grammar (and those it embeds); resolves once its lines highlight. */
export const loadCodeLanguage = (language: CodeLanguage): Promise<void> => {
	const { grammar, load } = language;
	if (!grammar || !load || grammars.has(grammar)) return Promise.resolve();
	let pending = loading.get(grammar);
	if (!pending) {
		pending = load().then(
			(definitions) => {
				const all = new Map(grammars);
				for (const definition of definitions) all.set(definition.name, definition);
				highlighter = createHighlighter({ languages: [...all.values()] });
				tokenCache.clear();
				for (const definition of definitions) grammars.set(definition.name, definition);
			},
			() => void loading.delete(grammar)
		);
		loading.set(grammar, pending);
	}
	return pending;
};

/**
 * `code` as `language`'s tokens: a `codeToken` mark per token (its class),
 * plain text between. Before the grammar is loaded, plain text, and the load
 * starts; a language without a grammar is always plain text.
 */
export const tokenizeCode = (code: string, language: CodeLanguage | undefined): JSONText[] => {
	const grammar = language?.grammar;
	if (!grammar || !grammars.has(grammar)) {
		if (language) void loadCodeLanguage(language);
		return [{ text: code }];
	}
	const key = `${grammar}\0${code}`;
	let out = tokenCache.get(key);
	if (!out) {
		if (tokenCache.size > 2000) tokenCache.clear();
		out = highlighter
			.tokenize(code, { lang: grammar })
			.tokens.map(
				({ className, value }): JSONText =>
					className ? { text: value, marks: { codeToken: className } } : { text: value }
			);
		tokenCache.set(key, out);
	}
	return out;
};

export type CodePluginOptions = {
	/** The languages a code block may be in, in the header's order, with their names. Default `CODE_LANGUAGES`. */
	languages?: readonly CodeLanguage[];
	/** The language of a code block whose `data.language` is unset. Default `'javascript'`. */
	defaultLanguage?: string;
	/**
	 * A code block's header (the language's button and Copy) and its words: it renders
	 * above the code, in the block's non-editable part (without it, no
	 * header). Put `{@attach header.button}` on the element that opens the
	 * language list.
	 */
	header?: Snippet<[CodeHeader]>;
	/**
	 * The language list: it renders under the header's button while
	 * `menu.open` is set (without it, nothing shows). Put `{@attach menu.keys}` on its search field,
	 * `{@attach menu.popup}` on the list, and `{@attach item.option}` on each
	 * row of `menu.items` (its highlight from `item.selected`). The first code
	 * plugin listed in a view owns its list.
	 */
	menu?: Snippet<[LanguageMenu]>;
};

export type CodeSettings = {
	languages: readonly CodeLanguage[];
	defaultLanguage: string;
	/** The app's header markup, if any. */
	header?: Snippet<[CodeHeader]>;
	/** The app's language list markup, if any. */
	menu?: Snippet<[LanguageMenu]>;
};

export const DEFAULT_CODE_SETTINGS: CodeSettings = {
	languages: CODE_LANGUAGES,
	defaultLanguage: 'javascript'
};

/** A code block's language id: its `data.language`, else the default. */
export const languageOf = (
	data: { language?: unknown } | undefined,
	{ defaultLanguage }: CodeSettings
) => (typeof data?.language === 'string' && data.language ? data.language : defaultLanguage);
