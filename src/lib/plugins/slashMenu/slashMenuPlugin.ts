import type { Snippet } from 'svelte';
import type { InitializedPlugin, Plugin } from '$lib/plugins.js';
import {
	createSlashMenuController,
	type SlashMenuController
} from './SlashMenuController.svelte.js';
import { handleMenuEvents, mountChrome } from '../chrome.js';
import { withTriggerMenus } from '../triggers/triggers.js';

export type SlashMenuOptions = {
	/**
	 * The menu's markup and its words; it renders while `controller.isOpen`
	 * (without it, nothing shows). Keys and placement stay the plugin's. Keep
	 * its ARIA with `{@attach controller.popup}` on the list (name it) and
	 * `{...controller.option(index)}` on each row; in a `+`'s menu (while
	 * `controller.addition`), `{@attach controller.keys}` on the element that
	 * holds the keyboard (your field, or the menu itself: typing then edits
	 * the query).
	 */
	menu?: Snippet<[SlashMenuController]>;
};

/** The slash menu, drawn by your `menu` snippet. */
export const createSlashMenuPlugin =
	(options: SlashMenuOptions = {}): Plugin =>
	(edytor) => {
		const controller = createSlashMenuController(edytor);

		/**
		 * Measured in the overlay's frame, written after: the close of a `+`
		 * menu whose block is gone (a peer's or a command's delete), as the
		 * block menu does. The menu places itself by `controller.anchor`.
		 */
		const positionMenu = () => {
			const { addition } = controller;
			if (controller.isOpen && addition && !addition.block.isInTree)
				return () => controller.dismiss();
		};

		const plugin: InitializedPlugin = {
			onEdytorAttached: ({ node }) =>
				handleMenuEvents(
					edytor,
					node,
					// A grip's menu takes over (one menu at a time).
					() => {
						if (controller.addition) controller.close();
					},
					// A `+` offers its block: nothing is added until a row is picked.
					(event) => {
						event.preventDefault();
						controller.offer(event.detail);
						edytor.overlay.invalidate();
					},
					'[data-edytor-slash-menu-host]',
					// The selection as it was; a press in the editor then places its caret.
					() => controller.addition && controller.dismiss(false)
				)
		};
		// The `/` trigger, wired as a plugin's triggers are.
		return withTriggerMenus(
			edytor,
			plugin,
			[controller],
			() => ({
				move: controller.move,
				pick: controller.commands.length ? () => void controller.runSelected() : undefined,
				close: () => controller.dismiss()
			}),
			() =>
				mountChrome(
					edytor,
					options.menu,
					controller,
					() => controller.isOpen,
					{ name: 'edytor-slash-menu-host', zIndex: 50, measure: positionMenu },
					() => controller.dismiss(false)
				)
		);
	};
