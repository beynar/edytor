import type { BlockId } from '../crdt/index.js';
import {
	FILLER,
	partsOf,
	renderDeltas,
	segmentDeltas,
	type Cell,
	type Part,
	type RenderDelta,
	type Segment,
	type TextTransform
} from './cells.js';

type Item = { text: string; marks?: Record<string, unknown> };
type Preview = { text: string; marks?: Record<string, unknown>; native: boolean };
type Held = {
	/** The host cell and its segment. */
	block: BlockId;
	key: string;
	/** The host cell's segment list at the start. */
	parts: readonly Part[];
	/** The host segment's render at the start. */
	frozen: RenderDelta[];
	/** The frozen render before and after the start target (the preview goes between). */
	head: Item[];
	tail: Item[];
	/** What the first write merged in after the host's own text, shown after its element (`merge`). */
	merged: Item[];
	/** The element the IME owns, and the session's preview (none before the first). */
	element: HTMLElement | null;
	preview: Preview | null;
};

const textOf = (items: readonly { text: string }[]) => items.map((i) => i.text).join('');
/** The items of `deltas` before and after unit `at`. */
const cut = (deltas: readonly RenderDelta[], at: number): [Item[], Item[]] => {
	const out: [Item[], Item[]] = [[], []];
	let pos = 0;
	for (const { text, marks } of deltas) {
		const item = marks.length ? { text, marks: Object.fromEntries(marks) } : { text };
		const k = Math.max(0, Math.min(text.length, at - pos));
		pos += text.length;
		if (k) out[0].push({ ...item, text: text.slice(0, k) });
		if (k < text.length) out[1].push({ ...item, text: text.slice(k) });
	}
	return out;
};

export const createPin = () => {
	let held = $state.raw<Held | null>(null);
	return {
		acquire(
			cell: Cell,
			segment: Segment,
			transform: TextTransform | undefined,
			from: number,
			to: number,
			element: HTMLElement | null
		) {
			const frozen = segmentDeltas(cell, segment, transform);
			held = {
				block: cell.id,
				key: segment.key,
				parts: partsOf(cell.runs),
				frozen,
				head: cut(frozen, from)[0],
				tail: cut(frozen, Math.max(from, to))[1],
				merged: [],
				element,
				preview: null
			};
		},
		show(text: string, marks: Record<string, unknown> | undefined, native: boolean) {
			if (!held) return;
			const set = marks && Object.entries(marks).filter(([, v]) => v != null);
			held = { ...held, preview: { text, marks: set && Object.fromEntries(set), native } };
		},
		merge(cell: Cell, items: Item[]) {
			if (held) held = { ...held, parts: partsOf(cell.runs), merged: items };
		},
		release: () => (held = null),
		owns: (node: Node | null | undefined) => Boolean(node && held?.element?.contains(node)),
		parts: (cell: Cell): readonly Part[] =>
			held?.block === cell.id ? held.parts : partsOf(cell.runs),
		shown(
			cell: Cell,
			segment: Segment,
			transform: TextTransform | undefined
		): readonly RenderDelta[] {
			if (held?.block !== cell.id || held.key !== segment.key)
				return segmentDeltas(cell, segment, transform);
			const { preview, head, tail } = held;
			const deltas =
				!preview || preview.native ? held.frozen : renderDeltas([...head, preview, ...tail]);
			return deltas.length ? deltas : FILLER;
		},
		rest: (block: BlockId, key: string): RenderDelta[] =>
			held?.block === block && held.key === key ? renderDeltas(held.merged) : [],
		imeBuffer(): string | null {
			if (!held?.element) return null;
			const dom = (held.element.textContent ?? '').replace(/\u200B/g, '');
			if (!held.preview && dom === textOf(held.frozen)) return null;
			const [head, tail] = [textOf(held.head), textOf(held.tail)];
			return dom.length >= head.length + tail.length && dom.startsWith(head) && dom.endsWith(tail)
				? dom.slice(head.length, dom.length - tail.length)
				: null;
		}
	};
};
export type Pin = ReturnType<typeof createPin>;
