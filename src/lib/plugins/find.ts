import { isHiddenInToggle } from '../commands/text.js';
import { portsOf, runsText } from '../core/local.js';
import { caret, comparePoint, rangeSelection } from '../core/selection.js';
import type { BlockDecorator, BlockId, DocView, Editor, Plugin, Tx } from '../core/types.js';
import { escapeRegex } from './dom.js';

export type FindOptions = {
	readonly caseSensitive?: boolean;
	readonly wholeWord?: boolean;
	readonly regex?: boolean;
};

export type FindMatch = {
	readonly block: BlockId;
	readonly start: number;
	readonly end: number;
	readonly text: string;
};

export type FindState = {
	readonly open: boolean;
	readonly query: string;
	readonly options: Required<FindOptions>;
	readonly matches: readonly FindMatch[];
	readonly activeIndex: number;
	readonly active: FindMatch | null;
	readonly error: string | null;
};

export type FindController = {
	open(): void;
	close(): void;
	setQuery(q: string, opts?: FindOptions): void;
	next(): FindMatch | null;
	prev(): FindMatch | null;
	replace(replacement: string): boolean;
	replaceAll(replacement: string): number;
	state(): FindState;
	subscribe(fn: (state: FindState) => void): () => void;
	mountHighlights(
		host: HTMLElement,
		contentOf: (id: BlockId) => HTMLElement | undefined
	): () => void;
	destroy(): void;
};

const compile = (query: string, opts: FindOptions, global = true) => {
	if (!query) return { re: null, error: null };
	const core = opts.regex ? query : escapeRegex(query);
	try {
		return {
			re: new RegExp(
				opts.wholeWord ? `\\b(?:${core})\\b` : core,
				`${global ? 'g' : ''}${opts.caseSensitive ? '' : 'i'}`
			),
			error: null
		};
	} catch (err) {
		return { re: null, error: err instanceof Error ? err.message : String(err) };
	}
};

const scanBlock = (block: BlockId, text: string, re: RegExp): FindMatch[] => {
	if (!text) return [];
	const out: FindMatch[] = [];
	re.lastIndex = 0;
	for (let m: RegExpExecArray | null; (m = re.exec(text)) !== null; )
		m[0].length
			? out.push({ block, start: m.index, end: m.index + m[0].length, text: m[0] })
			: re.lastIndex++;
	return out;
};

/** Pure search across all blocks of a document in display order. */
export const findMatches = (doc: DocView, query: string, opts: FindOptions = {}): FindMatch[] => {
	const { re } = compile(query, opts);
	return re ? doc.order().flatMap((id) => scanBlock(id, doc.textOf(id), re)) : [];
};

/** Retrieve the `FindController` associated with `editor` (registered by `findPlugin` or `createFindController`). */
export const findControllerOf = (editor: Editor): FindController | undefined =>
	portsOf(editor.keymap).find as FindController | undefined;

/** Headless Find & Replace controller (dual-backend compatible, inline decoration highlights). */
export const createFindController = (editor: Editor): FindController => {
	const { doc: d } = editor;
	let isOpen = false;
	let query = '';
	let options: Required<FindOptions> = { caseSensitive: false, wholeWord: false, regex: false };
	let compiled: RegExp | null = null;
	let matches: FindMatch[] = [];
	let activeIndex = -1;
	let error: string | null = null;
	let internal = false;
	let stale = false;
	let destroyed = false;

	const cache = new Map<BlockId, [string, FindMatch[]]>();
	let lit = new Set<BlockId>();
	let mountCount = 0;
	let mountOwned = false;
	const listeners = new Set<(state: FindState) => void>();
	const cleanups = new Set<() => void>();

	const scan = (id: BlockId, text: string): FindMatch[] => {
		if (!compiled || !text) return [];
		const hit = cache.get(id);
		if (hit?.[0] === text) return hit[1];
		const list = scanBlock(id, text, compiled);
		return (cache.set(id, [text, list]), list);
	};

	const FP = 'data-edytor-find-';
	const deco: BlockDecorator = (block) => {
		if (!isOpen || !compiled || isHiddenInToggle(d, block.id)) return null;
		const list = scan(block.id, runsText(block.runs));
		if (!list.length) return null;
		const base = Math.max(
			0,
			matches.findIndex((m) => m.block === block.id)
		);
		const act = matches[activeIndex];
		return {
			inline: list.map((m, i) => {
				const on = act?.block === m.block && act.start === m.start && act.end === m.end;
				return {
					from: m.start,
					to: m.end,
					attrs: {
						[`${FP}match`]: '',
						[`${FP}block`]: m.block,
						[`${FP}index`]: String(base + i),
						[`${FP}active`]: on ? 'true' : null,
						style: `border-radius:2px;background:rgba(${on ? '249,115,22,.45' : '250,204,21,.35'})`
					}
				};
			})
		};
	};

	const decos = () => portsOf(editor).decos as Set<BlockDecorator> | undefined;
	const snapshot = (): FindState => ({
		open: isOpen,
		query,
		options: { ...options },
		matches,
		activeIndex,
		active: matches[activeIndex] ?? null,
		error
	});
	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const syncDecos = (defer = false) => {
		const next = new Set<BlockId>(isOpen ? matches.map((m) => m.block) : []);
		for (const id of next) lit.add(id);
		const ids = [...lit];
		lit = next;
		if (ids.length)
			defer ? queueMicrotask(() => !destroyed && editor.invalidate(ids)) : editor.invalidate(ids);
	};

	const recompute = (preferAfter?: { block: BlockId; offset: number }, recompile = true) => {
		stale = false;
		if (recompile) (({ re: compiled, error } = compile(query, options)), cache.clear());
		matches = compiled ? d.order().flatMap((id) => scan(id, d.textOf(id))) : [];
		if (!matches.length) return void (activeIndex = -1);
		if (preferAfter) {
			const idx = matches.findIndex(
				(m) => comparePoint(d, { block: m.block, offset: m.start }, preferAfter) >= 0
			);
			activeIndex = idx < 0 ? 0 : idx;
		} else activeIndex = activeIndex < 0 ? 0 : Math.min(activeIndex, matches.length - 1);
	};

	const selectMatch = (m: FindMatch) =>
		editor.setSelection(
			rangeSelection({ block: m.block, offset: m.start }, { block: m.block, offset: m.end })
		);

	const offChange = editor.onChange((c) => {
		if (destroyed || internal || !query) return;
		for (const id of [...c.removed, ...c.dirty]) cache.delete(id);
		if (!isOpen) return void (stale = true);
		recompute(undefined, false);
		emit();
		syncDecos(true);
	});

	const runInternal = <T>(fn: () => T): T => {
		internal = true;
		try {
			return fn();
		} finally {
			internal = false;
		}
	};

	const reveal = (blockId: BlockId) => {
		const closed: BlockId[] = [];
		if (!editor.readonly)
			for (let cur = d.parentOf(blockId); cur; cur = d.parentOf(cur))
				if (d.block(cur)?.type === 'toggle' && !d.block(cur)!.data?.open) closed.push(cur);
		if (closed.length)
			runInternal(() =>
				editor.transact(
					(tx) => closed.forEach((id) => tx.patch(id, { data: { open: true } })),
					'find-reveal'
				)
			);
		return !!closed.length;
	};

	const ready = () => (stale && recompute(undefined, false), matches.length);

	const step = (delta: 1 | -1): FindMatch | null => {
		if (destroyed || !ready()) return null;
		const prevBlock = matches[activeIndex]?.block;
		const len = matches.length;
		activeIndex = activeIndex < 0 ? (delta > 0 ? 0 : len - 1) : (activeIndex + delta + len) % len;
		const m = matches[activeIndex]!;
		const opened = reveal(m.block);
		selectMatch(m);
		if (opened) syncDecos();
		else editor.invalidate(prevBlock && prevBlock !== m.block ? [prevBlock, m.block] : [m.block]);
		emit();
		return m;
	};

	const spliceMatch = (tx: Tx, m: FindMatch, rep: string, re: RegExp | null) => {
		const text = re ? m.text.replace(re, rep) : rep;
		tx.splice(
			m.block,
			m.start,
			m.end - m.start,
			text || undefined,
			tx.doc.marksAt({ block: m.block, offset: m.start + +(m.end > m.start) })
		);
		return text;
	};

	const applyReplace = (all: boolean, rep: string) => {
		if (destroyed || editor.readonly || !ready()) return 0;
		let after: { block: BlockId; offset: number } | undefined;
		const res = runInternal(() => {
			editor.backend.stopCapturing();
			const re = options.regex ? compile(query, options, false).re : null;
			const out = editor.transact((tx) => {
				if (!all) {
					const m = matches[activeIndex];
					if (!m) return 0;
					const off = m.start + spliceMatch(tx, m, rep, re).length;
					after = { block: m.block, offset: off };
					return (tx.select(caret(m.block, off)), 1);
				}
				for (let i = matches.length - 1; i >= 0; i--) {
					const m = matches[i]!;
					const t = spliceMatch(tx, m, rep, re);
					if (!i) tx.select(caret(m.block, m.start + t.length));
				}
				return matches.length;
			});
			editor.backend.stopCapturing();
			return out;
		});
		if (!res) return 0;
		cache.clear();
		recompute(after, false);
		syncEmit();
		return res;
	};

	const syncEmit = () => (syncDecos(), emit());
	const subscribe = (fn: (state: FindState) => void): (() => void) => (
		listeners.add(fn),
		() => listeners.delete(fn)
	);

	const controller: FindController = {
		open: () => {
			if (destroyed) return;
			const was = isOpen;
			isOpen = true;
			recompute(undefined, !compiled && !!query);
			syncDecos();
			if (!was || matches.length) emit();
		},
		close: () => {
			if (destroyed || !isOpen) return;
			const m = matches[activeIndex];
			isOpen = false;
			syncDecos();
			if (m) (reveal(m.block), selectMatch(m));
			emit();
		},
		setQuery: (q, opts) => {
			if (destroyed) return;
			query = q;
			if (opts) options = { ...options, ...opts };
			activeIndex = -1;
			recompute();
			syncEmit();
		},
		next: () => step(1),
		prev: () => step(-1),
		replace: (rep) => !!applyReplace(false, rep),
		replaceAll: (rep) => applyReplace(true, rep),
		state: snapshot,
		subscribe,
		mountHighlights: (_host, contentOf) => {
			const set = decos();
			if (!mountCount++ && set && !set.has(deco)) (set.add(deco), (mountOwned = true));
			const scroll = () => {
				const act = isOpen ? matches[activeIndex] : null;
				(
					act && (contentOf(act.block)?.querySelector(`[${FP}active]`) as HTMLElement | null)
				)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
			};
			const off = subscribe(scroll);
			if (isOpen && matches.length) (syncDecos(), scroll());
			const cleanup = () => {
				if (!cleanups.delete(cleanup)) return;
				off();
				if (!--mountCount && mountOwned) ((mountOwned = false), set?.delete(deco), syncDecos());
			};
			cleanups.add(cleanup);
			return cleanup;
		},
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offChange();
			cleanups.forEach((fn) => fn());
			decos()?.delete(deco);
			if (lit.size) editor.invalidate([...lit]);
			lit.clear();
			cache.clear();
			listeners.clear();
			const p = portsOf(editor.keymap);
			if (p.find === controller) delete p.find;
		}
	};

	portsOf(editor.keymap).find = controller;
	portsOf(controller).deco = deco;
	return controller;
};

/** Plugin registering a WeakMap-backed Find & Replace controller bound to `Mod+F` (and `Escape` when open). */
export const findPlugin = (): Plugin => (editor) => {
	const ctrl = findControllerOf(editor) ?? createFindController(editor);
	return {
		keymap: {
			'mod+f': () => (ctrl.open(), true),
			escape: () => ctrl.state().open && (ctrl.close(), true)
		},
		decorate: portsOf(ctrl).deco as BlockDecorator,
		onDestroy: () => ctrl.destroy()
	};
};
