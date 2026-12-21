/** Consumer test. The directory cannot see a monorepo tsconfig, Vite aliases or unpublished files. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rn = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(rn, '../..');
const temp = mkdtempSync(path.join(tmpdir(), 'edytor-rn-consumer-'));
const pack = (dir) => {
	const output = execFileSync('npm', ['pack', '--silent', '--pack-destination', temp], {
		cwd: dir,
		encoding: 'utf8'
	});
	return './' + output.trim().split('\n').at(-1);
};
const run = (exe, ...args) => execFileSync(exe, args, { cwd: temp, stdio: 'inherit' });
const write = (name, body) => writeFileSync(path.join(temp, name), body);
const version = (name) =>
	JSON.parse(readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
try {
	write('package.json', JSON.stringify({ name: 'edytor-consumer', type: 'module', private: true }));
	const edytor = pack(root);
	const mobile = pack(rn);
	run(
		'npm',
		'install',
		'--ignore-scripts',
		'--legacy-peer-deps',
		'--prefer-offline',
		'--no-audit',
		'--no-fund',
		edytor,
		mobile,
		...['typescript', 'vite', 'katex'].map((name) => name + '@' + version(name))
	);
	const surface = path.join(temp, 'node_modules/@edytor/react-native/dist/surface');
	for (const file of readdirSync(surface)) {
		if (/\.(js|ts)$/.test(file))
			assert.doesNotMatch(
				readFileSync(path.join(surface, file), 'utf8'),
				/\.\.\/src\/|__EDYTOR_VERSION__/
			);
	}
	// Check the actual integration recipe in the published documentation as well.
	const guide = readFileSync(path.join(surface, '../../README.md'), 'utf8');
	const example = guide.match(
		/^\x60{3}ts\n(import \{ bootSurface, createCollabFactory \}[\s\S]*?)\n\x60{3}/m
	);
	assert.ok(example, 'Missing custom transport example');
	write('guide.ts', example[1]);
	write(
		'entry.ts',
		`
		import { bootSurface,createCollabFactory } from '@edytor/react-native/surface';
		import { createBridgeClient } from '@edytor/react-native/bridge';
		import { resolveTheme } from '@edytor/react-native/theme';
		import { defaultSemantics, mergeSemantics } from 'edytor/crdt/edytor';
		import katex from 'katex';
		import 'katex/dist/katex.min.css';
		const build = () => createBridgeClient({mediaResolver:(request,session)=>session.signal.aborted?'':request.src});
		void build; void resolveTheme;
		bootSurface({mode:'full',collab:createCollabFactory({
			backend:{semantics:mergeSemantics(defaultSemantics,{roles:{metric:{void:true}}})},
			createSocket:(url,credentials)=>new WebSocket(url,credentials.token?[credentials.token]:[])
		}),extend:{
			locale:'fr',equation:{katex},
			slashItems:(defaults,ctx)=>defaults.filter(x=>x.id!=='page'&&!!ctx.locale),
			blockMenu:(defaults,ctx)=>defaults.filter(x=>x.id!=='copyLink'&&!!ctx.blockId),
			mention:{atomName:'person',onSelect:(editor,item,range)=>editor.transact(tx=>tx.splice(range.block,range.from,range.to-range.from,{type:'person',data:{id:item.id}}))}
		}});
	`
	);
	write(
		'tsconfig.json',
		JSON.stringify({
			compilerOptions: {
				target: 'ES2022',
				module: 'ESNext',
				moduleResolution: 'Bundler',
				strict: true,
				types: [],
				lib: ['ES2022', 'DOM', 'DOM.Iterable']
			},
			files: ['entry.ts', 'guide.ts']
		})
	);
	run(process.execPath, 'node_modules/typescript/bin/tsc', '--noEmit');
	write(
		'pure.mjs',
		`
		import assert from 'node:assert/strict';
		import {createBridgeClient} from '@edytor/react-native/bridge';
		import {resolveTheme} from '@edytor/react-native/theme';
		import {bootSurface} from '@edytor/react-native/surface';
		assert.equal(typeof bootSurface,'function');
		assert.equal(createBridgeClient().session,null);
		assert.ok(resolveTheme({scheme:'dark'}).background);
	`
	);
	run(process.execPath, 'pure.mjs');
	run('bun', 'pure.mjs');
	write(
		'build.mjs',
		String.raw`
		import assert from 'node:assert/strict';
		import {buildCustomSurface} from '@edytor/react-native/builder';
		const {html,meta}=await buildCustomSurface({entry:'entry.ts',mode:'full'});
		assert.ok(meta.styleBytes>10000);
		assert.match(html,/data:font\/|data:application\/(?:font|octet-stream)/);
		assert.doesNotMatch(html,/__EDYTOR_VERSION__/);
		assert.equal(meta.edytor,'${JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version}');

		// Bundle-isolation check: Core, Full, Full+Chrome+Hooks, and Custom must each bundle at most ONE HTML document.
		const { build } = await import('vite');
		const externals = ['react', 'react/jsx-runtime', 'react-native', 'react-native-webview'];
		const measure = async (name, code, expectedMode) => {
			const entryFile = name + '.mjs';
			const fs = await import('node:fs');
			fs.writeFileSync(entryFile, code);
			const out = await build({
				logLevel: 'silent',
				build: {
					write: false,
					minify: true,
					target: 'esnext',
					lib: { entry: entryFile, formats: ['es'] },
					rollupOptions: { external: externals }
				}
			});
			const js = out[0].output.map((c) => c.code ?? '').join('\n');
			const matches = [...js.matchAll(/data-edytor-surface=\\?"(core|full)\\?"/g)].map((m) => m[1]);
			assert.deepEqual(
				matches,
				expectedMode ? [expectedMode] : [],
				name + ': expected [' + (expectedMode ?? '') + '] surface HTML, got ' + JSON.stringify(matches)
			);
			return js.length;
		};
		const coreSize = await measure('bundle-core', "export { EdytorView, EdytorPrewarmer } from '@edytor/react-native';", 'core');
		const fullSize = await measure('bundle-full', "export { FullEdytorView } from '@edytor/react-native/full';", 'full');
		const fullChromeSize = await measure(
			'bundle-full-chrome',
			"export { FullEdytorView, useEdytorBridge } from '@edytor/react-native/full'; export { useEdytorToolbar } from '@edytor/react-native/hooks'; export { EdytorChrome } from '@edytor/react-native/chrome';",
			'full'
		);
		const customSize = await measure(
			'bundle-custom',
			"export { EdytorViewBase, EdytorPrewarmerBase } from '@edytor/react-native/view';",
			null
		);
		assert.ok(fullSize < coreSize + 300000, 'Full bundle unexpectedly bloated: ' + fullSize);
		console.log('Bundle isolation (Vite min B):', { coreSize, fullSize, fullChromeSize, customSize });
	`
	);
	run(process.execPath, 'build.mjs');
	console.log(
		'Packed ESM, declarations, Node/Bun helpers, bundle isolation and offline KaTeX surface passed'
	);
} finally {
	rmSync(temp, { recursive: true, force: true });
}
