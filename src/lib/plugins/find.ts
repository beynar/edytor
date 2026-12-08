import { isHiddenInToggle } from '../commands/text.js';
import { portsOf } from '../core/local.js';
import { caret, comparePoint, rangeSelection } from '../core/selection.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { pointToDom } from '../view/domSelection.js';
import { createOverlay } from '../view/overlay.js';
import { domEl, escapeRegex, on } from './dom.js';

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

const compilePattern = (
	query: string,
	opts: Required<FindOptions>,
	global = true
): { re: RegExp | null; error: string | null } => {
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

const scanDoc = (doc: DocView, re: RegExp): FindMatch[] => {
	const matches: FindMatch[] = [];
	for (const block of doc.order()) {
		const text = doc.textOf(block);
		if (!text) continue;
		re.lastIndex = 0;
		for (let m: RegExpExecArray | null; (m = re.exec(text)) !== null; ) {
			const len = m[0].length;
			if (!len) re.lastIndex++;
			else matches.push({ block, start: m.index, end: m.index + len, text: m[0] });
		}
	}
	return matches;
};

/** Pure search across all blocks of a document in display order. */
export const findMatches = (doc: DocView, query: string, opts: FindOptions = {}): FindMatch[] => {
	const { re } = compilePattern(query, {
		caseSensitive: !!opts.caseSensitive,
		wholeWord: !!opts.wholeWord,
		regex: !!opts.regex
	});
	return re ? scanDoc(doc, re) : [];
};

/** Retrieve the `FindController` associated with `editor` (registered by `findPlugin` or `createFindController`). */
export const findControllerOf = (editor: Editor): FindController | undefined =>
	portsOf(editor.keymap).find as FindController | undefined;

/** Headless Find & Replace controller (dual-backend compatible, optional overlay highlights). */
export const createFindController = (editor: Editor): FindController => {
	const { doc: d } = editor;
	let isOpen = false;
	let query = '';
	let options: Required<FindOptions> = { caseSensitive: false, wholeWord: false, regex: false };
	let matches: FindMatch[] = [];
	let activeIndex = -1;
	let error: string | null = null;
	let internalCommit = false;
	let stale = false;
	let destroyed = false;

	const listeners = new Set<(state: FindState) => void>();
	const highlightCleanups = new Set<() => void>();

	const snapshot = (): FindState => ({
		open: isOpen,
		query,
		options: { ...options },
		matches,
		activeIndex,
		active: activeIndex >= 0 ? (matches[activeIndex] ?? null) : null,
		error
	});
	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const recompute = (preferAfter?: { block: BlockId; offset: number }) => {
		stale = false;
		const { re, error: err } = compilePattern(query, options);
		error = err;
		matches = re ? scanDoc(d, re) : [];
		if (!matches.length) return void (activeIndex = -1);
		if (preferAfter) {
			const nextIdx = matches.findIndex(
				(m) => comparePoint(d, { block: m.block, offset: m.start }, preferAfter) >= 0
			);
			activeIndex = nextIdx < 0 ? 0 : nextIdx;
		} else activeIndex = activeIndex < 0 ? 0 : Math.min(activeIndex, matches.length - 1);
	};

	const selectMatch = (m: FindMatch) =>
		editor.setSelection(
			rangeSelection({ block: m.block, offset: m.start }, { block: m.block, offset: m.end })
		);

	const offChange = editor.onChange(() => {
		if (destroyed || internalCommit || !query) return;
		if (!isOpen) return void (stale = true);
		recompute();
		emit();
	});

	const runInternal = <T>(fn: () => T): T => {
		internalCommit = true;
		try {
			return fn();
		} finally {
			internalCommit = false;
		}
	};

	const revealToggles = (blockId: BlockId) => {
		if (editor.readonly) return;
		const closed: BlockId[] = [];
		for (let cur = d.parentOf(blockId); cur; cur = d.parentOf(cur)) {
			const b = d.block(cur);
			if (b?.type === 'toggle' && !b.data?.open) closed.push(cur);
		}
		if (closed.length)
			runInternal(() =>
				editor.transact(
					(tx) => closed.forEach((id) => tx.patch(id, { data: { open: true } })),
					'find-reveal'
				)
			);
	};

	const ready = () => (stale && recompute(), matches.length);

	const step = (delta: 1 | -1): FindMatch | null => {
		if (destroyed || !ready()) return null;
		const len = matches.length;
		activeIndex = activeIndex < 0 ? (delta > 0 ? 0 : len - 1) : (activeIndex + delta + len) % len;
		const m = matches[activeIndex]!;
		revealToggles(m.block);
		selectMatch(m);
		emit();
		return m;
	};

	const applyReplace = (
		fn: (tx: Parameters<Parameters<Editor['transact']>[0]>[0], re: RegExp | null) => number,
		after?: () => { block: BlockId; offset: number }
	) => {
		const res = runReplace((tx) =>
			fn(tx, options.regex ? compilePattern(query, options, false).re : null)
		);
		if (!res) return 0;
		recompute(after?.());
		emit();
		return res;
	};
	const spliceMatch = (
		tx: Parameters<Parameters<Editor['transact']>[0]>[0],
		m: FindMatch,
		replacement: string,
		re: RegExp | null
	) => {
		const text = re ? m.text.replace(re, replacement) : replacement;
		const marks = tx.doc.marksAt({
			block: m.block,
			offset: m.end > m.start ? m.start + 1 : m.start
		});
		tx.splice(m.block, m.start, m.end - m.start, text || undefined, marks);
		return text;
	};
	const runReplace = <T>(fn: (tx: Parameters<Parameters<Editor['transact']>[0]>[0]) => T) =>
		runInternal(() => {
			editor.backend.stopCapturing();
			const res = editor.transact(fn);
			editor.backend.stopCapturing();
			return res;
		});

	const subscribe = (fn: (state: FindState) => void): (() => void) => (
		listeners.add(fn),
		() => listeners.delete(fn)
	);

	const controller: FindController = {
		open: () => {
			if (destroyed) return;
			const wasOpen = isOpen;
			isOpen = true;
			recompute();
			if (!wasOpen || matches.length) emit();
		},
		close: () => {
			if (destroyed || !isOpen) return;
			const m = matches[activeIndex];
			isOpen = false;
			if (m) (revealToggles(m.block), selectMatch(m));
			emit();
		},
		setQuery: (q, opts) => {
			if (destroyed) return;
			query = q;
			if (opts) options = { ...options, ...opts };
			activeIndex = -1;
			recompute();
			emit();
		},
		next: () => step(1),
		prev: () => step(-1),
		replace: (replacement) => {
			const m = !destroyed && !editor.readonly && ready() ? matches[activeIndex] : undefined;
			if (!m) return false;
			let endOff = m.start;
			return !!applyReplace(
				(tx, re) => (
					(endOff = m.start + spliceMatch(tx, m, replacement, re).length),
					tx.select(caret(m.block, endOff)),
					1
				),
				() => ({ block: m.block, offset: endOff })
			);
		},
		replaceAll: (replacement) => {
			if (destroyed || editor.readonly || !ready()) return 0;
			return applyReplace((tx, re) => {
				for (let i = matches.length - 1; i >= 0; i--) {
					const m = matches[i]!;
					const text = spliceMatch(tx, m, replacement, re);
					if (!i) tx.select(caret(m.block, m.start + text.length));
				}
				return matches.length;
			});
		},
		state: snapshot,
		subscribe,
		mountHighlights: (host, contentOf) => {
			const doc = host.ownerDocument;
			const win = doc.defaultView;
			const overlay = createOverlay(host);
			const layer = overlay.layer('find');
			let unmounted = false;
			let raf = 0;

			const render = (scrollActive = false) => {
				if (unmounted) return;
				if (!isOpen || !matches.length) return layer.replaceChildren();
				const frag = doc.createDocumentFragment();
				let activeBox: HTMLElement | null = null;
				matches.forEach((m, i) => {
					if (isHiddenInToggle(d, m.block)) return;
					const s = pointToDom(contentOf, { block: m.block, offset: m.start });
					const e = pointToDom(contentOf, { block: m.block, offset: m.end });
					if (!s || !e) return;
					let rects: ReturnType<typeof overlay.rectRelative>[] = [];
					try {
						const r = doc.createRange();
						r.setStart(s.node, s.offset);
						r.setEnd(e.node, e.offset);
						rects = Array.from(r.getClientRects?.() ?? [])
							.filter((cr) => cr.width > 0 || cr.height > 0)
							.map(overlay.rectRelative);
					} catch {
						/* detached */
					}
					if (!rects.length) {
						const fb = contentOf(m.block)?.getBoundingClientRect?.();
						if (fb) rects = [overlay.rectRelative(fb)];
					}
					const active = i === activeIndex;
					for (const r of rects) {
						const box = domEl(doc, 'span', {
							'data-edytor-find-match': '',
							'data-edytor-find-block': m.block,
							'data-edytor-find-index': String(i),
							...(active ? { 'data-edytor-find-active': 'true' } : {}),
							style: `position:absolute;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border-radius:2px;pointer-events:none;background:${active ? 'rgba(249,115,22,0.45)' : 'rgba(250,204,21,0.35)'}`
						});
						if (active && !activeBox) activeBox = box;
						frag.appendChild(box);
					}
				});
				layer.replaceChildren(frag);
				if (scrollActive)
					(activeBox as HTMLElement | null)?.scrollIntoView?.({
						block: 'nearest',
						inline: 'nearest'
					});
			};

			const schedule = () => {
				if (!isOpen || !matches.length || raf) return;
				if (win?.requestAnimationFrame)
					raf = win.requestAnimationFrame(() => ((raf = 0), render()));
				else render();
			};
			const offSub = subscribe(() => render(true));
			const offScroll = on(host, 'scroll', schedule, undefined, { passive: true });
			const offResize = win ? on(win, 'resize', schedule, undefined, { passive: true }) : undefined;
			render(true);

			const cleanup = () => {
				if (unmounted) return;
				unmounted = true;
				if (raf) win?.cancelAnimationFrame?.(raf);
				raf = 0;
				highlightCleanups.delete(cleanup);
				offSub();
				offScroll();
				offResize?.();
				layer.replaceChildren();
				overlay.destroy();
			};
			highlightCleanups.add(cleanup);
			return cleanup;
		},
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offChange();
			for (const fn of [...highlightCleanups]) fn();
			highlightCleanups.clear();
			listeners.clear();
			const p = portsOf(editor.keymap);
			if (p.find === controller) delete p.find;
		}
	};

	portsOf(editor.keymap).find = controller;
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
		onDestroy: () => ctrl.destroy()
	};
};
