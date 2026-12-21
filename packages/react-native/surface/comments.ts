import { CommandResult } from './native.js';
import {
	parseCommentIds,
	type ChangeReport,
	type Editor,
	type CommentsControllerOptions
} from 'edytor/core';
import type {
	CommentFeed,
	CommentPayload,
	CommentPermissions,
	CommentResult,
	CommentSnapshot
} from '@edytor/react-native/protocol';
import type { NativeActions } from './native.js';

type StoredThread = CommentSnapshot['threads'][number];
type CommentChange = Extract<CommentFeed, { type: 'change' }>['change'];

type Client = NonNullable<CommentsControllerOptions['client']>;

/** The core controller owns optimistic writes, anchor tracking, ordering and rollback. */

export const connectComments = (native: NativeActions, notify: () => void) => {
	let listener: Parameters<NonNullable<Client['subscribe']>>[0] | undefined;
	const names = new Map<string, string>();
	const grants = new Map<string, Partial<CommentPermissions>>();
	const revById = new Map<string, number>();
	let snapshotSeq = -1;
	const pending = new Set<Promise<CommentResult>>();
	const pendingByThread = new Map<string, number>();
	let issued: Promise<CommentResult> | undefined;
	let activeReqId: number | undefined;
	let activeSignal: AbortSignal | undefined;
	let error: string | undefined;
	let loading = true;

	const sameGrant = (
		a: Partial<CommentPermissions> | undefined,
		b: Partial<CommentPermissions> | undefined
	) =>
		a?.canReply === b?.canReply && a?.canResolve === b?.canResolve && a?.canDelete === b?.canDelete;

	const adoptThread = (
		thread: StoredThread,
		rev: number,
		authors: Record<string, string>,
		permissions: Record<string, Partial<CommentPermissions>>,
		allowSameRev: boolean
	): boolean => {
		const known = revById.get(thread.id) ?? -1;
		if (rev < known || (rev === known && !allowSameRev)) return false;
		revById.set(thread.id, rev);
		const nextGrant = permissions[thread.id];
		let changed = !sameGrant(grants.get(thread.id), nextGrant);
		if (nextGrant) grants.set(thread.id, nextGrant);
		else grants.delete(thread.id);
		for (const c of thread.comments) {
			const nextName = authors[c.author];
			if (nextName !== undefined && names.get(c.author) !== nextName) {
				names.set(c.author, nextName);
				changed = true;
			}
		}
		const creatorName = authors[thread.createdBy];
		if (creatorName !== undefined && names.get(thread.createdBy) !== creatorName) {
			names.set(thread.createdBy, creatorName);
			changed = true;
		}
		return changed;
	};

	const adoptChange = (
		change: CommentChange,
		authors: Record<string, string>,
		permissions: Record<string, Partial<CommentPermissions>>
	): boolean => {
		const id = change.thread.id;
		const known = Math.max(revById.get(id) ?? -1, snapshotSeq);
		if (change.seq <= known) return false;
		if (change.type === 'removed') {
			revById.set(id, change.seq);
			return grants.delete(id);
		}
		return adoptThread(change.thread, change.seq, authors, permissions, false);
	};

	const adoptSnapshot = (
		snap: CommentSnapshot,
		authors: Record<string, string>,
		permissions: Record<string, Partial<CommentPermissions>>
	): boolean => {
		if (snap.seq < snapshotSeq) return false;
		const newerSnap = snap.seq > snapshotSeq;
		const seen = new Set<string>();
		let changed = false;
		for (const pt of snap.threads) {
			seen.add(pt.id);
			if (adoptThread(pt, pt.rev, authors, permissions, newerSnap)) changed = true;
		}
		for (const id of [...grants.keys()]) {
			if (!seen.has(id) && !pendingByThread.has(id) && (revById.get(id) ?? 0) <= snap.seq) {
				grants.delete(id);
				revById.set(id, snap.seq);
				changed = true;
			}
		}
		snapshotSeq = Math.max(snapshotSeq, snap.seq);
		return changed;
	};

	const unpack = <T extends CommentSnapshot | CommentFeed | CommentResult>(
		message: CommentPayload<T>
	): T => {
		const { payload, authors, permissions } = message;
		const changed =
			'type' in payload
				? payload.type === 'snapshot'
					? adoptSnapshot(payload, authors, permissions)
					: adoptChange(payload.change, authors, permissions)
				: 'status' in payload
					? payload.status === 'applied'
						? adoptChange(payload.change, authors, permissions)
						: payload.thread.rev > Math.max(revById.get(payload.thread.id) ?? -1, snapshotSeq) &&
							adoptThread(payload.thread, payload.thread.rev, authors, permissions, false)
					: adoptSnapshot(payload, authors, permissions);
		if (changed) notify();
		return payload;
	};
	const load = async () => {
		loading = true;
		error = undefined;
		notify();
		try {
			return unpack(
				await native.request<CommentPayload<CommentSnapshot>>({ kind: 'comments.list' })
			);
		} catch (e) {
			error = String(e);
			throw e;
		} finally {
			loading = false;
			notify();
		}
	};
	const client: Client = {
		list: load,
		subscribe(fn) {
			listener = fn;
			return () => {
				listener = undefined;
			};
		},
		send(request) {
			const reqId = activeReqId;
			const signal = activeSignal;
			const threadId = request.thread;
			const job = (issued = native
				.request<
					CommentPayload<CommentResult>
				>({ kind: 'comments.send', request }, signal, undefined, reqId)
				.then(unpack));
			pending.add(job);
			pendingByThread.set(threadId, (pendingByThread.get(threadId) ?? 0) + 1);
			notify();
			const finish = () => {
				pending.delete(job);
				const count = (pendingByThread.get(threadId) ?? 1) - 1;
				if (count > 0) pendingByThread.set(threadId, count);
				else pendingByThread.delete(threadId);
				notify();
			};
			job.then(finish, finish);
			return job;
		}
	};
	return {
		get status() {
			return { loading, pendingWrites: pending.size, ...(error ? { error } : {}) };
		},
		options: { client, displayName: (id: string) => names.get(id) ?? id },
		grants: (id: string) => grants.get(id),
		receive(message: CommentPayload<CommentFeed>) {
			listener?.(unpack(message));
		},
		async reload() {
			listener?.({ type: 'snapshot', ...(await load()) });
		},
		run<T>(fn: () => T, reqId?: number, signal?: AbortSignal) {
			issued = undefined;
			const prevReqId = activeReqId;
			const prevSignal = activeSignal;
			activeReqId = reqId;
			activeSignal = signal;
			let result: T;
			try {
				result = fn();
			} finally {
				activeReqId = prevReqId;
				activeSignal = prevSignal;
			}
			const sent = issued as Promise<CommentResult> | undefined;
			return sent
				? sent.then((answer) => new CommandResult(result, answer.status === 'applied'))
				: result;
		},
		async drain() {
			while (pending.size) await Promise.all([...pending]);
		}
	};
};
export type CommentConnection = ReturnType<typeof connectComments>;

export type CommentAnchorRange = { blockId: string | null; offset: number; length: number };

/**
 * Incremental per-block comment anchor index: scans each dirty block in one
 * pass over its runs (O(runs in dirty block)) and shares exact live ranges
 * between bridge snapshots and comment navigation.
 */
export function createCommentAnchorIndex(editor: Editor) {
	const byBlock = new Map<string, Map<string, { offset: number; length: number }>>();
	const threadBlocks = new Map<string, Set<string>>();
	const knownBlocks = new Set<string>();
	let orderIndex: Map<string, number> | null = null;
	let initialized = false;

	const getOrderIndex = () => {
		if (!orderIndex) {
			orderIndex = new Map();
			const order = editor.doc.order();
			for (let i = 0; i < order.length; i++) orderIndex.set(order[i]!, i);
		}
		return orderIndex;
	};

	const scanBlock = (blockId: string): boolean => {
		let touched = false;
		const prev = byBlock.get(blockId);
		if (prev) {
			touched = true;
			for (const id of prev.keys()) {
				const set = threadBlocks.get(id);
				if (set) {
					set.delete(blockId);
					if (!set.size) threadBlocks.delete(id);
				}
			}
			byBlock.delete(blockId);
		}
		const blk = editor.doc.block(blockId);
		if (!blk) {
			knownBlocks.delete(blockId);
			return touched;
		}
		knownBlocks.add(blockId);
		let at = 0;
		let next: Map<string, { offset: number; length: number }> | undefined;
		let open: Map<string, { offset: number; length: number }> | undefined;
		for (const run of blk.runs) {
			const length = 'atom' in run ? 1 : run.text.length;
			if (!('atom' in run)) {
				const ids = run.marks ? parseCommentIds(run.marks) : [];
				if (open?.size) {
					if (!ids.length) {
						open.clear();
					} else {
						for (const id of [...open.keys()]) {
							if (!ids.includes(id)) open.delete(id);
						}
					}
				}
				if (ids.length) {
					next ??= new Map();
					open ??= new Map();
					for (const id of ids) {
						const cur = open.get(id);
						if (cur) {
							cur.length = at + length - cur.offset;
						} else if (!next.has(id)) {
							const span = { offset: at, length };
							next.set(id, span);
							open.set(id, span);
						}
					}
				}
			}
			at += length;
		}
		if (next) {
			touched = true;
			byBlock.set(blockId, next);
			for (const id of next.keys()) {
				let set = threadBlocks.get(id);
				if (!set) threadBlocks.set(id, (set = new Set()));
				set.add(blockId);
			}
		}
		return touched;
	};

	const ensureInit = () => {
		if (initialized) return;
		initialized = true;
		const order = editor.doc.order();
		orderIndex = new Map();
		for (let i = 0; i < order.length; i++) {
			const blockId = order[i]!;
			orderIndex.set(blockId, i);
			scanBlock(blockId);
		}
	};

	return {
		update(change: ChangeReport): boolean {
			if (!initialized) {
				ensureInit();
				return threadBlocks.size > 0;
			}
			let touched = false;
			for (const blockId of change.dirty) if (scanBlock(blockId)) touched = true;
			if (change.orderChanged.size > 0) {
				orderIndex = null;
				const live = new Set(editor.doc.order());
				for (const blockId of [...knownBlocks]) {
					if (!live.has(blockId) && scanBlock(blockId)) touched = true;
				}
				for (const blockId of live) {
					if (!knownBlocks.has(blockId) && !change.dirty.has(blockId)) {
						if (scanBlock(blockId)) touched = true;
					}
				}
				if (!touched) {
					for (const blocks of threadBlocks.values()) {
						if (blocks.size > 1) {
							touched = true;
							break;
						}
					}
				}
			}
			return touched;
		},
		rangeOf(id: string, hint: string | null): CommentAnchorRange {
			ensureInit();
			const blocks = threadBlocks.get(id);
			if (!blocks?.size) return { blockId: hint, offset: 0, length: 0 };
			let blockId: string | undefined;
			if (blocks.size === 1) {
				blockId = blocks.values().next().value;
			} else {
				const positions = getOrderIndex();
				let best = Infinity;
				for (const b of blocks) {
					const pos = positions.get(b);
					if (pos !== undefined && pos < best) {
						best = pos;
						blockId = b;
					}
				}
			}
			if (!blockId) return { blockId: hint, offset: 0, length: 0 };
			const span = byBlock.get(blockId)?.get(id);
			return span
				? { blockId, offset: span.offset, length: span.length }
				: { blockId: hint, offset: 0, length: 0 };
		}
	};
}

/** Prefer live marks when the original quote or block has moved. */
export function commentRange(editor: Editor, id: string, hint: string | null, search = false) {
	const read = (block: string) => {
		let at = 0,
			from = -1,
			to = 0;
		for (const run of editor.doc.block(block)?.runs ?? []) {
			const length = 'atom' in run ? 1 : run.text.length;
			if (!('atom' in run) && run.marks && parseCommentIds(run.marks).includes(id)) {
				if (from < 0) from = at;
				to = at + length;
			}
			at += length;
		}
		return from < 0 ? null : { blockId: block, offset: from, length: to - from };
	};
	const first = hint && read(hint);
	if (first) return first;
	if (search)
		for (const block of editor.doc.order()) {
			const found = read(block);
			if (found) return found;
		}
	return { blockId: hint, offset: 0, length: 0 };
}
