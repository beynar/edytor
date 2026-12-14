import { pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';
import { columnsPlugin, setColumnWidths } from '../../lib/plugins/columns.js';
import { suggestionsOf } from '../../lib/crdt/doc/suggest.js';
import { bindCrdt, defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
import { expect, test, vi } from 'vitest';
import { createAgentPeer } from '../../lib/ai/agent.js';
import { createMemoryCommentsClient } from '../../lib/collaboration/comments/client.js';
import { eq } from '../../lib/core/local.js';
import { createEditor } from '../../lib/core/editor.js';
import { blocksSelection, point, rangeSelection } from '../../lib/core/selection.js';
import { asEngineDoc } from '../../lib/crdt/structs.js';
import type { EdytorDoc } from '../../lib/crdt/edytor-doc.js';
import { indexOf } from '../../lib/crdt/text/runs.js';
import { Y } from '../../lib/crdt/engine.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { createCommentsController, commentsPlugin } from '../../lib/plugins/comments.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import {
	tablePlugin,
	mergeTableCells,
	splitTableCell,
	normalizeTable,
	deleteTableColumn
} from '../../lib/plugins/table.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';

test.each([0, 1, 2, 3, 4, 5])(
	'offline edits, comments and partial AI review converge in delivery rotation %i',
	async (rotation) => {
		const nested = rotation >= 3;
		const initial = {
			children: [
				{ id: 'p', type: 'paragraph', runs: [{ text: 'café' }] },
				{ id: 'q', type: 'paragraph', runs: [{ text: 'note' }] },
				{
					id: 't',
					type: 'table',
					data: { columns: [{ id: 'a' }, { id: 'b' }] },
					children: [
						{
							id: 'r',
							type: 'tableRow',
							children: ['a', 'b'].map((column) => ({
								id: column,
								type: 'tableCell',
								data: { column }
							}))
						}
					]
				}
			]
		};
		const seed = nested
			? {
					children: [
						{
							id: 'layout',
							type: 'columns',
							data: { count: 2 },
							children: [
								{ id: 'left', type: 'column', children: initial.children.slice(0, 2) },
								{ id: 'right', type: 'column', children: initial.children.slice(2) }
							]
						}
					]
				}
			: initial;
		const peers = ['ada', 'sam', 'jo'].map((id) => {
			const backend = createCrdtBackend({ initial: seed });
			const editor = createEditor({
				backend,
				plugins: [
					richTextPlugin(),
					tablePlugin(),
					...(nested ? [columnsPlugin()] : []),
					commentsPlugin(),
					reviewPlugin({ backend, user: { id } })
				]
			});
			return { backend, editor, review: getReviewController(editor)! };
		});
		const a = peers[0]!,
			b = peers[1]!,
			c = peers[2]!;
		const comments = createCommentsController(b.editor, {
			client: createMemoryCommentsClient({ user: 'sam', now: () => 1000 }),
			me: { id: 'sam', name: 'Sam' }
		});
		const agent = createAgentPeer({
			room: 'audit',
			actor: { id: 'bot' },
			initialAccess: 'suggest'
		});
		const sync = () => {
			const packets = peers.map((p) => p.backend.encodeState());
			for (let i = 0; i < peers.length; i++) {
				for (const j of [2, 0, 1, 0])
					peers[i]!.backend.applyUpdate(packets[(j + i + rotation) % 3]!, 'remote');
			}
		};
		try {
			await agent.ready;
			Y.applyUpdate(agent.ydoc, a.backend.encodeState(), 'remote');
			expect(
				agent.propose(
					[
						{ op: 'insertText', blockId: 'p', offset: 4, text: ' ✓' },
						{ op: 'insertText', blockId: 'q', offset: 4, text: ' ?' }
					],
					{ suggestionId: 'two' }
				).ok
			).toBe(true);
			a.backend.applyUpdate(Y.encodeStateAsUpdate(agent.ydoc), 'remote');
			expect(a.review.changes()).toHaveLength(2);
			expect(a.review.acceptChange(a.review.changesIn('p')[0]!)).toBe(true);
			expect(a.review.changes()).toHaveLength(1);
			expect(
				comments.addThread('relire', {
					id: 'topic',
					selection: rangeSelection(point('p', 0), point('p', 4))
				})
			).toBeTruthy();
			await vi.waitFor(
				() => expect(b.editor.doc.marksAt(point('p', 2))['comment:topic']).toBe('topic'),
				{ interval: 1 }
			);
			c.editor.setSelection(blocksSelection(['a', 'b']));
			if (nested) {
				expect(setColumnWidths(a.editor, 'layout', [2, 3])).toBe(true);
				const plain = 'été\t界';
				const cells = () => ['a', 'b'].map((id) => c.editor.doc.textOf(id));
				expect(
					pasteDataTransfer(c.editor, {
						getData: (type: string) => (type === 'text/plain' ? plain : '')
					} as DataTransfer)
				).toBe(true);
				expect(cells()).toEqual(['été', '界']);
				expect(c.editor.undo()).toBe(true);
				expect(cells()).toEqual(['', '']);
				expect(c.editor.redo()).toBe(true);
				c.editor.backend.stopCapturing();
				c.editor.setSelection(blocksSelection(['a', 'b']));
				expect(serializeSelection(c.editor)?.plain).toBe(plain);
			}
			expect(mergeTableCells(c.editor)).toBe(true);
			expect(c.editor.undo()).toBe(true);
			if (nested) expect(['a', 'b'].map((id) => c.editor.doc.textOf(id))).toEqual(['été', '界']);
			expect(c.editor.redo()).toBe(true);
			sync();
			expect(b.review.rejectChange(b.review.changesIn('q')[0]!)).toBe(true);
			sync();
			for (const { editor, review } of peers) {
				expect(review.changes()).toHaveLength(0);
				expect(editor.doc.textOf('p')).toBe('café ✓');
				expect(editor.doc.textOf('q')).toBe('note');
				expect(editor.doc.marksAt(point('p', 2))['comment:topic']).toBeTruthy();
				expect(editor.doc.block('a')?.data.colspan).toBe(2);
				if (nested) {
					expect(editor.doc.children('layout')).toEqual(['left', 'right']);
					expect(editor.doc.children('right')).toEqual(['t']);
					expect(editor.doc.children('left')).toEqual(['p', 'q']);
					expect(['left', 'right'].map((id) => editor.doc.block(id)?.data.width)).toEqual([2, 3]);
					expect(editor.doc.textOf('a')).toBe('été\n界');
				}
				expect(normalizeTable(editor, 't')).toBe(false);
				expect(editor.doc.toJSON()).toEqual(a.editor.doc.toJSON());
			}
			Y.applyUpdate(agent.ydoc, a.backend.encodeState(), 'remote');
			expect(agent.pendingChanges()).toHaveLength(0);
			expect(agent.read()).toEqual(a.editor.doc.toJSON());
		} finally {
			agent.destroy();
			comments.destroy();
			for (const p of peers) {
				p.editor.destroy();
				p.backend.destroy();
			}
		}
	}
);

test.each(['default', 'explicit', 'engine'])(
	'undo preserves a peer insert delivered through %s',
	(delivery) => {
		const initial = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'alpha' }] }] };
		const a = createCrdtBackend({ initial }),
			b = createCrdtBackend({ initial });
		try {
			a.commit([{ op: 'splice', block: 'p', offset: 5, del: 0, ins: 'に' }]);
			b.applyUpdate(a.encodeState(), 'remote');
			b.commit([{ op: 'splice', block: 'p', offset: 5, del: 0, ins: 'X' }]);
			const update = b.encodeState();
			if (delivery === 'engine') Y.applyUpdate(a.ydoc, update);
			else if (delivery === 'explicit') a.applyUpdate(update, 'remote');
			else a.applyUpdate(update);
			expect(a.textOf('p')).toBe('alphaXに');
			a.undo();
			expect(a.textOf('p')).toBe('alphaX');
			expect(a.canUndo()).toBe(false);
			a.redo();
			expect(a.textOf('p')).toBe('alphaXに');
			b.applyUpdate(a.encodeState());
			expect(b.toJSON()).toEqual(a.toJSON());
		} finally {
			a.destroy();
			b.destroy();
		}
	}
);

test('hydration with no origin gives the opened document a clean undo stack', () => {
	const a = createCrdtBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'offline' }] }] }
	});
	const b = createCrdtBackend();
	try {
		b.applyUpdate(a.encodeState());
		expect(b.textOf('p')).toBe('offline');
		expect(b.canUndo()).toBe(false);
		expect(b.undo()).toBeNull();
		expect(b.toJSON()).toEqual(a.toJSON());
	} finally {
		a.destroy();
		b.destroy();
	}
});

// A replacement must distinguish a peer's identical text from a surviving
// original unit. A resolved offset alone can point at the deletion seam.
test.each([
	[5, 0, 'X', [6, 7, 8], 'alphaX日本'],
	[6, 0, 'X', [5, 7, 8], 'alpha日本X'],
	[8, 0, 'X', [5, 6, 7], 'alpha日本X'],
	[6, 1, '', [5, 6], 'alpha日本'],
	[6, 1, 'ほ', [5, 7], 'alpha日本ほ'],
	[5, 3, 'にほん', [], 'alpha日本にほん']
] as const)(
	'unit anchors after peer splice at %i deleting %i inserting "%s"',
	(offset, del, text, expected, final) => {
		const initial = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'alpha' }] }] };
		const a = createCrdtBackend({ initial }),
			b = createCrdtBackend({ initial });
		const splice = (offset: number, del: number, ins?: string) => ({
			op: 'splice' as const,
			block: 'p',
			offset,
			del,
			ins
		});
		try {
			a.commit([splice(5, 0, 'にほん')]);
			const ids = [6, 7, 8].map((i) => a.anchorAt(point('p', i)));
			b.applyUpdate(a.encodeState());
			b.commit([splice(offset, del, text || undefined)]);
			a.applyUpdate(b.encodeState());
			const survivors = ids.flatMap((id) => {
				const p = a.resolveAnchor(id);
				return p && eq(a.anchorAt(p), id) ? [p.offset - 1] : [];
			});
			expect(survivors).toEqual(expected);
			a.commit([
				...survivors
					.slice()
					.reverse()
					.map((i) => splice(i, 1)),
				splice(survivors[0] ?? 5, 0, '日本')
			]);
			expect(a.textOf('p')).toBe(final);
			a.undo();
			expect(a.textOf('p')).toBe('alpha' + text);
			a.redo();
			expect(a.textOf('p')).toBe(final);
			b.applyUpdate(a.encodeState());
			expect(b.toJSON()).toEqual(a.toJSON());
		} finally {
			a.destroy();
			b.destroy();
		}
	}
);

test('undo releases original text around transient units and preserves a concurrent suffix', () => {
	const initial = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'abcd' }] }] };
	const a = createCrdtBackend({ initial }),
		b = createCrdtBackend({ initial });
	try {
		a.commit([
			{ op: 'splice', block: 'p', offset: 2, del: 0, ins: '📌' },
			{ op: 'splice', block: 'p', offset: 1, del: 4, ins: '→' }
		]);
		b.commit([{ op: 'splice', block: 'p', offset: 4, del: 0, ins: 'X' }]);
		a.applyUpdate(b.encodeState());
		const check = (text: string) => {
			expect(a.textOf('p')).toBe(text);
			const update = a.encodeState();
			b.applyUpdate(update);
			b.applyUpdate(update);
			expect(b.toJSON()).toEqual(a.toJSON());
		};
		check('a→dX');
		a.undo();
		check('abcdX');
		a.redo();
		check('a→dX');
	} finally {
		a.destroy();
		b.destroy();
	}
});

test.each([
	'purge',
	'raw',
	'split',
	'cold',
	'late',
	'mixed',
	'nested-undo',
	'document',
	'approve',
	'reject',
	'delete',
	'concurrent-delete'
])('the live tail of a nested merge survives concurrent column deletion (%s)', (mode) => {
	const ids = ['a', 'b', 'c'];
	const initial = {
		children: [
			{
				id: 't',
				type: 'table',
				data: { columns: ids.map((id) => ({ id })) },
				children: [
					{
						id: 'r',
						type: 'tableRow',
						children: ids.map((id) => ({
							id,
							type: 'tableCell',
							data: { column: id },
							runs: [{ text: id }]
						}))
					}
				]
			}
		]
	};
	const a = createCrdtBackend({ initial }),
		b = createCrdtBackend({ initial });
	const make = (backend: typeof a) =>
		createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
	const editor = make(a),
		peer = make(b);
	try {
		for (const pair of [
			['b', 'c'],
			['a', 'b']
		]) {
			editor.setSelection(blocksSelection(pair));
			expect(mergeTableCells(editor)).toBe(true);
			if (mode === 'nested-undo') {
				if (pair[0] === 'b') {
					a.commit([{ op: 'splice', block: 'b', offset: a.lengthOf('b'), del: 0, ins: 'X' }]);
					b.applyUpdate(a.encodeState());
					a.stopCapturing();
					continue;
				}
				const writer = createCrdtBackend(),
					other = createCrdtBackend();
				try {
					writer.applyUpdate(a.encodeState());
					writer.commit([
						{ op: 'splice', block: 'a', offset: writer.lengthOf('a'), del: 0, ins: 'Y' }
					]);
					other.applyUpdate(writer.encodeState());
					other.commit([
						{ op: 'splice', block: 'a', offset: other.lengthOf('a'), del: 0, ins: 'Z' }
					]);
					writer.applyUpdate(other.encodeState());
					expect(writer.textOf('a')).toBe('a\nb\ncXYZ');
					expect(editor.undo()).toBe(true);
					expect(deleteTableColumn(peer, 't', 1)).toBe(true);
					writer.applyUpdate(a.encodeState());
					writer.applyUpdate(b.encodeState());
					expect(writer.textOf('a')).toBe('aYZ');
					writer.undo();
					expect(writer.textOf('a')).toBe('aZ');
					writer.redo();
					expect(writer.textOf('a')).toBe('aYZ');
					return;
				} finally {
					writer.destroy();
					other.destroy();
				}
			}
		}
		if (mode === 'document' || mode === 'approve' || mode === 'reject') {
			const room = loadDocument(a.encodeState(), {
				actor: { id: 'writer' },
				semantics: defaultSemantics
			});
			try {
				if (mode === 'document')
					room.transact(() => room.facade.insertText('a', a.lengthOf('a'), 'Y'));
				else {
					const s = suggestionsOf(room.facade);
					const id = s.open({ label: 'review' });
					s.apply(id, room.facade.prepare.insertText('a', a.lengthOf('a'), 'Y'));
					expect(s.changes().map((c) => [c.kind, c.text])).toEqual([['insert', 'Y']]);
					s.run(s.decide(s.changes(), mode === 'approve'));
					expect(s.changes()).toEqual([]);
				}
				expect(editor.undo()).toBe(true);
				expect(deleteTableColumn(peer, 't', 1)).toBe(true);
				a.applyUpdate(Y.encodeStateAsUpdate(room.doc));
				a.applyUpdate(b.encodeState());
				expect(a.textOf('a')).toBe(mode === 'reject' ? 'a' : 'aY');
				return;
			} finally {
				room.destroy();
			}
		}
		a.commit([{ op: 'splice', block: 'a', offset: a.lengthOf('a'), del: 0, ins: 'hello' }]);
		const deleting = mode === 'delete' || mode === 'concurrent-delete';
		if (deleting) {
			if (mode === 'delete') b.applyUpdate(a.encodeState());
			b.commit([{ op: 'remove', ids: ['t'] }]);
		}
		if (mode === 'split') {
			editor.setSelection(blocksSelection(['a']));
			expect(splitTableCell(editor)).toBe(true);
		}
		if (!deleting) for (const col of [2, 1]) expect(deleteTableColumn(peer, 't', col)).toBe(true);
		if (mode === 'mixed') {
			// Deliver an edit and the structural deletions in the same frame.
			b.commit([{ op: 'splice', block: 'a', offset: 0, del: 0, ins: 'X' }]);
			expect(a.textOf('a')).toBe('a\nb\nchello');
			a.applyUpdate(b.encodeState());
			expect(a.textOf('a')).toBe('Xa\nb\nchello');
		}
		if (mode === 'late') {
			const ydoc = new Y.Doc();
			Y.applyUpdate(ydoc, a.encodeState());
			Y.applyUpdate(ydoc, b.encodeState());
			indexOf(asEngineDoc(ydoc)).runs('a');
			const next = createCrdtBackend({ ydoc });
			try {
				expect(next.textOf('a')).toBe('a\nb\nchello');
			} finally {
				next.destroy();
				ydoc.destroy();
			}
		}
		if (mode === 'cold') a.applyUpdate(b.encodeState());
		const room = loadDocument(a.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		try {
			const doc = room.doc;
			Y.applyUpdate(doc, b.encodeState(), 'remote');
			if (mode === 'raw' || mode === 'cold') {
				const index = indexOf(asEngineDoc(doc));
				expect(index.view().blocks.get('c')?.deleted).toBe(false);
				expect(index.rawView().blocks.get('b')?.deleted).toBe(false);
			}
			const horizon = { at: 1, sv: Y.encodeStateVector(doc) };
			const { purge } = bindCrdt(Y).doc;
			if (mode === 'concurrent-delete') {
				doc.transact(
					() =>
						purge(asEngineDoc(doc), room.facade as EdytorDoc, {
							at: 1,
							sv: Y.encodeStateVector(b.ydoc)
						}),
					Symbol('purge')
				);
				const blocks = indexOf(asEngineDoc(doc)).view().blocks;
				expect(
					blocks.get('a')?.claims.some((c) => c.m.startsWith('tail.') && blocks.has(c.m))
				).toBe(true);
			}
			doc.transact(
				() => purge(asEngineDoc(doc), room.facade as EdytorDoc, horizon),
				Symbol('purge')
			);
			const bytes = Y.encodeStateAsUpdate(doc);
			const fresh = createCrdtBackend();
			try {
				fresh.applyUpdate(bytes);
				if (deleting) {
					expect(fresh.order()).toEqual([]);
					if (mode === 'delete')
						expect([...indexOf(asEngineDoc(fresh.ydoc)).view().blocks.keys()]).toEqual([]);
					expect(
						[...indexOf(asEngineDoc(fresh.ydoc)).view().blocks.keys()].filter((id) =>
							id.startsWith('tail.')
						)
					).toEqual([]);
					return;
				}
				expect(fresh.textOf('a')).toBe((mode === 'mixed' ? 'X' : '') + 'a\nb\nchello');
				expect(fresh.children('r')).toEqual(['a']);
			} finally {
				fresh.destroy();
			}
		} finally {
			room.destroy();
		}
	} finally {
		editor.destroy();
		peer.destroy();
		a.destroy();
		b.destroy();
	}
});
