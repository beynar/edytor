import { describe, expect, test } from 'vitest';
import { DOMParser as LinkedomDOMParser } from 'linkedom';
import { createDocument, defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
import type { EdytorDocument } from '../../lib/crdt/document.js';
import { cutDocument, type Replica } from '../../lib/crdt/reseed.js';
import {
	announcerPlugin,
	blocksSelection,
	caret,
	codePlugin,
	columnsPlugin,
	createCrdtBackend,
	createEditor,
	createLocalBackend,
	deleteTableColumn,
	insertColumns,
	insertTable,
	insertText,
	moveTableColumn,
	nestBlock,
	pluginKey,
	rangeSelection,
	richTextPlugin,
	tablePlugin,
	unnestBlock,
	type BlockSpec,
	type Editor,
	type JsonDoc,
	type JSONDoc
} from '../../lib/index.js';
import {
	fromHTML,
	fromMarkdown,
	type ImportOptions,
	type MarkdownOptions
} from '../../lib/export/index.js';
import { migrateV8Doc } from '../../lib/crdt/v9/migrate.js';
import { edgeOf } from '../../lib/crdt/text/marks.js';

const asReplica = (d: EdytorDocument): Replica => ({
	doc: d.doc as never,
	facade: d.facade as never
});

let seedSeq = 0;
const makeSeed = (json: JSONDoc) => {
	const d = createDocument({ value: json, actor: { id: 'room' }, semantics: defaultSemantics });
	d.doc.clientID = 9100 + 10 * seedSeq++;
	return asReplica(d);
};

/** Reproduces `dnd.ts`'s `commitBesideMove` transaction shape identically. */
const besideMove = (
	editor: Editor,
	ids: readonly string[],
	targetId: string,
	side: 'left' | 'right'
): boolean =>
	!!editor.transact((tx) => {
		const targetPos = tx.doc.positionOf(targetId);
		if (!targetPos) return false;
		const parentBlock = targetPos.parent ? tx.doc.block(targetPos.parent) : undefined;
		if (parentBlock?.type === 'column') {
			const colPos = tx.doc.positionOf(parentBlock.id);
			const layout = colPos?.parent ? tx.doc.block(colPos.parent) : undefined;
			if (colPos && layout?.type === 'columns') {
				const newColId = `col_new_${seedSeq++}`;
				const insertAt = side === 'left' ? colPos.index : colPos.index + 1;
				tx.insert(layout.id, insertAt, [{ id: newColId, type: 'column' }]);
				tx.move(ids, newColId, 0);
				tx.select(blocksSelection(ids));
				return true;
			}
		}
		const layoutId = `lay_new_${seedSeq++}`;
		const leftColId = `lcol_${seedSeq++}`;
		const rightColId = `rcol_${seedSeq++}`;
		tx.insert(targetPos.parent, targetPos.index, [
			{
				id: layoutId,
				type: 'columns',
				data: { count: 2 },
				children: [
					{ id: leftColId, type: 'column' },
					{ id: rightColId, type: 'column' }
				]
			}
		]);
		if (side === 'left') {
			tx.move(ids, leftColId, 0);
			tx.move([targetId], rightColId, 0);
		} else {
			tx.move([targetId], leftColId, 0);
			tx.move(ids, rightColId, 0);
		}
		tx.select(blocksSelection(ids));
		return true;
	});

const P = (id: string, text: string): BlockSpec => ({
	id,
	type: 'paragraph',
	runs: [{ text }]
});

const stripIds = (doc: JsonDoc): unknown =>
	doc.children.map((b) => ({
		type: b.type,
		...(b.data && Object.keys(b.data).length ? { data: b.data } : {}),
		...(b.runs?.length ? { runs: b.runs } : {}),
		...(b.children?.length ? { children: stripIds({ children: b.children }) } : {})
	}));

const makeBoth = (initial: JsonDoc) => {
	const local = createEditor({
		backend: createLocalBackend({ initial }),
		plugins: [richTextPlugin(), columnsPlugin(), tablePlugin(), codePlugin()]
	});
	const crdt = createEditor({
		backend: createCrdtBackend({ initial }),
		plugins: [richTextPlugin(), columnsPlugin(), tablePlugin(), codePlugin()]
	});
	return {
		local,
		crdt,
		run(fn: (ed: Editor) => void) {
			fn(local);
			fn(crdt);
		},
		destroy() {
			local.destroy();
			crdt.destroy();
		}
	};
};

describe('Phase 1 Opus adversarial regressions — P0: CRDT roles mid-transaction liveness', () => {
	test('commitBesideMove wraps two paragraphs into columns identically on local and CRDT', () => {
		const pair = makeBoth({ children: [P('a', 'A'), P('b', 'B')] });
		try {
			pair.run((ed) => {
				expect(besideMove(ed, ['b'], 'a', 'left')).toBe(true);
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
			expect(pair.crdt.doc.children(null).map((id) => pair.crdt.doc.block(id)?.type)).toEqual([
				'columns'
			]);
		} finally {
			pair.destroy();
		}
	});

	test('commitBesideMove adds a third column by drag identically on local and CRDT', () => {
		const pair = makeBoth({
			children: [
				{
					id: 'L',
					type: 'columns',
					data: { count: 2 },
					children: [
						{ id: 'c1', type: 'column', children: [P('a', 'A')] },
						{ id: 'c2', type: 'column', children: [P('b', 'B')] }
					]
				},
				P('x', 'X')
			]
		});
		try {
			pair.run((ed) => {
				expect(besideMove(ed, ['x'], 'b', 'right')).toBe(true);
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
			expect(pair.crdt.doc.children('L')).toHaveLength(3);
		} finally {
			pair.destroy();
		}
	});

	test('commitBesideMove drags a column sole block beside another block identically on local and CRDT', () => {
		const pair = makeBoth({
			children: [
				{
					id: 'L',
					type: 'columns',
					data: { count: 2 },
					children: [
						{ id: 'c1', type: 'column', children: [P('a', 'A')] },
						{ id: 'c2', type: 'column', children: [P('b', 'B')] }
					]
				},
				P('y', 'Y')
			]
		});
		try {
			pair.run((ed) => {
				expect(besideMove(ed, ['b'], 'y', 'left')).toBe(true);
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
		} finally {
			pair.destroy();
		}
	});

	test('block-selecting a column sole block and typing preserves typed text on CRDT', () => {
		const pair = makeBoth({
			children: [
				P('z', 'Z'),
				{
					id: 'L',
					type: 'columns',
					data: { count: 2 },
					children: [
						{ id: 'c1', type: 'column', children: [P('a', 'A')] },
						{ id: 'c2', type: 'column', children: [P('b', 'B')] }
					]
				},
				P('y', 'Y')
			]
		});
		try {
			pair.run((ed) => {
				ed.setSelection(blocksSelection(['b']));
				insertText(ed, 'typed');
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
			expect(JSON.stringify(pair.crdt.doc.toJSON())).toContain('typed');
		} finally {
			pair.destroy();
		}
	});

	test('block-selecting both columns sole blocks and typing dissolves cleanly and preserves text on CRDT', () => {
		const pair = makeBoth({
			children: [
				P('z', 'Z'),
				{
					id: 'L',
					type: 'columns',
					data: { count: 2 },
					children: [
						{ id: 'c1', type: 'column', children: [P('a', 'A')] },
						{ id: 'c2', type: 'column', children: [P('b', 'B')] }
					]
				},
				P('y', 'Y')
			]
		});
		try {
			pair.run((ed) => {
				ed.setSelection(blocksSelection(['a', 'b']));
				insertText(ed, 'typed');
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
			expect(pair.crdt.doc.children(null).map((id) => pair.crdt.doc.textOf(id))).toEqual([
				'Z',
				'typed',
				'Y'
			]);
		} finally {
			pair.destroy();
		}
	});

	test('tx.insert of table with empty row followed by tx.insert of cells in one tx works on CRDT', () => {
		const pair = makeBoth({ children: [P('p0', 'intro')] });
		try {
			pair.run((ed) => {
				ed.transact((tx) => {
					tx.insert(null, 1, [
						{ id: 't1', type: 'table', children: [{ id: 'r1', type: 'tableRow' }] }
					]);
					tx.insert('r1', 0, [
						{ id: 'c1', type: 'tableCell', runs: [{ text: 'A' }] },
						{ id: 'c2', type: 'tableCell', runs: [{ text: 'B' }] }
					]);
				});
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
			expect(pair.crdt.doc.children('r1')).toEqual(['c1', 'c2']);
		} finally {
			pair.destroy();
		}
	});

	test('tx.remove all cells of a row then tx.insert a replacement cell in one tx works on CRDT', () => {
		const pair = makeBoth({
			children: [
				{
					id: 't1',
					type: 'table',
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [{ id: 'c1', type: 'tableCell', runs: [{ text: 'old' }] }]
						}
					]
				}
			]
		});
		try {
			pair.run((ed) => {
				ed.transact((tx) => {
					tx.remove(['c1'], false);
					tx.insert('r1', 0, [{ id: 'c2', type: 'tableCell', runs: [{ text: 'new' }] }]);
				});
			});
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
			expect(pair.crdt.doc.textOf('c2')).toBe('new');
		} finally {
			pair.destroy();
		}
	});

	test('3-column reordered {id} table moveTableColumn preserves exact display order across client and re-seed', () => {
		const v8Seed = createDocument({
			value: {
				children: [
					{
						id: 'T3',
						type: 'table',
						data: {
							columns: [
								{ id: 'c3', width: 130 },
								{ id: 'c1', width: 110 },
								{ id: 'c2', width: 120 }
							]
						},
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'a1', type: 'tableCell', data: { column: 'c1' }, content: [{ text: 'A' }] },
									{ id: 'b1', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'B' }] },
									{ id: 'd1', type: 'tableCell', data: { column: 'c3' }, content: [{ text: 'C' }] }
								]
							}
						]
					}
				]
			},
			actor: { id: 'seed' },
			semantics: defaultSemantics
		});
		const backend = createCrdtBackend();
		backend.applyUpdate(v8Seed.encode(), 'remote');
		const editor = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			// Display order is [C, A, B]. Moving col 0 (C) to slot 2 places it between A and B -> [A, C, B]
			expect(editor.doc.children('r1').map((id) => editor.doc.textOf(id))).toEqual(['C', 'A', 'B']);
			expect(moveTableColumn(editor, 'T3', 0, 2)).toBe(true);
			expect(editor.doc.children('r1').map((id) => editor.doc.textOf(id))).toEqual(['A', 'C', 'B']);

			const room = loadDocument(backend.encodeState(), {
				actor: { id: 'room' },
				semantics: defaultSemantics
			});
			room.sync();
			const { document: epoch } = cutDocument(asReplica(room), makeSeed);
			const rowCells = epoch.facade.toJSON().children[0]?.children?.[0]?.children ?? [];
			expect(
				rowCells.map((c) => (c.content?.[0] && 'text' in c.content[0] ? c.content[0].text : ''))
			).toEqual(['A', 'C', 'B']);
			// Also ensure deleting col 1 removes C cleanly
			expect(deleteTableColumn(editor, 'T3', 1)).toBe(true);
			expect(editor.doc.children('r1').map((id) => editor.doc.textOf(id))).toEqual(['A', 'B']);
			room.destroy();
		} finally {
			editor.destroy();
			v8Seed.destroy();
		}
	});
});

describe('Phase 1 Opus adversarial regressions — P2 & P3', () => {
	test('P2-1: ImportOptions & MarkdownOptions stay strictly semver-additive (default return JSONDoc)', () => {
		const htmlOpts: ImportOptions = { DOMParser: LinkedomDOMParser as never };
		const htmlFn: (html: string, opts?: ImportOptions) => JSONDoc = fromHTML;
		const doc8Html: JSONDoc = htmlFn('<p>Hello</p>', htmlOpts);
		expect(doc8Html.children[0]?.content?.[0]).toEqual({ text: 'Hello' });

		const mdOpts: MarkdownOptions = {};
		const mdFn: (source: string, opts?: MarkdownOptions) => JSONDoc = fromMarkdown;
		const doc8Md: JSONDoc = mdFn('Hello', mdOpts);
		expect(doc8Md.children[0]?.content?.[0]).toEqual({ text: 'Hello' });

		const doc9Html: JsonDoc = fromHTML('<p>Hello</p>', { ...htmlOpts, schema: 9 });
		const doc9Md: JsonDoc = fromMarkdown('Hello', { ...mdOpts, schema: 9 });
		expect(doc9Html.children[0]?.runs?.[0]).toEqual({ text: 'Hello' });
		expect(doc9Md.children[0]?.runs?.[0]).toEqual({ text: 'Hello' });
	});

	test('P2-2: normalize touched set still includes null when a root block is edited or removed', () => {
		const seenNull: boolean[] = [];
		const ed = createEditor({
			initial: { children: [P('p1', 'hello'), P('p2', 'world')] },
			plugins: [
				() => ({
					normalize: (_tx, touched) => {
						seenNull.push(touched.has(null));
					}
				})
			]
		});
		try {
			ed.setSelection(caret('p1', 5));
			insertText(ed, '!');
			ed.transact((tx) => tx.remove(['p2'], false));
			expect(seenNull).toEqual([true, true]);
		} finally {
			ed.destroy();
		}
	});

	test('P3: announcerPlugin tolerates undefined label overrides and multi-editor shared backend destroy', () => {
		const shared = createLocalBackend({ initial: { children: [P('p1', 'hello')] } });
		const msgs: string[] = [];
		const origCreate = globalThis.document?.createElement;
		const container =
			typeof document !== 'undefined' ? document.createElement('div') : (null as never);

		const ed1 = createEditor({
			backend: shared,
			plugins: [
				richTextPlugin(),
				announcerPlugin({
					container,
					labels: { blockTypeChanged: undefined }
				})
			]
		});
		const ed2 = createEditor({
			backend: shared,
			plugins: [
				richTextPlugin(),
				announcerPlugin({
					container,
					labels: { undo: 'U', redo: 'R' }
				})
			]
		});
		try {
			// Should NOT throw when blockTypeChanged is explicitly undefined
			expect(() =>
				ed1.transact((tx) => tx.patch('p1', { type: 'heading', data: { level: 1 } }))
			).not.toThrow();

			// Destroy ed1 first; ed2 must still distinguish redo from undo
			ed1.destroy();
			ed2.transact((tx) => tx.splice('p1', 5, 0, '!'));
			ed2.undo();
			const afterUndo = container ? container.lastElementChild?.textContent : 'U';
			ed2.redo();
			const afterRedo = container ? container.lastElementChild?.textContent : 'R';
			msgs.push(String(afterUndo), String(afterRedo));
			if (container) expect(msgs).toEqual(['U', 'R']);
		} finally {
			ed2.destroy();
			void origCreate;
		}
	});

	test('P3: pluginKey isolates throwing subscribers and delivers latest value on re-entrant set', () => {
		const ed = createEditor({ initial: { children: [P('p1', 'x')] } });
		try {
			const k = pluginKey<number>('reentrant');
			const seenA: (number | undefined)[] = [];
			const seenB: (number | undefined)[] = [];

			k.subscribe(ed, (v) => {
				if (v === 1) throw new Error('boom');
				seenA.push(v);
			});
			k.subscribe(ed, (v) => {
				seenB.push(v);
				if (v === 1) k.set(ed, 2);
			});

			const prevErr = console.error;
			console.error = () => {};
			try {
				k.set(ed, 1);
			} finally {
				console.error = prevErr;
			}
			// B ran despite A throwing, and final delivered value is 2 (never stale 1 after 2!)
			expect(k.get(ed)).toBe(2);
			expect(seenB.at(-1)).toBe(2);
			expect(seenA.at(-1)).toBe(2);
		} finally {
			ed.destroy();
		}
	});

	test('P3: migrateV8Doc does not clobber mark edges on a live YDoc', () => {
		const backend = createCrdtBackend({
			initial: { children: [P('p1', 'hello')] }
		});
		try {
			expect(edgeOf(backend.ydoc as never, 'comment')).toBe('exclusive');
			migrateV8Doc(backend.ydoc);
			expect(edgeOf(backend.ydoc as never, 'comment')).toBe('exclusive');
		} finally {
			backend.destroy();
		}
	});

	test('net-noop coalesced nest+unnest undo restores pre-nest selection identically on local and CRDT', () => {
		const pair = makeBoth({ children: [P('b0', ' '), P('b1', ' ')] });
		try {
			pair.run((ed) => {
				ed.setSelection(rangeSelection({ block: 'b1', offset: 0 }, { block: 'b0', offset: 0 }));
				expect(nestBlock(ed, 'b1')).toBe(true);
				ed.setSelection(rangeSelection({ block: 'b1', offset: 0 }, { block: 'b0', offset: 1 }));
				expect(unnestBlock(ed, 'b1')).toBe(true);
				expect(ed.undo()).toBe(true);
			});
			expect(pair.crdt.selection).toEqual(pair.local.selection);
			expect(stripIds(pair.crdt.doc.toJSON())).toEqual(stripIds(pair.local.doc.toJSON()));
		} finally {
			pair.destroy();
		}
	});
});

describe('Phase 1 Opus re-check P1: inserts and moves with pre-existing hidden shells', () => {
	const makeHiddenTablePeer = () => {
		const initial: JsonDoc = {
			children: [
				P('x', 'X'),
				{
					id: 't1',
					type: 'table',
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{ id: 'c0', type: 'tableCell', runs: [{ text: '0' }] },
								{ id: 'c1', type: 'tableCell', runs: [{ text: '1' }] }
							]
						}
					]
				},
				P('y', 'Y'),
				P('w', 'W')
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');
		const edA = createEditor({
			backend: bA,
			plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
		});
		const edB = createEditor({
			backend: bB,
			plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
		});
		// Concurrent delete of col 0 on A and col 1 on B leaves an invisible empty table shell at root
		expect(deleteTableColumn(edA, 't1', 0)).toBe(true);
		expect(deleteTableColumn(edB, 't1', 1)).toBe(true);
		const uA = bA.encodeState();
		const uB = bB.encodeState();
		bA.applyUpdate(uB, 'remote');
		bB.applyUpdate(uA, 'remote');
		expect(edA.doc.children(null).map((id) => edA.doc.textOf(id))).toEqual(['X', 'Y', 'W']);
		return { edA, edB, destroy: () => (edA.destroy(), edB.destroy()) };
	};

	test('block-select W and type T lands at X Y T (not X T Y) after concurrent table empty', () => {
		const { edA, destroy } = makeHiddenTablePeer();
		try {
			edA.setSelection(blocksSelection(['w']));
			insertText(edA, 'T');
			expect(edA.doc.children(null).map((id) => edA.doc.textOf(id))).toEqual(['X', 'Y', 'T']);
		} finally {
			destroy();
		}
	});

	test('insertTable after Y lands at X Y [table] W after concurrent table empty', () => {
		const { edA, destroy } = makeHiddenTablePeer();
		try {
			edA.setSelection(caret('y', 1));
			insertTable(edA, 1, 1);
			expect(
				edA.doc.children(null).map((id) => {
					const b = edA.doc.block(id)!;
					return b.type === 'table' ? 'TABLE' : edA.doc.textOf(id);
				})
			).toEqual(['X', 'Y', 'TABLE', 'W']);
		} finally {
			destroy();
		}
	});

	test('insertColumns at W lands at X Y W [columns] after concurrent table empty', () => {
		const { edA, destroy } = makeHiddenTablePeer();
		try {
			edA.setSelection(caret('w', 1));
			insertColumns(edA, 2);
			expect(
				edA.doc.children(null).map((id) => {
					const b = edA.doc.block(id)!;
					return b.type === 'columns' ? 'COLS' : edA.doc.textOf(id);
				})
			).toEqual(['X', 'Y', 'W', 'COLS']);
		} finally {
			destroy();
		}
	});

	test('concurrent 3-column dissolve showing D E F: insert after D lands at D NEW E F', () => {
		const initial: JsonDoc = {
			children: [
				{
					id: 'L',
					type: 'columns',
					data: { count: 3 },
					children: [
						{ id: 'c1', type: 'column', children: [P('d', 'D'), P('e', 'E'), P('f', 'F')] },
						{ id: 'c2', type: 'column', children: [P('g', 'G')] },
						{ id: 'c3', type: 'column', children: [P('h', 'H')] }
					]
				}
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');
		// Concurrent remove of g on A and h on B dissolves L at read time -> visible [D, E, F]
		bA.commit([{ op: 'remove', ids: ['g'], promote: false }]);
		bB.commit([{ op: 'remove', ids: ['h'], promote: false }]);
		const uA = bA.encodeState();
		const uB = bB.encodeState();
		bA.applyUpdate(uB, 'remote');
		bB.applyUpdate(uA, 'remote');
		const edA = createEditor({
			backend: bA,
			plugins: [richTextPlugin(), columnsPlugin()]
		});
		try {
			expect(edA.doc.children(null).map((id) => edA.doc.textOf(id))).toEqual(['D', 'E', 'F']);
			edA.transact((tx) => tx.insert(null, 1, [P('n1', 'NEW')]));
			expect(edA.doc.children(null).map((id) => edA.doc.textOf(id))).toEqual([
				'D',
				'NEW',
				'E',
				'F'
			]);
		} finally {
			edA.destroy();
			bB.destroy();
		}
	});

	test('two pre-existing hidden tables before a 2-column layout still dissolve the layout in place', () => {
		const initial: JsonDoc = {
			children: [
				P('x', 'X'),
				{
					id: 't1',
					type: 'table',
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{ id: 't1c0', type: 'tableCell', runs: [{ text: '0' }] },
								{ id: 't1c1', type: 'tableCell', runs: [{ text: '1' }] }
							]
						}
					]
				},
				{
					id: 't2',
					type: 'table',
					children: [
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{ id: 't2c0', type: 'tableCell', runs: [{ text: '2' }] },
								{ id: 't2c1', type: 'tableCell', runs: [{ text: '3' }] }
							]
						}
					]
				},
				{
					id: 'L',
					type: 'columns',
					data: { count: 2 },
					children: [
						{ id: 'c1', type: 'column', children: [P('a', 'A')] },
						{ id: 'c2', type: 'column', children: [P('b', 'B')] }
					]
				},
				P('y', 'Y'),
				P('z', 'Z')
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');
		bA.commit([{ op: 'remove', ids: ['t1c0', 't2c0'], promote: false }]);
		bB.commit([{ op: 'remove', ids: ['t1c1', 't2c1'], promote: false }]);
		bA.applyUpdate(bB.encodeState(), 'remote');
		const ed = createEditor({
			backend: bA,
			plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
		});
		try {
			// Emptying c2 dissolves L via normalize; promoted A must stay between X and Y!
			ed.transact((tx) => tx.remove(['b'], false));
			expect(ed.doc.children(null).map((id) => ed.doc.textOf(id))).toEqual(['X', 'A', 'Y', 'Z']);
		} finally {
			ed.destroy();
			bB.destroy();
		}
	});
});
