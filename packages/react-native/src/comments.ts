import type { SessionRef } from './bridgeClient.js';

/** JSON counterpart of the edytor/collab comment feed. IDs and revisions belong to the store. */
export type StoredComment = { id: string; author: string; createdAt: number; body: string };
export type StoredThread = {
	id: string;
	block: string | null;
	quote: string;
	createdBy: string;
	createdAt: number;
	resolved: { by: string; at: number } | null;
	comments: StoredComment[];
	rev: number;
};
export type CommentSnapshot = { seq: number; threads: StoredThread[] };
export type CommentRequest =
	| {
			op: 'add';
			thread: string;
			body: string;
			comment?: string;
			block?: string | null;
			quote?: string;
			anchors?: { start: unknown; end: unknown }[];
	  }
	| { op: 'reply'; thread: string; body: string; comment?: string }
	| { op: 'delete'; thread: string; comment?: string }
	| { op: 'resolve'; thread: string }
	| { op: 'reopen'; thread: string };
export type CommentChange = {
	type: 'added' | 'replied' | 'resolved' | 'reopened' | 'deleted' | 'removed';
	thread: StoredThread;
	comment: StoredComment | null;
	user: string;
	at: number;
	seq: number;
};
export type CommentFeed =
	| ({ type: 'snapshot' } & CommentSnapshot)
	| { type: 'change'; change: CommentChange };
export type CommentResult =
	| { status: 'applied'; change: CommentChange }
	| { status: 'noop'; thread: StoredThread };
export type CommentPermissions = { canReply: boolean; canResolve: boolean; canDelete: boolean };
export type CommentsStore = {
	list(session: SessionRef): Promise<CommentSnapshot>;
	send(request: CommentRequest, session: SessionRef): Promise<CommentResult>;
	subscribe?(receive: (event: CommentFeed) => void, session: SessionRef): () => void;
	displayName?(authorId: string, session: SessionRef): string;
	permissions?(thread: StoredThread, session: SessionRef): Partial<CommentPermissions>;
};

export type CommentPayload<T> = {
	payload: T;
	authors: Record<string, string>;
	permissions: Record<string, Partial<CommentPermissions>>;
};
export const describeComments = <T extends CommentSnapshot | CommentFeed | CommentResult>(
	payload: T,
	store: CommentsStore,
	session: SessionRef
): CommentPayload<T> => {
	const threads =
		'threads' in payload
			? payload.threads
			: ['thread' in payload ? payload.thread : payload.change.thread];
	const authors: Record<string, string> = Object.create(null);
	const permissions: Record<string, Partial<CommentPermissions>> = Object.create(null);
	for (const thread of threads) {
		if (store.permissions) permissions[thread.id] = store.permissions(thread, session);
		if (store.displayName)
			for (const { author } of thread.comments)
				authors[author] ??= store.displayName(author, session);
	}
	return { payload, authors, permissions };
};
