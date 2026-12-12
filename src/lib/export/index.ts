/**
 * `edytor/export`: a document as HTML or Markdown, and HTML or Markdown
 * as a document, by each kind's own forms (the clipboard's: `html`,
 * `plain`, `markdown`, `parse`). Svelte-free and Worker-safe: it runs in a
 * browser, in Node and in a Worker. Without `kinds` it reads the bundled
 * kinds' forms ({@link bundledForms}); in a view, pass the editor
 * (`kinds: editor`) to read its own records, your kinds included.
 */
import { toFormShape, type BlockSpec, type JsonDoc } from '../crdt/v9/json.js';
import { migrateV8Json } from '../crdt/v9/migrate-json.js';
import type { JSONBlock, JSONDoc } from '$lib/utils/json.js';
import { spanNum } from '$lib/utils/tableSpan.js';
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
import { textToBlocks, type MarkdownComponents, type MarkdownOptions } from './markdown.js';
import { mdxComponent } from './mdx.js';
import { iconOf } from './helpers/callouts.js';
import type { BlockForms } from './forms.js';

export { escapeHtml } from './helpers/serializeClipboardFragment.js';
export { kindsOf, type V9EditorKinds } from './kinds.js';
export {
	textToBlocks,
	type MarkdownComponents,
	type MarkdownIssue,
	type MarkdownOptions
} from './markdown.js';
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
 * Markdown as a canonical v9 `JsonDoc` (`runs`): {@link textToBlocks}'s
 * reading migrated to canonical v9 schema.
 * With `components`, MDX-lite tags (`<Endpoint operationId="getPet" />`)
 * are blocks of the kinds they name; a tag it does not name, an
 * expression, an import or an export stays text and is told to `onUnknown`.
 *
 * ```ts
 * import { fromMarkdown } from 'edytor/export';
 * const value = fromMarkdown(source);
 * ```
 */
export const fromMarkdown = (source: string, options: MarkdownOptions = {}): JsonDoc => {
	const parsed: JSONDoc = { children: textToBlocks(source, options) };
	return migrateV8Json(parsed).doc;
};

const expandTableSpans = (block: JSONBlock, budget: { left: number }): JSONBlock => {
	const rows = block.children;
	if (!rows?.length) return block;
	const litCount = rows.reduce((s, r) => s + (r.children?.length ?? 0), 0);
	const hasAnySpan = rows.some((r) =>
		(r.children ?? []).some((c) => spanNum(c.data?.colspan) > 1 || spanNum(c.data?.rowspan) > 1)
	);
	if (!hasAnySpan) return block;
	budget.left += litCount;
	const R = rows.length,
		rawMax = Math.max(0, ...rows.map((r) => r.children?.length ?? 0)),
		cap = Math.floor(budget.left / R),
		maxC = cap >= 2 ? Math.min(1000, cap) : 0;
	const stripTable = (): JSONBlock => {
		const nextData = block.data ? { ...block.data } : undefined;
		if (nextData) delete nextData.columns;
		return {
			...block,
			...(nextData && Object.keys(nextData).length ? { data: nextData } : { data: undefined }),
			children: rows.map((r) => ({
				...r,
				children: (r.children ?? []).map((c) => {
					if (!c.data) return c;
					const d = { ...c.data };
					delete d.colspan;
					delete d.rowspan;
					delete d.column;
					return { ...c, data: Object.keys(d).length ? d : undefined };
				})
			}))
		};
	};
	if (maxC < 2 || R * rawMax > budget.left) {
		budget.left -= litCount;
		return stripTable();
	}
	const grid: ([JSONBlock, number, number] | null)[][] = Array.from({ length: R }, () => []);
	let cols = 0;
	rows.forEach((r, ri) => {
		const row = grid[ri]!,
			cells = r.children ?? [];
		let ci = 0;
		cells.forEach((c, k) => {
			while (row[ci] !== undefined) ci++;
			const rawRs = ci < maxC ? Math.min(spanNum(c.data?.rowspan), R - ri) : 1,
				rest = Math.max(cells.length - 1 - k, rawRs > 1 ? rawMax - ci : 0),
				lim = maxC - ci - rest,
				cs = lim >= 2 ? Math.min(spanNum(c.data?.colspan), lim) : 1,
				rs = lim >= 1 ? rawRs : 1;
			for (let dr = 0; dr < rs; dr++)
				for (let dc = 0; dc < cs; dc++) grid[ri + dr]![ci + dc] = dr || dc ? null : [c, cs, rs];
			ci += cs;
		});
		if (row.length > cols) cols = row.length;
	});
	const padRow = R * cols <= budget.left;
	if (!padRow) {
		budget.left -= litCount;
		return stripTable();
	}
	budget.left = Math.max(0, budget.left - R * cols);
	const colDefs = Array.from({ length: Math.max(1, cols) }, (_, i) => ({ id: `c${i + 1}` }));
	const outRows: JSONBlock[] = grid.map((row) => ({
		type: 'tableRow',
		content: [],
		children: colDefs.map((col, ci): JSONBlock => {
			const entry = row[ci];
			if (!entry) return { type: 'tableCell', data: { column: col.id }, content: [] };
			const [src, cs, rs] = entry;
			const nextData: Record<string, import('$lib/utils/json.js').SerializableContent> = {
				...src.data,
				column: col.id
			};
			if (cs > 1) nextData.colspan = cs;
			else delete nextData.colspan;
			if (rs > 1) nextData.rowspan = rs;
			else delete nextData.rowspan;
			return { ...src, data: nextData };
		})
	}));
	return {
		...block,
		data: { ...block.data, columns: colDefs },
		children: outRows
	};
};

/** A parsed line's type resolved (its parent's default child), its empty data and children dropped. */
const settle = (
	line: JSONBlock,
	parent: string | null,
	defaultChild: (parent: string | null) => string,
	budget: { left: number }
): JSONBlock => {
	const type = line.type ?? defaultChild(parent);
	const block: JSONBlock = { type, content: line.content ?? [] };
	if (line.data && Object.keys(line.data).length) block.data = line.data;
	if (line.children?.length)
		block.children = line.children.map((child) => settle(child, type, defaultChild, budget));
	return type === 'table' ? expandTableSpans(block, budget) : block;
};

/**
 * HTML as a canonical v9 `JsonDoc` (`runs`), the paste's reading
 * (`flow.html.*`): only the kinds, marks and atoms of `kinds` survive (an
 * unknown element is its text, a `script` or `style` nothing), every value
 * through its record's `parse` hook (a link's href through the link
 * sanitizer: `javascript:` drops the link, an image's source through the
 * image's), and nothing executes: the parser only parses, no attribute is
 * copied (`onerror`, `style`).
 *
 * ```ts
 * import { DOMParser } from 'linkedom'; // on a server; the browser has its own
 * import { fromHTML } from 'edytor/export';
 * const value = fromHTML(html, { DOMParser });
 * ```
 */
export const fromHTML = (html: string, options: ImportOptions = {}): JsonDoc => {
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
	const literals = (rows: readonly JSONBlock[]): number =>
		rows.reduce(
			(n, b) => n + (b.type === 'tableCell' ? 1 : 0) + (b.children ? literals(b.children) : 0),
			0
		);
	const budget = { left: 10_000 - literals(lines) };
	const parsed: JSONDoc = {
		children: lines.map((line) => settle(line, null, defaultChild, budget))
	};
	return migrateV8Json(parsed).doc;
};
