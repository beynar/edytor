/**
 * `edytor/export`: a document as HTML or Markdown, and HTML or Markdown
 * as a document, by each kind's own forms (the clipboard's: `html`,
 * `plain`, `markdown`, `parse`). Svelte-free and Worker-safe: it runs in a
 * browser, in Node and in a Worker. Without `kinds` it reads the bundled
 * kinds' forms ({@link bundledForms}); in a view, pass the editor
 * (`kinds: editor`) to read its own records, your kinds included.
 */
import type { BlockSpec, JsonDoc } from '../core/types.js';
import { toFormShape } from '../crdt/v9/json.js';
import { migrateV8Json } from '../crdt/v9/migrate-json.js';
import type { JSONBlock, JSONDoc } from '$lib/utils/json.js';
import { blocksToHtml, type ExportKinds } from './helpers/serializeClipboardFragment.js';
import { blocksToMarkdown } from './markdownWriter.js';
import { linesOfHtml, type HtmlParser, type ImportKinds } from './helpers/htmlFlow.js';
import { adaptedEditorMeta, isV9Editor, kindsOf, type V9EditorKinds } from './kinds.js';
import {
	bundledMarkdown,
	bundledRead,
	bundledWrite,
	codeForms,
	columnsForms,
	equationForms,
	htmlExtras,
	imageForms,
	listSiblings,
	markdownExtras,
	mediaForms,
	mentionForms,
	pageForms,
	pageLinkForms,
	parseExtras,
	richTextForms,
	richTextMarkForms,
	tableForms,
	tocForms,
	type KindForms
} from './forms.js';
import {
	textToBlocks,
	type MarkdownComponents,
	type MarkdownOptions as BaseMarkdownOptions
} from './markdown.js';
import { mdxComponent } from './mdx.js';
import { iconOf } from './helpers/callouts.js';
import type { BlockForms } from './forms.js';

export { escapeHtml } from './helpers/serializeClipboardFragment.js';
export { kindsOf, type V9EditorKinds } from './kinds.js';
export { textToBlocks, type MarkdownComponents, type MarkdownIssue } from './markdown.js';
export { mdxComponent } from './mdx.js';
export {
	codeForms,
	columnsForms,
	equationForms,
	imageForms,
	mediaForms,
	mentionForms,
	pageForms,
	pageLinkForms,
	richTextForms,
	richTextMarkForms,
	tableForms,
	tocForms,
	type AtomForms,
	type BlockForms,
	type KindForms,
	type MarkForms,
	type MathML
} from './forms.js';
export type { ExportKinds, HtmlParser };
export type { MarkdownContext } from './markdownWriter.js';

/** Options for {@link fromMarkdown} (extends {@link textToBlocks} options with `schema`). */
export type MarkdownOptions = BaseMarkdownOptions & {
	/** Output JSON schema: `8` (`JSONDoc`, default in 9.x) or `9` (canonical v9 `JsonDoc`). */
	schema?: 8 | 9;
};

/**
 * Every bundled kind's, mark's and atom's forms, with each plugin's
 * default options: what `toHTML`, `toMarkdown` and `fromHTML` read when
 * given no `kinds` (each its own direction of them). A view's own records
 * (`kinds: editor`) carry its options (its callout icon, its embed
 * providers, its page links).
 */
export const bundledForms = /* @__PURE__ */ (() => {
	const read: Record<string, BlockForms> = bundledRead().blocks;
	const rich = { paragraph: {}, ...richTextForms(iconOf) } as Record<string, BlockForms>;
	// A rich text kind's presets' data, as its plugin lists them: HTML import finds a kind by a
	// preset's tag (an `h2`, a `blockquote`). A view's records carry their own.
	for (const type in rich)
		if (read[type]?.presets) rich[type] = { ...rich[type], presets: read[type].presets };
	const equation = equationForms();
	return {
		blocks: {
			...rich,
			...codeForms(),
			...tableForms(),
			...imageForms(),
			...mediaForms(),
			...pageForms(),
			...tocForms(),
			...equation.blocks,
			...columnsForms()
		} as Record<keyof ReturnType<typeof bundledRead>['blocks'], BlockForms>,
		marks: richTextMarkForms,
		inlineBlocks: { mention: mentionForms(), pageLink: pageLinkForms(), ...equation.inlineBlocks }
	} satisfies Required<KindForms>;
})();

/** Which forms a conversion reads. */
export type ExportOptions = {
	/**
	 * The kinds, marks and atoms to read: a v9 editor (`editor`), a v8 view
	 * (`ExportKinds`), or forms by name (`KindForms`). A section left out is
	 * the bundled one; listed, it is exactly those
	 * (`{ blocks: { ...bundledForms.blocks, mine } }` adds yours; a shorter
	 * list allows only those). Default {@link bundledForms}.
	 */
	kinds?: KindForms | ExportKinds | V9EditorKinds;
	/**
	 * MDX-lite, for `toMarkdown`: the tags to write, each the kind it stands
	 * for (`{ Endpoint: 'endpoint' }`), the map `fromMarkdown` reads. A block
	 * of a listed kind is its tag, its data the attributes (see
	 * {@link mdxComponent}); its kind's own `markdown` form is not used.
	 */
	components?: MarkdownComponents;
};

/** What {@link fromHTML} reads. */
export type ImportOptions = ExportOptions & {
	/**
	 * The HTML parser: the browser's `DOMParser` by default. On a server pass
	 * one (`import { DOMParser } from 'linkedom'`, or jsdom's
	 * `new JSDOM().window.DOMParser`). It only parses: nothing in the HTML
	 * runs or loads.
	 */
	DOMParser?: HtmlParser;
	/** Output JSON schema: `8` (`JSONDoc`, default in 9.x) or `9` (canonical v9 `JsonDoc`). */
	schema?: 8 | 9;
};

const isView = (kinds: KindForms | ExportKinds | V9EditorKinds): kinds is ExportKinds =>
	kinds.blocks instanceof Map && !isV9Editor(kinds);

/** A direction's default records (`bundledWrite`, …) as the records the conversions read. */
type Defaults = Required<KindForms>;

/**
 * `kinds` as the records a conversion reads, each with the forms of
 * `extras` (by name) it lacks: its own win. A section left out is the
 * direction's bundled one.
 */
const recordsOf = (
	kinds: KindForms | ExportKinds | V9EditorKinds | undefined,
	defaults: () => Defaults,
	extras: Defaults
) => {
	const adapted = kinds && isV9Editor(kinds) ? kindsOf(kinds) : undefined;
	const own = adapted ?? (kinds && isView(kinds) ? kinds : undefined);
	const fromV9Editor = !!own && adaptedEditorMeta(own) !== undefined;
	const forms = (kinds ?? {}) as KindForms;
	let bundled: Defaults | undefined;
	const section = <K extends keyof Defaults>(key: K) => {
		const base = fromV9Editor ? (bundled ??= defaults())[key] : undefined;
		return new Map(
			[...(own?.[key] ?? Object.entries(forms[key] ?? (bundled ??= defaults())[key]))].map(
				([name, form]) => {
					const bundledForm = base && Object.hasOwn(base, name) ? base[name] : undefined;
					const extraForm = Object.hasOwn(extras[key], name) ? extras[key][name] : undefined;
					const definedForm = Object.fromEntries(
						Object.entries(form).filter(([, value]) => value !== undefined)
					);
					const merged = {
						...bundledForm,
						...extraForm,
						...definedForm
					};
					if (
						fromV9Editor &&
						key === 'blocks' &&
						!bundledForm &&
						!extraForm &&
						name !== 'paragraph' &&
						!('parse' in merged) &&
						!('presets' in merged) &&
						(typeof (merged as BlockForms).html === 'string' ||
							typeof (merged as BlockForms).element === 'string')
					) {
						(merged as BlockForms).presets = [{}];
					}
					return [name, merged];
				}
			)
		) as Map<string, NonNullable<Defaults[K][string]>>;
	};
	return {
		blocks: section('blocks'),
		marks: section('marks'),
		inlineBlocks: section('inlineBlocks')
	};
};

const blocksOf = (doc: JsonDoc | JSONDoc | readonly (BlockSpec | JSONBlock)[]): JSONBlock[] =>
	doc ? toFormShape(doc).children : [];

/**
 * A document (or blocks) as HTML: each block by its kind's `html` form, a
 * run of list items in their list's element, text by its marks' elements.
 * Accepts both v9 `JsonDoc` (`runs`) and v8 `JSONDoc` (`content`) seamlessly.
 * Values are escaped and links through the link sanitizer; ids and empty
 * data are never written.
 *
 * ```ts
 * import { toHTML } from 'edytor/export';
 * const html = toHTML(editor.doc.toJSON());
 * ```
 */
export const toHTML = (
	doc: JsonDoc | JSONDoc | readonly (BlockSpec | JSONBlock)[],
	options: ExportOptions = {}
): string => {
	const records = recordsOf(options.kinds, bundledWrite, {
		blocks: htmlExtras(),
		marks: {},
		inlineBlocks: {}
	});
	return blocksToHtml(blocksOf(doc), records, listSiblings(records));
};

/**
 * A document (or blocks) as Markdown (CommonMark with GFM tables, task
 * lists and strikethrough): each block by its kind's `markdown` form (else
 * its `plain` form), marks by theirs, atoms by theirs (else their `plain`
 * form). Accepts both v9 `JsonDoc` (`runs`) and v8 `JSONDoc` (`content`)
 * seamlessly. A toggle is a `<details>` disclosure, a callout a `> [!NOTE]`
 * alert; `textToBlocks` reads both back.
 */
export const toMarkdown = (
	doc: JsonDoc | JSONDoc | readonly (BlockSpec | JSONBlock)[],
	options: ExportOptions = {}
): string => {
	const records = recordsOf(options.kinds, bundledMarkdown, markdownExtras());
	// Each kind `components` lists written as its tag (the first tag naming it).
	for (const [tag, type] of Object.entries(options.components ?? {}).reverse())
		records.blocks.set(type, {
			...records.blocks.get(type),
			markdown: (block: JSONBlock, content: string, children: string) =>
				mdxComponent(tag, block.data, content, children)
		});
	const md = blocksToMarkdown(blocksOf(doc), records);
	return md ? `${md}\n` : '';
};

/**
 * Markdown as a document: {@link textToBlocks}'s reading, as a `JSONDoc`
 * (default `schema: 8`) or canonical v9 `JsonDoc` (`schema: 9`).
 * With `components`, MDX-lite tags (`<Endpoint operationId="getPet" />`)
 * are blocks of the kinds they name; a tag it does not name, an
 * expression, an import or an export stays text and is told to `onUnknown`.
 *
 * ```ts
 * import { fromMarkdown } from 'edytor/export';
 * const value = fromMarkdown(source, { schema: 9 });
 * ```
 */
export const fromMarkdown: {
	(source: string, options: MarkdownOptions & { schema: 9 }): JsonDoc;
	(source: string, options?: MarkdownOptions & { schema?: 8 }): JSONDoc;
	(source: string, options?: MarkdownOptions): JSONDoc | JsonDoc;
} = ((source: string, options: MarkdownOptions = {}): JSONDoc | JsonDoc => {
	const parsed: JSONDoc = { children: textToBlocks(source, options) };
	return options.schema === 9 ? migrateV8Json(parsed).doc : parsed;
}) as {
	(source: string, options: MarkdownOptions & { schema: 9 }): JsonDoc;
	(source: string, options?: MarkdownOptions & { schema?: 8 }): JSONDoc;
	(source: string, options?: MarkdownOptions): JSONDoc | JsonDoc;
};

/** A parsed line's type resolved (its parent's default child), its empty data and children dropped. */
const settle = (
	line: JSONBlock,
	parent: string | null,
	defaultChild: (parent: string | null) => string
): JSONBlock => {
	const type = line.type ?? defaultChild(parent);
	const block: JSONBlock = { type, content: line.content ?? [] };
	if (line.data && Object.keys(line.data).length) block.data = line.data;
	if (line.children?.length)
		block.children = line.children.map((child) => settle(child, type, defaultChild));
	return block;
};

/**
 * HTML as a document, the paste's reading (`flow.html.*`): only the kinds,
 * marks and atoms of `kinds` survive (an unknown element is its text, a
 * `script` or `style` nothing), every value through its record's `parse`
 * hook (a link's href through the link sanitizer: `javascript:` drops the
 * link, an image's source through the image's), and nothing executes: the
 * parser only parses, no attribute is copied (`onerror`, `style`). Pass
 * `schema: 9` to return canonical v9 `JsonDoc` (`runs`).
 *
 * ```ts
 * import { DOMParser } from 'linkedom'; // on a server; the browser has its own
 * import { fromHTML } from 'edytor/export';
 * const value = fromHTML(html, { DOMParser, schema: 9 });
 * ```
 */
export const fromHTML: {
	(html: string, options: ImportOptions & { schema: 9 }): JsonDoc;
	(html: string, options?: ImportOptions & { schema?: 8 }): JSONDoc;
	(html: string, options?: ImportOptions): JSONDoc | JsonDoc;
} = ((html: string, options: ImportOptions = {}): JSONDoc | JsonDoc => {
	const records = recordsOf(options.kinds, bundledRead, {
		blocks: parseExtras(),
		marks: {},
		inlineBlocks: {}
	});
	const own = (options.kinds as { document?: ImportKinds['document'] } | undefined)?.document;
	const rootDefault =
		(options.kinds && isV9Editor(options.kinds)
			? options.kinds.defaultBlockType
			: options.kinds && isView(options.kinds)
				? adaptedEditorMeta(options.kinds)?.defaultBlockType
				: undefined) || 'paragraph';
	const defaultChild =
		own?.defaultChild.bind(own) ??
		((parent: string | null) =>
			(parent !== null && records.blocks.get(parent)?.defaultChild) || rootDefault);
	const parser = options.DOMParser ?? globalThis.DOMParser;
	if (!parser)
		throw new Error(
			"fromHTML: no DOMParser here; pass one (`import { DOMParser } from 'linkedom'`)."
		);
	// A fragment as a document's body: a server parser (linkedom) reads only whole documents.
	const whole = /<(?:html|body)[\s>]/i.test(html)
		? html
		: `<!doctype html><html><head></head><body>${html}</body></html>`;
	const lines = linesOfHtml({ ...records, document: { defaultChild } }, whole, parser) ?? [];
	const parsed: JSONDoc = { children: lines.map((line) => settle(line, null, defaultChild)) };
	return options.schema === 9 ? migrateV8Json(parsed).doc : parsed;
}) as {
	(html: string, options: ImportOptions & { schema: 9 }): JsonDoc;
	(html: string, options?: ImportOptions & { schema?: 8 }): JSONDoc;
	(html: string, options?: ImportOptions): JSONDoc | JsonDoc;
};
