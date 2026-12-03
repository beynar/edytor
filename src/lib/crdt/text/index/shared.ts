import { cloneJsonSafe } from '../../../utils/json.js';
import type { EngineNode } from '../../engine-api.js';
import type { BlockId, BlockRec } from '../../placement/model.js';
import { CONTENT, DATA, DATA_LEAF_PREFIX, ID, LAST_CHANGED_ATTR, TYPE } from '../../schema.js';
import type { ContentRun, DisplayRoles } from '../runs.js';
import type { IndexFacts, SelfChecks } from './build.js';
import { getOr } from '../../../utils.js';

/**
 * The facet name of a block's registry entry itself (inserted or removed) —
 * every other facet is named by the block attr it entered through.
 */
export const ENTRY_FACET = '';
/** The facet name of a write to a block's `content` attr itself (a streamless block's own text). */
export const CONTENT_ATTR = '#content';
/**
 * The facet name of a write to a block's sequence (fork patch YP22): its
 * children's home slots, its data arrays' item slots and its move records.
 */
export const SEQ_FACET = '#seq';
/** The facet the fold adds when a sequence write changed the block's data (its arrays' items). */
export const DATA_SEQ_FACET = '#data';

/**
 * Facets of a block node that can change derived state: `content` (a
 * sequence edit of the block's own text), `structure` (claims, delete marks,
 * the nonce, the `content` attr, unknown attrs), `seq` (its sequence: slots
 * and records — placements and order, or its arrays' items) and `meta`
 * (type/data — metadata only).
 */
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

/** A record's `data` as the projection publishes it: a total JSON clone, `undefined` when absent. */
export const dataOf = (rec: BlockRec): Record<string, unknown> | undefined =>
	rec.data == null ? undefined : (cloneJsonSafe(rec.data) as Record<string, unknown>);

/** A block node's stored kind (`'unknown'` when the attr is missing or not a string). */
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

/** Shared empty snapshot — returned for absent/hidden blocks. */
export const EMPTY_RUNS = Object.freeze([]) as readonly ContentRun[];
/** Shared frozen empty child list for a report's emptied-parent `order` entries. */
export const EMPTY_IDS = Object.freeze([]) as readonly BlockId[];

/**
 * What a cached display read: the homes of the texts it walked, and the blocks
 * it walked or whose claim it read (followed or skipped) — any structural
 * change to one of them invalidates the display.
 */
export type Deps = { texts: Set<BlockId>; lists: Set<BlockId> };
export type Cached = { runs: readonly ContentRun[]; deps: Deps };

/**
 * Whether two kinds shape the display alike — both show children or
 * neither, both seal an island or neither, both hold the same lines, and
 * both are line kinds or neither (a line kind shows as its slot's kind, so
 * the block joins or leaves the ones a retype re-reads). A retype
 * between kinds of different shape re-places (and re-kinds) the block and
 * its children.
 */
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

/**
 * The index's self-checks, off in production: a test lane's setup installs
 * `of`, which builds an index's checker (on its first check), and turns them
 * `on`. After every fold the index checks each fact it keeps incrementally
 * against a rebuild from the replicated state and throws on the first
 * difference; after every report, the published tree.
 */
export const indexChecks: { on: boolean; of?: (facts: IndexFacts) => SelfChecks } = { on: false };

/** Add `value` to `key`'s set in `index`. */
export const addTo = <K, V>(index: Map<K, Set<V>>, key: K, value: V): void => {
	getOr(index, key, () => new Set()).add(value);
};

/** Remove `value` from `key`'s set in `index` (the set goes once empty). */
export const dropFrom = <K, V>(index: Map<K, Set<V>>, key: K, value: V): void => {
	const set = index.get(key);
	if (set && set.delete(value) && !set.size) index.delete(key);
};

/** A total JSON key of `v` (what the report and the self-checks compare). */
export const keyOf = (v: unknown): string => {
	try {
		return JSON.stringify(v ?? null);
	} catch {
		return JSON.stringify(cloneJsonSafe(v ?? null));
	}
};
