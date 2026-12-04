/**
 * Canonical serialisation types for the editor document model.
 *
 * This module is engine-agnostic: it only describes the JSON surface shared by
 * the model wrappers, the CRDT facade and consumers. No `yjs` import exists
 * anywhere under `src/lib` outside the vendored v14 engine — editor commands
 * speak the typed node surface (`DocBlock` in `src/lib/crdt/nodes.ts`).
 *
 * ## Boundary contract
 *
 * `JSONBlock.data`, `JSONText.marks`, `JSONInlineBlock.data`, format payloads
 * and every other value crossing the replicated boundary are **JSON-typed
 * only**: plain objects, arrays, strings, finite numbers, booleans and `null`.
 * Non-JSON values cannot cross the wire — peers and persistence only ever see
 * the serialized form — so `cloneJson` coerces or drops them (`Date` → string,
 * `Map` → `{}`, `undefined`/function keys dropped, `NaN`/`Infinity` → `null`,
 * circular/`bigint` → throws). Read/publication paths that must survive
 * hostile values already inside replicated state use {@link cloneJsonSafe},
 * the never-throwing projection.
 *
 * The coercion is never *silent*: in dev builds `cloneJson` walks the value
 * and reports every offending path via `console.warn`. Store plain JSON —
 * serialize richer values (dates, typed maps) yourself at the plugin edge.
 *
 * ## Wire-normalization contract (gate-F2 F2-M1)
 *
 * The update encoder writes every replicated string through UTF-8 encoding,
 * which maps each UNPAIRED UTF-16 surrogate to U+FFFD (`EF BF BD`). A string
 * stored verbatim locally therefore decodes DIFFERENTLY on every receiving
 * replica — permanent same-item divergence (upstream-inherited; the vendored
 * engine is deliberately unpatched). The CRDT facade closes the hole at the
 * boundary instead: every caller-supplied CONTENT and PAYLOAD string is
 * normalized to well-formed UTF-16 by {@link sanitizeWireString}/
 * {@link sanitizeWireJson} BEFORE entering replicated state, so the local
 * store always holds exactly what the wire would deliver. Valid surrogate
 * pairs pass through untouched — normalization never merges or rewrites
 * well-formed input.
 *
 * ## Spec preparation
 *
 * {@link jsonContentToItems} / {@link jsonBlockToSpec} are the canonical
 * JSON → facade `ContentItem`/`BlockSpec` converters — the admission shape
 * `facade.insertBlocks` consumes (see `placement/model.ts`
 * `insertOne`/`appendItems`). Content preparation builds specs DIRECTLY
 * from JSON — never through disposable live-wrapper trees. The spec types
 * are imported type-only, so this module keeps its zero-runtime-dependency
 * contract (`placement/model.ts` already runtime-imports this module — the
 * type edge runs the other way and is erased at compile time).
 */
import { DEV } from 'esm-env';
import { id } from '../utils.js';
import type { BlockSpec, ContentItem } from '../crdt/placement/model.js';

export type Mark = [string, Record<string, unknown> | boolean | string];

export type SerializableContent =
	| {
			[key: string]: SerializableContent;
	  }
	| SerializableContent[]
	| string
	| boolean
	| number
	| null;

export type JSONText = {
	text: string;
	marks?: Record<string, SerializableContent>;
};

export type JSONInlineBlock = {
	id?: string;
	data?: any;
	type: string;
};

export type JSONBlock = {
	type: string;
	id?: string;
	data?: Record<string, SerializableContent>;
	children?: JSONBlock[];
	content?: (JSONText | JSONInlineBlock)[];
};

export type PartialJSONBlock = Omit<JSONBlock, 'children' | 'content'>;

export type JSONDoc = {
	/** The document's own properties (`edytor.data`, `facade.docData()`); absent when it has none. */
	data?: Record<string, SerializableContent>;
	children: JSONBlock[];
} & Partial<Record<string, unknown>>;

export type Delta = {
	insert?: string;
	retain?: number;
	delete?: number;
	attributes?: SerializableContent;
};

const MAX_JSON_BOUNDARY_VIOLATIONS = 25;
const MAX_JSON_BOUNDARY_REPORTS = 200;

const JSON_COERCION: Record<string, string> = {
	Date: 'coerces to an ISO string',
	RegExp: 'coerces to {}',
	Map: 'coerces to {}',
	Set: 'coerces to {}',
	WeakMap: 'coerces to {}',
	WeakSet: 'coerces to {}',
	Promise: 'coerces to {}',
	ArrayBuffer: 'coerces to {}'
};

const reportedJsonBoundaryViolations = new Set<string>();

/**
 * Dev-only violation report shared by {@link cloneJson} and
 * {@link cloneJsonSafe}: one line per value that will not survive a JSON
 * round-trip, capped so a hostile payload cannot flood the report. The
 * walk is declared in here: a recursive module-level helper survives the
 * production build's tree-shaking even when nothing calls it.
 */
const warnJsonBoundary = (fn: string, value: unknown): void => {
	const violations: string[] = [];
	const seen = new Set<unknown>();
	const collect = (item: unknown, path: string): void => {
		if (violations.length >= MAX_JSON_BOUNDARY_VIOLATIONS || item === null) return;
		const type = typeof item;
		if (type === 'string' || type === 'boolean') return;
		if (type === 'number') {
			if (!Number.isFinite(item as number))
				violations.push(`${path}: non-finite number coerces to null`);
			return;
		}
		if (type === 'undefined') {
			violations.push(`${path}: undefined key is dropped (array slot → null)`);
			return;
		}
		if (type === 'function' || type === 'symbol' || type === 'bigint') {
			violations.push(`${path}: ${type} is not serializable`);
			return;
		}
		if (seen.has(item)) {
			violations.push(`${path}: circular reference throws at serialize time`);
			return;
		}
		if (Array.isArray(item)) {
			seen.add(item);
			item.forEach((each, index) => collect(each, `${path}[${index}]`));
			seen.delete(item);
			return;
		}
		const proto = Object.getPrototypeOf(item);
		if (proto !== Object.prototype && proto !== null) {
			const name = (item as object).constructor?.name ?? 'non-plain object';
			violations.push(`${path}: ${name} is not JSON — ${JSON_COERCION[name] ?? 'coerces to {}'}`);
			return;
		}
		seen.add(item);
		for (const [key, each] of Object.entries(item as Record<string, unknown>))
			collect(each, `${path}.${key}`);
		seen.delete(item);
	};
	collect(value, '$');
	if (violations.length === 0) return;
	const report = violations.join('\n  ');
	if (reportedJsonBoundaryViolations.has(report)) return;
	if (reportedJsonBoundaryViolations.size >= MAX_JSON_BOUNDARY_REPORTS) {
		reportedJsonBoundaryViolations.clear();
	}
	reportedJsonBoundaryViolations.add(report);
	console.warn(
		`[edytor] ${fn}: non-JSON values at the replicated boundary are coerced or dropped:\n  ${report}`
	);
};

/**
 * Deep-clone a value through the JSON boundary (`JSON.parse(JSON.stringify)`).
 * Every call site is a point where replicated state is crossed — see the
 * module docstring for the JSON-only contract. Dev builds warn once per
 * unique violation report so non-JSON values never coerce silently.
 */
const DROP = {};
const isPlain = (o: object) => {
	const p = Object.getPrototypeOf(o);
	return p === Object.prototype || p === null;
};
const isEmptyPlain = (v: unknown): boolean => {
	if (!v || typeof v !== 'object') return false;
	try {
		if (!isPlain(v) || typeof (v as { toJSON?: unknown }).toJSON === 'function') return false;
		for (const _ in v) return false;
		return true;
	} catch {
		return false;
	}
};

export const cloneJson = <T>(value: T): T => {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (isEmptyPlain(value)) return {} as T;
	if (DEV) warnJsonBoundary('cloneJson', value);
	return JSON.parse(JSON.stringify(value)) as T;
};

/**
 * Total JSON projection — the read-side counterpart of {@link cloneJson}.
 * `cloneJson` deliberately still throws on `bigint` and
 * circular input so WRITE boundaries refuse loudly before mutating;
 * `cloneJsonSafe` NEVER throws — it is for read/intern/publication paths
 * that must stay live even when replicated state holds a hostile value
 * that bypassed boundary validation (a raw `setAttr` write, or a remote
 * payload delivered straight into the shared store).
 *
 * The projection follows `JSON.stringify` parity wherever stringify is
 * defined, extended minimally where it would throw:
 *
 * - `bigint` → the exact `number` when it is a safe integer, otherwise its
 *   decimal string (no silent precision loss);
 * - circular references → the re-entered key is dropped (an array slot
 *   becomes `null`), matching how unserializable properties are dropped;
 * - non-plain objects keep `stringify` semantics: `toJSON()` is honored,
 *   otherwise own enumerable properties serialize (Map/Set → `{}`);
 * - `undefined`/functions/symbols drop exactly like `stringify` (object
 *   key dropped, array slot → `null`, root → `undefined`);
 * - non-finite numbers → `null`; a throwing `toJSON`, getter or proxy →
 *   the object projects as `{}` (array → `[]`).
 *
 * Every replica projects the same stored value to the same result, so
 * reads stay convergent even though the stored payload itself was hostile.
 */
const normSafe = (v: unknown, seen?: Set<unknown>): unknown => {
	const t = typeof v;
	if (t === 'string' || t === 'boolean' || v === null) return v;
	if (t === 'number') return Number.isFinite(v as number) ? v : null;
	if (t === 'bigint') {
		const n = Number(v);
		return Number.isSafeInteger(n) ? n : `${v}`;
	}
	if (t !== 'object' || seen?.has(v)) return DROP;
	const s = seen ?? new Set<unknown>();
	s.add(v);
	try {
		const toJSON = (v as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === 'function') {
			const w = (toJSON as (key: string) => unknown).call(v, '');
			if (w !== v) return normSafe(w, s);
		}
		if (Array.isArray(v))
			return v.map((x) => {
				const n = normSafe(x, s);
				return n === DROP ? null : n;
			});
		const out: Record<string, unknown> = {};
		for (const k in v as Record<string, unknown>) {
			if (!Object.hasOwn(v as object, k)) continue;
			const n = normSafe((v as Record<string, unknown>)[k], s);
			if (n !== DROP) out[k] = n;
		}
		return out;
	} catch {
		return Array.isArray(v) ? [] : {};
	} finally {
		s.delete(v);
	}
};

export const cloneJsonSafe = <T>(value: T): T => {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (isEmptyPlain(value)) return {} as T;
	if (DEV) warnJsonBoundary('cloneJsonSafe', value);
	const out = normSafe(value);
	return (out === DROP ? undefined : out) as T;
};

/**
 * Normalize a string to well-formed UTF-16 — each unpaired surrogate becomes
 * U+FFFD, identical to the USVString conversion the wire's UTF-8 encoder
 * applies on delivery (gate-F2 F2-M1). Applied to every caller-supplied
 * string that enters replicated state (text content, caller-assigned ids,
 * type names) so the local store holds what the wire would carry. Interior
 * valid surrogate pairs pass through unchanged (`toWellFormed` is the exact
 * inverse of the lossy encode). Idempotent — safe on already-clean input.
 */
export const sanitizeWireString = (s: string): string => s.toWellFormed();

/**
 * {@link cloneJson} + {@link sanitizeWireString} on every string in the
 * payload — values AND object keys (a `data`/`marks` key is itself a
 * replicated wire string). This is the JSON-payload half of the F2-M1
 * boundary contract: two differently-encoded raw keys that normalize to the
 * same key collide last-write-wins — the same outcome the decoder produces
 * when both encode to the identical wire string.
 */
const walkWire = (v: unknown): unknown => {
	if (typeof v === 'string') return sanitizeWireString(v);
	if (Array.isArray(v)) return v.map(walkWire);
	if (v !== null && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k in v as Record<string, unknown>) {
			if (Object.hasOwn(v, k))
				out[sanitizeWireString(k)] = walkWire((v as Record<string, unknown>)[k]);
		}
		return out;
	}
	return v;
};

export const sanitizeWireJson = <T>(value: T): T => {
	if (typeof value === 'string') return sanitizeWireString(value) as T;
	if (value === null || typeof value === 'boolean') return value;
	if (isEmptyPlain(value)) return {} as T;
	return walkWire(cloneJson(value)) as T;
};

/** A non-null plain object (a record to read fields from, never an array). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Two lists hold the same items (`===`) in the same order: ids, nodes. */
export const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean =>
	a.length === b.length && a.every((item, i) => item === b[i]);

/**
 * Order-insensitive JSON structural equality: the same-value guard of attr
 * writes (`setIfChanged`), the presence dedupe and mark-set compares. Mirrors
 * stringify equivalence without serializing: key order is ignored and
 * `undefined`-valued keys are skipped. Total: non-JSON values compare `false`
 * rather than throwing.
 */
export const jsonEquals = (a: unknown, b: unknown): boolean => {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b))
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((x, i) => jsonEquals(x, b[i]))
		);
	if (!isRecord(a) || !isRecord(b) || !isPlain(a) || !isPlain(b)) return false;
	const keys = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);
	const ak = keys(a);
	return ak.length === keys(b).length && ak.every((k) => jsonEquals(a[k], b[k]));
};

/** Canonical JSON string (keys sorted recursively, `undefined` object keys dropped). */
export const canonKey = (v: unknown): string => {
	if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
	if (Array.isArray(v)) return `[${v.map(canonKey).join(',')}]`;
	const o = v as Record<string, unknown>;
	const ks: string[] = [];
	for (const k in o) if (Object.hasOwn(o, k) && o[k] !== undefined) ks.push(k);
	if (!ks.length) return '{}';
	if (ks.length > 1) ks.sort();
	let s = '{';
	for (let i = 0; i < ks.length; i++)
		s += `${i ? ',' : ''}${JSON.stringify(ks[i])}:${canonKey(o[ks[i]!])}`;
	return `${s}}`;
};

const toItem = (
	part: ContentItem | JSONText | JSONInlineBlock,
	wire: boolean,
	freshIds = false,
	mint: (prefix: 'b' | 'i') => string = id
): ContentItem => {
	const s = wire ? sanitizeWireString : (v: string) => v;
	const j = wire ? sanitizeWireJson : cloneJson;
	if ('kind' in part ? part.kind === 'inline' : 'type' in part) {
		const inline = part as JSONInlineBlock;
		return {
			kind: 'inline',
			id: s(freshIds || !inline.id ? mint('i') : inline.id),
			type: s(inline.type),
			...((wire ? inline.data !== undefined : !!inline.data) && { data: j(inline.data) })
		};
	}
	const text = part as JSONText;
	return {
		kind: 'text',
		text: s(text.text),
		...((wire ? text.marks !== undefined : !!text.marks) && { marks: j(text.marks) })
	};
};

const toSpec = (
	block: BlockSpec | JSONBlock,
	wire: boolean,
	freshIds = false,
	mint: (prefix: 'b' | 'i') => string = id
): BlockSpec => {
	const s = wire ? sanitizeWireString : (v: string) => v;
	const j = wire ? sanitizeWireJson : cloneJson;
	const out: BlockSpec = {
		id: s(freshIds || !block.id ? mint('b') : block.id),
		type: s(block.type)
	};
	if (wire ? block.data !== undefined : !!block.data)
		out.data = j(block.data) as Record<string, unknown>;
	if (wire ? block.content !== undefined : !!block.content)
		out.content = block.content!.map((p) => toItem(p, wire, freshIds, mint));
	if (wire ? block.children !== undefined : !!block.children)
		out.children = block.children!.map((c) => toSpec(c, wire, freshIds, mint));
	return out;
};

/**
 * Ingress for a `BlockSpec` (F2-M1): every caller-supplied string — ids,
 * types, `data`, content text/marks, inline atom fields, recursively through
 * `children` — is rewritten to well-formed UTF-16 and every payload is cloned.
 */
export const sanitizeSpec = (spec: BlockSpec | JSONBlock): BlockSpec => toSpec(spec, true);
export const sanitizeSpecWith = (
	spec: BlockSpec | JSONBlock,
	mint: (prefix: 'b' | 'i') => string
): BlockSpec => toSpec(spec, true, false, mint);

/** `(JSONText | JSONInlineBlock)[]` → facade `ContentItem[]` (ids minted where missing). */
export const jsonContentToItems = (
	content: (JSONText | JSONInlineBlock)[],
	freshIds = false,
	mint: (prefix: 'b' | 'i') => string = id
): ContentItem[] => content.map((part) => toItem(part, false, freshIds, mint));

/** `JSONBlock` → facade insert spec (ids `mint`ed where missing, recursively). */
export const jsonBlockToSpec = (
	block: JSONBlock,
	freshIds = false,
	mint: (prefix: 'b' | 'i') => string = id
): BlockSpec => toSpec(block, false, freshIds, mint);

/**
 * A canonical `JSONBlock` as the `BlockSpec` `facade.insertBlocks` takes:
 * ids are kept, and minted where missing; `freshIds` mints every id.
 */
export const toBlockSpec = (block: JSONBlock, { freshIds = false } = {}): BlockSpec =>
	toSpec(block, false, freshIds);

/** A content item from JSON content (a text run, an atom) or a facade item, as it is. */
export const asContentItem = (part: ContentItem | JSONText | JSONInlineBlock): ContentItem =>
	'kind' in part ? part : toItem(part, false);

/** A `BlockSpec`, or the `JSONBlock` shape as one (ids kept, minted where missing). */
export const asBlockSpec = (block: BlockSpec | JSONBlock): BlockSpec => toSpec(block, false);
