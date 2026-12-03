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
// Compact spec: [cmtKind, kw, lit, ty, flags, extra]
// cmtKind: 0=none, 1=C(//+/*), 2=hash(#), 3=sql(--+/*), 4=css(/*), 5=php(//+#+/*), 6=mermaid(%%)
// flags: bit 1=backtick strings, bit 2=case-insensitive kw, bit 4=key:property, bit 8=$vars
type Spec = [number, string?, string?, string?, number?, Rule[]?];

const CMTS: (RegExp | null)[] = [
	null,
	/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y,
	/#[^\n]*/y,
	/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y,
	/\/\*[\s\S]*?(?:\*\/|$)/y,
	/\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y,
	/%%[^\n]*/y
];
const STR = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/y;
const STR_BT = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y;
const NUM = /\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)\b/y;
const OP = /[+\-*/%=!<>&|^~?:]+/y;
const IDENT = /[A-Za-z_$][\w$-]*/y;
const VAR_RE = /\$(?:\{[^}]*\}|[\w@#?*!-]+)/y;
const LIT = 'true false null undefined NaN Infinity';

const W = (s?: string) => (s ? new Set(s.split(' ')) : null);

const scan = (name: string, [cmt, kwS, litS, tyS, flags = 0, extra]: Spec): LanguageDefinition => {
	const kw = W(kwS);
	const lit = W(litS ?? LIT);
	const ty = W(tyS);
	const ci = !!(flags & 2);
	const colon = !!(flags & 4);
	const rules: Rule[] = [];
	if (CMTS[cmt]) rules.push([CMTS[cmt]!, 'comment']);
	if (extra) rules.push(...extra);
	rules.push([flags & 1 ? STR_BT : STR, 'string']);
	if (flags & 8) rules.push([VAR_RE, 'variable']);
	rules.push([NUM, 'number']);
	return {
		name,
		tokenize(code) {
			const out: TokenRange[] = [];
			for (let i = 0, n = code.length; i < n; ) {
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
					const w = ci ? id[0].toLowerCase() : id[0];
					const end = i + id[0].length;
					const cls: HighlightTokenClass | null =
						colon && code[end] === ':'
							? 'property'
							: kw?.has(w)
								? 'keyword'
								: lit?.has(w)
									? 'literal'
									: ty?.has(w)
										? 'type'
										: code[end] === '('
											? 'function'
											: null;
					if (cls) out.push({ className: cls, start: i, end });
					i = end;
					continue;
				}
				OP.lastIndex = i;
				const op = OP.exec(code);
				if (op) out.push({ className: 'operator', start: i, end: (i += op[0].length) });
				else i++;
			}
			return out;
		}
	};
};

const markup = (name: string, extra?: Rule[]): LanguageDefinition => ({
	name,
	tokenize(code) {
		const out: TokenRange[] = [];
		const outer: Rule[] = [
			[/<!--[\s\S]*?(?:-->|$)/y, 'comment'],
			...(extra ?? []),
			[/<\/?[A-Za-z][\w:-]*/y, 'tag']
		];
		const inner: Rule[] = [[/\/?>/y, 'tag'], [STR, 'string'], [/[A-Za-z:@_-][\w:.-]*(?=\s*=)/y, 'attr']];
		for (let i = 0, n = code.length, inTag = false; i < n; ) {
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

const C_KW = 'break case catch class const continue default delete do else enum export for if in new private protected public return static switch this throw try while';
const JS_KW = C_KW + ' async await debugger extends finally from function import instanceof let of super typeof var void with yield';
const TS_KW = JS_KW + ' abstract as asserts declare implements interface is keyof namespace override readonly satisfies type';
const TS_TY = 'any boolean never number object string symbol unknown bigint void Array Map Set Promise Record';

const SPECS: Record<string, Spec> = {
	jsx: [1, JS_KW, , TS_TY, 1, [[/<\/?[A-Za-z][\w.-]*/y, 'tag']]],
	ts: [1, TS_KW, , TS_TY, 1],
	shell: [2, 'if then else elif fi for while do done case esac in function select until return exit export local readonly unset shift trap source alias', , , 9],
	cpp: [1, C_KW + ' auto constexpr extern friend goto inline mutable namespace noexcept operator sizeof struct template typename union using virtual volatile', 'true false nullptr NULL', 'bool char double float int long short signed unsigned void size_t string vector map', 0, [[/#\s*[a-z]+/y, 'meta']]],
	css: [4, , , , 0, [[/@[a-z-]+/y, 'keyword'], [/--[\w-]+/y, 'variable'], [/#[0-9a-fA-F]{3,8}\b/y, 'number'], [/[a-z-]+(?=\s*:)/y, 'property'], [/[.#][A-Za-z_-][\w-]*/y, 'selector'], [/\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|fr|s|ms|deg)\b/y, 'number']]],
	dockerfile: [2, 'from run cmd label expose env add copy entrypoint volume user workdir arg onbuild healthcheck shell as', , , 10],
	go: [1, 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var', 'true false nil iota', 'any bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint32 uint64 uintptr', 1],
	json: [0, , 'true false null', , 0, [[/"(?:\\.|[^"\\])*"(?=\s*:)/y, 'property']]],
	mermaid: [6, 'graph flowchart sequenceDiagram classDiagram stateDiagram erDiagram gantt pie gitGraph subgraph end participant actor loop alt else opt note over class style direction', , , 0, [[/-->|---|-\.-|==>|<--/y, 'operator']]],
	php: [5, C_KW + ' abstract array as echo elseif final finally fn foreach function global implements include instanceof interface isset match namespace or print readonly require trait unset use var xor yield', 'true false null', , 8],
	python: [2, 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case', 'True False None', 'int float str bool list dict set tuple bytes object any', 0, [[/@[A-Za-z_][\w.]*/y, 'meta']]],
	sql: [3, 'select from where insert into values update set delete create alter drop table index view join inner left right full outer on as distinct order group by having limit offset union all and or not in is null like between exists case when then else end primary foreign key references default unique check begin commit rollback', 'true false null', 'int integer bigint text varchar char boolean bool date timestamp float numeric decimal json jsonb uuid', 2],
	toml: [2, , 'true false', , 0, [[/\[+[^\]]+\]+/y, 'tag'], [/[A-Za-z0-9_-]+(?=\s*=)/y, 'property']]],
	yaml: [2, , 'true false null yes no ~', , 4, [[/^---$|^\.\.\.$/y, 'meta']]]
};

const buildDef = (g: string): LanguageDefinition => {
	if (g === 'html') return markup('html');
	if (g === 'svelte') return markup('svelte', [[/\{[#/:@][a-z]+|\}/y, 'keyword']]);
	if (g === 'vue') return markup('vue', [[/\{\{|\}\}/y, 'keyword']]);
	if (g === 'diff')
		return {
			name: g,
			tokenize: (c) =>
				c[0] === '+' && c[1] !== '+'
					? [{ className: 'inserted', start: 0, end: c.length }]
					: c[0] === '-' && c[1] !== '-'
						? [{ className: 'deleted', start: 0, end: c.length }]
						: c[0] === '@' && c[1] === '@'
							? [{ className: 'meta', start: 0, end: c.length }]
							: []
		};
	if (g === 'markdown')
		return {
			name: g,
			tokenize(c) {
				if (/^#{1,6}\s/.test(c)) return [{ className: 'heading', start: 0, end: c.length }];
				if (/^>\s?/.test(c)) return [{ className: 'comment', start: 0, end: c.length }];
				const out: TokenRange[] = [];
				const rs: Rule[] = [
					[/`[^`]+`/y, 'code-inline'],
					[/https?:\/\/\S+|\[[^\]]+\]\([^)]+\)/y, 'link'],
					[/\*\*[^*]+\*\*|__[^_]+__/y, 'keyword']
				];
				for (let i = 0; i < c.length; ) {
					let hit = false;
					for (const [r, cls] of rs) {
						r.lastIndex = i;
						const m = r.exec(c);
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
		};
	return scan(g, SPECS[g]!);
};

const jsxDef = buildDef('jsx');

const ROWS: readonly [string, string, string?][] = [
	['plaintext', 'Plain text'],
	['bash', 'Bash', 'shell'],
	['cpp', 'C++', 'cpp'],
	['css', 'CSS', 'css'],
	['diff', 'Diff', 'diff'],
	['docker', 'Docker', 'dockerfile'],
	['go', 'Go', 'go'],
	['html', 'HTML', 'html'],
	['javascript', 'JavaScript', 'jsx'],
	['json', 'JSON', 'json'],
	['markdown', 'Markdown', 'markdown'],
	['mermaid', 'Mermaid', 'mermaid'],
	['php', 'PHP', 'php'],
	['python', 'Python', 'python'],
	['sql', 'SQL', 'sql'],
	['svelte', 'Svelte', 'svelte'],
	['toml', 'TOML', 'toml'],
	['typescript', 'TypeScript', 'ts'],
	['vue', 'Vue', 'vue'],
	['xml', 'XML', 'html'],
	['yaml', 'YAML', 'yaml']
];

export const CODE_LANGUAGES: readonly CodeLanguage[] = ROWS.map(([id, label, grammar]) =>
	!grammar
		? { id, label }
		: id === 'javascript'
			? { id, label, grammar, load: async () => [jsxDef] }
			: { id, label, grammar, load: () => new Promise((r) => setTimeout(() => r([buildDef(grammar)]), 0)) }
);

const grammars = new SvelteMap<string, LanguageDefinition>([[jsxDef.name, jsxDef]]);
const loading = new Map<string, Promise<void>>();

const ctx: TokenizerContext = {
	hasLanguage: (n) => grammars.has(n),
	tokenize: (c, n) => [...(grammars.get(n)?.tokenize(c, ctx) ?? [])]
};

export const loadCodeLanguage = (language: CodeLanguage): Promise<void> => {
	const { grammar, load } = language;
	if (!grammar || !load || grammars.has(grammar)) return Promise.resolve();
	let p = loading.get(grammar);
	if (!p) {
		p = load().then(
			(defs) => {
				for (const d of defs) grammars.set(d.name, d);
			},
			() => void loading.delete(grammar)
		);
		loading.set(grammar, p);
	}
	return p;
};

export const tokenizeCode = (code: string, language: CodeLanguage | undefined): JSONText[] => {
	const g = language?.grammar;
	const def = g ? grammars.get(g) : undefined;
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
