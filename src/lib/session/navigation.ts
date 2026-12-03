import type { Edytor } from '$lib/edytor.svelte.js';
import type { Block } from '$lib/block/block.svelte.js';
import {
	getNextGraphemeEnd,
	getNextWordEndOffset,
	getPreviousGraphemeStart,
	getPreviousWordStartOffset
} from '$lib/text/wordBoundary.js';
import { getSelectedBlocksInDocumentOrder, shownText } from '$lib/selection/replaceSelection.js';
import type { HotKey } from './keymap.js';
import {
	atomSelection,
	comparePoints,
	pointOf,
	segmentsOf,
	type SelectionPoint,
	type SelectionValue
} from './selection.js';
import { untargeted } from './attempt.js';
import { siblingSlot } from './handles.js';
import { partsOf } from '$lib/crdt/parts.js';

export const stayWithoutTarget = (edytor: Edytor, prevent: () => void) => {
	if (untargeted(edytor)) prevent();
};

type Stop = SelectionPoint;
export type Dir = 1 | -1;
type Unit = 'char' | 'word' | 'line' | 'doc';
const ATOM = '\uFFFC';

export const stringOf = (edytor: Edytor, block: string) =>
	partsOf(edytor.facade.runs(block))
		.map((p) => (p.kind === 'text' ? p.text : ATOM))
		.join('');

const edge = (edytor: Edytor, block: string, dir: Dir): Stop => ({
	block,
	offset: dir > 0 ? edytor.facade.displayLength(block) : 0
});

const displayable = (edytor: Edytor, from: string | null, dir: Dir): string | null => {
	const ids = edytor.facade.order();
	const at = from ? ids.indexOf(from) : dir > 0 ? -1 : ids.length;
	for (let i = at + dir; i >= 0 && i < ids.length; i += dir)
		if (edytor.selection.displayable(ids[i]!)) return ids[i]!;
	return null;
};

/** Step to the nearest boundary inside `block` (`soft` stops at `\n`, `hard` at block edges). */
export const lineBoundary = (
	edytor: Edytor,
	block: string,
	offset: number,
	back: boolean,
	soft: boolean
): number => {
	const v = stringOf(edytor, block);
	if (!soft) return back ? 0 : v.length;
	const k = back ? (offset > 0 ? v.lastIndexOf('\n', offset - 1) : -1) : v.indexOf('\n', offset);
	return k >= 0 ? (back ? k + 1 : k) : back ? 0 : v.length;
};

const step = (
	edytor: Edytor,
	{ block, offset }: Stop,
	dir: Dir,
	unit: 'char' | 'word'
): Stop | null => {
	const value = stringOf(edytor, block);
	const from = offset && value.lastIndexOf(ATOM, offset - 1) + 1;
	const to = value.indexOf(ATOM, offset);
	const text = value.slice(from, to < 0 ? undefined : to);
	const at = offset - from;
	if (dir > 0 ? at < text.length : at > 0) {
		const next = (
			unit === 'word'
				? dir > 0
					? getNextWordEndOffset
					: getPreviousWordStartOffset
				: dir > 0
					? getNextGraphemeEnd
					: getPreviousGraphemeStart
		)(text, at);
		if (next !== at) return { block, offset: from + next };
	}
	if (value[dir > 0 ? offset : offset - 1] === ATOM) return { block, offset: offset + dir };
	const next = displayable(edytor, block, dir);
	return next ? edge(edytor, next, -dir as Dir) : null;
};

const select = (edytor: Edytor, anchor: Stop, focus: Stop) => {
	const { selection, facade } = edytor;
	const order = comparePoints(facade, anchor, focus);
	const [start, end] = order > 0 ? [focus, anchor] : [anchor, focus];
	const atom =
		start.block === end.block && end.offset - start.offset === 1
			? segmentsOf(facade, start.block).find((p) => p.kind === 'inline' && p.start === start.offset)
			: null;
	if (atom?.kind === 'inline')
		return selection.select(atomSelection(start.block, atom.id, order > 0 ? 'after' : 'before'));
	selection.selectAt(start, end, order > 0);
};

export const move = (
	edytor: Edytor,
	unit: Unit,
	key: Dir | 'left' | 'right',
	extend: boolean
): boolean => {
	const { selection } = edytor;
	const { value, projection } = selection;
	let { start, end } = projection;
	if (value.kind === 'none' || !selection.textAt(start) || !selection.textAt(end)) return false;
	if (unit === 'char' && value.kind === 'blocks') return false;
	const blocks = value.kind === 'blocks' && getSelectedBlocksInDocumentOrder(edytor);
	if (blocks) {
		const first = blocks.map((b) => shownText(b, 'first')).find(Boolean);
		const last = blocks.map((b) => shownText(b, 'last')).findLast(Boolean);
		if (first && last) [start, end] = [pointOf(first, 0), pointOf(last, last.length)];
		else if (unit !== 'doc') return true;
	}
	if (!start || !end) return false;
	const rtl = selection.rtl(selection.textAt(projection.isReversed ? start : end)!.text);
	const dir: Dir = typeof key === 'number' ? key : (key === 'right') !== rtl ? 1 : -1;
	const reversed =
		value.kind === 'atom' ? value.from === 'after' : blocks ? dir < 0 : projection.isReversed;
	const [anchor, focus] = reversed ? [end, start] : [start, end];
	const nodeBound = unit === 'char' && value.kind === 'text' && selection.hasNativeNodeSelection();
	if (!extend && (blocks || !projection.isCollapsed) && unit !== 'line' && unit !== 'doc') {
		if (unit === 'char' && value.kind === 'text' && !nodeBound) return false;
		const to = dir > 0 ? end : start;
		return (select(edytor, to, to), true);
	}
	const first = unit === 'doc' ? displayable(edytor, null, -dir as Dir) : null;
	let to =
		unit === 'line'
			? edge(edytor, focus.block, dir)
			: unit !== 'doc'
				? step(edytor, focus, dir, unit)
				: first
					? edge(edytor, first, dir)
					: null;
	const text = stringOf(edytor, focus.block);
	if (
		unit === 'char' &&
		!nodeBound &&
		value.kind === 'text' &&
		to &&
		to.block === focus.block &&
		text[Math.min(to.offset, focus.offset)] !== ATOM &&
		!(dir > 0 && text[focus.offset - 1] === '\n')
	)
		return false;
	while (
		nodeBound &&
		extend &&
		to &&
		to.offset === 0 &&
		to.block !== anchor.block &&
		comparePoints(edytor.facade, anchor, to) < 0
	)
		to = step(edytor, to, 1, 'char');
	if (!to) {
		if (!nodeBound) return unit !== 'char';
		to = focus;
		extend = false;
	}
	select(edytor, extend ? anchor : to, to);
	return true;
};

const linesOf = (edytor: Edytor, block: string) => {
	let at = 0;
	return stringOf(edytor, block)
		.split('\n')
		.map((l) => [at, (at += l.length + 1) - 1] as const);
};
const islandOf = (edytor: Edytor, block: string) =>
	[block, ...edytor.facade.ancestorsOf(block)].find((id) => edytor.facade.isIsland(id));

const lineStop = (edytor: Edytor, from: Stop, dir: Dir, goal?: number) => {
	const lines = linesOf(edytor, from.block);
	const idx = lines.findIndex(([s, e]) => from.offset >= s && from.offset <= e);
	if (idx < 0) return null;
	const col = goal ?? from.offset - lines[idx]![0];
	let block = from.block;
	let line: (typeof lines)[number] | undefined = lines[idx + dir];
	const island = islandOf(edytor, block);
	for (
		let next = line ? null : displayable(edytor, block, dir);
		next && !line;
		next = displayable(edytor, next, dir)
	) {
		if (islandOf(edytor, next) !== island) break;
		if (!edytor.facade.isVoid(next))
			[block, line] = [next, linesOf(edytor, next).at(dir > 0 ? 0 : -1)];
	}
	const [s, e] = line ?? lines.at(dir > 0 ? -1 : 0)!;
	return { block, offset: Math.min(Math.max(s + (line ? col : dir * Infinity), s), e), col };
};

const goals = new WeakMap<Edytor, { c: number; v: SelectionValue }>();
const natives = new WeakMap<Edytor, { s: number; d: Dir; v: SelectionValue }>();

export const extendVertically = (edytor: Edytor, dir: Dir): boolean => {
	const { value, projection } = edytor.selection;
	const { start, end } = projection;
	if (value.kind !== 'text' || !start || !end) return false;
	const [anchor, focus] = projection.isReversed ? [end, start] : [start, end];
	const kept = goals.get(edytor);
	const to = lineStop(edytor, focus, dir, kept && kept.v === value ? kept.c : undefined);
	if (!to) return false;
	select(edytor, anchor, to);
	goals.set(edytor, { c: to.col, v: edytor.selection.value });
	return true;
};

const stopBelow = (edytor: Edytor, block: string): boolean => {
	const { facade } = edytor;
	const items = [block, ...facade.ancestorsOf(block)].filter(
		(id) => facade.isLayoutItem(id) || facade.isTableCell(id)
	);
	const ids = facade.order();
	const from = ids.indexOf(block);
	if (from < 0) return true;
	for (let i = from + 1; i < ids.length; i++) {
		const id = ids[i]!;
		if (!edytor.selection.displayable(id)) continue;
		const anc = [id, ...facade.ancestorsOf(id)];
		if (!items.some((it) => !anc.includes(it) && anc.includes(facade.parentOf(it)!))) return true;
	}
	return false;
};

export const onLastLine = (edytor: Edytor): Block | undefined => {
	const { value, projection } = edytor.selection;
	const at = projection.start;
	const block = at && edytor.idToBlock.get(at.block);
	if (value.kind !== 'text' || !projection.isCollapsed || !block) return;
	const text = stringOf(edytor, at.block);
	if (text.includes('\n', at.offset)) return;
	return edytor.ports.surface.sameLine(at, { block: at.block, offset: text.length }) === false
		? undefined
		: block;
};

export const toTrailingParagraph = (edytor: Edytor): boolean => {
	const { root } = edytor;
	const last = root?.children.at(-1);
	if (!root || !last) return false;
	const kind = edytor.defaultChild(root);
	if (last.type === kind && last.isEmpty && last.firstText)
		return (edytor.selection.selectText(last.firstText, 0), true);
	const { ids } = edytor.insertBlocks(siblingSlot(last), [{ type: kind }]);
	const text = edytor.idToBlock.get(ids[0] ?? '')?.firstText;
	return text ? (edytor.dispatcher.caretIn(text, 0), true) : false;
};

export const vertical =
	(dir: Dir, binding: HotKey): HotKey =>
	(payload) => {
		const { edytor } = payload;
		stayWithoutTarget(edytor, payload.prevent);
		if (dir > 0) {
			const block = onLastLine(edytor);
			const { root } = edytor;
			if (
				block &&
				root &&
				edytor.dispatcher.permits() &&
				!(block.parent?.isRoot && block.type === edytor.defaultChild(root)) &&
				!stopBelow(edytor, block.id)
			)
				return payload.prevent(() => void toTrailingParagraph(edytor));
		}
		const { value } = edytor.selection;
		if (value.kind === 'text') natives.set(edytor, { s: edytor.intentSerial, d: dir, v: value });
		binding(payload);
	};

export const landed = (edytor: Edytor): boolean => {
	const native = natives.get(edytor);
	const { selection } = edytor;
	if (!native || native.s !== edytor.intentSerial || native.v !== selection.value) return false;
	natives.delete(edytor);
	const { start, end, isReversed } = selection.projection;
	const focus = isReversed ? start : end;
	if (!focus) return false;
	const to = lineStop(edytor, focus, native.d) ?? focus;
	select(edytor, to, to);
	return true;
};

type Row = readonly [Unit, Dir | 'left' | 'right', ('mac' | 'other')?];
const bind =
	([unit, key, platform]: Row, extend: boolean, page: boolean): HotKey =>
	({ edytor, prevent }) => {
		if (platform && edytor.keymap.isMac !== (platform === 'mac')) return;
		if (!page) stayWithoutTarget(edytor, prevent);
		if (move(edytor, unit, key, extend)) prevent();
	};

export const navigationBindings: Record<string, HotKey> = Object.fromEntries(
	(
		[
			['arrowleft', ['char', 'left']],
			['arrowright', ['char', 'right']],
			['home', ['line', -1]],
			['end', ['line', 1]],
			['pageup', ['doc', -1]],
			['pagedown', ['doc', 1]],
			['mod+arrowup', ['doc', -1]],
			['mod+arrowdown', ['doc', 1]],
			['alt+arrowleft', ['word', 'left', 'mac']],
			['alt+arrowright', ['word', 'right', 'mac']],
			['mod+arrowleft', ['word', 'left', 'other']],
			['mod+arrowright', ['word', 'right', 'other']],
			['ctrl+a', ['line', -1]],
			['ctrl+e', ['line', 1]],
			['ctrl+b', ['char', -1]],
			['ctrl+f', ['char', 1]]
		] as [string, Row][]
	).flatMap(([c, row]) => {
		const page = c.startsWith('page');
		return [
			[c, bind(row, false, page)],
			...(c.startsWith('ctrl+') ? [] : [[`shift+${c}`, bind(row, true, page)]])
		];
	})
);
