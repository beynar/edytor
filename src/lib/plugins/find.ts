import { isReadonly } from '../core/editor.js';
import { findAncestor, isHiddenInToggle } from '../commands/text.js';
import { portsOf } from '../core/local.js';
import { caret, comparePoint, rangeSelection, point } from '../core/selection.js';
import type { BlockDecorator, BlockId, DocView, Editor, Plugin, Tx } from '../core/types.js';
import { edAttr } from '../view/domSelection.js';
import { createEmitter, escapeRegex, stopCap } from './dom.js';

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

const FP = edAttr('find-');

const compile = (
	query: string,
	opts: FindOptions,
	global = true
): [RegExp | null, string | null] => {
	if (!query) return [null, null];
	const core = opts.regex ? query : escapeRegex(query);
	const flags = (global ? 'g' : 'y') + (opts.caseSensitive ? '' : 'i');
	const word = '[\\p{L}\\p{M}\\p{N}\\p{Pc}]';
	try {
		try {
			return [
				RegExp(opts.wholeWord ? `(?<!${word})(?:${core})(?!${word})` : core, flags + 'u'),
				null
			];
		} catch {
			// Legacy patterns may use identity escapes or unmatched literal brackets.
			return [RegExp(opts.wholeWord ? `\\b(?:${core})\\b` : core, flags), null];
		}
	} catch (err) {
		return [null, (err as SyntaxError).message];
	}
};

const unsafeText = /[\uFFFC\uD800-\uDFFF]/u;

const scanBlock = (block: BlockId, text: string, re: RegExp): FindMatch[] => {
	const out: FindMatch[] = [];
	// A zero-length match still has to advance by one complete code point.
	for (let m; (m = re.exec(text)); ) {
		if (m[0]) out.push({ block, start: m.index, end: re.lastIndex, text: m[0] });
		else re.lastIndex += text.codePointAt(m.index)! > 65535 ? 2 : 1;
	}
	return out;
};

/** Pure search across all blocks of a document in display order. */
export const findMatches = (doc: DocView, query: string, opts: FindOptions = {}): FindMatch[] => {
	const [re] = compile(query, opts);
	return re ? doc.order().flatMap((id) => scanBlock(id, doc.textOf(id), re)) : [];
};

/** Retrieve the `FindController` associated with `editor` (registered by `findPlugin` or `createFindController`). */
export const findControllerOf = (editor: Editor): FindController | undefined =>
	portsOf(editor.keymap).find as FindController | undefined;

/** Headless Find & Replace controller (dual-backend compatible, inline decoration highlights). */
export const createFindController = (editor: Editor): FindController => {
	const { doc: d } = editor,
		km = portsOf(editor.keymap);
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

	const cache = new Map<BlockId, [string, FindMatch[], number]>();
	let lit = new Set<BlockId>();

	let mountOwned = false;
	const cleanups = new Set<() => void>();

	const pt = (m: FindMatch, end?: 1) => point(m.block, end ? m.end : m.start);
	const deco: BlockDecorator = (block) => {
		const entry = isOpen && cache.get(block.id);
		if (!entry || !entry[1].length || isHiddenInToggle(d, block.id)) return null;
		const [, list, base] = entry;
		return {
			inline: list.map(({ block: b, start, end }, i) => {
				const on = base + i === activeIndex;
				return {
					from: start,
					to: end,
					attrs: {
						[`${FP}match`]: '',
						[`${FP}block`]: b,
						[`${FP}index`]: `${base + i}`,
						[`${FP}active`]: on ? 'true' : null,
						style: `border-radius:2px;background:rgba(${on ? '249,115,22,.45' : '250,204,21,.35'})`
					}
				};
			})
		};
	};

	const decos = portsOf(editor).decos as Set<BlockDecorator> | undefined;
	const snapshot = (): FindState => ({
		open: isOpen,
		query,
		options: { ...options },
		matches,
		activeIndex,
		active: matches[activeIndex] ?? null,
		error
	});
	const [emit, subscribe, clearListeners] = createEmitter(snapshot);

	const syncDecos = (defer?: 1) => {
		const next = new Set(isOpen ? matches.map((m) => m.block) : []);
		for (const id of next) lit.add(id);
		const ids = [...lit];
		lit = next;
		if (ids.length)
			defer ? queueMicrotask(() => !destroyed && editor.invalidate(ids)) : editor.invalidate(ids);
	};

	const recompute = (
		preferAfter?: { block: BlockId; offset: number },
		recompile?: boolean | number
	) => {
		stale = false;
		if (recompile) [compiled, error] = compile(query, options);
		matches = [];
		if (compiled)
			for (const id of d.order()) {
				let entry = cache.get(id);
				if (recompile || !entry) {
					const text = entry?.[0] ?? d.textOf(id);
					cache.set(id, (entry = [text, scanBlock(id, text, compiled), 0]));
				}
				entry[2] = matches.length;
				for (const hit of entry[1]) matches.push(hit);
			}
		else cache.clear();
		if (!matches.length) return void (activeIndex = -1);
		const idx = preferAfter
			? matches.findIndex((m) => comparePoint(d, pt(m), preferAfter) >= 0)
			: activeIndex;
		activeIndex = idx < 0 ? 0 : Math.min(idx, matches.length - 1);
	};

	const selectMatch = (m: FindMatch) => editor.setSelection(rangeSelection(pt(m), pt(m, 1)));

	const offChange = editor.onChange((c) => {
		if (!compiled) return;
		for (const id of [...c.removed, ...c.dirty]) cache.delete(id);
		if (internal || !isOpen) return void (stale = true);
		recompute();
		emit();
		syncDecos(1);
	});

	const txInternal = <T>(fn: (tx: Tx) => T, origin?: string): T | undefined => {
		internal = true;
		try {
			return editor.transact(fn, origin);
		} finally {
			internal = false;
		}
	};

	const reveal = (blockId: BlockId) => {
		const closed: BlockId[] = [];
		if (!isReadonly(editor))
			findAncestor(
				d,
				blockId,
				(cur, b) => (b?.type === 'toggle' && !b.data?.open && closed.push(cur), false)
			);
		if (!closed.length) return false;
		txInternal(
			(tx) => closed.forEach((id) => tx.patch(id, { data: { open: true } })),
			'find-reveal'
		);
		// A hook can change text or remove the match while opening its parent.
		ready();
		return true;
	};

	const ready = () => (stale && recompute(), matches.length),
		syncEmit = () => (syncDecos(), emit());

	const step = (delta: 1 | -1): FindMatch | null => {
		if (destroyed || !ready()) return null;
		const prevBlock = matches[activeIndex]?.block,
			len = matches.length;
		activeIndex = (activeIndex + delta + len) % len;
		const opened = reveal(matches[activeIndex]!.block),
			m = matches[activeIndex];
		if (!m) return (syncEmit(), null);
		selectMatch(m);
		opened
			? syncDecos()
			: editor.invalidate(prevBlock && prevBlock !== m.block ? [prevBlock, m.block] : [m.block]);
		return (emit(), m);
	};

	const applyReplace = (all: boolean, rep: string) => {
		if (destroyed || isReadonly(editor) || !ready()) return 0;
		const targets = all ? matches : [matches[activeIndex]!];
		let after: { block: BlockId; offset: number } | undefined;
		stopCap(editor);
		const re = options.regex && rep.includes('$') ? compile(query, options, false)[0] : null,
			context = /\(\?<?[!=]|\\[bB]|[$^]/.test(query) || /\$['`]/.test(rep),
			res = txInternal((tx) => {
				let count = 0;
				for (let i = targets.length; i--; ) {
					const m = targets[i]!;
					// A text substitution cannot reconstruct an inline object from its placeholder.
					if ((re && rep === '$&') || unsafeText.test(m.text)) continue;
					let text = rep;
					if (re) {
						// Only assertions and prefix/suffix replacements need the original block.
						const source = context ? cache.get(m.block)![0] : m.text;
						const at = (re.lastIndex = context ? m.start : 0);
						text = source.replace(re, rep);
						if (context) text = text.slice(at, text.length - source.length + m.end);
					}
					if (text === m.text || unsafeText.test(text)) continue;
					count++;
					tx.splice(
						m.block,
						m.start,
						m.end - m.start,
						text || undefined,
						d.marksAt(point(m.block, m.start + 1))
					);
					if (!i) {
						const off = m.start + text.length;
						if (!all) after = point(m.block, off);
						tx.select(caret(m.block, off));
					}
				}
				return count;
			});
		stopCap(editor);
		if (res) {
			recompute(after);
			syncEmit();
		} else if (!all) step(1);
		return res ?? 0;
	};

	const controller: FindController = {
		open: () => {
			if (destroyed) return;
			if (!isOpen || matches.length) {
				isOpen = true;
				recompute();
				syncEmit();
			}
		},
		close: () => {
			if (destroyed || !isOpen) return;
			const m = matches[activeIndex];
			isOpen = false;
			syncDecos();
			if (m) {
				reveal(m.block);
				if (matches[activeIndex]) selectMatch(matches[activeIndex]!);
			}
			emit();
		},
		setQuery: (q, opts) => {
			if (destroyed) return;
			query = q;
			if (opts) options = { ...options, ...opts };
			activeIndex = -1;
			recompute(undefined, 1);
			syncEmit();
		},
		next: () => step(1),
		prev: () => step(-1),
		replace: (rep) => !!applyReplace(false, rep),
		replaceAll: (rep) => applyReplace(true, rep),
		state: snapshot,
		subscribe,
		mountHighlights: (_host, contentOf) => {
			if (!cleanups.size && decos && !decos.has(deco)) (decos.add(deco), (mountOwned = true));
			const scroll = () => {
				const act = isOpen && matches[activeIndex];
				act &&
					contentOf(act.block)
						?.querySelector(`[${FP}active]`)
						?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
			};
			const off = subscribe(scroll);
			if (isOpen && matches.length) (syncDecos(), scroll());
			const cleanup = () => {
				if (!cleanups.delete(cleanup)) return;
				off();
				if (!cleanups.size && mountOwned) ((mountOwned = false), decos?.delete(deco), syncDecos());
			};
			return (cleanups.add(cleanup), cleanup);
		},
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offChange();
			cleanups.forEach((fn) => fn());
			decos?.delete(deco);
			isOpen = false;
			syncDecos();
			cache.clear();
			clearListeners();
			if (km.find === controller) delete km.find;
		}
	};

	km.find = controller;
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
		onDestroy: ctrl.destroy
	};
};
