import { expect, test } from 'vitest';
import { createLocalBackend, portsOf } from '../../lib/core/local.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { indexOf } from '../../lib/crdt/text/runs.js';
import { asEngineDoc } from '../../lib/crdt/structs.js';

// Count retained steps, open frames, encoded bytes and work on a fixed-size
// edit. Wall-clock time and heap samples belong to the separate benchmark.
const count = Number(import.meta.env.EDYTOR_ENDURANCE_STEPS ?? 320);
for (const kind of ['local', 'crdt']) {
	test(kind + ' bounds history and append work as the document widens', () => {
		expect(Number.isInteger(count) && count > 200).toBe(true);
		const exercise = (width: number) => {
			const options = {
				initial: {
					children: Array.from({ length: width }, (_, i) => ({ id: 'p' + i, type: 'paragraph' }))
				}
			};
			const crdt = kind === 'crdt' ? createCrdtBackend(options) : null;
			const b = crdt ?? createLocalBackend(options);
			const index = crdt && indexOf(asEngineDoc(crdt.ydoc));
			const debug = index?.debug;
			if (kind === 'crdt') expect(debug).toBeDefined();
			try {
				const initial = crdt?.encodeState().byteLength ?? 0;
				b.textOf('p0');
				debug?.reset();
				let mid = 0;
				for (let i = 0; i < count; i++) {
					b.stopCapturing();
					const change = b.commit([{ op: 'splice', block: 'p0', offset: i, del: 0, ins: 'x' }]);
					expect(change?.dirty.size).toBe(1);
					expect(b.textOf('p0').length).toBe(i + 1);
					if (crdt && i + 1 === Math.floor(count / 2))
						mid = crdt.encodeState().byteLength - initial;
				}
				const work = debug && [
					debug.folds,
					debug.foldedPairs,
					debug.foldedStructs,
					debug.placements,
					debug.itemsWalked,
					debug.recomputes
				];
				if (crdt && debug) {
					const state = crdt.encodeState();
					const bytes = state.byteLength - initial;
					// An append extends one stream. Keep a little headroom for varint boundaries.
					expect(bytes).toBeLessThanOrEqual(count + 64);
					expect(bytes - mid).toBeLessThanOrEqual(Math.ceil(count / 2) + 16);
					expect(debug.folds).toBeLessThanOrEqual(2 * count);
					expect(debug.foldedPairs).toBeLessThanOrEqual(2 * count);
					expect(debug.foldedStructs).toBeLessThanOrEqual(count);
					expect(debug.placements).toBe(0);
					expect(debug.itemsWalked).toBeLessThanOrEqual(count);
					expect(debug.recomputes).toBeLessThanOrEqual(count);
					expect(debug.frames).toBe(0);
					expect(debug.recomputed).toEqual(new Set(['p0']));
					const cold = createCrdtBackend();
					try {
						cold.applyUpdate(state);
						cold.applyUpdate(state, 'remote');
						expect(cold.textOf('p0')).toBe('x'.repeat(count));
						expect(cold.children(null)).toHaveLength(width);
					} finally {
						cold.destroy();
					}
				}
				const [undo, redo] = portsOf(b).draft as unknown[][];
				expect(undo).toHaveLength(200);
				expect(redo).toHaveLength(0);
				for (let i = 0; i < 200; i++) expect(b.undo()).toBeTruthy();
				expect(b.canUndo()).toBe(false);
				expect(b.textOf('p0')).toBe('x'.repeat(count - 200));
				expect(redo).toHaveLength(200);
				for (let i = 0; i < 200; i++) expect(b.redo()).toBeTruthy();
				expect(b.textOf('p0')).toBe('x'.repeat(count));
				expect(b.canRedo()).toBe(false);
				expect(debug?.frames ?? 0).toBe(0);
				return work;
			} finally {
				b.destroy();
			}
		};
		const narrow = exercise(4);
		expect(exercise(1024)).toEqual(narrow);
	});
}
