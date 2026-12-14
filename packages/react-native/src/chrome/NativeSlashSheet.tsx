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
				<View style={styles.fieldRow}>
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
							slash.choose();
							props.onDone?.(true);
						}}
						style={[styles.field, { backgroundColor: colors.raised, color: colors.text }]}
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
					<Text style={[styles.empty, { color: colors.muted }]}>{words.noResults}</Text>
				}
				renderItem={({ item, index }) => (
					<>
						{item.group && item.group !== slash.items[index - 1]?.group ? (
							<Text style={[styles.group, { color: colors.muted }]}>{item.group}</Text>
						) : null}
						<MenuRow
							chrome={chrome}
							item={item}
							selected={index === slash.selectedIndex}
							testID={`edytor-slash-item-${item.id}`}
							onPress={() => {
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
