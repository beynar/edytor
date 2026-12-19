import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
	useColorScheme: () => 'light',
	StyleSheet: { create: <T>(s: T) => s, hairlineWidth: 1 },
	Platform: { OS: 'ios' },
	Dimensions: { get: () => ({ width: 400, height: 800, scale: 3, fontScale: 1 }) },
	Animated: { Value: class {}, View: () => null, timing: () => ({ start() {}, stop() {} }) },
	Easing: { bezier: () => (t: number) => t, out: () => (t: number) => t, cubic: (t: number) => t },
	Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} }
}));

import { createBridgeClient } from '../src/bridgeClient.js';
import {
	computeKeyboardOverlap,
	darkPalette,
	lightPalette,
	tokensFromTheme,
	type ChromeComponents,
	type ChromeStyles
} from '../src/chrome/index.js';
import {
	envelope,
	parseHostEnvelope,
	PROTOCOL_VERSION,
	type EdytorTheme,
	type HostToSurfaceMessage
} from '../src/protocol.js';
import { resolveTheme, sameTheme } from '../src/theme.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('core vs full surface bundle split', () => {
	it('default entry never imports surfaceFullHtml', () => {
		const files = ['src/index.ts', 'src/surfaces.ts', 'src/EdytorView.tsx', 'src/pool.ts'];
		for (const file of files) {
			const source = readFileSync(path.join(pkgRoot, file), 'utf8');
			expect(source).not.toMatch(/from\s+['"][^'"]*surfaceFullHtml/);
			expect(source).not.toMatch(/from\s+['"]\.\/full\.js['"]/);
		}
	});
});

describe('Tier 1 unified tokens & fast theme equality', () => {
	it('matches surface defaults and chrome defaults identically in light and dark', () => {
		const lightSurface = resolveTheme({ scheme: 'light' });
		const lightChrome = tokensFromTheme({ scheme: 'light' });
		expect(lightChrome.colors.surface).toBe(lightSurface.background);
		expect(lightChrome.colors.text).toBe(lightSurface.foreground);
		expect(lightChrome.colors.accent).toBe(lightSurface.vars['--primary']);
		expect(lightChrome.colors.border).toBe(lightSurface.vars['--border']);
		expect(lightChrome.colors).toEqual(lightPalette);

		const darkSurface = resolveTheme({ scheme: 'dark' });
		const darkChrome = tokensFromTheme({ scheme: 'dark' });
		expect(darkChrome.colors.surface).toBe(darkSurface.background);
		expect(darkChrome.colors.text).toBe(darkSurface.foreground);
		expect(darkChrome.colors.accent).toBe(darkSurface.vars['--primary']);
		expect(darkChrome.colors.border).toBe(darkSurface.vars['--border']);
		expect(darkChrome.colors).toEqual(darkPalette);
	});

	it('derives colours, spacing, radius and typography from one shared EdytorTheme', () => {
		const theme: EdytorTheme = {
			scheme: 'dark',
			background: '#10141c',
			foreground: '#f1f5f9',
			colors: { primary: '#f59e0b', border: '#334155', raised: '#1e293b' },
			spacing: { xs: 2, sm: 6, md: 10, lg: 20 },
			radius: { sm: 4, md: 12, lg: 16 },
			typography: { fontFamily: 'Inter', fontSize: 17, labelSize: 14 }
		};
		const surface = resolveTheme(theme);
		const chrome = tokensFromTheme(theme);

		expect(surface.background).toBe('#10141c');
		expect(surface.vars['--radius']).toBe('12px');
		expect(surface.vars['--edytor-rn-font']).toBe('Inter');
		expect(surface.vars['--edytor-rn-font-size']).toBe('17px');
		expect(surface.vars['--edytor-rn-pad-x']).toBe('20px');

		expect(chrome.colors.surface).toBe('#10141c');
		expect(chrome.colors.raised).toBe('#1e293b');
		expect(chrome.colors.accent).toBe('#f59e0b');
		expect(chrome.spacing).toEqual({ xs: 2, sm: 6, md: 10, lg: 20 });
		expect(chrome.radius).toEqual({ sm: 4, md: 12, lg: 16 });
		expect(chrome.typography).toMatchObject({ fontFamily: 'Inter', fontSize: 17, labelSize: 14 });
	});

	it('sameTheme compares themes structurally without JSON.stringify', () => {
		const spy = vi.spyOn(JSON, 'stringify');
		const bigFont = {
			family: 'CustomSans',
			src: `data:font/woff2;base64,${'A'.repeat(100_000)}`,
			weight: '400'
		} as const;
		const a: EdytorTheme = {
			scheme: 'dark',
			background: '#111',
			colors: { primary: '#09f' },
			spacing: { sm: 8 },
			radius: { md: 10 },
			fonts: [bigFont]
		};
		const b: EdytorTheme = {
			scheme: 'dark',
			background: '#111',
			colors: { primary: '#09f' },
			spacing: { sm: 8 },
			radius: { md: 10 },
			fonts: [bigFont]
		};
		expect(sameTheme(a, b)).toBe(true);
		expect(sameTheme(a, { ...b, background: '#222' })).toBe(false);
		expect(sameTheme(a, { ...b, radius: { md: 12 } })).toBe(false);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it('Tier 2 styles and Tier 3 component contracts compile cleanly', () => {
		const styles: ChromeStyles = {
			container: { paddingHorizontal: 4 },
			toolbar: { borderTopWidth: 1 },
			toolbarButtonActive: { opacity: 0.9 },
			sheet: { maxHeight: 360 }
		};
		const components: ChromeComponents = {
			Toolbar: () => null,
			SlashSheet: () => null,
			ToolbarButton: () => null,
			MenuRow: () => null,
			Sheet: () => null
		};
		expect(Object.keys(styles)).toHaveLength(4);
		expect(Object.keys(components)).toHaveLength(5);
	});
});

describe('120fps layout opt-in & custom bridge channel', () => {
	const extractMsgs = (script: string): readonly HostToSurfaceMessage[] => {
		const match = /__edytorRecv\((.*)\);true;$/.exec(script);
		if (!match) return [];
		return parseHostEnvelope(JSON.parse(match[1]!))?.msgs ?? [];
	};

	it('sends host.watchLayout only on 0 <-> >0 layout listener transitions', () => {
		const sent: HostToSurfaceMessage[] = [];
		const client = createBridgeClient();
		client.attach((script) => sent.push(...extractMsgs(script)));
		client.open({ docKey: 'a' });
		client.handleMessage(
			JSON.stringify(
				envelope(
					[{ type: 'surface.ready', mode: 'core', protocol: PROTOCOL_VERSION, edytor: '10.2.0' }],
					0
				)
			)
		);
		sent.length = 0;

		const off1 = client.subscribeLayout(() => {});
		const off2 = client.subscribeLayout(() => {});
		expect(sent).toEqual([{ type: 'host.watchLayout', enabled: true }]);

		sent.length = 0;
		off1();
		expect(sent).toEqual([]);

		off2();
		expect(sent).toEqual([{ type: 'host.watchLayout', enabled: false }]);
	});

	it('routes intent.custom, patchBlock and requestCustom cleanly', async () => {
		const sent: HostToSurfaceMessage[] = [];
		const events: { event: string; payload: unknown }[] = [];
		const client = createBridgeClient({
			onCustomEvent: (event, payload) => events.push({ event, payload })
		});
		client.attach((script) => sent.push(...extractMsgs(script)));
		client.open({ docKey: 'a' });
		client.handleMessage(
			JSON.stringify(
				envelope(
					[{ type: 'surface.ready', mode: 'core', protocol: PROTOCOL_VERSION, edytor: '10.2.0' }],
					0
				)
			)
		);
		client.handleMessage(
			JSON.stringify(envelope([{ type: 'surface.hydrated', docKey: 'a', ms: 1, blocks: 1 }], 1))
		);
		sent.length = 0;

		client.patchBlock('b1', { title: 'Updated' });
		client.sendCustom('toggleCard', { id: 'b1' });
		const pending = client.requestCustom<{ count: number }>('countBlocks');

		expect(sent).toEqual([
			{ type: 'host.cmd', cmd: { name: 'block.patch', blockId: 'b1', data: { title: 'Updated' } } },
			{ type: 'host.cmd', cmd: { name: 'custom', action: 'toggleCard', payload: { id: 'b1' } } },
			{ type: 'host.cmd', reqId: 1, cmd: { name: 'custom', action: 'countBlocks' } }
		]);

		client.handleMessage(
			JSON.stringify(
				envelope(
					[
						{ type: 'intent.custom', event: 'cardTapped', payload: { id: 'b1' } },
						{ type: 'surface.ack', reqId: 1, ok: true, result: { count: 4 } }
					],
					1
				)
			)
		);

		expect(await pending).toEqual({ count: 4 });
		expect(events).toEqual([{ event: 'cardTapped', payload: { id: 'b1' } }]);
	});
});

describe('computeKeyboardOverlap (iOS + Android adjustResize + Android edge-to-edge)', () => {
	it('returns 0 when Android adjustResize already shrank the container above the keyboard', () => {
		expect(computeKeyboardOverlap(500, { screenY: 500, height: 300 }, 800)).toBe(0);
		expect(computeKeyboardOverlap(480, { screenY: 500, height: 300 }, 800)).toBe(0);
	});

	it('returns full keyboard height on Android 15+ / Expo edge-to-edge when the window does not resize', () => {
		expect(computeKeyboardOverlap(800, { screenY: 500, height: 300 }, 800)).toBe(300);
	});

	it('subtracts bottom tab bars automatically when containerBottom sits above screen bottom', () => {
		expect(computeKeyboardOverlap(740, { screenY: 500, height: 300 }, 800)).toBe(240);
	});

	it('handles iOS full-screen keyboards, closed keyboards, and unmeasured anchors safely', () => {
		expect(computeKeyboardOverlap(852, { screenY: 516, height: 336 }, 852)).toBe(336);
		expect(computeKeyboardOverlap(852, { screenY: 852, height: 0 }, 852)).toBe(0);
		expect(computeKeyboardOverlap(null, { screenY: 516, height: 336 }, 852)).toBe(336);
		// Fallback when OEM Android reports screenY=0 with valid height
		expect(computeKeyboardOverlap(800, { screenY: 0, height: 300 }, 800)).toBe(300);
	});
});
