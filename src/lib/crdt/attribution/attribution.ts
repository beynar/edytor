import type { EngineApi, EngineDoc } from '../engine-api.js';
import { ATTRIBUTION_ROOT } from '../schema.js';
import { blockAttributionOf, type BlockAttribution } from './block.js';

export { ATTRIBUTION_ROOT };
export const ATTRIBUTION_ORIGIN = Symbol('edytor.attribution');
export const ACTOR_PREFIX = 'u/';
export const CLIENT_PREFIX = 'c/';

export type AttributionActor = { id: string; name?: string; color?: string };
export type ActorProfile = { name?: string; color?: string };

export type DocumentAttribution = {
	readonly actors: ReadonlyMap<string, ActorProfile>;
	actorOf(client: number): string | undefined;
	setProfile(profile: ActorProfile): void;
	block(blockId: string): BlockAttribution | undefined;
};

export type AttributionController = {
	readonly view: DocumentAttribution;
	setProfile(profile: ActorProfile): void;
	destroy(): void;
};

const localActors = new WeakMap<object, string>();
const nonEmpty = (v: unknown): string | undefined =>
	typeof v === 'string' && v.length > 0 ? v : undefined;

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

export const profileOf = (actor: AttributionActor): ActorProfile => sanitizeProfile(actor);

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
