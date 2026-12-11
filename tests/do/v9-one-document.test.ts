/**
 * Phase 1 (9.2.0) Durable Object tests:
 * - `onLoad` accepts v9 `JsonDoc` (`runs`, `atom: true`, single-block `code`).
 * - `DocumentRoom.read()` returns canonical v9 `JsonDoc`, stripping
 *   pending mark-based `suggestionInsert`/`suggestionDelete` marks.
 * - A v9 `createCrdtBackend` client shares room `defaultSemantics` roles & mark edges.
 */
import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { attachRoom, type DocumentRoom as Room } from '../../src/lib/cloudflare/index.js';
import { needsV8JsonMigration } from '../../src/lib/crdt/v9/migrate-json.js';
import type { JSONDoc } from '../../src/lib/crdt/index.js';
import type { HookedRoom } from './worker';
import { E, RawClient } from './client';

declare global {
	namespace Cloudflare {
		interface Env {
			ROOM: DurableObjectNamespace<Room>;
			HOOKED: DurableObjectNamespace<HookedRoom>;
		}
	}
}

describe('Phase 1 (9.2.0): One Document — DocumentRoom v9 read/onLoad & client role parity', () => {
	it('seeds a fresh room from v9 JsonDoc in onLoad and reads back canonical v9 JsonDoc', async () => {
		const room = `hooked-v9-${crypto.randomUUID()}`;
		const stub = env.HOOKED.getByName(room);

		const v9 = await runInDurableObject(stub, (r) => r.read());
		expect(v9).toEqual({
			data: { title: 'V9 Seed' },
			children: [
				{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [{ text: 'Hello' }] },
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: 'Normal ' },
						{ text: 'bold', marks: { bold: true, textColor: '#e11d48' } },
						{ text: ' ' },
						{ text: 'docs', marks: { link: 'https://edytor.dev' } },
						{ atom: true, id: 'a1', type: 'mention', data: { id: 'u1', label: 'Ada' } }
					]
				},
				{
					id: 'b1',
					type: 'bullet',
					runs: [{ text: 'First bullet' }],
					children: [{ id: 'o1', type: 'ordered', runs: [{ text: 'Nested ordered' }] }]
				},
				{ id: 't1', type: 'todo', data: { checked: true }, runs: [{ text: 'Ship v10' }] },
				{
					id: 'c1',
					type: 'code',
					data: { language: 'ts' },
					runs: [{ text: 'const x = 1;\nconst y = 2;' }]
				},
				{
					id: 'tbl1',
					type: 'table',
					data: { columns: [{ id: 'colA', width: 200 }, { id: 'colB' }] },
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{
									id: 'cellA',
									type: 'tableCell',
									data: { column: 'colA' },
									runs: [{ text: 'A1' }]
								},
								{ id: 'cellB', type: 'tableCell', data: { column: 'colB' }, runs: [{ text: 'B1' }] }
							]
						}
					]
				}
			]
		});

		// Persists cleanly across DO eviction
		await evictDurableObject(stub);
		const afterEvict = await runInDurableObject(stub, (r) => r.read());
		expect(afterEvict).toEqual(v9);
	});

	it('strips legacy mark-based suggestions from DocumentRoom.read() and dissolves emptied 2-col layout', async () => {
		const room = `v9-parity-${crypto.randomUUID()}`;
		const stub = env.ROOM.getByName(room);
		const doc = E.createDocument({
			value: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						content: [
							{ text: 'Keep ' },
							{ text: 'old', marks: { suggestionDelete: 's1' } },
							{ text: 'new', marks: { suggestionInsert: 's1' } },
							{ text: ' end' }
						]
					},
					{
						id: 'cols1',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'col1',
								type: 'column',
								children: [{ id: 'cp1', type: 'paragraph', content: [{ text: 'Left' }] }]
							},
							{
								id: 'col2',
								type: 'column',
								children: [{ id: 'cp2', type: 'paragraph', content: [{ text: 'Right' }] }]
							}
						]
					}
				]
			},
			actor: { id: 'alice' }
		});

		const client = await RawClient.connect(room, doc.doc, {
			user: 'alice',
			replica: doc.doc.clientID
		});
		await vi.waitFor(async () => {
			const r = await runInDurableObject(stub, (inst) => inst.read());
			expect(r.children).toHaveLength(2);
		});

		// Room read() projects accepted base without leaked suggestion marks
		const roomV9 = await runInDurableObject(stub, (r) => r.read());
		expect(roomV9.children[0]).toEqual({
			id: 'p1',
			type: 'paragraph',
			runs: [{ text: 'Keep old end' }]
		});

		// Deleting the last block in col2 dissolves the 2-column layout identically in room.read()
		doc.facade.deleteBlocks(['cp2']);
		await vi.waitFor(async () => {
			const r = await runInDurableObject(stub, (inst) => inst.read());
			expect(r.children.map((b) => b.id)).toEqual(['p1', 'cp1']);
		});

		client.close();
		doc.destroy();
	});

	it('P1-2: DocumentRoom.read() returns canonical v9 JsonDoc when onLoad returned a v8 JSONDoc', async () => {
		const room = `v8-onload-${crypto.randomUUID()}`;
		const stub = env.ROOM.getByName(room);
		const legacyV8: JSONDoc = {
			data: { title: 'Legacy v8' },
			children: [
				{
					id: 'h1',
					type: 'heading',
					data: { level: 'h2' },
					content: [{ text: 'V8 Title' }]
				},
				{
					id: 'p1',
					type: 'paragraph',
					content: [
						{ text: 'Colored', marks: { color: '#e11d48', bold: true } },
						{ text: ' ' },
						{ text: 'docs', marks: { link: { href: 'https://edytor.dev' } as unknown as string } },
						{ text: ' ' },
						{ id: 'ieq1', type: 'inlineEquation', data: { expression: 'E = mc^2' } }
					]
				},
				{
					id: 'b1',
					type: 'bulleted-list-item',
					content: [{ text: 'Legacy bullet' }]
				},
				{
					id: 't1',
					type: 'todo-item',
					data: { checked: true },
					content: [{ text: 'Legacy todo' }]
				},
				{
					id: 'c1',
					type: 'code',
					data: { language: 'ts' },
					children: [
						{ id: 'cl1', type: 'codeLine', content: [{ text: 'const a = 1;' }] },
						{ id: 'cl2', type: 'codeLine', content: [{ text: 'const b = 2;' }] }
					]
				}
			]
		};

		const readDoc = await runInDurableObject(stub, async (_r, state) => {
			const attached = attachRoom({ ctx: state } as never, {
				tablePrefix: 'v8load_',
				onLoad: () => legacyV8
			});
			await state.blockConcurrencyWhile(async () => {});
			return attached.read();
		});

		expect(needsV8JsonMigration(readDoc)).toBe(false);
		expect(readDoc).toEqual({
			data: { title: 'Legacy v8' },
			children: [
				{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [{ text: 'V8 Title' }] },
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: 'Colored', marks: { textColor: '#e11d48', bold: true } },
						{ text: ' ' },
						{ text: 'docs', marks: { link: 'https://edytor.dev' } },
						{ text: ' ' },
						{ atom: true, id: 'ieq1', type: 'equation', data: { tex: 'E = mc^2' } }
					]
				},
				{ id: 'b1', type: 'bullet', runs: [{ text: 'Legacy bullet' }] },
				{ id: 't1', type: 'todo', data: { checked: true }, runs: [{ text: 'Legacy todo' }] },
				{
					id: 'c1',
					type: 'code',
					data: { language: 'ts' },
					runs: [{ text: 'const a = 1;\nconst b = 2;' }]
				}
			]
		});
	});
});
