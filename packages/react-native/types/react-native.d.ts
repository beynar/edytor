/**
 * A structural subset of `react-native`'s types: exactly what this package uses.
 *
 * `react-native` is a peer dependency and is not installed in this repository
 * (the root lockfile stays the only one), so `tsconfig.json` maps the module to
 * this file for type checking. It is never published: the emitted declarations
 * import `react-native` by name and resolve to the app's real types.
 */
declare module 'react-native' {
	import {
		Component,
		type ComponentType,
		type ReactElement,
		type ReactNode,
		type Ref
	} from 'react';

	export type ColorValue = string;
	export type DimensionValue = number | `${number}%` | 'auto';

	export interface ViewStyle {
		[key: string]: unknown;
	}
	export interface TextStyle extends ViewStyle {}
	export type StyleProp<T> = T | readonly StyleProp<T>[] | false | null | undefined;

	export interface LayoutChangeEvent {
		nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
	}
	export interface NativeSyntheticEvent<T> {
		nativeEvent: T;
	}

	export type AccessibilityRole =
		| 'button'
		| 'link'
		| 'search'
		| 'text'
		| 'toolbar'
		| 'menu'
		| 'menuitem'
		| 'checkbox'
		| 'switch'
		| 'header'
		| 'none';

	export interface AccessibilityProps {
		accessible?: boolean;
		accessibilityLabel?: string;
		accessibilityHint?: string;
		accessibilityRole?: AccessibilityRole;
		accessibilityState?: {
			disabled?: boolean;
			selected?: boolean;
			checked?: boolean | 'mixed';
			busy?: boolean;
			expanded?: boolean;
		};
	}

	export interface ViewProps extends AccessibilityProps {
		children?: ReactNode;
		style?: StyleProp<ViewStyle>;
		testID?: string;
		pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only';
		onLayout?: (event: LayoutChangeEvent) => void;
		collapsable?: boolean;
	}
	export interface ViewInstance {
		measureInWindow?: (
			callback: (x: number, y: number, width: number, height: number) => void
		) => void;
	}
	export const View: ComponentType<ViewProps & { ref?: Ref<ViewInstance> }>;

	export interface TextProps extends AccessibilityProps {
		children?: ReactNode;
		style?: StyleProp<TextStyle>;
		numberOfLines?: number;
		ellipsizeMode?: 'head' | 'middle' | 'tail' | 'clip';
		allowFontScaling?: boolean;
		testID?: string;
	}
	export const Text: ComponentType<TextProps>;

	export interface PressableStateCallbackType {
		readonly pressed: boolean;
	}
	export interface PressableProps extends AccessibilityProps {
		children?: ReactNode | ((state: PressableStateCallbackType) => ReactNode);
		style?: StyleProp<ViewStyle> | ((state: PressableStateCallbackType) => StyleProp<ViewStyle>);
		onPress?: () => void;
		onLongPress?: () => void;
		disabled?: boolean;
		hitSlop?: number | { top?: number; left?: number; bottom?: number; right?: number };
		testID?: string;
		android_ripple?: { color?: ColorValue; borderless?: boolean };
	}
	export const Pressable: ComponentType<PressableProps>;

	export interface ScrollViewProps extends ViewProps {
		horizontal?: boolean;
		keyboardShouldPersistTaps?: 'always' | 'never' | 'handled' | boolean;
		showsHorizontalScrollIndicator?: boolean;
		showsVerticalScrollIndicator?: boolean;
		contentContainerStyle?: StyleProp<ViewStyle>;
		bounces?: boolean;
		keyboardDismissMode?: 'none' | 'on-drag' | 'interactive';
	}
	export const ScrollView: ComponentType<ScrollViewProps>;

	export interface ListRenderItemInfo<T> {
		item: T;
		index: number;
	}
	export interface FlatListProps<T> extends ScrollViewProps {
		data: readonly T[] | null | undefined;
		renderItem: (info: ListRenderItemInfo<T>) => ReactElement | null;
		keyExtractor?: (item: T, index: number) => string;
		extraData?: unknown;
		initialNumToRender?: number;
		ListEmptyComponent?: ReactElement | ComponentType | null;
		ListHeaderComponent?: ReactElement | ComponentType | null;
		ItemSeparatorComponent?: ComponentType | null;
		getItemLayout?: (
			data: ArrayLike<T> | null | undefined,
			index: number
		) => { length: number; offset: number; index: number };
	}
	export function FlatList<T>(props: FlatListProps<T> & { ref?: Ref<unknown> }): ReactElement;

	export interface TextInputProps extends AccessibilityProps {
		style?: StyleProp<TextStyle>;
		value?: string;
		defaultValue?: string;
		placeholder?: string;
		placeholderTextColor?: ColorValue;
		onChangeText?: (text: string) => void;
		onSubmitEditing?: () => void;
		onFocus?: () => void;
		onBlur?: () => void;
		autoFocus?: boolean;
		autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
		autoCorrect?: boolean;
		keyboardType?: 'default' | 'url' | 'email-address' | 'numeric' | 'web-search';
		returnKeyType?: 'done' | 'go' | 'next' | 'search' | 'send';
		keyboardAppearance?: 'default' | 'light' | 'dark';
		selectTextOnFocus?: boolean;
		clearButtonMode?: 'never' | 'while-editing' | 'unless-editing' | 'always';
		testID?: string;
	}
	export class TextInput extends Component<TextInputProps> {
		focus(): void;
		blur(): void;
		clear(): void;
		isFocused(): boolean;
	}

	export interface ActivityIndicatorProps {
		size?: 'small' | 'large' | number;
		color?: ColorValue;
		style?: StyleProp<ViewStyle>;
	}
	export const ActivityIndicator: ComponentType<ActivityIndicatorProps>;

	export const StyleSheet: {
		create<T extends Record<string, ViewStyle | TextStyle>>(styles: T): T;
		readonly hairlineWidth: number;
		readonly absoluteFillObject: ViewStyle;
		flatten<T>(style: StyleProp<T>): T;
	};

	export const Dimensions: {
		get(dim: 'window' | 'screen'): {
			readonly width: number;
			readonly height: number;
			readonly scale: number;
			readonly fontScale: number;
		};
	};

	export const Platform: {
		readonly OS: 'ios' | 'android' | 'web' | 'windows' | 'macos';
		readonly Version: number | string;
		select<T>(options: { ios?: T; android?: T; default?: T; native?: T; web?: T }): T | undefined;
	};

	export interface EmitterSubscription {
		remove(): void;
	}
	export interface KeyboardEvent {
		endCoordinates: { screenX: number; screenY: number; width: number; height: number };
		duration?: number;
		easing?: string;
	}
	export type KeyboardEventName =
		| 'keyboardWillShow'
		| 'keyboardDidShow'
		| 'keyboardWillHide'
		| 'keyboardDidHide'
		| 'keyboardWillChangeFrame'
		| 'keyboardDidChangeFrame';
	export const Keyboard: {
		addListener(
			name: KeyboardEventName,
			listener: (event: KeyboardEvent) => void
		): EmitterSubscription;
		dismiss(): void;
	};

	export const Easing: {
		readonly bezier: (x1: number, y1: number, x2: number, y2: number) => (t: number) => number;
		readonly out: (easing: (t: number) => number) => (t: number) => number;
		readonly cubic: (t: number) => number;
	};

	export namespace Animated {
		export class Value {
			constructor(value: number);
			setValue(value: number): void;
			addListener(fn: (event: { value: number }) => void): string;
			removeListener(id: string): void;
			stopAnimation(callback?: (value: number) => void): void;
		}
		export function multiply(
			a: Value | number,
			b: Value | number
		): Pick<Value, 'addListener' | 'removeListener'>;
		export interface CompositeAnimation {
			start(callback?: (result: { finished: boolean }) => void): void;
			stop(): void;
		}
		export function timing(
			value: Value,
			config: {
				toValue: number;
				duration?: number;
				easing?: (t: number) => number;
				useNativeDriver: boolean;
			}
		): CompositeAnimation;
		export interface ViewInstance {
			measureInWindow?: (
				callback: (x: number, y: number, width: number, height: number) => void
			) => void;
		}
		export const View: ComponentType<ViewProps & { ref?: Ref<ViewInstance> }>;
	}

	export type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';
	export const AppState: {
		readonly currentState: AppStateStatus;
		addEventListener(
			type: 'change',
			listener: (state: AppStateStatus) => void
		): EmitterSubscription;
	};

	export function useColorScheme(): 'light' | 'dark' | null | undefined;
}

declare const __DEV__: boolean;
