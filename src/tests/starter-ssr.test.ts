/**
 * The starter registry item server-renders: the page (cover, icon, title, properties)
 * from its seed so SSR and hydration produce consistent markup.
 */
import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { StarterEditor } from '$registry/edytor/starter/index.js';
import type { JsonDoc } from '$lib/index.js';

const initial: JsonDoc = {
	data: {
		title: 'Server title',
		icon: { emoji: '🌱' },
		cover: { url: 'https://example.com/c.jpg', position: 30 },
		properties: { status: 'done' }
	},
	children: [{ type: 'paragraph', runs: [{ text: 'server text' }] }]
};
const properties = [
	{ id: 'status', name: 'Status', type: 'select' as const, options: [{ value: 'done' }] }
];

describe('the server render of <StarterEditor>', () => {
	it('renders with no props', () => {
		const { body } = render(StarterEditor);
		expect(body).toContain('data-edytor-starter');
	});
	it('renders the page from initial data', () => {
		const { body } = render(StarterEditor, { props: { initial, properties } });
		expect(body).toContain('Server title');
		expect(body).toContain('🌱');
		expect(body).toContain('https://example.com/c.jpg');
		expect(body).toContain('Status');
		// The add controls wait for the live mounted view.
		expect(body).not.toContain('data-edytor-starter-add-cover');
	});
	it('renders a date in the locale, the same text as the browser writes', () => {
		const dated: JsonDoc = {
			...initial,
			data: { ...initial.data, properties: { due: '2026-10-13', later: 'kept' } }
		};
		const schema = [
			{ id: 'due', name: 'Due', type: 'date' as const },
			{ id: 'later', name: 'Later', type: 'text' as const, hidden: true }
		];
		const english = render(StarterEditor, { props: { initial: dated, properties: schema } }).body;
		expect(english).toContain('<time datetime="2026-10-13">Oct 13, 2026</time>');
		expect(english).toContain('1 hidden property');
		const french = render(StarterEditor, {
			props: { initial: dated, properties: schema, locale: 'fr-FR' }
		}).body;
		expect(french).toContain('13 oct. 2026');
	});
	it('with a room, renders without dialing on SSR', () => {
		const { body } = render(StarterEditor, {
			props: { room: 'notes', initial: { ...initial, data: { title: 'Room title' } } }
		});
		expect(body).toContain('Room title');
	});
});
