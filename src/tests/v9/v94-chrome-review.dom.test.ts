// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { createCrdtBackend, createMemoryCommentsClient } from '../../lib/collab-entry.js';
import {
	caret,
	commentsPlugin,
	createCommentsController,
	deleteBackward,
	insertText,
	point,
	rangeSelection,
	richTextPlugin,
	toggleMark,
	type Editor,
	type Plugin
} from '../../lib/core-entry.js';
import { getReviewController, reviewPlugin } from '../../lib/review/index.js';
import Edytor from '../../lib/svelte/Edytor.svelte';
import EdytorChrome from '../../../registry/edytor/chrome/EdytorChrome.svelte';

const flush = async () => {
	flushSync();
	await tick();
	flushSync();
};

describe('v9.4 EdytorChrome + CRDT reviewPlugin + comments access (DOM)', () => {
	test('renders .v9-review-{insert,delete,format} decorations and SuggestionBar Accept/Reject settles them in DOM', async () => {
		const container = document.createElement('div');
		document.body.appendChild(container);

		const backend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
			}
		});

		let editor!: Editor;
		const captureEditor: Plugin = (ed) => {
			editor = ed;
			return {};
		};

		const editorApp = mount(Edytor, {
			target: container,
			props: {
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({
						backend,
						user: { id: 'ada', name: 'Ada', color: '#2563eb' },
						mode: 'suggest'
					}),
					commentsPlugin(),
					captureEditor
				]
			}
		});
		await flush();

		const host = container.querySelector('[data-edytor]') as HTMLElement;
		expect(host).toBeTruthy();
		const review = getReviewController(editor)!;
		expect(review).toBeTruthy();

		const commentsCtrl = createCommentsController(editor, {
			client: createMemoryCommentsClient({ user: 'ada' }),
			me: { id: 'ada', name: 'Ada', color: '#2563eb' }
		});

		const chromeApp = mount(EdytorChrome, {
			target: container,
			props: {
				editor,
				host,
				suggestions: review,
				comments: commentsCtrl
			}
		});
		await flush();

		// 1. Create three distinct CRDT suggestions: insert, delete, and format
		review.newSuggestion({ label: 'add-very' });
		editor.setSelection(caret('p1', 4));
		expect(insertText(editor, 'very ')).toBe(true);
		backend.stopCapturing();

		review.newSuggestion({ label: 'drop-brown' });
		editor.setSelection(rangeSelection(point('p1', 15), point('p1', 21)));
		expect(deleteBackward(editor)).toBe(true);
		backend.stopCapturing();

		review.newSuggestion({ label: 'bold-the' });
		editor.setSelection(rangeSelection(point('p1', 0), point('p1', 3)));
		expect(toggleMark(editor, 'bold')).toBe(true);
		await flush();

		// Verify all 3 pull decorations render in the editor DOM
		const insDeco = host.querySelector('.v9-review-insert');
		const delDeco = host.querySelector('.v9-review-delete');
		const fmtDeco = host.querySelector('.v9-review-format');
		expect(insDeco?.textContent).toBe('very ');
		expect(delDeco?.textContent).toBe('brown ');
		expect(fmtDeco?.textContent).toBe('The');

		// Verify SuggestionBar renders all 3 pending CRDT review items
		const bars = () => [...container.querySelectorAll<HTMLElement>('[data-suggestion-bar]')];
		expect(bars()).toHaveLength(3);
		expect(
			bars().every((bar) =>
				(bar.querySelector('[data-edytor-suggestion-label]')?.textContent ?? '').includes('Ada')
			)
		).toBe(true);

		// Note item order in review.list() (sorted by block, then offset: format(0), insert(4), delete(15))
		const orderedKinds = review.list().map((item) => item.kind);
		expect(orderedKinds).toEqual(['format', 'insert', 'delete']);

		// 2. Click Accept on the format suggestion (index 0) -> applies bold mark & clears .v9-review-format
		bars()[0]!.querySelector<HTMLButtonElement>('[data-edytor-suggestion-accept]')!.click();
		await flush();
		expect(host.querySelector('.v9-review-format')).toBeNull();
		const boldEl = host.querySelector('strong[data-edytor-mark="bold"]');
		expect(boldEl?.textContent).toBe('The');
		expect(bars()).toHaveLength(2);

		// 3. Click Accept on the insertion suggestion (now index 0) -> keeps 'very ' & clears .v9-review-insert
		bars()[0]!.querySelector<HTMLButtonElement>('[data-edytor-suggestion-accept]')!.click();
		await flush();
		expect(host.querySelector('.v9-review-insert')).toBeNull();
		expect(editor.doc.textOf('p1')).toBe('The very quick brown fox');
		expect(bars()).toHaveLength(1);

		// 4. Click Reject on the deletion suggestion (now index 0) -> restores 'brown ' & clears .v9-review-delete
		bars()[0]!.querySelector<HTMLButtonElement>('[data-edytor-suggestion-reject]')!.click();
		await flush();
		expect(host.querySelector('.v9-review-delete')).toBeNull();
		expect(bars()).toHaveLength(0);
		expect(review.list()).toHaveLength(0);
		expect(editor.doc.textOf('p1')).toBe('The very quick brown fox');
		expect(host.querySelector('[data-edytor-block="p1"]')?.textContent).toBe(
			'The very quick brown fox'
		);

		void unmount(chromeApp);
		commentsCtrl.destroy();
		void unmount(editorApp);
		backend.destroy();
		container.remove();
	});

	test('allows commenting under setAccess("comment") + editor.readonly = true and disables it under setAccess("read")', async () => {
		const container = document.createElement('div');
		document.body.appendChild(container);

		const backend = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared review document' }] }]
			}
		});

		let editor!: Editor;
		const captureEditor: Plugin = (ed) => {
			editor = ed;
			return {};
		};

		const editorApp = mount(Edytor, {
			target: container,
			props: {
				backend,
				plugins: [
					richTextPlugin(),
					reviewPlugin({
						backend,
						user: { id: 'cal', name: 'Cal', color: '#16a34a' },
						mode: 'edit'
					}),
					commentsPlugin(),
					captureEditor
				]
			}
		});
		await flush();

		const host = container.querySelector('[data-edytor]') as HTMLElement;
		const review = getReviewController(editor)!;
		const commentsCtrl = createCommentsController(editor, {
			client: createMemoryCommentsClient({ user: 'cal' }),
			me: { id: 'cal', name: 'Cal', color: '#16a34a' }
		});

		const chromeApp = mount(EdytorChrome, {
			target: container,
			props: {
				editor,
				host,
				suggestions: review,
				comments: commentsCtrl
			}
		});
		await flush();

		// 1. Comment-only access with editor.readonly = true -> commenting stays enabled!
		editor.readonly = true;
		commentsCtrl.setAccess('comment');
		await flush();

		expect(editor.readonly).toBe(true);
		expect(commentsCtrl.canComment).toBe(true);

		editor.setSelection(rangeSelection(point('p1', 7), point('p1', 13)));
		const created = commentsCtrl.addThread('Check this word', { id: 't_comment_mode' });
		expect(created).toBeTruthy();
		expect(created?.quote).toBe('review');
		await flush();

		// EdytorChrome renders the active CommentCard with interactive controls (readonly = !canComment = false)
		const card = container.querySelector('[data-edytor-comment-card]');
		expect(card).toBeTruthy();
		expect(card?.querySelector('[data-edytor-comment-resolve]')).toBeTruthy();
		expect(card?.querySelector('[data-edytor-comment-delete]')).toBeTruthy();
		expect(card?.querySelector('[data-edytor-comment-reply]')).toBeTruthy();

		// Reply also succeeds in comment-only + readonly mode
		expect(commentsCtrl.reply('t_comment_mode', 'Follow-up note')).toBeTruthy();
		await flush();
		expect(card?.querySelectorAll('[data-edytor-comment]')).toHaveLength(2);

		// 2. Downgrade to 'read' -> comment creation & card actions are disabled!
		commentsCtrl.setAccess('read');
		await flush();

		expect(commentsCtrl.canComment).toBe(false);
		editor.setSelection(rangeSelection(point('p1', 0), point('p1', 6)));
		expect(commentsCtrl.addThread('Should be blocked')).toBeNull();
		expect(commentsCtrl.reply('t_comment_mode', 'Blocked reply')).toBeNull();
		expect(commentsCtrl.resolve('t_comment_mode', true)).toBe(false);

		const readCard = container.querySelector('[data-edytor-comment-card]');
		expect(readCard).toBeTruthy();
		expect(readCard?.querySelector('[data-edytor-comment-resolve]')).toBeNull();
		expect(readCard?.querySelector('[data-edytor-comment-delete]')).toBeNull();
		expect(readCard?.querySelector('[data-edytor-comment-reply]')).toBeNull();

		// Even if editor becomes editable, access: 'read' keeps toolbar Comment button hidden
		editor.readonly = false;
		editor.setSelection(rangeSelection(point('p1', 0), point('p1', 6)));
		await flush();
		expect(container.querySelector('[data-testid="selection-toolbar"]')).toBeTruthy();
		expect(container.querySelector('[data-testid="toolbar-comment"]')).toBeNull();

		// Restoring 'write' re-enables toolbar Comment button & draft composer
		commentsCtrl.setAccess('write');
		await flush();
		const commentBtn = container.querySelector<HTMLButtonElement>(
			'[data-testid="toolbar-comment"]'
		);
		expect(commentBtn).toBeTruthy();
		commentBtn!.click();
		await flush();
		expect(container.querySelector('[data-edytor-comment-new]')).toBeTruthy();

		void unmount(chromeApp);
		commentsCtrl.destroy();
		void unmount(editorApp);
		backend.destroy();
		container.remove();
	});
});
