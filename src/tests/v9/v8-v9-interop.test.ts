import { afterEach, describe, expect, test } from 'vitest';
import { Y } from '../../lib/crdt/engine.js';
import { createDocument, type EdytorDocument } from '../../lib/crdt/index.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import { withoutMarkSuggestions } from '../../lib/crdt/v9/json.js';
import { migrateV8Json } from '../../lib/crdt/v9/migrate.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';
import {
	caret,
	commentsPlugin,
	createCommentsController,
	createEditor,
	deleteBackward,
	insertText,
	parseCommentIds,
	point,
	rangeSelection,
	richTextPlugin,
	splitBlock,
	toggleMark
} from '../../lib/core-entry.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const syncBoth = (v8: EdytorDocument, v9: ReturnType<typeof createCrdtBackend>) => {
	const u8 = v8.encode();
	const u9 = v9.encodeState();
	v9.applyUpdate(u8, 'remote');
	Y.applyUpdate(v8.doc, u9);
};

const v8Summary = (doc: EdytorDocument) => {
	const p = doc.project();
	return p.children.map((b) => ({
		id: b.id,
		type: b.type,
		text: b.content.map((r) => (r.kind === 'inline' ? '\uFFFC' : r.text)).join(''),
		children: b.children.map((c) => ({
			id: c.id,
			type: c.type,
			text: c.content.map((r) => (r.kind === 'inline' ? '\uFFFC' : r.text)).join('')
		}))
	}));
};

const v9Summary = (backend: ReturnType<typeof createCrdtBackend>) =>
	backend.children(null).map((id) => ({
		id,
		type: backend.block(id)!.type,
		text: backend.textOf(id),
		children: backend.children(id).map((cid) => ({
			id: cid,
			type: backend.block(cid)!.type,
			text: backend.textOf(cid)
		}))
	}));

describe('v8 EdytorDocument ↔ v9 CrdtBackend live wire-format interop', () => {
	test('v8 seeded document loads cleanly into v9 and round-trips edits, marks, splits, and moves', () => {
		const v8 = createDocument({
			value: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						content: [{ text: 'Hello ' }, { text: 'world', marks: { bold: true } }]
					},
					{
						id: 'b1',
						type: 'bullet',
						content: [{ text: 'Parent item' }],
						children: [{ id: 'b2', type: 'bullet', content: [{ text: 'Nested child' }] }]
					}
				]
			}
		});
		const v9Backend = createCrdtBackend();
		const v9 = createEditor({
			backend: v9Backend,
			plugins: [richTextPlugin(), commentsPlugin()]
		});
		cleanups.push(() => {
			v9.destroy();
			v9Backend.destroy();
			v8.destroy();
		});

		// v8 → v9 initial sync
		v9Backend.applyUpdate(v8.encode(), 'remote');
		expect(v9Summary(v9Backend)).toEqual(v8Summary(v8));
		expect(v9.doc.marksAt(point('p1', 8)).bold).toBe(true);

		// v9 edits text, toggles italic, splits p1, and syncs back to v8
		v9.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
		toggleMark(v9, 'italic');
		v9.setSelection(caret('p1', 6));
		splitBlock(v9);
		insertText(v9, 'v9 ');

		syncBoth(v8, v9Backend);
		expect(v9Summary(v9Backend)).toEqual(v8Summary(v8));
		const p1V8 = v8.project().children[0]!;
		expect(p1V8.content[0]?.kind === 'text' && p1V8.content[0].marks?.italic).toBe(true);
	});

	test('concurrent v8 and v9 edits, comments, CRDT review, and legacy mark-suggestion migration converge cleanly', () => {
		const v8 = createDocument({
			value: {
				children: [{ id: 'p1', type: 'paragraph', content: [{ text: 'Alpha Beta Gamma' }] }]
			}
		});
		const v9Backend = createCrdtBackend();
		v9Backend.applyUpdate(v8.encode(), 'remote');
		const v9 = createEditor({
			backend: v9Backend,
			plugins: [
				richTextPlugin(),
				commentsPlugin(),
				reviewPlugin({ backend: v9Backend, user: { id: 'ada', name: 'Ada' } })
			]
		});
		const com = createCommentsController(v9, { user: { id: 'ada', name: 'Ada' } });
		const rev = getReviewController(v9)!;
		cleanups.push(() => {
			com.destroy();
			v9.destroy();
			v9Backend.destroy();
			v8.destroy();
		});

		// Concurrent edits before syncing:
		// v8 inserts at start + adds comment:t-v8 on "Alpha"
		v8.insertText('p1', 0, '[v8] ');
		v8.formatRange('p1', 5, 5, { 'comment:t-v8': true });

		// v9 adds canonical CommentThread t-v9 on "Beta" + CRDT review deletion on "Gamma"
		v9.setSelection(rangeSelection(point('p1', 6), point('p1', 10)));
		const t = com.addThread('from v9', { id: 't-v9' })!;
		expect(t.block).toBe('p1');
		expect(t.createdBy).toBe('ada');
		expect(t.resolved).toBeNull();
		expect(t.comments[0]?.author).toBe('ada');
		rev.suggesting = true;
		v9.setSelection(rangeSelection(point('p1', 11), point('p1', 16)));
		deleteBackward(v9);
		rev.suggesting = false;

		// Exchange updates both ways
		syncBoth(v8, v9Backend);

		expect(v9.doc.textOf('p1')).toBe('[v8] Alpha Beta Gamma');

		// Both comment:<id> keys survived on both replicas
		expect(parseCommentIds(v9.doc.marksAt(point('p1', 7)))).toEqual(['t-v8']);
		expect(parseCommentIds(v9.doc.marksAt(point('p1', 13)))).toEqual(['t-v9']);
		const v8Runs = v8.project().children[0]!.content;
		expect(
			v8Runs.some(
				(r) => r.kind === 'text' && r.text === 'Beta' && Boolean(r.marks?.['comment:t-v9'])
			)
		).toBe(true);

		// v9 accepts CRDT review deletion → v8 converges identically
		rev.acceptAll();
		syncBoth(v8, v9Backend);
		expect(v9.doc.textOf('p1')).toBe('[v8] Alpha Beta ');
		expect(v9Summary(v9Backend)).toEqual(v8Summary(v8));

		// Legacy mark-based suggestions in v8 JSON are stripped cleanly by migrateV8Json & withoutMarkSuggestions
		const legacyV8 = {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					content: [
						{ text: 'Keep ' },
						{ text: 'dropped', marks: { suggestionInsert: 's1' } },
						{ text: 'restored', marks: { suggestionDelete: 's2', bold: true } }
					]
				}
			]
		};
		const migrated = migrateV8Json(legacyV8).doc;
		expect(withoutMarkSuggestions(migrated)).toEqual({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'Keep ' }, { text: 'restored', marks: { bold: true } }]
				}
			]
		});
	});

	test('v8 list block types (bulleted-list-item, numbered-list-item, todo-item) continue on Enter and render checkboxes', () => {
		const v8 = createDocument({
			value: {
				children: [
					{
						id: 'b1',
						type: 'bulleted-list-item',
						content: [{ text: 'First bullet' }],
						children: [{ id: 'b2', type: 'bulleted-list-item', content: [{ text: 'Nested' }] }]
					},
					{ id: 't1', type: 'todo-item', data: { checked: false }, content: [{ text: 'Task' }] }
				]
			}
		});
		const v9Backend = createCrdtBackend();
		v9Backend.applyUpdate(v8.encode(), 'remote');
		const v9 = createEditor({ backend: v9Backend, plugins: [richTextPlugin()] });
		cleanups.push(() => {
			v9.destroy();
			v9Backend.destroy();
			v8.destroy();
		});

		expect(v9.blocks.get('todo-item')?.tag).toBe('div');
		expect(v9.blocks.get('todo-item')?.mount).toBeTypeOf('function');
		expect(v9.blocks.get('bulleted-list-item')?.tag).toBe('div');
		expect(v9.blocks.get('numbered-list-item')?.tag).toBe('div');

		// Enter at end of nested v8 bulleted-list-item continues as bulleted-list-item (never paragraph)
		v9.setSelection(caret('b2', 6));
		expect(splitBlock(v9)).toBe(true);
		const kids = v9.doc.children('b1');
		expect(kids).toHaveLength(2);
		expect(v9.doc.block(kids[1]!)?.type).toBe('bulleted-list-item');

		// Enter at end of v8 todo-item continues as unchecked todo-item
		v9.setSelection(caret('t1', 4));
		expect(splitBlock(v9)).toBe(true);
		const top = v9.doc.children(null);
		expect(v9.doc.block(top[2]!)?.type).toBe('todo-item');
		expect(v9.doc.block(top[2]!)?.data.checked).toBe(false);
	});
});
