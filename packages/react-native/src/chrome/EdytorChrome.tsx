/**
 * `<EdytorChrome>`: the whole native chrome, docked at the bottom of its parent.
 *
 * It decides one thing of its own: which panel shows. The panels the editor
 * opens (the slash menu, a trigger menu, the block menu, find) show because the
 * surface says they are open; the two the chrome opens itself (the link and the
 * table sheets) are its only state. It then tells the page how much of its
 * bottom the keyboard and the chrome cover, so the caret stays above them.
 *
 * Place it as the last child of the view that holds `<EdytorView>`:
 *
 *     <View style={{ flex: 1 }}>
 *       <EdytorView bridge={bridge} />
 *       <EdytorChrome bridge={bridge} />
 *     </View>
 */
import { useEffect, useState } from 'react';
import { Platform, View, type StyleProp, type ViewStyle } from 'react-native';
import { useEdytorState } from '../hooks.js';
import { NativeBlockActionSheet } from './NativeBlockActionSheet.js';
import { NativeFindBar } from './NativeFindBar.js';
import { NativeLinkSheet } from './NativeLinkSheet.js';
import { NativeSlashSheet } from './NativeSlashSheet.js';
import { NativeTableSheet } from './NativeTableSheet.js';
import { NativeToolbar, type ToolbarItem } from './NativeToolbar.js';
import { NativeTriggerMenu } from './NativeTriggerMenu.js';
import { chromeProps, type ChromeProps } from './palette.js';
import { useKeyboardHeight } from './parts.js';

export type EdytorChromeProps = ChromeProps & {
	readonly toolbar?: readonly ToolbarItem[];
	/**
	 * The height the keyboard covers under the chrome, in points.
	 * `'auto'` (default) reads React Native's keyboard events on iOS and is 0 on
	 * Android, whose window resizes with the keyboard (`adjustResize`). Pass a
	 * number when something else moves your layout (a keyboard controller
	 * library, `adjustNothing`).
	 */
	readonly keyboardHeight?: number | 'auto';
	/** The safe-area bottom inset, used while the keyboard is closed. */
	readonly bottomInset?: number;
	/** Show the toolbar while the editor has no focus. Default `false`. */
	readonly alwaysShowToolbar?: boolean;
	/** Tell the page what the chrome covers (`bridge.setInsets`). Default `true`. */
	readonly manageInsets?: boolean;
	/** Open a link from the link sheet. */
	readonly onOpenLink?: (href: string) => void;
	readonly sheetMaxHeight?: number;
	readonly style?: StyleProp<ViewStyle>;
	readonly testID?: string;
};

type Panel = 'link' | 'table' | null;

export const EdytorChrome = (props: EdytorChromeProps) => {
	const { bridge, keyboardHeight = 'auto', bottomInset = 0, manageInsets = true } = props;
	const shared = chromeProps(props);
	const measured = useKeyboardHeight();
	const keyboard =
		keyboardHeight === 'auto' ? (Platform.OS === 'ios' ? measured : 0) : keyboardHeight;

	const focused = useEdytorState(bridge, (s) => s.doc.focused);
	const readonly = useEdytorState(bridge, (s) => s.doc.readonly);
	const slashOpen = useEdytorState(bridge, (s) => s.slash.open);
	const triggerOpen = useEdytorState(bridge, (s) => s.trigger.open);
	const blockMenuOpen = useEdytorState(bridge, (s) => s.blockMenu.open);
	const findOpen = useEdytorState(bridge, (s) => s.find.open);

	const [panel, setPanel] = useState<Panel>(null);
	/** The insert menu was opened from the toolbar: it takes its query from a field. */
	const [searching, setSearching] = useState(false);
	const [height, setHeight] = useState(0);

	useEffect(() => {
		if (!slashOpen) setSearching(false);
	}, [slashOpen]);
	useEffect(() => {
		if (readonly) setPanel(null);
	}, [readonly]);

	// A panel with a text field of its own takes the focus from the page: the
	// chrome stays while one is up, whatever the editor's focus says.
	const fieldPanel = panel === 'link' || findOpen || (slashOpen && searching);
	const sheet = panel !== null || slashOpen || blockMenuOpen;
	// Another input's keyboard is not the editor's: only the editor's focus and its own panels count.
	const visible = !!props.alwaysShowToolbar || focused || fieldPanel || sheet || triggerOpen;
	const covered = visible ? height + keyboard : 0;

	useEffect(() => {
		if (manageInsets) bridge.setInsets({ keyboard: covered });
	}, [bridge, manageInsets, covered]);

	if (!visible) return null;

	const back = () => bridge.focus();
	const sheetProps = props.sheetMaxHeight !== undefined ? { maxHeight: props.sheetMaxHeight } : {};

	return (
		<View
			testID={props.testID ?? 'edytor-chrome'}
			pointerEvents="box-none"
			onLayout={(event) => setHeight(Math.round(event.nativeEvent.layout.height))}
			style={[
				{
					position: 'absolute',
					left: 0,
					right: 0,
					bottom: keyboard,
					paddingBottom: keyboard > 0 || measured > 0 ? 0 : bottomInset
				},
				props.style
			]}
		>
			<NativeTriggerMenu {...shared} />
			{findOpen ? (
				<NativeFindBar {...shared} replace={!readonly} onClose={back} />
			) : panel === 'link' ? (
				<NativeLinkSheet
					{...shared}
					onClose={() => {
						setPanel(null);
						back();
					}}
					{...(props.onOpenLink ? { onOpenLink: props.onOpenLink } : {})}
				/>
			) : panel === 'table' ? (
				<NativeTableSheet {...shared} {...sheetProps} onClose={() => setPanel(null)} />
			) : blockMenuOpen ? (
				<NativeBlockActionSheet {...shared} {...sheetProps} onDone={back} />
			) : slashOpen ? (
				<NativeSlashSheet {...shared} {...sheetProps} searchable={searching} onDone={back} />
			) : null}
			{findOpen || readonly ? null : (
				<NativeToolbar
					{...shared}
					{...(props.toolbar ? { items: props.toolbar } : {})}
					onLinkPress={() => setPanel((open) => (open === 'link' ? null : 'link'))}
					onTablePress={() => setPanel((open) => (open === 'table' ? null : 'table'))}
					onInsertPress={() => {
						setPanel(null);
						setSearching(true);
						bridge.command({ name: 'slash.openInsert' });
					}}
				/>
			)}
		</View>
	);
};
