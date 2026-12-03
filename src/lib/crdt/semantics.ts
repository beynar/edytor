import type { DocumentSemanticsConfig } from './document.js';
import type { BlockRole } from './edytor-doc.js';
import { hash32 } from './rand.js';
import type { MarkEdge } from './text/marks.js';

/** One kind's structural row — the fields of its `BlockDefinition` a document adopts. */
export type KindSemantics = BlockRole & { rendersContent?: boolean; defaultChild?: string };
/**
 * A kind record as a plugin declares it (`plugin.blocks[type]`): its
 * structural row with whatever else it holds (a snippet, an element,
 * presets), or a bare snippet, a plain kind.
 */
export type KindRecord = KindSemantics | ((...args: never[]) => unknown);

/**
 * Raised when two declarations of one kind's structural facts disagree —
 * a view's plugin and the document (`adoptSemantics`), or two configs
 * {@link mergeSemantics} is given: no replica may silently read another
 * rule than its peers.
 */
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

/**
 * A role with every flag answered; `layout` and `atomic` only when set (the
 * bundled kinds' rows stay as they were). Atomic paths as key arrays,
 * deduplicated and sorted, so two declarations of one set compare equal.
 */
export type NormalizedRole = {
	void: boolean;
	island: boolean;
	lines: boolean;
	layout?: true;
	table?: true;
	atomic?: readonly (readonly string[])[];
};

const ROLE_FLAGS = ['void', 'island', 'lines', 'layout', 'table', 'atomic'] as const;

/** `role` as {@link NormalizedRole}: the one form two declarations compare in. */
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
/** Freeze `value` and everything in it: the tables are shared by every document. */
const frozen = <T>(value: T): T => {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) frozen(inner);
	}
	return value;
};

const VOID = { void: true as const };
const VOID_EMPTY = { void: true as const, rendersContent: false as const };

/** `createRichTextPlugin()`'s structural rows (its other kinds are plain). */
export const richTextKinds = frozen({
	divider: VOID_EMPTY,
	'ordered-list': { rendersContent: false, defaultChild: 'list-item' },
	'unordered-list': { rendersContent: false, defaultChild: 'list-item' }
} satisfies Record<string, KindSemantics>);

/**
 * `createRichTextPlugin()`'s mark edges: where a concurrent insert at each end
 * of a mark lands. A link grows at its start only (typing after it
 * stays out of it unless from inside the anchor); the others are inclusive.
 */
export const richTextMarks = frozen({
	link: { edge: 'side-dependent' }
} satisfies Record<string, { edge: MarkEdge }>);

/**
 * The comments plugin's mark edge: a comment's anchor (`comment:<id>`)
 * never grows at its ends, so text typed or inserted concurrently right
 * after commented text stays out of the comment (Notion).
 */
export const commentMarks = frozen({
	comment: { edge: 'exclusive' }
} satisfies Record<string, { edge: MarkEdge }>);

/** `createCodePlugin()`'s structural rows: the code block is an island of `codeLine`s (`lines`). */
export const codeKinds = frozen({
	code: { island: true, lines: true, rendersContent: false, defaultChild: 'codeLine' }
} satisfies Record<string, KindSemantics>);

/** `createImagePlugin()`'s structural rows: void, its only text is the caption. */
export const imageKinds = frozen({ image: VOID } satisfies Record<string, KindSemantics>);

/**
 * The media plugins' structural rows (`createEmbedPlugin()`, `createBookmarkPlugin()`,
 * `createFilePlugin()`, `createVideoPlugin()`, `createAudioPlugin()`): void like the image, their
 * only text is the caption.
 */
export const mediaKinds = frozen({
	embed: VOID,
	bookmark: VOID,
	file: VOID,
	video: VOID,
	audio: VOID
} satisfies Record<string, KindSemantics>);

/**
 * The page plugin's structural row: a link to another document (a subpage),
 * void and showing no text of its own, as a divider.
 */
export const pageKinds = frozen({ page: VOID_EMPTY } satisfies Record<string, KindSemantics>);
/**
 * The table of contents plugin's structural row: a void that lists the
 * document's headings, showing no text of its own.
 */
export const tocKinds = frozen({ toc: VOID_EMPTY } satisfies Record<string, KindSemantics>);
/**
 * The equation plugin's structural row: a block equation is a void that
 * draws its TeX (`data.expression`) and shows no text of its own. Its
 * inline equation is an atom, which needs no role.
 */
export const equationKinds = frozen({ equation: VOID_EMPTY } satisfies Record<
	string,
	KindSemantics
>);

/**
 * The columns plugin's structural rows: `columns` is a layout of `column`s
 * (`layout.*` in the delete contract), a column a container that holds any
 * block. In {@link defaultSemantics}: a document holding no `columns` block
 * is unchanged by them, and every replica of one that does (a view with the
 * plugin, a headless document, the room) reads the same layout rules.
 */
export const layoutKinds = frozen({
	columns: { layout: true, rendersContent: false, defaultChild: 'column' },
	column: { rendersContent: false }
} satisfies Record<string, KindSemantics>);

/**
 * The table plugin's structural rows: `table` displays only its
 * `tableRow`s, a row only its `tableCell`s, in the order of the table's
 * `data.columns` (`table.*` in the delete contract); a cell is a text
 * island (its text holds its lines, as soft breaks). In
 * {@link defaultSemantics}, so every replica of a document holding a table
 * reads the same rules.
 */
export const tableKinds = frozen({
	table: { table: true, rendersContent: false, defaultChild: 'tableRow' },
	tableRow: { rendersContent: false, defaultChild: 'tableCell' },
	tableCell: { island: true }
} satisfies Record<string, KindSemantics>);

/* @__NO_SIDE_EFFECTS__ */
/**
 * Kind tables (`type → row`) as one {@link DocumentSemanticsConfig}, deeply
 * frozen: `semanticsOf({ embed: { void: true, rendersContent: false } })`.
 * A row may be a plugin's kind record (`plugin.blocks`): only its
 * structural fields are read (`void`, `island`, `lines`, `layout`,
 * `table`, `atomic`, `rendersContent`, `defaultChild`), and a bare snippet is a
 * plain kind. To add kinds to a bundled config, use {@link mergeSemantics}.
 */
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

/** The merged config's fields, each present (empty when no config named one). */
export type MergedSemantics = {
	roles: Record<string, BlockRole>;
	rendersContent: Record<string, boolean>;
	defaultChild: Record<string, string>;
	marks: Record<string, { edge?: MarkEdge }>;
	defaultType?: string;
};

/**
 * Several configs as one, deeply frozen, merged field by field (`roles`,
 * `rendersContent`, `defaultChild`, `marks`, `defaultType`): the room's or
 * a headless document's roles for an app's own kinds beside the bundled
 * ones, `mergeSemantics(defaultSemantics, semanticsOf(myKinds))`. A
 * top-level spread of two configs would keep only the last one's fields.
 * A kind (or mark, or the default type) two configs declare otherwise
 * throws {@link SemanticConflictError}, as a view's conflicting plugin does
 * on a document; an equal declaration merges.
 */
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

/**
 * A config's facts as one short hash per kind, per mark (`mark:<name>`) and
 * for the default type (`@defaultType`): what a document advertises in its
 * presence in development builds, so the room can name the kinds it reads
 * otherwise than a client ({@link semanticsMismatch}). A plain kind (no
 * role, content, no default child) hashes as an undeclared one.
 */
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

/**
 * The keys of a client's advertised digest that `ours` (the room's
 * {@link semanticsDigest}) hashes otherwise: kinds, marks or the default
 * type the two read differently. A kind the client does not name is not
 * its mismatch (a view without that plugin); a kind only the client
 * names counts when it has facts. Anything but a digest compares nothing.
 */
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
/** `config` with a mark-edge table, frozen. */
const withMarks = <C extends object>(config: C, marks: Record<string, { edge: MarkEdge }>) =>
	frozen(Object.assign({}, config, { marks }));

/** `createRichTextPlugin()`'s block roles and mark edges, for `createDocument({ semantics })` and the room. */
export const richTextSemantics = /* @__PURE__ */ withMarks(
	/* @__PURE__ */ semanticsOf(richTextKinds),
	richTextMarks
);
/** `createCodePlugin()`'s block roles. */
export const codeSemantics = /* @__PURE__ */ semanticsOf(codeKinds);
/** `createImagePlugin()`'s block roles. */
export const imageSemantics = /* @__PURE__ */ semanticsOf(imageKinds);
/** The media plugins' block roles (embed, bookmark, file, video, audio). */
export const mediaSemantics = /* @__PURE__ */ semanticsOf(mediaKinds);
/** The columns plugin's block roles (a layout of columns). */
export const layoutSemantics = /* @__PURE__ */ semanticsOf(layoutKinds);
/** The page plugin's block role (a link to another document). */
export const pageSemantics = /* @__PURE__ */ semanticsOf(pageKinds);
/** The table of contents plugin's block role. */
export const tocSemantics = /* @__PURE__ */ semanticsOf(tocKinds);
/** The table plugin's block roles (a table of rows of cells). */
export const tableSemantics = /* @__PURE__ */ semanticsOf(tableKinds);
/** The equation plugin's block role. */
export const equationSemantics = /* @__PURE__ */ semanticsOf(equationKinds);

/**
 * The rich-text, code, image, media, columns, page, table of contents,
 * table and equation plugins' block roles together (and the rich-text and
 * comment mark edges) — what the room and a headless
 * `createDocument`/`loadDocument` adopt by default (`semantics: {}` checks
 * none). The media, columns, page, table of contents, table and equation
 * plugins are not default plugins of `<Edytor>`, but their roles are here so their
 * blocks read the same on every replica.
 */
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

/**
 * The facade configuration (`EdytorDocConfig`) a document with no view
 * reads `semantics` with — the room's: roles, default children, content-less kinds
 * and mark edges, each answered only for a kind the tables name.
 */
export const facadeConfigOf = (semantics: DocumentSemanticsConfig) => ({
	roleOf: (type: string) => ownVal(semantics.roles, type),
	kinds: () => Object.keys(semantics.roles ?? {}),
	defaultChildOf: (type: string) => ownVal(semantics.defaultChild, type),
	rendersContent: (type: string) => ownVal(semantics.rendersContent, type) ?? true,
	markEdge: (mark: string) => ownVal(semantics.marks, mark)?.edge,
	defaultType: semantics.defaultType
});
