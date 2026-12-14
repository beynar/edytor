// Run with node --expose-gc bench/reliability.mjs after pnpm package.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createEditor } from '../dist/core/editor.js';
import { createLocalBackend } from '../dist/core/local.js';
import { createCrdtBackend } from '../dist/crdt/v9/backend.js';
import { caret, blocksSelection } from '../dist/core/selection.js';
import { richTextPlugin } from '../dist/plugins/richText.js';
import { tablePlugin } from '../dist/plugins/table.js';
import { createFindController } from '../dist/plugins/find.js';
import { insertText } from '../dist/commands/text.js';
const list = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const paragraph = (i, text = 'Note de travail') => ({
	id: 'p' + i,
	type: 'paragraph',
	runs: [{ text }]
});
const table = () => [
	{
		id: 't',
		type: 'table',
		data: { columns: list(10, (c) => ({ id: 'c' + c })) },
		children: list(400, (r) => ({
			id: 'r' + r,
			type: 'tableRow',
			children: list(10, (c) => ({
				id: 'p' + (r * 10 + c),
				type: 'tableCell',
				data: { column: 'c' + c },
				runs: [{ text: 'note' }]
			}))
		}))
	}
];
const heap = () => {
	global.gc();
	return process.memoryUsage().heapUsed;
};
for (const [name, make] of [
	['local', createLocalBackend],
	['crdt', createCrdtBackend]
]) {
	for (const [scenario, build, n] of [
		['100k blocks', () => list(100000, (i) => paragraph(i)), 200],
		['long paragraph', () => [paragraph(0, 'abc '.repeat(50000))], 200],
		['400x10', table, 200],
		['session', () => list(100, (i) => paragraph(i)), 5000],
		['search', () => list(500, (i) => paragraph(i)), 200],
		['selection', () => list(5000, (i) => paragraph(i)), 200]
	]) {
		if (!process.argv[2]) {
			execFileSync(process.execPath, ['--expose-gc', process.argv[1], name, scenario], {
				stdio: 'inherit'
			});
			continue;
		}
		if (process.argv[2] !== name || process.argv[3] !== scenario) continue;
		const initial = heap();
		const editor = createEditor({
			backend: make({ initial: { children: build() } }),
			plugins: [richTextPlugin(), tablePlugin()]
		});
		const find = createFindController(editor);
		editor.setSelection(caret('p0', 2));
		const ids = editor.doc.order();
		const act = (i) =>
			scenario === 'search'
				? find.setQuery(i % 2 ? 'note' : 'travail', { wholeWord: true })
				: scenario === 'selection'
					? editor.setSelection(blocksSelection(ids.slice(i % 2)))
					: insertText(editor, 'x');
		for (let i = 0; i < 20; i++) act(i);
		let changes = 0,
			maxDirty = 0;
		editor.onChange((c) => {
			changes++;
			maxDirty = Math.max(maxDirty, Array.from(c.dirty).length);
		});
		const warm = heap();
		const times = list(n, (i) => {
			const t = performance.now();
			act(i);
			return performance.now() - t;
		}).sort((a, b) => a - b);
		const used = heap();
		const typing = scenario !== 'selection' && scenario !== 'search';
		assert.equal(changes, typing ? n : 0);
		assert.equal(maxDirty, typing ? 1 : 0);
		if (typing) assert.equal(editor.doc.textOf('p0').slice(2, 2 + n + 20), 'x'.repeat(n + 20));
		find.destroy();
		editor.destroy();
		console.log(
			JSON.stringify({
				name,
				scenario,
				n,
				ms: [0.5, 0.95, 0.99].map((p) => +times[Math.ceil(p * n) - 1].toFixed(4)),
				changes,
				maxDirty,
				initialBytes: warm - initial,
				growthBytes: used - warm
			})
		);
	}
}
