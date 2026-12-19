/**
 * A structural subset of `react-native-webview`'s types: exactly what this
 * package uses (see `types/react-native.d.ts` for why it exists).
 */
declare module 'react-native-webview' {
	import { Component } from 'react';
	import type { StyleProp, ViewStyle } from 'react-native';

	export interface WebViewMessageEvent {
		nativeEvent: { data: string; url?: string };
	}
	export interface ShouldStartLoadRequest {
		url: string;
		navigationType?: 'click' | 'formsubmit' | 'backforward' | 'reload' | 'formresubmit' | 'other';
		isTopFrame?: boolean;
		mainDocumentURL?: string;
	}
	export interface WebViewTerminatedEvent {
		nativeEvent: Record<string, unknown>;
	}
	export interface WebViewRenderProcessGoneEvent {
		nativeEvent: { didCrash: boolean };
	}
	export interface WebViewErrorEvent {
		nativeEvent: { code?: number; description?: string; url?: string };
	}

	export interface WebViewProps {
		source?: { html: string; baseUrl?: string } | { uri: string };
		style?: StyleProp<ViewStyle>;
		containerStyle?: StyleProp<ViewStyle>;
		originWhitelist?: readonly string[];
		javaScriptEnabled?: boolean;
		domStorageEnabled?: boolean;
		onMessage?: (event: WebViewMessageEvent) => void;
		onShouldStartLoadWithRequest?: (request: ShouldStartLoadRequest) => boolean;
		onContentProcessDidTerminate?: (event: WebViewTerminatedEvent) => void;
		onRenderProcessGone?: (event: WebViewRenderProcessGoneEvent) => void;
		onError?: (event: WebViewErrorEvent) => void;
		keyboardDisplayRequiresUserAction?: boolean;
		hideKeyboardAccessoryView?: boolean;
		automaticallyAdjustContentInsets?: boolean;
		contentInsetAdjustmentBehavior?: 'automatic' | 'scrollableAxes' | 'never' | 'always';
		scrollEnabled?: boolean;
		bounces?: boolean;
		overScrollMode?: 'always' | 'content' | 'never';
		webviewDebuggingEnabled?: boolean;
		setSupportMultipleWindows?: boolean;
		allowsLinkPreview?: boolean;
		dataDetectorTypes?: 'none' | 'all' | readonly string[];
		textInteractionEnabled?: boolean;
		showsVerticalScrollIndicator?: boolean;
		showsHorizontalScrollIndicator?: boolean;
		mixedContentMode?: 'never' | 'always' | 'compatibility';
		cacheEnabled?: boolean;
		incognito?: boolean;
		allowFileAccess?: boolean;
		androidLayerType?: 'none' | 'software' | 'hardware';
		pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only';
		testID?: string;
	}

	export class WebView extends Component<WebViewProps> {
		injectJavaScript(script: string): void;
		reload(): void;
		requestFocus(): void;
		stopLoading(): void;
	}
	export default WebView;
}
