/**
 * The theme, validated and serialized.
 *
 * A theme reaches the page twice: as CSS text written into the surface's HTML
 * before it loads (`injectInitTheme`, so the first frame already has the right
 * background), and as values the running surface sets on its root
 * (`host.theme`). Both go through `resolveTheme`, which keeps only values that
 * pass a strict character whitelist. A value that could close the `<style>`
 * element, open a rule, start a comment or load a URL never reaches the page:
 * it is dropped and the default is used.
 *
 * Pure TypeScript: the host and the surface both import it.
 */
import type { EdytorTheme, ResolvedThemeVars, ThemeScheme } from './protocol.js';

export const INIT_THEME_PLACEHOLDER = '/*__EDYTOR_INIT_THEME__*/';
export const INIT_CLASS_PLACEHOLDER = '__EDYTOR_INIT_CLASS__';

type Palette = Readonly<Record<string, string>>;

/** The surface's tokens (the names `registry/edytor/chrome/tokens.css` reads). */
const LIGHT: Palette = {
	'--background': '#ffffff',
	'--foreground': '#2c2c2b',
	'--popover': '#ffffff',
	'--muted': '#f5f5f4',
	'--muted-foreground': '#6f6e69',
	'--accent': '#f0efed',
	'--border': '#e6e5e2',
	'--ring': '#2383e2',
	'--primary': '#2383e2',
	'--destructive': '#d4443b'
};

const DARK: Palette = {
	'--background': '#191919',
	'--foreground': '#e6e6e5',
	'--popover': '#252525',
	'--muted': '#262626',
	'--muted-foreground': '#9b9a97',
	'--accent': '#2f2f2f',
	'--border': '#373737',
	'--ring': '#4c9eeb',
	'--primary': '#4c9eeb',
	'--destructive': '#f0655d'
};

const COLOR_TOKENS: Readonly<Record<string, string>> = {
	muted: '--muted',
	mutedForeground: '--muted-foreground',
	accent: '--accent',
	border: '--border',
	ring: '--ring',
	primary: '--primary',
	destructive: '--destructive',
	popover: '--popover'
};

const VAR_NAME = /^--[A-Za-z0-9_-]{1,64}$/;
const VALUE_CHARS = /^[A-Za-z0-9 #%.,()'"+*/_-]+$/;
const FORBIDDEN = /\/\*|\*\/|url\s*\(|expression\s*\(|image(-set)?\s*\(|src\s*\(|attr\s*\(/i;
const FAMILY = /^[A-Za-z0-9 _-]{1,64}$/;
const FONT_DATA =
	/^data:(font\/(woff2|woff|ttf|otf)|application\/(font-woff2?|x-font-(ttf|otf|woff)|octet-stream));base64,[A-Za-z0-9+/]+={0,2}$/;
const FONT_URL = /^https:\/\/[A-Za-z0-9._~%?=&+:,/-]{1,2048}$/;
const FONT_WEIGHT = /^(normal|bold|[1-9]00( [1-9]00)?)$/;

const MAX_VALUE = 512;
const MAX_VARS = 256;
const MAX_FONT_BYTES = 4 * 1024 * 1024;

const balanced = (value: string): boolean => {
	let depth = 0;
	let quote = '';
	for (const ch of value) {
		if (quote) {
			if (ch === quote) quote = '';
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '(') depth++;
		else if (ch === ')' && --depth < 0) return false;
	}
	return depth === 0 && !quote;
};

/**
 * A CSS value safe to write into a `<style>` element, or `null`. Allowed:
 * letters, digits, spaces and `# % . , ( ) ' " + * / _ -`, with quotes and
 * parentheses balanced. Never allowed: `<`, `>`, `{`, `}`, `;`, `:`, `\`, `@`,
 * `!`, a comment, a line break, `url(` and the other functions that load.
 */
export const sanitizeCssValue = (value: unknown): string | null => {
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (typeof value !== 'string') return null;
	const text = value.trim();
	if (!text || text.length > MAX_VALUE) return null;
	if (!VALUE_CHARS.test(text) || FORBIDDEN.test(text) || !balanced(text)) return null;
	return text;
};

/** A CSS custom property name (`--like-this`), or `null`. */
export const sanitizeCssVarName = (name: unknown): string | null =>
	typeof name === 'string' && VAR_NAME.test(name) ? name : null;

const px = (value: unknown, min: number, max: number): string | null =>
	typeof value === 'number' && Number.isFinite(value)
		? `${Math.min(max, Math.max(min, Math.round(value * 100) / 100))}px`
		: null;

const sanitizeFont = (font: unknown): ResolvedThemeVars['fonts'][number] | null => {
	if (typeof font !== 'object' || font === null) return null;
	const { family, src, weight, style } = font as Record<string, unknown>;
	if (typeof family !== 'string' || !FAMILY.test(family) || typeof src !== 'string') return null;
	if (src.length > MAX_FONT_BYTES || !(FONT_DATA.test(src) || FONT_URL.test(src))) return null;
	const w = String(weight ?? 'normal');
	return {
		family: family.trim(),
		src,
		weight: FONT_WEIGHT.test(w) ? w : 'normal',
		style: style === 'italic' ? 'italic' : 'normal'
	};
};

/**
 * Validate a theme and fill in the scheme's defaults. Every value that fails the
 * sanitizer is dropped, so the result is safe to serialize and to send.
 */
export const resolveTheme = (theme: EdytorTheme | null | undefined = {}): ResolvedThemeVars => {
	const input = theme ?? {};
	const scheme: ThemeScheme = input.scheme === 'dark' ? 'dark' : 'light';
	const vars: Record<string, string> = { ...(scheme === 'dark' ? DARK : LIGHT) };
	const set = (name: string, value: unknown) => {
		const clean = sanitizeCssValue(value);
		if (clean !== null) vars[name] = clean;
	};

	set('--background', input.background);
	set('--foreground', input.foreground);
	const colors = (input.colors ?? {}) as Record<string, unknown>;
	for (const key of Object.keys(COLOR_TOKENS)) set(COLOR_TOKENS[key]!, colors[key]);
	set('--edytor-rn-font', input.typography?.fontFamily ?? input.fontFamily);
	set('--edytor-rn-mono', input.typography?.monoFontFamily ?? input.monoFontFamily);
	const size = px(input.typography?.fontSize ?? input.fontSize, 8, 64);
	if (size) vars['--edytor-rn-font-size'] = size;
	const radius = px(input.radius?.md, 0, 64);
	if (radius) vars['--radius'] = radius;
	const padX = px(input.paddingHorizontal ?? input.spacing?.lg, 0, 256);
	if (padX) vars['--edytor-rn-pad-x'] = padX;
	const padY = px(input.paddingVertical ?? input.spacing?.lg, 0, 256);
	if (padY) vars['--edytor-rn-pad-y'] = padY;

	let count = 0;
	for (const [rawName, value] of Object.entries(input.vars ?? {})) {
		if (count++ >= MAX_VARS) break;
		const name = sanitizeCssVarName(rawName);
		if (name) set(name, value);
	}

	const fonts = (Array.isArray(input.fonts) ? input.fonts : [])
		.slice(0, 16)
		.map(sanitizeFont)
		.filter((font): font is ResolvedThemeVars['fonts'][number] => font !== null);

	return {
		scheme,
		background: vars['--background']!,
		foreground: vars['--foreground']!,
		vars,
		fonts
	};
};

/**
 * Whether a resolved theme is exactly what `resolveTheme` could have produced.
 * The surface checks what it receives with it: a host is trusted, a bridge is
 * not a reason to skip the check.
 */
export const isResolvedTheme = (theme: unknown): theme is ResolvedThemeVars => {
	if (typeof theme !== 'object' || theme === null) return false;
	const t = theme as Record<string, unknown>;
	if (t.scheme !== 'light' && t.scheme !== 'dark') return false;
	if (sanitizeCssValue(t.background) !== t.background) return false;
	if (sanitizeCssValue(t.foreground) !== t.foreground) return false;
	if (typeof t.vars !== 'object' || t.vars === null || !Array.isArray(t.fonts)) return false;
	const entries = Object.entries(t.vars as Record<string, unknown>);
	if (entries.length > MAX_VARS || t.fonts.length > 16) return false;
	for (const [name, value] of entries) {
		if (!sanitizeCssVarName(name) || sanitizeCssValue(value) !== value) return false;
	}
	return t.fonts.every((font) => {
		const clean = sanitizeFont(font);
		const f = font as Record<string, unknown>;
		return (
			!!clean &&
			clean.family === f.family &&
			clean.src === f.src &&
			clean.weight === f.weight &&
			clean.style === f.style
		);
	});
};

/** The `@font-face` rules of a resolved theme. */
export const fontFaceCss = (theme: ResolvedThemeVars): string =>
	theme.fonts
		.map(
			(font) =>
				`@font-face{font-family:"${font.family}";src:url("${font.src}");` +
				`font-weight:${font.weight};font-style:${font.style};font-display:swap}`
		)
		.join('');

/**
 * The CSS a resolved theme stands for: the variables on the page root and on
 * the editor's wrapper, the page background, `color-scheme` and the fonts.
 * It contains no `<` and no `}` it did not write itself.
 */
export const themeCss = (theme: ResolvedThemeVars): string => {
	const declarations = Object.keys(theme.vars)
		.sort()
		.map((name) => `${name}:${theme.vars[name]}`)
		.join(';');
	const css =
		`:root,:root .edytor-notion.edytor-notion{color-scheme:${theme.scheme};${declarations}}` +
		`html,body{background:${theme.background};color:${theme.foreground}}` +
		fontFaceCss(theme);
	// The sanitizer already excludes these; a theme that still holds one is not written at all.
	return /<|\\|@(?!font-face\{)/.test(css) ? '' : css;
};

const sameRecord = (
	a: Readonly<Record<string, unknown>> | undefined,
	b: Readonly<Record<string, unknown>> | undefined
): boolean => {
	if (a === b) return true;
	if (!a || !b) return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const k of ka) if (a[k] !== b[k]) return false;
	return true;
};

/**
 * Fast structural equality for `EdytorTheme`: never runs `JSON.stringify` on
 * multi-megabyte base64 font payloads during React renders.
 */
export const sameTheme = (
	a: EdytorTheme | null | undefined,
	b: EdytorTheme | null | undefined
): boolean => {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.scheme !== b.scheme ||
		a.background !== b.background ||
		a.foreground !== b.foreground ||
		a.fontFamily !== b.fontFamily ||
		a.monoFontFamily !== b.monoFontFamily ||
		a.fontSize !== b.fontSize ||
		a.paddingHorizontal !== b.paddingHorizontal ||
		a.paddingVertical !== b.paddingVertical
	)
		return false;
	if (
		!sameRecord(a.colors, b.colors) ||
		!sameRecord(a.spacing, b.spacing) ||
		!sameRecord(a.radius, b.radius) ||
		!sameRecord(a.typography, b.typography) ||
		!sameRecord(a.vars, b.vars)
	)
		return false;
	const fa = a.fonts;
	const fb = b.fonts;
	if (fa === fb) return true;
	if (!fa || !fb || fa.length !== fb.length) return false;
	for (let i = 0; i < fa.length; i++) {
		const x = fa[i]!;
		const y = fb[i]!;
		if (
			x !== y &&
			(x.family !== y.family || x.weight !== y.weight || x.style !== y.style || x.src !== y.src)
		)
			return false;
	}
	return true;
};

/**
 * Write a theme into a surface's HTML string before it is loaded: the CSS into
 * the `<style id="edytor-init-theme">` placeholder and the scheme's class onto
 * `<html>`. The page then paints its first frame with the right background.
 */
export const injectInitTheme = (html: string, theme: EdytorTheme | ResolvedThemeVars): string => {
	const resolved = isResolvedTheme(theme) ? theme : resolveTheme(theme as EdytorTheme);
	const css = themeCss(resolved);
	// A function replacement: `$&` and its kin in the CSS are never read as patterns.
	return html
		.replace(INIT_THEME_PLACEHOLDER, () => css)
		.replace(INIT_CLASS_PLACEHOLDER, () => (resolved.scheme === 'dark' ? 'dark' : 'light'));
};

/** Change the CSP before any surface script can run. Never interpolate unescaped markup. */
export const withSurfaceCsp = (html: string, policy?: string): string => {
	if (policy === undefined) return html;
	const csp =
		policy === 'offline'
			? "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"
			: policy.trim();
	const tag = /<meta http-equiv="Content-Security-Policy" content="[^"]*">/i;
	if (!csp || !tag.test(html))
		throw new Error('The surface must contain a Content-Security-Policy meta tag');
	const escaped = csp
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
	return html.replace(
		tag,
		() => '<meta http-equiv="Content-Security-Policy" content="' + escaped + '">'
	);
};
