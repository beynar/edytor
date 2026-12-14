/**
 * The pieces the chrome components are made of: a bar button, a menu row, a
 * docked sheet and the keyboard's height. Views only; none reads the editor.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import type { MenuItemSnapshot } from '../protocol.js';
import type { ChromeContext } from './palette.js';

/** The text drawn for a name no `renderIcon` draws. */
const GLYPHS: Record<string, string> = {
	undo: '↶',
	redo: '↷',
	bold: 'B',
	italic: 'I',
	underline: 'U',
	strike: 'S',
	code: '</>',
	link: '🔗',
	indent: '⇥',
	outdent: '⇤',
	insert: '+',
	blockActions: '⋯',
	table: '▦',
	find: '⌕',
	dismissKeyboard: '⌄',
	close: '✕',
	back: '‹',
	previous: '↑',
	next: '↓',
	superscript: 'x²',
	subscript: 'x₂',
	highlight: 'H'
};

const GLYPH_STYLE: Record<string, Record<string, unknown>> = {
	bold: { fontWeight: '700' },
	italic: { fontStyle: 'italic' },
	underline: { textDecorationLine: 'underline' },
	strike: { textDecorationLine: 'line-through' }
};

export const Icon = ({
	chrome,
	name,
	color,
	size = 18,
	fallback
}: {
	chrome: ChromeContext;
	name: string;
	color: string;
	size?: number;
	/** The text drawn when neither `renderIcon` nor the glyph table knows the name. */
	fallback?: string;
}) => {
	const drawn = chrome.icon(name, color, size);
	if (drawn !== null && drawn !== undefined) return <>{drawn}</>;
	const glyph = GLYPHS[name] ?? fallback;
	if (!glyph) return null;
	return (
		<Text
			allowFontScaling={false}
			style={[{ color, fontSize: glyph.length > 2 ? size - 5 : size }, GLYPH_STYLE[name]]}
		>
			{glyph}
		</Text>
	);
};

export const BarButton = ({
	chrome,
	name,
	label,
	onPress,
	active = false,
	disabled = false,
	testID
}: {
	chrome: ChromeContext;
	/** The icon's name. */
	name: string;
	/** The accessible name. */
	label: string;
	onPress: () => void;
	active?: boolean;
	disabled?: boolean;
	testID?: string;
}) => {
	const { colors } = chrome;
	return (
		<Pressable
			testID={testID}
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ selected: active, disabled }}
			disabled={disabled}
			hitSlop={4}
			onPress={() => {
				chrome.haptic('selection');
				onPress();
			}}
			style={({ pressed }) => [
				styles.barButton,
				active && { backgroundColor: colors.active },
				pressed && { backgroundColor: colors.raised },
				disabled && styles.disabled
			]}
		>
			<Icon chrome={chrome} name={name} color={active ? colors.activeText : colors.text} />
		</Pressable>
	);
};

export const Divider = ({ chrome }: { chrome: ChromeContext }) => (
	<View style={[styles.divider, { backgroundColor: chrome.colors.border }]} />
);

/** One row of a menu: an item of the slash menu, the block menu or a table action. */
export const MenuRow = ({
	chrome,
	item,
	selected = false,
	onPress,
	testID
}: {
	chrome: ChromeContext;
	item: MenuItemSnapshot;
	selected?: boolean;
	onPress: () => void;
	testID?: string;
}) => {
	const { colors } = chrome;
	const color = item.danger ? colors.danger : colors.text;
	return (
		<Pressable
			testID={testID}
			accessibilityRole="menuitem"
			accessibilityLabel={item.label}
			accessibilityState={{
				selected,
				disabled: !!item.disabled,
				...(item.checked !== undefined ? { checked: item.checked } : {})
			}}
			disabled={!!item.disabled}
			onPress={() => {
				chrome.haptic(item.danger ? 'warning' : 'selection');
				onPress();
			}}
			style={({ pressed }) => [
				styles.row,
				(selected || pressed) && { backgroundColor: colors.raised },
				item.disabled && styles.disabled
			]}
		>
			{item.icon ? (
				<View style={styles.rowIcon}>
					<Icon chrome={chrome} name={item.icon} color={color} fallback={item.icon} />
				</View>
			) : null}
			<View style={styles.rowText}>
				<Text numberOfLines={1} style={[styles.rowLabel, { color }]}>
					{item.label}
				</Text>
				{item.description ? (
					<Text numberOfLines={1} style={[styles.rowDescription, { color: colors.muted }]}>
						{item.description}
					</Text>
				) : null}
			</View>
			{item.checked ? <Text style={{ color: colors.accent }}>✓</Text> : null}
			{item.submenu ? <Text style={{ color: colors.muted }}>›</Text> : null}
		</Pressable>
	);
};

/** A panel docked above the keyboard: a title row, then its content. */
export const Sheet = ({
	chrome,
	title,
	onClose,
	onBack,
	children,
	maxHeight = 320,
	testID
}: {
	chrome: ChromeContext;
	title?: string;
	onClose: () => void;
	/** Shown as a back button before the title (a submenu). */
	onBack?: () => void;
	children: ReactNode;
	maxHeight?: number;
	testID?: string;
}) => {
	const { colors, words } = chrome;
	return (
		<View
			testID={testID}
			accessibilityRole="menu"
			style={[
				styles.sheet,
				{ backgroundColor: colors.surface, borderTopColor: colors.border, maxHeight }
			]}
		>
			<View style={[styles.sheetHeader, { borderBottomColor: colors.border }]}>
				{onBack ? (
					<BarButton chrome={chrome} name="back" label={words.back} onPress={onBack} />
				) : null}
				<Text numberOfLines={1} style={[styles.sheetTitle, { color: colors.muted }]}>
					{title ?? ''}
				</Text>
				<BarButton chrome={chrome} name="close" label={words.close} onPress={onClose} />
			</View>
			{children}
		</View>
	);
};

/**
 * The height the keyboard covers, from React Native's own keyboard events.
 * iOS announces the keyboard before it moves; Android only once it has.
 */
export const useKeyboardHeight = (): number => {
	const [height, setHeight] = useState(0);
	useEffect(() => {
		const ios = Platform.OS === 'ios';
		const show = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', (event) =>
			setHeight(event.endCoordinates.height)
		);
		const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () =>
			setHeight(0)
		);
		return () => {
			show.remove();
			hide.remove();
		};
	}, []);
	return height;
};

export const styles = StyleSheet.create({
	bar: {
		flexDirection: 'row',
		alignItems: 'center',
		minHeight: 44,
		borderTopWidth: StyleSheet.hairlineWidth
	},
	barContent: { alignItems: 'center', paddingHorizontal: 6, gap: 2 },
	barButton: {
		minWidth: 40,
		height: 36,
		paddingHorizontal: 8,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center'
	},
	disabled: { opacity: 0.35 },
	divider: { width: StyleSheet.hairlineWidth, height: 20, marginHorizontal: 4 },
	row: {
		flexDirection: 'row',
		alignItems: 'center',
		minHeight: 44,
		paddingHorizontal: 14,
		paddingVertical: 8,
		gap: 12
	},
	rowIcon: { width: 28, alignItems: 'center' },
	rowText: { flex: 1 },
	rowLabel: { fontSize: 16 },
	rowDescription: { fontSize: 13, marginTop: 1 },
	group: {
		fontSize: 12,
		fontWeight: '600',
		textTransform: 'uppercase',
		paddingHorizontal: 14,
		paddingTop: 10,
		paddingBottom: 4
	},
	sheet: { borderTopWidth: StyleSheet.hairlineWidth },
	sheetHeader: {
		flexDirection: 'row',
		alignItems: 'center',
		minHeight: 40,
		paddingHorizontal: 6,
		borderBottomWidth: StyleSheet.hairlineWidth
	},
	sheetTitle: { flex: 1, fontSize: 13, fontWeight: '600', paddingHorizontal: 8 },
	field: {
		flex: 1,
		minHeight: 36,
		borderRadius: 8,
		paddingHorizontal: 10,
		paddingVertical: 6,
		fontSize: 16
	},
	fieldRow: { flexDirection: 'row', alignItems: 'center', gap: 6, padding: 8 },
	textButton: {
		minHeight: 36,
		paddingHorizontal: 12,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center'
	},
	textButtonLabel: { fontSize: 15, fontWeight: '600' },
	empty: { padding: 16, textAlign: 'center', fontSize: 14 },
	grid: { flexDirection: 'row', flexWrap: 'wrap', padding: 8, gap: 8 },
	tile: {
		flexGrow: 1,
		flexBasis: '45%',
		minHeight: 44,
		borderRadius: 10,
		paddingHorizontal: 12,
		alignItems: 'center',
		justifyContent: 'center'
	},
	tileLabel: { fontSize: 14, textAlign: 'center' }
});

/** A button with words on it (Apply, Replace, a table action). */
export const TextButton = ({
	chrome,
	label,
	onPress,
	disabled = false,
	tone = 'default',
	tile = false,
	testID
}: {
	chrome: ChromeContext;
	label: string;
	onPress: () => void;
	disabled?: boolean;
	tone?: 'default' | 'accent' | 'danger';
	/** A tile of a two-column grid instead of an inline button. */
	tile?: boolean;
	testID?: string;
}) => {
	const { colors } = chrome;
	const color = tone === 'accent' ? colors.accent : tone === 'danger' ? colors.danger : colors.text;
	return (
		<Pressable
			testID={testID}
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ disabled }}
			disabled={disabled}
			onPress={() => {
				chrome.haptic(tone === 'danger' ? 'warning' : 'impact');
				onPress();
			}}
			style={({ pressed }) => [
				tile ? styles.tile : styles.textButton,
				{ backgroundColor: pressed ? colors.active : colors.raised },
				disabled && styles.disabled
			]}
		>
			<Text numberOfLines={2} style={[tile ? styles.tileLabel : styles.textButtonLabel, { color }]}>
				{label}
			</Text>
		</Pressable>
	);
};
