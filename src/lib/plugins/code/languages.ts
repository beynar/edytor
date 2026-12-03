import type {
	HighlightTokenClass,
	LanguageDefinition,
	TokenRange,
	TokenizerContext
} from '@tanstack/highlight/core';
import { SvelteMap } from 'svelte/reactivity';
import type { JSONText } from '$lib/utils/json.js';
import type { Snippet } from 'svelte';
import type { CodeHeader } from './header.svelte.js';
import type { LanguageMenu } from './languageMenu.svelte.js';

export type CodeLanguage = {
	id: string;
	label: string;
	grammar?: string;
	load?: () => Promise<readonly LanguageDefinition[]>;
};

type Rule = [RegExp, HighlightTokenClass];
type Spec = {
	cmt?: RegExp;
	kw?: string;
	lit?: string;
	ty?: string;
	ci?: boolean;
	vars?: RegExp;
	bt?: boolean;
	colon?: boolean;
	extra?: Rule[];
};

const W = (s?: string) => (s ? new Set(s.split(' ')) : null);
const C_CMT = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y;
const H_CMT = /#[^\n]*/y;
const STR = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/y;
const STR_BT = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y;
const NUM = /\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)\b/y;
const OP = /[+\-*/%=!<>&|^~?:]+/y;
const IDENT = /[A-Za-z_$][\w$-]*/y;
const LIT = 'true false null undefined NaN Infinity';

const scan = (name: string, s: Spec): LanguageDefinition => {
	const kw = W(s.kw);
	const lit = W(s.lit ?? LIT);
	const ty = W(s.ty);
	const str = s.bt ? STR_BT : STR;
	const rules: Rule[] = [];
	if (s.cmt) rules.push([s.cmt, 'comment']);
	if (s.extra) rules.push(...s.extra);
	rules.push([str, 'string']);
	if (s.vars) rules.push([s.vars, 'variable']);
	rules.push([NUM, 'number']);
	return {
		name,
		tokenize(code) {
			const out: TokenRange[] = [];
			const n = code.length;
			let i = 0;
			while (i < n) {
				if (code.charCodeAt(i) <= 32) {
					i++;
					continue;
				}
				let hit = false;
				for (const [re, cls] of rules) {
					re.lastIndex = i;
					const m = re.exec(code);
					if (m && m[0].length) {
						out.push({ className: cls, start: i, end: (i += m[0].length) });
						hit = true;
						break;
					}
				}
				if (hit) continue;
				IDENT.lastIndex = i;
				const id = IDENT.exec(code);
				if (id) {
					const raw = id[0];
					const w = s.ci ? raw.toLowerCase() : raw;
					const end = i + raw.length;
					let cls: HighlightTokenClass | null = null;
					if (s.colon && code[end] === ':') cls = 'property';
					else if (kw?.has(w)) cls = 'keyword';
					else if (lit?.has(w)) cls = 'literal';
					else if (ty?.has(w)) cls = 'type';
					else if (code[end] === '(') cls = 'function';
					if (cls) out.push({ className: cls, start: i, end });
					i = end;
					continue;
				}
				OP.lastIndex = i;
				const op = OP.exec(code);
				if (op) {
					out.push({ className: 'operator', start: i, end: (i += op[0].length) });
					continue;
				}
				i++;
			}
			return out;
		}
	};
};

const markup = (name: string, extra?: Rule[]): LanguageDefinition => ({
	name,
	tokenize(code) {
		const out: TokenRange[] = [];
		const n = code.length;
		let i = 0;
		let inTag = false;
		const outer: Rule[] = [
			[/<!--[\s\S]*?(?:-->|$)/y, 'comment'],
			...(extra ?? []),
			[/<\/?[A-Za-z][\w:-]*/y, 'tag']
		];
		const inner: Rule[] = [
			[/\/?>/y, 'tag'],
			[STR, 'string'],
			[/[A-Za-z:@_-][\w:.-]*(?=\s*=)/y, 'attr']
		];
		while (i < n) {
			let hit = false;
			for (const [r, cls] of inTag ? inner : outer) {
				r.lastIndex = i;
				const m = r.exec(code);
				if (m && m[0].length) {
					out.push({ className: cls, start: i, end: (i += m[0].length) });
					if (cls === 'tag') inTag = m[0][0] === '<';
					hit = true;
					break;
				}
			}
			if (!hit) i++;
		}
		return out;
	}
});

const JS_KW =
	'async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield';
const TS_KW =
	JS_KW +
	' abstract as asserts declare enum implements interface is keyof namespace override private protected public readonly satisfies type';
const TS_TY = 'any boolean never number object string symbol unknown bigint void Array Map Set Promise Record Partial Required Readonly';

const DEFS: Record<string, () => LanguageDefinition> = {
	jsx: () =>
		scan('jsx', {
			cmt: C_CMT,
			kw: JS_KW,
			ty: TS_TY,
			bt: true,
			extra: [[/<\/?[A-Za-z][\w.-]*/y, 'tag']]
		}),
	ts: () => scan('ts', { cmt: C_CMT, kw: TS_KW, ty: TS_TY, bt: true }),
	shell: () =>
		scan('shell', {
			cmt: H_CMT,
			kw: 'if then else elif fi for while do done case esac in function select until return exit export local readonly unset shift trap source alias',
			vars: /\$(?:\{[^}]*\}|[\w@#?*!-]+)/y,
			bt: true
		}),
	cpp: () =>
		scan('cpp', {
			cmt: C_CMT,
			kw: 'alignas alignof auto break case catch class const constexpr continue default delete do else enum explicit export extern for friend goto if inline mutable namespace new noexcept operator private protected public register return sizeof static struct switch template this throw try typedef typeid typename union using virtual volatile while',
			lit: 'true false nullptr NULL',
			ty: 'bool char char8_t char16_t char32_t double float int long short signed unsigned void wchar_t size_t string vector map',
			extra: [[/#\s*[a-z]+/y, 'meta']]
		}),
	css: () =>
		scan('css', {
			cmt: /\/\*[\s\S]*?(?:\*\/|$)/y,
			extra: [
				[/@[a-z-]+/y, 'keyword'],
				[/--[\w-]+/y, 'variable'],
				[/#[0-9a-fA-F]{3,8}\b/y, 'number'],
				[/[a-z-]+(?=\s*:)/y, 'property'],
				[/[.#][A-Za-z_-][\w-]*/y, 'selector'],
				[/\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|fr|s|ms|deg)\b/y, 'number']
			]
		}),
	diff: () => ({
		name: 'diff',
		tokenize(code) {
			const c = code[0];
			if (c === '+' && code[1] !== '+') return [{ className: 'inserted', start: 0, end: code.length }];
			if (c === '-' && code[1] !== '-') return [{ className: 'deleted', start: 0, end: code.length }];
			if (c === '@' && code[1] === '@') return [{ className: 'meta', start: 0, end: code.length }];
			return [];
		}
	}),
	dockerfile: () =>
		scan('dockerfile', {
			cmt: H_CMT,
			ci: true,
			kw: 'from run cmd label maintainer expose env add copy entrypoint volume user workdir arg onbuild stopsignal healthcheck shell as',
			vars: /\$(?:\{[^}]*\}|\w+)/y
		}),
	go: () =>
		scan('go', {
			cmt: C_CMT,
			kw: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
			lit: 'true false nil iota',
			ty: 'any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr',
			bt: true
		}),
	html: () => markup('html'),
	json: () =>
		scan('json', {
			lit: 'true false null',
			extra: [[/"(?:\\.|[^"\\])*"(?=\s*:)/y, 'property']]
		}),
	markdown: () => ({
		name: 'markdown',
		tokenize(code) {
			if (/^#{1,6}\s/.test(code)) return [{ className: 'heading', start: 0, end: code.length }];
			if (/^>\s?/.test(code)) return [{ className: 'comment', start: 0, end: code.length }];
			const out: TokenRange[] = [];
			const rules: Rule[] = [
				[/`[^`]+`/y, 'code-inline'],
				[/https?:\/\/\S+|\[[^\]]+\]\([^)]+\)/y, 'link'],
				[/\*\*[^*]+\*\*|__[^_]+__/y, 'keyword']
			];
			for (let i = 0; i < code.length; ) {
				let hit = false;
				for (const [r, cls] of rules) {
					r.lastIndex = i;
					const m = r.exec(code);
					if (m && m[0].length) {
						out.push({ className: cls, start: i, end: (i += m[0].length) });
						hit = true;
						break;
					}
				}
				if (!hit) i++;
			}
			return out;
		}
	}),
	mermaid: () =>
		scan('mermaid', {
			cmt: /%%[^\n]*/y,
			kw: 'graph flowchart sequenceDiagram classDiagram stateDiagram erDiagram gantt pie gitGraph mindmap timeline subgraph end participant actor loop alt else opt note over activate deactivate class style linkStyle click direction',
			extra: [[/-->|---|-\.-|==>|<--/y, 'operator']]
		}),
	php: () =>
		scan('php', {
			cmt: /\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y,
			kw: 'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty endfor endforeach endif endswitch endwhile enum eval exit extends final finally fn for foreach function global goto if implements include instanceof interface isset list match namespace new or print private protected public readonly require return static switch throw trait try unset use var while xor yield',
			lit: 'true false null TRUE FALSE NULL',
			vars: /\$[A-Za-z_]\w*/y
		}),
	python: () =>
		scan('python', {
			cmt: H_CMT,
			kw: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case',
			lit: 'True False None',
			ty: 'int float str bool list dict set tuple bytes object any',
			extra: [[/@[A-Za-z_][\w.]*/y, 'meta']]
		}),
	sql: () =>
		scan('sql', {
			cmt: /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y,
			ci: true,
			kw: 'select from where insert into values update set delete create alter drop table index view join inner left right full outer on as distinct order group by having limit offset union all and or not in is null like between exists case when then else end primary foreign key references default unique check constraint begin commit rollback',
			lit: 'true false null',
			ty: 'int integer bigint smallint text varchar char boolean bool date timestamp float double numeric decimal json jsonb uuid blob'
		}),
	svelte: () => markup('svelte', [[/\{[#/:@][a-z]+|\}/y, 'keyword']]),
	toml: () =>
		scan('toml', {
			cmt: H_CMT,
			lit: 'true false',
			colon: false,
			extra: [
				[/\[+[^\]]+\]+/y, 'tag'],
				[/[A-Za-z0-9_-]+(?=\s*=)/y, 'property']
			]
		}),
	vue: () => markup('vue', [[/\{\{|\}\}/y, 'keyword']]),
	yaml: () =>
		scan('yaml', {
			cmt: H_CMT,
			lit: 'true false null yes no ~',
			colon: true,
			extra: [[/^---$|^\.\.\.$/y, 'meta']]
		})
};

const lang = (id: string, label: string, grammar = id): CodeLanguage => ({
	id,
	label,
	grammar,
	load: () => new Promise((r) => setTimeout(() => r([DEFS[grammar]!()]), 0))
});

const jsxDef = DEFS.jsx!();

export const CODE_LANGUAGES: readonly CodeLanguage[] = [
	{ id: 'plaintext', label: 'Plain text' },
	lang('bash', 'Bash', 'shell'),
	lang('cpp', 'C++'),
	lang('css', 'CSS'),
	lang('diff', 'Diff'),
	lang('docker', 'Docker', 'dockerfile'),
	lang('go', 'Go'),
	lang('html', 'HTML'),
	{ id: 'javascript', label: 'JavaScript', grammar: 'jsx', load: async () => [jsxDef] },
	lang('json', 'JSON'),
	lang('markdown', 'Markdown'),
	lang('mermaid', 'Mermaid'),
	lang('php', 'PHP'),
	lang('python', 'Python'),
	lang('sql', 'SQL'),
	lang('svelte', 'Svelte'),
	lang('toml', 'TOML'),
	lang('typescript', 'TypeScript', 'ts'),
	lang('vue', 'Vue'),
	lang('xml', 'XML', 'html'),
	lang('yaml', 'YAML')
];

const grammars = new SvelteMap<string, LanguageDefinition>([[jsxDef.name, jsxDef]]);
const loading = new Map<string, Promise<void>>();

const ctx: TokenizerContext = {
	hasLanguage: (name) => grammars.has(name),
	tokenize: (code, name) => [...(grammars.get(name)?.tokenize(code, ctx) ?? [])]
};

export const loadCodeLanguage = (language: CodeLanguage): Promise<void> => {
	const { grammar, load } = language;
	if (!grammar || !load || grammars.has(grammar)) return Promise.resolve();
	let pending = loading.get(grammar);
	if (!pending) {
		pending = load().then(
			(defs) => {
				for (const d of defs) grammars.set(d.name, d);
			},
			() => void loading.delete(grammar)
		);
		loading.set(grammar, pending);
	}
	return pending;
};

export const tokenizeCode = (code: string, language: CodeLanguage | undefined): JSONText[] => {
	const grammar = language?.grammar;
	const def = grammar ? grammars.get(grammar) : undefined;
	if (!def) {
		if (language) void loadCodeLanguage(language);
		return [{ text: code }];
	}
	const ranges = def.tokenize(code, ctx);
	if (!ranges.length) return [{ text: code }];
	const out: JSONText[] = [];
	let at = 0;
	for (const r of ranges) {
		if (r.start < at || r.end <= r.start) continue;
		if (r.start > at) out.push({ text: code.slice(at, r.start) });
		out.push({ text: code.slice(r.start, r.end), marks: { codeToken: r.className } });
		at = r.end;
	}
	if (at < code.length) out.push({ text: code.slice(at) });
	return out;
};

export type CodePluginOptions = {
	languages?: readonly CodeLanguage[];
	defaultLanguage?: string;
	header?: Snippet<[CodeHeader]>;
	menu?: Snippet<[LanguageMenu]>;
};

export type CodeSettings = {
	languages: readonly CodeLanguage[];
	defaultLanguage: string;
	header?: Snippet<[CodeHeader]>;
	menu?: Snippet<[LanguageMenu]>;
};

export const DEFAULT_CODE_SETTINGS: CodeSettings = {
	languages: CODE_LANGUAGES,
	defaultLanguage: 'javascript'
};

export const languageOf = (
	data: Record<string, unknown> | undefined,
	settings: Pick<CodeSettings, 'defaultLanguage'>
): string => (typeof data?.language === 'string' && data.language ? data.language : settings.defaultLanguage);
