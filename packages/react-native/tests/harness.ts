/**
 * A WebView, as far as the surface can tell: the built HTML string served at the
 * surface's origin, `window.ReactNativeWebView.postMessage` wired to the real
 * bridge client, and the client's injected scripts evaluated in the page.
 */
import type { Page } from '@playwright/test';
import {
	createBridgeClient,
	type BridgeClient,
	type BridgeClientOptions,
	type DocumentInit
} from '../src/bridgeClient.js';
import {
	parseSurfaceEnvelope,
	type EdytorTheme,
	type SurfaceMode,
	type SurfaceStateSnapshot,
	type SurfaceToHostMessage
} from '../src/protocol.js';
import { SURFACE_FULL_HTML, SURFACE_FULL_META } from '../src/generated/surfaceFullHtml.js';
import { SURFACE_BASE_URL, SURFACE_CORE_HTML, SURFACE_CORE_META } from '../src/surfaces.js';
import { injectInitTheme, resolveTheme } from '../src/theme.js';

export const htmlForMode = (mode: SurfaceMode): string =>
	mode === 'full' ? SURFACE_FULL_HTML : SURFACE_CORE_HTML;

export const metaForMode = (mode: SurfaceMode) =>
	mode === 'full' ? SURFACE_FULL_META : SURFACE_CORE_META;

declare global {
	interface Window {
		ReactNativeWebView?: { postMessage(data: string): void };
		__edytorRecv?: (frame: unknown) => void;
		__rnPost?: (data: string) => void;
		__early?: string[];
		__marker?: number;
	}
}

export type Received = { readonly epoch: number; readonly msg: SurfaceToHostMessage };

export type Surface = {
	readonly page: Page;
	readonly client: BridgeClient;
	/** Every message the page posted, in order. */
	readonly received: Received[];
	/** Every URL the page asked the network for. */
	readonly requests: string[];
	readonly pageErrors: string[];
	open(init: DocumentInit): Promise<void>;
	/** Wait for the state the surface reports to satisfy `test`. */
	state(
		test: (state: SurfaceStateSnapshot) => boolean,
		what?: string
	): Promise<SurfaceStateSnapshot>;
	text(): Promise<string>;
};

/** The served page: the built string with the first paint's theme written in. */
export const pageHtml = (mode: SurfaceMode, theme?: EdytorTheme, customHtml?: string): string =>
	injectInitTheme(customHtml ?? htmlForMode(mode), resolveTheme(theme));

export const serve = (page: Page, html: string) =>
	page.route(`${SURFACE_BASE_URL}**`, (route) =>
		route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
	);

export const mountSurface = async (
	page: Page,
	options: {
		mode?: SurfaceMode;
		html?: string;
		theme?: EdytorTheme;
		events?: BridgeClientOptions;
	} = {}
): Promise<Surface> => {
	const mode = options.mode ?? 'core';
	const client = createBridgeClient(options.events);
	const received: Received[] = [];
	const requests: string[] = [];
	const pageErrors: string[] = [];
	page.on('request', (request) => requests.push(request.url()));
	page.on('pageerror', (error) => pageErrors.push(error.message));

	await page.exposeFunction('__rnPost', (data: string) => {
		const frame = parseSurfaceEnvelope(data);
		for (const msg of frame?.msgs ?? []) received.push({ epoch: frame!.epoch, msg });
		client.handleMessage(data);
	});
	await page.addInitScript(() => {
		window.ReactNativeWebView = { postMessage: (data) => window.__rnPost!(data) };
	});
	// `injectJavaScript`: the script runs in the page, outside its content policy.
	client.attach((script) => void page.evaluate(script).catch(() => undefined));
	await serve(page, pageHtml(mode, options.theme, options.html));
	await page.goto(SURFACE_BASE_URL);

	const waitFor = async <T>(read: () => T | undefined, what: string): Promise<T> => {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const value = read();
			if (value !== undefined) return value;
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
			// A turn of the page: what it posted since reaches the client before the next read.
			await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
		}
	};

	return {
		page,
		client,
		received,
		requests,
		pageErrors,
		async open(init) {
			client.open(init);
			const epoch = client.current!.epoch;
			await waitFor(
				() => (client.hydrated && client.current?.epoch === epoch ? true : undefined),
				`"${init.docKey}" to hydrate`
			);
			// The first state follows the hydration in the same frame or the next.
			await waitFor(
				() => (client.getState().doc.version > 0 ? true : undefined),
				`the first state of "${init.docKey}"`
			);
		},
		state: (test, what = 'a state') =>
			waitFor(() => (test(client.getState()) ? client.getState() : undefined), what),
		text: () => page.evaluate(() => document.querySelector('#edytor-root')?.textContent ?? '')
	};
};

export const paragraph = (id: string, text: string) => ({
	id,
	type: 'paragraph',
	runs: text ? [{ text }] : []
});
