import { setMarkEdges } from './text/marks.js';
import type { EngineApi, EngineDoc, YDoc } from './engine-api.js';
import { keepingReplaced } from './incarnations.js';
import {
	changedUnder,
	clientsOf,
	engineOps,
	firstItem,
	itemOf,
	newNode,
	rangeCursorOf,
	storeOf
} from './structs.js';
import { SCHEMA, TYPE } from './schema.js';
import {
	bindModel,
	blockNodeOf,
	blockText,
	collides,
	crdtId,
	isSelfOrDescendant,
	listBlockIds,
	project,
	resolveBlock,
	type BlockId
} from './placement/model.js';
import { leafKey, patchWrites, readData } from './data.js';
import { nonceOf, randOf } from './rand.js';
import { bindText } from './text/model.js';
import { bindPurge, readHorizon } from './purge.js';
import { restoreDocument } from './restore.js';
import {
	bindRuns,
	indexOf,
	type DeclaredKinds,
	type DisplayRoles,
	type KindRole,
	type RunView
} from './text/runs.js';
import {
	bindBlockAttribution,
	blockAttributionOf,
	type BlockAttribution
} from './attribution/block.js';
import type { JSONBlock, JSONDoc } from '../utils/json.js';
import {
	assertSchema,
	checkSchema,
	isInitialized,
	META_KEY,
	registryEmpty,
	SCHEMA_NAME,
	SCHEMA_VERSION,
	SchemaMismatchError,
	schemaVersion
} from './doc/gate.js';
import { bindSeed, restore } from './doc/seed.js';
import { applied, ref } from './doc/plan.js';
import { docReads, type DocBase } from './doc/reads.js';
import { writeFunnel } from './doc/funnel.js';
import { docEvents } from './doc/events.js';
import { docHistory } from './doc/history.js';
import { docAnchors } from './doc/anchors.js';
import { docOps } from './doc/ops.js';
import { layoutOps } from './doc/layoutOps.js';
import { tableOps } from './doc/tableOps.js';
import type { SuggestContext } from './doc/suggest.js';
/* eslint-disable @typescript-eslint/no-unused-vars */
import type { EngineNode } from './engine-api.js';
import type { ContentItem, InlineSpec, ModelView, SplitTail } from './placement/model.js';
import type { Anchor } from './text/model.js';
import type { ContentRun } from './text/runs.js';
import type { DocPosition } from './rangeDelete.js';
import type { DataPatch } from './data.js';
import type { DocumentOperations } from './operations.js';
/* eslint-enable @typescript-eslint/no-unused-vars */
import type {
	AnchorAffinity,
	BlockRole,
	DataTarget,
	DocAnchor,
	DocChange,
	EdytorDocConfig,
	JsonObj,
	OpResult,
	OrderPolicy,
	Plan,
	PlanEffect,
	PlanStep,
	Prepared,
	TextRange
} from './doc/types.js';
import { getOr } from '../utils.js';

export { SCHEMA };
export {
	assertSchema,
	checkSchema,
	isInitialized,
	META_KEY,
	registryEmpty,
	SCHEMA_NAME,
	SCHEMA_VERSION,
	SchemaMismatchError,
	schemaVersion
};
export type { SchemaProblem } from './doc/gate.js';
export { SEED_ORIGIN } from './doc/seed.js';
export { DocumentDestroyedError } from './doc/funnel.js';
export { DEFAULT_HISTORY_LIMIT } from './doc/history.js';
export type {
	AnchorAffinity,
	BlockRole,
	DataTarget,
	DocAnchor,
	DocChange,
	EdytorDocConfig,
	OpResult,
	OrderPolicy,
	Plan,
	PlanEffect,
	PlanStep,
	Prepared,
	TextRange
};

export type EdytorDoc = ReturnType<EdytorDocBinding['create']>;
/** A facade as the editor reads it: every member but the public binding's engine layers. */
export type DocFacade = Omit<EdytorDoc, 'model' | 'text'>;
export type EdytorDocBinding = ReturnType<typeof bindEdytorDoc>;
export type DocModelBinding = ReturnType<typeof bindDocModel>;

/**
 * The engine layers a facade lists as `model` and `text`: the public
 * binding's ({@link bindDocModel}); an editor's facade lists none, so its
 * graph holds neither object.
 */
type Layers = {
	model: ReturnType<typeof bindModel> | undefined;
	text: ReturnType<typeof bindText> | undefined;
};

/**
 * Give `doc` edytor's rule — a registry value a concurrent creation replaced
 * keeps its subtree (fork patch YP14, `keepingReplaced`) — or refuse it
 * loudly when it has integrated updates without it: the engine decides what
 * a replaced value keeps when it integrates, so a document that took updates
 * under the engine's default could lose a subtree its peers keep, forever.
 * Create it with `createDoc()` (or `createDocument`/`loadDocument`), never
 * `new Y.Doc()`.
 */
export const adoptRules = <D extends object>(doc: D): D => {
	const d = doc as { keepReplaced?: unknown };
	if (d.keepReplaced == null && clientsOf(doc as never).size > 0)
		throw new TypeError(
			"edytor: this document took updates before it carried edytor's rules (create it with createDoc(), createDocument or loadDocument, not new Y.Doc())"
		);
	return keepingReplaced(d) as D;
};

const byRef =
	<I extends BlockId | null, A extends unknown[], R>(f: (id: I, ...rest: A) => R) =>
	(id: I, ...rest: A): R =>
		f(ref(id), ...rest);

export const docFacade = <L extends Layers>(
	Y: EngineApi,
	layers: L,
	ext?: { layoutOps?: typeof layoutOps; tableOps?: typeof tableOps }
) => {
	const BA = bindBlockAttribution(Y);
	const { init, seed } = bindSeed(Y, BA);

	const make = (
		doc: EngineDoc,
		config: EdytorDocConfig = {},
		curLayout: typeof layoutOps | null = ext?.layoutOps ?? null,
		curTable: typeof tableOps | null = ext?.tableOps ?? null
	) => {
		let installedLayout = curLayout;
		let installedTable = curTable;
		adoptRules(doc);
		setMarkEdges(doc, config.markEdge ?? (() => undefined));
		const roleOf = config.roleOf ?? (() => undefined);
		const defaultType = config.defaultType ?? 'paragraph';
		const defaultChildOf = config.defaultChildOf ?? (() => undefined);
		const rendersContentOf = config.rendersContent ?? (() => true);
		const runsView: RunView = indexOf(doc);
		let kinds = new Map<string | null, KindRole>();
		let declared: DeclaredKinds | undefined;
		const roles: DisplayRoles = {
			of: (type) =>
				getOr(kinds, type, () => {
					const role = type === null ? undefined : roleOf(type);
					const own = type === null ? undefined : defaultChildOf(type);
					const renders = type === null || rendersContentOf(type);
					return {
						childless: role?.void === true,
						island: role?.island === true,
						container: !renders && !role?.void && !role?.island,
						rendersContent: renders,
						child: own ?? defaultType,
						line: role?.island && role.lines ? own : undefined,
						layout: role?.layout ? own : undefined,
						table: role?.table ? own : undefined
					};
				}),
			declared: () =>
				(declared ??= (() => {
					const names = [...(config.kinds?.() ?? [])];
					const all = names.map(roles.of);
					const rows = new Map(
						all.flatMap((k) => (k.table ? [[k.table, roles.of(k.table).child]] : []))
					);
					return {
						lines: new Set(all.flatMap((k) => k.line ?? [])),
						layouts: names.filter((t) => roles.of(t).layout !== undefined),
						items: new Set(all.flatMap((k) => k.layout ?? [])),
						rows,
						cells: new Set(rows.values())
					};
				})())
		};
		if (config.roleOf) runsView.roles(roles);

		const base: DocBase = { Y, doc, runsView, roles, roleOf, rendersContentOf };
		const r = docReads(base);
		const reads = { ...base, ...r };
		const parentOf = (id: BlockId): BlockId | null => {
			const v = r.view();
			const slots = (v as { slots?: ReadonlyMap<BlockId, { parent: BlockId | null }> }).slots;
			return slots ? (slots.get(id)?.parent ?? null) : (r.positionOf(id)?.parent ?? null);
		};
		const ops = docOps({
			...r,
			parentOf,
			layoutOps: () => installedLayout,
			tableOps: () => installedTable,
			roles,
			version: () => runsView.version(),
			orderInfo: () => r.view().order,
			displayType: (id) => runsView.displayType(id),
			storedType: (id) => blockNodeOf(doc, id)?.getAttr(TYPE) as string | undefined,
			collides: (specs) => collides(doc, specs),
			isSelfOrDescendant: (desc, anc) => {
				const v = r.view();
				return isSelfOrDescendant(v.placements, v.own, desc, anc);
			},
			displaysOf: (id) => r.view().displays(id),
			rawDataOf: (id) => {
				const rec = r.view().blocks.get(id);
				return rec ? readData(rec.node) : undefined;
			},
			planData: (id, inlineId, patches) => {
				const node = r.dataNode(id, inlineId);
				const type = inlineId === undefined && id !== undefined ? r.blockTypeOf(id) : undefined;
				const atomic = (type === undefined ? undefined : roleOf(type)?.atomic) ?? [];
				return node
					? patchWrites(
							node,
							patches,
							doc.clientID,
							randOf(doc),
							atomic.map((p) => leafKey(typeof p === 'string' ? [p] : p))
						)
					: [];
			}
		});
		const funnel = writeFunnel({ ...reads, BA, config });
		const { write, apply } = funnel;
		const events = docEvents({ runsView });
		const { createUndoManager } = docHistory({ ...base, ...funnel, init });
		const { anchorAt, followUndo, resolveAnchor } = docAnchors(reads);

		const prepare = {
			...ops.prepare,
			nestBlock: ops.api.prepare.nestBlock,
			deleteBlocks: ops.api.prepare.deleteBlocks
		};
		const { compose } = ops.api;

		const part: SuggestContext = {
			...reads,
			config,
			create: ((copy, cfg) =>
				make(copy, cfg, installedLayout, installedTable)) as SuggestContext['create'],
			v: 0,
			base: undefined
		};
		Object.assign(part, {
			nodeOf: (id: BlockId) => blockNodeOf(doc, id),
			nonce: () => nonceOf(doc),
			structs: {
				changedUnder,
				clientsOf,
				engineOps,
				firstItem,
				itemOf,
				newNode,
				rangeCursorOf,
				storeOf
			},
			copy: () => {
				const d = keepingReplaced(new Y.Doc());
				Y.applyUpdate(d, Y.encodeStateAsUpdate(doc as unknown as YDoc));
				return d as EngineDoc;
			},
			stampChange: (node: EngineNode, id: BlockId, actorId: string) =>
				BA.stampChange(doc, node, id, actorId)
		});

		const toJSON = (options?: { suggestions?: boolean }): JSONDoc => {
			const baseDoc =
				!options?.suggestions && part.base?.((other) => other.toJSON({ suggestions: true }));
			if (baseDoc) return baseDoc;
			const data = r.docData();
			const children = (r.view().kids.get(null) ?? []).map((k) => r.blockJSON(k.id));
			return Object.keys(data).length ? { data: data as JSONDoc['data'], children } : { children };
		};

		const api = {
			project: () => project(doc),
			toJSON,
			blockJSON: byRef(r.blockJSON),
			childrenIds: byRef(r.childrenIds),
			positionOf: byRef(r.positionOf),
			pathOf: byRef(r.pathOf),
			parentOf: byRef(parentOf),
			ancestorsOf: byRef((id: BlockId) => r.ancestorsOf(id)),
			listBlockIds: () => listBlockIds(doc),
			blockText: byRef((id: BlockId) => blockText(doc, id)),
			blockTypeOf: byRef(r.blockTypeOf),
			blockDataOf: byRef(r.blockDataOf),
			docData: r.docData,
			dataItemIds: r.dataItemIds,
			dataPreview: r.dataPreview,
			blockAttribution: byRef((id: BlockId): BlockAttribution | undefined =>
				blockAttributionOf(doc, id)
			),
			displayLength: byRef(r.displayLength),
			contentItems: byRef(r.contentItems),
			hasBlock: byRef(r.hasBlock),
			isVisibleBlock: byRef(r.live),
			order: r.order,
			compare: (a: BlockId, b: BlockId) => r.compare(ref(a), ref(b)),
			next: byRef(r.next),
			previous: byRef(r.previous),
			anchorAt: byRef(anchorAt),
			resolveAnchor,
			isVoid: byRef(r.isVoid),
			isIsland: byRef(r.isIsland),
			isLines: byRef(r.isLines),
			isLayout: byRef(r.isLayout),
			isLayoutItem: byRef(r.isLayoutItem),
			besideAt: ops.besideAt,
			islandOf: byRef((id: BlockId) => r.islandOf(id)),
			isTable: byRef(r.isTable),
			isTableRow: byRef(r.isTableRow),
			isTableCell: byRef(r.isTableCell),
			tableOf: byRef(r.tableOf),
			tableColumns: byRef(r.tableColumns),
			tableGrid: byRef(r.tableGrid),
			insideIsland: byRef((id: BlockId) => r.insideIsland(id)),
			canPlace: ops.canPlace,
			canMerge: ops.canMerge,
			fits: ops.fits,
			nestParent: ops.nestParent,
			landingOf: ops.landingOf,
			runs: byRef(runsView.runs),
			onChange: events.onChange,
			...applied(prepare, apply),
			prepare,
			apply,
			compose,
			transact: <R>(fn: () => R, origin?: unknown): R => write(() => doc.transact(fn, origin)),
			get version() {
				return runsView.version() + part.v;
			}
		} satisfies DocumentOperations;

		const internal = {
			init: (opts?: Parameters<typeof init>[1]) => write(() => init(doc, opts)),
			seed: (value: JSONBlock[], data?: JsonObj) =>
				write(() => seed(doc, value, defaultType, data)),
			isInitialized: () => isInitialized(doc),
			schemaVersion: () => schemaVersion(doc),
			checkSchema: () => checkSchema(doc),
			assertSchema: () => assertSchema(doc),
			dispose: (): void => (funnel.dispose(), events.close()),
			createUndoManager,
			part,
			childSlots: (parent: BlockId | null) => r.view().kids.get(parent) ?? [],
			slotOf: byRef(r.slotOf),
			crdtId: byRef((id: BlockId) => crdtId(doc, id)),
			resolveBlock: byRef((id: BlockId) => resolveBlock(doc, id)),
			followUndo,
			rolesChanged: (place = true) => {
				kinds = new Map();
				declared = undefined;
				if (place) runsView.roles(roles);
			},
			defaultChild: byRef(ops.defaultChild),
			contentJSON: byRef(runsView.contentJSON),
			model: layers.model as L['model'],
			text: layers.text as L['text'],
			runsView,
			api: api as object
		};
		const facade = Object.defineProperties(
			internal,
			Object.getOwnPropertyDescriptors(api)
		) as typeof internal & typeof api;
		(facade as { _installLayout?: (e: { ops: typeof layoutOps }) => void })._installLayout = (
			e
		) => {
			installedLayout = e.ops;
		};
		(facade as { _installTable?: (e: { ops: typeof tableOps }) => void })._installTable = (e) => {
			installedTable = e.ops;
		};
		return facade;
	};
	return (doc: EngineDoc, config: EdytorDocConfig = {}) => make(doc, config);
};

/**
 * Bind the assembled model to a concrete engine surface. `Y` must be the
 * vendored v14 module — injected so this file type-checks structurally and
 * never imports vendor `.js` (see `engine-api.ts`). A document composes
 * this binding; {@link bindEdytorDoc} adds the room's purge and restore.
 */
export const bindDocModel = (Y: EngineApi) => {
	const M = bindModel(Y);
	const T = bindText(Y);
	const R = bindRuns(Y);
	const { init, seed } = bindSeed(Y, bindBlockAttribution(Y));
	return {
		SCHEMA,
		SCHEMA_VERSION,
		SCHEMA_NAME,
		META_KEY,
		init,
		restore,
		seed,
		isInitialized,
		schemaVersion,
		registryEmpty,
		checkSchema,
		assertSchema,
		SchemaMismatchError,
		create: docFacade(Y, { model: M, text: T }, { layoutOps, tableOps }),
		newDoc: (opts?: ConstructorParameters<EngineApi['Doc']>[0]): YDoc =>
			keepingReplaced(new Y.Doc(opts)),
		model: M,
		text: T,
		runs: R
	};
};

/**
 * {@link bindDocModel} with the room's tasks: only the public binding
 * (`bindCrdt(Y).doc`) reaches them, so an editor's graph holds neither.
 */
export const bindEdytorDoc = (Y: EngineApi) => {
	const { model, text, runs, ...binding } = bindDocModel(Y);
	return {
		purge: bindPurge(Y).purge,
		horizonOf: (doc: EngineDoc) => readHorizon(doc),
		restoreTo: restoreDocument,
		model,
		text,
		runs,
		...binding
	};
};
