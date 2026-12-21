/**
 * `<NativeSlashSheet>`: the slash menu's items, as a native list.
 *
 * The items are the ones the slash controller filtered; a tap names one of them.
 * Typed in the page (`/`), the query is the text after the slash; opened from
 * the toolbar (`searchable`), it is the sheet's own field, sent as `setQuery`.
 */
import { FlatList, Text, TextInput, View } from 'react-native';
import { useEdytorSlash } from '../hooks.js';
import type { MenuItemSnapshot } from '../protocol.js';
import { useChrome, type ChromeProps } from './palette.js';
import { MenuRow, Sheet, styles } from './parts.js';

export type NativeSlashSheetProps = ChromeProps & {
	/** Show a search field (the menu was opened from a button, not typed). */
	readonly searchable?: boolean;
	readonly maxHeight?: number;
	/** After a pick or a close. `<EdytorChrome>` hands the focus back to the editor. */
	readonly onDone?: (picked: boolean) => void;
	/** Intercept an item pick before running it in the surface (e.g. native media picker). Return `true` to handle it on the host. */
	readonly onInterceptPick?: (itemId: string) => boolean | 'consume';
	readonly testID?: string;
};

export const NativeSlashSheet = (props: NativeSlashSheetProps) => {
	const chrome = useChrome(props);
	const slash = useEdytorSlash(props.bridge);
	const { colors, words } = chrome;
	if (!slash.open) return null;
	const close = () => {
		slash.close();
		props.onDone?.(false);
	};
	return (
		<Sheet
			chrome={chrome}
			title={words.insert}
			onClose={close}
			testID={props.testID ?? 'edytor-slash-sheet'}
			{...(props.maxHeight !== undefined ? { maxHeight: props.maxHeight } : {})}
		>
			{props.searchable ? (
				<View
					style={[styles.fieldRow, { padding: chrome.tokens.spacing.sm }, chrome.styles.fieldRow]}
				>
					<TextInput
						testID="edytor-slash-search"
						accessibilityLabel={words.search}
						autoFocus
						autoCapitalize="none"
						autoCorrect={false}
						returnKeyType="done"
						keyboardAppearance={chrome.dark ? 'dark' : 'light'}
						placeholder={words.search}
						placeholderTextColor={colors.muted}
						defaultValue={slash.query}
						onChangeText={slash.setQuery}
						onSubmitEditing={() => {
							const active = slash.items[slash.selectedIndex];
							const intercepted = active && props.onInterceptPick?.(active.id);
							if (intercepted) {
								if (intercepted === true) slash.close();
								return;
							}
							slash.choose();
							props.onDone?.(true);
						}}
						style={[
							styles.field,
							{
								backgroundColor: colors.raised,
								color: colors.text,
								borderRadius: chrome.tokens.radius.md,
								fontSize: chrome.tokens.typography.fontSize
							},
							chrome.styles.field
						]}
					/>
				</View>
			) : null}
			<FlatList<MenuItemSnapshot>
				data={slash.items}
				keyExtractor={(item) => item.id}
				keyboardShouldPersistTaps="always"
				extraData={slash.selectedIndex}
				initialNumToRender={12}
				ListEmptyComponent={
					<Text style={[styles.empty, { color: colors.muted }, chrome.styles.empty]}>
						{words.noResults}
					</Text>
				}
				renderItem={({ item, index }) => (
					<>
						{item.group && item.group !== slash.items[index - 1]?.group ? (
							<Text style={[styles.group, { color: colors.muted }, chrome.styles.group]}>
								{item.group}
							</Text>
						) : null}
						<MenuRow
							chrome={chrome}
							item={item}
							selected={index === slash.selectedIndex}
							testID={`edytor-slash-item-${item.id}`}
							onPress={() => {
								const intercepted = props.onInterceptPick?.(item.id);
								if (intercepted) {
									if (intercepted === true) slash.close();
									return;
								}
								slash.choose(item.id);
								props.onDone?.(true);
							}}
						/>
					</>
				)}
			/>
		</Sheet>
	);
};
