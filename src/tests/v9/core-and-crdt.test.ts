import { describe, expect, test } from 'vitest';
import {
	caret,
	createEditor,
	createLocalBackend,
	deleteBackward,
	deleteForward,
	duplicateBlock,
	insertAtom,
	insertText,
	nestBlock,
	rangeSelection,
	richTextPlugin,
	setBlockData,
	setBlockType,
	splitBlock,
	toggleMark,
	unnestBlock
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

describe.each(backends)('v9 core & commands (%s backend)', (_name, makeBackend) => {
	test('materializes empty document on first write, types, formats, splits, merges, and undoes', () => {
		const editor = createEditor({ backend: makeBackend(), plugins: [richTextPlugin()] });
		expect(editor.doc.children(null)).toHaveLength(0);

		insertText(editor, 'Hello world');
		const firstId = editor.doc.order()[0]!;
		expect(editor.doc.textOf(firstId)).toBe('Hello world');

		// Bold "world"
		editor.setSelection(
			rangeSelection({ block: firstId, offset: 6 }, { block: firstId, offset: 11 })
		);
		toggleMark(editor, 'bold');
		expect(editor.doc.block(firstId)!.runs).toEqual([
			{ text: 'Hello ' },
			{ text: 'world', marks: { bold: true } }
		]);

		// Split between "Hello " and "world"
		editor.setSelection(caret(firstId, 6));
		splitBlock(editor);
		expect(editor.doc.order()).toHaveLength(2);
		const [b1, b2] = editor.doc.order();
		expect(editor.doc.textOf(b1!)).toBe('Hello ');
		expect(editor.doc.textOf(b2!)).toBe('world');
		expect(editor.doc.block(b2!)!.runs).toEqual([{ text: 'world', marks: { bold: true } }]);

		// Merge back with Backspace at offset 0 of b2
		editor.setSelection(caret(b2!, 0));
		deleteBackward(editor);
		expect(editor.doc.order()).toHaveLength(1);
		expect(editor.doc.textOf(b1!)).toBe('Hello world');

		// Undo restores the split
		expect(editor.undo()).toBe(true);
		expect(editor.doc.order()).toHaveLength(2);
		editor.destroy();
	});

	test('single coordinate space handles inline atoms as length-1 characters', () => {
		const editor = createEditor({ backend: makeBackend(), plugins: [richTextPlugin()] });
		insertText(editor, 'Hi ');
		insertAtom(editor, { id: 'm1', type: 'mention', data: { label: '@alice' } });
		insertText(editor, '!');

		const id = editor.doc.order()[0]!;
		expect(editor.doc.textOf(id)).toBe('Hi \uFFFC!');
		expect(editor.doc.lengthOf(id)).toBe(5);

		// Select the atom with a normal 1-char range [3, 4] and delete it
		editor.setSelection(rangeSelection({ block: id, offset: 3 }, { block: id, offset: 4 }));
		deleteBackward(editor);
		expect(editor.doc.textOf(id)).toBe('Hi !');
		expect(editor.doc.lengthOf(id)).toBe(4);
		editor.destroy();
	});

	test('cross-block range deletion merges first & last blocks cleanly', () => {
		const editor = createEditor({
			backend: makeBackend(),
			initial: {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'First line' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'Middle line' }] },
					{ id: 'p3', type: 'paragraph', runs: [{ text: 'Last line' }] }
				]
			}
		});
		editor.setSelection(rangeSelection({ block: 'p1', offset: 5 }, { block: 'p3', offset: 4 }));
		deleteBackward(editor);

		expect(editor.doc.order()).toEqual(['p1']);
		expect(editor.doc.textOf('p1')).toBe('First line');
		editor.destroy();
	});

	test('block commands: type, data, nest, unnest, duplicate, deleteForward', () => {
		const editor = createEditor({
			backend: makeBackend(),
			initial: {
				children: [
					{ id: 'a', type: 'paragraph', runs: [{ text: 'Alpha' }] },
					{ id: 'b', type: 'paragraph', runs: [{ text: 'Beta' }] }
				]
			}
		});
		setBlockType(editor, 'a', 'heading');
		setBlockData(editor, 'a', { level: 2 });
		expect(editor.doc.block('a')?.type).toBe('heading');
		expect(editor.doc.block('a')?.data.level).toBe(2);

		expect(nestBlock(editor, 'b')).toBe(true);
		expect(editor.doc.parentOf('b')).toBe('a');
		expect(unnestBlock(editor, 'b')).toBe(true);
		expect(editor.doc.parentOf('b')).toBeNull();

		const dup = duplicateBlock(editor, 'b');
		expect(dup).toBeTruthy();
		expect(editor.doc.order()).toHaveLength(3);
		expect(editor.doc.textOf(dup!)).toBe('Beta');

		// Delete forward at end of 'b' merges duplicate into 'b'
		editor.setSelection(caret('b', 4));
		deleteForward(editor);
		expect(editor.doc.textOf('b')).toBe('BetaBeta');
		editor.destroy();
	});
});

describe('v9 CRDT 2-peer streams convergence', () => {
	test('concurrent split + remote edits converge cleanly and preserve local caret anchor', () => {
		const bA = createCrdtBackend({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }] }
		});
		const bB = createCrdtBackend();
		bB.applyUpdate(bA.encodeState(), 'remote');

		const edA = createEditor({ backend: bA });
		const edB = createEditor({ backend: bB });

		// Peer B parks caret at "world" (offset 6)
		edB.setSelection(caret('p1', 6));

		// Peer A inserts "BIG " before "world" and splits after "Hello "
		edA.setSelection(caret('p1', 0));
		insertText(edA, '>>> ');

		// Sync A -> B: B's caret anchor follows "world" to offset 10!
		bB.applyUpdate(bA.encodeState(), 'remote');
		expect(edB.doc.textOf('p1')).toBe('>>> Hello world');
		expect(edB.selection).toEqual(caret('p1', 10));

		// Concurrent edits: A splits at offset 10, B types "!" at offset 15 (end of "world")
		edA.setSelection(caret('p1', 10));
		splitBlock(edA);
		edB.setSelection(caret('p1', 15));
		insertText(edB, '!');

		// Exchange updates both ways
		const uA = bA.encodeState();
		const uB = bB.encodeState();
		bA.applyUpdate(uB, 'remote');
		bB.applyUpdate(uA, 'remote');

		// Both replicas converge to identical block order and text — ZERO lost or duplicated text!
		expect(edA.doc.order()).toEqual(edB.doc.order());
		expect(edA.doc.order().map((id) => edA.doc.textOf(id))).toEqual(['>>> Hello ', 'world!']);
		expect(edB.doc.order().map((id) => edB.doc.textOf(id))).toEqual(['>>> Hello ', 'world!']);

		edA.destroy();
		edB.destroy();
	});
});
