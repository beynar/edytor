/**
 * `<NativeLinkSheet>`: set, change or remove the link at the selection.
 *
 * The field starts with the link the surface reports at the selection. What a
 * link is written on (the range, or the link around the caret) is the surface's
 * rule; the sheet sends the address and nothing else.
 */
import { useState } from 'react';
import { TextInput, View } from 'react-native';
import { useEdytorLink } from '../hooks.js';
import { useChrome, type ChromeProps } from './palette.js';
import { Sheet, styles, TextButton } from './parts.js';

export type NativeLinkSheetProps = ChromeProps & {
	readonly onClose: () => void;
	/** Override the external link handler. Internal routes use the bridge. */
	readonly onOpenLink?: (href: string) => void;
	readonly testID?: string;
};

export const NativeLinkSheet = (props: NativeLinkSheetProps) => {
	const chrome = useChrome(props);
	const link = useEdytorLink(props.bridge);
	const open = props.bridge.linkAction(link.href, props.onOpenLink);
	const { colors, words } = chrome;
	const [href, setHref] = useState(link.href ?? '');
	const value = href.trim();
	const apply = () => {
		if (!value) return;
		link.setLink(value);
		chrome.haptic('success');
		props.onClose();
	};
	return (
		<Sheet
			chrome={chrome}
			title={words.link}
			onClose={props.onClose}
			testID={props.testID ?? 'edytor-link-sheet'}
		>
			<View
				style={[styles.fieldRow, { padding: chrome.tokens.spacing.sm }, chrome.styles.fieldRow]}
			>
				<TextInput
					testID="edytor-link-input"
					accessibilityLabel={words.linkUrl}
					autoFocus
					autoCapitalize="none"
					autoCorrect={false}
					keyboardType="url"
					returnKeyType="done"
					keyboardAppearance={chrome.dark ? 'dark' : 'light'}
					placeholder={words.linkUrl}
					placeholderTextColor={colors.muted}
					value={href}
					onChangeText={setHref}
					onSubmitEditing={apply}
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
				<TextButton
					chrome={chrome}
					label={words.linkApply}
					tone="accent"
					disabled={!value}
					onPress={apply}
					testID="edytor-link-apply"
				/>
			</View>
			{link.active ? (
				<View
					style={[
						styles.fieldRow,
						{ padding: chrome.tokens.spacing.sm, paddingTop: 0 },
						chrome.styles.fieldRow
					]}
				>
					{open ? (
						<TextButton
							chrome={chrome}
							label={words.linkOpen}
							onPress={open}
							testID="edytor-link-open"
						/>
					) : null}
					<TextButton
						chrome={chrome}
						label={words.linkRemove}
						tone="danger"
						onPress={() => {
							link.removeLink();
							props.onClose();
						}}
						testID="edytor-link-remove"
					/>
				</View>
			) : null}
		</Sheet>
	);
};
