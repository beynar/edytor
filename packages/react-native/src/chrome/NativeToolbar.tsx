/**
 * `<NativeToolbar>`: the bar above the keyboard.
 *
 * Every button reads the toolbar controller's state and names one command. The
 * bar knows no formatting rule: which marks are on, whether undo is possible and
 * whether the caret is in a table all come from the surface.
 */
import { Keyboard, ScrollView, View } from 'react-native';
import { useEdytorState, useEdytorToolbar } from '../hooks.js';
import { useChrome, type ChromeLabels, type ChromeProps } from './palette.js';
import { BarButton, Divider, styles } from './parts.js';

export type ToolbarAction =
	| 'undo'
	| 'redo'
	| 'link'
	| 'indent'
	| 'outdent'
	| 'insert'
	| 'blockActions'
	| 'table'
	| 'image'
	| 'find'
	| 'dismissKeyboard'
	| 'divider';

/**
 * A bar action, a mark toggle, a block-type toggle, or an arbitrary custom button.
 */
export type ToolbarItem =
	| ToolbarAction
	| { readonly mark: string; readonly label?: string; readonly icon?: string }
	| {
			readonly blockType: string;
			readonly data?: Record<string, unknown>;
			readonly label?: string;
			readonly icon?: string;
	  }
	| {
			readonly id: string;
			readonly label: string;
			readonly icon?: string;
			readonly onPress: () => void;
			readonly active?: boolean;
			readonly disabled?: boolean;
	  };

export const DEFAULT_TOOLBAR: readonly ToolbarItem[] = [
	'insert',
	'blockActions',
	'divider',
	{ mark: 'bold' },
	{ mark: 'italic' },
	{ mark: 'underline' },
	{ mark: 'strike' },
	{ mark: 'code' },
	'link',
	'divider',
	'outdent',
	'indent',
	'table',
	'divider',
	'undo',
	'redo',
	'find',
	'dismissKeyboard'
];

export type NativeToolbarProps = ChromeProps & {
	readonly items?: readonly ToolbarItem[];
	/** The link button was pressed: show your link sheet (`<EdytorChrome>` shows its own). */
	readonly onLinkPress?: () => void;
	/** The table button was pressed, with the caret in a table or not. */
	readonly onTablePress?: () => void;
	/** The image button was pressed (wired to `onPickMedia('image')` on `<EdytorChrome>`). */
	readonly onImagePress?: () => void;
	/** The insert button was pressed. Default: open the surface's insert menu. */
	readonly onInsertPress?: () => void;
	/** Called when the pinned dismiss-keyboard / unfocus button is pressed. */
	readonly onDismissPress?: () => void;
	readonly testID?: string;
};

export const NativeToolbar = (props: NativeToolbarProps) => {
	const chrome = useChrome(props);
	const { bridge, items = DEFAULT_TOOLBAR } = props;
	const toolbar = useEdytorToolbar(bridge);
	const canLink = useEdytorState(bridge, (s) => s.link.canLink);
	const linked = useEdytorState(bridge, (s) => s.link.active);
	const inTable = useEdytorState(bridge, (s) => s.table.active);
	const findAvailable = useEdytorState(bridge, (s) => s.find.available);
	const { colors, words } = chrome;
	const locked = toolbar.readonly;
	const noSelection = !toolbar.hasSelection;

	const action = (item: ToolbarAction, key: number) => {
		const button = (
			name: keyof ChromeLabels,
			onPress: () => void,
			state: { active?: boolean; disabled?: boolean } = {}
		) => (
			<BarButton
				key={key}
				chrome={chrome}
				name={name}
				label={words[name]}
				onPress={onPress}
				testID={`edytor-toolbar-${name}`}
				{...state}
			/>
		);
		switch (item) {
			case 'divider':
				return <Divider key={key} chrome={chrome} />;
			case 'undo':
				return button('undo', toolbar.undo, { disabled: locked || !toolbar.canUndo });
			case 'redo':
				return button('redo', toolbar.redo, { disabled: locked || !toolbar.canRedo });
			case 'indent':
				return button('indent', toolbar.indent, { disabled: locked || noSelection });
			case 'outdent':
				return button('outdent', toolbar.outdent, { disabled: locked || noSelection });
			case 'link':
				return button('link', () => props.onLinkPress?.(), {
					active: linked,
					disabled: locked || !(canLink || linked) || !props.onLinkPress
				});
			case 'insert':
				return button(
					'insert',
					props.onInsertPress ?? (() => bridge.command({ name: 'slash.openInsert' })),
					{ disabled: locked || noSelection }
				);
			case 'blockActions':
				return button('blockActions', () => bridge.command({ name: 'blockMenu.open' }), {
					disabled: locked || noSelection
				});
			case 'table':
				return button('table', () => props.onTablePress?.(), {
					active: inTable,
					disabled: locked || !props.onTablePress || (!inTable && noSelection)
				});
			case 'image':
				return button('image', () => props.onImagePress?.(), {
					disabled: locked || noSelection || !props.onImagePress
				});
			case 'find':
				return findAvailable ? button('find', () => bridge.command({ name: 'find.open' })) : null;
			case 'dismissKeyboard':
				return button(
					'dismissKeyboard',
					() => {
						bridge.command({ name: 'setSelection', selection: null });
						toolbar.blur();
						props.onDismissPress?.();
						// Android keeps the keyboard up after the page's blur until the app asks.
						Keyboard.dismiss();
					},
					{ disabled: !(toolbar.focused || toolbar.hasSelection) }
				);
		}
	};

	const hasDismiss = items.includes('dismissKeyboard');
	const scrollItems = hasDismiss ? items.filter((item) => item !== 'dismissKeyboard') : items;

	return (
		<View
			testID={props.testID ?? 'edytor-toolbar'}
			accessibilityRole="toolbar"
			style={[
				styles.bar,
				{ backgroundColor: colors.surface, borderTopColor: colors.border },
				chrome.styles.toolbar
			]}
		>
			<ScrollView
				horizontal
				style={{ flex: 1 }}
				keyboardShouldPersistTaps="always"
				showsHorizontalScrollIndicator={false}
				contentContainerStyle={[
					styles.barContent,
					{ paddingHorizontal: chrome.tokens.spacing.xs + 2 },
					chrome.styles.toolbarContent
				]}
			>
				{scrollItems.map((item, index) => {
					if (typeof item === 'string') return action(item, index);
					if ('mark' in item) {
						return (
							<BarButton
								key={index}
								chrome={chrome}
								name={item.icon ?? item.mark}
								label={item.label ?? (words as Record<string, string>)[item.mark] ?? item.mark}
								active={toolbar.isActive(item.mark)}
								disabled={locked || noSelection}
								onPress={() => toolbar.toggleMark(item.mark)}
								testID={`edytor-toolbar-${item.mark}`}
							/>
						);
					}
					if ('blockType' in item) {
						return (
							<BarButton
								key={index}
								chrome={chrome}
								name={item.icon ?? item.blockType}
								label={item.label ?? item.blockType}
								active={toolbar.blockType === item.blockType}
								disabled={locked || noSelection}
								onPress={() => toolbar.setBlockType(item.blockType, item.data)}
								testID={`edytor-toolbar-block-${item.blockType}`}
							/>
						);
					}
					return (
						<BarButton
							key={item.id}
							chrome={chrome}
							name={item.icon ?? item.id}
							label={item.label}
							active={!!item.active}
							disabled={!!item.disabled}
							onPress={item.onPress}
							testID={`edytor-toolbar-custom-${item.id}`}
						/>
					);
				})}
			</ScrollView>
			{hasDismiss ? (
				<View
					style={{
						flexDirection: 'row',
						alignItems: 'center',
						paddingRight: chrome.tokens.spacing.xs + 2
					}}
				>
					<Divider chrome={chrome} />
					{action('dismissKeyboard', items.length)}
				</View>
			) : null}
		</View>
	);
};
