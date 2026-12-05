/**
 * `<Edytor>` and `<CollaborativeEdytor>` render on the server in any SvelteKit
 * route without requiring an `onMount` guard or disabling SSR.
 */
import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import Edytor from '$lib/svelte/Edytor.svelte';
import CollaborativeEdytor from '$lib/svelte/CollaborativeEdytor.svelte';
import { codePlugin, richTextPlugin, tablePlugin } from '$lib/index.js';
import type { JsonDoc } from '$lib/core/types.js';

const initial: JsonDoc = {
	children: [
		{ type: 'heading', data: { level: 1 }, runs: [{ text: 'Meeting notes' }] },
		{ type: 'paragraph', runs: [{ text: 'server text' }] }
	]
};

describe('the server render of <Edytor> and <CollaborativeEdytor>', () => {
	it('renders <Edytor> with no props', () => {
		const { body } = render(Edytor);
		expect(body).toContain('<div');
	});

	it('renders <Edytor> with initial content and plugins', () => {
		for (const plugins of [
			[richTextPlugin(), tablePlugin()],
			[richTextPlugin(), codePlugin()]
		]) {
			const { body } = render(Edytor, {
				props: { initial, plugins, class: 'ssr-editor', 'aria-label': 'Notes' }
			});
			expect(body).toContain('ssr-editor');
			expect(body).toContain('aria-label="Notes"');
		}
	});

	it('renders <CollaborativeEdytor> with a room on the server without throwing', () => {
		const { body } = render(CollaborativeEdytor, {
			props: {
				room: 'notes',
				url: 'wss://rooms.test/rooms',
				initial,
				plugins: [richTextPlugin(), codePlugin()],
				class: 'ssr-collab'
			}
		});
		expect(body).toContain('ssr-collab');
	});
});
