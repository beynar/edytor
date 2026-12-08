import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor } from '$lib/core/editor.js';
import { rangeSelection } from '$lib/core/selection.js';
import { deleteBackward } from '$lib/commands/text.js';

describe('block-range deletion caret', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('merges the spanning delete and settles quietly with the caret at the seam', () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const editor = createEditor({
			initial: {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'foo' }] },
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'bar' }] }
				]
			}
		});

		editor.setSelection(rangeSelection({ block: 'p1', offset: 2 }, { block: 'p2', offset: 1 }));
		deleteBackward(editor);

		const roots = editor.doc.children(null);
		expect(roots.map((id) => editor.doc.textOf(id))).toEqual(['foar']);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(editor.selection).toEqual({
			kind: 'range',
			anchor: { block: roots[0], offset: 2 },
			focus: { block: roots[0], offset: 2 }
		});
		editor.destroy();
	});
});
