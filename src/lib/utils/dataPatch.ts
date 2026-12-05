import { getOr } from '../utils.js';
import { cloneJsonSafe, isRecord } from './json.js';

type JsonObj = Record<string, unknown>;

export type DataPatchLike = {
	readonly path: readonly string[];
	readonly value?: unknown;
	readonly splice?: readonly [start: number, deleteCount?: number, ...items: unknown[]];
	readonly order?: readonly number[];
};

export const itemish = (s: string) => /^~[a-z]/.test(s);
export const keySegment = (k: string) => (k.startsWith('~') ? `~0${k.slice(1)}` : k);
export const segmentKey = (s: string) => (s.startsWith('~0') ? `~${s.slice(2)}` : s);

const idxOf = (k: string) => (/^(0|[1-9]\d*)$/.test(k) ? Number(k) : -1);
const BAD_KEY = new Set(['__proto__', 'constructor', 'prototype']);
const synthIds = (arr: readonly unknown[]) => arr.map((_, i) => `~i${i}`);
const isIdx = (i: number, max: number) => Number.isInteger(i) && i >= 0 && i < max;

const walkPath = (
	start: unknown,
	path: readonly string[],
	end: number,
	create: boolean,
	resolve: (arr: unknown[], seg: string) => number = (_, s) =>
		itemish(s) ? Number(s.slice(2)) : idxOf(s)
): unknown => {
	let cur = start;
	for (let i = 0; i < end; i++) {
		const seg = path[i]!;
		if (Array.isArray(cur)) {
			const n = resolve(cur, seg);
			if (!isIdx(n, cur.length)) return null;
			cur = cur[n];
		} else if (isRecord(cur)) {
			const k = segmentKey(seg);
			if (BAD_KEY.has(k)) return null;
			if (cur[k] === undefined) {
				if (!create) return undefined;
				cur[k] = {};
			}
			cur = cur[k];
		} else return null;
	}
	return cur;
};

/** Return synthetic item ids (`~i0`, `~i1`, ...) for the array at `path` inside `data`, or `[]`. */
export const arrayItemIds = (data: JsonObj | undefined, path: readonly string[]): string[] => {
	const cur = walkPath(data, path, path.length, false);
	return Array.isArray(cur) ? synthIds(cur) : [];
};

/** Apply plain JSON `patches` to a clone of `data`, or `null` when a patch fits no value. */
export const applyDataPatches = (
	data: JsonObj,
	patches: readonly DataPatchLike[]
): JsonObj | null => {
	let root: JsonObj = isRecord(data) ? cloneJsonSafe(data) : {};
	const itemIdsMap = new WeakMap<unknown[], string[]>();
	const idsOf = (arr: unknown[]): string[] => getOr(itemIdsMap, arr, () => synthIds(arr));
	const resolveIdx = (arr: unknown[], seg: string): number =>
		itemish(seg) ? idsOf(arr).indexOf(seg) : idxOf(seg);
	const walk = (path: readonly string[], end: number, create: boolean): unknown =>
		walkPath(root, path, end, create, resolveIdx);

	for (const p of patches) {
		const { path, value, splice, order } = p;
		if (splice !== undefined || order !== undefined) {
			const cur = walk(path, path.length, false);
			if (!Array.isArray(cur)) return null;
			const ids = idsOf(cur);
			if (splice !== undefined) {
				const [start, del, ...items] = splice;
				if (!isIdx(start, cur.length + 1)) return null;
				const count = del === undefined ? cur.length - start : del;
				if (!Number.isInteger(count) || count < 0) return null;
				cur.splice(start, count, ...items.map((x) => cloneJsonSafe(x)));
				ids.splice(start, count, ...items.map(() => ''));
			} else {
				if (
					order!.length !== cur.length ||
					new Set(order).size !== cur.length ||
					order!.some((i) => !isIdx(i, cur.length))
				)
					return null;
				cur.splice(0, cur.length, ...order!.map((i) => cur[i]));
				ids.splice(0, ids.length, ...order!.map((i) => ids[i]!));
			}
			continue;
		}
		if (!path.length) {
			if (value === undefined) root = {};
			else if (isRecord(value)) root = cloneJsonSafe(value);
			else return null;
			continue;
		}
		const cur = walk(path, path.length - 1, value !== undefined);
		if (cur === undefined) continue;
		if (cur === null) return null;
		const last = path[path.length - 1]!;
		if (Array.isArray(cur)) {
			const ids = idsOf(cur);
			const n = resolveIdx(cur, last);
			if (n < 0) {
				if (value === undefined && itemish(last)) continue;
				return null;
			}
			if (value === undefined) {
				if (n < cur.length) {
					cur.splice(n, 1);
					ids.splice(n, 1);
				}
			} else if (n <= cur.length) {
				cur[n] = cloneJsonSafe(value);
				if (n === ids.length) ids.push('');
			} else return null;
		} else if (isRecord(cur)) {
			const k = segmentKey(last);
			if (BAD_KEY.has(k)) return null;
			if (value === undefined) delete cur[k];
			else cur[k] = cloneJsonSafe(value);
		} else return null;
	}
	return root;
};
