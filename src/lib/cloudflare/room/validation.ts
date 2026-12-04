/**
 * Validation (`room.validate.*`, `room.locks`): the index of every shown
 * block's state that `validate` reads, kept from the change reports, and
 * the compensation of a denied frame — the history undo of exactly that
 * frame, as the room's own transaction.
 */
import type { DocChange, YDoc, YUndoManager } from '../../crdt/index.js';
import { asEngineDoc } from '../../crdt/structs.js';
import { common } from '../../crdt/data.js';
import type { Attachment, FrameValidation, ValidatedBlock } from '../DocumentRoom.js';
import { ROOM_ORIGIN } from './shared.js';
import { lockedBlocks, type LockOptions } from '../locks.js';
import { crdt, type RoomContext } from './context.js';

/** Minimal per-block lock state when only `locks` is configured (no full `contentJSON` duplication). */
type LockBlockState = {
	parent: string | null;
	owner: string | undefined;
};

/** Deepest parent chain walked for `locks.subtree` (matches `locks.ts`). */
const MAX_LOCK_DEPTH = 256;

/** The index of `validate`: every shown block's state and each parent's children, kept from the change reports. */
export type Validation = {
	doc: YDoc;
	/** Full block state map (populated only when a custom `validate` hook is configured). */
	states: Map<string, ValidatedBlock>;
	/** Lightweight lock-only state map (populated when only `locks` is configured). */
	lockStates: Map<string, LockBlockState> | null;
	children: Map<string | null, readonly string[]>;
	/** Records the frame's transaction, for its compensation (once the document is initialized). */
	history: YUndoManager | null;
	/** The frame being applied: its origin, what it touched and the states before. */
	frame: {
		origin: unknown;
		before: Map<string, ValidatedBlock | null>;
		beforeLock: Map<string, LockBlockState | null> | null;
		touched: Set<string>;
		data: boolean;
	} | null;
	off: () => void;
};

/** The ids of `next` that left their order relative to the others both lists hold (a longest common run kept). */
const reordered = (previous: readonly string[], next: readonly string[]): string[] => {
	const kept = new Set(common(previous, next).map(([, j]) => next[j]));
	const held = new Set(previous);
	return next.filter((id) => held.has(id) && !kept.has(id));
};

const ownerFromData = (
	data: Record<string, unknown> | undefined,
	key: string
): string | undefined => {
	const raw = data?.[key];
	return typeof raw === 'string' && raw !== '' ? raw : undefined;
};

export class RoomValidation {
	/** The index `validate` reads (built at its first frame, for the live document). */
	private validation: Validation | null = null;
	#_validator: ((frame: FrameValidation) => boolean | void) | null | undefined;
	#_locksOnly:
		| { key: string; subtree: boolean; bypass?: (user: string) => boolean }
		| null
		| undefined;

	constructor(private readonly room: RoomContext) {}

	/** Resolved lock-only configuration when `locks` is enabled without a custom `validate` hook. */
	private get locksOnly() {
		if (this.#_locksOnly !== undefined) return this.#_locksOnly;
		const locks = this.room.options.locks;
		const validate = this.room.options.validate;
		if (!locks || validate !== undefined) return (this.#_locksOnly = null);
		const opts: LockOptions = typeof locks === 'object' ? locks : {};
		return (this.#_locksOnly = {
			key: opts.key ?? 'lockedBy',
			subtree: opts.subtree === true,
			bypass: opts.bypass
		});
	}

	/**
	 * The frame check, resolved at first use: per-block locks (`locks`),
	 * then `validate`; `null` when neither is set (no block index is kept).
	 */
	private get validator(): ((frame: FrameValidation) => boolean | void) | null {
		if (this.#_validator !== undefined) return this.#_validator;
		const locks = this.room.options.locks;
		const validate = this.room.options.validate;
		const locked = locks ? lockedBlocks(locks) : null;
		return (this.#_validator =
			locked === null
				? (validate ?? null)
				: validate === undefined
					? locked
					: (frame) => locked(frame) && validate(frame) !== false);
	}

	/** Whether frames are checked (`locks` or `validate` set). */
	get active(): boolean {
		return this.validator !== null;
	}

	/** The live document was replaced: the index read the old one. */
	reset() {
		this.validation?.off();
		this.validation = null;
	}

	/** A shown block's state, read from the facade (`null`: it does not show). */
	#blockState(id: string, previous?: ValidatedBlock, contentChanged = true): ValidatedBlock | null {
		const facade = this.room.facade;
		if (!facade.isVisibleBlock(id)) return null;
		return {
			id,
			type: facade.blockTypeOf(id) ?? '',
			data: (facade.blockDataOf(id) ?? {}) as Record<string, unknown>,
			content:
				!contentChanged && previous !== undefined
					? previous.content
					: (facade.contentJSON(id) as ValidatedBlock['content']),
			parent: facade.parentOf(id)
		};
	}

	/** Lightweight lock state for `locks`-only mode (never clones or reads `contentJSON`). */
	#lockState(id: string, lockKey: string): LockBlockState | null {
		const facade = this.room.facade;
		if (!facade.isVisibleBlock(id)) return null;
		const data = facade.blockDataOf(id) as Record<string, unknown> | undefined;
		return {
			parent: facade.parentOf(id),
			owner: ownerFromData(data, lockKey)
		};
	}

	/**
	 * The index `validate` reads, for `doc`, set to record the frame of
	 * `origin`: every shown block's state and each parent's children, built
	 * once and kept from every change report. Its history (once the
	 * document is initialized: a history first initializes its document)
	 * records the frame for its compensation.
	 */
	begin(doc: YDoc, origin: unknown): Validation {
		let v = this.validation;
		const lockCfg = this.locksOnly;
		if (v === null || v.doc !== doc) {
			v?.off();
			const facade = this.room.facade;
			const states = new Map<string, ValidatedBlock>();
			const lockStates = lockCfg ? new Map<string, LockBlockState>() : null;
			const children = new Map<string | null, readonly string[]>();
			const walk = (parent: string | null) => {
				const ids = facade.childrenIds(parent);
				children.set(parent, ids);
				for (const id of ids) {
					if (lockStates !== null && lockCfg !== null) {
						const state = this.#lockState(id, lockCfg.key);
						if (state !== null) lockStates.set(id, state);
					} else {
						const state = this.#blockState(id);
						if (state !== null) states.set(id, state);
					}
					walk(id);
				}
			};
			walk(null);
			const created: Validation = {
				doc,
				states,
				lockStates,
				children,
				history: null,
				frame: null,
				off: () => {}
			};
			created.off = facade.onChange((change) =>
				lockCfg !== null
					? this.#indexLockChange(created, change, lockCfg.key)
					: this.#indexChange(created, change)
			);
			v = this.validation = created;
		}
		if (v.history === null && crdt.doc.isInitialized(asEngineDoc(doc))) {
			v.history = this.room.facade.createUndoManager({
				captureTimeout: 0,
				trackedOrigins: new Set()
			});
		}
		v.frame = {
			origin,
			before: new Map(),
			beforeLock: lockCfg !== null ? new Map() : null,
			touched: new Set(),
			data: false
		};
		return v;
	}

	/** Lightweight change tracking for `locks`-only mode: zero `contentJSON` calls on typing. */
	#indexLockChange(v: Validation, change: DocChange, lockKey: string) {
		const lockStates = v.lockStates!;
		const frame = v.frame?.origin === change.origin ? v.frame : null;
		const beforeLock = frame?.beforeLock ?? null;
		const touch = (id: string) => {
			if (frame === null) return;
			if (beforeLock !== null && !beforeLock.has(id)) {
				beforeLock.set(id, lockStates.get(id) ?? null);
			}
			frame.touched.add(id);
		};
		const drop = (id: string) => {
			touch(id);
			for (const child of v.children.get(id) ?? []) drop(child);
			v.children.delete(id);
			lockStates.delete(id);
		};
		const read = (id: string, moved: boolean) => {
			const was = lockStates.get(id);
			const state = this.#lockState(id, lockKey);
			if (state === null) return drop(id);
			if (!moved || was === undefined || was.parent !== state.parent) touch(id);
			lockStates.set(id, state);
		};
		for (const id of change.removed) drop(id);
		type Added = { id: string; children: readonly Added[] };
		const add = (block: Added) => {
			touch(block.id);
			read(block.id, false);
			v.children.set(block.id, this.room.facade.childrenIds(block.id));
			block.children.forEach(add);
		};
		for (const block of change.added.values()) add(block);
		for (const id of change.moved) read(id, true);
		for (const id of change.meta.keys()) read(id, false);
		// Content edits cannot change lock owner or parent: mark touched with zero facade reads!
		for (const id of change.content.keys()) {
			if (!lockStates.has(id)) read(id, false);
			else touch(id);
		}
		for (const [parent, ids] of change.order) {
			for (const id of reordered(v.children.get(parent) ?? [], ids)) touch(id);
			v.children.set(parent, ids);
		}
		if (frame !== null && change.data !== undefined) frame.data = true;
	}

	/** Keep the index from one change report, recording what the frame being validated touched. */
	#indexChange(v: Validation, change: DocChange) {
		const frame = v.frame?.origin === change.origin ? v.frame : null;
		const touch = (id: string) => {
			if (frame === null) return;
			if (!frame.before.has(id)) frame.before.set(id, v.states.get(id) ?? null);
			frame.touched.add(id);
		};
		const drop = (id: string) => {
			touch(id);
			for (const child of v.children.get(id) ?? []) drop(child);
			v.children.delete(id);
			v.states.delete(id);
		};
		const read = (id: string, moved: boolean, contentChanged: boolean) => {
			const was = v.states.get(id);
			const state = this.#blockState(id, was, contentChanged);
			if (state === null) return drop(id);
			if (!moved || was === undefined || was.parent !== state.parent) touch(id);
			v.states.set(id, state);
		};
		for (const id of change.removed) drop(id);
		type Added = { id: string; children: readonly Added[] };
		const addedIds = change.added.size > 0 ? new Set<string>() : null;
		const add = (block: Added) => {
			addedIds?.add(block.id);
			touch(block.id);
			read(block.id, false, true);
			v.children.set(block.id, this.room.facade.childrenIds(block.id));
			block.children.forEach(add);
		};
		for (const block of change.added.values()) add(block);
		const seen = new Set<string>();
		for (const id of change.content.keys()) {
			if (addedIds?.has(id)) continue;
			seen.add(id);
			read(id, false, true);
		}
		for (const id of change.meta.keys()) {
			if (addedIds?.has(id) || seen.has(id)) continue;
			seen.add(id);
			read(id, false, false);
		}
		for (const id of change.moved) {
			if (addedIds?.has(id) || seen.has(id)) continue;
			read(id, true, false);
		}
		// A block moved among its siblings, not shifted by another's move.
		for (const [parent, ids] of change.order) {
			for (const id of reordered(v.children.get(parent) ?? [], ids)) touch(id);
			v.children.set(parent, ids);
		}
		if (frame !== null && change.data !== undefined) frame.data = true;
	}

	/**
	 * Ask `validate` about the frame just applied; a denial is
	 * compensated by the room's own transaction: the history undo of that
	 * frame (`room.validate.inverse`), or, for the frame that initialized
	 * the document (no history recorded it), a delete of the blocks it
	 * added. Stored and sent to every socket, the sender's included.
	 */
	settle(v: Validation, attachment: Attachment) {
		const room = this.room;
		const frame = v.frame;
		v.frame = null;
		if (frame === null || (frame.touched.size === 0 && !frame.data)) {
			if (v.history) v.history.clear();
			return;
		}
		const touched = [...frame.touched];
		let allowed: boolean;
		const lockCfg = this.locksOnly;
		if (lockCfg !== null && v.lockStates !== null && frame.beforeLock !== null) {
			try {
				if (lockCfg.bypass?.(attachment.user) === true) {
					allowed = true;
				} else {
					const lockStates = v.lockStates;
					const beforeLock = frame.beforeLock;
					const ownerOf = (id: string | null, useBefore: boolean): string | undefined => {
						for (let depth = 0; id !== null && depth < MAX_LOCK_DEPTH; depth++) {
							const block = useBefore
								? beforeLock.has(id)
									? beforeLock.get(id)!
									: (lockStates.get(id) ?? null)
								: (lockStates.get(id) ?? null);
							if (block === null) return undefined;
							if (block.owner !== undefined) return block.owner;
							if (!lockCfg.subtree) return undefined;
							id = block.parent;
						}
						return undefined;
					};
					allowed = true;
					for (const id of touched) {
						const was = ownerOf(id, true);
						const nowOwner = ownerOf(id, false);
						if (
							(was !== undefined && was !== attachment.user) ||
							(nowOwner !== undefined && nowOwner !== attachment.user)
						) {
							allowed = false;
							break;
						}
					}
				}
			} catch (error) {
				room.note({ reason: 'internal', detail: `validate: ${String(error)}` });
				allowed = false;
			}
		} else {
			try {
				allowed =
					this.validator!({
						user: attachment.user,
						replica: attachment.replica,
						touched,
						dataChanged: frame.data,
						before: (id) =>
							frame.before.has(id) ? frame.before.get(id)! : (v.states.get(id) ?? null),
						after: (id) => v.states.get(id) ?? null,
						facade: room.facade
					}) !== false;
			} catch (error) {
				room.note({ reason: 'internal', detail: `validate: ${String(error)}` });
				allowed = false;
			}
		}
		if (!allowed) {
			room.note({ reason: 'denied', detail: { user: attachment.user, touched } });
			room.log({ edytor: 'denied', user: attachment.user, touched: touched.length });
			const history = v.history;
			if (history !== null && history.undoStack.length > 0) {
				history.undo();
			} else {
				const added =
					lockCfg !== null && v.lockStates !== null && frame.beforeLock !== null
						? touched.filter((id) => frame.beforeLock!.get(id) === null && v.lockStates!.has(id))
						: touched.filter((id) => frame.before.get(id) === null && v.states.has(id));
				const facade = room.facade;
				if (added.length > 0) {
					facade.transact(() => facade.apply(facade.prepare.deleteBlocks(added)), ROOM_ORIGIN);
				}
			}
		}
		if (v.history) v.history.clear();
	}
}
