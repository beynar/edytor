/** Build-time constants (`scripts/build-surface.mjs`) and the WebView's bridge. */
declare const __EDYTOR_VERSION__: string;

interface Window {
	ReactNativeWebView?: { postMessage(message: string): void };
	__edytorRecv?: (frame: unknown) => void;
}

declare module '*.css';
