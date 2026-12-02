import type { DocumentSemanticsConfig } from './document.js';
import type { BlockRole } from './edytor-doc.js';
import { hash32 } from './rand.js';
import type { MarkEdge } from './text/marks.js';

export type KindSemantics = BlockRole & { rendersContent?: boolean; defaultChild?: string };
export type KindRecord = KindSemantics | ((...args: never[]) => unknown);

export class SemanticConflictError extends Error {
	constructor(
		public readonly subject: string,
		public readonly existing: unknown,
		public readonly incoming: unknown
	) {
		super(
			`EdytorDocument semantic conflict on ${subject}: ` +
				`${JSON.stringify(existing)} already adopted, refusing ${JSON.stringify(incoming)}.`
		);
		this.name = 'SemanticConflictError';
	}
}

export type NormalizedRole = {
	void: boolean;
	island: boolean;
	lines: boolean;
	layout?: true;
	table?: true;
	atomic?: readonly (readonly string[])[];
};

const ROLE_FLAGS = ['void', 'island', 'lines', 'layout', 'table', 'atomic'] as const;

export const normalizeRole = (role: BlockRole | undefined): NormalizedRole => {
	const atomic = [
		...new Map(
			(role?.atomic ?? []).map((p) => {
				const path = typeof p === 'string' ? [p] : [...p];
				return [JSON.stringify(path), path] as const;
			})
		)
	]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([, path]) => path);
	return {
		void: role?.void === true,
		island: role?.island === true,
		lines: role?.lines === true,
		...(role?.layout === true && { layout: true as const }),
		...(role?.table === true && { table: true as const }),
		...(atomic.length > 0 && { atomic })
	};
};

/* @__NO_SIDE_EFFECTS__ */
const frozen = <T>(value: T): T => {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) frozen(inner);
	}
	return value;
};

const VOID = { void: true as const };
const VOID_EMPTY = { void: true as const, rendersContent: false as const };

export const richTextKinds = frozen({
	divider: VOID_EMPTY,
	'ordered-list': { rendersContent: false, defaultChild: 'list-item' },
	'unordered-list': { rendersContent: false, defaultChild: 'list-item' }
} satisfies Record<string, KindSemantics>);

export const richTextMarks = frozen({
	link: { edge: 'side-dependent' }
} satisfies Record<string, { edge: MarkEdge }>);

export const commentMarks = frozen({
	comment: { edge: 'exclusive' }
} satisfies Record<string, { edge: MarkEdge }>);

export const codeKinds = frozen({
	code: { island: true, lines: true, rendersContent: false, defaultChild: 'codeLine' }
} satisfies Record<string, KindSemantics>);

export const imageKinds = frozen({ image: VOID } satisfies Record<string, KindSemantics>);

export const mediaKinds = frozen({
	embed: VOID,
	bookmark: VOID,
	file: VOID,
	video: VOID,
	audio: VOID
} satisfies Record<string, KindSemantics>);

export const pageKinds = frozen({ page: VOID_EMPTY } satisfies Record<string, KindSemantics>);
export const tocKinds = frozen({ toc: VOID_EMPTY } satisfies Record<string, KindSemantics>);
export const equationKinds = frozen({ equation: VOID_EMPTY } satisfies Record<string, KindSemantics>);

export const layoutKinds = frozen({
	columns: { layout: true, rendersContent: false, defaultChild: 'column' },
	column: { rendersContent: false }
} satisfies Record<string, KindSemantics>);

export const tableKinds = frozen({
	table: { table: true, rendersContent: false, defaultChild: 'tableRow' },
	tableRow: { rendersContent: false, defaultChild: 'tableCell' },
	tableCell: { island: true }
} satisfies Record<string, KindSemantics>);

/* @__NO_SIDE_EFFECTS__ */
export const semanticsOf = (...tables: Record<string, KindRecord>[]) => {
	const semantics = {
		roles: {} as Record<string, BlockRole>,
		rendersContent: {} as Record<string, boolean>,
		defaultChild: {} as Record<string, string>
	} satisfies DocumentSemanticsConfig;
	for (const table of tables)
		for (const [type, record] of Object.entries(table)) {
			const row: KindSemantics = typeof record === 'object' && record !== null ? record : {};
			const role: Record<string, unknown> = {};
			for (const k of ROLE_FLAGS) if (row[k] !== undefined) role[k] = row[k];
			semantics.roles[type] = role as BlockRole;
			if (row.rendersContent !== undefined) semantics.rendersContent[type] = row.rendersContent;
			if (row.defaultChild !== undefined) semantics.defaultChild[type] = row.defaultChild;
		}
	return frozen(semantics);
};

export type MergedSemantics = {
	roles: Record<string, BlockRole>;
	rendersContent: Record<string, boolean>;
	defaultChild: Record<string, string>;
	marks: Record<string, { edge?: MarkEdge }>;
	defaultType?: string;
};

export const mergeSemantics = (...configs: DocumentSemanticsConfig[]): MergedSemantics => {
	const merged: MergedSemantics = { roles: {}, rendersContent: {}, defaultChild: {}, marks: {} };
	for (const config of configs) {
		for (const table of ['roles', 'rendersContent', 'defaultChild', 'marks'] as const) {
			const into = merged[table] as Record<string, unknown>;
			for (const [key, value] of Object.entries(config[table] ?? {})) {
				if (Object.hasOwn(into, key)) {
					const a = into[key];
					const same =
						table === 'roles'
							? JSON.stringify(normalizeRole(a as BlockRole)) ===
								JSON.stringify(normalizeRole(value as BlockRole))
							: table === 'marks'
								? ((a as { edge?: MarkEdge }).edge ?? 'inclusive') ===
									((value as { edge?: MarkEdge }).edge ?? 'inclusive')
								: a === value;
					if (!same) throw new SemanticConflictError(`${table} "${key}"`, a, value);
				}
				into[key] = structuredClone(value);
			}
		}
		if (config.defaultType === undefined) continue;
		if (merged.defaultType !== undefined && merged.defaultType !== config.defaultType)
			throw new SemanticConflictError('defaultType', merged.defaultType, config.defaultType);
		merged.defaultType = config.defaultType;
	}
	return frozen(merged);
};

const ownVal = <T>(table: Record<string, T> | undefined, key: string): T | undefined =>
	table && Object.hasOwn(table, key) ? table[key] : undefined;

const digestHash = (s: string) => hash32(s).toString(36);

export const semanticsDigest = (config: DocumentSemanticsConfig): Record<string, string> => {
	const kinds = new Set([
		...Object.keys(config.roles ?? {}),
		...Object.keys(config.rendersContent ?? {}),
		...Object.keys(config.defaultChild ?? {})
	]);
	const digest: Record<string, string> = {};
	for (const kind of [...kinds].sort()) {
		const role = normalizeRole(ownVal(config.roles, kind));
		const child = ownVal(config.defaultChild, kind);
		digest[kind] = digestHash(
			[
				...ROLE_FLAGS.slice(0, 5).filter((k) => role[k]),
				role.atomic && `atomic=${JSON.stringify(role.atomic)}`,
				ownVal(config.rendersContent, kind) === false && 'no-content',
				child !== undefined && `child=${child}`
			]
				.filter(Boolean)
				.join(' ')
		);
	}
	for (const mark of Object.keys(config.marks ?? {}).sort())
		digest[`mark:${mark}`] = digestHash(ownVal(config.marks, mark)?.edge ?? 'inclusive');
	digest['@defaultType'] = digestHash(config.defaultType ?? 'paragraph');
	return digest;
};

export const semanticsMismatch = (ours: Record<string, string>, theirs: unknown): string[] => {
	if (typeof theirs !== 'object' || theirs === null || Array.isArray(theirs)) return [];
	const entries = Object.entries(theirs);
	if (!entries.every(([, hash]) => typeof hash === 'string')) return [];
	const plain = digestHash('');
	const inc = digestHash('inclusive');
	return entries
		.filter(([key, hash]) =>
			Object.hasOwn(ours, key)
				? ours[key] !== hash
				: key !== '@defaultType' && hash !== (key.startsWith('mark:') ? inc : plain)
		)
		.map(([key]) => key)
		.sort();
};

/* @__NO_SIDE_EFFECTS__ */
const withMarks = <C extends object>(config: C, marks: Record<string, { edge: MarkEdge }>) =>
	frozen(Object.assign({}, config, { marks }));

export const richTextSemantics = /* @__PURE__ */ withMarks(
	/* @__PURE__ */ semanticsOf(richTextKinds),
	richTextMarks
);
export const codeSemantics = /* @__PURE__ */ semanticsOf(codeKinds);
export const imageSemantics = /* @__PURE__ */ semanticsOf(imageKinds);
export const mediaSemantics = /* @__PURE__ */ semanticsOf(mediaKinds);
export const layoutSemantics = /* @__PURE__ */ semanticsOf(layoutKinds);
export const pageSemantics = /* @__PURE__ */ semanticsOf(pageKinds);
export const tocSemantics = /* @__PURE__ */ semanticsOf(tocKinds);
export const tableSemantics = /* @__PURE__ */ semanticsOf(tableKinds);
export const equationSemantics = /* @__PURE__ */ semanticsOf(equationKinds);

export const defaultSemantics = /* @__PURE__ */ withMarks(
	semanticsOf(
		richTextKinds,
		codeKinds,
		imageKinds,
		mediaKinds,
		layoutKinds,
		pageKinds,
		tocKinds,
		tableKinds,
		equationKinds
	),
	/* @__PURE__ */ Object.assign({}, richTextMarks, commentMarks)
);

export const facadeConfigOf = (semantics: DocumentSemanticsConfig) => ({
	roleOf: (type: string) => ownVal(semantics.roles, type),
	kinds: () => Object.keys(semantics.roles ?? {}),
	defaultChildOf: (type: string) => ownVal(semantics.defaultChild, type),
	rendersContent: (type: string) => ownVal(semantics.rendersContent, type) ?? true,
	markEdge: (mark: string) => ownVal(semantics.marks, mark)?.edge,
	defaultType: semantics.defaultType
});
