import type { DataPatch } from './data.js';
import { itemish, keySegment, segmentKey } from '../utils/dataPatch.js';
import { isRecord as isObject, jsonEquals } from '../utils/json.js';
import { getOr } from '../utils.js';

type Json = Record<string, unknown>;
/** A plain JSON copy (proxies included), or `undefined`. */
const plain = (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

type Op = Omit<DataPatch, 'path'> & { at?: string };
type Mutator = (n: number, args: unknown[], was: unknown[], out: unknown) => Op | Op[];

/** The items of `now` that differ from `was`, as writes of those items. */
const changed: Mutator = (_, __, was, now) =>
	(now as unknown[]).flatMap((value, i) =>
		jsonEquals(value, was[i]) ? [] : [{ at: `${i}`, value }]
	);

/**
 * Each array mutator as the patches of the array (or of its items `at`),
 * from its length `n`, the call's `args`, the array `was` and the result `out`.
 */
const MUTATORS: Record<string, Mutator> = {
	push: (n, args) => ({ splice: [n, 0, ...args] }),
	pop: (n) => ({ splice: [Math.max(n - 1, 0), n && 1] }),
	shift: () => ({ splice: [0, 1] }),
	unshift: (_, args) => ({ splice: [0, 0, ...args] }),
	splice: (n, [start, , ...items], _, out) => {
		const s = Math.trunc(Number(start)) || 0;
		return { splice: [s < 0 ? Math.max(n + s, 0) : Math.min(s, n), (out as []).length, ...items] };
	},
	sort: (n, [cmp], was) => {
		const by =
			typeof cmp === 'function'
				? (cmp as (a: unknown, b: unknown) => number)
				: (a: unknown, b: unknown) => (`${a}` < `${b}` ? -1 : `${a}` > `${b}` ? 1 : 0);
		return { order: Array.from({ length: n }, (_, i) => i).sort((a, b) => by(was[a], was[b])) };
	},
	reverse: (n) => ({ order: Array.from({ length: n }, (_, i) => n - 1 - i) }),
	fill: changed,
	copyWithin: changed
};

export const propsProxy = <T extends object = Json>(
	read: () => Json,
	write: (ops: DataPatch[]) => void,
	ids: (path: readonly string[]) => string[] = () => []
): T => {
	const cache = new Map<string, object>();
	let seen: unknown;
	const known = new Map<string, string[]>();
	const idsOf = (path: readonly string[]): string[] => {
		const now = read();
		if (now !== seen) {
			seen = now;
			known.clear();
		}
		return getOr(known, JSON.stringify(path), () => ids(path));
	};
	const at = (path: readonly string[]): unknown =>
		path.reduce<unknown>(
			(v, k, n) =>
				itemish(k)
					? Array.isArray(v)
						? v[idsOf(path.slice(0, n)).indexOf(k)]
						: undefined
					: v !== null && typeof v === 'object'
						? (v as Json)[segmentKey(k)]
						: undefined,
			read()
		);
	const put = (path: string[], value: unknown) => {
		const next = plain(value);
		if (!jsonEquals(at(path), next)) write([{ path, ...(next !== undefined && { value: next }) }]);
	};
	const wrap = (path: string[], v: unknown): unknown =>
		Array.isArray(v) || isObject(v) ? proxy(path, Array.isArray(v)) : v;

	const proxy = (path: string[], array: boolean): object =>
		getOr(cache, `${array ? '[' : '{'}${JSON.stringify(path)}`, () => {
			const current = (): Json | unknown[] => {
				const v = at(path);
				return array ? (Array.isArray(v) ? v : []) : isObject(v) ? v : {};
			};
			const child = (k: string) => [...path, (array && idsOf(path)[Number(k)]) || keySegment(k)];
			const items = () => (current() as unknown[]).map((v, i) => wrap(child(`${i}`), v));
			const own = (k: string) => Object.hasOwn(current(), k);
			const made: object = new Proxy(array ? [] : {}, {
				get(target, k) {
					if (typeof k === 'symbol')
						return array && k === Symbol.iterator
							? () => items()[Symbol.iterator]()
							: Reflect.get(target, k);
					if (array && k === 'length') return (current() as unknown[]).length;
					if (own(k)) return wrap(child(k), (current() as Json)[k]);
					if (array && Object.hasOwn(MUTATORS, k))
						return (...args: unknown[]) => {
							const was = plain(current()) as unknown[];
							const next = [...was];
							args = args.map((a) => (a !== null && typeof a === 'object' ? plain(a) : a));
							const out = (
								(Array.prototype as unknown as Json)[k] as (...a: unknown[]) => unknown
							).apply(next, args);
							if (!jsonEquals(was, next))
								write(
									[MUTATORS[k]!(was.length, args, was, out)]
										.flat()
										.map(({ at, ...op }) => ({ ...op, path: at ? [...path, at] : path }))
								);
							return out === next ? made : out;
						};
					const method = array ? (Array.prototype as unknown as Json)[k] : undefined;
					return typeof method === 'function'
						? (...args: unknown[]) => method.apply(items(), args)
						: Reflect.get(target, k);
				},
				set(_, k, value) {
					if (typeof k === 'symbol') return false;
					if (array && k === 'length') {
						const n = (current() as unknown[]).length;
						write([
							{
								path,
								splice: [
									Math.min(value, n),
									Math.max(n - value, 0),
									...Array(Math.max(value - n, 0)).fill(null)
								]
							}
						]);
					} else put([...path, keySegment(k)], value);
					return true;
				},
				deleteProperty(_, k) {
					if (typeof k === 'symbol') return false;
					if (own(k)) put([...path, keySegment(k)], undefined);
					return true;
				},
				has: (target, k) => (typeof k === 'string' && own(k)) || Reflect.has(target, k),
				ownKeys: () => [...Object.keys(current()), ...(array ? ['length'] : [])],
				getOwnPropertyDescriptor(target, k) {
					if (array && k === 'length')
						return (
							Reflect.getOwnPropertyDescriptor(target, k) && {
								value: (current() as unknown[]).length,
								writable: true,
								enumerable: false,
								configurable: false
							}
						);
					return typeof k === 'string' && own(k)
						? {
								value: wrap(child(k), (current() as Json)[k]),
								writable: true,
								enumerable: true,
								configurable: true
							}
						: undefined;
				}
			});
			return made;
		});
	return proxy([], false) as T;
};
