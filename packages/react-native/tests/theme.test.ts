import { describe, expect, it } from 'vitest';
import { SURFACE_CORE_HTML } from '../src/generated/surfaceCoreHtml.js';
import { SURFACE_FULL_HTML } from '../src/generated/surfaceFullHtml.js';
import {
	INIT_CLASS_PLACEHOLDER,
	INIT_THEME_PLACEHOLDER,
	injectInitTheme,
	isResolvedTheme,
	resolveTheme,
	sanitizeCssValue,
	sanitizeCssVarName,
	themeCss
} from '../src/theme.js';

/** What a hostile theme value tries: leave the declaration, the rule, the element, or load something. */
const ATTACKS = [
	'</style><script>alert(1)</script>',
	'red;} body{display:none',
	'red} *{background:url(https://evil.example/x)}',
	'url(https://evil.example/track.png)',
	'URL (  "https://evil.example" )',
	'image-set("https://evil.example/a.png" 1x)',
	'expression(alert(1))',
	'attr(data-x)',
	'red/*',
	'*/ red',
	'red\n}',
	'red\\3c script',
	'@import "https://evil.example/x.css"',
	'red !important',
	'javascript:alert(1)',
	'"unbalanced',
	"'unbalanced",
	'rgb(0,0,0',
	'rgb(0,0,0))',
	'<img src=x onerror=alert(1)>',
	`re${String.fromCharCode(0x2028)}d`,
	'a'.repeat(513),
	'',
	'   '
];

describe('sanitizeCssValue', () => {
	it('keeps ordinary colours, lengths and font stacks', () => {
		for (const value of [
			'#fff',
			'#1a2b3c80',
			'red',
			'rgb(12, 34, 56)',
			'rgba(0,0,0,0.5)',
			'hsl(210 40% 96.1%)',
			'oklch(0.7 0.1 200 / 50%)',
			'16px',
			'1.5',
			'-apple-system, "Segoe UI", Roboto, sans-serif',
			"'SF Mono', Menlo, monospace",
			'calc(100% - 2 * 16px)'
		])
			expect(sanitizeCssValue(value), value).toBe(value);
		expect(sanitizeCssValue('  red  ')).toBe('red');
		expect(sanitizeCssValue(14)).toBe('14');
	});

	it('refuses every value that could leave its declaration or load something', () => {
		for (const value of ATTACKS) expect(sanitizeCssValue(value), JSON.stringify(value)).toBeNull();
		for (const value of [null, undefined, {}, [], true, NaN, Infinity, () => 'red'])
			expect(sanitizeCssValue(value)).toBeNull();
	});

	it('takes only custom property names', () => {
		expect(sanitizeCssVarName('--notion-radius')).toBe('--notion-radius');
		for (const name of [
			'color',
			'-x',
			'--',
			'--a b',
			'--a;b',
			'--a}',
			'--a:b',
			`--${'a'.repeat(65)}`,
			3
		])
			expect(sanitizeCssVarName(name)).toBeNull();
	});
});

describe('resolveTheme', () => {
	it('defaults to the light palette, and to the dark one for a dark scheme', () => {
		const light = resolveTheme();
		const dark = resolveTheme({ scheme: 'dark' });
		expect(light.scheme).toBe('light');
		expect(light.background).toBe('#ffffff');
		expect(dark.scheme).toBe('dark');
		expect(dark.background).toBe('#191919');
		expect(dark.vars['--foreground']).toBe(dark.foreground);
		expect(resolveTheme(null)).toEqual(light);
	});

	it('maps the named colours and sizes onto the surface tokens', () => {
		const theme = resolveTheme({
			background: '#101010',
			foreground: 'rgb(250, 250, 250)',
			colors: { primary: '#ff0066', mutedForeground: '#888' },
			fontFamily: '"Inter", sans-serif',
			fontSize: 17,
			paddingHorizontal: 20,
			paddingVertical: 12.345,
			vars: { '--notion-radius': '10px' }
		});
		expect(theme.vars).toMatchObject({
			'--background': '#101010',
			'--foreground': 'rgb(250, 250, 250)',
			'--primary': '#ff0066',
			'--muted-foreground': '#888',
			'--edytor-rn-font': '"Inter", sans-serif',
			'--edytor-rn-font-size': '17px',
			'--edytor-rn-pad-x': '20px',
			'--edytor-rn-pad-y': '12.35px',
			'--notion-radius': '10px'
		});
	});

	it('drops a hostile value and keeps the default it would have replaced', () => {
		for (const attack of ATTACKS) {
			const theme = resolveTheme({
				scheme: 'dark',
				background: attack,
				colors: { primary: attack },
				fontFamily: attack,
				vars: { '--x': attack, [`--y;}${attack}`]: 'red', 'not-a-var': 'red' }
			});
			expect(theme.background).toBe('#191919');
			expect(theme.vars['--primary']).toBe('#4c9eeb');
			expect(theme.vars['--edytor-rn-font']).toBeUndefined();
			expect(Object.keys(theme.vars).every((name) => /^--[A-Za-z0-9_-]+$/.test(name))).toBe(true);
			expect(theme.vars['--x']).toBeUndefined();
			expect(isResolvedTheme(theme)).toBe(true);
		}
	});

	it('clamps sizes and ignores what is not a number', () => {
		expect(resolveTheme({ fontSize: 1000 }).vars['--edytor-rn-font-size']).toBe('64px');
		expect(resolveTheme({ fontSize: -5 }).vars['--edytor-rn-font-size']).toBe('8px');
		const theme = resolveTheme({ fontSize: '16px;}' as unknown as number });
		expect(theme.vars['--edytor-rn-font-size']).toBeUndefined();
	});

	it('takes a font only as a base64 data URL or an https URL', () => {
		const data = 'data:font/woff2;base64,d09GMgABAAAAAA==';
		const theme = resolveTheme({
			fonts: [
				{ family: 'Inter', src: data, weight: 600, style: 'italic' },
				{ family: 'Remote', src: 'https://fonts.example.com/a.woff2?v=1' },
				{ family: 'Http', src: 'http://fonts.example.com/a.woff2' },
				{ family: 'Js', src: 'javascript:alert(1)' },
				{ family: 'Break', src: 'https://x.example/a.woff2");}body{display:none}' },
				{ family: 'Svg', src: 'data:image/svg+xml;base64,PHN2Zz4=' },
				{ family: 'Bad";}*{x:y', src: data },
				{ family: 'Weight', src: data, weight: '400;}' }
			]
		});
		expect(theme.fonts.map((font) => font.family)).toEqual(['Inter', 'Remote', 'Weight']);
		expect(theme.fonts[0]).toEqual({ family: 'Inter', src: data, weight: '600', style: 'italic' });
		expect(theme.fonts[2]?.weight).toBe('normal');
	});
});

describe('isResolvedTheme', () => {
	it('refuses a theme that did not pass the sanitizer', () => {
		const good = resolveTheme({ scheme: 'dark' });
		expect(isResolvedTheme(good)).toBe(true);
		expect(isResolvedTheme({ ...good, background: 'red;}' })).toBe(false);
		expect(isResolvedTheme({ ...good, scheme: 'sepia' })).toBe(false);
		expect(isResolvedTheme({ ...good, vars: { ...good.vars, '--x': 'url(a)' } })).toBe(false);
		expect(isResolvedTheme({ ...good, vars: { ...good.vars, 'x}': 'red' } })).toBe(false);
		expect(
			isResolvedTheme({
				...good,
				fonts: [{ family: 'A', src: 'http://a.example/a.woff2', weight: 'normal', style: 'normal' }]
			})
		).toBe(false);
		expect(isResolvedTheme(null)).toBe(false);
		expect(isResolvedTheme('dark')).toBe(false);
	});
});

describe('themeCss', () => {
	it('writes the variables, the scheme and the page colours', () => {
		const css = themeCss(resolveTheme({ scheme: 'dark', colors: { primary: '#ff0066' } }));
		expect(css).toContain(':root,:root .edytor-notion.edytor-notion{color-scheme:dark;');
		expect(css).toContain('--primary:#ff0066');
		expect(css).toContain('html,body{background:#191919;color:#e6e6e5}');
	});

	it('is the same text for the same theme, whatever the order it was given in', () => {
		const a = themeCss(resolveTheme({ vars: { '--b': '1', '--a': '2' } }));
		const b = themeCss(resolveTheme({ vars: { '--a': '2', '--b': '1' } }));
		expect(a).toBe(b);
	});

	it('holds no markup and exactly the rules it wrote, whatever it was given', () => {
		for (const attack of ATTACKS) {
			const css = themeCss(
				resolveTheme({
					background: attack,
					foreground: attack,
					colors: { accent: attack, border: attack },
					fontFamily: attack,
					monoFontFamily: attack,
					vars: { '--x': attack, [attack]: attack },
					fonts: [{ family: attack, src: attack }]
				})
			);
			expect(css).not.toMatch(/[<>\\]/);
			expect(css).not.toMatch(/evil|alert|import|display:none/);
			// Two rules, each closed once: the variables, then the page colours.
			expect(css.match(/\{/g)).toHaveLength(2);
			expect(css.match(/\}/g)).toHaveLength(2);
		}
	});

	it('declares a font once it passed', () => {
		const src = 'data:font/woff2;base64,d09GMgABAAAAAA==';
		const css = themeCss(resolveTheme({ fonts: [{ family: 'Inter', src }] }));
		expect(css).toContain(
			`@font-face{font-family:"Inter";src:url("${src}");font-weight:normal;font-style:normal;font-display:swap}`
		);
	});
});

describe('injectInitTheme', () => {
	const surfaces = { core: SURFACE_CORE_HTML, full: SURFACE_FULL_HTML };

	it('each built surface holds each placeholder exactly once', () => {
		for (const html of Object.values(surfaces)) {
			expect(html.split(INIT_THEME_PLACEHOLDER)).toHaveLength(2);
			expect(html.split(INIT_CLASS_PLACEHOLDER)).toHaveLength(2);
			expect(html).toContain(`<style id="edytor-init-theme">${INIT_THEME_PLACEHOLDER}</style>`);
		}
	});

	it('writes the theme into the style element and the scheme onto <html>', () => {
		for (const html of Object.values(surfaces)) {
			const dark = injectInitTheme(html, { scheme: 'dark' });
			expect(dark).not.toContain(INIT_THEME_PLACEHOLDER);
			expect(dark).not.toContain(INIT_CLASS_PLACEHOLDER);
			expect(dark).toMatch(/<html[^>]*class="edytor-surface dark"/);
			expect(dark).toContain(
				'<style id="edytor-init-theme">:root,:root .edytor-notion.edytor-notion{color-scheme:dark;'
			);
			expect(dark).toContain('html,body{background:#191919;color:#e6e6e5}</style>');
			expect(injectInitTheme(html, {})).toMatch(/<html[^>]*class="edytor-surface light"/);
			// Only the two placeholders changed: the page is otherwise byte for byte the built one.
			expect(dark.length).toBe(
				html.length -
					INIT_THEME_PLACEHOLDER.length -
					INIT_CLASS_PLACEHOLDER.length +
					themeCss(resolveTheme({ scheme: 'dark' })).length +
					'dark'.length
			);
		}
	});

	it('takes a resolved theme as it is', () => {
		const resolved = resolveTheme({ scheme: 'dark', background: '#000' });
		expect(injectInitTheme(SURFACE_CORE_HTML, resolved)).toContain(themeCss(resolved));
	});

	it('cannot be made to close the style element or add one', () => {
		const count = (html: string, needle: string) => html.split(needle).length - 1;
		for (const attack of ATTACKS) {
			const html = injectInitTheme(SURFACE_CORE_HTML, {
				scheme: 'dark',
				background: attack,
				foreground: attack,
				colors: { primary: attack },
				fontFamily: attack,
				vars: { '--x': attack, [attack]: 'red' },
				fonts: [{ family: 'A', src: attack }]
			});
			expect(count(html, '</style>')).toBe(count(SURFACE_CORE_HTML, '</style>'));
			expect(count(html, '<script')).toBe(count(SURFACE_CORE_HTML, '<script'));
			expect(html).not.toContain('evil.example');
			expect(html).toMatch(/<html[^>]*class="edytor-surface dark"/);
		}
	});

	it("writes exactly the theme's CSS, and drops a value that would be read as a pattern", () => {
		// `$&`, `$1` and `` $` `` mean something to String.replace given a string.
		expect(sanitizeCssValue("'$&'")).toBeNull();
		const forged = { ...resolveTheme(), vars: { '--x': "'$&$1'" } };
		expect(isResolvedTheme(forged)).toBe(false);
		const html = injectInitTheme(SURFACE_CORE_HTML, forged as never);
		const open = '<style id="edytor-init-theme">';
		const start = html.indexOf(open) + open.length;
		const written = html.slice(start, html.indexOf('</style>', start));
		expect(written).toBe(themeCss(resolveTheme()));
		expect(written).not.toContain('$');
	});

	it('rejects forged font weight, style, or family fields in isResolvedTheme', () => {
		const base = resolveTheme();
		const validFont = {
			family: 'Inter',
			src: 'https://cdn.example/inter.woff2',
			weight: '400',
			style: 'normal' as const
		};
		expect(isResolvedTheme({ ...base, fonts: [validFont] })).toBe(true);
		const forgedWeight = {
			...base,
			fonts: [{ ...validFont, weight: '400}body{background:red}' }]
		};
		const forgedStyle = {
			...base,
			fonts: [{ ...validFont, style: 'normal}body{color:red}' }]
		};
		const forgedFamily = {
			...base,
			fonts: [{ ...validFont, family: ' Inter ' }]
		};
		expect(isResolvedTheme(forgedWeight)).toBe(false);
		expect(isResolvedTheme(forgedStyle)).toBe(false);
		expect(isResolvedTheme(forgedFamily)).toBe(false);
		const html = injectInitTheme(SURFACE_CORE_HTML, forgedWeight as never);
		expect(html).not.toContain('background:red');
	});
});
