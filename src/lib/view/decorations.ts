import { clamp0, isSurrSplit, runLen, runsText } from '../core/local.js';
import type {
	BlockDecorator,
	BlockRecord,
	ContentRun,
	DecorationAttrs,
	InlineDecoration
} from '../core/types.js';
import { edAttr } from './domSelection.js';

export type FlatAttrs = Record<string, string | null | undefined>;
export type DecoAttrState = [classes: string[], keys: string[]];

export const BEFORE_ATTR = edAttr('before');
export const AFTER_ATTR = edAttr('after');

const merge = (
	dst: FlatAttrs | undefined,
	src?: DecorationAttrs,
	cls?: string,
	before?: string,
	after?: string
): FlatAttrs => {
	const out = dst ?? {};
	const addCls = (c?: string | null) => {
		if (c) out.class = out.class ? `${out.class} ${c}` : c;
	};
	addCls(cls);
	if (src)
		for (const [k, v] of Object.entries(src)) {
			if (v == null) continue;
			if (k === 'class') addCls(v);
			else if (k === 'style' && out.style) out.style = `${out.style};${v}`;
			else out[k] = v;
		}
	if (before) out[BEFORE_ATTR] = (out[BEFORE_ATTR] ?? '') + before;
	if (after) out[AFTER_ATTR] = (out[AFTER_ATTR] ?? '') + after;
	return out;
};

export const collectBlockDecos = (
	block: BlockRecord,
	decos: ReadonlySet<BlockDecorator> | undefined
): [inline: InlineDecoration[], attrs?: FlatAttrs] | null => {
	if (!decos?.size) return null;
	const inline: InlineDecoration[] = [];
	let attrs: FlatAttrs | undefined;
	for (const fn of decos) {
		try {
			const res = fn(block);
			if (!res) continue;
			if (res.inline?.length) inline.push(...res.inline);
			if (res.attrs) attrs = merge(attrs, res.attrs);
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
	const txt = runsText(baseRuns);
	const total = txt.length;
	const norm: [number, number, InlineDecoration, string][] = [];
	const cuts = new Set<number>();
	for (const d of inlines) {
		let f = clamp0(d.from, total);
		let t = clamp0(d.to, total);
		if (f > t) continue;
		const g = f === t ? (d.before ?? '') + (d.after ?? '') : '';
		if (f === t && !g) continue;
		if (isSurrSplit(txt, f)) f--;
		if (g) t = f;
		else if (isSurrSplit(txt, t)) t++;
		norm.push([f, t, d, g]);
		cuts.add(f).add(t);
	}

	if (!total) {
		let before = '';
		for (const n of norm) before += n[3];
		return [[], undefined, before || undefined];
	}

	const sorted = [...cuts].sort((a, b) => a - b);
	const pieces: [ContentRun, number, number, FlatAttrs?][] = [];
	const starts = new Map<number, number>();
	const addPiece = (run: ContentRun, s: number, e: number) => {
		starts.set(s, pieces.length);
		pieces.push([run, s, e]);
	};
	let off = 0;
	let ci = 0;
	for (const r of baseRuns) {
		const end = off + runLen(r);
		while (ci < sorted.length && sorted[ci]! <= off) ci++;
		if ('atom' in r) addPiece(r, off, end);
		else {
			const push = (s: number, e: number) =>
				addPiece(
					s === off && e === end
						? r
						: { text: r.text.slice(s - off, e - off), ...(r.marks ? { marks: r.marks } : {}) },
					s,
					e
				);
			let cur = off;
			while (ci < sorted.length && sorted[ci]! < end)
				(push(cur, sorted[ci]!), (cur = sorted[ci++]!));
			if (cur < end) push(cur, end);
		}
		off = end;
	}

	for (const [f, t, d, g] of norm) {
		const ri = starts.get(f) ?? pieces.length;
		if (g) {
			const l = pieces[ri - 1];
			const r = pieces[ri];
			if ((l && !('atom' in l[0])) || (l && (!r || 'atom' in r[0])))
				l[3] = merge(l[3], undefined, undefined, undefined, g);
			else if (r) r[3] = merge(r[3], undefined, undefined, g);
		} else {
			for (let k = ri; k < pieces.length && pieces[k]![1] < t; k++) {
				const p = pieces[k]!;
				p[3] = merge(
					p[3],
					d.attrs,
					d.class,
					p[1] === f ? d.before : undefined,
					p[2] === t ? d.after : undefined
				);
			}
		}
	}

	let atomDecos: Map<number, FlatAttrs> | undefined;
	const runs = pieces.map((p, i): ContentRun => {
		if (!p[3]) return p[0];
		if ('atom' in p[0]) return ((atomDecos ??= new Map()).set(i, p[3]), p[0]);
		return { text: p[0].text, marks: { ...p[0].marks, '~d': p[3] } };
	});
	return [runs, atomDecos];
};
