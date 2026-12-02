import type { EngineApi, EngineDoc, EngineNode } from '../engine-api.js';
import { REGISTRY_KEY, type BlockId } from '../placement/model.js';
import { BLOCK_ATTR_ROOT, isNodeLike, LAST_CHANGED_ATTR, NONCE } from '../schema.js';
import { attrItems, newNode as makeNode } from '../structs.js';

/** The durable per-block attribution record a replica sees. */
export type ActorId = string;

export type BlockAttribution = {
	/** The actor that created the block — assigned at creation, never rewritten. */
	createdBy?: ActorId;
	/**
	 * Union set of actors that committed an edit addressing this block id,
	 * plus the pre-split snapshot a split/merge copies to siblings —
	 * block-identity LINEAGE, add-only. Not authorship of the text
	 * currently rendered here (a concurrent split can carry an actor's
	 * atoms into a sibling the actor never addressed).
	 */
	contributors: ReadonlySet<ActorId>;
	/** The actor whose state change currently wins the LWW resolution. */
	lastChangedBy?: ActorId;
};

export { BLOCK_ATTR_ROOT, LAST_CHANGED_ATTR };

const REC_NODE = 'brec';
/** A record's `createdBy` key, and the prefix of its contributors' (a re-seed copies them: `crdt/reseed.ts`). */
export const CREATED_KEY = 'c';
export const CONTRIBUTOR_PREFIX = 'k/';
/** Incarnation stamp on a record: the nonce `n` of the node it belongs to. */
const INCARNATION_KEY = 'i';

const nodeAt = (doc: EngineDoc, root: string, id: BlockId): EngineNode | null => {
	const v = doc.get(root).getAttr(id);
	return isNodeLike(v) ? v : null;
};

/** The `k/` member set on a `b/` record node. */
export const contributorsOfRecord = (rec: EngineNode | null): Set<ActorId> => {
	const out = new Set<ActorId>();
	if (rec)
		for (const key of rec.attrKeys())
			if (key.startsWith(CONTRIBUTOR_PREFIX) && rec.getAttr(key) === true)
				out.add(key.slice(CONTRIBUTOR_PREFIX.length));
	return out;
};

/**
 * Read one block's attribution. O(1) in doc size — one root-attr lookup
 * plus one block-node attr lookup. Returns `undefined` when the block
 * carries no attribution at all (system/foreign content stays unlabeled).
 */
export const blockAttributionOf = (doc: EngineDoc, id: BlockId): BlockAttribution | undefined => {
	const l = nodeAt(doc, REGISTRY_KEY, id)?.getAttr(LAST_CHANGED_ATTR);
	const rec = nodeAt(doc, BLOCK_ATTR_ROOT, id);
	const c = rec?.getAttr(CREATED_KEY);
	const createdBy = typeof c === 'string' ? c : undefined;
	const lastChangedBy = typeof l === 'string' ? l : undefined;
	const contributors = contributorsOfRecord(rec);
	return createdBy === undefined && contributors.size === 0 && lastChangedBy === undefined
		? undefined
		: { createdBy, contributors, lastChangedBy };
};

const addContributor = (rec: EngineNode, actorId: ActorId): void => {
	const key = CONTRIBUTOR_PREFIX + actorId;
	if (rec.getAttr(key) !== true) rec.setAttr(key, true);
};

const stampLastChanged = (doc: EngineDoc, node: EngineNode, actorId: ActorId): void => {
	type Tip = { id?: { client: number }; deleted?: boolean };
	const item = attrItems<Tip | null>(node).get(LAST_CHANGED_ATTR);
	if (
		node.getAttr(LAST_CHANGED_ATTR) === actorId &&
		item &&
		!item.deleted &&
		item.id?.client === doc.clientID
	)
		return;
	node.setAttr(LAST_CHANGED_ATTR, actorId);
};

/**
 * Bound write helpers. `stampChange`/`stampCreated`/`unionContributors`
 * must be called INSIDE the operation's `doc.transact` — they perform
 * plain setAttrs so the metadata commits in the same update.
 */
export const bindBlockAttribution = (Y: EngineApi) => {
	const ensureRecord = (doc: EngineDoc, id: BlockId, node?: EngineNode | null): EngineNode => {
		const n = (node === undefined ? nodeAt(doc, REGISTRY_KEY, id) : node)?.getAttr(NONCE);
		const existing = nodeAt(doc, BLOCK_ATTR_ROOT, id);
		if (existing && (n === undefined || existing.getAttr(INCARNATION_KEY) === n)) return existing;
		const rec = makeNode(Y, REC_NODE);
		doc.get(BLOCK_ATTR_ROOT).setAttr(id, rec);
		if (n !== undefined) rec.setAttr(INCARNATION_KEY, n);
		return rec;
	};

	return {
		ensureRecord,
		retarget(doc: EngineDoc, id: BlockId, from: unknown, to: unknown): void {
			const rec = nodeAt(doc, BLOCK_ATTR_ROOT, id);
			if (rec && from !== undefined && rec.getAttr(INCARNATION_KEY) === from)
				rec.setAttr(INCARNATION_KEY, to);
		},
		stampChange(doc: EngineDoc, node: EngineNode, id: BlockId, actorId: ActorId): void {
			addContributor(ensureRecord(doc, id, node), actorId);
			stampLastChanged(doc, node, actorId);
		},
		stampCreated(
			doc: EngineDoc,
			node: EngineNode,
			id: BlockId,
			actorId: ActorId,
			inheritFrom?: BlockId
		): void {
			const rec = ensureRecord(doc, id, node);
			const created = rec.getAttr(CREATED_KEY);
			if (created !== actorId) {
				rec.setAttr(CREATED_KEY, actorId);
				if (created !== undefined)
					for (const key of rec.attrKeys())
						if (key.startsWith(CONTRIBUTOR_PREFIX)) rec.setAttr(key, false);
			}
			if (inheritFrom !== undefined)
				for (const a of contributorsOfRecord(nodeAt(doc, BLOCK_ATTR_ROOT, inheritFrom)))
					addContributor(rec, a);
			else addContributor(rec, actorId);
			stampLastChanged(doc, node, actorId);
		},
		unionContributors(doc: EngineDoc, intoId: BlockId, fromId: BlockId): void {
			const from = nodeAt(doc, BLOCK_ATTR_ROOT, fromId);
			if (!from) return;
			const into = ensureRecord(doc, intoId, nodeAt(doc, REGISTRY_KEY, intoId));
			for (const a of contributorsOfRecord(from)) addContributor(into, a);
		}
	};
};

export type BlockAttributionApi = ReturnType<typeof bindBlockAttribution>;
