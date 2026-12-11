import {
	createHighlighter,
	type Highlighter,
	type LanguageDefinition
} from '@tanstack/highlight/core';
import { jsx } from '@tanstack/highlight/languages/jsx';
import { insertDefaultInTx, insertText } from '../commands/text.js';
import { isMacPlatform } from '../core/editor.js';
import { runsText, str } from '../core/local.js';
import { caret, isCollapsed, isRange, orderedRange, rangeSelection } from '../core/selection.js';
import type {
	BlockDef,
	BlockId,
	BlockRecord,
	Editor,
	InlineDecoration,
	Plugin,
	Selection
} from '../core/types.js';
import { domEl, on } from './dom.js';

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
	grammar: string | 0 = 0,
	embeds = 0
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
	lang('plaintext', 0, 'Plain text'),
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

const grammars = /* @__PURE__ */ new Map<string, LanguageDefinition>([[jsx.name, jsx]]);
let highlighter: Highlighter = /* @__PURE__ */ createHighlighter({ languages: [jsx] });
const tokenCache = /* @__PURE__ */ new Map<string, readonly InlineDecoration[]>();
const loading = /* @__PURE__ */ new Map<string, Promise<void>>();
const grammarListeners = /* @__PURE__ */ new Set<() => void>();

const loadGrammar = (language: CodeLanguage): Promise<void> => {
	const { grammar, load } = language;
	if (!grammar || !load || grammars.has(grammar)) return Promise.resolve();
	let pending = loading.get(grammar);
	if (!pending)
		loading.set(
			grammar,
			(pending = load().then(
				(defs) => {
					for (const d of defs) grammars.set(d.name, d);
					highlighter = createHighlighter({ languages: [...grammars.values()] });
					tokenCache.clear();
					for (const fn of grammarListeners) fn();
				},
				() => void loading.delete(grammar)
			))
		);
	return pending;
};

const resolveLanguage = (id: unknown): CodeLanguage => {
	const raw = str(id).trim().toLowerCase();
	const aliased = raw === 'js' ? 'javascript' : raw === 'ts' ? 'typescript' : raw;
	return CODE_LANGUAGES.find((l) => l.id === aliased) ?? CODE_LANGUAGES[8]!;
};

const tokenize = (text: string, language: CodeLanguage): readonly InlineDecoration[] => {
	if (!text) return [];
	const grammar = language.grammar;
	if (!grammar || !grammars.has(grammar)) return (grammar && void loadGrammar(language), []);
	const run = () => {
		const out: InlineDecoration[] = [];
		let off = 0;
		for (const { className, value } of highlighter.tokenize(text, { lang: grammar }).tokens) {
			const end = off + value.length;
			if (className && value.length)
				out.push({
					from: off,
					to: end,
					class: className.startsWith('th-') ? className : `th-${className}`
				});
			off = end;
		}
		return out;
	};
	if (text.length > 20_000) return run();
	const key = `${grammar}\0${text}`;
	let cached = tokenCache.get(key);
	if (!cached) {
		if (tokenCache.size >= 200) tokenCache.clear();
		tokenCache.set(key, (cached = run()));
	}
	return cached;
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
			tx.doc.block(blockId)?.type === 'code' && (tx.patch(blockId, { data: { language } }), true)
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
		const ids = editor.doc.order().filter((id) => editor.doc.block(id)?.type === 'code');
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
			const doc = host.ownerDocument;
			const header = domEl(doc, 'div', {
				'data-edytor-code-header': '',
				'data-edytor-control': '',
				contenteditable: 'false'
			});
			const select = domEl(doc, 'select', {
				class: 'edytor-code-lang-select',
				'aria-label': 'Code language'
			});
			select.append(...CODE_LANGUAGES.map((l) => domEl(doc, 'option', { value: l.id }, l.label)));
			const copyBtn = domEl(
				doc,
				'button',
				{ type: 'button', class: 'edytor-code-copy-btn', 'data-edytor-code-copy': '' },
				'Copy'
			);
			let t: ReturnType<typeof setTimeout> | null = null;
			const off1 = on(
				select,
				'change',
				() => !ed.readonly && setCodeLanguage(ed, block.id, select.value)
			);
			const off2 = on(copyBtn, 'click', () => {
				void navigator.clipboard?.writeText?.(ed.doc.textOf(block.id)).catch(() => {});
				copyBtn.textContent = 'Copied';
				clearTimeout(t!);
				t = setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
			});
			const sync = (b: BlockRecord) => {
				select.value = resolveLanguage(b.data.language).id;
				select.disabled = ed.readonly;
			};
			header.append(select, copyBtn);
			sync(block);
			host.append(header, contentSlot, childrenSlot);
			return { update: sync, destroy: () => (clearTimeout(t!), off1(), off2()) };
		}
	};

	let delSpace: [BlockId, number, number] | null = null;
	const existing = editor.blocks.get('code');
	if (existing && !existing.attrs && !existing.mount) editor.blocks.set('code', blockDef);

	type RangeSel = Extract<Selection, { kind: 'range' }>;
	const withCode =
		(fn: (ed: Editor, id: BlockId, sel: RangeSel) => boolean) =>
		(ed: Editor): boolean => {
			const sel = ed.selection;
			return (
				isRange(sel) &&
				sel.anchor.block === sel.focus.block &&
				ed.doc.block(sel.anchor.block)?.type === 'code' &&
				fn(ed, sel.anchor.block, sel)
			);
		};
	const smartHome = (extend: boolean, macOnly = false) =>
		withCode((ed, id, sel) => {
			if (macOnly && !isMacPlatform()) return false;
			const text = ed.doc.textOf(id);
			const off = sel.focus.offset;
			const ls = lineStart(text, off);
			const ind = ls + leadingWs(text.slice(ls)).length;
			const to = off > ind || (off === ls && ind > ls) ? ind : ls;
			return (
				ed.backend.stopCapturing(),
				ed.setSelection(
					extend ? rangeSelection(sel.anchor, { block: id, offset: to }) : caret(id, to)
				),
				true
			);
		});

	return {
		blocks: { code: blockDef },
		decorate: (b) =>
			b.type === 'code'
				? { inline: tokenize(runsText(b.runs), resolveLanguage(b.data.language)) }
				: null,
		keymap: {
			enter: withCode((ed, id, sel) => {
				const text = ed.doc.textOf(id);
				if (!isCollapsed(sel)) return insertText(ed, '\n');
				const off = sel.anchor.offset;
				if (off === text.length && text.endsWith('\n')) return exitCode(ed, id, off - 1);
				const line = text.slice(lineStart(text, off), off);
				const indent = leadingWs(line);
				const prev = line.trimEnd().at(-1) ?? '';
				const close = PAIRS[prev];
				const open = !!close && close !== prev;
				return open && text[off] === close
					? spliceCaret(ed, id, off, 0, `\n${indent}  \n${indent}`, off + 3 + indent.length)
					: insertText(ed, `\n${indent}${open || prev === ':' ? '  ' : ''}`);
			}),
			'mod+enter': withCode((ed, id) => exitCode(ed, id)),
			home: smartHome(false),
			'shift+home': smartHome(true),
			'mod+arrowleft': smartHome(false, true),
			'mod+shift+arrowleft': smartHome(true, true),
			tab: withCode((ed) => insertText(ed, '  ')),
			'shift+tab': withCode((ed, id, sel) => {
				if (ed.readonly) return false;
				const text = ed.doc.textOf(id);
				const r = orderedRange(ed.doc, sel)!;
				const cuts: [number, number][] = [];
				for (let ls = lineStart(text, r.start.offset), p: number; ; ls = p + 1) {
					const del = text.startsWith('  ', ls) ? 2 : /[ \t]/.test(text[ls] ?? '') ? 1 : 0;
					if (del) cuts.push([ls, del]);
					if ((p = text.indexOf('\n', ls)) < 0 || p >= r.end.offset) break;
				}
				return (
					!cuts.length ||
					!!ed.transact((tx) => {
						const sh = (o: number) =>
							cuts.reduceRight((p, [at, d]) => (p > at ? p - Math.min(d, p - at) : p), o);
						for (let i = cuts.length; i--; ) tx.splice(id, cuts[i]![0], cuts[i]![1]);
						tx.select(
							rangeSelection(
								{ block: id, offset: sh(sel.anchor.offset) },
								{ block: id, offset: sh(sel.focus.offset) }
							)
						);
						return true;
					})
				);
			}),
			backspace: withCode((ed, id, sel) => {
				if (!isCollapsed(sel)) return false;
				const off = sel.anchor.offset;
				if (!off) {
					if (!ed.doc.lengthOf(id))
						ed.transact(
							(tx) => (
								tx.patch(id, { type: ed.defaultBlockType, data: { language: undefined } }),
								tx.select(caret(id, 0))
							)
						);
					return true;
				}
				const text = ed.doc.textOf(id);
				const close = PAIRS[text[off - 1]!];
				return !!close && text[off] === close && spliceCaret(ed, id, off - 1, 2, '', off - 1);
			})
		},
		onBeforeCommit: (tx) => {
			const [op, op2] = tx.ops;
			if (op?.op !== 'splice' || tx.doc.block(op.block)?.type !== 'code') return;
			const { block, offset, del, ins } = op;
			const text = tx.doc.textOf(block);
			const isPer = (s: unknown, pre = '') => s === `${pre}. ` || s === `${pre}.\u00a0`;
			const set = (at: number, nextIns?: string) => (
				nextIns === undefined
					? (tx.ops.length = 0)
					: tx.ops.splice(0, tx.ops.length, { ...op, ins: nextIns }),
				(tx.selection = caret(block, at))
			);
			const len = tx.ops.length;
			const now = Date.now();
			const ds = delSpace;
			delSpace = null;
			if (len === 1 && del === 1 && ins === undefined && text[offset] === ' ')
				return void (delSpace = [block, offset, now]);
			// Prevent macOS/iOS double-space period substitution inside code blocks
			const rawIns =
				len === 1
					? ins
					: len === 2 &&
						  ins === undefined &&
						  op2?.op === 'splice' &&
						  op2.block === block &&
						  op2.offset === offset &&
						  !op2.del
						? op2.ins
						: undefined;
			const rep = del > 0 ? text.slice(offset, offset + del) : '';
			if (rep.endsWith(' ')) {
				const pre = rep.slice(0, -1);
				if (isPer(rawIns, pre)) return void set(offset + rep.length + 1, `${rep} `);
				if (rawIns === `${pre}.`) return void set(offset + rep.length);
			}
			if (!del && isPer(rawIns) && ds?.[0] === block && ds[1] === offset && now - ds[2] < 150)
				return void set(offset + 2, '  ');
			if (len !== 1 || del || typeof ins !== 'string' || ins.length !== 1) return;
			const next = text[offset] ?? '';
			if (tx.origin === 'dom-adopt')
				return void (ins === '.' && next === ' ' && set(offset + 2, ' '));
			if (CLOSERS.includes(ins) && next === ins) return void set(offset + 1);
			const close = PAIRS[ins];
			if (close && !/\w/.test((close === ins ? (text[offset - 1] ?? '') : '') + next))
				set(offset + 1, ins + close);
		},
		onDestroy: () => {
			grammarListeners.delete(onGrammarLoaded);
		}
	};
};
