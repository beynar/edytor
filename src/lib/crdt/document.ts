import type { MarkEdge } from './text/marks.js';
import { DEV } from 'esm-env';
import { Y } from './engine.js';
import type { EngineApi, EngineDoc, YDoc, YUndoManager } from './engine-api.js';
import { asEngineDoc } from './structs.js';
import type { DocumentOperations } from './operations.js';
import { propsProxy } from './props.js';
import {
	bindAttribution,
	type AttributionBinding,
	type AttributionController,
	type DocumentAttribution
} from './attribution/index.js';
import { profileOf } from './attribution/attribution.js';
import {
	docFacade,
	DocumentDestroyedError,
	DEFAULT_HISTORY_LIMIT,
	isInitialized,
	type BlockRole,
	type DocFacade,
	type EdytorDocConfig
} from './edytor-doc.js';
import { assertAdmission, assertSchema, bindAdmission, checkSchema } from './admission.js';
import { layoutOps } from './doc/layoutOps.js';
import { tableOps } from './doc/tableOps.js';
import { Awareness } from './protocols/awareness.js';
import { callEach } from './protocols/observable.js';
import type { EdytorSync, EdytorSyncCleanup } from './providers/index.js';
import { SyncRefusedError } from './providers/room.js';
import { TRANSACTION } from '../constants.js';
import type { JSONDoc } from '../utils/json.js';
import {
	defaultSemantics,
	facadeConfigOf,
	mergeSemantics,
	normalizeRole,
	SemanticConflictError,
	semanticsDigest
} from './semantics.js';

export { SemanticConflictError, DocumentDestroyedError };

/** Refuse `op` on a destroyed document. */
const alive = (document: EdytorDocument, op: string): void => {
	if (document.destroyed) throw new DocumentDestroyedError(op);
};

/** Local actor identity — durable across replicas, independent of presence profiles. */
export type DocumentActor = { id: string; name?: string; color?: string };
/**
 * Document-level semantic configuration — the structural subset of what
 * plugin `BlockDefinition`s carry (roles, `rendersContent`, `defaultChild`)
 * plus the default block type. Snippets/DOM hooks are deliberately NOT
 * part of this: they are view-side rendering policy.
 */
export type DocumentSemanticsConfig = {
	/** Structural role per block type (`{void?, island?, lines?, layout?}` — absent flags mean false). */
	roles?: Record<string, BlockRole>;
	/** Whether a kind renders its own content slot (undeclared kinds do). */
	rendersContent?: Record<string, boolean>;
	/** Default child type per parent type (undeclared parents take `defaultType`). */
	defaultChild?: Record<string, string>;
	/** Default block type — the root's default child and the bootstrap block. */
	defaultType?: string;
	/**
	 * Per mark, its edge (its record's `edge`) — where a concurrent insert
	 * at each end of a mark lands. Undeclared marks are `inclusive`.
	 */
	marks?: Record<string, { edge?: MarkEdge }>;
};
export type DocumentOptions = {
	/** Local actor — anonymous opaque id when absent. */
	actor?: DocumentActor;
	/**
	 * Up-front semantic configuration (views may also seed via
	 * `adoptSemantics`). `createDocument` and `loadDocument` default to
	 * `defaultSemantics`, the bundled plugins' roles the room holds too;
	 * `{}` checks no roles. `attachDocument` (the doc a view composes)
	 * defaults to none: its views contribute their plugins' roles.
	 */
	semantics?: DocumentSemanticsConfig;
	/**
	 * Borrow an existing awareness instance instead of creating one —
	 * `destroy()` will NOT destroy it (same owned/borrowed rule as the doc).
	 * Borrowing still has the construction side effect of publishing this
	 * document's identity onto it: `setLocalStateField('actor', …)` (and
	 * `'user'` when name/color are supplied) runs on the injected instance,
	 * so a caller sharing one awareness across documents sees the LAST
	 * attached document's actor.
	 */
	awareness?: Awareness;
	/**
	 * History tuning — applied when the document's undo manager attaches.
	 * `captureTimeout` is the merge window in ms (engine default 500):
	 * commits closer than this fuse into one undo step; `0` makes every
	 * commit its own step. `limit` is the number of undo steps kept (default
	 * {@link DEFAULT_HISTORY_LIMIT}, 200; `Infinity` keeps every step): an
	 * older step is dropped and the deleted content it kept is collected.
	 * {@link EdytorDocument.clearHistory} drops both stacks.
	 */
	history?: { captureTimeout?: number; limit?: number };
	/**
	 * Decide an EMPTY document only from a provider that synced: the
	 * room answered, or a local store hydrated. A provider's bound or
	 * failure never seeds it, so a first visit offline writes nothing — no
	 * seed of `value` that a different seed in the room would later meet as
	 * duplicate blocks — and stays `pending` (a view keeps it read-only)
	 * until the document is fetched once. A document holding content is
	 * decided as before; an explicit {@link EdytorDocument.sync} still
	 * decides.
	 */
	requireHydration?: boolean;
};
export type CreateDocumentOptions = DocumentOptions & { value?: JSONDoc };
export type LoadDocumentOptions = DocumentOptions;

/** Raised when a readiness-gated service is used on a pending document. */
export class DocumentNotReadyError extends Error {
	constructor(service: string) {
		super(`${service}: the document is not ready (call document.sync() first)`);
		this.name = 'DocumentNotReadyError';
	}
}

/**
 * How the document's content state was decided — the distinction the
 * readiness contract requires:
 * - `pending` — undecided (created without a value or attached before
 *   `sync()`; a provider may still hydrate — nothing bootstrapped,
 *   nothing broadcast). Reads/attaches/`sync()` legal, `history`
 *   refuses;
 * - `local` — seeded locally (`createDocument({value})`, or `sync()` on a
 *   still-fresh doc — seed-if-empty bootstrap included). Full surface
 *   legal;
 * - `hydrated` — the doc was already initialized when `sync()` ran:
 *   provider-applied remote state or a `loadDocument` restore (schema
 *   asserted, content untouched). Full surface legal.
 *
 * `sync()` is the only transition out of `pending`, and it is the
 * document-side admission re-check: a doc that arrived in a problem
 * state (unversioned/unsupported/foreign — e.g. via raw
 * `applyUpdate` bypass writes) refuses there with a typed error, stays
 * `pending`, and preserves the state — never silently becoming `local`.
 */
export type DocumentReadiness = 'pending' | 'local' | 'hydrated';
/**
 * How long (ms) an empty document waits for a provider that has not
 * settled before it decides without it (settle-or-bound) — the bound a
 * provider that cannot report "settled" gets, counted from its attach. A
 * factory sets its own with `sync.bound`, or arms it from transport state
 * (`bound: Infinity` + the payload's `armBound`, as the websocket sync
 * does: from the socket's open, so a slow dial never counts).
 */
export const DEFAULT_READINESS_BOUND = 1000;

/**
 * DEV: publish the digest of a document's roles in its presence
 * (`semantics`, {@link semanticsDigest}), so a room reading other roles
 * logs the kinds they differ on (`semanticsMismatch`). Re-published at
 * each adoption; a production build advertises nothing.
 */
const advertise = (
	awareness: Awareness,
	config: ReturnType<typeof mergeSemantics>,
	defaultType: string
): void => awareness.setLocalStateField('semantics', semanticsDigest({ ...config, defaultType }));

/**
 * DEV: `layout` needs a default child (its item kind); `lines` needs an
 * island with a default child (its line kind), and
 * the line kind belongs to it — outside such an island a block of that
 * kind shows as its parent's default child, so a kind other blocks use
 * (the default type, another kind's default child) would be recast.
 */
const warnLines = (
	capability: { config: ReturnType<typeof mergeSemantics>; of: ReturnType<typeof facadeConfigOf> },
	defaultType: string
): void => {
	const { roles, defaultChild } = capability.config;
	for (const [type, role] of Object.entries(roles)) {
		if (role.layout && !Object.hasOwn(defaultChild, type))
			console.warn(
				`[edytor] "${type}" declares \`layout\` without a \`defaultChild\` (its column kind): it is no layout.`
			);
		if (role.table && !Object.hasOwn(defaultChild, type))
			console.warn(
				`[edytor] "${type}" declares \`table\` without a \`defaultChild\` (its row kind): it is no table.`
			);
		if (!role.lines) continue;
		const line = capability.of.defaultChildOf(type);
		if (!role.island || line === undefined) {
			console.warn(
				`[edytor] "${type}" declares \`lines\` without \`island\` and a \`defaultChild\`: it holds no lines.`
			);
			continue;
		}
		if (
			line === defaultType ||
			Object.entries(defaultChild).some(
				([other, child]) => child === line && !capability.of.roleOf(other)?.lines
			)
		)
			console.warn(
				`[edytor] "${type}" holds lines of "${line}", a kind other blocks use: outside "${type}" they show as their parent's default child. Give its lines a kind of their own.`
			);
	}
};

/** What a document's user may do in its room (`EdytorDocument.access`). */
export type DocumentAccess = 'write' | 'suggest' | 'comment' | 'read';

/** Internal constructor bag — use {@link createDocument}/{@link loadDocument}/{@link attachDocument}. */
export type EdytorDocumentInit = {
	doc: YDoc;
	/** Whether `destroy()` may `doc.destroy()` — true only for document-allocated docs. */
	ownsDoc: boolean;
	/** The facade factory this document composes (injected by `bindDocument`). */
	facade: (doc: EngineDoc, config: EdytorDocConfig) => DocFacade;
	/** The bound attribution service (injected by `bindDocument`). */
	attribution: AttributionBinding;
	/** The engine this document's doc belongs to (for `encode`). */
	engine: EngineApi;
	/** The awareness class bound to this engine (same class for every engine). */
	awarenessCtor: typeof Awareness;
	actor?: DocumentActor;
	awareness?: Awareness;
	semantics?: DocumentSemanticsConfig;
	history?: { captureTimeout?: number; limit?: number };
	requireHydration?: boolean;
};

/**
 * The document's operations and reads are its own members
 * (`document.insertBlocks(…)`, `document.toJSON()`): see `DocumentOperations`.
 * `transact` is the document's (its local origin by default).
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export interface EdytorDocument extends Omit<DocumentOperations, 'transact'> {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export class EdytorDocument {
	/** The underlying engine doc — raw reads/providers borrow it; they never own it. */
	readonly doc: YDoc;
	/** @internal */
	/**
	 * The bound facade (one per document, shared by every view): the
	 * operations below, the index and the engine hooks. Attaching it holds
	 * the document's lease on the maintained runs view.
	 * @internal
	 */
	readonly facade: DocFacade;
	/** One shared awareness instance for every view/provider of this document. */
	readonly awareness: Awareness;
	/** The local actor identity (anonymous opaque id when none was supplied). */
	readonly actor: DocumentActor;
	/**
	 * The attribution surface — compact per-block records and the
	 * replicated actor dictionary (`u/` profiles, `c/` replica bindings).
	 * Ordinary edits perform no attribution
	 * writes — authorship lands inside the owning op's transaction as the
	 * block-level record (`blockattr` `<id>`)/`l` stamp. See
	 * `src/lib/crdt/attribution/attribution.ts` for the full contract.
	 * Access after teardown throws {@link DocumentDestroyedError} — same
	 * lifecycle contract as {@link history}.
	 *
	 * Reads are pull-model: record arrivals emit no attribution-specific
	 * change event — every fresh `block()`/`actors` call reads
	 * current replicated state.
	 */
	get attribution(): DocumentAttribution {
		alive(this, 'attribution');
		return this.#attributionCtl.view;
	}
	/**
	 * The document's own local-edit transaction origin — headless edits via
	 * {@link transact} carry it so history capture attributes them. (Views
	 * keep their own `TRANSACTION` instances — the class-level tracking
	 * covers them all while preserving each view's local/remote mirror
	 * distinction.)
	 */
	readonly transaction = new TRANSACTION();
	/**
	 * The live `trackedOrigins` set handed to the undo manager — checked
	 * live by the engine on every transaction, so origins may be added any
	 * time before/after history attaches. Contents:
	 * - `this.transaction` — the document's own headless local-edit origin;
	 * - `null` — untyped LOCAL transactions (direct `document.facade.<op>`
	 *   calls outside `document.transact`, raw `doc.transact(fn)` writes).
	 *   `null` can no longer admit remote state: `captureTransaction`
	 *   rejects every non-local commit before origins are even consulted —
	 *   keeping it preserves the documented headless-edit contract while
	 *   remote exclusion is enforced by `transaction.local`, not by origin
	 *   hygiene;
	 * - each attached view's `TRANSACTION` instance (via {@link trackOrigin}).
	 *
	 * Origins are tracked by IDENTITY, not class: a view's edits are only
	 * undoable through the document(s) it registered on — every view bound
	 * to ONE document shares its history. Views release their origin via
	 * {@link untrackOrigin} at teardown: already-captured stack items stay
	 * (their commits remain undoable), only FUTURE commits from the dead
	 * origin stop capturing.
	 */
	readonly #trackedOrigins = new Set<unknown>([this.transaction, null]);
	readonly #engine: EngineApi;
	readonly #ownsDoc: boolean;
	readonly #ownsAwareness: boolean;
	#_history: YUndoManager | undefined;
	readonly #attributionCtl: AttributionController;
	/**
	 * `true` when the attached manager was destroyed by something other
	 * than this document — its `destroy()` is a public engine surface, so
	 * an external caller can kill it while the document lives. The getter
	 * reattaches a fresh manager rather than handing back the corpse.
	 */
	#_readiness: DocumentReadiness = 'pending';
	private _destroyed = false;
	/**
	 * Attach references — every `createDocument`/`loadDocument`/
	 * `attachDocument` grants ONE; each {@link retain} grants one more.
	 * `destroy()` and a `retain()` release each consume exactly ONE
	 * reference; the document tears down only when the last release
	 * lands (deduplicated `attachDocument` shares this instance across
	 * callers/views).
	 */
	#refs = 1;
	/**
	 * The adopted semantics (every contribution, merged: `mergeSemantics`)
	 * and their lookups (`facadeConfigOf`, as the room reads its own).
	 */
	readonly #capability = { config: mergeSemantics(), of: facadeConfigOf({}) };
	#defaultType: string;
	readonly #historyOptions: { captureTimeout?: number; limit?: number } | undefined;
	/** {@link DocumentOptions.requireHydration}: an empty document waits for a provider's `synced`. */
	readonly requireHydration: boolean;
	/** Attached providers keyed by transport target: one per target. */
	#providers = new Map<unknown, EdytorSyncCleanup | undefined>();
	#pendingSyncs = 0;
	#healOff: (() => void) | undefined;
	#readyListeners = new Set<() => void>();
	/** The standing refusal of each attached target that reported one, oldest first. */
	#refusals = new Map<unknown, SyncRefusedError>();
	#refusalListeners = new Set<(refusal: SyncRefusedError) => void>();
	#data?: Record<string, any>;

	/** @internal */
	constructor(init: EdytorDocumentInit) {
		this.#engine = init.engine;
		this.doc = init.doc;
		this.#ownsDoc = init.ownsDoc;
		this.#defaultType = init.semantics?.defaultType ?? 'paragraph';
		const of = () => this.#capability.of;
		this.facade = init.facade(asEngineDoc(this.doc), {
			roleOf: (type) => of().roleOf(type),
			kinds: () => of().kinds(),
			defaultType: this.#defaultType,
			defaultChildOf: (type) => of().defaultChildOf(type),
			rendersContent: (type) => of().rendersContent(type),
			markEdge: (mark) => of().markEdge(mark),
			actor: () => this.actor,
			assertWritable: () => assertSchema(asEngineDoc(this.doc), 'document')
		});
		for (const name in this.facade.api)
			if (name !== 'transact')
				Object.defineProperty(this, name, {
					get: () => this.facade[name as keyof DocumentOperations],
					configurable: true
				});
		this.awareness = init.awareness ?? new init.awarenessCtor(this.doc);
		this.#ownsAwareness = init.awareness === undefined;
		this.#historyOptions = init.history;
		this.requireHydration = init.requireHydration === true;
		this.actor = init.actor ?? { id: `anon-${crypto.randomUUID()}` };
		this.awareness.setLocalStateField('actor', this.actor);
		const user = profileOf(this.actor);
		if (Object.keys(user).length) this.awareness.setLocalStateField('user', user);
		this.#attributionCtl = init.attribution.attach(asEngineDoc(this.doc), { actor: this.actor });
		if (init.semantics) this.adoptSemantics({ ...init.semantics, defaultType: undefined });
		else if (DEV) advertise(this.awareness, this.#capability.config, this.#defaultType);
	}

	/** @internal */
	_installLayout = (ext: { ops: typeof layoutOps }): void =>
		(this.facade as { _installLayout?: (ext: { ops: typeof layoutOps }) => void })._installLayout?.(
			ext
		);
	/** @internal */
	_installTable = (ext: { ops: typeof tableOps }): void =>
		(this.facade as { _installTable?: (ext: { ops: typeof tableOps }) => void })._installTable?.(
			ext
		);

	/**
	 * The document's properties as a live object (`crdt/props`): a read
	 * follows the document, and a write at any depth (`document.data.title
	 * = 'Notes'`, `document.data.tags.push('x')`, `delete …`) is the raw
	 * `patchData` operation at once, as `document.patchData(null, …)`. Not
	 * reactive by itself: a view's `edytor.data` is, and dispatches.
	 */
	get data(): Record<string, any> {
		return (this.#data ??= propsProxy(
			() => this.facade.docData(),
			(patches) => void this.facade.apply(this.facade.prepare.patchData(null, patches)),
			(path) => this.facade.dataItemIds(null, path)
		));
	}

	/** The replica id (`doc.clientID`) — identifies the replica, not the actor. */
	get clientID(): number {
		return this.doc.clientID;
	}
	/**
	 * `true` once the document's content state is decided — seeded locally
	 * or hydrated then synced. `false` while pending (a provider may still
	 * hydrate; nothing has been bootstrapped). See {@link readiness} for
	 * WHICH kind of ready.
	 */
	get ready(): boolean {
		return this.#_readiness !== 'pending';
	}
	/**
	 * `pending` | `local` | `hydrated` — distinguishes a locally-seeded
	 * ready from a provider-hydrated/restored ready (the contract consumers
	 * need to tell "I decided this content" from "sync brought it").
	 */
	get readiness(): DocumentReadiness {
		return this.#_readiness;
	}
	get destroyed(): boolean {
		return this._destroyed;
	}
	/**
	 * What this document's user may do, as its room said as it joined
	 * (`'write'` until a room says otherwise): `'suggest'` writes only
	 * suggestions, `'comment'` only comments, `'read'` nothing. The plugins
	 * read it (the shared suggestions' suggesting mode, the comments).
	 */
	access: DocumentAccess = 'write';
	/**
	 * `false` while the document carries a schema stamp this build cannot
	 * own (a foreign stamp got in despite the transport's inbound refusal):
	 * every write refuses with a `SchemaMismatchError`, and the providers
	 * neither persist nor broadcast it.
	 */
	get writable(): boolean {
		return checkSchema(asEngineDoc(this.doc)) === null;
	}

	/**
	 * Subscribe to {@link writable} transitions — the visible signal that
	 * the document turned read-only (once per transition, not per refused
	 * edit). Returns the unsubscribe. A listener that throws is logged: it
	 * runs inside the engine's `update` emit, which an error must not
	 * escape.
	 */
	onWritableChange = (listener: (writable: boolean) => void): (() => void) => {
		let last = this.writable;
		const watch = () => {
			if (this.writable !== last)
				callEach('[edytor-document] writable', [listener], (last = !last));
		};
		this.doc.on('update', watch);
		return () => this.doc.off('update', watch);
	};

	/** @internal */
	/**
	 * The capture timeout this document's history was configured with —
	 * the `attachDocument` dedupe compatibility check reads it (a reattach
	 * naming a different merge window is a conflict; the live manager
	 * cannot be retuned).
	 * @internal
	 */
	get historyCaptureTimeout(): number | undefined {
		return this.#historyOptions?.captureTimeout;
	}
	/**
	 * The undo steps this document's history keeps: the configured
	 * `history.limit`, else {@link DEFAULT_HISTORY_LIMIT}. The `attachDocument`
	 * dedupe check reads it (a reattach naming another limit is a conflict).
	 */
	get historyLimit(): number {
		return this.#historyOptions?.limit ?? DEFAULT_HISTORY_LIMIT;
	}

	/**
	 * The document-level semantic configuration (snapshot). The maps are
	 * copies — mutation is not supported; contribute via {@link adoptSemantics}.
	 */
	get semantics() {
		const { roles, rendersContent, defaultChild, marks } = this.#capability.config;
		return {
			defaultType: this.#defaultType,
			roles: new Map(Object.entries(roles).map(([k, v]) => [k, normalizeRole(v) as BlockRole])),
			rendersContent: new Map(Object.entries(rendersContent)),
			defaultChild: new Map(Object.entries(defaultChild)),
			marks: new Map(
				Object.entries(marks).map(([k, m]) => [k, (m.edge ?? 'inclusive') as MarkEdge])
			)
		};
	}

	/**
	 * The default child type under a parent of `parentType` (`null` = the
	 * root) — the one answer split, paragraph insert, merge-unnest, clear
	 * and root normalization apply against the new block's actual parent.
	 */
	defaultChild = (parentType: string | null): string =>
		(parentType !== null ? this.#capability.of.defaultChildOf(parentType) : undefined) ??
		this.#defaultType;

	/** Whether kind `type` renders its own content slot (undeclared kinds do). */
	rendersContent = (type: string): boolean => this.#capability.of.rendersContent(type);

	/**
	 * Contribute document-level semantics — the seam views use to seed the
	 * structural roles implied by their plugin block definitions.
	 *
	 * Merge rules:
	 * - a type with no adopted role yet ADOPTS the incoming role;
	 * - an already-adopted role must equal the incoming one — otherwise
	 *   {@link SemanticConflictError} (incompatible rules on one document);
	 * - `rendersContent` and `defaultChild` entries follow the same rule;
	 * - `defaultType` must match the document's when supplied.
	 *
	 * Atomic: everything validates before anything is adopted (the merge is
	 * `mergeSemantics`'s).
	 *
	 * Contributions are document-lifetime: they survive the contributing
	 * view's teardown, so sibling views keep the same structural rules.
	 */
	adoptSemantics = (config: DocumentSemanticsConfig): void => {
		alive(this, 'adoptSemantics');
		if (config.defaultType !== undefined && config.defaultType !== this.#defaultType)
			throw new SemanticConflictError('defaultType', this.#defaultType, config.defaultType);
		const merged = mergeSemantics(this.#capability.config, { ...config, defaultType: undefined });
		Object.assign(this.#capability, { config: merged, of: facadeConfigOf(merged) });
		if (DEV) {
			advertise(this.awareness, merged, this.#defaultType);
			warnLines(this.#capability, this.#defaultType);
		}
		this.facade.rolesChanged(
			Object.values(config.roles ?? {}).some((r) => r?.void || r?.island || r?.layout || r?.table)
		);
	};

	/**
	 * The readiness transition — decide the document's content state. This
	 * is the document-side admission re-check ({@link assertAdmission} —
	 * usable → schema → verdict, the same reads the transport layer's
	 * staging gate runs):
	 *
	 * - `'fresh'` verdict → the deterministic seed of `value` (one update from a writer hashed from the seed; an empty value seeds
	 *   one `defaultType` block; non-local, so never an undo step);
	 * - `'initialized'` verdict (provider-hydrated, or a loaded restore) →
	 *   the schema was just asserted; content is left alone;
	 * - a doc in a problem state (unversioned/unsupported/foreign schema
	 *   claim — possible via raw `applyUpdate` writes that
	 *   bypass the transport gate) REFUSES readiness: the typed error
	 *   propagates, the document stays `pending`, and the doc's state is
	 *   preserved. Retrying after the state heals (e.g. a remote update
	 *   supplies the missing version stamp) is legal;
	 * - then the default local history attaches (capture starts AFTER the
	 *   bootstrap — the facade's `createUndoManager` preserves that
	 *   invariant internally as well).
	 *
	 * Idempotent: a second call (the provider `synced` callback racing a
	 * local seed, a second view's `sync()`) is a no-op. Remote updates do
	 * not bootstrap — only this call (or `createDocument({value})`) does.
	 */
	sync = (value: JSONDoc = { children: [] }): void => {
		alive(this, 'sync');
		if (this.#_readiness !== 'pending') return;
		if (assertAdmission(asEngineDoc(this.doc), 'document') === 'initialized')
			this.#_readiness = 'hydrated';
		else {
			this.facade.seed(value.children, value.data);
			this.#_readiness = 'local';
		}
		this.#attachHistory();
		const listeners = [...this.#readyListeners];
		this.#readyListeners.clear();
		callEach('[edytor-document] ready', listeners);
	};

	/**
	 * The default local history (the registry-scoped undo manager —
	 * `undo`/`redo`/`stopCapturing`/stacks). Lazy: attaches at `sync()`,
	 * or on first access once the document is decided — it NEVER seeds
	 * content itself (accessing it on a pending doc throws
	 * {@link DocumentNotReadyError} instead of silently seeding).
	 */
	get history(): YUndoManager {
		alive(this, 'history');
		let history = this.#_history;
		if (history && !this.#trackedOrigins.has(history)) this.#_history = history = undefined;
		if (!history) {
			if (this.#_readiness === 'pending') throw new DocumentNotReadyError('history');
			history = this.#attachHistory();
		}
		return history;
	}

	/**
	 * Track a local-edit transaction origin for history capture — the seam
	 * views use to enroll their own `TRANSACTION` instance in this
	 * document's history. The set is consulted live by the undo manager, so
	 * registering works before or after history attaches; capturing is
	 * per-registered-instance — an origin registered on a DIFFERENT
	 * document is not captured here (undo stays local unless the document
	 * is actually shared). Origins are released via {@link untrackOrigin}
	 * on view teardown — already-captured ops stay undoable.
	 */
	trackOrigin = (origin: unknown): void => {
		alive(this, 'trackOrigin');
		this.#trackedOrigins.add(origin);
	};

	/**
	 * Release a previously-tracked origin — the view-teardown counterpart
	 * of {@link trackOrigin}. Safe because the undo manager consults the
	 * set live at commit time: already-captured stack items stay undoable,
	 * only FUTURE commits from the released origin stop capturing. Silent
	 * no-op once the document is destroyed (teardown ordering must never
	 * throw — a dead document has already dropped its manager anyway).
	 */
	untrackOrigin = (origin: unknown): void => {
		if (!this._destroyed) this.#trackedOrigins.delete(origin);
	};

	#attachHistory(): YUndoManager {
		return (this.#_history ??= this.facade.createUndoManager({
			trackedOrigins: this.#trackedOrigins,
			captureTimeout: this.#historyOptions?.captureTimeout,
			limit: this.historyLimit,
			captureTransaction: (tr: { local?: boolean }) => tr.local !== false
		}));
	}

	/**
	 * Drop the undo/redo stacks. The undo stack already keeps only its
	 * newest `history.limit` steps; call this where undo no longer makes
	 * sense, e.g. after a save checkpoint. No-op while history has not
	 * attached (there is nothing to clear — it does NOT force attach or throw
	 * on pending).
	 */
	clearHistory = (): void => {
		alive(this, 'clearHistory');
		this.#_history?.clear();
	};

	/**
	 * End this session's history: the page it was edited in left for good.
	 * Every step is dropped, and what this replica deleted is released: the
	 * text its deletes hid is deleted for good now, and the room's purge
	 * removes the blocks it deleted at its next run, without waiting for the
	 * purge horizon (one small write, sent if the connection still can). A
	 * view calls it at a `pagehide` the back/forward cache keeps nothing of;
	 * a page kept there, or one that lost its connection, keeps its history.
	 * Undo starts empty afterwards. No-op while history has not attached, and
	 * on a destroyed document.
	 */
	endHistory = (): void => {
		if (!this._destroyed) this.#_history?.end();
	};

	/**
	 * Local document transaction — headless edits, one undo step per call
	 * (`origin`: another origin, which the document's history tracks only
	 * when it is tracked).
	 */
	transact = <T>(cb: () => T, origin: unknown = this.transaction): T => {
		alive(this, 'transact');
		return this.facade.transact(cb, origin);
	};

	/**
	 * Subscribe to the readiness transition — fires once, synchronously,
	 * inside {@link sync} when `_readiness` leaves `'pending'` (every
	 * decision path goes through `sync()`: provider `synced`, local seed,
	 * explicit call). A listener registered on an already-ready document
	 * is never called — check {@link ready} first. Each listener is
	 * invoked in isolation: a throwing waiter cannot starve siblings or
	 * break the transition.
	 */
	onReady = (listener: () => void): (() => void) => {
		if (this._destroyed) return () => {};
		this.#readyListeners.add(listener);
		return () => void this.#readyListeners.delete(listener);
	};

	/**
	 * Whether an attached provider has neither settled nor reached its
	 * bound. An editable view decides a pending document only when none is.
	 */
	get syncPending(): boolean {
		return this.#pendingSyncs > 0;
	}
	/**
	 * The server's refusal of a provider (a `1008`/`4xxx` close — see
	 * `SyncRefusedError`), the latest still standing: that provider
	 * stopped. An empty document stays `pending` rather than seed content
	 * the room refused. A refusal belongs to the provider that reported
	 * it: releasing that provider, or its own later sync (a `connect()`
	 * after a refreshed token), lifts it.
	 */
	get syncRefusal(): SyncRefusedError | undefined {
		return [...this.#refusals.values()].at(-1);
	}

	/**
	 * Subscribe to provider refusals ({@link syncRefusal}). A listener
	 * registered after one is not called for it. Returns the unsubscribe.
	 */
	onSyncRefused = (listener: (refusal: SyncRefusedError) => void): (() => void) => {
		if (this._destroyed) return () => {};
		this.#refusalListeners.add(listener);
		return () => void this.#refusalListeners.delete(listener);
	};

	/**
	 * The readiness decision: a document with content is decided
	 * (`hydrated`) as soon as any provider settles; an EMPTY one only once
	 * every attached provider settled or reached its bound, and then it
	 * seeds `value` — never while a provider's {@link syncRefusal} stands. A
	 * refused admission leaves it pending, read-only and quarantined; it
	 * decides again when it turns writable (the refusal propagates to the
	 * reporting provider only).
	 */
	private _decide(value: JSONDoc | undefined, report = false, synced = false): void {
		if (this._destroyed || this.ready) return;
		const init = isInitialized(asEngineDoc(this.doc));
		if (
			!init &&
			((this.requireHydration && !synced) || this.#pendingSyncs > 0 || this.#refusals.size > 0)
		)
			return;
		try {
			this.sync(value);
		} catch (error) {
			this.#healOff ??= this.onWritableChange((writable) => {
				if (!writable) return;
				this.#healOff?.();
				this.#healOff = undefined;
				this._decide(value);
			});
			if (report) throw error;
		}
	}

	/**
	 * Attach a provider sync factory to this document (headless `EdytorSync`
	 * path — the same contract views use). The provider stays pending until
	 * it reports `synced` or the terminal `failed`, is torn down, or its
	 * bound elapses: `sync.bound` ms from the attach,
	 * {@link DEFAULT_READINESS_BOUND} for a provider that cannot report
	 * settled, or {@link DEFAULT_READINESS_BOUND} from each `armBound()`
	 * (`holdBound()` stops it until the next arm).
	 * Each settle runs the readiness decision ({@link _decide}); a
	 * `SyncRefusedError` is recorded as the target's {@link syncRefusal}
	 * until its release or its next `synced`, and decides only a document
	 * that holds content (an empty one never seeds over it).
	 * Releasing a refused provider decides with the providers still
	 * attached; with none, the document stays pending.
	 * A factory that throws never attached: its error propagates and it
	 * decides nothing. A transport target
	 * (`sync.target`, else the factory) already attached is a no-op: the
	 * document keeps one provider per target. The returned cleanup is also
	 * tracked: {@link destroy} runs it; it frees the target. A sync attaches
	 * a companion (the websocket sync's local store) through the payload's
	 * `attach`: a provider of its own, under the same rules.
	 */
	attachSync = (sync: EdytorSync, opts: { value?: JSONDoc } = {}): EdytorSyncCleanup | void => {
		alive(this, 'attachSync');
		const target = sync.target ?? sync;
		if (this.#providers.has(target)) return;
		this.#pendingSyncs++;
		let pending = true;
		const settle = (): boolean => {
			if (!pending) return false;
			pending = false;
			clearTimeout(bound);
			this.#pendingSyncs--;
			return true;
		};
		const decide = () => settle() && this._decide(opts.value);
		const ms = sync.bound ?? DEFAULT_READINESS_BOUND;
		let bound = Number.isFinite(ms) ? setTimeout(decide, ms) : undefined;
		let cleanup: ReturnType<EdytorSync>;
		try {
			cleanup = sync({
				doc: this.doc,
				awareness: this.awareness,
				synced: () => {
					settle();
					this.#refusals.delete(target);
					this._decide(opts.value, true, true);
				},
				failed: (error: unknown) => {
					if (!(error instanceof SyncRefusedError)) return void decide();
					settle();
					if (this._destroyed) return;
					this.#refusals.delete(target);
					this.#refusals.set(target, error);
					callEach('[edytor-document] refusal', [...this.#refusalListeners], error);
					this._decide(opts.value);
				},
				armBound: () => {
					if (!pending) return;
					clearTimeout(bound);
					bound = setTimeout(decide, DEFAULT_READINESS_BOUND);
				},
				holdBound: () => clearTimeout(bound),
				attach: (companion) => this.attachSync(companion, opts),
				access: (access) => void (this.access = access)
			});
		} catch (error) {
			settle();
			throw error;
		}
		if (typeof cleanup !== 'function') {
			this.#providers.set(target, undefined);
			return cleanup;
		}
		const release = (): ReturnType<EdytorSyncCleanup> => {
			if (this.#providers.get(target) !== release) return;
			this.#providers.delete(target);
			const refused = this.#refusals.delete(target);
			decide();
			const result = cleanup();
			if (refused && this.#providers.size) this._decide(opts.value);
			return result;
		};
		this.#providers.set(target, release);
		return release;
	};

	/** Full replicated state as a v14 update — `loadDocument` restores it on a fresh replica. */
	encode = (): Uint8Array => this.#engine.encodeStateAsUpdate(this.doc);

	/**
	 * Acquire one more attach reference and return its ONE-SHOT release
	 * capability. A deduplicated `attachDocument` hands every
	 * holder the SAME object, so `destroy()` calls cannot be
	 * authenticated per caller — a holder that destroys more times than
	 * references it acquired consumes ANOTHER holder's reference. The
	 * returned release cannot over-release: calling it twice is a
	 * no-op. Direct consumers sharing a document should pair
	 * `retain()`/release per holder instead of calling `destroy()` per
	 * share; view-driven releases stay on `destroy()` (one per view
	 * lifecycle).
	 */
	retain = (): (() => void) => {
		alive(this, 'retain');
		this.#refs++;
		let released = false;
		return () => {
			if (!released) {
				released = true;
				this.#releaseReference();
			}
		};
	};

	/**
	 * Release ONE attach reference. Every `createDocument`/`loadDocument`/
	 * `attachDocument` grants exactly ONE reference — release it by
	 * calling `destroy()` ONCE; the teardown runs only when the LAST
	 * reference releases (a deduplicated `attachDocument` keeps the
	 * document alive for every holder). The shared handle cannot tell
	 * callers apart: calling `destroy()` more times than references you
	 * acquired releases references held by other callers — acquire
	 * additional references through {@link retain} instead, whose
	 * one-shot release capability makes over-release impossible.
	 *
	 * Order mirrors the old `Edytor.destroy()` teardown: provider/sync
	 * cleanups (tracked `attachSync` registrations), the undo manager's doc
	 * observers, the facade's doc `update` subscription + run-view lease,
	 * the awareness instance (only when the document created it), and
	 * finally `doc.destroy()` (only when the document allocated the doc —
	 * `attachDocument`/`{doc}`-injection paths skip it: borrowing a raw doc
	 * grants no destruction authority). Post-teardown calls are a no-op.
	 */
	destroy = (): void => this.#releaseReference();

	/** Shared reference release — `destroy()` and `retain()` closures land here. */
	#releaseReference(): void {
		if (this._destroyed || --this.#refs > 0) return;
		this.#refs = 0;
		this._destroyed = true;
		this.#readyListeners.clear();
		this.#healOff?.();
		const rethrow = (error: unknown) =>
			setTimeout(() => {
				throw error;
			});
		for (const release of [...this.#providers.values()]) {
			try {
				const r = release?.();
				if (r && typeof r === 'object' && 'catch' in r) void (r as Promise<void>).catch(rethrow);
			} catch (error) {
				rethrow(error);
			}
		}
		this.#_history?.destroy();
		this.#attributionCtl.destroy();
		this.facade.dispose();
		if (this.#ownsAwareness) this.awareness.destroy();
		if (this.#ownsDoc) this.doc.destroy();
	}
}

export type DocumentBinding = ReturnType<typeof bindDocument>;

const attached = new WeakMap<YDoc, EdytorDocument>();

let _viewFacade: ReturnType<typeof docFacade<{ model: undefined; text: undefined }>> | undefined;
let _viewAttribution: AttributionBinding | undefined;

/**
 * Lean CRDT document for view-owned collaborative sessions & snapshots:
 * omits headless-only `layoutOps`, `tableOps`, `defaultSemantics`, and
 * `bindAdmission` (`ColumnsPlugin` and `TablePlugin` install layout/table ops
 * when mounted).
 * @internal
 */
export const createViewDocument = (options: DocumentOptions = {}): EdytorDocument => {
	const doc = new Y.Doc();
	const document = new EdytorDocument({
		...options,
		doc,
		ownsDoc: true,
		semantics: options.semantics,
		facade: (_viewFacade ??= docFacade(Y, { model: undefined, text: undefined })),
		attribution: (_viewAttribution ??= bindAttribution(Y)),
		engine: Y,
		awarenessCtor: Awareness
	});
	attached.set(doc, document);
	return document;
};

/**
 * Bind the document surface to a concrete engine — same injection pattern
 * as `bindCrdt`. The production path uses the module-level
 * {@link createDocument}/{@link loadDocument}/{@link attachDocument}
 * (bound once to the vendored engine); alternate engine instances bind
 * their own surface here.
 */
export const bindDocument = (Y: EngineApi) => {
	const facade = docFacade(Y, { model: undefined, text: undefined }, { layoutOps, tableOps });
	const attribution = bindAttribution(Y);
	const admission = bindAdmission(Y);

	const init = (
		doc: YDoc,
		ownsDoc: boolean,
		options: DocumentOptions,
		semantics = options.semantics
	): EdytorDocument => {
		const document = new EdytorDocument({
			...options,
			doc,
			ownsDoc,
			semantics,
			facade,
			attribution,
			engine: Y,
			awarenessCtor: Awareness
		});
		attached.set(doc, document);
		return document;
	};

	const syncOrDestroy = (document: EdytorDocument, value?: JSONDoc): EdytorDocument => {
		try {
			document.sync(value);
		} catch (error) {
			document.destroy();
			throw error;
		}
		return document;
	};

	return {
		createDocument(options: CreateDocumentOptions = {}): EdytorDocument {
			const doc = new Y.Doc();
			assertAdmission(asEngineDoc(doc), 'created document');
			const document = init(doc, true, options, options.semantics ?? defaultSemantics);
			return options.value !== undefined ? syncOrDestroy(document, options.value) : document;
		},

		loadDocument(update: Uint8Array, options: LoadDocumentOptions = {}): EdytorDocument {
			const doc = admission.admitUpdate(update, 'loaded document');
			return syncOrDestroy(init(doc, true, options, options.semantics ?? defaultSemantics));
		},

		attachDocument(doc: YDoc, options: DocumentOptions = {}): EdytorDocument {
			if ((doc as { isDestroyed?: boolean }).isDestroyed)
				throw new DocumentDestroyedError('attachDocument');
			const existing = attached.get(doc);
			if (existing && !existing.destroyed) {
				if (options.awareness !== undefined && options.awareness !== existing.awareness)
					throw new SemanticConflictError(
						'awareness instance',
						'the attached awareness',
						'a different injected awareness'
					);
				for (const [subject, live, wanted] of [
					['actor.id', existing.actor.id, options.actor?.id],
					[
						'history.captureTimeout',
						existing.historyCaptureTimeout,
						options.history?.captureTimeout
					],
					['history.limit', existing.historyLimit, options.history?.limit],
					['requireHydration', existing.requireHydration, options.requireHydration]
				] as const)
					if (wanted !== undefined && wanted !== live)
						throw new SemanticConflictError(subject, live, wanted);
				if (options.semantics !== undefined) existing.adoptSemantics(options.semantics);
				existing.retain();
				return existing;
			}
			assertAdmission(asEngineDoc(doc), 'attached document');
			return init(doc, false, options);
		}
	};
};

let _productionBinding: DocumentBinding | undefined;
const binding = () => (_productionBinding ??= bindDocument(Y));
/** See {@link DocumentBinding.createDocument}. */
export const createDocument = (options?: CreateDocumentOptions): EdytorDocument =>
	binding().createDocument(options);
/** See {@link DocumentBinding.loadDocument}. */
export const loadDocument = (update: Uint8Array, options?: LoadDocumentOptions): EdytorDocument =>
	binding().loadDocument(update, options);
/** See {@link DocumentBinding.attachDocument}. */
export const attachDocument = (doc: YDoc, options?: DocumentOptions): EdytorDocument =>
	binding().attachDocument(doc, options);
