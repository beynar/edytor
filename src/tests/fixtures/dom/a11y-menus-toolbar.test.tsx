/** @jsxImportSource ../../jsx */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createToolbarPlugin, type ToolbarController } from '$lib/index.js';
import { flushDomUpdates, renderDomEdytor } from '../../dom/test.utils.js';
import {
	blockHandlesPlugin,
	blockMenu,
	chrome,
	richTextPlugin,
	toolbarPlugin
} from '$registry/edytor/chrome/plugins.js';

afterEach(() => {
	document.body.innerHTML = '';
	document.documentElement.removeAttribute('dir');
	vi.restoreAllMocks();
});

const pressKey = async (target: EventTarget, key: string) => {
	target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
	await flushDomUpdates();
};

const clickEl = async (el: HTMLElement) => {
	el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
	el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
	el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
	await flushDomUpdates();
};

const gripAt = (index = 0) =>
	document.querySelectorAll<HTMLButtonElement>('[data-testid="block-handle"]')[index]!;
const menuSearch = () =>
	document.querySelector<HTMLInputElement>('[data-testid="block-menu"] input')!;
const flyoutEl = () => document.querySelector<HTMLElement>('[data-edytor-block-menu-flyout]');

describe('block menu focusReturn and WAI-ARIA submenu focus', () => {
	it('default focusReturn ("document") keeps focus in search on flyout open and returns to editor on Escape', async () => {
		const { editor } = await renderDomEdytor(
			<root>
				<paragraph>Alpha|</paragraph>
				<paragraph>Beta</paragraph>
			</root>,
			{ plugins: [richTextPlugin, blockHandlesPlugin, blockMenu()] }
		);

		const grip = gripAt(0);
		await clickEl(grip);
		const search = menuSearch();
		expect(document.activeElement).toBe(search);

		await pressKey(search, 'ArrowRight');
		const flyout = flyoutEl();
		expect(flyout).not.toBeNull();
		expect(document.activeElement).toBe(search);
		expect(search.getAttribute('aria-controls')).toBe(flyout!.id);

		await pressKey(search, 'Escape');
		expect(flyoutEl()).toBeNull();
		expect(document.activeElement).toBe(search);

		await pressKey(search, 'Escape');
		expect(document.querySelector('[data-testid="block-menu"]')).toBeNull();
		expect(document.activeElement).toBe(editor);
	});

	it('focusReturn: "trigger" moves focus into flyouts, supports arrow/Home/End/Escape, and restores focus to grip', async () => {
		await renderDomEdytor(
			<root>
				<paragraph>Alpha|</paragraph>
				<paragraph>Beta</paragraph>
			</root>,
			{
				plugins: [
					richTextPlugin,
					blockHandlesPlugin,
					blockMenu({ focusReturn: 'trigger', linkTo: (b) => `https://example.com/#${b.id}` })
				]
			}
		);

		const grip = gripAt(0);
		await clickEl(grip);
		const search = menuSearch();
		expect(document.activeElement).toBe(search);

		const turnRow = document.querySelector<HTMLElement>('[data-testid="block-menu-turn"]')!;
		expect(turnRow.getAttribute('aria-haspopup')).toBe('menu');
		expect(turnRow.getAttribute('aria-expanded')).toBe('false');
		expect(turnRow.getAttribute('aria-controls')).toBeNull();

		// ArrowRight opens Turn into flyout and focuses its first item
		await pressKey(search, 'ArrowRight');
		const flyout = flyoutEl()!;
		expect(flyout).not.toBeNull();
		expect(turnRow.getAttribute('aria-expanded')).toBe('true');
		expect(turnRow.getAttribute('aria-controls')).toBe(flyout.id);

		const flyoutItems = [...flyout.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
		expect(flyoutItems.length).toBeGreaterThan(2);
		expect(document.activeElement).toBe(flyoutItems[0]);
		expect(flyoutItems[0]!.getAttribute('tabindex')).toBe('0');

		// ArrowDown, End, Home move DOM focus inside the flyout
		await pressKey(document.activeElement!, 'ArrowDown');
		expect(document.activeElement).toBe(flyoutItems[1]);
		await pressKey(document.activeElement!, 'End');
		expect(document.activeElement).toBe(flyoutItems.at(-1));
		await pressKey(document.activeElement!, 'Home');
		expect(document.activeElement).toBe(flyoutItems[0]);

		// ArrowLeft closes flyout and returns focus to search with active descendant on Turn into
		await pressKey(document.activeElement!, 'ArrowLeft');
		expect(flyoutEl()).toBeNull();
		expect(document.activeElement).toBe(search);
		expect(search.getAttribute('aria-activedescendant')).toBe(turnRow.id);
		expect(turnRow.getAttribute('aria-expanded')).toBe('false');
		expect(turnRow.getAttribute('aria-controls')).toBeNull();

		// Enter also opens & focuses the submenu; Escape closes just the flyout
		await pressKey(search, 'Enter');
		expect(flyoutEl()).not.toBeNull();
		expect(flyoutEl()!.contains(document.activeElement)).toBe(true);
		await pressKey(document.activeElement!, 'Escape');
		expect(flyoutEl()).toBeNull();
		expect(document.activeElement).toBe(search);

		// Escape in the main menu closes it and returns focus to the grip button
		await pressKey(search, 'Escape');
		expect(document.querySelector('[data-testid="block-menu"]')).toBeNull();
		expect(document.activeElement).toBe(grip);

		// Re-activating the grip reopens the menu
		await clickEl(grip);
		expect(document.querySelector('[data-testid="block-menu"]')).not.toBeNull();
		expect(document.activeElement).toBe(menuSearch());
	});

	it('focusReturn: "trigger" handles hover-opened flyouts and non-caret vs caret-moving actions', async () => {
		const { editor } = await renderDomEdytor(
			<root>
				<paragraph>Alpha|</paragraph>
				<paragraph>Beta</paragraph>
			</root>,
			{
				plugins: [
					richTextPlugin,
					blockHandlesPlugin,
					blockMenu({ focusReturn: 'trigger', linkTo: (b) => `https://example.com/#${b.id}` })
				]
			}
		);

		const grip = gripAt(0);
		await clickEl(grip);
		const search = menuSearch();

		// Hover opens flyout without stealing focus; ArrowRight then takes focus and ArrowDown tracks it
		const turnRow = document.querySelector<HTMLElement>('[data-testid="block-menu-turn"]')!;
		turnRow.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
		await flushDomUpdates();
		expect(flyoutEl()).not.toBeNull();
		expect(document.activeElement).toBe(search);

		await pressKey(search, 'ArrowRight');
		const flyoutItems = [...flyoutEl()!.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
		expect(document.activeElement).toBe(flyoutItems[0]);
		await pressKey(document.activeElement!, 'ArrowDown');
		expect(document.activeElement).toBe(flyoutItems[1]);
		await pressKey(document.activeElement!, 'Escape');
		expect(document.activeElement).toBe(search);

		// Paint (Color submenu action) keeps focus on the grip
		await pressKey(search, 'ArrowDown'); // Color
		await pressKey(search, 'ArrowRight');
		expect(flyoutEl()!.contains(document.activeElement)).toBe(true);
		await pressKey(document.activeElement!, 'ArrowDown'); // first non-default color
		await pressKey(document.activeElement!, 'Enter');
		expect(document.querySelector('[data-testid="block-menu"]')).toBeNull();
		expect(document.activeElement).toBe(grip);

		// Move down keeps focus on the moved block's grip
		await clickEl(grip);
		const downBtn = document.querySelector<HTMLElement>('[data-testid="block-menu-down"]')!;
		await clickEl(downBtn);
		expect(document.querySelector('[data-testid="block-menu"]')).toBeNull();
		expect(document.activeElement).toBe(grip);

		// Outside click closes menu without stealing focus back to the grip
		await clickEl(grip);
		const outside = document.createElement('button');
		document.body.appendChild(outside);
		outside.focus();
		outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
		await flushDomUpdates();
		expect(document.querySelector('[data-testid="block-menu"]')).toBeNull();
		expect(document.activeElement).toBe(outside);

		// Delete removes block & its grip, falling back to the editor
		await clickEl(grip);
		const delBtn = document.querySelector<HTMLElement>('[data-testid="block-menu-delete"]')!;
		await clickEl(delBtn);
		expect(document.activeElement).toBe(editor);
	});

	it('focusReturn: "trigger" mirrors submenu open/close arrows in RTL documents', async () => {
		document.documentElement.setAttribute('dir', 'rtl');
		await renderDomEdytor(
			<root>
				<paragraph>שלום|</paragraph>
			</root>,
			{
				plugins: [richTextPlugin, blockHandlesPlugin, blockMenu({ focusReturn: 'trigger' })]
			}
		);

		const grip = gripAt(0);
		await clickEl(grip);
		const search = menuSearch();
		const turnRow = document.querySelector<HTMLElement>('[data-testid="block-menu-turn"]')!;

		// In RTL, ArrowRight does NOT open the submenu
		await pressKey(search, 'ArrowRight');
		expect(flyoutEl()).toBeNull();

		// ArrowLeft opens the submenu and focuses its first item
		await pressKey(search, 'ArrowLeft');
		const flyout = flyoutEl()!;
		expect(flyout).not.toBeNull();
		expect(flyout.contains(document.activeElement)).toBe(true);

		// ArrowRight closes the submenu and restores focus to search on Turn into
		await pressKey(document.activeElement!, 'ArrowRight');
		expect(flyoutEl()).toBeNull();
		expect(document.activeElement).toBe(search);
		expect(search.getAttribute('aria-activedescendant')).toBe(turnRow.id);

		// Escape returns focus to the grip
		await pressKey(search, 'Escape');
		expect(document.activeElement).toBe(grip);
	});
});

describe('toolbar RTL roving focus and anchor rect caching on blur', () => {
	it('mirrors ArrowLeft and ArrowRight roving focus in RTL documents', async () => {
		document.documentElement.setAttribute('dir', 'rtl');
		await renderDomEdytor(
			<root>
				<paragraph>|Hello|</paragraph>
			</root>,
			{ plugins: [richTextPlugin, toolbarPlugin] }
		);

		const bar = document.querySelector<HTMLElement>('[data-edytor-toolbar-bar]')!;
		expect(bar).not.toBeNull();
		const stops = [...bar.querySelectorAll<HTMLElement>('button:not([disabled])')];
		expect(stops.length).toBeGreaterThan(2);

		stops[0]!.focus();
		await flushDomUpdates();

		// In RTL, ArrowLeft advances to the next stop and ArrowRight moves backward
		await pressKey(stops[0]!, 'ArrowLeft');
		expect(document.activeElement).toBe(stops[1]);

		await pressKey(stops[1]!, 'ArrowRight');
		expect(document.activeElement).toBe(stops[0]);

		// Wrapping backward in RTL via ArrowRight goes to the last stop
		await pressKey(stops[0]!, 'ArrowRight');
		expect(document.activeElement).toBe(stops.at(-1));

		await pressKey(stops.at(-1)!, 'Home');
		expect(document.activeElement).toBe(stops[0]);
	});

	it('preserves the last non-empty selection rect when focus moves into the link field', async () => {
		let captured: ToolbarController | null = null;
		const rawToolbar = chrome.toolbar as unknown as (
			anchor: unknown,
			get: () => ToolbarController
		) => unknown;
		const capturePlugin = createToolbarPlugin({
			toolbar: ((anchor: unknown, get: () => ToolbarController) => {
				captured = get();
				return rawToolbar(anchor, get);
			}) as unknown as typeof chrome.toolbar,
			card: chrome.linkCard
		});

		const { edytor } = await renderDomEdytor(
			<root>
				<paragraph>|Hello| world</paragraph>
			</root>,
			{ plugins: [richTextPlugin, capturePlugin] }
		);

		expect(captured).not.toBeNull();
		const fakeRect = new DOMRect(120, 240, 80, 20);
		const range = document.getSelection()!.getRangeAt(0);
		vi.spyOn(range, 'getBoundingClientRect').mockReturnValue(fakeRect);

		const first = captured!.anchor.getBoundingClientRect();
		expect(first.left).toBe(120);
		expect(first.top).toBe(240);

		// Opening the link panel moves focus into the input, clearing the editor's DOM selection
		await clickEl(document.querySelector<HTMLElement>('[data-testid="toolbar-link"]')!);
		const input = document.querySelector<HTMLInputElement>('[data-testid="toolbar-link-input"]')!;
		expect(input).not.toBeNull();
		input.focus();
		document.getSelection()!.removeAllRanges();

		// The anchor must keep returning the cached selection rect, not (0, 0, 0, 0)
		const whileBlurred = captured!.anchor.getBoundingClientRect();
		expect(whileBlurred.left).toBe(120);
		expect(whileBlurred.top).toBe(240);
		expect(whileBlurred.width).toBe(80);

		// Collapsing the selection resets the cached rect
		const text = edytor.root!.children[0]!.firstText!;
		edytor.selection.selectText(text, 0);
		await flushDomUpdates();
		const afterCollapse = captured!.anchor.getBoundingClientRect();
		expect(afterCollapse.width).toBe(0);
	});
});
