/**
 * `<EdytorChrome>`: the whole native chrome, docked at the bottom of its parent.
 *
 * Supports all 3 customization tiers:
 * 1. **Tokens (`theme` / `scheme` / `palette`):** pass the same `EdytorTheme`
 *    you pass to `<EdytorView>` for matched colours, spacing, radii & fonts.
 * 2. **Stylesheets (`styles`):** override any visual slot (`ChromeStyles`).
 * 3. **Full component replacement (`components`):** replace any whole panel
 *    (`Toolbar`, `SlashSheet`, `TriggerMenu`, `BlockActionSheet`, `TableSheet`,
 *    `LinkSheet`, `FindBar`) or atomic primitive (`ToolbarButton`, `MenuRow`,
 *    `Sheet`, `TextButton`) with your own React Native component receiving full
 *    strongly-typed controller state and actions.
 *
 * Animates keyboard motion at 120fps on the native UI thread via `Animated.View`
 * (`translateY`, `useNativeDriver: true`), or accepts an external `Animated.Value`.
 */
import { useEpoch } from '../hooks.js';
import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Animated, View, type StyleProp, type ViewInstance, type ViewStyle } from 'react-native';
import type { BridgeClient } from '../bridgeClient.js';
import {
	useEdytorBlockMenu,
	useEdytorFind,
	useEdytorLink,
	useEdytorSlash,
	useEdytorState,
	useEdytorTable,
	useEdytorToolbar,
	useEdytorTrigger
} from '../hooks.js';
import { NativeBlockActionSheet } from './NativeBlockActionSheet.js';
import { NativeFindBar } from './NativeFindBar.js';
import { NativeLinkSheet } from './NativeLinkSheet.js';
import { NativeSlashSheet } from './NativeSlashSheet.js';
import { NativeTableSheet } from './NativeTableSheet.js';
import { DEFAULT_TOOLBAR, NativeToolbar, type ToolbarItem } from './NativeToolbar.js';
import { NativeTriggerMenu } from './NativeTriggerMenu.js';
import {
	chromeProps,
	useChrome,
	type ChromeContext,
	type ChromePrimitiveComponents,
	type ChromeProps
} from './palette.js';
import { useKeyboardAnimation } from './parts.js';

// ── Tier 3: Full panel replacement prop contracts ────────────────────────────

import { pickMedia, type MediaKind, type MediaPicker } from '../mediaPicker.js';
export type { MediaKind, PickedMedia, MediaPicker } from '../mediaPicker.js';

const MEDIA_KINDS: ReadonlySet<string> = new Set<MediaKind>(['image', 'video', 'audio', 'file']);

export type ToolbarSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly toolbar: ReturnType<typeof useEdytorToolbar>;
	readonly link: ReturnType<typeof useEdytorLink>;
	readonly table: ReturnType<typeof useEdytorTable>;
	readonly findAvailable: boolean;
	readonly items: readonly ToolbarItem[];
	readonly onLinkPress: () => void;
	readonly onTablePress: () => void;
	readonly onImagePress?: () => void;
	readonly onInsertPress: () => void;
	readonly onDismissPress?: () => void;
};

export type SlashSheetSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly slash: ReturnType<typeof useEdytorSlash>;
	readonly searchable: boolean;
	readonly maxHeight?: number;
	readonly onDone: (picked: boolean) => void;
};

export type TriggerMenuSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly trigger: ReturnType<typeof useEdytorTrigger>;
};

export type BlockActionSheetSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly menu: ReturnType<typeof useEdytorBlockMenu>;
	readonly maxHeight?: number;
	readonly onDone: (acted: boolean) => void;
};

export type TableSheetSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly table: ReturnType<typeof useEdytorTable>;
	readonly maxHeight?: number;
	readonly onClose: () => void;
};

export type LinkSheetSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly link: ReturnType<typeof useEdytorLink>;
	readonly onClose: () => void;
	readonly onOpenLink?: (href: string) => void;
};

export type FindBarSlotProps = {
	readonly bridge: BridgeClient;
	readonly chrome: ChromeContext;
	readonly find: ReturnType<typeof useEdytorFind>;
	readonly replace: boolean;
	readonly onClose: () => void;
};

/**
 * Tier 3 — replace any entire chrome panel and/or atomic primitive.
 * Every panel receives live controller state, ready-to-call actions and the
 * resolved `chrome` context (`tokens`, `colors`, `words`, `styles`, `haptic`, `icon`).
 */
export type ChromeComponents = ChromePrimitiveComponents & {
	readonly Toolbar?: ComponentType<ToolbarSlotProps>;
	readonly SlashSheet?: ComponentType<SlashSheetSlotProps>;
	readonly TriggerMenu?: ComponentType<TriggerMenuSlotProps>;
	readonly BlockActionSheet?: ComponentType<BlockActionSheetSlotProps>;
	readonly TableSheet?: ComponentType<TableSheetSlotProps>;
	readonly LinkSheet?: ComponentType<LinkSheetSlotProps>;
	readonly FindBar?: ComponentType<FindBarSlotProps>;
};

export type KeyboardMotion = {
	/** Native negative translation, including the node returned by useKeyboardAnimation(). */
	readonly translateY: Animated.Value | ReturnType<typeof Animated.multiply>;
	readonly height: number;
};
export type ChromeLayout = {
	readonly chromeVisible: boolean;
	readonly coveredHeight: number;
	readonly keyboardHeight: number;
	readonly panel: Panel;
};
export type EdytorChromeProps = Omit<ChromeProps, 'components'> & {
	readonly toolbar?: readonly ToolbarItem[];
	/** Tier 3 — replace whole panels and/or reusable primitives. */
	readonly components?: ChromeComponents;
	/**
	 * The height the keyboard covers under the chrome, in points, or a native-driven
	 * `Animated.Value` (negative vertical translation). A paired height is the measured overlap in points.
	 * `'auto'` (default) animates smoothly on iOS using `keyboardWillShow`/`Hide`
	 * with `useNativeDriver: true` and measures the real keyboard overlap on Android
	 * so both `adjustResize` and edge-to-edge (Expo 58 / Android 15+) work automatically.
	 */
	readonly keyboardHeight?: number | Animated.Value | KeyboardMotion | 'auto';
	/** Report the overlap including the toolbar, the open sheet and the keyboard. */
	readonly onChromeLayout?: (layout: ChromeLayout) => void;
	/** The safe-area bottom inset, used while the keyboard is closed. */
	readonly bottomInset?: number;
	/** Show the toolbar while the editor has no focus. Default `false`. */
	readonly alwaysShowToolbar?: boolean;
	/** Tell the page what the chrome covers (`bridge.setInsets`). Default `true`. */
	readonly manageInsets?: boolean;
	/** Override the bridge's external link handler in the link sheet. */
	readonly onOpenLink?: (href: string) => void;
	/**
	 * Optional native media picker hook (e.g. `expo-image-picker` or a document picker).
	 * Wired to the `'image'` toolbar action and the `image` / `video` / `audio` / `file` slash items.
	 */
	readonly onPickMedia?: MediaPicker;
	readonly onPickerError?: (error: unknown) => void;
	readonly sheetMaxHeight?: number;
	readonly style?: StyleProp<ViewStyle>;
	readonly testID?: string;
};

// ── Thin slot adapters (only mount hooks when a Tier 3 panel override is used) ─

const CustomToolbarHost = ({
	Component,
	bridge,
	chrome,
	items,
	onLinkPress,
	onTablePress,
	onImagePress,
	onInsertPress,
	onDismissPress
}: {
	Component: ComponentType<ToolbarSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
	items: readonly ToolbarItem[];
	onLinkPress: () => void;
	onTablePress: () => void;
	onImagePress?: () => void;
	onInsertPress: () => void;
	onDismissPress?: () => void;
}) => {
	const toolbar = useEdytorToolbar(bridge);
	const link = useEdytorLink(bridge);
	const table = useEdytorTable(bridge);
	const findAvailable = useEdytorState(bridge, (s) => s.find.available);
	return (
		<Component
			bridge={bridge}
			chrome={chrome}
			toolbar={toolbar}
			link={link}
			table={table}
			findAvailable={findAvailable}
			items={items}
			onLinkPress={onLinkPress}
			onTablePress={onTablePress}
			{...(onImagePress ? { onImagePress } : {})}
			onInsertPress={onInsertPress}
			{...(onDismissPress ? { onDismissPress } : {})}
		/>
	);
};

const CustomSlashHost = ({
	Component,
	bridge,
	chrome,
	searchable,
	maxHeight,
	onDone
}: {
	Component: ComponentType<SlashSheetSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
	searchable: boolean;
	maxHeight?: number;
	onDone: (picked: boolean) => void;
}) => {
	const slash = useEdytorSlash(bridge);
	if (!slash.open) return null;
	return (
		<Component
			bridge={bridge}
			chrome={chrome}
			slash={slash}
			searchable={searchable}
			onDone={onDone}
			{...(maxHeight !== undefined ? { maxHeight } : {})}
		/>
	);
};

const CustomTriggerHost = ({
	Component,
	bridge,
	chrome
}: {
	Component: ComponentType<TriggerMenuSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
}) => {
	const trigger = useEdytorTrigger(bridge);
	if (!trigger.open) return null;
	return <Component bridge={bridge} chrome={chrome} trigger={trigger} />;
};

const CustomBlockHost = ({
	Component,
	bridge,
	chrome,
	maxHeight,
	onDone
}: {
	Component: ComponentType<BlockActionSheetSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
	maxHeight?: number;
	onDone: (acted: boolean) => void;
}) => {
	const menu = useEdytorBlockMenu(bridge);
	if (!menu.open) return null;
	return (
		<Component
			bridge={bridge}
			chrome={chrome}
			menu={menu}
			onDone={onDone}
			{...(maxHeight !== undefined ? { maxHeight } : {})}
		/>
	);
};

const CustomTableHost = ({
	Component,
	bridge,
	chrome,
	maxHeight,
	onClose
}: {
	Component: ComponentType<TableSheetSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
	maxHeight?: number;
	onClose: () => void;
}) => {
	const table = useEdytorTable(bridge);
	return (
		<Component
			bridge={bridge}
			chrome={chrome}
			table={table}
			onClose={onClose}
			{...(maxHeight !== undefined ? { maxHeight } : {})}
		/>
	);
};

const CustomLinkHost = ({
	Component,
	bridge,
	chrome,
	onClose,
	onOpenLink
}: {
	Component: ComponentType<LinkSheetSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
	onClose: () => void;
	onOpenLink?: (href: string) => void;
}) => {
	const link = useEdytorLink(bridge);
	const open = bridge.linkAction(link.href, onOpenLink);
	return (
		<Component
			bridge={bridge}
			chrome={chrome}
			link={link}
			onClose={onClose}
			{...(open ? { onOpenLink: open } : {})}
		/>
	);
};

const CustomFindHost = ({
	Component,
	bridge,
	chrome,
	replace,
	onClose
}: {
	Component: ComponentType<FindBarSlotProps>;
	bridge: BridgeClient;
	chrome: ChromeContext;
	replace: boolean;
	onClose: () => void;
}) => {
	const find = useEdytorFind(bridge);
	if (!find.available || !find.open) return null;
	return (
		<Component bridge={bridge} chrome={chrome} find={find} replace={replace} onClose={onClose} />
	);
};

type Panel = 'link' | 'table' | null;

export const EdytorChrome = (props: EdytorChromeProps) => {
	const epoch = useEpoch(props.bridge);
	const autoKeyboard = (props.keyboardHeight ?? 'auto') === 'auto';
	const anchorRef = useRef<ViewInstance | null>(null);
	const kb = useKeyboardAnimation(autoKeyboard, anchorRef);
	const anchor = autoKeyboard ? (
		<View
			ref={anchorRef}
			collapsable={false}
			pointerEvents="none"
			onLayout={kb.remeasure}
			style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 0 }}
		/>
	) : null;
	return (
		<>
			{anchor}
			<SessionChrome key={epoch} {...props} kb={kb} />
		</>
	);
};

const SessionChrome = (
	props: EdytorChromeProps & { readonly kb: ReturnType<typeof useKeyboardAnimation> }
) => {
	const {
		bridge,
		kb,
		keyboardHeight = 'auto',
		bottomInset = 0,
		manageInsets = true,
		components = {}
	} = props;
	const pendingPicker = useRef<AbortController | null>(null);
	useEffect(
		() => () => {
			pendingPicker.current?.abort();
		},
		[bridge]
	);
	const shared = chromeProps(props);
	const chrome = useChrome(shared);
	const autoKeyboard = keyboardHeight === 'auto';
	const motion =
		typeof keyboardHeight === 'object' && 'translateY' in keyboardHeight ? keyboardHeight : null;
	const animated =
		typeof keyboardHeight === 'object' && !('translateY' in keyboardHeight) ? keyboardHeight : null;
	const [sample, setSample] = useState(0);
	useEffect(() => {
		if (!animated) return;
		const id = animated.addListener(({ value }) => {
			const next = Math.round(Math.abs(value));
			setSample((prev) => (prev === next ? prev : next));
		});
		return () => animated.removeListener(id);
	}, [animated]);
	const measured =
		typeof keyboardHeight === 'number'
			? keyboardHeight
			: autoKeyboard
				? kb.height
				: (motion?.height ?? sample);
	const numericKeyboard = Number.isFinite(measured) ? Math.max(0, measured) : 0;

	const focused = useEdytorState(bridge, (s) => s.doc.focused);
	const blocksSelected = useEdytorState(bridge, (s) => s.selection.kind === 'blocks');
	const readonly = useEdytorState(bridge, (s) => s.doc.readonly);
	const slashOpen = useEdytorState(bridge, (s) => s.slash.open);
	const triggerOpen = useEdytorState(bridge, (s) => s.trigger.open);
	const blockMenuOpen = useEdytorState(bridge, (s) => s.blockMenu.open);
	const findOpen = useEdytorState(bridge, (s) => s.find.open);

	const [panel, setPanel] = useState<Panel>(null);
	/** The insert menu was opened from the toolbar: it takes its query from a field. */
	const [searching, setSearching] = useState(false);
	const [height, setHeight] = useState(0);
	/** True while the user is actively dragging a block on touch — lets touches pass through to the WebView edge scroll zone. */
	const [dndDragging, setDndDragging] = useState(false);

	useEffect(() => {
		return bridge.subscribeDnd((event) => {
			if (event.phase === 'pickup') {
				setDndDragging(true);
				chrome.haptic('impact');
			} else if (event.phase === 'target') {
				chrome.haptic('selection');
			} else if (event.phase === 'select') {
				setDndDragging(false);
				chrome.haptic('selection');
			} else if (event.phase === 'drop') {
				setDndDragging(false);
				chrome.haptic('success');
			} else {
				setDndDragging(false);
			}
		});
	}, [bridge, chrome]);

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
	// Another input's keyboard is not the editor's: only the editor's focus, a block
	// selection (e.g. after long-press select/drop), and its own panels count.
	const visible =
		!!props.alwaysShowToolbar || focused || blocksSelected || fieldPanel || sheet || triggerOpen;
	const covered = visible ? height + numericKeyboard : 0;

	const report = useRef(props.onChromeLayout);
	report.current = props.onChromeLayout;
	useEffect(() => {
		if (manageInsets) bridge.setChromeInset(covered);
		report.current?.({
			chromeVisible: visible,
			coveredHeight: covered,
			keyboardHeight: numericKeyboard,
			panel
		});
	}, [bridge, manageInsets, visible, covered, numericKeyboard, panel]);
	useEffect(
		() => () => {
			if (manageInsets) bridge.setChromeInset(undefined);
			report.current?.({ chromeVisible: false, coveredHeight: 0, keyboardHeight: 0, panel: null });
		},
		[bridge, manageInsets]
	);

	if (!visible) return null;

	const back = () => bridge.focus();
	const sheetProps = props.sheetMaxHeight !== undefined ? { maxHeight: props.sheetMaxHeight } : {};
	const onLinkPress = () => setPanel((open) => (open === 'link' ? null : 'link'));
	const onTablePress = () => setPanel((open) => (open === 'table' ? null : 'table'));
	const handlePickMedia = (kind: MediaKind, itemId?: string) => {
		if (!props.onPickMedia) return;
		setPanel(null);
		pendingPicker.current?.abort();
		const session = bridge.session;
		const owner = (pendingPicker.current = new AbortController());
		void pickMedia(bridge, kind, props.onPickMedia, itemId, owner.signal)
			.then((inserted) => {
				if (inserted && !session?.signal.aborted && !owner.signal.aborted) chrome.haptic('success');
			})
			.catch((error) => {
				if (!session?.signal.aborted && !owner.signal.aborted) props.onPickerError?.(error);
			});
	};
	const onImagePress = props.onPickMedia ? () => handlePickMedia('image') : undefined;
	const onInterceptSlash = props.onPickMedia
		? (itemId: string) => {
				if (!MEDIA_KINDS.has(itemId)) return false;
				handlePickMedia(itemId as MediaKind, itemId);
				return 'consume' as const;
			}
		: undefined;
	const onInsertPress = () => {
		setPanel(null);
		setSearching(true);
		bridge.command({ name: 'slash.openInsert' });
	};
	const onDismissPress = () => {
		setPanel(null);
		setSearching(false);
		if (slashOpen) bridge.command({ name: 'slash.close' });
		if (blockMenuOpen) bridge.command({ name: 'blockMenu.close' });
		if (triggerOpen) bridge.command({ name: 'trigger.close' });
	};

	const positionStyle: ViewStyle = autoKeyboard
		? { bottom: 0, transform: [{ translateY: kb.translateY }] }
		: typeof keyboardHeight === 'number'
			? { bottom: numericKeyboard }
			: { bottom: 0, transform: [{ translateY: motion?.translateY ?? animated! }] };

	const safeBottom = numericKeyboard > 0 || kb.height > 0 ? 0 : bottomInset;

	return (
		<Animated.View
			testID={props.testID ?? 'edytor-chrome'}
			pointerEvents={dndDragging ? 'none' : 'box-none'}
			onLayout={(event) => {
				const next = Math.round(event.nativeEvent.layout.height);
				setHeight((prev) => (prev === next ? prev : next));
			}}
			style={[
				{
					position: 'absolute',
					left: 0,
					right: 0,
					opacity: dndDragging ? 0.45 : 1
				},
				positionStyle,
				chrome.styles.container,
				props.style
			]}
		>
			{components.TriggerMenu ? (
				<CustomTriggerHost Component={components.TriggerMenu} bridge={bridge} chrome={chrome} />
			) : (
				<NativeTriggerMenu {...shared} />
			)}
			{findOpen ? (
				components.FindBar ? (
					<CustomFindHost
						Component={components.FindBar}
						bridge={bridge}
						chrome={chrome}
						replace={!readonly}
						onClose={back}
					/>
				) : (
					<NativeFindBar {...shared} replace={!readonly} onClose={back} />
				)
			) : panel === 'link' ? (
				components.LinkSheet ? (
					<CustomLinkHost
						Component={components.LinkSheet}
						bridge={bridge}
						chrome={chrome}
						onClose={() => {
							setPanel(null);
							back();
						}}
						{...(props.onOpenLink ? { onOpenLink: props.onOpenLink } : {})}
					/>
				) : (
					<NativeLinkSheet
						{...shared}
						onClose={() => {
							setPanel(null);
							back();
						}}
						{...(props.onOpenLink ? { onOpenLink: props.onOpenLink } : {})}
					/>
				)
			) : panel === 'table' ? (
				components.TableSheet ? (
					<CustomTableHost
						Component={components.TableSheet}
						bridge={bridge}
						chrome={chrome}
						{...sheetProps}
						onClose={() => setPanel(null)}
					/>
				) : (
					<NativeTableSheet {...shared} {...sheetProps} onClose={() => setPanel(null)} />
				)
			) : blockMenuOpen ? (
				components.BlockActionSheet ? (
					<CustomBlockHost
						Component={components.BlockActionSheet}
						bridge={bridge}
						chrome={chrome}
						{...sheetProps}
						onDone={back}
					/>
				) : (
					<NativeBlockActionSheet {...shared} {...sheetProps} onDone={back} />
				)
			) : slashOpen ? (
				components.SlashSheet ? (
					<CustomSlashHost
						Component={components.SlashSheet}
						bridge={bridge}
						chrome={chrome}
						{...sheetProps}
						searchable={searching}
						onDone={back}
					/>
				) : (
					<NativeSlashSheet
						{...shared}
						{...sheetProps}
						searchable={searching}
						{...(onInterceptSlash ? { onInterceptPick: onInterceptSlash } : {})}
						onDone={back}
					/>
				)
			) : null}
			{findOpen || readonly ? null : components.Toolbar ? (
				<CustomToolbarHost
					Component={components.Toolbar}
					bridge={bridge}
					chrome={chrome}
					items={props.toolbar ?? DEFAULT_TOOLBAR}
					onLinkPress={onLinkPress}
					onTablePress={onTablePress}
					{...(onImagePress ? { onImagePress } : {})}
					onInsertPress={onInsertPress}
					onDismissPress={onDismissPress}
				/>
			) : (
				<NativeToolbar
					{...shared}
					{...(props.toolbar ? { items: props.toolbar } : {})}
					onLinkPress={onLinkPress}
					onTablePress={onTablePress}
					{...(onImagePress ? { onImagePress } : {})}
					onInsertPress={onInsertPress}
					onDismissPress={onDismissPress}
				/>
			)}
			{safeBottom > 0 ? (
				<View style={{ height: safeBottom, backgroundColor: chrome.colors.surface }} />
			) : null}
		</Animated.View>
	);
};
