import { describe, expect, it } from 'vitest';
import { createDocument } from '$lib/crdt/index.js';

// Seam regression — a split block shares the source's backing text, so
// atoms typed at the new block's head land INSIDE the predecessor's slice
// claim window. They used to fall back to the covering claim when the block
// was deleted and re-surface in the sibling. A delete writes marks only and
// a deleted block's records keep hiding what they win; no content is tombstoned.
describe('removeBlock claim release', () => {
	const createSplitDoc = () => {
		const doc = createDocument({
			value: { children: [{ id: 'b0', type: 'paragraph', content: [{ text: 'abcde' }] }] }
		});
		doc.transact(() => doc.facade.splitBlock('b0', 3, 'b1'), doc.transaction);
		return doc;
	};

	it('does not leak head-typed atoms into the split predecessor', () => {
		const doc = createSplitDoc();
		expect(doc.facade.blockText('b0')).toBe('abc');
		expect(doc.facade.blockText('b1')).toBe('de');

		// Head-of-slice typing prepends into the shared backing text, inside
		// b0's covering claim window (b1's higher-generation record wins it
		// while b1 lives).
		doc.transact(() => doc.facade.insertText('b1', 0, 'X'), doc.transaction);
		expect(doc.facade.blockText('b1')).toBe('Xde');
		expect(doc.facade.blockText('b0')).toBe('abc');

		doc.transact(() => doc.facade.deleteBlock('b1'), doc.transaction);
		// 'X' was b1's content — it must die with the block, not fall back
		// into b0's covering claim.
		expect(doc.facade.blockText('b0')).toBe('abc');
		expect(doc.facade.childrenIds(null)).toEqual(['b0']);
		doc.destroy();
	});

	it('mid-seam inserts under a dead sibling cannot resurrect in the survivor', () => {
		const doc = createSplitDoc();

		// Several head inserts — every one lands inside b0's window.
		doc.transact(() => doc.facade.insertText('b1', 0, '!'), doc.transaction);
		doc.transact(() => doc.facade.insertText('b1', 0, 'Q'), doc.transaction);
		expect(doc.facade.blockText('b1')).toBe('Q!de');

		doc.transact(() => doc.facade.deleteBlock('b1'), doc.transaction);
		expect(doc.facade.blockText('b0')).toBe('abc');
		expect(doc.facade.childrenIds(null)).toEqual(['b0']);
		doc.destroy();
	});

	it('undo restores the block AND its atoms — one capture removes the delete marks', () => {
		const doc = createSplitDoc();
		doc.transact(() => doc.facade.insertText('b1', 0, 'X'), doc.transaction);
		doc.history.stopCapturing();

		doc.transact(() => doc.facade.deleteBlock('b1'), doc.transaction);
		expect(doc.facade.childrenIds(null)).toEqual(['b0']);
		expect(doc.facade.blockText('b0')).toBe('abc');

		doc.history.undo();
		expect(doc.facade.childrenIds(null)).toEqual(['b0', 'b1']);
		expect(doc.facade.blockText('b1')).toBe('Xde');
		expect(doc.facade.blockText('b0')).toBe('abc');
		doc.destroy();
	});
});
