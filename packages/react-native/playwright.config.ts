import { devices, type PlaywrightTestConfig } from '@playwright/test';

// The surface lane: the exact HTML strings an app's WebView loads, in real
// engines, driven by the package's own bridge client. No web server: each test
// serves the string at the surface's origin (`tests/harness.ts`). It runs with
// the repository's Playwright and its browsers, under the same project names.
const config: PlaywrightTestConfig = {
	testDir: 'tests',
	testMatch: /.+\.spec\.ts$/,
	workers: 2,
	projects: [
		{ name: 'chromium', use: { ...devices['Desktop Chrome'] } },
		{ name: 'mobile-chromium', use: { ...devices['Pixel 5'] } },
		// WKWebView's engine. Run with `--project=webkit` where its browser is installed.
		{ name: 'webkit', use: { ...devices['Desktop Safari'] } },
		{ name: 'mobile-webkit', use: { ...devices['iPhone 13'] } }
	]
};

export default config;
