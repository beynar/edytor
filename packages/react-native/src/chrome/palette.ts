/**
 * Three-tier customization system for the native chrome:
 *
 * - **Tier 1 — Unified tokens (`theme` / `palette` / `scheme`):** pass the same
 *   `EdytorTheme` object you give `<EdytorView>` (colours, spacing, radii,
 *   typography) so the WebView and native chrome match automatically.
 * - **Tier 2 — Full stylesheets (`styles`):** override any visual slot with a
 *   standard `StyleSheet.create(...)` object (`ChromeStyles`).
 * - **Tier 3 — Full component replacement (`components`):** swap any primitive
 *   (`ToolbarButton`, `MenuRow`, `Sheet`, `TextButton`) or any whole panel on
 *   `<EdytorChrome>` with your own React Native component receiving full,
 *   strongly-typed controller state and actions.
 */
import { useMemo, type ComponentType, type ReactNode } from 'react';
import { useColorScheme, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import type { BridgeClient } from '../bridgeClient.js';
import type { EdytorTheme, MenuItemSnapshot } from '../protocol.js';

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

/** Aligned with `src/theme.ts`'s `LIGHT` surface palette. */
export const lightPalette: ChromePalette = {
	surface: '#ffffff',
	raised: '#f5f5f4',
	border: '#e6e5e2',
	text: '#2c2c2b',
	muted: '#6f6e69',
	active: '#f0efed',
	activeText: '#18181b',
	accent: '#2383e2',
	danger: '#d4443b',
	scrim: 'rgba(0,0,0,0.25)'
};

/** Aligned with `src/theme.ts`'s `DARK` surface palette. */
export const darkPalette: ChromePalette = {
	surface: '#191919',
	raised: '#262626',
	border: '#373737',
	text: '#e6e6e5',
	muted: '#9b9a97',
	active: '#2f2f2f',
	activeText: '#ffffff',
	accent: '#4c9eeb',
	danger: '#f0655d',
	scrim: 'rgba(0,0,0,0.5)'
};

export type ChromeSpacing = {
	readonly xs: number;
	readonly sm: number;
	readonly md: number;
	readonly lg: number;
};

export type ChromeRadius = {
	readonly sm: number;
	readonly md: number;
	readonly lg: number;
};

export type ChromeTypography = {
	readonly fontFamily?: string;
	readonly fontSize: number;
	readonly labelSize: number;
	readonly descriptionSize: number;
	readonly titleSize: number;
};

export type ChromeTokens = {
	readonly colors: ChromePalette;
	readonly spacing: ChromeSpacing;
	readonly radius: ChromeRadius;
	readonly typography: ChromeTypography;
};

export const DEFAULT_SPACING: ChromeSpacing = { xs: 4, sm: 8, md: 12, lg: 16 };
export const DEFAULT_RADIUS: ChromeRadius = { sm: 6, md: 8, lg: 12 };
export const DEFAULT_TYPOGRAPHY: ChromeTypography = {
	fontSize: 16,
	labelSize: 15,
	descriptionSize: 13,
	titleSize: 13
};

/**
 * Derive unified chrome tokens (colours, spacing, radii, typography) from a
 * shared `EdytorTheme`, with optional `scheme` and `palette` overrides.
 */
export const tokensFromTheme = (
	theme?: EdytorTheme,
	scheme?: 'light' | 'dark',
	palette?: Partial<ChromePalette>
): ChromeTokens => {
	const dark = (scheme ?? theme?.scheme ?? 'light') === 'dark';
	const base = dark ? darkPalette : lightPalette;
	const c = theme?.colors;
	const colors: ChromePalette = {
		surface: c?.surface ?? c?.popover ?? theme?.background ?? base.surface,
		raised: c?.raised ?? c?.muted ?? base.raised,
		border: c?.border ?? base.border,
		text: theme?.foreground ?? base.text,
		muted: c?.mutedForeground ?? base.muted,
		active: c?.active ?? c?.accent ?? base.active,
		activeText: c?.activeText ?? (dark ? '#ffffff' : base.activeText),
		accent: c?.primary ?? c?.ring ?? base.accent,
		danger: c?.destructive ?? base.danger,
		scrim: c?.scrim ?? base.scrim,
		...palette
	};
	const fontFamily = theme?.typography?.fontFamily ?? theme?.fontFamily;
	return {
		colors,
		spacing: {
			xs: theme?.spacing?.xs ?? DEFAULT_SPACING.xs,
			sm: theme?.spacing?.sm ?? DEFAULT_SPACING.sm,
			md: theme?.spacing?.md ?? DEFAULT_SPACING.md,
			lg: theme?.spacing?.lg ?? DEFAULT_SPACING.lg
		},
		radius: {
			sm: theme?.radius?.sm ?? DEFAULT_RADIUS.sm,
			md: theme?.radius?.md ?? DEFAULT_RADIUS.md,
			lg: theme?.radius?.lg ?? DEFAULT_RADIUS.lg
		},
		typography: {
			...(fontFamily ? { fontFamily } : {}),
			fontSize: theme?.typography?.fontSize ?? theme?.fontSize ?? DEFAULT_TYPOGRAPHY.fontSize,
			labelSize: theme?.typography?.labelSize ?? DEFAULT_TYPOGRAPHY.labelSize,
			descriptionSize: theme?.typography?.descriptionSize ?? DEFAULT_TYPOGRAPHY.descriptionSize,
			titleSize: theme?.typography?.titleSize ?? DEFAULT_TYPOGRAPHY.titleSize
		}
	};
};

/** Tier 2 — full stylesheet overrides for every visual slot in the chrome. */
export type ChromeStyles = {
	readonly container?: StyleProp<ViewStyle>;
	readonly toolbar?: StyleProp<ViewStyle>;
	readonly toolbarContent?: StyleProp<ViewStyle>;
	readonly toolbarButton?: StyleProp<ViewStyle>;
	readonly toolbarButtonActive?: StyleProp<ViewStyle>;
	readonly toolbarButtonPressed?: StyleProp<ViewStyle>;
	readonly toolbarButtonDisabled?: StyleProp<ViewStyle>;
	readonly divider?: StyleProp<ViewStyle>;
	readonly sheet?: StyleProp<ViewStyle>;
	readonly sheetHeader?: StyleProp<ViewStyle>;
	readonly sheetTitle?: StyleProp<TextStyle>;
	readonly row?: StyleProp<ViewStyle>;
	readonly rowSelected?: StyleProp<ViewStyle>;
	readonly rowPressed?: StyleProp<ViewStyle>;
	readonly rowDisabled?: StyleProp<ViewStyle>;
	readonly rowIcon?: StyleProp<ViewStyle>;
	readonly rowText?: StyleProp<ViewStyle>;
	readonly rowLabel?: StyleProp<TextStyle>;
	readonly rowDescription?: StyleProp<TextStyle>;
	readonly group?: StyleProp<TextStyle>;
	readonly fieldRow?: StyleProp<ViewStyle>;
	readonly field?: StyleProp<TextStyle>;
	readonly textButton?: StyleProp<ViewStyle>;
	readonly textButtonLabel?: StyleProp<TextStyle>;
	readonly tile?: StyleProp<ViewStyle>;
	readonly tileLabel?: StyleProp<TextStyle>;
	readonly grid?: StyleProp<ViewStyle>;
	readonly empty?: StyleProp<TextStyle>;
	readonly findBar?: StyleProp<ViewStyle>;
	readonly findCount?: StyleProp<TextStyle>;
	readonly triggerBar?: StyleProp<ViewStyle>;
	readonly triggerChip?: StyleProp<ViewStyle>;
	readonly triggerChipActive?: StyleProp<ViewStyle>;
	readonly triggerChipLabel?: StyleProp<TextStyle>;
};

/** The moments the chrome asks for a haptic. Map them to `expo-haptics` or your own. */
export type HapticKind = 'selection' | 'impact' | 'success' | 'warning';

export type ChromeLabels = {
	readonly review: string;
	readonly comments: string;
	readonly editMode: string;
	readonly suggestMode: string;
	readonly previous: string;
	readonly next: string;
	readonly accept: string;
	readonly reject: string;
	readonly reply: string;
	readonly addComment: string;
	readonly resolve: string;
	readonly reopen: string;
	readonly remove: string;
	readonly goTo: string;
	readonly retry: string;
	readonly failed: string;
	readonly noSuggestions: string;
	readonly noComments: string;
	readonly commentBody: string;
	readonly newThread: string;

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
	readonly image: string;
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
	review: 'Review',
	comments: 'Comments',
	editMode: 'Edit',
	suggestMode: 'Suggest',
	previous: 'Previous',
	next: 'Next',
	accept: 'Accept',
	reject: 'Reject',
	reply: 'Reply',
	addComment: 'Add comment',
	resolve: 'Resolve',
	reopen: 'Reopen',
	remove: 'Delete',
	goTo: 'Go to',
	retry: 'Retry',
	failed: 'Could not save this action',
	noSuggestions: 'No suggestions',
	noComments: 'No comments',
	commentBody: 'Write a comment',
	newThread: 'New thread',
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
	image: 'Image',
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

export const frenchLabels: ChromeLabels = {
	review: 'Révision',
	comments: 'Commentaires',
	editMode: 'Modifier',
	suggestMode: 'Suggérer',
	previous: 'Précédent',
	next: 'Suivant',
	accept: 'Accepter',
	reject: 'Rejeter',
	reply: 'Répondre',
	addComment: 'Commenter',
	resolve: 'Résoudre',
	reopen: 'Rouvrir',
	remove: 'Supprimer',
	goTo: 'Voir le passage',
	retry: 'Réessayer',
	failed: 'Enregistrement impossible',
	noSuggestions: 'Aucune suggestion',
	noComments: 'Aucun commentaire',
	commentBody: 'Écrire un commentaire',
	newThread: 'Nouveau fil',
	undo: 'Annuler',
	redo: 'Rétablir',
	bold: 'Gras',
	italic: 'Italique',
	underline: 'Souligné',
	strike: 'Barré',
	code: 'Code',
	link: 'Lien',
	indent: 'Augmenter le retrait',
	outdent: 'Réduire le retrait',
	insert: 'Insérer',
	blockActions: 'Actions du bloc',
	table: 'Tableau',
	image: 'Image',
	find: 'Rechercher',
	dismissKeyboard: 'Masquer le clavier',
	close: 'Fermer',
	back: 'Retour',
	done: 'Terminé',
	search: 'Rechercher',
	noResults: 'Aucun résultat',
	loading: 'Chargement…',
	linkUrl: 'Coller ou saisir un lien',
	linkApply: 'Appliquer',
	linkRemove: 'Supprimer le lien',
	linkOpen: 'Ouvrir',
	findPlaceholder: 'Rechercher',
	replacePlaceholder: 'Remplacer par',
	findPrevious: 'Occurrence précédente',
	findNext: 'Occurrence suivante',
	replace: 'Remplacer',
	replaceAll: 'Tout remplacer',
	matchCase: 'Respecter la casse',
	wholeWord: 'Mot entier',
	regex: 'Expression régulière',
	rowAbove: 'Insérer une ligne au-dessus',
	rowBelow: 'Insérer une ligne en dessous',
	columnLeft: 'Insérer une colonne à gauche',
	columnRight: 'Insérer une colonne à droite',
	moveRowUp: 'Monter la ligne',
	moveRowDown: 'Descendre la ligne',
	moveColumnLeft: 'Déplacer la colonne à gauche',
	moveColumnRight: 'Déplacer la colonne à droite',
	deleteRow: 'Supprimer la ligne',
	deleteColumn: 'Supprimer la colonne',
	mergeCells: 'Fusionner les cellules',
	splitCell: 'Scinder la cellule',
	insertTable: 'Insérer un tableau'
};

// ── Tier 3: Primitive replacement slot props ─────────────────────────────────

export type ToolbarButtonSlotProps = {
	readonly chrome: ChromeContext;
	readonly name: string;
	readonly label: string;
	readonly active: boolean;
	readonly disabled: boolean;
	readonly onPress: () => void;
	readonly testID?: string;
};

export type MenuRowSlotProps = {
	readonly chrome: ChromeContext;
	readonly item: MenuItemSnapshot;
	readonly selected: boolean;
	readonly onPress: () => void;
	readonly testID?: string;
};

export type SheetSlotProps = {
	readonly chrome: ChromeContext;
	readonly title?: string;
	readonly onClose: () => void;
	readonly onBack?: () => void;
	readonly maxHeight: number;
	readonly children: ReactNode;
	readonly testID?: string;
};

export type TextButtonSlotProps = {
	readonly chrome: ChromeContext;
	readonly label: string;
	readonly onPress: () => void;
	readonly disabled: boolean;
	readonly tone: 'default' | 'accent' | 'danger';
	readonly tile: boolean;
	readonly testID?: string;
};

/** Tier 3 (atomic level) — swap reusable primitives inside any default sheet or bar. */
export type ChromePrimitiveComponents = {
	readonly ToolbarButton?: ComponentType<ToolbarButtonSlotProps>;
	readonly MenuRow?: ComponentType<MenuRowSlotProps>;
	readonly Sheet?: ComponentType<SheetSlotProps>;
	readonly TextButton?: ComponentType<TextButtonSlotProps>;
};

/** What every chrome component takes (all 3 customization tiers). */
export type ChromeProps = {
	/** The bridge of the editor this chrome acts on (`useEdytorBridge()`). */
	readonly bridge: BridgeClient;
	/** Tier 1 — shared theme object (same `EdytorTheme` passed to `<EdytorView>`). */
	readonly theme?: EdytorTheme;
	/** Tier 1 — override colour scheme (default: `theme.scheme` or device scheme). */
	readonly scheme?: 'light' | 'dark';
	/** Tier 1 — fine-grained colour overrides over the resolved palette. */
	readonly palette?: Partial<ChromePalette>;
	/** Tier 2 — full stylesheet overrides by named visual slot. */
	readonly styles?: ChromeStyles;
	/** Tier 3 — replace reusable primitives (`ToolbarButton`, `MenuRow`, `Sheet`, `TextButton`). */
	readonly components?: ChromePrimitiveComponents;
	readonly locale?: string;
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
	readonly tokens: ChromeTokens;
	readonly colors: ChromePalette;
	readonly words: ChromeLabels;
	readonly styles: ChromeStyles;
	readonly components: ChromePrimitiveComponents;
	readonly dark: boolean;
	readonly haptic: (kind: HapticKind) => void;
	readonly icon: (name: string, color: string, size: number) => ReactNode;
};

/** The resolved tokens, colours, words, stylesheets, components, haptic and icon helpers. */
export const useChrome = (props: ChromeProps): ChromeContext => {
	const device = useColorScheme();
	const scheme = props.scheme ?? props.theme?.scheme ?? (device === 'dark' ? 'dark' : 'light');
	const dark = scheme === 'dark';
	const { theme, palette, styles, components, locale, labels, onHaptic, renderIcon } = props;
	return useMemo(() => {
		const tokens = tokensFromTheme(theme, scheme, palette);
		return {
			tokens,
			colors: tokens.colors,
			words: { ...(/^fr($|-)/i.test(locale ?? '') ? frenchLabels : englishLabels), ...labels },
			styles: styles ?? {},
			components: components ?? {},
			dark,
			haptic: (kind) => onHaptic?.(kind),
			icon: (name, color, size) => renderIcon?.(name, color, size) ?? null
		};
	}, [theme, scheme, dark, palette, styles, components, locale, labels, onHaptic, renderIcon]);
};

/** The props a composed chrome passes down to its parts. */
export const chromeProps = (props: ChromeProps): ChromeProps => ({
	bridge: props.bridge,
	...(props.theme ? { theme: props.theme } : {}),
	...(props.scheme ? { scheme: props.scheme } : {}),
	...(props.palette ? { palette: props.palette } : {}),
	...(props.styles ? { styles: props.styles } : {}),
	...(props.components ? { components: props.components } : {}),
	...(props.locale ? { locale: props.locale } : {}),
	...(props.labels ? { labels: props.labels } : {}),
	...(props.onHaptic ? { onHaptic: props.onHaptic } : {}),
	...(props.renderIcon ? { renderIcon: props.renderIcon } : {})
});
