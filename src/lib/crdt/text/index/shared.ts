import { cloneJsonSafe } from '../../../utils/json.js';
import type { EngineNode } from '../../engine-api.js';
import type { BlockId, BlockRec } from '../../placement/model.js';
import { CONTENT, DATA, DATA_LEAF_PREFIX, ID, LAST_CHANGED_ATTR, TYPE } from '../../schema.js';
import type { ContentRun, DisplayRoles } from '../runs.js';
import type { IndexFacts, SelfChecks } from './build.js';
import { getOr } from '../../../utils.js';

export const ENTRY_FACET = '';
export const CONTENT_ATTR = '#content';
export const SEQ_FACET = '#seq';
export const DATA_SEQ_FACET = '#data';

export type Facet = 'content' | 'structure' | 'seq' | 'meta' | 'ignore';

export const facetOf = (attr: string): Facet =>
	attr === CONTENT
		? 'content'
		: attr === SEQ_FACET
			? 'seq'
			: attr === DATA_SEQ_FACET || attr === LAST_CHANGED_ATTR
				? 'ignore'
				: attr === ID || attr === TYPE || attr === DATA || attr.startsWith(DATA_LEAF_PREFIX)
					? 'meta'
					: 'structure';

export const dataOf = (rec: BlockRec): Record<string, unknown> | undefined =>
	rec.data == null ? undefined : (cloneJsonSafe(rec.data) as Record<string, unknown>);

export const typeAttr = (node: EngineNode): string => {
	const type = node.getAttr(TYPE);
	return typeof type === 'string' ? type : 'unknown';
};

export const runEquals = (a: ContentRun, b: ContentRun): boolean =>
	a === b ||
	(a.kind === b.kind &&
		(a.kind === 'text'
			? a.text === (b as typeof a).text && a.marks === (b as typeof a).marks
			: a.id === (b as typeof a).id &&
				a.type === (b as typeof a).type &&
				a.data === (b as typeof a).data));

export const EMPTY_RUNS = Object.freeze([]) as readonly ContentRun[];
export const EMPTY_IDS = Object.freeze([]) as readonly BlockId[];

export type Deps = { texts: Set<BlockId>; lists: Set<BlockId> };
export type Cached = { runs: readonly ContentRun[]; deps: Deps };

export const sameShape = (roles: DisplayRoles, a: string, b: string): boolean => {
	const { lines, items, rows, cells } = roles.declared();
	const shape = (t: string) => {
		const k = roles.of(t);
		return JSON.stringify([
			k.childless,
			k.island,
			k.container,
			k.line,
			lines.has(t),
			k.layout,
			items.has(t),
			k.table,
			rows.has(t),
			cells.has(t)
		]);
	};
	return shape(a) === shape(b);
};

export const indexChecks: { on: boolean; of?: (facts: IndexFacts) => SelfChecks } = { on: false };

export const addTo = <K, V>(index: Map<K, Set<V>>, key: K, value: V): void => {
	getOr(index, key, () => new Set()).add(value);
};

export const dropFrom = <K, V>(index: Map<K, Set<V>>, key: K, value: V): void => {
	const set = index.get(key);
	if (set && set.delete(value) && !set.size) index.delete(key);
};

export const keyOf = (v: unknown): string => {
	try {
		return JSON.stringify(v ?? null);
	} catch {
		return JSON.stringify(cloneJsonSafe(v ?? null));
	}
};
