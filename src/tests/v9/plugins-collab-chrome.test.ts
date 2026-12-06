import { describe, expect, test, vi } from 'vitest';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	caret,
	createEditor,
	createLocalBackend,
	createView,
	deleteBackward,
	deleteForward,
	insertText,
	point,
	rangeSelection,
	richTextPlugin
} from '../../lib/core-entry.js';
import { createBlockMenuController, createToolbarController } from '../../lib/plugins/chrome.js';
import {
	COMMENT_MARK,
	commentsPlugin,
	createCommentsController,
	parseCommentIds
} from '../../lib/plugins/comments.js';
import {
	createSuggestionsController,
	SUGGESTION_DELETE_MARK,
	SUGGESTION_INSERT_MARK,
	suggestionsPlugin
} from '../../lib/plugins/suggestions.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

const keyEv = (key: string) =>
	new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });

describe.each(backends)(
	'v9 comments, suggestions & APG chrome (%s backend)',
	(_name, makeBackend) => {
		describe('commentsPlugin + createCommentsController', () => {
			test('addThread, reply, resolve, selectThread, overlapping threads, and removeThread', () => {
				const events: string[] = [];
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin(), commentsPlugin()],
					initial: {
						children: [
							{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello collaborative world' }] },
							{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second paragraph here' }] }
						]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);

				const comments = createCommentsController(editor, {
					user: { id: 'u1', name: 'Ada', color: '#2563eb' },
					onCreate: (t) => events.push(`create:${t.id}`),
					onReply: (t, m) => events.push(`reply:${t.id}:${m.body}`),
					onResolve: (t, r) => events.push(`resolve:${t.id}:${r}`),
					onDelete: (id) => events.push(`delete:${id}`)
				});

				const states: number[] = [];
				comments.subscribe((s) => states.push(s.threads.length));

				// Collapsed selection cannot start a comment thread
				editor.setSelection(caret('p1', 3));
				expect(comments.addThread('Should fail')).toBeNull();

				// Wrap "collaborative" in a comment thread
				editor.setSelection(rangeSelection(point('p1', 6), point('p1', 19)));
				const t1 = comments.addThread('Great phrasing!', { id: 't1' })!;
				expect(t1).toBeTruthy();
				expect(t1.id).toBe('t1');
				expect(t1.blockId).toBe('p1');
				expect(t1.quote).toBe('collaborative');
				expect(t1.author.name).toBe('Ada');
				expect(t1.resolved).toBe(false);
				expect(t1.comments).toHaveLength(1);
				expect(t1.comments[0]!.body).toBe('Great phrasing!');
				expect(comments.activeThreadId).toBe('t1');
				expect(comments.threads()).toHaveLength(1);

				// DOM renders <mark class="v9-comment" data-comment-id="t1">
				const markEl = host.querySelector('mark.v9-comment');
				expect(markEl).toBeTruthy();
				expect(markEl?.getAttribute('data-comment-id')).toBe('t1');
				expect(markEl?.textContent).toBe('collaborative');

				// Add overlapping second thread across "collaborative world" + "Second"
				editor.setSelection(rangeSelection(point('p1', 12), point('p2', 6)));
				const t2 = comments.addThread('Spanning blocks', { id: 't2' })!;
				expect(t2.quote).toBe('orative world\nSecond');
				expect(comments.threads()).toHaveLength(2);

				// Overlapping run carries both per-thread CRDT comment marks (`comment:<id>`)
				const overlapMarks = editor.doc.marksAt(point('p1', 15));
				expect(parseCommentIds(overlapMarks)).toEqual(['t1', 't2']);

				// Reply & resolve
				const replyMsg = comments.reply('t1', 'Agreed!', { id: 'u2', name: 'Linus' })!;
				expect(replyMsg.body).toBe('Agreed!');
				expect(comments.getThread('t1')?.comments).toHaveLength(2);

				expect(comments.resolve('t1', true)).toBe(true);
				expect(comments.getThread('t1')?.resolved).toBe(true);
				expect(comments.resolve('t1', false)).toBe(true);
				expect(comments.getThread('t1')?.resolved).toBe(false);

				// Select thread
				comments.selectThread('t1');
				expect(comments.activeThreadId).toBe('t1');
				comments.selectThread(null);
				expect(comments.activeThreadId).toBeNull();

				// Removing t1 strips t1 everywhere while preserving t2 on the overlap!
				comments.selectThread('t1');
				expect(comments.removeThread('t1')).toBe(true);
				expect(comments.activeThreadId).toBeNull();
				expect(comments.threads().map((t) => t.id)).toEqual(['t2']);
				expect(parseCommentIds(editor.doc.marksAt(point('p1', 8)))).toEqual([]);
				expect(parseCommentIds(editor.doc.marksAt(point('p1', 15)))).toEqual(['t2']);

				// Removing t2 clears all remaining comment marks across both blocks
				expect(comments.removeThread('t2')).toBe(true);
				expect(comments.threads()).toHaveLength(0);
				expect(host.querySelectorAll('mark.v9-comment')).toHaveLength(0);
				expect(editor.doc.block('p1')?.runs).toEqual([{ text: 'Hello collaborative world' }]);
				expect(editor.doc.block('p2')?.runs).toEqual([{ text: 'Second paragraph here' }]);

				expect(events).toEqual([
					'create:t1',
					'create:t2',
					'reply:t1:Agreed!',
					'resolve:t1:true',
					'resolve:t1:false',
					'delete:t1',
					'delete:t2'
				]);
				expect(states.at(-1)).toBe(0);

				comments.destroy();
				view.destroy();
				host.remove();
				editor.destroy();
			});
		});

		describe('suggestionsPlugin + createSuggestionsController', () => {
			test('local AI streaming suggestions: add, update, append, accept, reject, acceptAll, rejectAll', () => {
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin(), suggestionsPlugin()],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }]
					}
				});

				const ctrl = createSuggestionsController(editor);
				const counts: number[] = [];
				ctrl.subscribe((s) => counts.push(s.items.length));

				// Streaming AI completion stays ephemeral (does not mutate document yet)
				const s1 = ctrl.add(point('p1', 11), ' from', { streaming: true });
				expect(editor.doc.textOf('p1')).toBe('Hello world');
				expect(ctrl.list()).toHaveLength(1);
				expect(ctrl.get(s1.id)?.content).toBe(' from');

				expect(ctrl.append(s1.id, ' AI')).toBe(true);
				expect(ctrl.get(s1.id)?.content).toBe(' from AI');

				expect(ctrl.update(s1.id, ' from Edytor AI!')).toBe(true);
				expect(ctrl.get(s1.id)?.content).toBe(' from Edytor AI!');
				expect(editor.doc.textOf('p1')).toBe('Hello world');

				// Accept commits the streamed text into the document
				expect(ctrl.accept(s1.id)).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hello world from Edytor AI!');
				expect(ctrl.list()).toHaveLength(0);

				// Add + reject leaves document untouched
				const s2 = ctrl.add(point('p1', 0), 'Draft: ');
				expect(ctrl.reject(s2.id)).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hello world from Edytor AI!');
				expect(ctrl.list()).toHaveLength(0);

				// Multiple local suggestions with replaceLength -> acceptAll applies in reverse order cleanly
				ctrl.add(point('p1', 0), 'Hi', { replaceLength: 5 });
				ctrl.add(point('p1', 26), '!!', { replaceLength: 1 });
				expect(ctrl.list()).toHaveLength(2);
				expect(ctrl.acceptAll()).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hi world from Edytor AI!!');
				expect(ctrl.list()).toHaveLength(0);

				// rejectAll clears remaining local suggestions
				ctrl.add(point('p1', 0), 'A');
				ctrl.add(point('p1', 2), 'B');
				expect(ctrl.rejectAll()).toBe(true);
				expect(ctrl.list()).toHaveLength(0);
				expect(editor.doc.textOf('p1')).toBe('Hi world from Edytor AI!!');
				expect(counts.length).toBeGreaterThan(0);

				ctrl.destroy();
				editor.destroy();
			});

			test('suggesting mode intercepts inserts, deletes, and replacements non-destructively with accept/reject', () => {
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin(), suggestionsPlugin()],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello old world' }] }]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);
				const ctrl = createSuggestionsController(editor);

				ctrl.suggesting = true;
				expect(ctrl.suggesting).toBe(true);

				// 1. Insertion is tagged with suggestionInsert (<ins>)
				editor.setSelection(caret('p1', 15));
				insertText(editor, '!');
				const insItems = ctrl.list();
				expect(insItems).toHaveLength(1);
				expect(insItems[0]!.kind).toBe('insert');
				expect(insItems[0]!.content).toBe('!');
				expect(host.querySelector('ins.v9-suggestion-insert')?.textContent).toBe('!');

				// 2. Non-destructive deletion marks text with suggestionDelete (<del>)
				editor.setSelection(rangeSelection(point('p1', 6), point('p1', 10))); // "old "
				deleteBackward(editor);
				expect(editor.doc.textOf('p1')).toBe('Hello old world!');
				const delEl = host.querySelector('del.v9-suggestion-delete');
				expect(delEl?.textContent).toBe('old ');

				const two = ctrl.list();
				expect(two).toHaveLength(2);
				const insSug = two.find((s) => s.kind === 'insert')!;
				const delSug = two.find((s) => s.kind === 'delete')!;
				expect(delSug.deletedText).toBe('old ');

				// Accept insertion -> strips mark, keeps '!'
				expect(ctrl.accept(insSug.id)).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hello old world!');
				expect(host.querySelector('ins.v9-suggestion-insert')).toBeNull();

				// Accept deletion -> removes 'old '
				expect(ctrl.accept(delSug.id)).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hello world!');
				expect(host.querySelector('del.v9-suggestion-delete')).toBeNull();
				expect(ctrl.list()).toHaveLength(0);

				// 3. Replacement (select "world" and type "earth") shares one suggestion ID
				editor.setSelection(rangeSelection(point('p1', 6), point('p1', 11)));
				insertText(editor, 'earth');
				expect(editor.doc.textOf('p1')).toBe('Hello worldearth!');
				const repList = ctrl.list();
				expect(repList).toHaveLength(1);
				expect(repList[0]!.kind).toBe('replace');
				expect(repList[0]!.deletedText).toBe('world');
				expect(repList[0]!.content).toBe('earth');

				// Rejecting replacement deletes "earth" and restores "world" cleanly
				expect(ctrl.reject(repList[0]!.id)).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hello world!');
				expect(editor.doc.block('p1')?.runs).toEqual([{ text: 'Hello world!' }]);
				expect(ctrl.list()).toHaveLength(0);

				// 4. Delete forward marks non-destructively and advances caret past struck char
				editor.setSelection(caret('p1', 5));
				deleteForward(editor);
				expect(editor.doc.textOf('p1')).toBe('Hello world!');
				expect(editor.selection).toEqual(caret('p1', 6));
				expect(ctrl.rejectAll()).toBe(true);
				expect(editor.doc.block('p1')?.runs).toEqual([{ text: 'Hello world!' }]);

				// 5. Backspacing own unaccepted insertion deletes it cleanly instead of double-marking
				editor.setSelection(caret('p1', 12));
				insertText(editor, 'xy');
				deleteBackward(editor);
				expect(editor.doc.textOf('p1')).toBe('Hello world!x');
				expect(ctrl.list()).toHaveLength(1);
				expect(ctrl.list()[0]!.content).toBe('x');
				expect(ctrl.list()[0]!.deletedText).toBeUndefined();

				// 6. Turning off suggesting resumes clean normal editing without inheriting suggestion marks
				ctrl.suggesting = false;
				insertText(editor, 'Z');
				expect(editor.doc.textOf('p1')).toBe('Hello world!xZ');
				expect(editor.doc.marksAt(point('p1', 14))[SUGGESTION_INSERT_MARK]).toBeUndefined();
				expect(ctrl.rejectAll()).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Hello world!Z');

				ctrl.destroy();
				view.destroy();
				host.remove();
				editor.destroy();
			});
		});

		describe('upgraded createToolbarController (RTL + blur anchor cache)', () => {
			test('mirrors ArrowLeft/ArrowRight in RTL, handles Home/End/Escape, and moves DOM focus', () => {
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin()],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }]
					}
				});

				const onEscape = vi.fn();
				const toolbar = createToolbarController(editor, { itemCount: 4, onEscape });

				editor.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
				expect(toolbar.visible).toBe(true);
				expect(toolbar.activeIndex).toBe(0);

				// LTR: ArrowRight advances (+1), ArrowLeft goes back (-1) with wrap
				expect(toolbar.handleKeyDown(keyEv('ArrowRight'), 'ltr')).toBe(true);
				expect(toolbar.activeIndex).toBe(1);
				expect(toolbar.handleKeyDown(keyEv('End'), 'ltr')).toBe(true);
				expect(toolbar.activeIndex).toBe(3);
				expect(toolbar.handleKeyDown(keyEv('ArrowRight'), 'ltr')).toBe(true);
				expect(toolbar.activeIndex).toBe(0);
				expect(toolbar.handleKeyDown(keyEv('ArrowLeft'), 'ltr')).toBe(true);
				expect(toolbar.activeIndex).toBe(3);
				expect(toolbar.handleKeyDown(keyEv('Home'), 'ltr')).toBe(true);
				expect(toolbar.activeIndex).toBe(0);

				// RTL: ArrowLeft advances (+1), ArrowRight goes back (-1)!
				expect(toolbar.handleKeyDown(keyEv('ArrowLeft'), 'rtl')).toBe(true);
				expect(toolbar.activeIndex).toBe(1);
				expect(toolbar.handleKeyDown(keyEv('ArrowLeft'), 'rtl')).toBe(true);
				expect(toolbar.activeIndex).toBe(2);
				expect(toolbar.handleKeyDown(keyEv('ArrowRight'), 'rtl')).toBe(true);
				expect(toolbar.activeIndex).toBe(1);
				expect(toolbar.handleKeyDown(keyEv('ArrowRight'), 'rtl')).toBe(true);
				expect(toolbar.activeIndex).toBe(0);
				expect(toolbar.handleKeyDown(keyEv('ArrowRight'), 'rtl')).toBe(true);
				expect(toolbar.activeIndex).toBe(3);

				// Escape hides toolbar and invokes onEscape; changing selection shows it again
				expect(toolbar.handleKeyDown(keyEv('Escape'), 'rtl')).toBe(true);
				expect(toolbar.visible).toBe(false);
				expect(onEscape).toHaveBeenCalledTimes(1);

				editor.setSelection(rangeSelection(point('p1', 6), point('p1', 11)));
				expect(toolbar.visible).toBe(true);

				// DOM roving focus on [role="toolbar"] buttons
				const bar = document.createElement('div');
				bar.setAttribute('role', 'toolbar');
				const btns = ['Bold', 'Italic', 'Code'].map((label) => {
					const b = document.createElement('button');
					b.textContent = label;
					bar.appendChild(b);
					return b;
				});
				document.body.appendChild(bar);
				const domToolbar = createToolbarController(editor);
				btns[0]!.focus();
				const ev = keyEv('ArrowLeft');
				Object.defineProperty(ev, 'currentTarget', { value: bar });
				Object.defineProperty(ev, 'target', { value: btns[0] });
				expect(domToolbar.handleKeyDown(ev, 'rtl')).toBe(true);
				expect(domToolbar.activeIndex).toBe(1);
				expect(document.activeElement).toBe(btns[1]);

				domToolbar.destroy();
				bar.remove();
				toolbar.destroy();
				editor.destroy();
			});

			test('anchorRect caches last valid non-empty rect across blur and clears on collapse', () => {
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin()],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);
				const toolbar = createToolbarController(editor);

				// Select "world" so both editor & DOM selection span it
				editor.setSelection(rangeSelection(point('p1', 6), point('p1', 11)));

				const domSel = document.getSelection()!;
				expect(domSel.rangeCount).toBe(1);
				const liveRange = domSel.getRangeAt(0);
				const validRect = {
					top: 120,
					left: 80,
					right: 160,
					bottom: 142,
					width: 80,
					height: 22
				} as DOMRect;
				liveRange.getBoundingClientRect = () => validRect;

				// Reads live rect and caches it
				expect(toolbar.anchorRect(host)).toEqual({
					top: 120,
					left: 80,
					right: 160,
					bottom: 142,
					width: 80,
					height: 22
				});

				// Simulate clicking a toolbar popover input -> editor blurs & DOM selection empties
				domSel.removeAllRanges();
				expect(toolbar.anchorRect(host)).toEqual({
					top: 120,
					left: 80,
					right: 160,
					bottom: 142,
					width: 80,
					height: 22
				});

				// Simulate a collapsed/zero DOM rect during transient churn -> still preserves cached rect
				const zeroRange = document.createRange();
				zeroRange.setStart(host, 0);
				zeroRange.setEnd(host, 0);
				zeroRange.getBoundingClientRect = () =>
					({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
				domSel.addRange(zeroRange);
				expect(toolbar.anchorRect(host)).toEqual({
					top: 120,
					left: 80,
					right: 160,
					bottom: 142,
					width: 80,
					height: 22
				});

				// Collapsing editor selection invalidates cached rect
				editor.setSelection(caret('p1', 0));
				expect(toolbar.anchorRect(host)).toBeNull();

				toolbar.destroy();
				view.destroy();
				host.remove();
				editor.destroy();
			});
		});

		describe('createBlockMenuController (full APG + RTL submenus + focusReturn)', () => {
			test('navigates root & submenus in LTR and RTL, executes turnInto/color/duplicate/delete, and enforces focusReturn policies', () => {
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin()],
					initial: {
						children: [
							{ id: 'b1', type: 'paragraph', runs: [{ text: 'First' }] },
							{ id: 'b2', type: 'paragraph', runs: [{ text: 'Second' }] }
						]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);

				const trigger = document.createElement('button');
				trigger.textContent = 'Block menu';
				document.body.appendChild(trigger);

				// Policy 1: focusReturn = 'trigger'
				const menuTrigger = createBlockMenuController(editor, { focusReturn: 'trigger' });
				expect(menuTrigger.focusReturn).toBe('trigger');
				expect(menuTrigger.open('b1', trigger)).toBe(true);
				expect(menuTrigger.isOpen).toBe(true);
				expect(menuTrigger.blockId).toBe('b1');
				expect(menuTrigger.selectedIndex).toBe(0);
				expect(menuTrigger.items().map((i) => i.id)).toEqual([
					'turnInto',
					'color',
					'duplicate',
					'copyLink',
					'moveUp',
					'moveDown',
					'delete'
				]);
				// First block cannot moveUp -> disabled
				expect(menuTrigger.items().find((i) => i.id === 'moveUp')?.disabled).toBe(true);

				// LTR: ArrowRight opens 'turnInto' submenu, ArrowLeft closes it
				expect(menuTrigger.handleKeyDown(keyEv('ArrowRight'), 'ltr')).toBe(true);
				expect(menuTrigger.submenu).toBe('turnInto');
				expect(menuTrigger.submenuIndex).toBe(0);
				expect(menuTrigger.handleKeyDown(keyEv('ArrowDown'), 'ltr')).toBe(true);
				expect(menuTrigger.submenuIndex).toBe(1); // heading1
				expect(menuTrigger.handleKeyDown(keyEv('ArrowLeft'), 'ltr')).toBe(true);
				expect(menuTrigger.submenu).toBeNull();
				expect(menuTrigger.isOpen).toBe(true);
				expect(menuTrigger.selectedIndex).toBe(0);

				// RTL: ArrowLeft opens submenu, ArrowRight closes submenu!
				expect(menuTrigger.handleKeyDown(keyEv('ArrowDown'), 'rtl')).toBe(true); // index 1 = 'color'
				expect(menuTrigger.selectedIndex).toBe(1);
				expect(menuTrigger.handleKeyDown(keyEv('ArrowRight'), 'rtl')).toBe(false); // does NOT open in RTL
				expect(menuTrigger.submenu).toBeNull();
				expect(menuTrigger.handleKeyDown(keyEv('ArrowLeft'), 'rtl')).toBe(true); // opens 'color' in RTL!
				expect(menuTrigger.submenu).toBe('color');
				expect(menuTrigger.handleKeyDown(keyEv('ArrowRight'), 'rtl')).toBe(true); // closes 'color' in RTL!
				expect(menuTrigger.submenu).toBeNull();

				// Escape in open submenu closes submenu first; Escape in root closes menu & focuses trigger!
				expect(menuTrigger.handleKeyDown(keyEv('ArrowLeft'), 'rtl')).toBe(true);
				expect(menuTrigger.submenu).toBe('color');
				expect(menuTrigger.handleKeyDown(keyEv('Escape'), 'rtl')).toBe(true);
				expect(menuTrigger.submenu).toBeNull();
				expect(menuTrigger.isOpen).toBe(true);

				host.focus();
				expect(menuTrigger.handleKeyDown(keyEv('Escape'), 'rtl')).toBe(true);
				expect(menuTrigger.isOpen).toBe(false);
				expect(document.activeElement).toBe(trigger);

				// Activate turnInto:heading2 via keyboard Enter inside submenu
				expect(menuTrigger.open('b1', trigger)).toBe(true);
				expect(menuTrigger.handleKeyDown(keyEv('ArrowRight'), 'ltr')).toBe(true); // turnInto
				expect(menuTrigger.handleKeyDown(keyEv('ArrowDown'), 'ltr')).toBe(true); // heading1
				expect(menuTrigger.handleKeyDown(keyEv('ArrowDown'), 'ltr')).toBe(true); // heading2
				expect(menuTrigger.handleKeyDown(keyEv('Enter'), 'ltr')).toBe(true);
				expect(menuTrigger.isOpen).toBe(false);
				expect(editor.doc.block('b1')?.type).toBe('heading');
				expect(editor.doc.block('b1')?.data.level).toBe(2);
				expect(document.activeElement).toBe(trigger);

				// Color action & Duplicate & Delete
				expect(menuTrigger.open('b1', trigger)).toBe(true);
				expect(menuTrigger.activate('color:blue')).toBe(true);
				expect(editor.doc.block('b1')?.data.color).toBe('blue');

				expect(menuTrigger.open('b1', trigger)).toBe(true);
				expect(menuTrigger.activate('duplicate')).toBe(true);
				expect(editor.doc.children(null)).toHaveLength(3);
				const dupId = editor.doc.children(null)[1]!;
				expect(editor.doc.textOf(dupId)).toBe('First');

				expect(menuTrigger.open(dupId, trigger)).toBe(true);
				expect(menuTrigger.activate('delete')).toBe(true);
				expect(editor.doc.children(null)).toEqual(['b1', 'b2']);

				// close('blur') does NOT steal focus
				const outside = document.createElement('button');
				document.body.appendChild(outside);
				expect(menuTrigger.open('b1', trigger)).toBe(true);
				outside.focus();
				menuTrigger.close('blur');
				expect(menuTrigger.isOpen).toBe(false);
				expect(document.activeElement).toBe(outside);
				menuTrigger.destroy();

				// Policy 2: focusReturn = 'document' focuses the editor host on Escape and action!
				const menuDoc = createBlockMenuController(editor, { focusReturn: 'document' });
				expect(menuDoc.focusReturn).toBe('document');
				trigger.focus();
				expect(menuDoc.open('b2', trigger)).toBe(true);
				expect(menuDoc.handleKeyDown(keyEv('Escape'), 'ltr')).toBe(true);
				expect(menuDoc.isOpen).toBe(false);
				expect(document.activeElement).toBe(host);

				// Action with focusReturn = 'document' also returns focus to editor host
				trigger.focus();
				expect(menuDoc.open('b2', trigger)).toBe(true);
				expect(menuDoc.activate('turnInto:quote')).toBe(true);
				expect(editor.doc.block('b2')?.type).toBe('quote');
				expect(document.activeElement).toBe(host);

				menuDoc.destroy();
				outside.remove();
				trigger.remove();
				view.destroy();
				host.remove();
				editor.destroy();
			});
		});
	}
);

describe('v9 CRDT 2-peer replication for suggestions & comments', () => {
	test('tracked suggestions replicate across 2 CRDT peers and accept/reject converge cleanly', () => {
		const backendA = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
			}
		});
		const backendB = createCrdtBackend();
		backendB.applyUpdate(backendA.encodeState(), 'remote');

		const editorA = createEditor({
			backend: backendA,
			plugins: [richTextPlugin(), suggestionsPlugin()]
		});
		const editorB = createEditor({
			backend: backendB,
			plugins: [richTextPlugin(), suggestionsPlugin()]
		});

		const ctrlA = createSuggestionsController(editorA);
		const ctrlB = createSuggestionsController(editorB);

		// Peer A makes a tracked insertion and a tracked deletion in suggesting mode
		ctrlA.suggesting = true;
		editorA.setSelection(caret('p1', 19));
		insertText(editorA, ' jumps');
		editorA.setSelection(rangeSelection(point('p1', 10), point('p1', 16))); // "brown "
		deleteBackward(editorA);

		// Replicate A -> B
		backendB.applyUpdate(backendA.encodeState(), 'remote');

		// Peer B automatically sees both replicated tracked suggestions via standard Yjs marks!
		expect(editorB.doc.textOf('p1')).toBe('The quick brown fox jumps');
		const listB = ctrlB.list();
		expect(listB).toHaveLength(2);
		const delB = listB.find((s) => s.kind === 'delete')!;
		const insB = listB.find((s) => s.kind === 'insert')!;
		expect(delB.deletedText).toBe('brown ');
		expect(insB.content).toBe(' jumps');
		expect(editorB.doc.marksAt(point('p1', 12))[SUGGESTION_DELETE_MARK]).toBe(delB.id);
		expect(editorB.doc.marksAt(point('p1', 22))[SUGGESTION_INSERT_MARK]).toBe(insB.id);

		// Peer B accepts the insertion and rejects the deletion
		expect(ctrlB.accept(insB.id)).toBe(true);
		expect(ctrlB.reject(delB.id)).toBe(true);
		expect(editorB.doc.textOf('p1')).toBe('The quick brown fox jumps');
		expect(ctrlB.list()).toHaveLength(0);

		// Replicate B -> A: both peers converge with zero suggestion marks remaining
		backendA.applyUpdate(backendB.encodeState(), 'remote');
		expect(editorA.doc.textOf('p1')).toBe('The quick brown fox jumps');
		expect(editorA.doc.block('p1')?.runs).toEqual([{ text: 'The quick brown fox jumps' }]);
		expect(ctrlA.list()).toHaveLength(0);

		ctrlA.destroy();
		ctrlB.destroy();
		editorA.destroy();
		editorB.destroy();
	});

	test('comment marks replicate across 2 CRDT peers and clear cleanly when removed', () => {
		const backendA = createCrdtBackend({
			initial: {
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Shared review text' }] }]
			}
		});
		const backendB = createCrdtBackend();
		backendB.applyUpdate(backendA.encodeState(), 'remote');

		const editorA = createEditor({
			backend: backendA,
			plugins: [richTextPlugin(), commentsPlugin()]
		});
		const editorB = createEditor({
			backend: backendB,
			plugins: [richTextPlugin(), commentsPlugin()]
		});

		const commentsA = createCommentsController(editorA, { user: { id: 'a', name: 'Alice' } });
		const commentsB = createCommentsController(editorB, { user: { id: 'b', name: 'Bob' } });

		editorA.setSelection(rangeSelection(point('p1', 7), point('p1', 13)));
		const thread = commentsA.addThread('Clarify this word', { id: 'thr_1' })!;
		expect(thread.quote).toBe('review');

		backendB.applyUpdate(backendA.encodeState(), 'remote');
		expect(editorB.doc.marksAt(point('p1', 9))[`${COMMENT_MARK}:thr_1`]).toBe('thr_1');

		// Peer B removes the thread mark even without local thread entry -> replicates back to A
		expect(commentsB.removeThread('thr_1')).toBe(true);
		backendA.applyUpdate(backendB.encodeState(), 'remote');
		expect(editorA.doc.block('p1')?.runs).toEqual([{ text: 'Shared review text' }]);

		commentsA.destroy();
		commentsB.destroy();
		editorA.destroy();
		editorB.destroy();
	});
});
