/**
 * Applies a resolved theme to the running page: the variables on the document
 * root and on the editor's wrapper (the Notion theme declares its own there),
 * the `dark` class, and the custom fonts.
 */
import type { ResolvedThemeVars, ViewportInsets } from '@edytor/react-native/protocol';
import { fontFaceCss, isResolvedTheme } from '@edytor/react-native/theme';

const FONT_STYLE_ID = 'edytor-theme-fonts';

export const createThemeApplier = (wrapper: HTMLElement) => {
	const root = document.documentElement;
	let applied: readonly string[] = [];

	const apply = (theme: ResolvedThemeVars | undefined): void => {
		// Anything that is not exactly a sanitized theme is ignored, not repaired.
		if (!theme || !isResolvedTheme(theme)) return;
		const names = Object.keys(theme.vars);
		for (const target of [root, wrapper]) {
			for (const name of applied) if (!(name in theme.vars)) target.style.removeProperty(name);
			for (const name of names) target.style.setProperty(name, theme.vars[name]!);
		}
		applied = names;
		root.classList.toggle('dark', theme.scheme === 'dark');
		root.classList.toggle('light', theme.scheme !== 'dark');
		root.style.setProperty('color-scheme', theme.scheme);
		for (const el of [root, document.body]) {
			el.style.setProperty('background', theme.background);
			el.style.setProperty('color', theme.foreground);
		}

		let fonts = document.getElementById(FONT_STYLE_ID);
		const css = fontFaceCss(theme);
		if (!fonts && css) {
			fonts = document.createElement('style');
			fonts.id = FONT_STYLE_ID;
			document.head.append(fonts);
		}
		if (fonts && fonts.textContent !== css) fonts.textContent = css;
	};

	const px = (value: number | undefined): string =>
		`${typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0}px`;

	const insets = (value: ViewportInsets | undefined): void => {
		const v = value ?? {};
		root.style.setProperty('--edytor-inset-top', px(v.top));
		root.style.setProperty('--edytor-inset-right', px(v.right));
		root.style.setProperty('--edytor-inset-bottom', px(v.bottom));
		root.style.setProperty('--edytor-inset-left', px(v.left));
		root.style.setProperty('--edytor-kb-inset', px(v.keyboard));
	};

	return { apply, insets };
};
