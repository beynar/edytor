import type { Edytor } from '$lib/edytor.svelte.js';
import type { Prepared } from '$lib/crdt/edytor-doc.js';
import type { DocAnchor } from '$lib/crdt/index.js';
import {
	comparePoints,
	project,
	type SelectionPoint,
	type SelectionValue
} from '$lib/session/selection.js';
import { viewOf } from '$lib/selection/visibility.js';
import { flowOfFragment } from './insertClipboardFragment.js';
import type { EdytorClipboardFragment } from './types.js';

/**
 * A view's own text drag, from its `dragstart` to its `dragend`: the
 * selected range it moves (anchored: it follows concurrent edits) and its
 * content as a clipboard fragment, also on the drag's data for a drop
 * elsewhere.
 */
export type TextDrag = {
	range: SelectionValue & { kind: 'text' };
	fragment: EdytorClipboardFragment;
	/** The drop's: Alt was held (a copy). */
	copy: boolean;
	/** Set while the view's own drop runs. */
	dropping: boolean;
};

const drags = new WeakMap<Edytor, TextDrag>();
/** The view's text drag in progress, if any. */
export const textDragOf = (edytor: Edytor) => drags.get(edytor);
export const startTextDrag = (edytor: Edytor, drag: Omit<TextDrag, 'copy' | 'dropping'>) =>
	void drags.set(edytor, { ...drag, copy: false, dropping: false });
export const endTextDrag = (edytor: Edytor) => void drags.delete(edytor);

/** `moveText`'s payload: the dragged range, the drop point (block offsets), whether it copies. */
type MoveText = {
	from: { start: SelectionPoint; end: SelectionPoint };
	to: SelectionPoint;
	copy: boolean;
};

/**
 * The view's dragged text dropped at `to` (`moveText`, one command and one
 * undo step): its content placed at the drop point as a paste places a flow
 * (`insertFlow`), then, for a move, the range deleted as a replacement
 * deletes it (`replaceRange`); with `copy`, the placement alone. Both halves
 * are prepared before any write, so hooks see the command's effect and
 * every step of both, a veto of any of them keeps everything, and a drop
 * either half refuses writes nothing. A move dropped inside its own range
 * changes nothing. The content is selected after; when nothing was written,
 * the range stays selected. Answers whether it wrote.
 */
export const dropText = (edytor: Edytor, drag: TextDrag, to: SelectionPoint): boolean => {
	const { facade, dispatcher } = edytor;
	const { start, end } = project(drag.range, facade);
	if (!start || !end) return false;
	const { copy } = drag;
	const keep = () => {
		edytor.selection.select(drag.range);
		return false;
	};
	if (!copy && comparePoints(facade, start, to) <= 0 && comparePoints(facade, to, end) <= 0)
		return keep();
	const flow = flowOfFragment(drag.fragment);
	const view = viewOf(edytor);
	const place = (at: SelectionPoint) => facade.prepare.insertFlow(at, flow, view);
	const remove = (r: MoveText['from']) => facade.prepare.replaceRange(r.start, r.end, view);
	const write = (p: Prepared) => {
		if (!('writes' in p) || !p.at) return null;
		dispatcher.write(p);
		return p.at;
	};
	const placed: { from?: DocAnchor | null; to?: DocAnchor | null } = {};
	dispatcher.dispatch(
		'moveText',
		{ from: { start, end }, to, copy } as MoveText,
		{ block: edytor.idToBlock.get(to.block) },
		({ from, to: dst, copy: isCopy }, plan) => {
			if (!plan || !('writes' in plan)) return;
			const first = facade.anchorAt(from.start.block, from.start.offset, 'right');
			const last = facade.anchorAt(from.end.block, from.end.offset, 'left');
			placed.from = facade.anchorAt(dst.block, dst.offset, 'left');
			const at = write(place(dst));
			placed.to = at && facade.anchorAt(at.block, at.offset, 'left');
			if (isCopy || !at) return;
			const [a, b] = [first && facade.resolveAnchor(first), last && facade.resolveAnchor(last)];
			if (a && b)
				write(
					remove({
						start: { block: a.blockId, offset: a.offset },
						end: { block: b.blockId, offset: b.offset }
					})
				);
		},
		({ from, to: dst, copy: isCopy }) =>
			isCopy ? place(dst) : facade.compose(place(dst), remove(from))
	);
	if (dispatcher.last?.status !== 'applied' || !placed.to) return keep();
	const point = (a: DocAnchor | null | undefined): SelectionPoint | null => {
		const hit = a && facade.resolveAnchor(a);
		return hit && edytor.idToBlock.has(hit.blockId)
			? { block: hit.blockId, offset: hit.offset }
			: null;
	};
	const [from, at] = [point(placed.from), point(placed.to)];
	if (at) edytor.selection.selectAt(from ?? at, at);
	return true;
};
