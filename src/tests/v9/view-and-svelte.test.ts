// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { caret, insertText, setBlockData } from '../../lib/core-entry.js';
import type { Editor } from '../../lib/core/types.js';
import SvelteHarness from './SvelteHarness.svelte';

describe('v9 imperative DOM view + Svelte 5 Option 2A islands', () => {
	test('renders standard DOM marks imperatively AND mounts Svelte snippets for overridden marks & custom blocks without remounting on typing', () => {
		const target = document.createElement('div');
		document.body.appendChild(target);
		let editor!: Editor;
		let boldMounts = 0;

		const app = mount(SvelteHarness, {
			target,
			props: {
				initial: {
					children: [
						{
							id: 'p1',
							type: 'paragraph',
							runs: [
								{ text: 'Normal ' },
								{ text: 'Bold', marks: { bold: true } },
								{ text: ' ' },
								{ text: 'Italic', marks: { italic: true } }
							]
						},
						{
							id: 'c1',
							type: 'callout',
							data: { tone: 'warn' },
							runs: [{ text: 'Watch out' }]
						}
					]
				},
				onEditor: (ed) => {
					editor = ed;
				},
				onMarkMount: () => {
					boldMounts++;
				}
			}
		});
		flushSync();

		// 1. Standard italic mark renders as plain native <em> (0 Svelte island)
		const em = target.querySelector('em[data-edytor-mark="italic"]');
		expect(em?.textContent).toBe('Italic');

		// 2. Overridden bold mark uses the custom Svelte 5 snippet!
		const strong = target.querySelector('strong.custom-svelte-bold');
		expect(strong?.textContent).toBe('Bold');
		expect(strong?.getAttribute('data-weight')).toBe('true');
		const mountsBeforeTyping = boldMounts;

		// 3. Typing INSIDE the Svelte mark snippet updates the live DOM Text node IN PLACE (zero remount!)
		const textNodeBefore = strong!.querySelector('[data-edytor-mark-slot]')!.firstChild;
		editor.setSelection(caret('p1', 11)); // end of "Bold"
		insertText(editor, 'er', { bold: true });
		flushSync();

		const strongAfter = target.querySelector('strong.custom-svelte-bold');
		expect(strongAfter).toBe(strong);
		expect(strongAfter!.querySelector('[data-edytor-mark-slot]')!.firstChild).toBe(textNodeBefore);
		expect(strongAfter?.textContent).toBe('Bolder');
		expect(boldMounts).toBe(mountsBeforeTyping);

		// 4. Custom Svelte block island renders & reacts to block.data updates
		const callout = target.querySelector('aside.custom-callout');
		expect(callout?.getAttribute('data-tone')).toBe('warn');
		expect(callout?.querySelector('.callout-body')?.textContent).toBe('Watch out');

		setBlockData(editor, 'c1', { tone: 'success' });
		flushSync();
		expect(callout?.getAttribute('data-tone')).toBe('success');

		// 5. IME composition flow commits cleanly through model without corrupting DOM
		const host = target.querySelector('[data-edytor]') as HTMLElement;
		editor.setSelection(caret('c1', 9));
		host.dispatchEvent(new Event('compositionstart'));
		const compEnd = new Event('compositionend') as CompositionEvent;
		Object.defineProperty(compEnd, 'data', { value: ' 日本語' });
		host.dispatchEvent(compEnd);
		expect(editor.doc.textOf('c1')).toBe('Watch out 日本語');
		expect(callout?.querySelector('.callout-body')?.textContent).toBe('Watch out 日本語');

		void unmount(app);
		target.remove();
	});
});
