#!/bin/sh
# External Svelte-free React 19 packed-consumer proof for `edytor/react` and `edytor/core`.
#
# Installs the packed `edytor` tarball into a fresh `mktemp -d` directory completely
# outside this repository (so Node module resolution cannot walk up to the repo's
# `node_modules/svelte`), with zero Svelte packages installed, and proves:
#
#   1. Negative proof: `import('svelte')` fails in the consumer directory.
#   2. Strict TypeScript typecheck (`strict: true`, `skipLibCheck: false`, `bundler`).
#   3. Real Node SSR (`react-dom/server` `renderToString`) for `<Edytor>` and
#      `<CollaborativeEdytor>` (including `ssr: false`).
#   4. Real Vite client build with zero Svelte modules or references in output.
#   5. Real React 19 `hydrateRoot` (standard + `<StrictMode>`) on the exact Node SSR
#      HTML inside jsdom: 0 hydration warnings, 0 console errors, live DOM mutation
#      via `insertText`, and clean teardown via `root.unmount()`.
#
# Usage (from repo root): sh tests/packed-consumer/run-react.sh
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

case "$TMP" in
	"$ROOT"|"$ROOT"/*)
		echo "ERROR: temp dir ($TMP) must be outside repo root ($ROOT)" >&2
		exit 1
		;;
esac

echo "==> packing edytor into $TMP"
cd "$ROOT"
pnpm package >/dev/null
TGZ=$(pnpm pack --pack-destination "$TMP" 2>/dev/null | tail -n 1)
if [ -f "$TGZ" ]; then
	mv -f "$TGZ" "$TMP/edytor.tgz"
elif [ -f "$TMP/$(basename "$TGZ")" ]; then
	mv -f "$TMP/$(basename "$TGZ")" "$TMP/edytor.tgz"
else
	echo "ERROR: failed to locate packed tarball: $TGZ" >&2
	exit 1
fi

echo "==> writing Svelte-free React 19 consumer package.json in $TMP"
node -e '
const fs = require("node:fs");
const path = require("node:path");
const rootPkg = JSON.parse(fs.readFileSync(path.join(process.argv[1], "package.json"), "utf8"));
const dev = rootPkg.devDependencies || {};
const pick = (name, fallback) => dev[name] || fallback;
const pkg = {
	name: "edytor-react-external-consumer",
	private: true,
	version: "0.0.0",
	type: "module",
	dependencies: {
		edytor: "file:./edytor.tgz",
		react: pick("react", "^19.0.0"),
		"react-dom": pick("react-dom", "^19.0.0")
	},
	devDependencies: {
		"@types/react": pick("@types/react", "^19.0.0"),
		"@types/react-dom": pick("@types/react-dom", "^19.0.0"),
		jsdom: pick("jsdom", "^29.0.0"),
		typescript: pick("typescript", "^5.9.0"),
		vite: pick("vite", "^8.0.0")
	}
};
fs.writeFileSync(path.join(process.argv[2], "package.json"), JSON.stringify(pkg, null, 2) + "\n");
' "$ROOT" "$TMP"

cd "$TMP"

echo "==> installing consumer dependencies (no svelte)"
pnpm install --ignore-workspace --offline >/dev/null 2>&1 ||
	pnpm install --ignore-workspace --prefer-offline >/dev/null

echo "==> Step 1: negative proof (svelte truly absent)"
if [ -e "$TMP/node_modules/svelte" ] || [ -e "$TMP/node_modules/@sveltejs" ]; then
	echo "ERROR: svelte or @sveltejs found in consumer node_modules" >&2
	exit 1
fi
node -e "import('svelte').then(() => { console.error('ERROR: svelte unexpectedly resolved'); process.exit(1); }, () => { console.log('svelte absent OK'); })"

echo "==> Step 2: TypeScript strict typecheck (skipLibCheck: false)"
cat >"$TMP/tsconfig.json" <<'EOF'
{
	"compilerOptions": {
		"target": "ES2022",
		"module": "ESNext",
		"moduleResolution": "bundler",
		"lib": ["ES2022", "DOM", "DOM.Iterable"],
		"strict": true,
		"skipLibCheck": false,
		"noEmit": true,
		"esModuleInterop": true,
		"isolatedModules": true
	},
	"include": ["app.ts"]
}
EOF

cat >"$TMP/app.ts" <<'EOF'
import { createElement, type ReactNode } from 'react';
import {
	Edytor,
	CollaborativeEdytor,
	EdytorContent,
	useEdytor,
	useCollaborativeEdytor,
	useEditorState,
	useEdytorContext,
	reactBlock,
	reactMark,
	type Editor,
	type JsonDoc,
	type ReactBlockProps,
	type ReactMarkProps
} from 'edytor/react';
import {
	richTextPlugin,
	tablePlugin,
	columnsPlugin,
	insertText
} from 'edytor/core';

const sampleDoc: JsonDoc = {
	children: [
		{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Hello' }] },
		{
			id: 'p1',
			type: 'paragraph',
			runs: [{ text: 'Plain ' }, { text: 'bold', marks: { bold: true } }]
		}
	]
};

const CardBlock = ({ block, contentRef, childrenRef }: ReactBlockProps): ReactNode =>
	createElement(
		'section',
		{ 'data-card-id': block.id },
		createElement('div', { ref: contentRef }),
		createElement('div', { ref: childrenRef })
	);

const HighlightMark = ({ value, slotRef }: ReactMarkProps<string>): ReactNode =>
	createElement('mark', { 'data-tone': value, ref: slotRef });

const customCardDef = reactBlock(CardBlock, { role: { island: true } });
const customMarkDef = reactMark<string>(HighlightMark);

const ContextBadge = (): ReactNode => {
	const editor: Editor = useEdytorContext();
	const snap = useEditorState(editor, (ed) => ({
		version: ed.version,
		readonly: ed.readonly
	}));
	return createElement('span', null, snap ? String(snap.version) : '0');
};

export const HeadlessApp = (): ReactNode => {
	const editor = useEdytor({
		initial: sampleDoc,
		plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()],
		blocks: { card: customCardDef },
		marks: { highlight: customMarkDef }
	});
	const ok: boolean = insertText(editor, '!');
	return createElement(
		'div',
		{ 'data-ok': String(ok) },
		createElement(EdytorContent, { editor, 'aria-label': 'Headless React editor' })
	);
};

export const FullApp = (): ReactNode =>
	createElement(
		Edytor,
		{
			initial: sampleDoc,
			plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()],
			'aria-label': 'Full React editor'
		},
		createElement(ContextBadge)
	);

export const CollabHookApp = (): ReactNode => {
	const handle = useCollaborativeEdytor({
		room: 'demo-room',
		url: 'wss://example.com',
		initial: sampleDoc,
		plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
	});
	return createElement(
		'div',
		{ 'data-access': handle.access },
		createElement(EdytorContent, { editor: handle.editor })
	);
};

export const CollabComponentApp = (): ReactNode =>
	createElement(CollaborativeEdytor, {
		room: 'demo-room',
		url: 'wss://example.com',
		initial: sampleDoc,
		plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
	});
EOF

./node_modules/.bin/tsc --noEmit
echo "    tsc strict (skipLibCheck: false) OK"

echo "==> Step 3: real Node SSR (renderToString)"
cat >"$TMP/doc.mjs" <<'EOF'
export const doc = {
	children: [
		{
			id: 'h1',
			type: 'heading',
			data: { level: 1 },
			runs: [{ text: 'React SSR Heading' }]
		},
		{
			id: 'p1',
			type: 'paragraph',
			runs: [
				{ text: 'Hello ' },
				{ text: 'bold world', marks: { bold: true } }
			]
		},
		{
			id: 't1',
			type: 'table',
			data: { headerRow: true },
			children: [
				{
					id: 'r1',
					type: 'tableRow',
					children: [
						{ id: 'c1', type: 'tableCell', runs: [{ text: 'Cell A1' }] },
						{ id: 'c2', type: 'tableCell', runs: [{ text: 'Cell B1' }] }
					]
				}
			]
		}
	]
};

export const idlessDoc = {
	children: [
		{
			type: 'heading',
			data: { level: 1 },
			runs: [{ text: 'Hello from React' }]
		},
		{
			type: 'paragraph',
			runs: [{ text: 'Edit directly with built-in SSR.' }]
		},
		{
			type: 'code',
			data: { language: 'ts' },
			runs: [
				{ text: '\nconst ' },
				{ text: 'ok', marks: { bold: true } },
				{ text: ' = true;' }
			]
		}
	]
};
EOF

cat >"$TMP/ssr.mjs" <<'EOF'
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { Edytor, CollaborativeEdytor } from 'edytor/react';
import { richTextPlugin, codePlugin, tablePlugin } from 'edytor/core';
import { doc, idlessDoc } from './doc.mjs';

assert.equal(typeof window, 'undefined', 'SSR must run in real Node without window');

const plugins = [richTextPlugin(), tablePlugin()];

const edytorHtml = renderToString(
	createElement(Edytor, {
		initial: doc,
		plugins,
		'aria-label': 'SSR React editor'
	})
);

assert.ok(edytorHtml.includes('data-edytor'), 'Edytor SSR must include data-edytor');
assert.ok(edytorHtml.includes('data-edytor-block'), 'Edytor SSR must include data-edytor-block');
assert.ok(
	edytorHtml.includes('<h1') && edytorHtml.includes('React SSR Heading'),
	'Edytor SSR must render heading <h1>'
);
assert.ok(
	edytorHtml.includes('<strong') && edytorHtml.includes('bold world'),
	'Edytor SSR must render <strong> bold mark'
);
assert.ok(
	edytorHtml.includes('data-edytor-type="table"') &&
		edytorHtml.includes('data-edytor-table-grid') &&
		edytorHtml.includes('Cell A1') &&
		edytorHtml.includes('Cell B1'),
	'Edytor SSR must render table structure and cells'
);

const edytorNoSsrHtml = renderToString(
	createElement(Edytor, {
		initial: doc,
		plugins,
		ssr: false
	})
);
assert.ok(edytorNoSsrHtml.includes('data-edytor'), 'ssr:false must still render host');
assert.ok(
	!edytorNoSsrHtml.includes('data-edytor-block') && !edytorNoSsrHtml.includes('React SSR Heading'),
	'ssr:false must omit block markup'
);

const collabHtml = renderToString(
	createElement(CollaborativeEdytor, {
		room: 'r',
		url: 'wss://example.com',
		initial: doc,
		plugins
	})
);
assert.ok(collabHtml.includes('data-edytor'), 'CollaborativeEdytor SSR must include data-edytor');
assert.ok(
	collabHtml.includes('data-edytor-block'),
	'CollaborativeEdytor SSR must include data-edytor-block'
);
assert.ok(
	collabHtml.includes('<h1') && collabHtml.includes('React SSR Heading'),
	'CollaborativeEdytor SSR must render heading'
);
assert.ok(
	collabHtml.includes('<strong') && collabHtml.includes('bold world'),
	'CollaborativeEdytor SSR must render <strong>'
);
assert.ok(
	collabHtml.includes('data-edytor-type="table"') && collabHtml.includes('Cell A1'),
	'CollaborativeEdytor SSR must render table'
);

const collabNoSsrHtml = renderToString(
	createElement(CollaborativeEdytor, {
		room: 'r',
		url: 'wss://example.com',
		initial: doc,
		plugins,
		ssr: false
	})
);
assert.ok(
	!collabNoSsrHtml.includes('data-edytor-block'),
	'CollaborativeEdytor ssr:false must omit block markup'
);

const idlessHtml = renderToString(
	createElement(Edytor, {
		initial: idlessDoc,
		plugins: [richTextPlugin(), codePlugin(), tablePlugin()],
		placeholder: 'Write something…'
	})
);
assert.ok(
	idlessHtml.includes('<h1') &&
		idlessHtml.includes('Hello from React') &&
		idlessHtml.includes('Edit directly with built-in SSR.') &&
		idlessHtml.includes('<span>\nconst </span>'),
	'ID-less quick-start SSR must render semantic heading, paragraph, and <pre> leading newline span'
);

writeFileSync('./ssr-edytor.html', edytorHtml, 'utf8');
writeFileSync('./ssr-idless.html', idlessHtml, 'utf8');
console.log(
	`    Node SSR OK (Edytor: ${edytorHtml.length}B, ID-less: ${idlessHtml.length}B, CollaborativeEdytor: ${collabHtml.length}B)`
);
EOF

node "$TMP/ssr.mjs"

echo "==> Step 4: real Vite client build (zero Svelte modules/references)"
cat >"$TMP/index.html" <<'EOF'
<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>React Edytor Consumer</title>
	</head>
	<body>
		<div id="root"></div>
		<script type="module" src="/client-entry.mjs"></script>
	</body>
</html>
EOF

cat >"$TMP/client-entry.mjs" <<'EOF'
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
	Edytor,
	CollaborativeEdytor,
	EdytorContent,
	useEdytor,
	useEditorState,
	useEdytorContext,
	reactBlock,
	reactMark
} from 'edytor/react';
import { richTextPlugin, tablePlugin, columnsPlugin, insertText } from 'edytor/core';
import { doc } from './doc.mjs';

const CustomBlock = ({ contentRef }) => createElement('div', { ref: contentRef });
const CustomMark = ({ slotRef }) => createElement('mark', { ref: slotRef });

function Status() {
	const editor = useEdytorContext();
	const v = useEditorState(editor, (ed) => ed.version);
	return createElement('span', null, String(v ?? 0));
}

function App() {
	const headless = useEdytor({
		initial: doc,
		plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()],
		blocks: { custom: reactBlock(CustomBlock) },
		marks: { custom: reactMark(CustomMark) }
	});
	return createElement(
		'main',
		null,
		createElement(
			Edytor,
			{
				initial: doc,
				plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()],
				onEditor: (ed) => {
					if (false) insertText(ed, 'noop');
				}
			},
			createElement(Status)
		),
		createElement(EdytorContent, { editor: headless }),
		createElement(CollaborativeEdytor, {
			room: 'r',
			url: 'wss://example.com',
			initial: doc,
			plugins: [richTextPlugin(), tablePlugin()]
		})
	);
}

const el = document.getElementById('root');
if (el) createRoot(el).render(createElement(App));
EOF

cat >"$TMP/build-check.mjs" <<'EOF'
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { build } from 'vite';

const result = await build({
	root: process.cwd(),
	logLevel: 'warn',
	build: { outDir: 'dist', emptyOutDir: true }
});

const outputs = Array.isArray(result) ? result : [result];
const svelteModules = [];
for (const out of outputs) {
	if (!out || !('output' in out)) continue;
	for (const item of out.output) {
		if (item.type === 'chunk') {
			for (const id of item.moduleIds ?? []) {
				if (/svelte/i.test(id)) svelteModules.push(id);
			}
		}
	}
}
assert.deepEqual(svelteModules, [], `Vite bundle must resolve zero svelte modules: ${svelteModules}`);

const assets = readdirSync('./dist/assets');
const jsFiles = assets.filter((f) => f.endsWith('.js'));
assert.ok(jsFiles.length > 0, 'Vite build must emit at least one JS bundle');

for (const file of jsFiles) {
	const code = readFileSync(`./dist/assets/${file}`, 'utf8');
	assert.ok(code.length > 0, `bundle ${file} must be non-empty`);
	assert.ok(
		!/svelte/i.test(code),
		`bundle ${file} must contain zero svelte references`
	);
}
console.log(`    Vite client build OK (${jsFiles.join(', ')}, 0 svelte modules/references)`);
EOF

node "$TMP/build-check.mjs"

echo "==> Step 5: React 19 hydrateRoot + live edit + StrictMode + teardown"
cat >"$TMP/hydrate.mjs" <<'EOF'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const ssrHtml = readFileSync('./ssr-edytor.html', 'utf8');
const ssrIdlessHtml = readFileSync('./ssr-idless.html', 'utf8');
assert.ok(ssrHtml.includes('data-edytor-block'), 'loaded SSR HTML must contain blocks');
assert.ok(ssrIdlessHtml.includes('Hello from React'), 'loaded ID-less SSR HTML must contain content');

const dom = new JSDOM(
	'<!doctype html><html><body><div id="root"></div><div id="strict-root"></div><div id="idless-root"></div></body></html>',
	{ url: 'http://localhost/' }
);
const { window } = dom;

// Install jsdom globals BEFORE importing React / edytor/react so useIsomorphicLayoutEffect
// selects useLayoutEffect exactly as in a browser.
const globals = {
	window,
	self: window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Element: window.Element,
	Node: window.Node,
	Text: window.Text,
	CharacterData: window.CharacterData,
	DocumentFragment: window.DocumentFragment,
	Range: window.Range,
	Selection: window.Selection,
	NodeFilter: window.NodeFilter,
	MutationObserver: window.MutationObserver,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	InputEvent: window.InputEvent,
	KeyboardEvent: window.KeyboardEvent,
	MouseEvent: window.MouseEvent,
	FocusEvent: window.FocusEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
	cancelAnimationFrame: (id) => clearTimeout(id)
};

for (const [key, val] of Object.entries(globals)) {
	if (val !== undefined) {
		Object.defineProperty(globalThis, key, {
			value: val,
			configurable: true,
			writable: true
		});
	}
}
Object.defineProperty(globalThis, 'navigator', {
	value: window.navigator,
	configurable: true
});
if (typeof globalThis.PointerEvent === 'undefined') {
	globalThis.PointerEvent = window.MouseEvent;
	window.PointerEvent = window.MouseEvent;
}
if (typeof globalThis.ResizeObserver === 'undefined') {
	class StubResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	globalThis.ResizeObserver = StubResizeObserver;
	window.ResizeObserver = StubResizeObserver;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const errors = [];
const warnings = [];
const origError = console.error;
const origWarn = console.warn;
console.error = (...args) => {
	errors.push(args.map(String).join(' '));
	origError(...args);
};
console.warn = (...args) => {
	warnings.push(args.map(String).join(' '));
	origWarn(...args);
};

try {
	const { StrictMode, act, createElement } = await import('react');
	const { hydrateRoot } = await import('react-dom/client');
	const { Edytor } = await import('edytor/react');
	const { richTextPlugin, codePlugin, tablePlugin, insertText, caret } = await import('edytor/core');
	const { doc, idlessDoc } = await import('./doc.mjs');

	const recoverableErrors = [];
	const uncaughtErrors = [];
	const hydrateOpts = {
		onRecoverableError: (err) => recoverableErrors.push(String(err)),
		onUncaughtError: (err) => uncaughtErrors.push(String(err))
	};

	// Pass A: standard React 19 hydrateRoot + live edit + teardown
	const container = window.document.getElementById('root');
	container.innerHTML = ssrHtml;

	let liveEditor = null;
	const pluginsA = [richTextPlugin(), tablePlugin()];
	let root;
	await act(async () => {
		root = hydrateRoot(
			container,
			createElement(Edytor, {
				initial: doc,
				plugins: pluginsA,
				'aria-label': 'SSR React editor',
				onEditor: (ed) => {
					liveEditor = ed;
				}
			}),
			hydrateOpts
		);
	});

	assert.deepEqual(recoverableErrors, [], `expected 0 onRecoverableError, got: ${recoverableErrors}`);
	assert.deepEqual(uncaughtErrors, [], `expected 0 onUncaughtError, got: ${uncaughtErrors}`);
	assert.deepEqual(errors, [], `expected 0 console.error on hydrateRoot, got: ${errors}`);
	assert.deepEqual(warnings, [], `expected 0 console.warn on hydrateRoot, got: ${warnings}`);
	assert.ok(liveEditor, 'onEditor must deliver live Editor after hydration');

	const hostEl = container.querySelector('[data-edytor]');
	assert.ok(hostEl, 'hydrated host [data-edytor] must exist');
	assert.equal(
		hostEl.contentEditable,
		'true',
		'live view must take over with contentEditable="true"'
	);
	assert.equal(
		hostEl.getAttribute('aria-readonly'),
		'false',
		'live view must set aria-readonly="false"'
	);
	assert.equal(
		hostEl.getAttribute('autocorrect'),
		'off',
		'mounted EdytorContent must attach autocorrect="off"'
	);
	assert.ok(
		hostEl.textContent.includes('React SSR Heading') &&
			hostEl.textContent.includes('bold world') &&
			hostEl.textContent.includes('Cell A1'),
		'hydrated DOM must preserve seeded content'
	);

	// Live edit via insertText must mutate both model and live DOM
	await act(async () => {
		liveEditor.setSelection(caret('p1', liveEditor.doc.lengthOf('p1')));
		const ok = insertText(liveEditor, ' [hydrated]');
		assert.equal(ok, true, 'insertText must succeed after hydration');
	});
	assert.ok(
		liveEditor.doc.textOf('p1').includes(' [hydrated]'),
		'model must contain inserted text'
	);
	const p1El = container.querySelector('[data-edytor-block="p1"]');
	assert.ok(
		p1El && p1El.textContent.includes(' [hydrated]'),
		'live DOM must reflect insertText mutation'
	);

	// Teardown
	await act(async () => {
		root.unmount();
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(container.innerHTML, '', 'root.unmount() must cleanly empty host container');
	assert.deepEqual(errors, [], `expected 0 console.error after unmount, got: ${errors}`);
	assert.deepEqual(warnings, [], `expected 0 console.warn after unmount, got: ${warnings}`);

	// Pass B: React 19 <StrictMode> hydrateRoot + live edit + teardown
	const strictContainer = window.document.getElementById('strict-root');
	strictContainer.innerHTML = ssrHtml;

	let strictEditor = null;
	const pluginsB = [richTextPlugin(), tablePlugin()];
	let strictRoot;
	await act(async () => {
		strictRoot = hydrateRoot(
			strictContainer,
			createElement(
				StrictMode,
				null,
				createElement(Edytor, {
					initial: doc,
					plugins: pluginsB,
					'aria-label': 'SSR React editor',
					onEditor: (ed) => {
						strictEditor = ed;
					}
				})
			),
			hydrateOpts
		);
	});

	assert.deepEqual(
		recoverableErrors,
		[],
		`expected 0 onRecoverableError in StrictMode, got: ${recoverableErrors}`
	);
	assert.deepEqual(
		uncaughtErrors,
		[],
		`expected 0 onUncaughtError in StrictMode, got: ${uncaughtErrors}`
	);
	assert.deepEqual(errors, [], `expected 0 console.error in StrictMode, got: ${errors}`);
	assert.deepEqual(warnings, [], `expected 0 console.warn in StrictMode, got: ${warnings}`);
	assert.ok(strictEditor, 'StrictMode onEditor must deliver live Editor');

	await act(async () => {
		strictEditor.setSelection(caret('p1', strictEditor.doc.lengthOf('p1')));
		const ok = insertText(strictEditor, ' [strict]');
		assert.equal(ok, true, 'insertText must succeed in StrictMode');
	});
	const strictP1 = strictContainer.querySelector('[data-edytor-block="p1"]');
	assert.ok(
		strictP1 && strictP1.textContent.includes(' [strict]'),
		'StrictMode live DOM must reflect insertText mutation'
	);

	await act(async () => {
		strictRoot.unmount();
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(strictContainer.innerHTML, '', 'StrictMode unmount must cleanly empty container');
	assert.deepEqual(errors, [], `expected 0 console.error after StrictMode unmount, got: ${errors}`);
	assert.deepEqual(warnings, [], `expected 0 console.warn after StrictMode unmount, got: ${warnings}`);

	// Pass C: P1-1 ID-less initial doc (react.mdx quick-start + <pre> leading \n) hydrateRoot
	const idlessContainer = window.document.getElementById('idless-root');
	idlessContainer.innerHTML = ssrIdlessHtml;

	let idlessEditor = null;
	let idlessRoot;
	await act(async () => {
		idlessRoot = hydrateRoot(
			idlessContainer,
			createElement(Edytor, {
				initial: idlessDoc,
				plugins: [richTextPlugin(), codePlugin(), tablePlugin()],
				placeholder: 'Write something…',
				onEditor: (ed) => {
					idlessEditor = ed;
				}
			}),
			hydrateOpts
		);
	});

	assert.deepEqual(
		recoverableErrors,
		[],
		`expected 0 onRecoverableError on ID-less doc, got: ${recoverableErrors}`
	);
	assert.deepEqual(
		uncaughtErrors,
		[],
		`expected 0 onUncaughtError on ID-less doc, got: ${uncaughtErrors}`
	);
	assert.deepEqual(errors, [], `expected 0 console.error on ID-less doc, got: ${errors}`);
	assert.deepEqual(warnings, [], `expected 0 console.warn on ID-less doc, got: ${warnings}`);
	assert.ok(idlessEditor, 'ID-less onEditor must deliver live Editor');

	const firstId = idlessEditor.doc.order()[0];
	assert.ok(firstId, 'ID-less hydrated editor must have generated first block ID');
	await act(async () => {
		idlessEditor.setSelection(caret(firstId, idlessEditor.doc.lengthOf(firstId)));
		const ok = insertText(idlessEditor, ' [idless]');
		assert.equal(ok, true, 'insertText must succeed on ID-less hydrated editor');
	});
	assert.ok(
		idlessEditor.doc.textOf(firstId).includes(' [idless]'),
		'ID-less model must contain inserted text'
	);
	assert.ok(
		idlessContainer.textContent.includes(' [idless]'),
		'ID-less live DOM must reflect insertText mutation'
	);

	await act(async () => {
		idlessRoot.unmount();
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(idlessContainer.innerHTML, '', 'ID-less unmount must cleanly empty container');
	assert.deepEqual(errors, [], `expected 0 console.error after ID-less unmount, got: ${errors}`);
	assert.deepEqual(warnings, [], `expected 0 console.warn after ID-less unmount, got: ${warnings}`);

	console.log(
		'    React 19 hydrateRoot + live edit + StrictMode + ID-less quick-start + teardown OK (0 errors, 0 warnings)'
	);
} finally {
	console.error = origError;
	console.warn = origWarn;
	dom.window.close();
}
EOF

node "$TMP/hydrate.mjs"

echo "ALL EXTERNAL REACT PACKED-CONSUMER CHECKS PASSED"
