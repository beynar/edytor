import { describe, expect, it } from 'vitest';
import { Y } from '$lib/crdt/engine.js';
import { createDocument } from '$lib/crdt/document.js';
import { createLocalDocument } from '$lib/local/document.js';
import { applyDataPatches } from '$lib/utils/dataPatch.js';
import { readAwarenessEntries } from '$lib/crdt/protocols/awareness.js';
import { createEncoder, toUint8Array, writeVarUint, writeVarUint8Array } from '$lib/crdt/bin.js';
import { localTableExt } from '$lib/crdt/doc/tableOps.js';
import { blockDir } from '$lib/surface/attributes.js';
import { createAnnouncer } from '$lib/session/announcer.svelte.js';
import type { JSONBlock } from '$lib/utils/json.js';

const para = (id: string, text = id, children?: JSONBlock[]): JSONBlock => ({
	id,
	type: 'paragraph',
	data: {},
	content: [{ text }],
	...(children ? { children } : {})
});

describe('adversarial review regressions (Fable 5.2 & Sol 6.2)', () => {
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

	it('C2: local undo after cross-parent move, split, merge, and keepChildren delete keeps parent pointers exact', () => {
		// Move + undo + move to root
		{
			const doc = createLocalDocument();
			doc.sync({ children: [para('a', 'a', [para('c')]), para('b')] });
			doc.facade.moveBlocks(['c'], { parent: 'b', index: 0 });
			doc.history.undo();
			doc.facade.moveBlocks(['c'], { parent: null, index: 0 });
			expect(doc.facade.order()).toEqual(['c', 'a', 'b']);
			expect(doc.facade.toJSON().children.map((x) => x.id)).toEqual(['c', 'a', 'b']);
			expect(doc.facade.childrenIds('a')).toEqual([]);
			doc.destroy();
		}

		// Delete with keepChildren + undo + delete child
		{
			const doc = createLocalDocument();
			doc.sync({ children: [para('a', 'a', [para('c')]), para('b')] });
			doc.facade.deleteBlock('a', { keepChildren: true });
			doc.history.undo();
			doc.facade.deleteBlock('c');
			expect(doc.facade.order()).toEqual(['a', 'b']);
			expect(doc.facade.childSlots('a')).toEqual([]);
			doc.destroy();
		}

		// Merge with children + undo + delete child
		{
			const doc = createLocalDocument();
			doc.sync({ children: [para('a'), para('b', 'b', [para('c')])] });
			doc.facade.mergeBackward('b');
			doc.history.undo();
			doc.facade.deleteBlock('c');
			expect(doc.facade.order()).toEqual(['a', 'b']);
			expect(doc.facade.childSlots('b')).toEqual([]);
			doc.destroy();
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

	it('H1: local undo preserves untracked data writes (e.g. uploaded image src)', () => {
		const doc = createLocalDocument();
		doc.sync({ children: [{ id: 'img', type: 'image', data: {}, content: [{ text: '' }] }] });
		// Tracked user edit: alt text
		doc.transact(() => {
			doc.facade.patchData('img', [{ path: ['alt'], value: 'Sunset' }]);
		}, doc.transaction);
		doc.history.stopCapturing();
		// Untracked background write: upload completes with src
		doc.transact(
			() => {
				doc.facade.patchData('img', [{ path: ['src'], value: 'https://cdn.test/a.png' }]);
			},
			{ untracked: true }
		);
		expect(doc.facade.blockDataOf('img')).toEqual({
			alt: 'Sunset',
			src: 'https://cdn.test/a.png'
		});
		// Undo tracked alt edit: src MUST survive!
		doc.history.undo();
		expect(doc.facade.blockDataOf('img')).toEqual({ src: 'https://cdn.test/a.png' });
		// Redo brings alt back without losing src!
		doc.history.redo();
		expect(doc.facade.blockDataOf('img')).toEqual({
			alt: 'Sunset',
			src: 'https://cdn.test/a.png'
		});
		doc.destroy();
	});

	it('H2: patchData rejects prototype pollution segments', () => {
		const before = ({} as Record<string, unknown>).polluted;
		expect(applyDataPatches({}, [{ path: ['__proto__', 'polluted'], value: 'yes' }])).toBeNull();
		expect(
			applyDataPatches({}, [{ path: ['constructor', 'prototype', 'polluted'], value: 'yes' }])
		).toBeNull();
		expect(({} as Record<string, unknown>).polluted).toBe(before);
	});

	it('Sol #4: retyping a parent to a void kind promotes its children after it', () => {
		const doc = createLocalDocument({ semantics: { roles: { image: { void: true } } } });
		doc.sync({ children: [para('a', 'a', [para('c')]), para('b')] });
		doc.facade.setBlockType('a', 'image');
		expect(doc.facade.toJSON().children.map((x) => x.id)).toEqual(['a', 'c', 'b']);
		expect(doc.facade.childrenIds('a')).toEqual([]);
		doc.destroy();
	});

	it('Sol #5: duplicate IDs in seed keep the first block and skip collisions', () => {
		const doc = createLocalDocument();
		doc.sync({ children: [para('dup', 'first'), para('dup', 'second'), para('ok', 'ok')] });
		expect(doc.facade.toJSON().children).toEqual([
			{ id: 'dup', type: 'paragraph', data: {}, content: [{ text: 'first' }] },
			{ id: 'ok', type: 'paragraph', data: {}, content: [{ text: 'ok' }] }
		]);
		doc.destroy();
	});

	it('Sol #11: retyping to a lines island emits child meta and order updates', () => {
		const doc = createLocalDocument({
			semantics: {
				roles: { code: { island: true, lines: true } },
				defaultChild: { code: 'codeLine' }
			}
		});
		doc.sync({ children: [para('p', 'p', [para('c', 'c', [para('gc')])])] });
		const changes: Parameters<Parameters<typeof doc.facade.onChange>[0]>[0][] = [];
		doc.facade.onChange((ch) => changes.push(ch));
		doc.facade.setBlockType('p', 'code');
		expect(changes.length).toBe(1);
		expect(changes[0]!.meta.get('c')?.type).toBe('codeLine');
		expect(changes[0]!.order.get('c')).toEqual([]);
		doc.destroy();
	});

	it('Sol #13: inserting a deep nested subtree emits only the subtree root in added', () => {
		const doc = createLocalDocument();
		doc.sync({ children: [para('root')] });
		const changes: Parameters<Parameters<typeof doc.facade.onChange>[0]>[0][] = [];
		doc.facade.onChange((ch) => changes.push(ch));
		let leaf: JSONBlock = para('n49');
		for (let i = 48; i >= 0; i--) leaf = para(`n${i}`, `n${i}`, [leaf]);
		doc.facade.insertBlocks({ parent: null, index: 1 }, [leaf]);
		expect(changes.length).toBe(1);
		expect([...changes[0]!.added.keys()]).toEqual(['n0']);
		doc.destroy();
	});

	it('Sol #14: append ranks stay O(log N) length instead of growing linearly', () => {
		const doc = createLocalDocument();
		const children = Array.from({ length: 10_000 }, (_, i) => para(`b${i}`, ''));
		doc.sync({ children });
		const slots = doc.facade.childSlots(null);
		expect(slots.length).toBe(10_000);
		expect(slots[slots.length - 1]!.rank.length).toBeLessThanOrEqual(6);
		for (let i = 1; i < slots.length; i++) {
			expect(slots[i - 1]!.rank < slots[i]!.rank).toBe(true);
		}
		doc.destroy();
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

	it('M6: local doc._transaction is cleared before onChange listeners run', () => {
		const doc = createLocalDocument();
		doc.sync({ children: [para('a')] });
		let txDuringChange: unknown = 'unset';
		doc.facade.onChange(() => {
			txDuringChange = (doc.doc as { _transaction: unknown })._transaction;
		});
		doc.facade.insertText('a', 0, 'x');
		expect(txDuringChange).toBeNull();
		doc.destroy();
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

	it('local and CRDT parity: repeated move/split/merge/delete/undo sequence stays identical', () => {
		const initial = { children: [para('a', 'hello', [para('a1', 'one')]), para('b', 'world')] };
		const local = createLocalDocument();
		const crdt = createDocument();
		local.sync(initial);
		crdt.sync(initial);

		const run = (d: typeof local | typeof crdt) => {
			d.transact(() => d.facade.moveBlocks(['a1'], { parent: 'b', index: 0 }), d.transaction);
			d.history.stopCapturing();
			d.transact(() => d.facade.splitBlock('b', 2, 'b2'), d.transaction);
			d.history.stopCapturing();
			d.history.undo();
			d.history.undo();
			d.transact(() => d.facade.moveBlocks(['a1'], { parent: null, index: 0 }), d.transaction);
		};
		run(local);
		run(crdt);
		expect(local.facade.toJSON()).toEqual(crdt.facade.toJSON());
		local.destroy();
		crdt.destroy();
	});

	it('grouped local undo handles Object.prototype keys like toString cleanly', () => {
		const doc = createLocalDocument();
		doc.sync({ children: [para('a')] });
		// Two patches within the same capture window (grouped into one undo step)
		doc.transact(() => {
			doc.facade.patchData('a', [{ path: ['alt'], value: 'v1' }]);
		}, doc.transaction);
		doc.transact(() => {
			doc.facade.patchData('a', [{ path: ['toString'], value: 'custom' }]);
		}, doc.transaction);
		expect(doc.facade.blockDataOf('a')).toEqual({ alt: 'v1', toString: 'custom' });
		doc.history.undo();
		expect(doc.facade.blockDataOf('a')).toEqual({});
		expect(Object.hasOwn(doc.facade.blockDataOf('a'), 'toString')).toBe(false);
		doc.destroy();
	});

	it('blockDir preserves exact Unicode RTL script classification', () => {
		expect(blockDir('\u{1EE00}')).toBe('rtl'); // Arabic Mathematical Alef
		expect(blockDir('\u{10EC2}')).toBe('rtl'); // Arabic Extended-C letter
		expect(blockDir('\u0640')).toBe('ltr'); // Arabic Tatweel (Script=Common, matches master)
		expect(blockDir('שלום')).toBe('rtl');
		expect(blockDir('hello')).toBe('ltr');
		expect(blockDir('12345')).toBeNull();
	});

	it('Announcer message and serial remain writable', () => {
		const announcer = createAnnouncer({} as never);
		announcer.message = 'Moved up';
		announcer.serial = 42;
		expect(announcer.message).toBe('Moved up');
		expect(announcer.serial).toBe(42);
	});
});
