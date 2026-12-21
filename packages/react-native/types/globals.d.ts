/**
 * The globals React Native's runtime provides and `lib: ["ES2022"]` does not
 * declare (the React Native side compiles without the DOM library, so a stray
 * `document` or `window` in `src/` is a type error). An app's own type check
 * reads React Native's declarations instead: this file is never published.
 */
declare function setTimeout(handler: () => void, ms?: number): number;
declare function clearTimeout(handle: number | undefined): void;

interface AbortSignal {
	readonly aborted: boolean;
	addEventListener(type: 'abort', handler: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: 'abort', handler: () => void): void;
}
declare class AbortController {
	readonly signal: AbortSignal;
	abort(): void;
}
