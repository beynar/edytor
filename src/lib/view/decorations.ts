import { newMap } from '../utils/collections.js';
import { isAtomRun } from '../commands/text.js';
import { clamp0, isSurrSplit, runLen, runsText } from '../core/local.js';
import type {
	BlockDecorator,
	BlockRecord,
	ContentRun,
	DecorationAttrs,
	InlineDecoration,
	TextRun
} from '../core/types.js';
import { edAttr } from './domSelection.js';

export type FlatAttrs = Record<string, string | null | undefined>;
export type DecoAttrState = [classes: string[], keys: string[]];

export const BEFORE_ATTR = edAttr('before');
export const AFTER_ATTR = edAttr('after');

const joinAttr = (
	out: FlatAttrs = {},
	k: string,
	v?: string | null | false,
	sep = ''
): FlatAttrs => {
	if (v) out[k] = out[k] ? out[k] + sep + v : v;
	return out;
};

const merge = (
	dst: FlatAttrs | undefined,
	src?: DecorationAttrs,
	cls?: string,
	before?: string | false,
	after?: string | false
): FlatAttrs => {
	const out = joinAttr(dst, 'class', cls, ' ');
	for (const k in src) {
		const v = src[k];
		if (v != null)
			k === 'class' || k === 'style'
				? joinAttr(out, k, v, k === 'class' ? ' ' : ';')
				: (out[k] = v);
	}
	return joinAttr(joinAttr(out, BEFORE_ATTR, before), AFTER_ATTR, after);
};

export const collectBlockDecos = (
	block: BlockRecord,
	decos: ReadonlySet<BlockDecorator> | undefined
): [inline: InlineDecoration[], attrs?: FlatAttrs] | null => {
	const inline: InlineDecoration[] = [];
	let attrs: FlatAttrs | undefined;
	if (decos)
		for (const fn of decos) {
			try {
				const res = fn(block);
				if (res?.inline) inline.push(...res.inline);
				if (res?.attrs) attrs = merge(attrs, res.attrs);
			} catch (e) {
				console.error(e);
			}
		}
	return inline.length || attrs ? [inline, attrs] : null;
};

export const applyInlineDecorations = (
	baseRuns: readonly ContentRun[],
	inlines: readonly InlineDecoration[]
): [runs: ContentRun[], atomDecos?: Map<number, FlatAttrs>, contentBefore?: string] => {
	const txt = runsText(baseRuns),
		total = txt.length,
		norm: [number, number, InlineDecoration, string][] = [],
		cuts: number[] = [];
	for (const d of inlines) {
		let f = clamp0(d.from, total),
			t = clamp0(d.to, total);
		const g = f === t ? (d.before ?? '') + (d.after ?? '') : '';
		if (f > t || (f === t && !g)) continue;
		f -= +isSurrSplit(txt, f);
		t = g ? f : t + +isSurrSplit(txt, t);
		norm.push([f, t, d, g]);
		cuts.push(f, t);
	}

	if (!total) return [[], undefined, norm.map((n) => n[3]).join('') || undefined];

	cuts.sort((a, b) => a - b);
	const pieces: [ContentRun, number, number, FlatAttrs?][] = [],
		starts = newMap<number, number>();
	let off = 0,
		ci = 0;
	for (const r of baseRuns) {
		const end = off + runLen(r);
		let cur = off;
		const push = (e: number) => (
			starts.set(cur, pieces.length),
			pieces.push([
				cur === off && e === end
					? r
					: { ...(r as TextRun), text: (r as TextRun).text.slice(cur - off, e - off) },
				cur,
				e
			]),
			(cur = e)
		);
		for (; !isAtomRun(r) && cuts[ci]! < end; ci++) if (cuts[ci]! > cur) push(cuts[ci]!);
		if (cur < end) push(end);
		off = end;
	}

	for (const [f, t, d, g] of norm) {
		const ri = starts.get(f) ?? pieces.length;
		if (g) {
			const l = pieces[ri - 1],
				r = pieces[ri],
				toLeft = l && (!isAtomRun(l[0]) || !r || isAtomRun(r[0])),
				slot = (toLeft ? l : r)!;
			slot[3] = joinAttr(slot[3], toLeft ? AFTER_ATTR : BEFORE_ATTR, g);
		} else {
			for (let k = ri; pieces[k]?.[1]! < t; k++) {
				const p = pieces[k]!;
				p[3] = merge(p[3], d.attrs, d.class, p[1] === f && d.before, p[2] === t && d.after);
			}
		}
	}

	let atomDecos: Map<number, FlatAttrs> | undefined;
	const runs = pieces.map(
		([r, , , a], i): ContentRun =>
			!a
				? r
				: isAtomRun(r)
					? ((atomDecos ??= newMap()).set(i, a), r)
					: { ...r, marks: { ...r.marks, '~d': a } }
	);
	return [runs, atomDecos];
};
