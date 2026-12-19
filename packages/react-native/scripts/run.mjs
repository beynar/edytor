// Runs a tool of the repository's root install (`../../node_modules/.bin`) from
// this package: it has no install of its own, so the root lockfile stays the
// only one and `pnpm install --frozen-lockfile` at the root is unaffected.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [tool, ...args] = process.argv.slice(2);
const bins = [path.join(pkg, 'node_modules/.bin'), path.resolve(pkg, '../../node_modules/.bin')];
const bin = bins.map((dir) => path.join(dir, tool ?? '')).find((file) => existsSync(file));
if (!tool || !bin) {
	console.error(
		`[edytor/react-native] "${tool}" is not installed: run \`pnpm install\` at the repository root.`
	);
	process.exit(1);
}
const env = { ...process.env };
// Playwright refuses FORCE_COLOR and NO_COLOR together (the root scripts unset both).
delete env.FORCE_COLOR;
delete env.NO_COLOR;
const { status } = spawnSync(bin, args, { cwd: pkg, stdio: 'inherit', env });
process.exit(status ?? 1);
