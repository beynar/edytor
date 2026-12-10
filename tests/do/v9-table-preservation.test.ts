/**
 * Phase 0 (9.1.1) Durable Object regression test:
 * Cross-room move (`moveBlocksBetweenRooms`) preserves:
 * 1. A v9 table with numeric `data.columns` widths (`[180, 220]`).
 * 2. An unmigrated v8 `{ id }` table with v9-added unlabelled rows & columns.
 */
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import {
	moveBlocksBetweenRooms,
	type DocumentRoom as Room,
	type MoveNamespace
} from '../../src/lib/cloudflare/index.js';
import { tableBlock, type JSONBlock, type JSONDoc } from '../../src/lib/crdt/index.js';
import { E, RawClient, readFacade } from './client';

declare global {
	namespace Cloudflare {
		interface Env {
			ROOM: DurableObjectNamespace<Room>;
		}
	}
}

const ns = () => env.ROOM as unknown as MoveNamespace;
const inRoom = <T>(room: string, fn: (r: Room) => T) =>
	runInDurableObject(env.ROOM.getByName(room), (r) => fn(r));
const roomJSON = (room: string): Promise<JSONDoc> =>
	inRoom(room, (r) => JSON.parse(JSON.stringify(readFacade(r.doc!, (f) => f.toJSON()))));

const collectTexts = (json: JSONDoc): string[] => {
	const out: string[] = [];
	const visit = (b: JSONBlock) => {
		const txt = (b.content ?? []).map((c) => ('text' in c ? c.text : '')).join('');
		if (txt) out.push(txt);
		for (const c of b.children ?? []) visit(c);
	};
	for (const b of json.children) visit(b);
	return out;
};

describe('Phase 0 (9.1.1): cross-room move preserves v9 numeric and mixed tables', () => {
	it('moves a v9 numeric-width table between rooms without losing cells', async () => {
		const src = `v9-tbl-src-${crypto.randomUUID()}`;
		const dst = `v9-tbl-dst-${crypto.randomUUID()}`;

		const srcDoc = E.createDocument({
			value: {
				children: [
					{ id: 'p0', type: 'paragraph', content: [{ text: 'keep' }] },
					{
						id: 'T1',
						type: 'table',
						data: { columns: [180, 220] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c11', type: 'tableCell', content: [{ text: 'A1' }] },
									{ id: 'c12', type: 'tableCell', content: [{ text: 'B1' }] }
								]
							},
							{
								id: 'r2',
								type: 'tableRow',
								children: [
									{ id: 'c21', type: 'tableCell', content: [{ text: 'A2' }] },
									{ id: 'c22', type: 'tableCell', content: [{ text: 'B2' }] }
								]
							}
						]
					}
				]
			},
			actor: { id: 'alice' }
		});

		const srcClient = await RawClient.connect(src, srcDoc.doc, {
			user: 'alice',
			replica: srcDoc.doc.clientID
		});
		await vi.waitFor(() => expect(srcClient.synced).toBe(true));
		await vi.waitFor(async () => expect(collectTexts(await roomJSON(src))).toContain('B2'));

		const dstDoc = E.createDocument({
			value: { children: [{ id: 'd0', type: 'paragraph', content: [{ text: 'dest' }] }] },
			actor: { id: 'bob' }
		});
		const dstClient = await RawClient.connect(dst, dstDoc.doc, {
			user: 'bob',
			replica: dstDoc.doc.clientID
		});
		await vi.waitFor(() => expect(dstClient.synced).toBe(true));

		const moved = await moveBlocksBetweenRooms(ns(), {
			from: src,
			to: dst,
			ids: ['T1'],
			dest: { parent: null, index: 1 }
		});
		expect(moved.status).toBe('applied');
		expect(collectTexts(await roomJSON(dst))).toEqual(['dest', 'A1', 'B1', 'A2', 'B2']);

		srcClient.close();
		dstClient.close();
		srcDoc.destroy();
		dstDoc.destroy();
	});

	it('moves an unmigrated v8 {id} table with v9-added row and column without losing cells', async () => {
		const src = `v9-mix-src-${crypto.randomUUID()}`;
		const dst = `v9-mix-dst-${crypto.randomUUID()}`;

		const srcDoc = E.createDocument({
			value: {
				children: [
					{ id: 'p0', type: 'paragraph', content: [{ text: 'keep' }] },
					{
						...tableBlock({
							cells: [
								['R1C1', 'R1C2'],
								['R2C1', 'R2C2']
							],
							widths: [140, 160]
						}),
						id: 'T1'
					}
				]
			},
			actor: { id: 'alice' }
		});

		// Reproduce v9 addTableRow + addTableColumn writes on an unmigrated v8 {id} table:
		// unlabelled cells + numeric width appended to data.columns (`[{id},{id},120]`).
		const rowsBefore = [...srcDoc.childrenIds('T1')];
		srcDoc.insertBlocks({ parent: 'T1', index: rowsBefore.length }, [
			{
				id: 'r3',
				type: 'tableRow',
				children: [
					{ id: 'c31', type: 'tableCell', content: [{ text: 'R3C1' }] },
					{ id: 'c32', type: 'tableCell', content: [{ text: 'R3C2' }] }
				]
			}
		]);
		const allRows = [...srcDoc.childrenIds('T1')];
		for (let i = 0; i < allRows.length; i++) {
			const rowId = allRows[i]!;
			srcDoc.insertBlocks({ parent: rowId, index: srcDoc.childrenIds(rowId).length }, [
				{ id: `c${i + 1}3`, type: 'tableCell', content: [{ text: `R${i + 1}C3` }] }
			]);
		}
		srcDoc.patchData('T1', [{ path: ['columns'], splice: [2, 0, 120] }]);

		const srcClient = await RawClient.connect(src, srcDoc.doc, {
			user: 'alice',
			replica: srcDoc.doc.clientID
		});
		await vi.waitFor(() => expect(srcClient.synced).toBe(true));
		await vi.waitFor(async () => expect(collectTexts(await roomJSON(src))).toContain('R3C3'));

		const dstDoc = E.createDocument({
			value: { children: [{ id: 'd0', type: 'paragraph', content: [{ text: 'dest' }] }] },
			actor: { id: 'bob' }
		});
		const dstClient = await RawClient.connect(dst, dstDoc.doc, {
			user: 'bob',
			replica: dstDoc.doc.clientID
		});
		await vi.waitFor(() => expect(dstClient.synced).toBe(true));

		const moved = await moveBlocksBetweenRooms(ns(), {
			from: src,
			to: dst,
			ids: ['T1'],
			dest: { parent: null, index: 1 }
		});
		expect(moved.status).toBe('applied');
		expect(collectTexts(await roomJSON(dst))).toEqual([
			'dest',
			'R1C1',
			'R1C2',
			'R1C3',
			'R2C1',
			'R2C2',
			'R2C3',
			'R3C1',
			'R3C2',
			'R3C3'
		]);

		srcClient.close();
		dstClient.close();
		srcDoc.destroy();
		dstDoc.destroy();
	});
});
