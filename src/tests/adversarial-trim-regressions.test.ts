import { describe, expect, it } from 'vitest';
import { Y } from '$lib/crdt/engine.js';
import { applyDataPatches } from '$lib/utils/dataPatch.js';
import { readAwarenessEntries } from '$lib/crdt/protocols/awareness.js';
import { createEncoder, toUint8Array, writeVarUint, writeVarUint8Array } from '$lib/crdt/bin.js';
import { localTableExt } from '$lib/crdt/doc/tableOps.js';

describe('adversarial review regressions (CRDT / wire / dataPatch)', () => {
	it('C1: encoding multiple float64 and bigint64 values across buffer boundaries never aliases', () => {
		for (let pad = 65; pad < 115; pad++) {
			const a = new Y.Doc();
			a.clientID = 1;
			a.transact(() => {
				const root = a.get('x');
				root.setAttr('p', 'x'.repeat(pad));
				root.setAttr('a', [Math.PI, Math.E, 1.5, 2.5, 3.5, 4.5]);
				root.setAttr('b', [1n, 2n, 9007199254740993n, -42n]);
			});
			const b = new Y.Doc();
			Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
			expect(b.get('x').getAttr('a'), `pad=${pad}`).toEqual([Math.PI, Math.E, 1.5, 2.5, 3.5, 4.5]);
			expect(b.get('x').getAttr('b'), `pad=${pad}`).toEqual([1n, 2n, 9007199254740993n, -42n]);
		}
	});

	it('C3: decodeUpdate and mergeIdSets handle >130k structs without stack overflow', () => {
		const a = new Y.Doc();
		a.clientID = 1;
		a.transact(() => {
			const root = a.get('x');
			for (let i = 0; i < 135_000; i++) root.setAttr(`k${i}`, i);
		});
		const update = Y.encodeStateAsUpdate(a);
		const decoded = Y.decodeUpdate(update);
		expect(decoded.structs.length).toBeGreaterThanOrEqual(135_000);
	});

	it('H2: patchData rejects prototype pollution segments', () => {
		const before = ({} as Record<string, unknown>).polluted;
		expect(applyDataPatches({}, [{ path: ['__proto__', 'polluted'], value: 'yes' }])).toBeNull();
		expect(
			applyDataPatches({}, [{ path: ['constructor', 'prototype', 'polluted'], value: 'yes' }])
		).toBeNull();
		expect(({} as Record<string, unknown>).polluted).toBe(before);
	});

	it('M3: local table rowChildren hides unlisted column cells like CRDT', () => {
		const blocks = new Map<string, { d: Record<string, unknown> }>([
			['c1', { d: { column: 'colA' } }],
			['c2', { d: { column: 'colUnlisted' } }],
			['c3', { d: { column: 'colB' } }]
		]);
		const shown = localTableExt.rowChildren(
			{ columns: [{ id: 'colA' }, { id: 'colB' }] },
			['c1', 'c2', 'c3'],
			(id) => blocks.get(id) as never
		);
		expect(shown).toEqual(['c1', 'c3']);
	});

	it('M8: malformed huge varint counts fail fast without huge allocation', () => {
		const hugeAwareness = createEncoder();
		writeVarUint(hugeAwareness, 30_000_000);
		expect(() => readAwarenessEntries(toUint8Array(hugeAwareness))).toThrow();

		const hugeUpdate = createEncoder();
		writeVarUint(hugeUpdate, 2); // UPDATE_ENCODING
		writeVarUint(hugeUpdate, 1); // 1 client
		writeVarUint(hugeUpdate, 30_000_000); // 30M blocks in a 10-byte buffer
		expect(() => Y.decodeUpdate(toUint8Array(hugeUpdate))).toThrow();
	});

	it('L1 / Sol #15: invalid UTF-8 bytes in update throw instead of decoding U+FFFD', () => {
		const bad = createEncoder();
		writeVarUint(bad, 2); // UPDATE_ENCODING
		writeVarUint(bad, 1); // 1 client
		writeVarUint(bad, 1); // 1 block
		writeVarUint(bad, 1); // client id table new entry (client 0)
		writeVarUint(bad, 0); // clock 0
		writeVarUint(bad, 16 | 1); // item with parent name + content
		writeVarUint8Array(bad, new Uint8Array([0xff, 0xfe])); // invalid UTF-8 key
		const target = new Y.Doc();
		expect(() => Y.applyUpdate(target, toUint8Array(bad))).toThrow();
	});
});
