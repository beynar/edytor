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

/** Return synthetic item ids (`~i0`, `~i1`, ...) for the array at `path` inside `data`, or `[]`. */
export const arrayItemIds = (data: JsonObj | undefined, path: readonly string[]): string[] => {
	let cur: unknown = data;
	for (const seg of path) {
		if (Array.isArray(cur)) {
			const i = itemish(seg) ? Number(seg.slice(2)) : idxOf(seg);
			if (!Number.isInteger(i) || i < 0 || i >= cur.length) return [];
			cur = cur[i];
		} else if (isRecord(cur)) cur = cur[segmentKey(seg)];
		else return [];
	}
	return Array.isArray(cur) ? cur.map((_, i) => `~i${i}`) : [];
};

/** Apply plain JSON `patches` to a clone of `data`, or `null` when a patch fits no value. */
export const applyDataPatches = (
	data: JsonObj,
	patches: readonly DataPatchLike[]
): JsonObj | null => {
	let root: JsonObj = isRecord(data) ? cloneJsonSafe(data) : {};
	const itemIdsMap = new WeakMap<unknown[], string[]>();
	const idsOf = (arr: unknown[]): string[] => {
		let ids = itemIdsMap.get(arr);
		if (!ids) itemIdsMap.set(arr, (ids = arr.map((_, i) => `~i${i}`)));
		return ids;
	};
	const resolveIdx = (arr: unknown[], seg: string): number =>
		itemish(seg) ? idsOf(arr).indexOf(seg) : idxOf(seg);

	for (const p of patches) {
		const { path, value, splice, order } = p;
		if (splice !== undefined || order !== undefined) {
			let cur: unknown = root;
			for (const seg of path) {
				if (Array.isArray(cur)) {
					const i = resolveIdx(cur, seg);
					if (i < 0 || i >= cur.length) return null;
					cur = cur[i];
				} else if (isRecord(cur)) {
					cur = cur[segmentKey(seg)];
				} else return null;
			}
			if (!Array.isArray(cur)) return null;
			const ids = idsOf(cur);
			if (splice !== undefined) {
				const [start, del, ...items] = splice;
				if (!Number.isInteger(start) || start < 0 || start > cur.length) return null;
				const count = del === undefined ? cur.length - start : del;
				if (!Number.isInteger(count) || count < 0) return null;
				cur.splice(start, count, ...items.map((x) => cloneJsonSafe(x)));
				ids.splice(start, count, ...items.map(() => ''));
			} else if (order !== undefined) {
				if (order.length !== cur.length) return null;
				const seen = new Set<number>();
				const next: unknown[] = [];
				const nextIds: string[] = [];
				for (const i of order) {
					if (!Number.isInteger(i) || i < 0 || i >= cur.length || seen.has(i)) return null;
					seen.add(i);
					next.push(cur[i]);
					nextIds.push(ids[i]!);
				}
				cur.splice(0, cur.length, ...next);
				ids.splice(0, ids.length, ...nextIds);
			}
			continue;
		}
		if (!path.length) {
			if (value === undefined) root = {};
			else if (isRecord(value)) root = cloneJsonSafe(value);
			else return null;
			continue;
		}
		let cur: unknown = root;
		for (let i = 0; i < path.length - 1; i++) {
			const seg = path[i]!;
			if (Array.isArray(cur)) {
				const n = resolveIdx(cur, seg);
				if (n < 0 || n >= cur.length) return null;
				cur = cur[n];
			} else if (isRecord(cur)) {
				const k = segmentKey(seg);
				const next = cur[k];
				if (next === undefined) {
					if (value === undefined) {
						cur = null;
						break;
					}
					cur[k] = {};
				}
				cur = cur[k];
			} else return null;
		}
		if (cur === null) continue;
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
			if (value === undefined) delete cur[k];
			else cur[k] = cloneJsonSafe(value);
		} else return null;
	}
	return root;
};
