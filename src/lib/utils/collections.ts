export const newSet = <T>(v?: Iterable<T> | null) => new Set<T>(v);
export const newMap = <K, V>(v?: Iterable<readonly [K, V]> | null) => new Map<K, V>(v);
export const isString = (v: unknown): v is string => typeof v === 'string';
export const entries = Object.entries;
export const keys = Object.keys;
export const isArr = Array.isArray;
export const min = Math.min;
export const max = Math.max;
