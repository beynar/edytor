import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// Compile the host first. The page consumes the exact declarations and public
// specifiers an application uses. No source directory or Vite alias is shipped.
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const run = (...args) => execFileSync(process.execPath, args, { stdio: 'inherit' });
rmSync('dist', { recursive: true, force: true });
run('scripts/build-surface.mjs');
for (const config of ['tsconfig.build.json', 'tsconfig.surface.build.json']) {
	run('scripts/run.mjs', 'tsc', '-p', config);
}
const { version } = JSON.parse(readFileSync('../../package.json', 'utf8'));
writeFileSync(
	'dist/surface/version.js',
	'export const editorVersion = ' + JSON.stringify(version) + ';\n'
);
for (const file of ['version.d.ts', 'styles.css', 'tokens.css'])
	copyFileSync('surface/' + file, 'dist/surface/' + file);
