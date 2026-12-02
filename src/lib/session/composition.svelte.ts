import type { DocChange } from '$lib/crdt/index.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { TextAnchor } from '$lib/selection/selection.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { JSONText } from '$lib/utils/json.js';
import { flushSync } from 'svelte';
import {
	replaceSelectionForInsertion,
	selectedBlocksExit
} from '$lib/selection/replaceSelection.js';
import type { DomSelectionSnapshot } from '$lib/selection/domSelection.js';
import { attemptOf, intentSnapshot, kindOf, untargeted, type Attempt } from './attempt.js';
import type { SelectionValue } from './selection.js';
import { insertionMarks } from './editing/text.js';

export type Phase = 'live' | 'tail' | 'gone';
type Marks = Record<string, unknown>;
type Place = [id: string, type: string | undefined, kids: readonly string[]][];

/** How long the tail owns late signals of an engine that sends no next occurrence (compared at use). */
const TAIL_MS = 500;
const now = () => performance.now();
const isAppleWebKit = () =>
	typeof navigator !== 'undefined' &&
	/AppleWebKit/i.test(navigator.userAgent) &&
	!/(Chrome|Chromium|Edg|OPR|SamsungBrowser)/i.test(navigator.userAgent);

export const createComposition = (edytor: Edytor) => {
	let phase = $state<Phase>('gone');
	let host = $state<Text | null>(null);
	let preview = '';
	let announced = false;
	let native = false;
	let marks: Marks | undefined;
	let startVal: SelectionValue | null = null;
	let region: { start: TextAnchor; end: TextAnchor } | null = null;
	let own: { c: number; lo: number; hi: number } | null = null;
	let refused = false;
	let targetless = false;
	let across = false;
	let merged: JSONText[] | null = null;
	let interrupted = false;
	let item: unknown = null;
	let endedAt = 0;
	let tailHost: Text | null = null;
	let savedCaret: { text: Text; offset: number } | null = null;
	const waiting: (() => void)[] = [];
	let where: Place = [];
	let resume: SelectionValue | 'lost' | null = null;
	let swallows = 0;

	const isLive = () => phase === 'live';
	const hold = () => {
		const um = edytor.undoManager;
		if (um && item && um.undoStack.at(-1) === item) um.lastChange = Date.now();
	};
	const tracked = <T>(write: () => T): T => {
		const um = edytor.undoManager;
		if (!um || item) return write();
		const off = um.observe(({ stackItem }) => (item ??= stackItem));
		try {
			return write();
		} finally {
			off();
		}
	};
	const isOwn = (blockId: string, offset: number) => {
		const i = own && edytor.facade.anchorAt(blockId, offset, 'right')?.a.i;
		return Boolean(i && i.c === own!.c && i.k >= own!.lo && i.k < own!.hi);
	};
	const units = () => {
		const { facade } = edytor;
		const s = region && facade.resolveAnchor(region.start);
		const e = region && facade.resolveAnchor(region.end);
		if (!s || !e || !own) return [];
		const out: { blockId: string; offset: number }[] = [];
		for (const { blockId, offset: from } of s.blockId === e.blockId ? [s] : [s, e]) {
			const to = blockId === e.blockId ? e.offset : facade.displayLength(blockId);
			for (let o = blockId === s.blockId ? from : 0; o < to; o++)
				if (isOwn(blockId, o)) out.push({ blockId, offset: o });
		}
		return out;
	};
	const slot = () => units()[0] ?? (region && edytor.facade.resolveAnchor(region.start));
	const at = () => {
		const s = slot();
		return s ? (edytor.idToBlock.get(s.blockId)?.textAtOffset(s.offset) ?? null) : null;
	};
	const erase = () => {
		const runs: [string, number, number][] = [];
		for (const { blockId, offset } of units()) {
			const r = runs.at(-1);
			if (r?.[0] === blockId && r[1] + r[2] === offset) r[2]++;
			else runs.push([blockId, offset, 1]);
		}
		for (const [b, o, l] of runs.reverse()) edytor.facade.deleteText(b, o, l);
		own = null;
	};
	const place = (): Place => {
		const { facade } = edytor;
		const id = host?.parent.id;
		const chain = id && facade.isVisibleBlock(id) ? [id, ...facade.ancestorsOf(id)] : [];
		return chain.map((b) => [b, facade.blockTypeOf(b), facade.childrenIds(facade.parentOf(b))]);
	};
	const replaced = () => {
		const [before, after] = [where, (where = place())];
		const rank = (id: string, kids: readonly string[], other: readonly string[]) => {
			const kept = new Set(other);
			return kids.filter((k) => kept.has(k)).indexOf(id);
		};
		return (
			before.length !== after.length ||
			before.some(([id, t, kids], i) => {
				const [id2, t2, kids2] = after[i]!;
				return id2 !== id || t2 !== t || rank(id, kids, kids2) !== rank(id, kids2, kids);
			})
		);
	};
	const release = () => {
		host = null;
		where = [];
		region = merged = null;
		own = null;
		edytor.pin.release();
	};
	const open = (attempt?: Attempt) => {
		if (region) return true;
		if (refused) return false;
		const { selection, dispatcher } = edytor;
		if (startVal && !attempt?.declared) selection.select(startVal);
		dispatcher.cut('insertText');
		const target = tracked(() =>
			dispatcher.run('insertFromComposition', () =>
				dispatcher.scope(
					() => replaceSelectionForInsertion(edytor),
					() => (refused = true)
				)
			)
		);
		const s = target && selection.createTextAnchor(target.text, target.offset, 'left');
		if (refused || !s) return !(refused = true);
		region = { start: s, end: s };
		if (across) merged = target.text.getMarksAtRange(target.offset, target.text.length);
		return true;
	};
	const rangeless = () => {
		const { selectedBlocks, projection } = edytor.selection;
		const exit = selectedBlocks.size
			? selectedBlocksExit(edytor)
			: edytor.selection.textAt(projection.start);
		const pos = open() ? at() : exit;
		if (!pos) return null;
		flushSync();
		return pos.text.node ? { text: pos.text, from: pos.offset, to: pos.offset } : null;
	};
	const pin = (target: Text, from: number, to: number, didReplace: boolean) => {
		const pos = edytor.segmentOf(target);
		if (!pos) return;
		edytor.pin.acquire(
			pos.cell,
			pos.segment,
			edytor.definitionOf(pos.cell.type).transformText,
			from,
			to,
			target.node ?? null
		);
		if (!didReplace && pos.segment.text) return;
		flushSync();
		edytor.ports.surface.park(target, from);
	};
	const covers = (text: Text, offset: number) => {
		const r = isLive() && region;
		if (!r) return false;
		const s = edytor.selection.resolveTextAnchor(r.start);
		const e = edytor.selection.resolveTextAnchor(r.end);
		return s?.text === text && e?.text === text && s.offset <= offset && offset <= e.offset;
	};
	const tail = (t = now()) => (phase === 'tail' && t - endedAt <= TAIL_MS ? tailHost : null);
	const occurred = (inputType?: string) => {
		if (inputType !== 'insertText') resume = null;
		if (phase === 'tail') phase = 'gone';
		if (!isLive()) targetless = false;
	};
	const end = (value: string) => {
		if (!isLive()) {
			resume = null;
			return false;
		}
		const { dispatcher, selection } = edytor;
		const { startText: moved, yStart: movedAt } = selection.textRange();
		const keep = interrupted && moved && !covers(moved, movedAt);
		tailHost = host;
		endedAt = now();
		phase = 'tail';
		if ((value || region) && dispatcher.permits() && open()) {
			const pos = at();
			preview = '';
			hold();
			if (pos && value) {
				const text = pos.text;
				const args = [text.parent.id, text.segStart + pos.offset, value, marks] as const;
				const prepare = (a: typeof args) => edytor.facade.prepare.insertText(...a);
				dispatcher.run('insertFromComposition', () =>
					dispatcher.dispatch(
						'insertText',
						args,
						{ block: text.parent, text },
						(a) => {
							erase();
							dispatcher.write(prepare(a));
							if (selection.pending) selection.stage(undefined);
						},
						prepare
					)
				);
			}
			if (!value || dispatcher.last?.status === 'refused') edytor.transact(erase);
			if (pos)
				savedCaret = {
					text: pos.text,
					offset: Math.min(
						pos.offset + (dispatcher.last?.status === 'applied' ? value.length : 0),
						pos.text.length
					)
				};
		}
		const { startText, yStart } = selection.textRange();
		const caret = keep && startText ? { text: startText, offset: yStart } : savedCaret;
		release();
		if (caret) void edytor.stabilizeCompositionSelection(caret.text, caret.offset);
		edytor.ports.surface.flush();
		for (const fn of waiting.splice(0)) fn();
		return true;
	};
	const start = (read: () => DomSelectionSnapshot | null = () => null) => {
		const { selection } = edytor;
		const dom = read();
		const noTarget = !resume && untargeted(edytor);
		const { kind } = selection.value;
		if (!noTarget && kind !== 'blocks' && kind !== 'atom') selection.applySelectionSnapshot(dom);
		if (isLive()) end(edytor.pin.imeBuffer() ?? preview);
		targetless = noTarget;
		const res = resume;
		resume = null;
		if (res && res !== 'lost') selection.select(res);
		const { startText, endText, yStart, yEnd } = selection.textRange();
		phase = 'live';
		tailHost = savedCaret = region = null;
		own = null;
		startVal = selection.value;
		preview = '';
		interrupted = announced = native = false;
		refused = res === 'lost' || noTarget;
		item = null;
		marks = insertionMarks(edytor, intentSnapshot(edytor, 'insertCompositionText'));
		const shown = selection.value.kind;
		const blocks =
			shown === 'text' && !!startText && !!endText && startText.parent !== endText.parent;
		across = shown === 'text' && startText !== endText && !blocks;
		const point =
			noTarget && dom?.anchorNode
				? edytor.ports.surface.pointAt(dom.anchorNode, dom.anchorOffset)
				: null;
		const didReplace = shown === 'blocks' || shown === 'atom' || blocks;
		const pos = noTarget
			? point && { text: point.text, from: point.offset, to: point.offset }
			: didReplace
				? rangeless()
				: startText && {
						text: startText,
						from: yStart,
						to: endText === startText ? yEnd : startText.length
					};
		if (pos) pin(pos.text, pos.from, pos.to, didReplace);
		host = pos?.text ?? null;
		where = place();
	};
	const update = (value: string, attempt?: Attempt) => {
		if (!isLive() && resume) start();
		if (!isLive() || !open(attempt)) return;
		announced = Boolean(attempt);
		native = !attempt?.event?.defaultPrevented;
		preview = value;
		edytor.pin.show(value, marks, native);
		hold();
		const { facade } = edytor;
		tracked(() =>
			edytor.transact(() => {
				const s = slot();
				erase();
				if (!s || !region) return;
				if (value) {
					facade.insertText(s.blockId, s.offset, value, marks);
					const first = facade.anchorAt(s.blockId, s.offset, 'right')?.a.i;
					if (first) own = { c: first.c, lo: first.k, hi: first.k + value.length };
				}
				region.end = facade.anchorAt(s.blockId, s.offset + value.length, 'left') ?? region.start;
			})
		);
		const pos = at();
		if (pos)
			edytor.selection.select(edytor.selection.textValue(pos.text, pos.offset + value.length));
	};

	return {
		get phase() {
			return phase;
		},
		get host() {
			return host;
		},
		get preview() {
			return preview;
		},
		get targetless() {
			return targetless;
		},
		get swallows() {
			return swallows;
		},
		get live() {
			return isLive();
		},
		ended(fn: () => void) {
			if (isLive()) waiting.push(fn);
			else fn();
		},
		start,
		update,
		commit(value: string) {
			if (!isLive() && resume) start();
			return end(value);
		},
		cancel: () => end(''),
		abandon: () => end(edytor.pin.imeBuffer() ?? preview),
		covers,
		interrupt() {
			if (isLive()) interrupted = true;
		},
		occurred,
		restructured(change: DocChange) {
			if (
				!isLive() ||
				!(change.removed.size || change.moved.size || change.meta.size) ||
				!replaced()
			)
				return;
			const shown = edytor.pin.imeBuffer() ?? preview;
			const { facade, selection } = edytor;
			const s = region && facade.resolveAnchor(region.start);
			const e = region && facade.resolveAnchor(region.end);
			const kept =
				s &&
				e?.blockId === s.blockId &&
				facade.isVisibleBlock(s.blockId) &&
				units().length === preview.length
					? at()
					: null;
			const lost = !kept && preview ? 'lost' : null;
			if (!kept) region = null;
			end(kept ? shown : '');
			resume =
				kept && shown
					? selection.textValue(kept.text, kept.offset, kept.text, kept.offset + shown.length)
					: lost;
		},
		tail,
		input(event: InputEvent): 'live' | 'late' | null {
			if (!event.isComposing && kindOf(event.inputType) !== 'composition') {
				occurred();
				return null;
			}
			if (isLive()) {
				const shown = announced ? null : edytor.pin.imeBuffer();
				announced = false;
				if (shown != null && shown !== preview) update(shown);
				const cell = merged && host && edytor.cells?.get(host.parent.id);
				if (cell && merged) edytor.pin.merge(cell, merged);
				merged = null;
				return 'live';
			}
			if (!tail() || !savedCaret) return null;
			const { attempts } = edytor;
			attempts.drift(
				attempts.admit(
					attemptOf(edytor, { inputType: event.inputType, cancelable: false }),
					'model'
				),
				'restore',
				0
			);
			attempts.caret(savedCaret.text, savedCaret.offset);
			return 'late';
		},
		keydown(event: KeyboardEvent) {
			if (event.isComposing) return true;
			if (isLive()) {
				end(edytor.pin.imeBuffer() ?? preview);
				return false;
			}
			const t = tail();
			occurred();
			if (
				!t ||
				!(event.key === 'Enter' || (event.key === 'Backspace' && isAppleWebKit())) ||
				!edytor.selection.projection.isCollapsed
			)
				return false;
			swallows++;
			event.preventDefault();
			event.stopPropagation();
			return true;
		},
		reset() {
			release();
			phase = 'gone';
			targetless = false;
		}
	};
};
export type Composition = ReturnType<typeof createComposition>;
