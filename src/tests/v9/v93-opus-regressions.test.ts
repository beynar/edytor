// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	addTableColumn,
	addTableRow,
	blocksSelection,
	caret,
	cellRect,
	createCrdtBackend,
	createEditor,
	createLocalBackend,
	createView,
	deleteBackward,
	deleteBlocks,
	deleteForward,
	deleteTableColumn,
	deleteTableRow,
	EDYTOR_FRAGMENT_MIME,
	imagePlugin,
	insertAtom,
	insertTable,
	insertText,
	moveTableColumn,
	normalizeTable,
	pasteDataTransfer,
	richTextPlugin,
	serializeSelection,
	setTableColumnWidths,
	tableColumns,
	tablePlugin,
	type BlockId,
	type DocView,
	type Editor,
	type JsonDoc,
	type ViewHandle
} from '../../lib/index.js';
import { replaceBlocksInTx } from '../../lib/commands/text.js';
import { defaultSemantics, loadDocument } from '../../lib/crdt/index.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const makeDt = (map: Record<string, string>): DataTransfer =>
	({
		files: [],
		types: Object.keys(map),
		getData: (t: string) => map[t] ?? '',
		setData: (t: string, v: string) => {
			map[t] = v;
		}
	}) as unknown as DataTransfer;

const makeEditor = (crdt: boolean, initial?: JsonDoc): Editor => {
	const base: JsonDoc = initial ?? {
		children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'before' }] }]
	};
	const ed = createEditor({
		backend: crdt ? createCrdtBackend({ initial: base }) : createLocalBackend({ initial: base }),
		plugins: [richTextPlugin(), tablePlugin(), imagePlugin()],
		atoms: { mention: { tag: 'span' } }
	});
	cleanups.push(() => ed.destroy());
	return ed;
};

const seed2x2 = (ed: Editor) => {
	ed.setSelection(caret('p0', 0));
	const tid = insertTable(ed, 2, 2)!;
	const rows = ed.doc.children(tid);
	const cells = rows.flatMap((r) => ed.doc.children(r));
	const labels = ['a1', 'b1', 'a2', 'b2'];
	cells.forEach((cid, i) => {
		ed.setSelection(caret(cid, 0));
		insertText(ed, labels[i]!);
	});
	ed.backend.stopCapturing();
	return { tid, rows, cells };
};

const roomTexts = (state: Uint8Array, tableId = 'T1'): readonly (readonly string[])[] | null => {
	const room = loadDocument(state, { actor: { id: 'room' }, semantics: defaultSemantics });
	try {
		room.sync();
		const json = room.facade.toJSON();
		const tbl = json.children.find((b) => b.id === tableId);
		if (!tbl) return null;
		return (tbl.children ?? []).map((r) =>
			(r.children ?? []).map((c) =>
				(c.content ?? []).map((x) => ('text' in x ? x.text : '\uFFFC')).join('')
			)
		);
	} finally {
		room.destroy();
	}
};

const clientTexts = (doc: DocView, tableId = 'T1'): readonly (readonly string[])[] | null => {
	if (!doc.block(tableId)) return null;
	return doc.children(tableId).map((r) => doc.children(r).map((c) => doc.textOf(c)));
};

describe('v9.3 Opus Round-1 regressions', () => {
	// ── P1-1 & P1-2: Rect cell selection never removes tableCell blocks ──────

	for (const crdt of [false, true]) {
		const tag = crdt ? 'crdt' : 'local';

		test(`P1-1 (${tag}): insertText over cellRect clears cells in place and inserts in anchor`, () => {
			const ed = makeEditor(crdt);
			const { tid, rows, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));
			expect(cellRect(ed)?.cellIds).toEqual(cells);

			expect(insertText(ed, 'hello')).toBe(true);

			// Grid & cell IDs completely preserved (zero removed tableCells, zero tc_* pads)
			expect(ed.doc.children(tid)).toEqual(rows);
			const afterCells = ed.doc.children(tid).flatMap((r) => ed.doc.children(r));
			expect(afterCells).toEqual(cells);
			expect(afterCells.some((id) => id.startsWith('tc_'))).toBe(false);
			expect(afterCells.map((id) => ed.doc.textOf(id))).toEqual(['hello', '', '', '']);
			expect(ed.selection).toEqual(caret(cells[0]!, 5));

			// 1-step undo restores all 4 original cell texts cleanly
			ed.undo();
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['a1', 'b1', 'a2', 'b2']);

			// Redo re-applies cleanly
			ed.redo();
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['hello', '', '', '']);
		});

		test(`P1-1 (${tag}): insertAtom over cellRect clears cells in place and inserts atom in anchor`, () => {
			const ed = makeEditor(crdt);
			const { tid, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));

			expect(insertAtom(ed, { type: 'mention', data: { id: 'u1', label: 'Ada' } })).toBe(true);

			const afterCells = ed.doc.children(tid).flatMap((r) => ed.doc.children(r));
			expect(afterCells).toEqual(cells);
			expect(ed.doc.block(cells[0]!)?.runs).toHaveLength(1);
			expect('atom' in ed.doc.block(cells[0]!)!.runs[0]!).toBe(true);
			expect(afterCells.slice(1).map((id) => ed.doc.textOf(id))).toEqual(['', '', '']);
			expect(ed.selection).toEqual(caret(cells[0]!, 1));

			ed.undo();
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['a1', 'b1', 'a2', 'b2']);
		});

		test(`P1-1 (${tag}): compositionstart replaceBlocksInTx over cellRect clears cells and parks caret in anchor`, () => {
			const ed = makeEditor(crdt);
			const { tid, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));

			// Exact transaction emitted by view.ts:731 on compositionstart
			ed.transact((tx) => tx.select(caret(replaceBlocksInTx(ed, tx, cells, false).block, 0)));

			const afterCells = ed.doc.children(tid).flatMap((r) => ed.doc.children(r));
			expect(afterCells).toEqual(cells);
			expect(afterCells.map((id) => ed.doc.textOf(id))).toEqual(['', '', '', '']);
			expect(ed.selection).toEqual(caret(cells[0]!, 0));

			// Composing into anchor works cleanly
			insertText(ed, '漢字');
			expect(ed.doc.textOf(cells[0]!)).toBe('漢字');
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
		});

		test(`P1-2 (${tag}): deleteBackward, deleteForward, deleteBlocks over cellRect clear in place`, () => {
			for (const act of [
				(ed: Editor) => deleteBackward(ed),
				(ed: Editor) => deleteForward(ed),
				(ed: Editor, ids: readonly BlockId[]) => deleteBlocks(ed, ids)
			]) {
				const ed = makeEditor(crdt);
				const { tid, cells } = seed2x2(ed);
				ed.setSelection(blocksSelection(cells));

				act(ed, cells);

				const afterCells = ed.doc.children(tid).flatMap((r) => ed.doc.children(r));
				expect(afterCells).toEqual(cells);
				expect(afterCells.map((id) => ed.doc.textOf(id))).toEqual(['', '', '', '']);
				expect(ed.selection).toEqual(blocksSelection(cells));

				// Second delete on already-empty rect is a no-op (no extra undo step)
				const vEmpty = ed.doc.version;
				act(ed, cells);
				expect(ed.doc.version).toBe(vEmpty);
				expect(ed.selection).toEqual(blocksSelection(cells));

				// 1-step undo restores all 4 cells
				ed.undo();
				expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['a1', 'b1', 'a2', 'b2']);
			}
		});

		test(`P1-2 (${tag}): genuine deleteTableColumn & deleteTableRow still work while cellRect is active`, () => {
			const ed = makeEditor(crdt);
			const { tid, rows, cells } = seed2x2(ed);
			// Select entire column 0 as a cellRect
			const col0 = [cells[0]!, cells[2]!];
			ed.setSelection(blocksSelection(col0));
			expect(cellRect(ed)?.cellIds).toEqual(col0);

			expect(deleteTableColumn(ed, tid, 0)).toBe(true);
			expect(tableColumns(ed.doc, tid)).toHaveLength(1);
			expect(ed.doc.children(rows[0]!)).toEqual([cells[1]!]);
			expect(ed.doc.children(rows[1]!)).toEqual([cells[3]!]);

			// Select entire row 0 as a cellRect and delete row 0
			ed.setSelection(blocksSelection([cells[1]!]));
			expect(deleteTableRow(ed, rows[0]!)).toBe(true);
			expect(ed.doc.children(tid)).toEqual([rows[1]!]);
		});
	}

	test('P1-1 & P1-2 (DOM view): keydown Backspace/Delete/Shift+Delete/Alt+Backspace, char typing, cut, and IME over cellRect', () => {
		const mount = () => {
			const host = document.createElement('div');
			document.body.appendChild(host);
			const ed = makeEditor(false);
			const view: ViewHandle = createView(ed, host);
			cleanups.push(() => {
				view.destroy();
				host.remove();
			});
			return { ed, host };
		};

		// 1. Keydown delete variants
		for (const init of [
			{ key: 'Backspace' },
			{ key: 'Delete' },
			{ key: 'Delete', shiftKey: true },
			{ key: 'Backspace', altKey: true }
		]) {
			const { ed, host } = mount();
			const { tid, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));
			host.dispatchEvent(
				new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
			);
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['', '', '', '']);
			expect(ed.selection).toEqual(blocksSelection(cells));
		}

		// 2. Keydown printable char over cellRect
		{
			const { ed, host } = mount();
			const { tid, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));
			host.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true })
			);
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['z', '', '', '']);
			expect(ed.selection).toEqual(caret(cells[0]!, 1));
		}

		// 3. Native cut event over cellRect
		{
			const { ed, host } = mount();
			const { tid, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));
			const bag: Record<string, string> = {};
			const ev = new Event('cut', { bubbles: true, cancelable: true }) as ClipboardEvent;
			Object.defineProperty(ev, 'clipboardData', { value: makeDt(bag) });
			host.dispatchEvent(ev);
			expect(bag['text/plain']).toBe('a1\tb1\na2\tb2');
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['', '', '', '']);
			expect(ed.selection).toEqual(blocksSelection(cells));
		}

		// 4. IME compositionstart + compositionend over cellRect
		{
			const { ed, host } = mount();
			const { tid, cells } = seed2x2(ed);
			ed.setSelection(blocksSelection(cells));
			host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
			expect(ed.selection).toEqual(caret(cells[0]!, 0));
			host.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }));
			expect(ed.doc.children(tid).flatMap((r) => ed.doc.children(r))).toEqual(cells);
			expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['日本', '', '', '']);
		}
	});

	// ── P1-3: Legacy numeric columns concurrent edits ────────────────────────

	const makeLegacySeed = (widths: number[]): JsonDoc => {
		const cols = widths.length;
		const names = ['A', 'B', 'C'];
		return {
			children: [
				{ id: 'p0', type: 'paragraph', runs: [{ text: 'lead' }] },
				{
					id: 'T1',
					type: 'table',
					data: { columns: widths },
					children: [1, 2].map((ri) => ({
						id: `R${ri}`,
						type: 'tableRow',
						children: Array.from({ length: cols }, (_, ci) => ({
							id: `${names[ci]}${ri}`,
							type: 'tableCell',
							runs: [{ text: `${names[ci]!.toLowerCase()}${ri}` }]
						}))
					}))
				}
			]
		};
	};

	const makePeerPair = (seed: JsonDoc, cidA: number, cidB: number) => {
		const bA = createCrdtBackend();
		const bB = createCrdtBackend();
		bA.ydoc.clientID = cidA;
		bB.ydoc.clientID = cidB;
		bA.seed(seed);
		bB.seed(seed);
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		const syncBoth = () => {
			const sA = bA.encodeState();
			const sB = bB.encodeState();
			bA.applyUpdate(sB, 'remote');
			bB.applyUpdate(sA, 'remote');
		};
		const destroy = () => {
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		};
		return { bA, bB, eA, eB, syncBoth, destroy };
	};

	test('P1-3: 2-col legacy [120, 200] deleteTableColumn(0) || setTableColumnWidths preserves column B in BOTH clientID orders', () => {
		for (const [cidA, cidB] of [
			[10, 20],
			[20, 10]
		] as const) {
			const { bA, eA, eB, syncBoth, destroy } = makePeerPair(
				makeLegacySeed([120, 200]),
				cidA,
				cidB
			);
			try {
				deleteTableColumn(eA, 'T1', 0);
				setTableColumnWidths(eB, 'T1', [200, 300]);
				syncBoth();

				// Check BEFORE any local normalize!
				const gA = clientTexts(eA.doc);
				const gB = clientTexts(eB.doc);
				const gRoom = roomTexts(bA.encodeState());
				expect(gA, `cidA=${cidA} cidB=${cidB} client A`).toEqual([['b1'], ['b2']]);
				expect(gB, `cidA=${cidA} cidB=${cidB} client B`).toEqual([['b1'], ['b2']]);
				expect(gRoom, `cidA=${cidA} cidB=${cidB} room`).toEqual([['b1'], ['b2']]);

				// And after normalize
				normalizeTable(eA, 'T1');
				syncBoth();
				expect(clientTexts(eA.doc)).toEqual([['b1'], ['b2']]);
				expect(clientTexts(eB.doc)).toEqual([['b1'], ['b2']]);
				expect(roomTexts(bA.encodeState())).toEqual([['b1'], ['b2']]);
			} finally {
				destroy();
			}
		}
	});

	test('P1-3: 3-col legacy [120, 200, 300] ALL 128 concurrent op combinations preserve every non-deleted column (client & room)', () => {
		type OpName =
			| 'addRow'
			| 'addCol0'
			| 'addColEnd'
			| 'delCol0'
			| 'delCol2'
			| 'moveCol'
			| 'setWidths'
			| 'type';

		const ops: readonly OpName[] = [
			'addRow',
			'addCol0',
			'addColEnd',
			'delCol0',
			'delCol2',
			'moveCol',
			'setWidths',
			'type'
		];

		const runOp = (ed: Editor, op: OpName, tag: string) => {
			switch (op) {
				case 'addRow':
					addTableRow(ed, 'T1');
					break;
				case 'addCol0':
					addTableColumn(ed, 'T1', 0);
					break;
				case 'addColEnd':
					addTableColumn(ed, 'T1', 3);
					break;
				case 'delCol0':
					deleteTableColumn(ed, 'T1', 0);
					break;
				case 'delCol2':
					deleteTableColumn(ed, 'T1', 2);
					break;
				case 'moveCol':
					moveTableColumn(ed, 'T1', 0, 3);
					break;
				case 'setWidths':
					setTableColumnWidths(ed, 'T1', [150, 250, 350]);
					break;
				case 'type':
					ed.setSelection(caret('B1', ed.doc.lengthOf('B1')));
					insertText(ed, tag);
					break;
			}
		};

		const failures: string[] = [];
		let total = 0;

		for (const opA of ops) {
			for (const opB of ops) {
				for (const [cidA, cidB] of [
					[10, 20],
					[20, 10]
				] as const) {
					total++;
					const { bA, eA, eB, syncBoth, destroy } = makePeerPair(
						makeLegacySeed([120, 200, 300]),
						cidA,
						cidB
					);
					try {
						runOp(eA, opA, 'X');
						runOp(eB, opB, 'Y');
						syncBoth();

						// Which initial columns were NOT deleted by either peer?
						const expectedTexts: string[] = [];
						if (opA !== 'delCol0' && opB !== 'delCol0') expectedTexts.push('a1', 'a2');
						expectedTexts.push('b1', 'b2'); // col 1 (B) is never deleted!
						if (opA !== 'delCol2' && opB !== 'delCol2') expectedTexts.push('c1', 'c2');

						const checkState = (phase: string) => {
							const gA = clientTexts(eA.doc);
							const gB = clientTexts(eB.doc);
							const gRoom = roomTexts(bA.encodeState());
							const label = `${opA} || ${opB} (${cidA},${cidB}) [${phase}]`;
							if (!gA || !gB || !gRoom) {
								failures.push(`${label}: table vanished`);
								return;
							}
							if (JSON.stringify(gA) !== JSON.stringify(gB)) {
								failures.push(
									`${label}: peers diverged ${JSON.stringify(gA)} vs ${JSON.stringify(gB)}`
								);
							}
							if (JSON.stringify(gA) !== JSON.stringify(gRoom)) {
								failures.push(
									`${label}: room mismatch ${JSON.stringify(gA)} vs ${JSON.stringify(gRoom)}`
								);
							}
							const flatA = gA.flat();
							const flatRoom = gRoom.flat();
							for (const tok of expectedTexts) {
								if (!flatA.some((s) => s.includes(tok)))
									failures.push(`${label}: client lost ${tok} in ${JSON.stringify(gA)}`);
								if (!flatRoom.some((s) => s.includes(tok)))
									failures.push(`${label}: room lost ${tok} in ${JSON.stringify(gRoom)}`);
							}
						};

						checkState('pre-norm');
						normalizeTable(eA, 'T1');
						syncBoth();
						checkState('post-norm');
					} finally {
						destroy();
					}
				}
			}
		}

		expect(total).toBe(128);
		expect(failures).toEqual([]);
	});

	// ── P2-2: Pasting void/complex block onto cellRect ───────────────────────

	for (const crdt of [false, true]) {
		test(`P2-2 (${crdt ? 'crdt' : 'local'}): pasting divider or image onto cellRect preserves cells and inserts after table`, () => {
			for (const spec of [
				{ type: 'divider' },
				{ type: 'image', data: { src: 'https://example.com/pic.png' } }
			]) {
				const ed = makeEditor(crdt);
				const { tid, cells } = seed2x2(ed);
				ed.setSelection(blocksSelection(cells));

				const ok = pasteDataTransfer(
					ed,
					makeDt({ [EDYTOR_FRAGMENT_MIME]: JSON.stringify([spec]) })
				);
				expect(ok).toBe(true);

				// All 4 cells keep their original text untouched!
				expect(cells.map((id) => ed.doc.textOf(id))).toEqual(['a1', 'b1', 'a2', 'b2']);
				// Void block inserted right after the table!
				const roots = ed.doc.children(null);
				const tblIdx = roots.indexOf(tid);
				expect(tblIdx).toBeGreaterThanOrEqual(0);
				const afterId = roots[tblIdx + 1];
				expect(afterId).toBeDefined();
				expect(ed.doc.block(afterId!)?.type).toBe(spec.type);
			}
		});
	}

	// ── P2-3 & P3-2: Fresh atom IDs & sanitized links on table paste ─────────

	test('P2-3 & P3-2: table paste mints fresh atom IDs and strips unsafe javascript: links', () => {
		const ed = makeEditor(false);
		const { tid, cells } = seed2x2(ed);

		// Put a mention atom with known ID in cell[0]
		ed.setSelection(caret(cells[0]!, ed.doc.lengthOf(cells[0]!)));
		insertAtom(ed, { id: 'a_orig_1', type: 'mention', data: { id: 'u1', label: 'Ada' } });
		const origAtom = ed.doc.block(cells[0]!)!.runs.find((r) => 'atom' in r);
		expect(origAtom && 'atom' in origAtom ? origAtom.id : null).toBe('a_orig_1');

		// Copy 1x1 cell rect and paste into cell[3]
		ed.setSelection(blocksSelection([cells[0]!]));
		const ser = serializeSelection(ed)!;
		expect(ser.fragment).toBeTruthy();

		ed.setSelection(blocksSelection([cells[3]!]));
		pasteDataTransfer(
			ed,
			makeDt({
				'text/plain': ser.plain,
				'text/html': ser.html,
				[EDYTOR_FRAGMENT_MIME]: ser.fragment!
			})
		);

		const pastedAtom = ed.doc.block(cells[3]!)!.runs.find((r) => 'atom' in r);
		expect(pastedAtom && 'atom' in pastedAtom).toBe(true);
		expect(pastedAtom && 'atom' in pastedAtom ? pastedAtom.id : null).not.toBe('a_orig_1');
		// Source atom ID unchanged
		const srcAtom = ed.doc.block(cells[0]!)!.runs.find((r) => 'atom' in r);
		expect(srcAtom && 'atom' in srcAtom ? srcAtom.id : null).toBe('a_orig_1');

		// Crafted table fragment with unsafe javascript: link & safe https: link
		const evilTable = [
			{
				type: 'table',
				children: [
					{
						type: 'tableRow',
						children: [
							{
								type: 'tableCell',
								runs: [
									{ text: 'xss', marks: { link: 'javascript:alert(1)', bold: true } },
									{ text: 'ok', marks: { link: 'https://example.com' } }
								]
							}
						]
					}
				]
			}
		];
		ed.setSelection(caret(cells[1]!, 0));
		pasteDataTransfer(ed, makeDt({ [EDYTOR_FRAGMENT_MIME]: JSON.stringify(evilTable) }));
		const runs1 = ed.doc.block(cells[1]!)!.runs;
		expect(runs1.some((r) => !('atom' in r) && r.marks?.link === 'javascript:alert(1)')).toBe(
			false
		);
		expect(runs1.some((r) => !('atom' in r) && r.marks?.bold === true)).toBe(true);
		expect(runs1.some((r) => !('atom' in r) && r.marks?.link === 'https://example.com')).toBe(true);

		// Crafted non-table fragment pasted onto cellRect: fresh atom ID + stripped javascript: link
		const evilRectFrag = [
			{
				type: 'paragraph',
				runs: [
					{ atom: true, id: 'a_dup_rect', type: 'mention', data: { id: 'u2' } },
					{ text: 'bad', marks: { link: 'javascript:evil()' } }
				]
			}
		];
		ed.setSelection(blocksSelection([cells[2]!, cells[3]!]));
		pasteDataTransfer(ed, makeDt({ [EDYTOR_FRAGMENT_MIME]: JSON.stringify(evilRectFrag) }));
		const runs2 = ed.doc.block(cells[2]!)!.runs;
		const rectAtom = runs2.find((r) => 'atom' in r);
		expect(rectAtom && 'atom' in rectAtom ? rectAtom.id : null).not.toBe('a_dup_rect');
		expect(runs2.some((r) => !('atom' in r) && r.marks?.link === 'javascript:evil()')).toBe(false);
		expect(ed.doc.children(tid)).toHaveLength(2);
	});

	// ── P3-1: True O(1) normalize on keystrokes in large tables ──────────────

	test('P3-1: keystrokes inside a 400x10 table do NOT scan all 400 rows (O(1) normalize)', () => {
		const ed = makeEditor(false);
		ed.setSelection(caret('p0', 0));
		const tid = insertTable(ed, 400, 10)!;
		const targetCell = ed.doc.children(ed.doc.children(tid)[200]!)[5]!;
		ed.setSelection(caret(targetCell, 0));

		// Warm up 1 keystroke in case clean cache populates on first edit
		insertText(ed, 'w');

		const spy = vi.spyOn(ed.doc, 'children');
		const t0 = performance.now();
		for (let i = 0; i < 20; i++) {
			insertText(ed, 'a');
		}
		const elapsedMs = performance.now() - t0;
		const callsForRows = spy.mock.calls.filter(([arg]) => arg === tid).length;
		spy.mockRestore();

		// Must NOT scan all 400 rows per keystroke!
		expect(callsForRows).toBe(0);
		expect(elapsedMs / 20).toBeLessThan(0.5);
	});

	test('P3-1: clean table cache invalidates on remote ragged edit so next local keystroke normalizes', () => {
		const seed: JsonDoc = {
			children: [
				{ id: 'p0', type: 'paragraph', runs: [] },
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'A1', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'a' }] },
								{ id: 'B1', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'b' }] }
							]
						}
					]
				}
			]
		};
		const { eA, eB, syncBoth, destroy } = makePeerPair(seed, 10, 20);
		try {
			// Populate clean cache on Peer A
			eA.setSelection(caret('A1', 1));
			insertText(eA, '1');
			insertText(eA, '2');

			// Peer B adds a row concurrently while Peer A adds a column
			addTableRow(eB, 'T1');
			addTableColumn(eA, 'T1');
			syncBoth();

			// Next local keystroke on Peer A must normalize the ragged row!
			eA.setSelection(caret('A1', eA.doc.lengthOf('A1')));
			insertText(eA, '3');
			const rows = eA.doc.children('T1');
			expect(rows).toHaveLength(2);
			expect(eA.doc.children(rows[0]!)).toHaveLength(3);
			expect(eA.doc.children(rows[1]!)).toHaveLength(3);
		} finally {
			destroy();
		}
	});
});
