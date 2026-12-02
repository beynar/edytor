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

const alive = (document: EdytorDocument, op: string): void => {
	if (document.destroyed) throw new DocumentDestroyedError(op);
};

export type DocumentActor = { id: string; name?: string; color?: string };
export type DocumentSemanticsConfig = {
	roles?: Record<string, BlockRole>;
	rendersContent?: Record<string, boolean>;
	defaultChild?: Record<string, string>;
	defaultType?: string;
	marks?: Record<string, { edge?: MarkEdge }>;
};
export type DocumentOptions = {
	actor?: DocumentActor;
	semantics?: DocumentSemanticsConfig;
	awareness?: Awareness;
	history?: { captureTimeout?: number; limit?: number };
	requireHydration?: boolean;
};
export type CreateDocumentOptions = DocumentOptions & { value?: JSONDoc };
export type LoadDocumentOptions = DocumentOptions;

export class DocumentNotReadyError extends Error {
	constructor(service: string) {
		super(`${service}: the document is not ready (call document.sync() first)`);
		this.name = 'DocumentNotReadyError';
	}
}

export type DocumentReadiness = 'pending' | 'local' | 'hydrated';
export const DEFAULT_READINESS_BOUND = 1000;

const advertise = (
	awareness: Awareness,
	config: ReturnType<typeof mergeSemantics>,
	defaultType: string
): void => awareness.setLocalStateField('semantics', semanticsDigest({ ...config, defaultType }));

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

export type DocumentAccess = 'write' | 'suggest' | 'comment' | 'read';

export type EdytorDocumentInit = {
	doc: YDoc;
	ownsDoc: boolean;
	facade: (doc: EngineDoc, config: EdytorDocConfig) => DocFacade;
	attribution: AttributionBinding;
	engine: EngineApi;
	awarenessCtor: typeof Awareness;
	actor?: DocumentActor;
	awareness?: Awareness;
	semantics?: DocumentSemanticsConfig;
	history?: { captureTimeout?: number; limit?: number };
	requireHydration?: boolean;
};

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export interface EdytorDocument extends Omit<DocumentOperations, 'transact'> {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export class EdytorDocument {
	readonly doc: YDoc;
	/** @internal */
	readonly facade: DocFacade;
	readonly awareness: Awareness;
	readonly actor: DocumentActor;
	readonly transaction = new TRANSACTION();
	readonly #trackedOrigins = new Set<unknown>([this.transaction, null]);
	readonly #engine: EngineApi;
	readonly #ownsDoc: boolean;
	readonly #ownsAwareness: boolean;
	#_history: YUndoManager | undefined;
	readonly #attributionCtl: AttributionController;
	#_readiness: DocumentReadiness = 'pending';
	private _destroyed = false;
	#refs = 1;
	readonly #capability = { config: mergeSemantics(), of: facadeConfigOf({}) };
	#defaultType: string;
	readonly #historyOptions: { captureTimeout?: number; limit?: number } | undefined;
	readonly requireHydration: boolean;
	#providers = new Map<unknown, EdytorSyncCleanup | undefined>();
	#pendingSyncs = 0;
	#healOff: (() => void) | undefined;
	#readyListeners = new Set<() => void>();
	#refusals = new Map<unknown, SyncRefusedError>();
	#refusalListeners = new Set<(refusal: SyncRefusedError) => void>();
	#data?: Record<string, any>;
	access: DocumentAccess = 'write';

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

	get attribution(): DocumentAttribution {
		alive(this, 'attribution');
		return this.#attributionCtl.view;
	}

	get data(): Record<string, any> {
		return (this.#data ??= propsProxy(
			() => this.facade.docData(),
			(patches) => void this.facade.apply(this.facade.prepare.patchData(null, patches)),
			(path) => this.facade.dataItemIds(null, path)
		));
	}

	get clientID(): number {
		return this.doc.clientID;
	}
	get ready(): boolean {
		return this.#_readiness !== 'pending';
	}
	get readiness(): DocumentReadiness {
		return this.#_readiness;
	}
	get destroyed(): boolean {
		return this._destroyed;
	}
	get writable(): boolean {
		return checkSchema(asEngineDoc(this.doc)) === null;
	}

	onWritableChange = (listener: (writable: boolean) => void): (() => void) => {
		let last = this.writable;
		const watch = () => {
			if (this.writable !== last) callEach('[edytor-document] writable', [listener], (last = !last));
		};
		this.doc.on('update', watch);
		return () => this.doc.off('update', watch);
	};

	/** @internal */
	get historyCaptureTimeout(): number | undefined {
		return this.#historyOptions?.captureTimeout;
	}
	get historyLimit(): number {
		return this.#historyOptions?.limit ?? DEFAULT_HISTORY_LIMIT;
	}

	get semantics() {
		const { roles, rendersContent, defaultChild, marks } = this.#capability.config;
		return {
			defaultType: this.#defaultType,
			roles: new Map(Object.entries(roles).map(([k, v]) => [k, normalizeRole(v) as BlockRole])),
			rendersContent: new Map(Object.entries(rendersContent)),
			defaultChild: new Map(Object.entries(defaultChild)),
			marks: new Map(Object.entries(marks).map(([k, m]) => [k, (m.edge ?? 'inclusive') as MarkEdge]))
		};
	}

	defaultChild = (parentType: string | null): string =>
		(parentType !== null ? this.#capability.of.defaultChildOf(parentType) : undefined) ??
		this.#defaultType;

	rendersContent = (type: string): boolean => this.#capability.of.rendersContent(type);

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

	trackOrigin = (origin: unknown): void => {
		alive(this, 'trackOrigin');
		this.#trackedOrigins.add(origin);
	};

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

	clearHistory = (): void => {
		alive(this, 'clearHistory');
		this.#_history?.clear();
	};

	endHistory = (): void => {
		if (!this._destroyed) this.#_history?.end();
	};

	transact = <T>(cb: () => T, origin: unknown = this.transaction): T => {
		alive(this, 'transact');
		return this.facade.transact(cb, origin);
	};

	onReady = (listener: () => void): (() => void) => {
		if (this._destroyed) return () => {};
		this.#readyListeners.add(listener);
		return () => void this.#readyListeners.delete(listener);
	};

	get syncPending(): boolean {
		return this.#pendingSyncs > 0;
	}
	get syncRefusal(): SyncRefusedError | undefined {
		return [...this.#refusals.values()].at(-1);
	}

	onSyncRefused = (listener: (refusal: SyncRefusedError) => void): (() => void) => {
		if (this._destroyed) return () => {};
		this.#refusalListeners.add(listener);
		return () => void this.#refusalListeners.delete(listener);
	};

	private _decide(value: JSONDoc | undefined, report = false, synced = false): void {
		if (this._destroyed || this.ready) return;
		const init = isInitialized(asEngineDoc(this.doc));
		if (!init && ((this.requireHydration && !synced) || this.#pendingSyncs > 0 || this.#refusals.size > 0))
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

	encode = (): Uint8Array => this.#engine.encodeStateAsUpdate(this.doc);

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

	destroy = (): void => this.#releaseReference();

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

export const bindDocument = (Y: EngineApi) => {
	const facade = docFacade(Y, { model: undefined, text: undefined });
	const attribution = bindAttribution(Y);
	const admission = bindAdmission(Y);
	const attached = new WeakMap<YDoc, EdytorDocument>();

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
			if ((doc as { isDestroyed?: boolean }).isDestroyed) throw new DocumentDestroyedError('attachDocument');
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
					['history.captureTimeout', existing.historyCaptureTimeout, options.history?.captureTimeout],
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

const productionBinding = bindDocument(Y);
export const createDocument = productionBinding.createDocument;
export const loadDocument = productionBinding.loadDocument;
export const attachDocument = productionBinding.attachDocument;
