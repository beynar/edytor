#!/usr/bin/env node
/**
 * Builds WebView surfaces: self-contained HTML documents exported as TypeScript
 * modules (zero network requests, zero Svelte/React runtime).
 *
 * Built-in CLI usage:
 *   node scripts/build-surface.mjs               build core + full surfaces
 *   node scripts/build-surface.mjs --if-missing  build only when missing
 *   node scripts/build-surface.mjs --json        print sizes as JSON
 *
 * Custom surface CLI usage:
 *   node scripts/build-surface.mjs --entry ./edytor.surface.ts --out ./src/surfaceHtml.ts --name CUSTOM_SURFACE_HTML --css ./editor.css
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(pkg, '../..');
const defaultDist = path.join(root, 'dist');
const out = path.join(pkg, 'src/generated');
const source = existsSync(path.join(pkg, 'surface/public.ts'));
const surfaceDir = path.join(pkg, source ? 'surface' : 'dist/surface');

/**
 * The page's policy: it runs its own inline script and styles and loads no
 * other script. Images, media, fonts and frames are a document's content;
 * `connect-src` is for Mode A's room socket.
 */
export const DEFAULT_SURFACE_CSP = [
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

/** Nothing inside an inline element may read as its end tag. */
const inlineScript = (js) => js.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
const inlineStyle = (css) => css.replace(/<\/(style)/gi, '<\\/$1');

const attrEscape = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const wrapHtml = ({ js, css }, mode, csp = DEFAULT_SURFACE_CSP) =>
	[
		'<!doctype html>',
		`<html lang="en" class="edytor-surface __EDYTOR_INIT_CLASS__" data-edytor-surface="${attrEscape(mode)}">`,
		'<head>',
		'<meta charset="utf-8">',
		`<meta http-equiv="Content-Security-Policy" content="${attrEscape(csp)}">`,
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
const assertSelfContained = (doc, name, mode, csp) => {
	const markup = wrapHtml({ js: '', css: '' }, mode, csp);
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

const resolveAliases = (distDir) => {
	const list = ['surface', 'theme', 'protocol'].map((name) => ({
		find: '@edytor/react-native/' + name,
		replacement:
			name === 'surface'
				? path.join(surfaceDir, source ? 'public.ts' : 'public.js')
				: path.join(pkg, source ? 'src' : 'dist', name + (source ? '.ts' : '.js'))
	}));
	if (distDir && existsSync(path.join(distDir, 'core-entry.js'))) {
		list.push(
			{ find: /^edytor$/, replacement: path.join(distDir, 'core-entry.js') },
			{ find: /^edytor\/core$/, replacement: path.join(distDir, 'core-entry.js') },
			{ find: /^edytor\/collab$/, replacement: path.join(distDir, 'collab-entry.js') },
			{ find: /^edytor\/crdt\/edytor$/, replacement: path.join(distDir, 'crdt/index.js') },
			{ find: /^edytor\/review$/, replacement: path.join(distDir, 'review/index.js') },
			{ find: /^edytor\/export$/, replacement: path.join(distDir, 'export/index.js') },
			{
				find: /^edytor\/themes\/notion\.css$/,
				replacement: path.join(distDir, 'themes/notion.css')
			}
		);
	}
	return list;
};

const resolveEdytorVersion = (cwd) => {
	try {
		const req = createRequire(path.join(cwd, 'package.json'));
		let dir = path.dirname(req.resolve('edytor/core'));
		for (let i = 0; i < 4; i++) {
			const pj = path.join(dir, 'package.json');
			if (existsSync(pj)) {
				const data = JSON.parse(readFileSync(pj, 'utf8'));
				if (data?.name === 'edytor' && typeof data.version === 'string') return data.version;
			}
			dir = path.dirname(dir);
		}
	} catch {
		// Fall back to monorepo root.
	}
	for (const candidate of [path.join(root, 'package.json'), path.join(pkg, 'package.json')]) {
		if (!existsSync(candidate)) continue;
		try {
			const data = JSON.parse(readFileSync(candidate, 'utf8'));
			if (data?.name === 'edytor' && typeof data.version === 'string') return data.version;
		} catch {
			// Ignore malformed package.json
		}
	}
	return '0.0.0';
};

/**
 * Compile any surface entry file (built-in or user-authored with custom blocks,
 * Web Components, marks, atoms, plugins and CSS) into a self-contained HTML string.
 */
export const buildCustomSurface = async (options) => {
	const {
		entry,
		mode = 'core',
		css: extraCss,
		outFile,
		exportName = 'SURFACE_HTML',
		cwd = process.cwd(),
		edytorDist = defaultDist,
		csp = DEFAULT_SURFACE_CSP,
		version: explicitVersion
	} = options;
	const resolvedEntry = realpathSync(path.resolve(cwd, entry));
	const version = explicitVersion ?? resolveEdytorVersion(cwd);

	// The public ESM graph is also usable in Node and Bun. CSS belongs to the HTML build.
	const surfacePlugin = {
		name: 'edytor-react-native-page',
		enforce: 'pre',
		resolveId(id, importer) {
			if (id === './version.js' && importer && path.dirname(importer) === surfaceDir)
				return '\0edytor-version';
		},
		load(id) {
			if (id === '\0edytor-version') return 'export const editorVersion=' + literal(version);
		},
		transform(code, id) {
			if (path.normalize(id) !== resolvedEntry) return;
			const styles = [
				'edytor/themes/notion.css',
				path.join(surfaceDir, 'tokens.css'),
				path.join(surfaceDir, 'styles.css')
			];
			return styles.map((s) => 'import ' + literal(s) + ';').join('\n') + '\n' + code;
		}
	};

	const result = await build({
		configFile: false,
		root: cwd,
		logLevel: 'warn',
		plugins: [surfacePlugin],
		resolve: { alias: resolveAliases(edytorDist) },
		build: {
			write: false,
			minify: true,
			cssMinify: true,
			cssCodeSplit: false,
			target: ['es2022', 'safari16.4', 'chrome111'],
			reportCompressedSize: false,
			lib: {
				entry: resolvedEntry,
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
	let css = outputs
		.filter((o) => o.type === 'asset' && o.fileName.endsWith('.css'))
		.map((o) => (typeof o.source === 'string' ? o.source : Buffer.from(o.source).toString('utf8')))
		.join('\n');
	if (extraCss) {
		const rawCss =
			typeof extraCss === 'string' && existsSync(path.resolve(cwd, extraCss))
				? readFileSync(path.resolve(cwd, extraCss), 'utf8')
				: String(extraCss);
		css = css ? `${css}\n${rawCss}` : rawCss;
	}
	if (chunks.length !== 1) throw new Error(`Expected one script chunk, got ${chunks.length}`);
	if (!css) throw new Error('The surface build produced no CSS');

	const html = wrapHtml({ js: chunks[0].code, css }, mode, csp);
	assertSelfContained(html, exportName, mode, csp);
	const bytes = Buffer.byteLength(html, 'utf8');
	const gzipBytes = gzipSync(html, { level: 9 }).length;
	const meta = {
		mode,
		edytor: version,
		bytes,
		gzipBytes,
		scriptBytes: Buffer.byteLength(chunks[0].code, 'utf8'),
		styleBytes: Buffer.byteLength(css, 'utf8')
	};

	if (outFile) {
		const target = path.resolve(cwd, outFile);
		mkdirSync(path.dirname(target), { recursive: true });
		const metaName = exportName.endsWith('_HTML')
			? exportName.replace(/_HTML$/, '_META')
			: `${exportName}_META`;
		writeFileSync(
			target,
			[
				'// Generated by @edytor/react-native surface builder. Do not edit.',
				`// The ${mode} WebView surface: one self-contained HTML document.`,
				`export const ${exportName}: string = ${literal(html)};`,
				`export const ${metaName} = ${JSON.stringify(meta)} as const;`,
				''
			].join('\n')
		);
	}

	return { html, meta };
};

const isCli = (() => {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
	}
})();

if (isCli) {
	const argv = process.argv.slice(2);
	const flag = (name) => {
		const i = argv.indexOf(name);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const customEntry = flag('--entry');
	if (customEntry) {
		const { meta } = await buildCustomSurface({
			entry: customEntry,
			mode: flag('--mode') ?? 'core',
			css: flag('--css'),
			outFile: flag('--out'),
			exportName: flag('--name') ?? 'SURFACE_HTML',
			cwd: process.cwd()
		});
		if (argv.includes('--json')) console.log(JSON.stringify(meta, null, 2));
		else
			console.log(
				`${flag('--name') ?? 'SURFACE_HTML'} ${meta.bytes} B raw (${(meta.bytes / 1024).toFixed(1)} KB), ` +
					`${meta.gzipBytes} B gzip (${(meta.gzipBytes / 1024).toFixed(1)} KB)`
			);
		process.exit(0);
	}

	const SURFACES = [
		{
			mode: 'core',
			entry: 'surface/index.ts',
			file: 'surfaceCoreHtml.ts',
			name: 'SURFACE_CORE_HTML'
		},
		{
			mode: 'full',
			entry: 'surface/full.ts',
			file: 'surfaceFullHtml.ts',
			name: 'SURFACE_FULL_HTML'
		}
	];

	if (argv.includes('--if-missing') && SURFACES.every((s) => existsSync(path.join(out, s.file)))) {
		process.exit(0);
	}

	if (!existsSync(path.join(defaultDist, 'core-entry.js'))) {
		console.log('[build-surface] dist/ is absent: running `pnpm package` at the repository root');
		execFileSync('pnpm', ['package'], { cwd: root, stdio: 'inherit' });
	}

	const report = {};
	for (const surface of SURFACES) {
		const { meta } = await buildCustomSurface({
			entry: surface.entry,
			mode: surface.mode,
			outFile: path.join(out, surface.file),
			exportName: surface.name,
			cwd: pkg
		});
		report[surface.name] = meta;
	}

	if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
	else
		for (const [name, meta] of Object.entries(report)) {
			const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
			console.log(
				`${name.padEnd(18)} ${String(meta.bytes).padStart(8)} B raw (${kb(meta.bytes)})  ` +
					`${String(meta.gzipBytes).padStart(7)} B gzip (${kb(meta.gzipBytes)})  ` +
					`script ${kb(meta.scriptBytes)}, css ${kb(meta.styleBytes)}`
			);
		}
}
