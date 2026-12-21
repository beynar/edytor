import { isString } from '../utils/collections.js';
import {
	createHighlighter,
	type Highlighter,
	type LanguageDefinition
} from '@tanstack/highlight/core';
import { jsx } from '@tanstack/highlight/languages/jsx';
import { insertDefaultInTx, insertText } from '../commands/text.js';
import { isMacPlatform, isReadonly } from '../core/editor.js';
import { runsText, str } from '../core/local.js';
import {
	caret,
	isCollapsed,
	isRange,
	orderedRange,
	rangeSelection,
	point
} from '../core/selection.js';
import type {
	BlockDef,
	BlockId,
	BlockRecord,
	Editor,
	InlineDecoration,
	Plugin,
	Selection
} from '../core/types.js';
import { CODE_LANGUAGE, PLAIN_TEXT, COPY_CODE, COPIED_CODE } from '../labels.js';
import { CONTROL_ATTR, edAttr } from '../view/domSelection.js';
import { controlText, addEl, on, stopCap } from './dom.js';

export type CodeLanguage = {
	readonly id: string;
	readonly label: string;
	readonly grammar?: string;
	readonly load?: () => Promise<readonly LanguageDefinition[]>;
};

const css = () => import('@tanstack/highlight/languages/css');
const ts = () => import('@tanstack/highlight/languages/ts');
const html = () => import('@tanstack/highlight/languages/html');
const scripts = () =>
	Promise.all([css(), import('@tanstack/highlight/languages/js'), ts()]).then(
		([{ css: c }, { js }, { ts: t }]) => [c, js, t]
	);

const lang = (
	id: string,
	load?: (() => Promise<object>) | 0,
	label?: string | 1 | 0,
	grammar?: string | 0,
	embeds?: 1 | 0
): CodeLanguage => {
	const g = grammar || (load ? id : undefined);
	const out: {
		id: string;
		label: string;
		grammar?: string;
		load?: () => Promise<readonly LanguageDefinition[]>;
	} = {
		id,
		label: label === 1 ? id.toUpperCase() : label || id[0]!.toUpperCase() + id.slice(1)
	};
	if (g) out.grammar = g;
	if (load && g)
		out.load = () =>
			Promise.all([load(), embeds ? scripts() : []]).then(([mod, embedded]) => [
				(mod as Record<string, LanguageDefinition>)[g]!,
				...embedded
			]);
	return out;
};

export const CODE_LANGUAGES: readonly CodeLanguage[] = /* @__PURE__ */ [
	lang('plaintext', 0, PLAIN_TEXT),
	lang('bash', () => import('@tanstack/highlight/languages/shell'), 0, 'shell'),
	lang('cpp', () => import('@tanstack/highlight/languages/cpp'), 'C++'),
	lang('css', css, 1),
	lang('diff', () => import('@tanstack/highlight/languages/diff')),
	lang('docker', () => import('@tanstack/highlight/languages/dockerfile'), 0, 'dockerfile'),
	lang('go', () => import('@tanstack/highlight/languages/go')),
	lang('html', html, 1, 0, 1),
	lang('javascript', 0, 'JavaScript', 'jsx'),
	lang('json', () => import('@tanstack/highlight/languages/json'), 1),
	lang('markdown', () => import('@tanstack/highlight/languages/markdown')),
	lang('mermaid', () => import('@tanstack/highlight/languages/mermaid')),
	lang('php', () => import('@tanstack/highlight/languages/php'), 1),
	lang('python', () => import('@tanstack/highlight/languages/python')),
	lang('sql', () => import('@tanstack/highlight/languages/sql'), 1),
	lang('svelte', () => import('@tanstack/highlight/languages/svelte'), 0, 0, 1),
	lang('toml', () => import('@tanstack/highlight/languages/toml'), 1),
	lang('typescript', ts, 'TypeScript', 'ts'),
	lang('vue', () => import('@tanstack/highlight/languages/vue'), 0, 0, 1),
	lang('xml', html, 1, 'html'),
	lang('yaml', () => import('@tanstack/highlight/languages/yaml'), 1)
];

const CODE = 'code';
const grammars = /* @__PURE__ */ new Map<string, LanguageDefinition>([[jsx.name, jsx]]);
let highlighter: Highlighter = /* @__PURE__ */ createHighlighter({ languages: [jsx] });
const tokenCache = /* @__PURE__ */ new Map<string, InlineDecoration[]>();
const loading = /* @__PURE__ */ new Set<string>();
const grammarListeners = /* @__PURE__ */ new Set<() => void>();

const resolveLanguage = (id: unknown): CodeLanguage => {
	const raw = str(id).trim().toLowerCase();
	const aliased = raw === 'js' ? 'javascript' : raw === 'ts' ? 'typescript' : raw;
	return CODE_LANGUAGES.find((l) => l.id === aliased) ?? CODE_LANGUAGES[8]!;
};

const tokenize = (text: string, { grammar, load }: CodeLanguage): readonly InlineDecoration[] => {
	if (!text || !grammar) return [];
	if (!grammars.has(grammar)) {
		if (load && !loading.has(grammar)) {
			loading.add(grammar);
			void load().then(
				(defs) => {
					for (const d of defs) grammars.set(d.name, d);
					highlighter = createHighlighter({ languages: [...grammars.values()] });
					tokenCache.clear();
					for (const fn of grammarListeners) fn();
				},
				() => loading.delete(grammar)
			);
		}
		return [];
	}
	const key = text.length <= 20_000 ? `${grammar}\0${text}` : '';
	let out = key ? tokenCache.get(key) : undefined;
	if (!out) {
		out = [];
		let off = 0;
		for (const { className, value } of highlighter.tokenize(text, { lang: grammar }).tokens) {
			const end = off + value.length;
			if (className && value)
				out.push({
					from: off,
					to: end,
					class: className.startsWith('th-') ? className : `th-${className}`
				});
			off = end;
		}
		if (key) {
			if (tokenCache.size >= 200) tokenCache.clear();
			tokenCache.set(key, out);
		}
	}
	return out;
};

const PAIRS: Record<string, string> = {
	'(': ')',
	'[': ']',
	'{': '}',
	'"': '"',
	"'": "'",
	'`': '`'
};
const CLOSERS = ')]}"\'`';
const lineStart = (s: string, off: number) => (off ? s.lastIndexOf('\n', off - 1) + 1 : 0);
const leadingWs = (s: string) => /^[ \t]*/.exec(s)![0];

const spliceCaret = (
	ed: Editor,
	id: BlockId,
	at: number,
	del: number,
	ins: string,
	next: number
): boolean =>
	!!ed.transact((tx) => (tx.splice(id, at, del, ins), tx.select(caret(id, next)), true));

const exitCode = (ed: Editor, id: BlockId, trimAt = -1): boolean =>
	!!ed.transact((tx) => {
		const pos = tx.doc.positionOf(id);
		if (!pos) return false;
		if (trimAt >= 0) tx.splice(id, trimAt, 1);
		return !!insertDefaultInTx(ed, tx, pos.parent, pos.index + 1);
	});

/** Update the language attribute on a `code` block. */
export const setCodeLanguage = (editor: Editor, blockId: BlockId, language: string): boolean =>
	!!editor.transact(
		(tx) =>
			tx.doc.block(blockId)?.type === CODE && (tx.patch(blockId, { data: { language } }), true)
	);

/**
 * Code block plugin:
 * - Registers `code` (`<pre class="th-code" data-language="...">`, `role: { island: true }`).
 * - Highlights code via `@tanstack/highlight` (JSX built-in, other grammars lazy-loaded).
 * - Renders a non-editable Notion-style header bar with language selector and Copy button.
 * - `Enter` inserts `\n`, `Mod+Enter` exits into a new paragraph below, `Tab` inserts `'  '`,
 *   and `Backspace` at offset 0 of an empty code block resets it to `paragraph`.
 */
export const codePlugin = (): Plugin => (editor) => {
	const onGrammarLoaded = () => {
		const d = editor.doc,
			ids = d.order().filter((id) => d.block(id)?.type === CODE);
		if (ids.length) editor.invalidate(ids);
	};
	grammarListeners.add(onGrammarLoaded);

	const blockDef: BlockDef = {
		tag: 'pre',
		class: 'th-code',
		role: { island: true },
		attrs: (b) => ({
			'data-language': str(b.data.language),
			spellcheck: 'false',
			autocorrect: 'off',
			autocapitalize: 'off'
		}),
		mount: (host, { block, editor: ed, contentSlot, childrenSlot }) => {
			const header = addEl(host, 'div', {
					[edAttr('code-header')]: '',
					[CONTROL_ATTR]: '',
					contenteditable: 'false'
				}),
				select = addEl(header, 'select', {
					class: 'edytor-code-lang-select',
					'aria-label': controlText(ed, CODE_LANGUAGE)
				});
			for (const l of CODE_LANGUAGES)
				addEl(select, 'option', { value: l.id }, controlText(ed, l.label));
			const C = controlText(ed, COPY_CODE),
				copyBtn = addEl(
					header,
					'button',
					{ type: 'button', class: 'edytor-code-copy-btn', [edAttr('code-copy')]: '' },
					C
				);
			let t: ReturnType<typeof setTimeout> | null = null;
			const off1 = on(
				select,
				'change',
				() =>
					!isReadonly(ed) &&
					ed.transact(
						(tx) =>
							tx.doc.block(block.id)?.type === CODE &&
							tx.patch(block.id, { data: { language: select.value } })
					)
			);
			const off2 = on(copyBtn, 'click', () => {
				void navigator.clipboard?.writeText?.(ed.doc.textOf(block.id)).catch(() => {});
				copyBtn.textContent = controlText(ed, COPIED_CODE);
				clearTimeout(t!);
				t = setTimeout(() => (copyBtn.textContent = C), 1500);
			});
			const sync = (b: BlockRecord) => {
				select.value = resolveLanguage(b.data.language).id;
				select.disabled = isReadonly(ed);
			};
			sync(block);
			host.append(contentSlot, childrenSlot);
			return { update: sync, destroy: () => (clearTimeout(t!), off1(), off2()) };
		}
	};

	let delSpace: [BlockId, number, number] | null = null;
	const existing = editor.blocks.get(CODE);
	if (existing && !existing.attrs && !existing.mount) editor.blocks.set(CODE, blockDef);

	type RangeSel = Extract<Selection, { kind: 'range' }>;
	const withCode =
		(fn: (ed: Editor, id: BlockId, sel: RangeSel, text: string) => boolean) =>
		(ed: Editor): boolean => {
			const sel = ed.selection,
				id = isRange(sel) && sel.anchor.block === sel.focus.block ? sel.anchor.block : null;
			return (
				!!id && ed.doc.block(id)?.type === CODE && fn(ed, id, sel as RangeSel, ed.doc.textOf(id))
			);
		};
	const smartHome = (extend: number, macOnly?: 1) =>
		withCode((ed, id, sel, text) => {
			if (macOnly && !isMacPlatform()) return false;
			const off = sel.focus.offset,
				ls = lineStart(text, off),
				ind = ls + leadingWs(text.slice(ls)).length,
				to = off > ind || (off === ls && ind > ls) ? ind : ls;
			return (
				stopCap(ed),
				ed.setSelection(extend ? rangeSelection(sel.anchor, point(id, to)) : caret(id, to)),
				true
			);
		});

	return {
		blocks: { [CODE]: blockDef },
		decorate: (b) =>
			b.type === CODE
				? { inline: tokenize(runsText(b.runs), resolveLanguage(b.data.language)) }
				: null,
		keymap: {
			enter: withCode((ed, id, sel, text) => {
				if (!isCollapsed(sel)) return insertText(ed, '\n');
				const off = sel.anchor.offset;
				if (off === text.length && text.endsWith('\n')) return exitCode(ed, id, off - 1);
				const line = text.slice(lineStart(text, off), off),
					indent = leadingWs(line),
					prev = line.trimEnd().at(-1) ?? '',
					close = PAIRS[prev],
					open = !!close && close !== prev;
				return open && text[off] === close
					? spliceCaret(ed, id, off, 0, `\n${indent}  \n${indent}`, off + 3 + indent.length)
					: insertText(ed, `\n${indent}${open || prev === ':' ? '  ' : ''}`);
			}),
			'mod+enter': withCode((ed, id) => exitCode(ed, id)),
			home: smartHome(0),
			'shift+home': smartHome(1),
			'mod+arrowleft': smartHome(0, 1),
			'mod+shift+arrowleft': smartHome(1, 1),
			tab: withCode((ed) => insertText(ed, '  ')),
			'shift+tab': withCode((ed, id, sel, text) => {
				if (isReadonly(ed)) return false;
				const r = orderedRange(ed.doc, sel)!,
					cuts: [number, number][] = [];
				for (let ls = lineStart(text, r.start.offset), p: number; ; ls = p + 1) {
					const del = text.startsWith('  ', ls) ? 2 : /[ \t]/.test(text[ls] ?? '') ? 1 : 0;
					if (del) cuts.push([ls, del]);
					if ((p = text.indexOf('\n', ls)) < 0 || p >= r.end.offset) break;
				}
				return (
					!cuts.length ||
					!!ed.transact((tx) => {
						const pt = (o: number) => ({
							block: id,
							offset: cuts.reduce((p, [at, d]) => (p > at ? p - Math.min(d, p - at) : p), o)
						});
						for (const [at, d] of cuts.reverse()) tx.splice(id, at, d);
						tx.select(rangeSelection(pt(sel.anchor.offset), pt(sel.focus.offset)));
						return true;
					})
				);
			}),
			backspace: withCode((ed, id, sel, text) => {
				if (!isCollapsed(sel)) return false;
				const off = sel.anchor.offset;
				if (!off) {
					if (!text)
						ed.transact(
							(tx) => (
								tx.patch(id, { type: ed.defaultBlockType, data: { language: undefined } }),
								tx.select(caret(id, 0))
							)
						);
					return true;
				}
				const close = PAIRS[text[off - 1]!];
				return !!close && text[off] === close && spliceCaret(ed, id, off - 1, 2, '', off - 1);
			})
		},
		onBeforeCommit: (tx) => {
			const { ops, doc: d } = tx,
				[op, op2] = ops;
			if (op?.op !== 'splice' || d.block(op.block)?.type !== CODE) return;
			const { block, offset, del, ins } = op,
				text = d.textOf(block),
				len = ops.length,
				isPer = (s: unknown, pre = '') => s === `${pre}. ` || s === `${pre}.\u00a0`,
				set = (at: number, nextIns?: string) => (
					nextIns === undefined ? (ops.length = 0) : ops.splice(0, len, { ...op, ins: nextIns }),
					(tx.selection = caret(block, at))
				),
				now = Date.now(),
				ds = delSpace;
			delSpace = null;
			if (len === 1 && del === 1 && !ins && text[offset] === ' ')
				return void (delSpace = [block, offset, now]);
			// Prevent macOS/iOS double-space period substitution inside code blocks
			const rawIns =
					len === 1
						? ins
						: len === 2 &&
							  !ins &&
							  op2!.op === 'splice' &&
							  op2!.block === block &&
							  op2!.offset === offset &&
							  !op2!.del
							? op2!.ins
							: undefined,
				rep = del ? text.slice(offset, offset + del) : '';
			if (rep.endsWith(' ')) {
				const pre = rep.slice(0, -1);
				if (isPer(rawIns, pre)) return void set(offset + del + 1, `${rep} `);
				if (rawIns === `${pre}.`) return void set(offset + del);
			}
			if (!del && isPer(rawIns) && ds?.[0] === block && ds[1] === offset && now - ds[2] < 150)
				return void set(offset + 2, '  ');
			if (len !== 1 || del || !isString(ins) || ins.length !== 1) return;
			const next = text[offset] ?? '',
				close = PAIRS[ins];
			if (tx.origin === 'dom-adopt')
				return void (ins === '.' && next === ' ' && set(offset + 2, ' '));
			if (CLOSERS.includes(ins) && next === ins) return void set(offset + 1);
			if (close && !/\w/.test((close === ins ? (text[offset - 1] ?? '') : '') + next))
				set(offset + 1, ins + close);
		},
		onDestroy: () => {
			grammarListeners.delete(onGrammarLoaded);
		}
	};
};
