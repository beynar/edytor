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
type Held = {
	b: BlockId;
	k: string;
	p: readonly Part[];
	f: RenderDelta[];
	h: Item[];
	t: Item[];
	m: Item[];
	e: HTMLElement | null;
	v: { text: string; marks?: Record<string, unknown>; n: boolean } | null;
};

const textOf = (items: readonly { text: string }[]) => items.map((i) => i.text).join('');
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
			seg: Segment,
			tr: TextTransform | undefined,
			from: number,
			to: number,
			e: HTMLElement | null
		) {
			const f = segmentDeltas(cell, seg, tr);
			held = {
				b: cell.id,
				k: seg.key,
				p: partsOf(cell.runs),
				f,
				h: cut(f, from)[0],
				t: cut(f, Math.max(from, to))[1],
				m: [],
				e,
				v: null
			};
		},
		show(text: string, marks: Record<string, unknown> | undefined, n: boolean) {
			if (!held) return;
			const s = marks && Object.entries(marks).filter(([, v]) => v != null);
			held = { ...held, v: { text, marks: s && Object.fromEntries(s), n } };
		},
		merge(cell: Cell, m: Item[]) {
			if (held) held = { ...held, p: partsOf(cell.runs), m };
		},
		release: () => (held = null),
		owns: (node: Node | null | undefined) => Boolean(node && held?.e?.contains(node)),
		parts: (cell: Cell): readonly Part[] => (held?.b === cell.id ? held.p : partsOf(cell.runs)),
		shown(cell: Cell, seg: Segment, tr: TextTransform | undefined): readonly RenderDelta[] {
			if (held?.b !== cell.id || held.k !== seg.key) return segmentDeltas(cell, seg, tr);
			const d = !held.v || held.v.n ? held.f : renderDeltas([...held.h, held.v, ...held.t]);
			return d.length ? d : FILLER;
		},
		rest: (b: BlockId, k: string): RenderDelta[] =>
			held?.b === b && held.k === k ? renderDeltas(held.m) : [],
		imeBuffer(): string | null {
			if (!held?.e) return null;
			const dom = (held.e.textContent ?? '').replace(/\u200B/g, '');
			if (!held.v && dom === textOf(held.f)) return null;
			const [h, t] = [textOf(held.h), textOf(held.t)];
			return dom.length >= h.length + t.length && dom.startsWith(h) && dom.endsWith(t)
				? dom.slice(h.length, dom.length - t.length)
				: null;
		}
	};
};
export type Pin = ReturnType<typeof createPin>;
