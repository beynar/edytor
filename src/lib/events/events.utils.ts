import { uaMatches } from '$lib/utils/dom.js';

export const isAndroidChromeBrowser = () =>
	uaMatches(/(?=.*Android)(?=.*\bChrome\/)/i, /(Edg|OPR|SamsungBrowser)/i);
