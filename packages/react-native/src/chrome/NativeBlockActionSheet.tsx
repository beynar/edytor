/**
 * `<NativeBlockActionSheet>`: the block menu of the selection's block.
 *
 * The block menu controller owns the items, the submenu and what each does
 * (turn into, colour, duplicate, delete, a plugin's own rows); a tap names an
 * item, and the sheet shows whichever level the controller says is open.
 */
import { FlatList, Text } from 'react-native';
import { useEdytorBlockMenu } from '../hooks.js';
import type { MenuItemSnapshot } from '../protocol.js';
import { useChrome, type ChromeProps } from './palette.js';
import { MenuRow, Sheet, styles } from './parts.js';

export type NativeBlockActionSheetProps = ChromeProps & {
	readonly maxHeight?: number;
	/** After the menu closed (an action ran, or the sheet was dismissed). */
	readonly onDone?: (acted: boolean) => void;
	readonly testID?: string;
};

export const NativeBlockActionSheet = (props: NativeBlockActionSheetProps) => {
	const chrome = useChrome(props);
	const menu = useEdytorBlockMenu(props.bridge);
	const { colors, words } = chrome;
	if (!menu.open) return null;
	const inSubmenu = menu.submenu !== null;
	const items = inSubmenu ? menu.submenuItems : menu.items;
	const selected = inSubmenu ? menu.submenuIndex : menu.selectedIndex;
	const parent = inSubmenu ? menu.items.find((item) => item.submenu === menu.submenu) : undefined;
	return (
		<Sheet
			chrome={chrome}
			title={parent?.label ?? words.blockActions}
			onClose={() => {
				menu.close();
				props.onDone?.(false);
			}}
			testID={props.testID ?? 'edytor-block-sheet'}
			{...(inSubmenu ? { onBack: menu.closeSubmenu } : {})}
			{...(props.maxHeight !== undefined ? { maxHeight: props.maxHeight } : {})}
		>
			<FlatList<MenuItemSnapshot>
				data={items}
				keyExtractor={(item) => item.id}
				keyboardShouldPersistTaps="always"
				extraData={selected}
				initialNumToRender={12}
				renderItem={({ item, index }) => (
					<>
						{item.group && item.group !== items[index - 1]?.group ? (
							<Text style={[styles.group, { color: colors.muted }, chrome.styles.group]}>
								{item.group}
							</Text>
						) : null}
						<MenuRow
							chrome={chrome}
							item={item}
							selected={index === selected}
							testID={`edytor-block-item-${item.id}`}
							onPress={() => {
								if (item.submenu && !inSubmenu) return menu.openSubmenu(item.submenu);
								menu.activate(item.id);
								props.onDone?.(true);
							}}
						/>
					</>
				)}
			/>
		</Sheet>
	);
};
