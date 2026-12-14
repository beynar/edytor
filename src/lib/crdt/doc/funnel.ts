import { newSet } from '../../utils/collections.js';
import type { Unit } from '../placement/slots.js';
import {
	blockNodeOf,
	buildInline,
	insertSpecsAt,
	insertDisplay,
	moveBlocksTo,
	ownText,
	view as modelView,
	writeSplit,
	type BlockId
} from '../placement/model.js';
import type { BlockAttributionApi } from '../attribution/block.js';
import { ENTRY_FACET, SEQ_FACET, type Folded } from '../text/runs.js';
import { DEL_PREFIX, ID, LAST_CHANGED_ATTR, TYPE } from '../schema.js';
import { writeData } from '../data.js';
import { NOOP } from './plan.js';
import type { EdytorDocConfig, OpResult, PlanStep, Prepared } from './types.js';
import type { DocBase, DocReads } from './reads.js';
import { claimInto, deleteRange, formatRangeIn } from '../text/model.js';

/**
 * Raised when an operation runs against a torn-down document: every attach
 * reference released, or its facade disposed (terminal for writes; reads
 * stay dead-safe: a stale handle may still be inspected). Distinct from
 * `DocumentNotReadyError`: destroyed is terminal, pending may still resolve.
 * Kept in this module because a bare `bindEdytorDoc` facade has no document
 * layer above it.
 */
export class DocumentDestroyedError extends Error {
	constructor(service?: string) {
		super(`${service ?? 'document'}: the document is destroyed`);
		this.name = 'DocumentDestroyedError';
	}
}

/** What the write funnel writes with: the reads, the attribution writer and the facade's configuration. */
export type FunnelContext = DocBase &
	DocReads & { BA: BlockAttributionApi; config: EdytorDocConfig };

const SKIP_CHANGE = newSet([ENTRY_FACET, SEQ_FACET, ID, LAST_CHANGED_ATTR]);

/** The write funnel of one facade. */
export const writeFunnel = ({ doc, runsView, dataNode, BA, config }: FunnelContext) => {
	let disposed = false;

	const write = <R>(fn: () => R): R => {
		if (disposed) throw new DocumentDestroyedError();
		config.assertWritable?.();
		return fn();
	};

	type Frame = {
		inherit: Map<BlockId, BlockId>;
		bounds: Map<BlockId, Unit>;
		unions: [into: BlockId, from: BlockId][];
		quiet: (write: () => void) => void;
	};

	const close = (f: Frame, folded: Folded): void => {
		const actor = config.actor?.();
		if (!actor || !folded.wrote) return;
		const created = newSet<BlockId>();
		const changed = newSet<BlockId>();
		for (const [id, facets] of folded.touched) {
			if (facets.has(ENTRY_FACET) && blockNodeOf(doc, id)) created.add(id);
			else
				for (const facet of facets)
					if (!facet.startsWith(DEL_PREFIX) && !SKIP_CHANGE.has(facet)) changed.add(id);
		}
		for (const [into] of f.unions) changed.add(into);
		for (const id of created) {
			const node = blockNodeOf(doc, id);
			if (node) BA.stampCreated(doc, node, id, actor.id, f.inherit.get(id));
		}
		for (const id of changed) {
			const node = created.has(id) ? null : blockNodeOf(doc, id);
			if (node) BA.stampChange(doc, node, id, actor.id);
		}
		for (const [into, from] of f.unions) BA.unionContributors(doc, into, from);
	};

	const needStream = (id: BlockId, claim = false): void => {
		const { own } = modelView(doc);
		if (claim ? own.streamOf(id) !== undefined : (own.display(id) ?? []).length > 0) return;
		const { from, to } = ownText(doc, id);
		BA.retarget(doc, id, from, to);
	};

	const writeStep = (w: PlanStep, f: Frame): void => {
		if (w.op === 'deleteBlock')
			return w.marks.forEach((id) =>
				blockNodeOf(doc, id)!.setAttr(DEL_PREFIX + doc.clientID, true)
			);
		if (w.op === 'splitBlock' || w.op === 'insertText' || w.op === 'insertInline') needStream(w.id);
		if (w.op === 'mergeBlocks') needStream(w.into, true);
		const v = modelView(doc);
		const { blocks, own } = v;
		switch (w.op) {
			case 'insertBlocks':
				return insertSpecsAt(
					doc,
					v,
					w.parent,
					w.index,
					w.specs,
					w.split === undefined ? null : (f.bounds.get(w.split) ?? null)
				);
			case 'moveBlocks':
				return moveBlocksTo(
					doc,
					v,
					w.ids,
					w.parent,
					w.index,
					w.side ?? 0,
					w.part ?? 0,
					w.at ?? null
				);
			case 'splitBlock':
				f.inherit.set(w.newId, w.id);
				f.bounds.set(w.newId, writeSplit(doc, w.id, w.offset, w.newId, w.tail, w.parent, w.index));
				return;
			case 'mergeBlocks':
				f.unions.push([w.into, w.from]);
				return f.quiet(() => claimInto(own, w.from, w.into));
			case 'setBlockType':
				return void blockNodeOf(doc, w.id)!.setAttr(TYPE, w.type);
			case 'patchData':
				return writeData(dataNode(w.id, w.inlineId)!, w.writes);
			case 'insertText':
				return insertDisplay(doc, v, w.id, w.offset, w.text, w.marks);
			case 'insertInline':
				return insertDisplay(doc, v, w.id, w.offset, buildInline(w.atom));
			case 'deleteText':
			case 'removeInline':
				return deleteRange(doc, blocks, own, w.id, w.offset, 'length' in w ? w.length : 1);
			case 'formatRange':
				return formatRangeIn(doc, blocks, own, w.id, w.offset, w.length, w.marks);
		}
	};

	const apply = (p: Prepared, quiet?: boolean): OpResult => {
		if (!('writes' in p)) return write(() => p);
		if (p.version !== runsView.version())
			throw new Error('[edytor-doc] stale plan: prepared against another document version');
		return write(() =>
			doc.transact(() => {
				const frame = runsView.track();
				const f: Frame = { inherit: new Map(), bounds: new Map(), unions: [], quiet: frame.quiet };
				try {
					for (const w of p.writes) writeStep(w, f);
				} catch (error) {
					frame.end();
					throw error;
				}
				const folded = frame.end();
				if (!quiet) close(f, folded);
				return folded.wrote ? { status: 'applied', ids: p.ids } : NOOP;
			})
		);
	};

	return {
		write,
		apply,
		dispose: (): void => void (disposed = true),
		disposed: (): boolean => disposed
	};
};

export type WriteFunnel = ReturnType<typeof writeFunnel>;
