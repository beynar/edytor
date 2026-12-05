<script lang="ts" module>
	// `EdytorClass` alias: the emitted `.svelte.d.ts` also declares `Edytor`
	// (the component + its bindable instance type) — an unaliased import
	// collides there (TS2440 for bundler-resolution consumers).
	import { Edytor as EdytorClass, useEdytor } from '../edytor.svelte.js';
	import { type DocChange, type DocumentActor, type EdytorDocument } from '../crdt/index.js';
	import type { EdytorSync } from '$lib/collaboration/index.js';
	export { EdytorClass as EdytorContext, useEdytor };
	import type { Plugin } from '$lib/plugins.js';
	import type { PartialLabels } from '$lib/labels.js';

	export type EdytorProps = {
		plugins?: Plugin[];
		/** @deprecated No-op: pass `createRichTextPlugin()` and `createSuggestionsPlugin()` explicitly in `plugins`. */
		defaultPlugins?: boolean;
		class?: string;
		/** The root textbox's accessible name (or name it with `aria-labelledby`). */
		'aria-label'?: string;
		/** The id(s) of the element(s) naming the root textbox (a page title, a field label). */
		'aria-labelledby'?: string;
		/** The id(s) of the element(s) describing the root textbox (a hint, an error). */
		'aria-describedby'?: string;
		/** The root textbox's id (a `<label for>`, a skip link). */
		id?: string;
		edytor?: EdytorClass;
		/** The assembled document this view renders (see `crdt/document.ts`). */
		document?: EdytorDocument;
		/** The local author (id, name, color) of the document this view owns: attribution and presence. */
		actor?: DocumentActor;
		/**
		 * Refuse this view's edits. Follows changes. The view still attaches
		 * its sync (`sync`): a live viewer, and a flip keeps the connection.
		 */
		readonly?: boolean;
		/**
		 * Let users nest blocks (default `false`): Tab and Shift+Tab nest and
		 * unnest, drops and handle keys may place a block inside another. Off,
		 * Tab is left to the browser and no gesture nests; containers keep their
		 * bodies. Read once.
		 */
		allowNesting?: boolean;
		/** Chords (`mod+s`, `shift+alt+enter`) the view binds before plugins and built-ins. Read once. */
		hotkeys?: Partial<Record<HotKeyCombination, HotKey>>;
		/** After every commit that changed the visible document: a `JSONDoc`, the type `value` takes. */
		onChange?: (value: JSONDoc) => void;
		/**
		 * After every commit that changed the visible document: the change report
		 * (`DocChange`), with no whole-document export. Read once.
		 */
		onDocChange?: (change: DocChange) => void;
		onSelectionChange?: (selection: EdytorSelection) => void;
		/** The initial content, read once (not bindable): follow edits with `onChange` or `edytor.value`. */
		value?: JSONDoc;
		/**
		 * The words the package shows and says in this view, over the English
		 * ones: any entry of any section (`editor`, `richText`, `table`…) and
		 * the commands' slash `keywords` by id. Read once.
		 */
		labels?: PartialLabels;
		translate?: 'yes' | 'no';
		spellcheck?: boolean;
		autocorrect?: 'on' | 'off';
		autocomplete?: 'on' | 'off';
		autocapitalize?: 'off' | 'none' | 'on' | 'sentences' | 'words' | 'characters';
		/** Virtual-keyboard hint — forwarded to the root `inputmode`
		 *  attribute; omitted from the DOM when unset (browser default). */
		inputmode?: 'none' | 'text' | 'decimal' | 'numeric' | 'tel' | 'search' | 'email' | 'url';
		/** Virtual-keyboard action-key label — forwarded to the root
		 *  `enterkeyhint` attribute; omitted from the DOM when unset. */
		enterkeyhint?: 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send';
		/** Advanced: a custom sync factory. */
		sync?: EdytorSync;
		/**
		 * The document as JSON, shown read-only until this view's document is
		 * ready: a first visit to a room-backed document paints at once
		 * — server-side too — instead of waiting for the room. Its own view of
		 * the same plugins, replaced by the live one in the same update. Fetch
		 * it with `documentSnapshot({ server, room, params })` (or the room's
		 * `read()` in your server load). Read once.
		 */
		snapshot?: JSONDoc;
	};
</script>

<script lang="ts">
	import type { JSONDoc } from '../utils/json.js';
	import { untrack } from 'svelte';
	import { DEV } from 'esm-env';
	import type { HotKey, HotKeyCombination } from '$lib/session/keymap.js';
	import type { EdytorSelection } from '$lib/selection/selection.svelte.js';
	import { createLocalDocument } from '../local/document.js';
	import EdytorView from './EdytorView.svelte';

	let {
		// eslint-disable-next-line no-useless-assignment -- bindable: `adopt` assigns it
		edytor = $bindable(),
		// Aliased so the DOM `document` global keeps working in this scope.
		document: edytorDocument,
		actor,
		ownDocument,
		hasSync,
		adopt,
		...rest
	}: EdytorProps & {
		/** Internal: `CollaborativeEdytorSession` hands ownership of its created document to the view. */
		ownDocument?: boolean;
		/** Internal: `CollaborativeEdytorSession` signals a provider is expected (e.g. SSR with `room`). */
		hasSync?: boolean;
		/**
		 * Hands the view to a wrapper (`CollaborativeEdytor`), which a binding cannot:
		 * on the server a bound prop renders the tree twice, and the discarded view never ends.
		 */
		adopt?: (view: EdytorClass) => void;
	} = $props();

	const ownedDoc = untrack(() => !edytorDocument || ownDocument === true);
	const doc = untrack(() => {
		if (edytorDocument !== undefined) {
			if (DEV && !ownDocument && actor !== undefined) {
				throw new Error(
					'EdytorOptions: `document` cannot be combined with `actor`/`requireHydration`: set them on the document.'
				);
			}
			return edytorDocument;
		}
		return createLocalDocument({ actor });
	});
</script>

<EdytorView
	{...rest}
	document={doc}
	ownDocument={ownedDoc}
	{hasSync}
	makeSnapshotDocument={createLocalDocument}
	adopt={(view) => {
		edytor = view;
		adopt?.(view);
	}}
/>
