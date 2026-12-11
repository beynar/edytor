/**
 * Adapter from a v9 `Editor` (its `blocks`, `marks`, and `atoms` registries)
 * to `edytor/export`'s {@link ExportKinds}. Worker-safe: zero DOM/Svelte/Yjs.
 */
import { toFormShape, toRuns, type BlockSpec, type ContentRun } from '../crdt/v9/json.js';
import type { JSONBlock } from '../utils/json.js';
import type {
	AtomForms,
	BlockForms,
	ExportKinds,
	MarkForms,
	MarkdownContext
} from './helpers/serializeClipboardFragment.js';

type V9BlockDefLike = {
	readonly tag?: string | ((...args: never[]) => string);
	readonly role?: { readonly void?: boolean; readonly island?: boolean };
	readonly defaultChild?: string;
	readonly html?: string | ((block: BlockSpec, content: string, children: string) => string);
	readonly markdown?: (
		block: BlockSpec,
		content: string,
		children: string,
		context: {
			index: number;
			indent: (text: string, prefix: string) => string;
			inline: (parts: readonly ContentRun[] | undefined) => string;
		}
	) => string;
	readonly parse?: (element: HTMLElement) => Record<string, unknown> | undefined;
};

type V9MarkDefLike = {
	readonly tag?: string;
	readonly attrs?: (value: unknown) => Record<string, string | null | undefined>;
};

type V9AtomDefLike = Partial<AtomForms> & {
	readonly tag?: string;
};

/** Minimal v9 `Editor`-like surface accepted by {@link kindsOf} and `edytor/export` options. */
export type V9EditorKinds = {
	readonly blocks: ReadonlyMap<string, V9BlockDefLike>;
	readonly marks: ReadonlyMap<string, V9MarkDefLike>;
	readonly atoms: ReadonlyMap<string, V9AtomDefLike>;
	readonly defaultBlockType?: string;
};

const GENERIC_TAG = /^(?:div|span)$/i;

const adaptedMeta = new WeakMap<ExportKinds, { readonly defaultBlockType?: string }>();

/** Detect a v9 `Editor`-like object (has Map `blocks` and Map `atoms`). */
export const isV9Editor = (kinds: unknown): kinds is V9EditorKinds =>
	typeof kinds === 'object' &&
	kinds !== null &&
	(kinds as V9EditorKinds).blocks instanceof Map &&
	'atoms' in kinds &&
	(kinds as V9EditorKinds).atoms instanceof Map;

/** Internal metadata for `ExportKinds` produced by {@link kindsOf}. */
export const adaptedEditorMeta = (
	kinds: ExportKinds
): { readonly defaultBlockType?: string } | undefined => adaptedMeta.get(kinds);

const blockFormOf = (def: V9BlockDefLike): BlockForms => {
	const form: BlockForms = {};
	if (typeof def.html === 'string') {
		form.html = def.html;
	} else if (typeof def.html === 'function') {
		const renderHtml = def.html;
		form.html = (block: JSONBlock, content: string, children: string) =>
			renderHtml(toRuns({ children: [block] }).children[0]!, content, children);
	}
	if (typeof def.markdown === 'function') {
		const renderMd = def.markdown;
		form.markdown = (
			block: JSONBlock,
			content: string,
			children: string,
			context: MarkdownContext
		) =>
			renderMd(toRuns({ children: [block] }).children[0]!, content, children, {
				index: context.index,
				indent: context.indent,
				inline: (parts: readonly ContentRun[] | undefined) =>
					context.inline(
						parts
							? toFormShape({ children: [{ type: 'paragraph', runs: parts }] }).children[0]!.content
							: undefined
					)
			});
	}
	if (typeof def.parse === 'function') {
		form.parse = def.parse as BlockForms['parse'];
	}
	if (typeof def.tag === 'string' && def.tag && !GENERIC_TAG.test(def.tag)) {
		form.element = def.tag;
	}
	if (def.role?.void) form.void = true;
	if (def.role?.island) form.island = true;
	if (typeof def.defaultChild === 'string') form.defaultChild = def.defaultChild;
	return form;
};

const markFormOf = (def: V9MarkDefLike): MarkForms => {
	const form: MarkForms = {};
	if (typeof def.tag === 'string') form.tag = def.tag;
	if (typeof def.attrs === 'function') {
		const renderAttrs = def.attrs;
		form.attributes = (value: unknown) => {
			const raw = renderAttrs(value);
			const out: Record<string, string | undefined> = {};
			if (raw && typeof raw === 'object') {
				for (const [k, v] of Object.entries(raw)) {
					if (v !== null && v !== undefined) out[k] = v;
				}
			}
			return out;
		};
	}
	return form;
};

const atomFormOf = (def: V9AtomDefLike): AtomForms => {
	const form: AtomForms = {};
	if (typeof def.html === 'function') form.html = def.html;
	if (typeof def.plain === 'function') form.plain = def.plain;
	if (typeof def.markdown === 'function') form.markdown = def.markdown;
	if (typeof def.parse === 'function') form.parse = def.parse;
	return form;
};

/**
 * Adapt a v9 `Editor` (or any `{ blocks, marks, atoms }` registry) into
 * {@link ExportKinds} for `toHTML`, `toMarkdown`, and `fromHTML`.
 */
export const kindsOf = (editor: V9EditorKinds): ExportKinds => {
	const blocks = new Map<string, BlockForms>();
	for (const [name, def] of editor.blocks) {
		blocks.set(name, blockFormOf(def));
	}
	const aliasBlock = (v9Name: string, formName: string) => {
		const v9Form = blocks.get(v9Name);
		if (!v9Form) return;
		const existing = blocks.get(formName);
		blocks.set(formName, existing ? { ...v9Form, ...existing } : v9Form);
	};
	aliasBlock('bullet', 'bulleted-list-item');
	aliasBlock('ordered', 'numbered-list-item');
	aliasBlock('todo', 'todo-item');
	if ((blocks.has('bullet') || blocks.has('bulleted-list-item')) && !blocks.has('unordered-list')) {
		blocks.set('unordered-list', {});
	}
	if ((blocks.has('ordered') || blocks.has('numbered-list-item')) && !blocks.has('ordered-list')) {
		blocks.set('ordered-list', {});
	}
	if (blocks.has('code') && !blocks.has('codeLine')) {
		blocks.set('codeLine', {});
	}

	const marks = new Map<string, MarkForms>();
	for (const [name, def] of editor.marks) {
		marks.set(name, markFormOf(def));
	}
	if (marks.has('textColor') && !marks.has('color')) {
		marks.set('color', marks.get('textColor')!);
	}
	if (marks.has('backgroundColor') && !marks.has('highlight')) {
		marks.set('highlight', marks.get('backgroundColor')!);
	}

	const inlineBlocks = new Map<string, AtomForms>();
	for (const [name, def] of editor.atoms) {
		inlineBlocks.set(name, atomFormOf(def));
	}
	if (inlineBlocks.has('equation') && !inlineBlocks.has('inlineEquation')) {
		inlineBlocks.set('inlineEquation', inlineBlocks.get('equation')!);
	}

	const adapted: ExportKinds = { blocks, marks, inlineBlocks };
	adaptedMeta.set(adapted, { defaultBlockType: editor.defaultBlockType });
	return adapted;
};
