import { describe, expect, it } from 'vitest';
import { jsonEquals } from '$lib/utils/json.js';

describe('jsonEquals matches JSON.stringify semantics where they matter', () => {
	it('treats key order and undefined-valued keys as no difference', () => {
		expect(jsonEquals({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
		expect(jsonEquals({ a: 1, b: undefined }, { a: 1 })).toBe(true);
		expect(jsonEquals({ a: 1 }, { a: 1, b: 2 })).toBe(false);
		expect(jsonEquals({ a: 1 }, { a: 2 })).toBe(false);
		expect(jsonEquals({ a: null }, {})).toBe(false); // null is a real JSON value
	});

	it('compares nested structures and arrays deeply', () => {
		expect(
			jsonEquals(
				{ b: 'blk', a: { i: { c: 3, k: 7 }, a: -1 } },
				{ a: { a: -1, i: { k: 7, c: 3 } }, b: 'blk' }
			)
		).toBe(true);
		expect(jsonEquals([1, [2, { x: 'y' }]], [1, [2, { x: 'y' }]])).toBe(true);
		expect(jsonEquals([1, 2], [2, 1])).toBe(false);
		expect(jsonEquals({ a: { i: null } }, { a: {} })).toBe(false);
	});
});
