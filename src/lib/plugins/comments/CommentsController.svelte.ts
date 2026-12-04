import type { Edytor } from '$lib/edytor.svelte.js';
import type { DocAnchor } from '$lib/crdt/index.js';
import type { Prepared } from '$lib/crdt/edytor-doc.js';
import type { CommandResult } from '$lib/session/commands.js';
import { selectedTextSpans } from '$lib/selection/visibility.js';
import { Text } from '$lib/text/text.svelte.js';
import { showText } from '../planned.js';
import {
	COMMENT_MARK,
	blockCommentRuns,
	commentId,
	joinAnchors,
	type CommentChange,
	type CommentRequest,
	type CommentRun,
	type CommentThread
} from '$lib/crdt/protocols/comments.js';
import { CommentThreads } from '$lib/collaboration/comments/threads.js';
import type {
	CommentFeed,
	CommentResult,
	CommentsClient
} from '$lib/collaboration/comments/client.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { rangeRects } from '$lib/collaboration/remoteSelection.js';
import { runOf } from '$lib/components/Ranges.svelte';
import { virtualAnchor } from '../chrome.js';

export type CommentUser = {
	id: string;
	name?: string;
	avatar?: string;
	color?: string;
};

export type CommentNotice = { own: boolean };

export type CommentDraft = {
	id: string;
	quote: string;
	block: string;
	spans: { start: DocAnchor; end: DocAnchor }[];
};

export type PlacedThread = CommentThread & { runs: CommentRun[] };

export type CommentsControllerOptions = {
	client: CommentsClient;
	user: CommentUser;
	users?: (id: string) => Omit<CommentUser, 'id'> | undefined;
	onComment?: (change: CommentChange, notice: CommentNotice) => void;
};

const avatarColors = ['#e16259', '#d9730d', '#cb912f', '#448361', '#337ea9', '#9065b0', '#c14c8a'];

export const createCommentsController = (edytor: Edytor, options: CommentsControllerOptions) => {
	const { client, user } = options;
	let active = $state<string | null>(null);
	let draft = $state.raw<CommentDraft | null>(null);
	let showResolved = $state(false);
	let error = $state<string | null>(null);
	let version = $state(0);
	let revision = $state(0);
	const store = new CommentThreads();
	const off: Array<() => void> = [];
	const blocks = new Map<string, Map<string, CommentRun[]>>();

	const one = (id: string) => {
		const { facade } = edytor;
		const had = blocks.has(id);
		const runs = facade.isVisibleBlock(id) ? blockCommentRuns(facade, id) : null;
		if (runs?.size) {
			blocks.set(id, runs);
			return true;
		}
		if (had) blocks.delete(id);
		return had;
	};
	const read = (ids?: Iterable<string>) => {
		let changed = false;
		if (ids) {
			for (const id of ids) if (one(id)) changed = true;
		} else {
			blocks.clear();
			for (const id of edytor.facade.order()) if (one(id)) changed = true;
		}
		return changed;
	};

	const anchors = $derived.by(() => {
		void revision;
		const bs = [...blocks.keys()].sort(edytor.facade.compare);
		return joinAnchors(bs.map((id) => blocks.get(id)!));
	});

	const threads: PlacedThread[] = $derived.by(() => {
		void version;
		return store
			.list()
			.map((t) => ({ ...t, runs: anchors.get(t.id) ?? [] }))
			.sort((a, b) => {
				const [x, y] = [a.runs[0], b.runs[0]];
				if (!x || !y) return (x ? 0 : 1) - (y ? 0 : 1) || a.createdAt - b.createdAt;
				return edytor.facade.compare(x.block, y.block) || x.offset - y.offset;
			});
	});

	const open = $derived(threads.filter((t) => !t.resolved && t.runs.length > 0));
	const resolved = $derived(threads.filter((t) => t.resolved));
	const shown = $derived(
		threads.filter((t) => t.runs.length > 0 && (!t.resolved || showResolved || t.id === active))
	);

	const css = $derived.by(() => {
		const rule = (id: string) => `[data-edytor-mark="${COMMENT_MARK}:${id}"]`;
		const lit = threads.filter((t) => !t.resolved || (showResolved && t.id === active));
		if (!lit.length) return '';
		const act = active && lit.some((t) => t.id === active) ? active : null;
		return [
			`${lit.map((t) => rule(t.id)).join(',')}{background:var(--edytor-comment-highlight,rgb(255 212 0 / 0.14));border-bottom:2px solid var(--edytor-comment-underline,rgb(255 212 0 / 0.8));cursor:pointer}`,
			act ? `${rule(act)}{background:var(--edytor-comment-active,rgb(255 212 0 / 0.42))}` : ''
		].join('');
	});

	const draftRuns = (d: CommentDraft | null = draft): CommentRun[] =>
		(d?.spans ?? []).flatMap(({ start, end }) => {
			const [from, to] = [edytor.facade.resolveAnchor(start), edytor.facade.resolveAnchor(end)];
			if (!from || !to || from.blockId !== to.blockId || to.offset <= from.offset) return [];
			return [{ block: from.blockId, offset: from.offset, length: to.offset - from.offset }];
		});

	const anchor = virtualAnchor(
		() => {
			const run = draft ? draftRuns()[0] : active ? anchors.get(active)?.[0] : undefined;
			const [r] = run
				? runOf(edytor, run.block, run.offset, run.length).flatMap(({ start, end }) =>
						rangeRects(edytor, start, end, new DOMRect())
					)
				: [];
			return r && new DOMRect(r.left, r.top, r.width, r.height);
		},
		() => edytor.node
	);

	const commentOnly = () => {
		const { access } = edytor.document;
		return access === 'comment' || access === 'suggest';
	};
	const canComment = () => commentOnly() || edytor.dispatcher.permits();

	const inv = () => edytor.overlay.invalidate();
	const ok = async (req: CommentRequest) => (await send(req)) !== null;
	const refocus = () => {
		takeKeys(edytor);
		inv();
	};

	const fail = (e: unknown) => {
		error = e instanceof Error ? e.message : String(e);
	};

	const applied = (change: CommentChange) => {
		if (!store.apply(change)) return;
		version++;
		if (change.type === 'removed' && active === change.thread.id) active = null;
		try {
			options.onComment?.(change, { own: change.user === user.id });
		} catch (e) {
			console.error('[edytor] onComment threw', e);
		}
	};

	const hear = (msg: CommentFeed) => {
		if (msg.type === 'snapshot') {
			if (store.snapshot(msg)) version++;
			return;
		}
		applied(msg.change);
	};

	const send = async (req: CommentRequest): Promise<CommentResult | null> => {
		try {
			const res = await client.send(req);
			error = null;
			if (res.status === 'applied') applied(res.change);
			else if (store.put(res.thread)) version++;
			return res;
		} catch (e) {
			fail(e);
			return null;
		}
	};

	const writeAnchor = (thread: string, runs: CommentRun[]): CommandResult['status'] => {
		const { facade } = edytor;
		if (!runs.length) return 'noop';
		const mark = `${COMMENT_MARK}:${thread}`;
		const prepare = (p: { thread: string; runs: CommentRun[] }): Prepared =>
			facade.compose(
				...p.runs.map(({ block, offset, length }) =>
					facade.prepare.formatRange(block, offset, length, { [mark]: { id: p.thread } })
				)
			);
		return edytor.dispatcher.plan(
			'addComment',
			{ thread, runs },
			prepare,
			edytor.idToBlock.get(runs[0]!.block)
		).status;
	};

	return {
		client,
		user,
		get active() {
			return active;
		},
		set active(v) {
			active = v;
		},
		get draft() {
			return draft;
		},
		set draft(v) {
			draft = v;
		},
		get showResolved() {
			return showResolved;
		},
		set showResolved(v) {
			showResolved = v;
		},
		get error() {
			return error;
		},
		set error(v) {
			error = v;
		},
		get anchors() {
			return anchors;
		},
		get threads() {
			return threads;
		},
		get open() {
			return open;
		},
		get resolved() {
			return resolved;
		},
		get shown() {
			return shown;
		},
		get css() {
			return css;
		},
		anchor,
		get canComment() {
			return canComment();
		},
		thread: (id: string) => threads.find((t) => t.id === id),
		userOf: (id: string): CommentUser => {
			const known = id === user.id ? user : { id, ...options.users?.(id) };
			let hash = 0;
			for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
			return {
				...known,
				name: known.name ?? id,
				color: known.color ?? avatarColors[Math.abs(hash) % avatarColors.length]!
			};
		},
		mayDelete: (thread: CommentThread, comment: { author: string }) =>
			canComment() && comment.author === user.id && thread.comments.length > 0,
		connect: () => {
			const { facade } = edytor;
			read();
			off.push(
				facade.onChange((c) => {
					let changed = false;
					for (const id of c.removed) if (blocks.delete(id)) changed = true;
					const add = (b: { id: string; children: readonly unknown[] }) => {
						if (one(b.id)) changed = true;
						for (const k of b.children) add(k as typeof b);
					};
					for (const b of c.added.values()) add(b);
					if (read(c.content.keys()) || changed || (blocks.size && (c.moved.size || c.order.size)))
						revision++;
				})
			);
			const detach = client.attach?.({
				order: () => facade.order(),
				contentItems: (id) => facade.contentItems(id),
				formatRange: (b, o, l, m) => facade.formatRange(b, o, l, m),
				transact: (fn) => (edytor.doc._transaction ? fn() : edytor.dispatcher.outside(() => fn()))
			});
			if (detach) off.push(detach);
			const unsub = client.subscribe?.(hear);
			if (unsub) off.push(unsub);
			void client.list().then((snap) => {
				if (store.snapshot(snap)) version++;
			}, fail);
		},
		destroy: () => {
			for (const fn of off.splice(0)) fn();
		},
		start: (): boolean => {
			if (!canComment()) return false;
			const { facade, selection } = edytor;
			const { startText } = selection.textRange();
			const spans = selection.projection.isCollapsed
				? (startText?.parent.content ?? []).flatMap((p) =>
						p instanceof Text && p.length > 0 ? [{ text: p, start: 0, end: p.length }] : []
					)
				: selectedTextSpans(edytor).filter(({ start, end }) => end > start);
			if (!spans.length) return false;
			const anchored = spans.flatMap(({ text, start, end }) => {
				const b = text.parent.id;
				const from = facade.anchorAt(b, text.segStart + start, 'right');
				const to = facade.anchorAt(b, text.segStart + end, 'left');
				return from && to ? [{ start: from, end: to }] : [];
			});
			if (!anchored.length) return false;
			draft = {
				id: commentId(),
				quote: spans.map(({ text, start, end }) => text.stringContent.slice(start, end)).join(' '),
				block: spans[0]!.text.parent.id,
				spans: anchored
			};
			active = null;
			inv();
			return true;
		},
		cancel: () => {
			if (!draft) return;
			draft = null;
			refocus();
		},
		draftRuns,
		submit: async (body: string): Promise<boolean> => {
			const d = draft;
			if (!d || !body.trim()) return false;
			const only = commentOnly();
			if (
				!(await ok({
					op: 'add',
					thread: d.id,
					body,
					quote: d.quote,
					block: d.block,
					...(only && { anchors: d.spans })
				}))
			)
				return false;
			if (draft === d) draft = null;
			if (!only) writeAnchor(d.id, draftRuns(d));
			active = d.id;
			refocus();
			return true;
		},
		reply: (thread: string, body: string) =>
			body.trim() ? ok({ op: 'reply', thread, body }) : Promise.resolve(false),
		resolve: async (thread: string) => {
			const done = await ok({ op: 'resolve', thread });
			if (done && active === thread && !showResolved) active = null;
			return done;
		},
		reopen: (thread: string) => ok({ op: 'reopen', thread }),
		remove: (thread: string, comment?: string) =>
			ok({ op: 'delete', thread, ...(comment ? { comment } : {}) }),
		focus: (thread: string | null) => {
			active = thread;
			const run = thread ? anchors.get(thread)?.[0] : undefined;
			if (run) showText(edytor, run.block, run.offset);
			inv();
		},
		follow: () => {
			if (draft) return;
			const caret = edytor.selection.caret;
			if (!caret) return;
			const [b, at] = [caret.block.id, caret.offset];
			const holds = (t: PlacedThread) =>
				t.runs.some((r) => r.block === b && at > r.offset && at <= r.offset + r.length);
			const hit =
				threads.find((t) => !t.resolved && holds(t)) ??
				(showResolved ? threads.find(holds) : undefined);
			const next = hit?.id ?? null;
			if (next !== active) {
				active = next;
				inv();
			}
		}
	};
};

export type CommentsController = ReturnType<typeof createCommentsController>;
