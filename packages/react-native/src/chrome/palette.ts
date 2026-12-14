/**
 * What the native chrome shares: its colours, its words and its props.
 *
 * The words are the app's to replace (`labels`); the package ships English.
 */
import { useMemo, type ReactNode } from 'react';
import { useColorScheme } from 'react-native';
import type { BridgeClient } from '../bridgeClient.js';

export type ChromePalette = {
	/** The bar and sheet background. */
	readonly surface: string;
	/** A raised row or field on the surface. */
	readonly raised: string;
	readonly border: string;
	readonly text: string;
	readonly muted: string;
	/** An active button's background. */
	readonly active: string;
	readonly activeText: string;
	readonly accent: string;
	readonly danger: string;
	/** What dims the page behind a sheet. */
	readonly scrim: string;
};

export const lightPalette: ChromePalette = {
	surface: '#ffffff',
	raised: '#f4f4f5',
	border: '#e4e4e7',
	text: '#18181b',
	muted: '#71717a',
	active: '#e4e4e7',
	activeText: '#09090b',
	accent: '#2563eb',
	danger: '#dc2626',
	scrim: 'rgba(0,0,0,0.25)'
};

export const darkPalette: ChromePalette = {
	surface: '#18181b',
	raised: '#27272a',
	border: '#3f3f46',
	text: '#fafafa',
	muted: '#a1a1aa',
	active: '#3f3f46',
	activeText: '#ffffff',
	accent: '#60a5fa',
	danger: '#f87171',
	scrim: 'rgba(0,0,0,0.5)'
};

/** The moments the chrome asks for a haptic. Map them to `expo-haptics` or your own. */
export type HapticKind = 'selection' | 'impact' | 'success' | 'warning';

export type ChromeLabels = {
	readonly undo: string;
	readonly redo: string;
	readonly bold: string;
	readonly italic: string;
	readonly underline: string;
	readonly strike: string;
	readonly code: string;
	readonly link: string;
	readonly indent: string;
	readonly outdent: string;
	readonly insert: string;
	readonly blockActions: string;
	readonly table: string;
	readonly find: string;
	readonly dismissKeyboard: string;
	readonly close: string;
	readonly back: string;
	readonly done: string;
	readonly search: string;
	readonly noResults: string;
	readonly loading: string;
	readonly linkUrl: string;
	readonly linkApply: string;
	readonly linkRemove: string;
	readonly linkOpen: string;
	readonly findPlaceholder: string;
	readonly replacePlaceholder: string;
	readonly findPrevious: string;
	readonly findNext: string;
	readonly replace: string;
	readonly replaceAll: string;
	readonly matchCase: string;
	readonly wholeWord: string;
	readonly regex: string;
	readonly rowAbove: string;
	readonly rowBelow: string;
	readonly columnLeft: string;
	readonly columnRight: string;
	readonly moveRowUp: string;
	readonly moveRowDown: string;
	readonly moveColumnLeft: string;
	readonly moveColumnRight: string;
	readonly deleteRow: string;
	readonly deleteColumn: string;
	readonly mergeCells: string;
	readonly splitCell: string;
	readonly insertTable: string;
};

export const englishLabels: ChromeLabels = {
	undo: 'Undo',
	redo: 'Redo',
	bold: 'Bold',
	italic: 'Italic',
	underline: 'Underline',
	strike: 'Strikethrough',
	code: 'Code',
	link: 'Link',
	indent: 'Indent',
	outdent: 'Outdent',
	insert: 'Insert',
	blockActions: 'Block actions',
	table: 'Table',
	find: 'Find',
	dismissKeyboard: 'Hide keyboard',
	close: 'Close',
	back: 'Back',
	done: 'Done',
	search: 'Search',
	noResults: 'No results',
	loading: 'Loading',
	linkUrl: 'Paste or type a link',
	linkApply: 'Apply',
	linkRemove: 'Remove link',
	linkOpen: 'Open',
	findPlaceholder: 'Find',
	replacePlaceholder: 'Replace with',
	findPrevious: 'Previous match',
	findNext: 'Next match',
	replace: 'Replace',
	replaceAll: 'All',
	matchCase: 'Match case',
	wholeWord: 'Whole word',
	regex: 'Regular expression',
	rowAbove: 'Insert row above',
	rowBelow: 'Insert row below',
	columnLeft: 'Insert column left',
	columnRight: 'Insert column right',
	moveRowUp: 'Move row up',
	moveRowDown: 'Move row down',
	moveColumnLeft: 'Move column left',
	moveColumnRight: 'Move column right',
	deleteRow: 'Delete row',
	deleteColumn: 'Delete column',
	mergeCells: 'Merge cells',
	splitCell: 'Split cell',
	insertTable: 'Insert table'
};

/** What every chrome component takes. */
export type ChromeProps = {
	/** The bridge of the editor this chrome acts on (`useEdytorBridge()`). */
	readonly bridge: BridgeClient;
	/** Default: the device's colour scheme. */
	readonly scheme?: 'light' | 'dark';
	/** Colours over the scheme's palette. */
	readonly palette?: Partial<ChromePalette>;
	readonly labels?: Partial<ChromeLabels>;
	/** Called at each tap worth a haptic; the package plays none itself. */
	readonly onHaptic?: (kind: HapticKind) => void;
	/**
	 * Draw an icon by name (a mark, a command, or an item's `icon`). Return
	 * `null` for a name you do not draw: the chrome falls back to its text glyph.
	 */
	readonly renderIcon?: (name: string, color: string, size: number) => ReactNode;
};

export type ChromeContext = {
	readonly colors: ChromePalette;
	readonly words: ChromeLabels;
	readonly dark: boolean;
	readonly haptic: (kind: HapticKind) => void;
	readonly icon: (name: string, color: string, size: number) => ReactNode;
};

/** The resolved colours, words, haptic and icon functions of a chrome component. */
export const useChrome = (props: ChromeProps): ChromeContext => {
	const device = useColorScheme();
	const dark = (props.scheme ?? device ?? 'light') === 'dark';
	const { palette, labels, onHaptic, renderIcon } = props;
	return useMemo(
		() => ({
			colors: { ...(dark ? darkPalette : lightPalette), ...palette },
			words: { ...englishLabels, ...labels },
			dark,
			haptic: (kind) => onHaptic?.(kind),
			icon: (name, color, size) => renderIcon?.(name, color, size) ?? null
		}),
		[dark, palette, labels, onHaptic, renderIcon]
	);
};

/** The props a composed chrome passes down to its parts. */
export const chromeProps = (props: ChromeProps): ChromeProps => ({
	bridge: props.bridge,
	...(props.scheme ? { scheme: props.scheme } : {}),
	...(props.palette ? { palette: props.palette } : {}),
	...(props.labels ? { labels: props.labels } : {}),
	...(props.onHaptic ? { onHaptic: props.onHaptic } : {}),
	...(props.renderIcon ? { renderIcon: props.renderIcon } : {})
});
