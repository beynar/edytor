import {
	createHighlighter,
	type Highlighter,
	type LanguageDefinition
} from '@tanstack/highlight/core';
import { jsx } from '@tanstack/highlight/languages/jsx';
import { insertText } from '../commands/text.js';
import { caret, isCollapsed } from '../core/selection.js';
import type { BlockDef, BlockId, BlockRecord, ContentRun, Editor, Plugin } from '../core/types.js';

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
	load?: () => Promise<object>,
	label?: string | 1,
	grammar = load ? id : undefined,
	embeds = false
): CodeLanguage => ({
	id,
	label: label === 1 ? id.toUpperCase() : (label ?? id[0]!.toUpperCase() + id.slice(1)),
	...(grammar ? { grammar } : {}),
	...(load && grammar
		? {
				load: () =>
					Promise.all([load(), embeds ? scripts() : []]).then(([mod, embedded]) => [
						(mod as Record<string, LanguageDefinition>)[grammar]!,
						...embedded
					])
			}
		: {})
});

export const CODE_LANGUAGES: readonly CodeLanguage[] = [
	lang('plaintext', undefined, 'Plain text'),
	lang('bash', () => import('@tanstack/highlight/languages/shell'), undefined, 'shell'),
	lang('cpp', () => import('@tanstack/highlight/languages/cpp'), 'C++'),
	lang('css', css, 1),
	lang('diff', () => import('@tanstack/highlight/languages/diff')),
	lang('docker', () => import('@tanstack/highlight/languages/dockerfile'), undefined, 'dockerfile'),
	lang('go', () => import('@tanstack/highlight/languages/go')),
	lang('html', html, 1, undefined, true),
	lang('javascript', async () => ({ jsx }), 'JavaScript', 'jsx'),
	lang('json', () => import('@tanstack/highlight/languages/json'), 1),
	lang('markdown', () => import('@tanstack/highlight/languages/markdown')),
	lang('mermaid', () => import('@tanstack/highlight/languages/mermaid')),
	lang('php', () => import('@tanstack/highlight/languages/php'), 1),
	lang('python', () => import('@tanstack/highlight/languages/python')),
	lang('sql', () => import('@tanstack/highlight/languages/sql'), 1),
	lang('svelte', () => import('@tanstack/highlight/languages/svelte'), undefined, undefined, true),
	lang('toml', () => import('@tanstack/highlight/languages/toml'), 1),
	lang('typescript', ts, 'TypeScript', 'ts'),
	lang('vue', () => import('@tanstack/highlight/languages/vue'), undefined, undefined, true),
	lang('xml', html, 1, 'html'),
	lang('yaml', () => import('@tanstack/highlight/languages/yaml'), 1)
];

const grammars = new Map<string, LanguageDefinition>([[jsx.name, jsx]]);
let highlighter: Highlighter = createHighlighter({ languages: [jsx] });
const tokenCache = new Map<string, readonly ContentRun[]>();
const loading = new Map<string, Promise<void>>();
const grammarListeners = new Set<() => void>();

const loadGrammar = (language: CodeLanguage): Promise<void> => {
	const { grammar, load } = language;
	if (!grammar || !load || grammars.has(grammar)) return Promise.resolve();
	let pending = loading.get(grammar);
	if (!pending) {
		pending = load().then(
			(defs) => {
				for (const d of defs) grammars.set(d.name, d);
				highlighter = createHighlighter({ languages: [...grammars.values()] });
				tokenCache.clear();
				for (const fn of grammarListeners) fn();
			},
			() => {
				loading.delete(grammar);
			}
		);
		loading.set(grammar, pending);
	}
	return pending;
};

const resolveLanguage = (id: unknown, languages: readonly CodeLanguage[]): CodeLanguage => {
	const raw = typeof id === 'string' ? id.trim().toLowerCase() : '';
	const aliased = raw === 'js' ? 'javascript' : raw === 'ts' ? 'typescript' : raw;
	return (
		languages.find((l) => l.id === aliased) ??
		languages.find((l) => l.id === 'javascript') ??
		languages[0]!
	);
};

const tokenize = (text: string, language: CodeLanguage): readonly ContentRun[] => {
	if (!text) return [];
	const grammar = language.grammar;
	if (!grammar || !grammars.has(grammar)) {
		if (grammar) void loadGrammar(language);
		return [{ text }];
	}
	if (text.length > 20_000) {
		return highlighter
			.tokenize(text, { lang: grammar })
			.tokens.map(
				({ className, value }): ContentRun =>
					className ? { text: value, marks: { codeToken: className } } : { text: value }
			);
	}
	const key = `${grammar}\0${text}`;
	let cached = tokenCache.get(key);
	if (!cached) {
		if (tokenCache.size >= 200) tokenCache.clear();
		cached = highlighter
			.tokenize(text, { lang: grammar })
			.tokens.map(
				({ className, value }): ContentRun =>
					className ? { text: value, marks: { codeToken: className } } : { text: value }
			);
		tokenCache.set(key, cached);
	}
	return cached;
};

const activeCodeBlockId = (editor: Editor): BlockId | null => {
	const sel = editor.selection;
	if (sel?.kind !== 'range' || sel.anchor.block !== sel.focus.block) return null;
	return editor.doc.block(sel.anchor.block)?.type === 'code' ? sel.anchor.block : null;
};

/** Update the language attribute on a `code` block. */
export const setCodeLanguage = (editor: Editor, blockId: BlockId, language: string): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(blockId)?.type !== 'code') return false;
		tx.patch(blockId, { data: { language } });
		return true;
	});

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
		attrs: (b) => ({ 'data-language': String(b.data.language ?? '') }),
		decorateRuns: (b) => {
			let text = '';
			for (const r of b.runs) text += 'atom' in r ? '\uFFFC' : r.text;
			const language = resolveLanguage(b.data.language, CODE_LANGUAGES);
			return tokenize(text, language);
		},
		mount: (host, { block, editor: ed, contentSlot, childrenSlot }) => {
			const doc = host.ownerDocument;
			const header = doc.createElement('div');
			header.setAttribute('data-edytor-code-header', '');
			header.contentEditable = 'false';

			const select = doc.createElement('select');
			select.className = 'edytor-code-lang-select';
			select.setAttribute('aria-label', 'Code language');
			for (const item of CODE_LANGUAGES) {
				const opt = doc.createElement('option');
				opt.value = item.id;
				opt.textContent = item.label;
				select.appendChild(opt);
			}

			const copyBtn = doc.createElement('button');
			copyBtn.type = 'button';
			copyBtn.className = 'edytor-code-copy-btn';
			copyBtn.setAttribute('data-edytor-code-copy', '');
			copyBtn.textContent = 'Copy';

			let copyTimer: ReturnType<typeof setTimeout> | null = null;
			const onLangChange = () => {
				if (!ed.readonly) setCodeLanguage(ed, block.id, select.value);
			};
			const onCopy = () => {
				const text = ed.doc.textOf(block.id);
				void navigator.clipboard?.writeText?.(text).catch(() => {});
				copyBtn.textContent = 'Copied';
				if (copyTimer) clearTimeout(copyTimer);
				copyTimer = setTimeout(() => {
					copyBtn.textContent = 'Copy';
				}, 1500);
			};
			select.addEventListener('change', onLangChange);
			copyBtn.addEventListener('click', onCopy);

			const sync = (b: BlockRecord) => {
				const resolved = resolveLanguage(b.data.language, CODE_LANGUAGES);
				select.value = resolved.id;
				select.disabled = ed.readonly;
				contentSlot.setAttribute('data-language', String(b.data.language ?? ''));
			};

			header.append(select, copyBtn);
			sync(block);
			host.append(header, contentSlot, childrenSlot);

			return {
				update: sync,
				destroy: () => {
					if (copyTimer) clearTimeout(copyTimer);
					select.removeEventListener('change', onLangChange);
					copyBtn.removeEventListener('click', onCopy);
				}
			};
		}
	};

	const existing = editor.blocks.get('code');
	if (existing && !existing.attrs && !existing.mount) {
		editor.blocks.set('code', blockDef);
	}

	return {
		blocks: { code: blockDef },
		marks: {
			codeToken: {
				tag: 'span',
				attrs: (v) => ({
					class: typeof v === 'string' && v ? (v.startsWith('th-') ? v : `th-${v}`) : null
				})
			}
		},
		keymap: {
			enter: (ed) => {
				const id = activeCodeBlockId(ed);
				if (!id) return false;
				const sel = ed.selection;
				const text = ed.doc.textOf(id);
				// Enter on an already-empty last line of a code block removes the empty line and exits into a paragraph below.
				if (
					sel?.kind === 'range' &&
					isCollapsed(sel) &&
					sel.anchor.offset === text.length &&
					text.endsWith('\n')
				) {
					return !!ed.transact((tx) => {
						const pos = tx.doc.positionOf(id);
						if (!pos) return false;
						tx.splice(id, text.length - 1, 1);
						const [newId] = tx.insert(pos.parent, pos.index + 1, [{ type: ed.defaultBlockType }]);
						if (newId) tx.select(caret(newId, 0));
						return true;
					});
				}
				return insertText(ed, '\n');
			},
			'mod+enter': (ed) => {
				const id = activeCodeBlockId(ed);
				if (!id) return false;
				return !!ed.transact((tx) => {
					const pos = tx.doc.positionOf(id);
					if (!pos) return false;
					const [newId] = tx.insert(pos.parent, pos.index + 1, [{ type: ed.defaultBlockType }]);
					if (newId) tx.select(caret(newId, 0));
					return true;
				});
			},
			tab: (ed) => {
				if (!activeCodeBlockId(ed)) return false;
				return insertText(ed, '  ');
			},
			backspace: (ed) => {
				const id = activeCodeBlockId(ed);
				const sel = ed.selection;
				if (!id || sel?.kind !== 'range' || !isCollapsed(sel) || sel.anchor.offset !== 0) {
					return false;
				}
				if (ed.doc.lengthOf(id) === 0) {
					ed.transact((tx) => {
						tx.patch(id, { type: ed.defaultBlockType, data: { language: undefined } });
						tx.select(caret(id, 0));
					});
				}
				return true;
			}
		},
		onDestroy: () => {
			grammarListeners.delete(onGrammarLoaded);
		}
	};
};
