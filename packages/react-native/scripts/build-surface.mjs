/**
 * Builds the WebView surfaces: two self-contained HTML documents, each written
 * as a TypeScript module exporting one string.
 *
 *   src/generated/surfaceCoreHtml.ts   SURFACE_CORE_HTML   edytor/core
 *   src/generated/surfaceFullHtml.ts   SURFACE_FULL_HTML   + edytor/collab, edytor/review
 *
 * Each document inlines its script and its CSS (`edytor/themes/notion.css`, the
 * chrome's `tokens.css`, `surface/styles.css`) and loads nothing: no network
 * request, no file beside it. It is bundled against the root package's build
 * (`dist/`, made by `pnpm package`), the same files a consumer installs, with
 * the bundler of the root install.
 *
 *   node scripts/build-surface.mjs               build both
 *   node scripts/build-surface.mjs --if-missing  build only when a module is absent
 *   node scripts/build-surface.mjs --json        print the sizes as JSON
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(pkg, '../..');
const dist = path.join(root, 'dist');
const out = path.join(pkg, 'src/generated');
const args = new Set(process.argv.slice(2));

const SURFACES = [
	{
		mode: 'core',
		entry: 'surface/index.ts',
		file: 'surfaceCoreHtml.ts',
		name: 'SURFACE_CORE_HTML'
	},
	{ mode: 'full', entry: 'surface/full.ts', file: 'surfaceFullHtml.ts', name: 'SURFACE_FULL_HTML' }
];

if (args.has('--if-missing') && SURFACES.every((s) => existsSync(path.join(out, s.file)))) {
	process.exit(0);
}

if (!existsSync(path.join(dist, 'core-entry.js'))) {
	console.log('[build-surface] dist/ is absent: running `pnpm package` at the repository root');
	execFileSync('pnpm', ['package'], { cwd: root, stdio: 'inherit' });
}

const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;

/** `edytor/<entry>` resolves to the root package's build, by its own export map. */
const alias = [
	{ find: /^edytor$/, replacement: path.join(dist, 'core-entry.js') },
	{ find: /^edytor\/core$/, replacement: path.join(dist, 'core-entry.js') },
	{ find: /^edytor\/collab$/, replacement: path.join(dist, 'collab-entry.js') },
	{ find: /^edytor\/review$/, replacement: path.join(dist, 'review/index.js') },
	{ find: /^edytor\/export$/, replacement: path.join(dist, 'export/index.js') },
	{ find: /^edytor\/themes\/notion\.css$/, replacement: path.join(dist, 'themes/notion.css') }
];

/**
 * The page's policy: it runs its own inline script and styles and loads no
 * other script. Images, media, fonts and frames are a document's content;
 * `connect-src` is for Mode A's room socket.
 */
const CSP = [
	"default-src 'none'",
	"script-src 'unsafe-inline'",
	"style-src 'unsafe-inline'",
	'img-src https: data: blob:',
	'media-src https: data: blob:',
	'font-src https: data:',
	'frame-src https:',
	'connect-src https: wss: http: ws:',
	"base-uri 'none'",
	"form-action 'none'"
].join('; ');

const bundle = async (surface) => {
	const result = await build({
		configFile: false,
		root: pkg,
		logLevel: 'warn',
		resolve: { alias },
		define: { __EDYTOR_VERSION__: JSON.stringify(version) },
		build: {
			write: false,
			minify: true,
			cssMinify: true,
			cssCodeSplit: false,
			target: ['es2022', 'safari16.4', 'chrome111'],
			reportCompressedSize: false,
			lib: {
				entry: path.join(pkg, surface.entry),
				formats: ['iife'],
				name: '__edytorSurface',
				fileName: () => 'surface.js',
				cssFileName: 'surface'
			},
			rolldownOptions: { checks: { pluginTimings: false } }
		}
	});
	const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
	const chunks = outputs.filter((o) => o.type === 'chunk');
	const css = outputs
		.filter((o) => o.type === 'asset' && o.fileName.endsWith('.css'))
		.map((o) => (typeof o.source === 'string' ? o.source : Buffer.from(o.source).toString('utf8')))
		.join('\n');
	if (chunks.length !== 1) throw new Error(`Expected one script chunk, got ${chunks.length}`);
	if (!css) throw new Error('The surface build produced no CSS');
	return { js: chunks[0].code, css };
};

/** Nothing inside an inline element may read as its end tag. */
const inlineScript = (js) => js.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
const inlineStyle = (css) => css.replace(/<\/(style)/gi, '<\\/$1');

const html = ({ js, css }, mode) =>
	[
		'<!doctype html>',
		`<html lang="en" class="edytor-surface __EDYTOR_INIT_CLASS__" data-edytor-surface="${mode}">`,
		'<head>',
		'<meta charset="utf-8">',
		`<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
		'<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">',
		'<meta name="format-detection" content="telephone=no,date=no,address=no,email=no">',
		'<title>Edytor</title>',
		`<style>${inlineStyle(css)}</style>`,
		// The host's theme, written into the string before the page loads (src/theme.ts).
		'<style id="edytor-init-theme">/*__EDYTOR_INIT_THEME__*/</style>',
		'</head>',
		'<body>',
		'<div id="edytor-root" class="edytor-notion"></div>',
		`<script>${inlineScript(js)}</script>`,
		'</body>',
		'</html>'
	].join('');

/** Fails the build if the page's own markup loads anything, or a placeholder is ambiguous. */
const assertSelfContained = (doc, name, mode) => {
	const markup = html({ js: '', css: '' }, mode);
	const loads = markup.match(/<[a-z]+\b[^>]*\b(src|href)\s*=/gi);
	if (loads) throw new Error(`${name} loads an external resource: ${loads[0]}`);
	for (const placeholder of ['/*__EDYTOR_INIT_THEME__*/', '__EDYTOR_INIT_CLASS__']) {
		if (doc.split(placeholder).length !== 2)
			throw new Error(`${name} must hold the placeholder ${placeholder} exactly once`);
	}
};

const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const literal = (text) =>
	JSON.stringify(text).replace(LINE_SEPARATORS, (ch) =>
		ch.charCodeAt(0) === 0x2028 ? '\\u2028' : '\\u2029'
	);

mkdirSync(out, { recursive: true });
const report = {};
for (const surface of SURFACES) {
	const parts = await bundle(surface);
	const doc = html(parts, surface.mode);
	assertSelfContained(doc, surface.name, surface.mode);
	const bytes = Buffer.byteLength(doc, 'utf8');
	const gzip = gzipSync(doc, { level: 9 }).length;
	const meta = {
		mode: surface.mode,
		edytor: version,
		bytes,
		gzipBytes: gzip,
		scriptBytes: Buffer.byteLength(parts.js, 'utf8'),
		styleBytes: Buffer.byteLength(parts.css, 'utf8')
	};
	report[surface.name] = meta;
	writeFileSync(
		path.join(out, surface.file),
		[
			'// Generated by scripts/build-surface.mjs. Do not edit.',
			`// The ${surface.mode} WebView surface: one self-contained HTML document.`,
			`export const ${surface.name}: string = ${literal(doc)};`,
			`export const ${surface.name.replace('_HTML', '_META')} = ${JSON.stringify(meta)} as const;`,
			''
		].join('\n')
	);
}

if (args.has('--json')) console.log(JSON.stringify(report, null, 2));
else
	for (const [name, meta] of Object.entries(report)) {
		const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
		console.log(
			`${name.padEnd(18)} ${String(meta.bytes).padStart(8)} B raw (${kb(meta.bytes)})  ` +
				`${String(meta.gzipBytes).padStart(7)} B gzip (${kb(meta.gzipBytes)})  ` +
				`script ${kb(meta.scriptBytes)}, css ${kb(meta.styleBytes)}`
		);
	}
