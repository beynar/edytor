import type { EngineApi, EngineDoc } from '../engine-api.js';
import { ATTRIBUTION_ROOT } from '../schema.js';
import { blockAttributionOf, type BlockAttribution } from './block.js';

export { ATTRIBUTION_ROOT };
/**
 * Origin of the profile writes this module performs on its own
 * (`setProfile`; the binding joins the transaction of the replica's first
 * write, whatever its origin). Kept out of undo capture; tooling classifies
 * it as bookkeeping.
 */
export const ATTRIBUTION_ORIGIN = Symbol('edytor.attribution');
export const ACTOR_PREFIX = 'u/';
export const CLIENT_PREFIX = 'c/';

/** The stable application-level author identity (mirrors `DocumentActor`). */
export type AttributionActor = { id: string; name?: string; color?: string };
/** Replicated actor profile record payload (`u/` values). */
export type ActorProfile = { name?: string; color?: string };

/**
 * The document-level attribution surface. `actors`/`actorOf`/`block`
 * read replicated doc state directly — they resolve remote-applied
 * records identically and stay correct as old replicas append records.
 */
export type DocumentAttribution = {
	/**
	 * actorId → profile — the replicated actor dictionary (`u/` records): the
	 * actors whose replicas wrote, each published with its replica's first
	 * write (or `setProfile`).
	 */
	readonly actors: ReadonlyMap<string, ActorProfile>;
	/**
	 * Resolve an item's inserting replica (clientID) to an actor id (`c/`
	 * records). A replica's binding is written with its first write, so every
	 * client id that wrote a struct resolves; one that never wrote does not.
	 */
	actorOf(client: number): string | undefined;
	/**
	 * Re-publish the local actor's profile record (`u/<actorId>` — LWW), a
	 * write of this replica (its binding goes with it, as with any first
	 * write). Attribution is never relabeled: historical records keep the
	 * stable actor id; only the resolvable profile changes.
	 */
	setProfile(profile: ActorProfile): void;
	/**
	 * Compact per-block attribution for `blockId`
	 * (`{createdBy, contributors, lastChangedBy}` — durable actor ids,
	 * never replica clientIDs), or `undefined` for system/foreign blocks
	 * that carry no record. O(1) per call; reads replicated state directly
	 * so remote-applied attribution resolves identically.
	 *
	 * `contributors` is block-identity LINEAGE — actors who committed an
	 * edit addressing this block id, plus the pre-split snapshot a
	 * split/merge copies to siblings. It is not authorship of the text
	 * currently rendered in the block: a concurrent split can carry an
	 * actor's atoms into a sibling the actor never addressed. Do not
	 * present it as "written by" for visible text.
	 */
	block(blockId: string): BlockAttribution | undefined;
};

export type AttributionController = {
	/** The public read surface handed to `EdytorDocument.attribution`. */
	readonly view: DocumentAttribution;
	/** Re-publish the local actor's profile record (`u/<actorId>` LWW). */
	setProfile(profile: ActorProfile): void;
	/** Release the controller; `setProfile` becomes a no-op. Reads stay live. */
	destroy(): void;
};

/** The actor each attached document's replica writes for (its attribution controller's). */
const localActors = new WeakMap<object, string>();
const nonEmpty = (v: unknown): string | undefined =>
	typeof v === 'string' && v.length > 0 ? v : undefined;

/**
 * The actor `doc`'s own replica writes for: its binding (`c/<clientID>`),
 * else, before its first write, the actor its attribution controller was
 * attached with (`undefined`: a raw doc). The provider's `saved` reads it.
 */
export const writerOf = (doc: EngineDoc): string | undefined => {
	const bound = (doc as { share?: Map<string, unknown> }).share?.has(ATTRIBUTION_ROOT)
		? doc.get(ATTRIBUTION_ROOT).getAttr(`${CLIENT_PREFIX}${doc.clientID}`)
		: undefined;
	return nonEmpty(bound) ?? localActors.get(doc);
};

export const sanitizeProfile = (value: unknown): ActorProfile => {
	const v = value as { name?: unknown; color?: unknown } | undefined;
	const out: ActorProfile = {};
	if (typeof v?.name === 'string') out.name = v.name;
	if (typeof v?.color === 'string') out.color = v.color;
	return out;
};

/** The display profile of `actor`: its name and color, those it has. */
export const profileOf = (actor: AttributionActor): ActorProfile => sanitizeProfile(actor);

/**
 * Bind the attribution service to a concrete engine — same injection
 * pattern as `bindEdytorDoc`/`bindDocument`. Lifecycle is owned by the
 * calling document: one controller per `EdytorDocument`, attached in the
 * constructor, released on destroy.
 */
export const bindAttribution = (_Y: EngineApi) => {
	const attach = (doc: EngineDoc, opts: { actor: AttributionActor }): AttributionController => {
		const actor = opts.actor;
		const root = doc.get(ATTRIBUTION_ROOT);
		let destroyed = false;
		let bound: number | null = null;
		const bind = (transaction: never): void => {
			const tr = transaction as {
				local: boolean;
				insertSet: { clients: Map<number, unknown> };
				changed: Map<unknown, Set<string | null>>;
			};
			const client = doc.clientID;
			if (destroyed || bound === client || !tr.local || !tr.insertSet.clients.has(client)) return;
			bound = client;
			if (root.getAttr(`${CLIENT_PREFIX}${client}`) !== undefined) return;
			root.setAttr(`${CLIENT_PREFIX}${client}`, actor.id);
			const key = `${ACTOR_PREFIX}${actor.id}`;
			if (tr.changed.get(root)?.has(key)) return;
			const next = sanitizeProfile(actor);
			const stored = sanitizeProfile(root.getAttr(key));
			if (stored.name !== next.name || stored.color !== next.color) root.setAttr(key, next);
		};
		doc.on('beforeCommit', bind);
		localActors.set(doc, actor.id);

		const setProfile = (profile: ActorProfile): void => {
			if (!destroyed)
				doc.transact(
					() => root.setAttr(`${ACTOR_PREFIX}${actor.id}`, sanitizeProfile(profile)),
					ATTRIBUTION_ORIGIN
				);
		};

		const view: DocumentAttribution = {
			get actors() {
				const out = new Map<string, ActorProfile>();
				for (const key of root.attrKeys())
					if (key.startsWith(ACTOR_PREFIX))
						out.set(key.slice(ACTOR_PREFIX.length), sanitizeProfile(root.getAttr(key)));
				return out;
			},
			actorOf: (client) => nonEmpty(root.getAttr(`${CLIENT_PREFIX}${client}`)),
			setProfile,
			block: (blockId) => blockAttributionOf(doc, blockId)
		};

		return {
			view,
			setProfile,
			destroy() {
				destroyed = true;
				doc.off('beforeCommit', bind);
				if (localActors.get(doc) === actor.id) localActors.delete(doc);
			}
		};
	};
	return { attach };
};

export type AttributionBinding = ReturnType<typeof bindAttribution>;
