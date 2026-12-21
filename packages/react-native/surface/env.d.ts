interface Window {
	ReactNativeWebView?: { postMessage(message: string): void };
	__edytorRecv?: (frame: unknown) => void;
}

declare module '*.css';
