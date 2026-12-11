// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest';
import { createProposals, getProposals, type ProposalsController } from '../../lib/ai/index.js';
import {
	createEditor,
	createView,
	richTextPlugin,
	type Editor,
	type JsonDoc,
	type ViewHandle
} from '../../lib/core-entry.js';

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const mountAiView = (
	initial: JsonDoc
): {
	container: HTMLDivElement;
	host: HTMLDivElement;
	editor: Editor;
	view: ViewHandle;
	proposals: ProposalsController;
} => {
	const container = document.createElement('div');
	const host = document.createElement('div');
	container.appendChild(host);
	document.body.appendChild(container);

	// Mount createView + createProposals directly (no aiPlugin needed!)
	const editor = createEditor({
		initial,
		plugins: [richTextPlugin()]
	});
	const view = createView(editor, host);
	const proposals = createProposals(editor);

	cleanups.push(() => {
		proposals.destroy();
		view.destroy();
		editor.destroy();
		container.remove();
	});

	return { container, host, editor, view, proposals };
};

describe('v9.5 AI proposals ghost decorations & overlay (DOM)', () => {
	test('inline range replacement renders .edytor-ai-del, data-edytor-ai-proposal, and data-edytor-after without mutating doc', () => {
		const { host, editor, proposals } = mountAiView({
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] }]
		});

		const initialDoc = JSON.stringify(editor.doc.toJSON());
		expect(getProposals(editor)).toBe(proposals);

		// Stream a replacement over "brown" (offsets 10..15)
		const stream = proposals.stream({ kind: 'range', blockId: 'p1', start: 10, end: 15 });
		stream.append('swi');
		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);

		let delSpan = host.querySelector('.edytor-ai-del') as HTMLElement | null;
		expect(delSpan).toBeTruthy();
		expect(delSpan!.textContent).toBe('brown');
		expect(delSpan!.getAttribute('data-edytor-ai-proposal')).toBe(stream.id);
		expect(delSpan!.getAttribute('data-edytor-after')).toBe('swi');

		// Append remaining chunk and finish -> live DOM ghost updates while doc remains untouched
		stream.append('ft');
		stream.finish();

		delSpan = host.querySelector('.edytor-ai-del') as HTMLElement | null;
		expect(delSpan).toBeTruthy();
		expect(delSpan!.textContent).toBe('brown');
		expect(delSpan!.getAttribute('data-edytor-ai-proposal')).toBe(stream.id);
		expect(delSpan!.getAttribute('data-edytor-after')).toBe('swift');

		const blockEl = host.querySelector('[data-edytor-block="p1"]') as HTMLElement;
		expect(blockEl.getAttribute('data-edytor-ai-proposal')).toBe(stream.id);
		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);
		expect(editor.backend.canUndo()).toBe(false);
	});

	test('pure inline insertion renders data-edytor-after and data-edytor-before ghost text without mutating doc', () => {
		const { host, editor, proposals } = mountAiView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Start here' }] },
				{ id: 'p3', type: 'paragraph', runs: [] }
			]
		});

		const initialDoc = JSON.stringify(editor.doc.toJSON());

		// 1. Mid-block / end-of-block pure insertion -> data-edytor-after
		const midProp = proposals.propose(
			{ kind: 'range', blockId: 'p1', start: 11, end: 11 },
			' from AI',
			{ markdown: false }
		);
		const p1After = host.querySelector(
			'[data-edytor-block="p1"] [data-edytor-after]'
		) as HTMLElement | null;
		expect(p1After).toBeTruthy();
		expect(p1After!.getAttribute('data-edytor-after')).toBe(' from AI');
		expect(
			host.querySelector('[data-edytor-block="p1"]')?.getAttribute('data-edytor-ai-proposal')
		).toBe(midProp.id);

		// 2. Start-of-block pure insertion (pos === 0, blockLen > 0) -> data-edytor-before
		proposals.propose({ kind: 'range', blockId: 'p2', start: 0, end: 0 }, 'Prefix: ', {
			markdown: false
		});
		const p2Before = host.querySelector(
			'[data-edytor-block="p2"] [data-edytor-before]'
		) as HTMLElement | null;
		expect(p2Before).toBeTruthy();
		expect(p2Before!.getAttribute('data-edytor-before')).toBe('Prefix: ');

		// 3. Empty block pure insertion -> data-edytor-before on block content
		proposals.propose({ kind: 'range', blockId: 'p3', start: 0, end: 0 }, 'Ghost line');
		const p3Before = host.querySelector(
			'[data-edytor-block="p3"] [data-edytor-before]'
		) as HTMLElement | null;
		expect(p3Before).toBeTruthy();
		expect(p3Before!.getAttribute('data-edytor-before')).toBe('Ghost line');

		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);
		expect(editor.backend.canUndo()).toBe(false);
	});

	test('multi-block and after proposals render [data-edytor-ai-ghost] inside sibling [data-edytor-overlay] (not [data-edytor]) with XSS-safe textContent', () => {
		const { container, host, editor, proposals } = mountAiView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'First paragraph' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second paragraph' }] }
			]
		});

		const initialDoc = JSON.stringify(editor.doc.toJSON());
		const xssPayload = '<img src=x onerror="window.__edytorXss=1">';
		const labelPayload = `<script>window.__edytorXss=2</script> ${xssPayload}`;

		const afterProp = proposals.propose(
			{ kind: 'after', blockId: 'p1' },
			[
				{ type: 'heading', data: { level: 2 }, runs: [{ text: `Heading ${xssPayload}` }] },
				{ type: 'paragraph', runs: [{ text: xssPayload }] }
			],
			{ label: labelPayload }
		);

		const multiProp = proposals.propose(
			{ kind: 'blocks', blockIds: ['p2'] },
			'## Replaced section\n\nNew paragraph body',
			{ label: 'Rewrite p2' }
		);

		// Overlay MUST be a sibling of [data-edytor], NEVER inside [data-edytor]
		expect(host.hasAttribute('data-edytor')).toBe(true);
		expect(host.querySelector('[data-edytor-ai-ghost]')).toBeNull();
		expect(host.querySelector('[data-edytor-overlay]')).toBeNull();

		const overlay = container.querySelector('[data-edytor-overlay]') as HTMLElement | null;
		expect(overlay).toBeTruthy();
		expect(overlay!.previousElementSibling).toBe(host);
		expect(host.contains(overlay!)).toBe(false);

		const cards = [...overlay!.querySelectorAll<HTMLElement>('[data-edytor-ai-ghost]')];
		expect(cards).toHaveLength(2);

		const afterCard = overlay!.querySelector<HTMLElement>(
			`[data-edytor-ai-ghost][data-edytor-ai-proposal="${afterProp.id}"]`
		);
		expect(afterCard).toBeTruthy();
		expect(afterCard!.getAttribute('aria-hidden')).toBe('true');

		// Verify XSS payload is escaped as literal textContent with zero injected elements
		expect(afterCard!.querySelector('img')).toBeNull();
		expect(afterCard!.querySelector('script')).toBeNull();
		expect(afterCard!.querySelector('[data-edytor-ai-ghost-label]')?.textContent).toBe(
			labelPayload
		);
		const ghostBlocks = [
			...afterCard!.querySelectorAll<HTMLElement>('[data-edytor-ai-ghost-block]')
		];
		expect(ghostBlocks).toHaveLength(2);
		expect(ghostBlocks[0]!.getAttribute('data-edytor-ai-ghost-type')).toBe('heading');
		expect(ghostBlocks[0]!.textContent).toBe(`Heading ${xssPayload}`);
		expect(ghostBlocks[1]!.textContent).toBe(xssPayload);
		expect((window as unknown as Record<string, unknown>).__edytorXss).toBeUndefined();

		const multiCard = overlay!.querySelector<HTMLElement>(
			`[data-edytor-ai-ghost][data-edytor-ai-proposal="${multiProp.id}"]`
		);
		expect(multiCard).toBeTruthy();
		expect(
			host.querySelector('[data-edytor-block="p2"]')?.classList.contains('edytor-ai-replace')
		).toBe(true);

		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);
	});

	test('accept() clears decorations & ghost overlay, updates DOM, and 1-step editor.undo() restores original DOM', () => {
		const { container, host, editor, proposals } = mountAiView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'The quick brown fox' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Tail block' }] }
			]
		});

		const initialDoc = JSON.stringify(editor.doc.toJSON());

		// 1. Accept inline range replacement -> DOM updates & decos clear -> 1-step undo restores DOM
		const inlineProp = proposals.propose(
			{ kind: 'range', blockId: 'p1', start: 10, end: 15 },
			'swift'
		);
		expect(host.querySelector('.edytor-ai-del')).toBeTruthy();

		expect(proposals.accept(inlineProp.id)).toBe(true);
		expect(host.querySelector('.edytor-ai-del')).toBeNull();
		expect(host.querySelector('[data-edytor-after]')).toBeNull();
		expect(host.querySelector('[data-edytor-ai-proposal]')).toBeNull();
		expect(host.querySelector('[data-edytor-block="p1"]')?.textContent).toBe('The quick swift fox');

		expect(editor.undo()).toBe(true);
		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);
		expect(host.querySelector('[data-edytor-block="p1"]')?.textContent).toBe('The quick brown fox');

		// 2. Accept multi-block `after` proposal -> ghost card clears, blocks insert -> 1-step undo restores DOM
		const afterProp = proposals.propose(
			{ kind: 'after', blockId: 'p1' },
			'## Summary\n\nInserted paragraph',
			{ label: 'Append summary' }
		);
		expect(container.querySelector('[data-edytor-overlay] [data-edytor-ai-ghost]')).toBeTruthy();

		expect(proposals.accept(afterProp.id)).toBe(true);
		expect(container.querySelector('[data-edytor-ai-ghost]')).toBeNull();
		expect(host.querySelector('[data-edytor-ai-proposal]')).toBeNull();
		expect(host.querySelectorAll('[data-edytor-block]')).toHaveLength(4);
		expect(host.textContent).toContain('Summary');
		expect(host.textContent).toContain('Inserted paragraph');

		expect(editor.undo()).toBe(true);
		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);
		expect(host.querySelectorAll('[data-edytor-block]')).toHaveLength(2);
		expect(host.querySelector('[data-edytor-block="p1"]')?.textContent).toBe('The quick brown fox');
		expect(host.querySelector('[data-edytor-block="p2"]')?.textContent).toBe('Tail block');

		expect(editor.redo()).toBe(true);
		expect(host.querySelectorAll('[data-edytor-block]')).toHaveLength(4);
	});

	test('reject() and destroy() remove all decorations and ghost overlays cleanly', () => {
		const { container, host, editor, proposals } = mountAiView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta gamma' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Delta epsilon' }] }
			]
		});

		const initialDoc = JSON.stringify(editor.doc.toJSON());

		const inlineProp = proposals.propose(
			{ kind: 'range', blockId: 'p1', start: 6, end: 10 },
			'BETA'
		);
		const ghostProp = proposals.propose(
			{ kind: 'after', blockId: 'p2' },
			'Appended block one\n\nAppended block two'
		);

		expect(host.querySelector('.edytor-ai-del')).toBeTruthy();
		expect(container.querySelector('[data-edytor-overlay] [data-edytor-ai-ghost]')).toBeTruthy();

		// Reject inline proposal -> only inline decos disappear
		expect(proposals.reject(inlineProp.id)).toBe(true);
		expect(host.querySelector('.edytor-ai-del')).toBeNull();
		expect(
			host.querySelector('[data-edytor-block="p1"]')?.hasAttribute('data-edytor-ai-proposal')
		).toBe(false);
		expect(container.querySelector('[data-edytor-overlay] [data-edytor-ai-ghost]')).toBeTruthy();

		// Reject ghost proposal -> ghost card clears
		expect(proposals.reject(ghostProp.id)).toBe(true);
		expect(container.querySelector('[data-edytor-ai-ghost]')).toBeNull();
		expect(host.querySelector('[data-edytor-ai-proposal]')).toBeNull();
		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);

		// Create both again, then destroy() -> clears all decos, overlay root, and controller port
		proposals.propose({ kind: 'range', blockId: 'p1', start: 0, end: 5 }, 'OMEGA');
		proposals.propose({ kind: 'blocks', blockIds: ['p2'] }, 'New block 1\n\nNew block 2');
		expect(host.querySelector('.edytor-ai-del')).toBeTruthy();
		expect(container.querySelector('[data-edytor-overlay] [data-edytor-ai-ghost]')).toBeTruthy();

		proposals.destroy();
		expect(host.querySelector('.edytor-ai-del')).toBeNull();
		expect(host.querySelector('[data-edytor-ai-proposal]')).toBeNull();
		expect(host.querySelector('.edytor-ai-replace')).toBeNull();
		expect(container.querySelector('[data-edytor-ai-ghost]')).toBeNull();
		expect(container.querySelector('[data-edytor-overlay]')).toBeNull();
		expect(getProposals(editor)).toBeUndefined();
		expect(JSON.stringify(editor.doc.toJSON())).toBe(initialDoc);
	});
});
