/**
 * `<NativeTriggerMenu>`: the items of the open trigger menu (`@` mentions,
 * `[[` page links), as a strip above the keyboard.
 *
 * The trigger controller owns the query, the items and the highlighted one; the
 * app answers its searches through `onTriggerSearch` on the view.
 */
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { useEdytorTrigger } from '../hooks.js';
import { useChrome, type ChromeProps } from './palette.js';
import { BarButton, styles } from './parts.js';

export type NativeTriggerMenuProps = ChromeProps & {
	readonly testID?: string;
};

export const NativeTriggerMenu = (props: NativeTriggerMenuProps) => {
	const chrome = useChrome(props);
	const trigger = useEdytorTrigger(props.bridge);
	const { colors, words } = chrome;
	if (!trigger.open) return null;
	return (
		<View
			testID={props.testID ?? 'edytor-trigger-menu'}
			accessibilityRole="menu"
			style={[
				styles.bar,
				{ backgroundColor: colors.surface, borderTopColor: colors.border },
				chrome.styles.triggerBar
			]}
		>
			<ScrollView
				horizontal
				keyboardShouldPersistTaps="always"
				showsHorizontalScrollIndicator={false}
				contentContainerStyle={[styles.barContent, chrome.styles.toolbarContent]}
				style={{ flex: 1 }}
			>
				{trigger.loading ? (
					<ActivityIndicator size="small" color={colors.muted} style={{ marginHorizontal: 12 }} />
				) : null}
				{!trigger.loading && trigger.items.length === 0 ? (
					<Text style={[styles.empty, { color: colors.muted }, chrome.styles.empty]}>
						{words.noResults}
					</Text>
				) : null}
				{trigger.items.map((item, index) => (
					<Pressable
						key={item.id}
						testID={`edytor-trigger-item-${item.id}`}
						accessibilityRole="menuitem"
						accessibilityLabel={item.label}
						accessibilityState={{ selected: index === trigger.selectedIndex }}
						onPress={() => {
							chrome.haptic('selection');
							trigger.choose(index);
						}}
						style={({ pressed }) => [
							styles.textButton,
							{
								borderRadius: chrome.tokens.radius.md,
								backgroundColor:
									pressed || index === trigger.selectedIndex ? colors.active : colors.raised,
								marginHorizontal: 3
							},
							chrome.styles.triggerChip,
							(pressed || index === trigger.selectedIndex) && chrome.styles.triggerChipActive
						]}
					>
						<Text
							numberOfLines={1}
							style={[
								{ color: colors.text, fontSize: chrome.tokens.typography.labelSize },
								chrome.styles.triggerChipLabel
							]}
						>
							{item.icon ? `${item.icon} ` : ''}
							{item.label}
						</Text>
					</Pressable>
				))}
			</ScrollView>
			<BarButton chrome={chrome} name="close" label={words.close} onPress={trigger.close} />
		</View>
	);
};
