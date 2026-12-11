import { describe, expect, test, vi } from 'vitest';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	caret,
	createEditor,
	createLocalBackend,
	createView,
	point,
	rangeSelection,
	richTextPlugin
} from '../../lib/core-entry.js';
import { createBlockMenuController, createToolbarController } from '../../lib/plugins/chrome.js';
import {
	COMMENT_MARK,
	commentsPlugin,
	createCommentsController,
	parseCommentIds,
	type CommentThread
} from '../../lib/plugins/comments.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

const keyEv = (key: string) =>
	new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });

describe.each(backends)('v9 comments & APG chrome (%s backend)', (_name, makeBackend) => {
	describe('commentsPlugin + createCommentsController', () => {
		test('addThread, reply, resolve, selectThread, overlapping threads, authorOf, rev, and removeThread', () => {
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
				displayName: (id) => (id === 'u3' ? 'Grace' : id),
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
			expect(t1.block).toBe('p1');
			expect(t1.quote).toBe('collaborative');
			expect(t1.createdBy).toBe('u1');
			expect(t1.resolved).toBeNull();
			expect(t1.rev).toBe(1);
			expect(t1.comments).toHaveLength(1);
			expect(t1.comments[0]!.author).toBe('u1');
			expect(t1.comments[0]!.body).toBe('Great phrasing!');
			expect(comments.authorOf('u1')).toEqual({ id: 'u1', name: 'Ada', color: '#2563eb' });
			expect(comments.authorOf('u3')).toEqual({ id: 'u3', name: 'Grace' });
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
			expect(t2.rev).toBeGreaterThan(t1.rev);
			expect(comments.threads()).toHaveLength(2);

			// Overlapping run carries both per-thread CRDT comment marks (`comment:<id>`)
			const overlapMarks = editor.doc.marksAt(point('p1', 15));
			expect(parseCommentIds(overlapMarks)).toEqual(['t1', 't2']);

			// Reply & resolve
			const replyMsg = comments.reply('t1', 'Agreed!', { id: 'u2', name: 'Linus' })!;
			expect(replyMsg.body).toBe('Agreed!');
			expect(replyMsg.author).toBe('u2');
			expect(comments.authorOf('u2')).toEqual({ id: 'u2', name: 'Linus' });
			expect(comments.getThread('t1')?.comments).toHaveLength(2);
			const revAfterReply = comments.getThread('t1')!.rev;
			expect(revAfterReply).toBeGreaterThan(t2.rev);

			expect(comments.resolve('t1', true)).toBe(true);
			expect(comments.getThread('t1')?.resolved).toMatchObject({ by: 'u1' });
			const revAfterResolve = comments.getThread('t1')!.rev;
			expect(revAfterResolve).toBeGreaterThan(revAfterReply);
			expect(comments.resolve('t1', false)).toBe(true);
			expect(comments.getThread('t1')?.resolved).toBeNull();
			expect(comments.getThread('t1')!.rev).toBeGreaterThan(revAfterResolve);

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

			// initialThreads initializes localRev so subsequent local mutations strictly increase rev
			const seeded: CommentThread = {
				id: 'seed1',
				block: 'p1',
				quote: 'Hello',
				createdBy: 'u1',
				createdAt: 1000,
				resolved: null,
				comments: [{ id: 'cm_seed', author: 'u1', body: 'Initial', createdAt: 1000 }],
				rev: 10
			};
			const seededCtrl = createCommentsController(editor, {
				user: { id: 'u1', name: 'Ada' },
				initialThreads: [seeded]
			});
			seededCtrl.reply('seed1', 'Next');
			expect(seededCtrl.getThread('seed1')?.rev).toBe(11);
			seededCtrl.destroy();

			comments.destroy();
			view.destroy();
			host.remove();
			editor.destroy();
		});

		test('P1-3 + P2: normalizes legacy v9.6 initialThreads, remembers addThread/legacy authors, and guards displayName returning undefined', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), commentsPlugin()],
				initial: {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello legacy comments' }] }]
				}
			});

			const legacyThread = {
				id: 'legacy_1',
				blockId: 'p1',
				quote: 'legacy',
				author: { id: 'u_ada', name: 'Ada', color: '#2563eb' },
				createdAt: 1700000000000,
				resolved: true,
				comments: [
					{
						id: 'm_1',
						author: { id: 'u_bob', name: 'Bob', color: '#10b981' },
						body: 'Looks good',
						createdAt: 1700000001000
					}
				]
			};

			const comments = createCommentsController(editor, {
				user: { id: 'u_me', name: 'Me' },
				initialThreads: [legacyThread as unknown as CommentThread],
				displayName: ((id: string) => (id === 'u_known' ? 'Known User' : undefined)) as unknown as (
					userId: string
				) => string
			});

			// Legacy v9.6 thread normalized to canonical v10 CommentThread
			const normalized = comments.getThread('legacy_1');
			expect(normalized).toEqual({
				id: 'legacy_1',
				block: 'p1',
				quote: 'legacy',
				createdBy: 'u_ada',
				createdAt: 1700000000000,
				resolved: { by: 'u_ada', at: 1700000000000 },
				comments: [
					{
						id: 'm_1',
						author: 'u_bob',
						body: 'Looks good',
						createdAt: 1700000001000
					}
				],
				rev: 0
			});

			// Legacy authors (both thread author & message author) remembered with colors
			expect(comments.authorOf('u_ada')).toEqual({ id: 'u_ada', name: 'Ada', color: '#2563eb' });
			expect(comments.authorOf('u_bob')).toEqual({ id: 'u_bob', name: 'Bob', color: '#10b981' });

			// Subsequent reply() and resolve() cleanly increment rev to 1, 2 (never NaN)
			const r1 = comments.reply('legacy_1', 'Follow up');
			expect(r1?.author).toBe('u_me');
			expect(comments.getThread('legacy_1')?.rev).toBe(1);

			expect(comments.resolve('legacy_1', false)).toBe(true);
			expect(comments.getThread('legacy_1')?.resolved).toBeNull();
			expect(comments.getThread('legacy_1')?.rev).toBe(2);

			// displayName returning undefined falls back cleanly (never { id, name: undefined })
			expect(comments.authorOf('u_known')).toEqual({ id: 'u_known', name: 'Known User' });
			expect(comments.authorOf('u_unknown')).toEqual({ id: 'u_unknown', name: 'u_unknown' });
			expect(comments.authorOf('u_me')).toEqual({ id: 'u_me', name: 'Me' });

			// addThread with explicit author remembers that author (including color) in authorOf
			editor.setSelection(rangeSelection(point('p1', 0), point('p1', 5)));
			const added = comments.addThread('note', {
				id: 't_eve',
				author: { id: 'eve', name: 'Eve', color: '#123456' }
			});
			expect(added?.createdBy).toBe('eve');
			expect(added?.rev).toBe(3);
			expect(comments.authorOf('eve')).toEqual({ id: 'eve', name: 'Eve', color: '#123456' });

			comments.destroy();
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
});

describe('v9 CRDT 2-peer replication for comments', () => {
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
