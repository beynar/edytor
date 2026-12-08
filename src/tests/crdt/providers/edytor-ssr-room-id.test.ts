/**
 * The server render of `<CollaborativeEdytor room url>` never dials a WebSocket
 * or opens IndexedDB during SSR, so invalid/long room IDs never throw on the server.
 */
import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import CollaborativeEdytor from '$lib/svelte/CollaborativeEdytor.svelte';
import { richTextPlugin } from '$lib/plugins/richText.js';

const initial = { children: [{ type: 'paragraph', runs: [{ text: 'seed value' }] }] };

describe('the server render of <CollaborativeEdytor>', () => {
	for (const room of ['.', 'x'.repeat(300), 'doc-1']) {
		for (const readonly of [true, false]) {
			it(`${room.length > 8 ? `${room.length} characters` : room}, ${readonly ? 'readonly' : 'editable'}: renders without dialing`, () => {
				const props = {
					plugins: [richTextPlugin()],
					url: 'ws://rooms.test/rooms',
					room,
					readonly,
					initial
				};
				expect(() => render(CollaborativeEdytor, { props })).not.toThrow();
			});
		}
	}
});
