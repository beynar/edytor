/**
 * `<NativeFindBar>`: find and replace, over the find controller.
 *
 * The matches, their count, the active one and what a replace writes are the
 * controller's. The bar holds only the text being typed in its two fields.
 */
import { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { useEdytorFind } from '../hooks.js';
import { useChrome, type ChromeProps } from './palette.js';
import { BarButton, styles, TextButton } from './parts.js';

export type NativeFindBarProps = ChromeProps & {
	/** Show the replace row. Default `true` (hidden in a readonly document). */
	readonly replace?: boolean;
	/** Show the match-case, whole-word and regex toggles. Default `true`. */
	readonly options?: boolean;
	readonly onClose?: () => void;
	readonly testID?: string;
};

export const NativeFindBar = (props: NativeFindBarProps) => {
	const chrome = useChrome(props);
	const find = useEdytorFind(props.bridge);
	const { colors, words } = chrome;
	const [replacement, setReplacement] = useState('');
	if (!find.available || !find.open) return null;
	const none = find.count === 0;
	const field = [
		styles.field,
		{
			backgroundColor: colors.raised,
			color: colors.text,
			borderRadius: chrome.tokens.radius.md,
			fontSize: chrome.tokens.typography.fontSize
		},
		chrome.styles.field
	];
	const rowStyle = [styles.fieldRow, { padding: chrome.tokens.spacing.sm }, chrome.styles.fieldRow];
	const toggle = (name: 'caseSensitive' | 'wholeWord' | 'regex', glyph: string, label: string) => (
		<TextButton
			chrome={chrome}
			label={glyph}
			tone={find[name] ? 'accent' : 'default'}
			onPress={() => find.setQuery(find.query, { [name]: !find[name] })}
			testID={`edytor-find-${name}`}
			key={label}
		/>
	);
	return (
		<View
			testID={props.testID ?? 'edytor-find-bar'}
			accessibilityRole="search"
			style={[
				{
					backgroundColor: colors.surface,
					borderTopColor: colors.border,
					borderTopWidth: styles.bar.borderTopWidth as number
				},
				chrome.styles.findBar
			]}
		>
			<View style={rowStyle}>
				<TextInput
					testID="edytor-find-input"
					accessibilityLabel={words.findPlaceholder}
					autoFocus
					autoCapitalize="none"
					autoCorrect={false}
					returnKeyType="search"
					keyboardAppearance={chrome.dark ? 'dark' : 'light'}
					placeholder={words.findPlaceholder}
					placeholderTextColor={colors.muted}
					defaultValue={find.query}
					onChangeText={(query) => find.setQuery(query)}
					onSubmitEditing={find.next}
					style={field}
				/>
				<Text
					testID="edytor-find-count"
					style={[
						{ color: find.error ? colors.danger : colors.muted, fontSize: 13, minWidth: 44 },
						chrome.styles.findCount
					]}
				>
					{find.error ? '!' : `${none ? 0 : find.activeIndex + 1}/${find.count}`}
				</Text>
				<BarButton
					chrome={chrome}
					name="previous"
					label={words.findPrevious}
					disabled={none}
					onPress={find.prev}
				/>
				<BarButton
					chrome={chrome}
					name="next"
					label={words.findNext}
					disabled={none}
					onPress={find.next}
				/>
				<BarButton
					chrome={chrome}
					name="close"
					label={words.close}
					onPress={() => {
						find.close();
						props.onClose?.();
					}}
				/>
			</View>
			{props.options === false ? null : (
				<View style={[rowStyle, { paddingTop: 0 }]}>
					{toggle('caseSensitive', 'Aa', words.matchCase)}
					{toggle('wholeWord', '“ab”', words.wholeWord)}
					{toggle('regex', '.*', words.regex)}
				</View>
			)}
			{props.replace === false ? null : (
				<View style={[rowStyle, { paddingTop: 0 }]}>
					<TextInput
						testID="edytor-replace-input"
						accessibilityLabel={words.replacePlaceholder}
						autoCapitalize="none"
						autoCorrect={false}
						returnKeyType="done"
						keyboardAppearance={chrome.dark ? 'dark' : 'light'}
						placeholder={words.replacePlaceholder}
						placeholderTextColor={colors.muted}
						value={replacement}
						onChangeText={setReplacement}
						style={field}
					/>
					<TextButton
						chrome={chrome}
						label={words.replace}
						disabled={none}
						onPress={() => find.replace(replacement)}
						testID="edytor-find-replace"
					/>
					<TextButton
						chrome={chrome}
						label={words.replaceAll}
						disabled={none}
						onPress={() => void find.replaceAll(replacement).catch(() => undefined)}
						testID="edytor-find-replace-all"
					/>
				</View>
			)}
		</View>
	);
};
