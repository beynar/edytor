import type { PageLoad } from './$types';
import type { JSONDoc } from '$lib/utils/json.js';

const readDstDocument = (raw: string | null): JSONDoc | undefined => {
	if (raw === null) {
		return undefined;
	}

	const value: unknown = JSON.parse(raw);
	if (
		typeof value !== 'object' ||
		value === null ||
		!('children' in value) ||
		!Array.isArray(value.children)
	) {
		throw new TypeError('DST document must contain a children array');
	}

	return value as JSONDoc;
};

export const load: PageLoad = ({ url }) => {
	return {
		scenario: url.searchParams.get('scenario') ?? 'basic',
		dstDocument: readDstDocument(url.searchParams.get('dst')),
		keepBlocks: url.searchParams.get('keepBlocks') === '1',
		empty: url.searchParams.get('empty'),
		// `media=1` lists the embed and bookmark plugins (their paste menu).
		media: url.searchParams.get('media') === '1',
		// `equation=1` lists the equation plugin (KaTeX loaded from the CDN at first use).
		equation: url.searchParams.get('equation') === '1',
		// `triggers=1` lists the mention and page-link plugins and an emoji input rule.
		triggers: url.searchParams.get('triggers') === '1',
		// `uploads=1` gives the image and file plugins an `upload` (pasted and dropped files), as `scenario=image` does.
		uploads: url.searchParams.get('uploads') === '1',
		// `uploads=image`: only the image plugin has an `upload` (no file block takes files).
		imageUploadsOnly: url.searchParams.get('uploads') === 'image',
		// `nesting=0` leaves `allowNesting` off (the default of `<Edytor>`); the route nests otherwise.
		nesting: url.searchParams.get('nesting') !== '0',
		// `polish=1` lists the block menu, the page and the table of contents plugins.
		polish: url.searchParams.get('polish') === '1',
		// `shared=1` lists the shared suggestions plugin (`suggestions.spec.ts`).
		shared: url.searchParams.get('shared') === '1',
		// `columns=0` leaves the columns plugin out: a document with no layout kind (no beside bands).
		columns: url.searchParams.get('columns') !== '0',
		collab: url.searchParams.get('collab'),
		collabws: url.searchParams.get('collabws'),
		wsserver: url.searchParams.get('wsserver'),
		// The library default (no periodic resync) unless a spec opts in: the
		// resync timer only heals deliberate harness loss (dropped frames).
		wsresync: Number(url.searchParams.get('wsresync')) || undefined,
		wsbackoff: Number(url.searchParams.get('wsbackoff')) || 500,
		// `wssync=factory` mounts the library's `createWebsocketSync` (its
		// default local store included; `wspersist=off` opts out) instead of
		// the hand-built provider stack the collab specs and DST drive.
		wssync: url.searchParams.get('wssync'),
		wspersist: url.searchParams.get('wspersist'),
		// Collaboration DST knob: `actor` pins the document's local actor
		// identity (deterministic per peer) — consumed only when the page
		// injects its own `document` (see +page.svelte).
		actor: url.searchParams.get('actor'),
		// arch-v2 R1: `?cells=shadow` keeps render cells next to the mirror and
		// exposes their comparison on `window.__EDYTOR_CELLS__`.
		cells: url.searchParams.get('cells') === 'shadow',
		readonly: url.searchParams.get('readonly') === 'true',
		dynamicReadonly: url.searchParams.get('dynamicReadonly') === 'true',
		placeholder: url.searchParams.get('placeholder') ?? undefined,
		enterHotkey: url.searchParams.get('enterHotkey') === 'true',
		backspaceHotkey: url.searchParams.get('backspaceHotkey') === 'true',
		altGraphHotkey: url.searchParams.get('altGraphHotkey') === 'true',
		deadKeyHotkey: url.searchParams.get('deadKeyHotkey') === 'true',
		handles: url.searchParams.get('handles') === 'true',
		// The opt-in find plugin (`find=true`): Mod+F is the browser's without it.
		find: url.searchParams.get('find') === 'true',
		// `marquee=1` lists the marquee plugin, the editor shell (800px wide, 72px side padding) its container.
		marquee: url.searchParams.get('marquee') === '1',
		secondary: url.searchParams.get('secondary') === 'true',
		dir: url.searchParams.get('dir') === 'rtl' ? 'rtl' : 'ltr',
		translate:
			url.searchParams.get('translate') === 'yes'
				? 'yes'
				: url.searchParams.get('translate') === 'no'
					? 'no'
					: undefined,
		spellcheck:
			url.searchParams.get('spellcheck') === 'false'
				? false
				: url.searchParams.get('spellcheck') === 'true'
					? true
					: undefined,
		autocorrect:
			url.searchParams.get('autocorrect') === 'on'
				? 'on'
				: url.searchParams.get('autocorrect') === 'off'
					? 'off'
					: undefined,
		autocomplete:
			url.searchParams.get('autocomplete') === 'on'
				? 'on'
				: url.searchParams.get('autocomplete') === 'off'
					? 'off'
					: undefined,
		autocapitalize: url.searchParams.get('autocapitalize') ?? undefined
	};
};
