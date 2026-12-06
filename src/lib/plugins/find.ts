import { caret, rangeSelection } from '../core/selection.js';
import type { BlockId, DocView, Editor, Plugin } from '../core/types.js';
import { pointToDom } from '../view/domSelection.js';
import { createOverlay } from '../view/overlay.js';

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

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const compilePattern = (
	query: string,
	opts: Required<FindOptions>,
	global = true
): { re: RegExp | null; error: string | null } => {
	if (!query) return { re: null, error: null };
	const core = opts.regex ? query : escapeRegex(query);
	const pattern = opts.wholeWord ? `\\b(?:${core})\\b` : core;
	const flags = `${global ? 'g' : ''}${opts.caseSensitive ? '' : 'i'}`;
	try {
		return { re: new RegExp(pattern, flags), error: null };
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
		let m: RegExpExecArray | null;
		while ((m = re.exec(text)) !== null) {
			const len = m[0].length;
			if (len === 0) {
				re.lastIndex++;
				continue;
			}
			matches.push({ block, start: m.index, end: m.index + len, text: m[0] });
		}
	}
	return matches;
};

/** Pure search across all blocks of a document in display order. */
export const findMatches = (doc: DocView, query: string, opts: FindOptions = {}): FindMatch[] => {
	const normalized: Required<FindOptions> = {
		caseSensitive: opts.caseSensitive ?? false,
		wholeWord: opts.wholeWord ?? false,
		regex: opts.regex ?? false
	};
	const { re } = compilePattern(query, normalized, true);
	return re ? scanDoc(doc, re) : [];
};

const controllers = new WeakMap<Editor['keymap'], FindController>();

/** Retrieve the `FindController` associated with `editor` (registered by `findPlugin` or `createFindController`). */
export const findControllerOf = (editor: Editor): FindController | undefined =>
	controllers.get(editor.keymap);

/** Headless Find & Replace controller (dual-backend compatible, optional overlay highlights). */
export const createFindController = (editor: Editor): FindController => {
	let isOpen = false;
	let query = '';
	let options: Required<FindOptions> = {
		caseSensitive: false,
		wholeWord: false,
		regex: false
	};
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
		const compiled = compilePattern(query, options, true);
		error = compiled.error;
		matches = compiled.re ? scanDoc(editor.doc, compiled.re) : [];
		if (!matches.length) {
			activeIndex = -1;
			return;
		}
		if (preferAfter) {
			const targetOrder = editor.doc.indexOf(preferAfter.block);
			const nextIdx = matches.findIndex((m) => {
				const ord = editor.doc.indexOf(m.block);
				return ord > targetOrder || (ord === targetOrder && m.start >= preferAfter.offset);
			});
			activeIndex = nextIdx >= 0 ? nextIdx : 0;
		} else if (activeIndex < 0) {
			activeIndex = 0;
		} else if (activeIndex >= matches.length) {
			activeIndex = matches.length - 1;
		}
	};

	const selectMatch = (m: FindMatch) => {
		editor.setSelection(
			rangeSelection({ block: m.block, offset: m.start }, { block: m.block, offset: m.end })
		);
	};

	const formatReplacement = (matchedText: string, replacement: string): string => {
		if (!options.regex) return replacement;
		const { re } = compilePattern(query, options, false);
		return re ? matchedText.replace(re, replacement) : replacement;
	};

	const offChange = editor.onChange(() => {
		if (destroyed || internalCommit || !query) return;
		if (!isOpen) {
			stale = true;
			return;
		}
		recompute();
		emit();
	});

	const open = () => {
		if (destroyed) return;
		const wasOpen = isOpen;
		isOpen = true;
		recompute();
		if (!wasOpen || matches.length) emit();
	};

	const isHiddenInCollapsedToggle = (blockId: BlockId): boolean => {
		let cur = editor.doc.parentOf(blockId);
		while (cur !== null) {
			const b = editor.doc.block(cur);
			if (b?.type === 'toggle' && !b.data?.open) return true;
			cur = editor.doc.parentOf(cur);
		}
		return false;
	};

	const revealCollapsedToggles = (blockId: BlockId) => {
		const closed: BlockId[] = [];
		let cur = editor.doc.parentOf(blockId);
		while (cur !== null) {
			const b = editor.doc.block(cur);
			if (b?.type === 'toggle' && !b.data?.open) closed.push(cur);
			cur = editor.doc.parentOf(cur);
		}
		if (!closed.length || editor.readonly) return;
		internalCommit = true;
		try {
			editor.transact((tx) => {
				for (const id of closed) tx.patch(id, { data: { open: true } });
			}, 'find-reveal');
		} finally {
			internalCommit = false;
		}
	};

	const close = () => {
		if (destroyed || !isOpen) return;
		const activeMatch = activeIndex >= 0 ? matches[activeIndex] : undefined;
		isOpen = false;
		if (activeMatch) {
			revealCollapsedToggles(activeMatch.block);
			selectMatch(activeMatch);
		}
		emit();
	};

	const setQuery = (q: string, opts?: FindOptions) => {
		if (destroyed) return;
		query = q;
		if (opts) {
			options = {
				caseSensitive: opts.caseSensitive ?? options.caseSensitive,
				wholeWord: opts.wholeWord ?? options.wholeWord,
				regex: opts.regex ?? options.regex
			};
		}
		activeIndex = -1;
		recompute();
		emit();
	};

	const ready = () => {
		if (stale) recompute();
		return matches.length;
	};

	const step = (delta: 1 | -1): FindMatch | null => {
		if (destroyed || !ready()) return null;
		const len = matches.length;
		activeIndex =
			activeIndex < 0 ? (delta > 0 ? 0 : len - 1) : (((activeIndex + delta) % len) + len) % len;
		const m = matches[activeIndex]!;
		revealCollapsedToggles(m.block);
		selectMatch(m);
		emit();
		return m;
	};

	const replace = (replacement: string): boolean => {
		if (destroyed || editor.readonly || !ready() || activeIndex < 0) return false;
		const m = matches[activeIndex];
		if (!m) return false;
		const text = formatReplacement(m.text, replacement);
		const marks = editor.doc.marksAt({
			block: m.block,
			offset: m.end > m.start ? m.start + 1 : m.start
		});
		internalCommit = true;
		let ok: boolean;
		try {
			editor.backend.stopCapturing();
			ok = !!editor.transact((tx) => {
				tx.splice(m.block, m.start, m.end - m.start, text || undefined, marks);
				tx.select(caret(m.block, m.start + text.length));
				return true;
			});
			editor.backend.stopCapturing();
		} finally {
			internalCommit = false;
		}
		if (!ok) return false;
		recompute({ block: m.block, offset: m.start + text.length });
		emit();
		return true;
	};

	const replaceAll = (replacement: string): number => {
		if (destroyed || editor.readonly || !ready()) return 0;
		const snapshotMatches = [...matches];
		const byBlock = new Map<BlockId, FindMatch[]>();
		for (const m of snapshotMatches) {
			let list = byBlock.get(m.block);
			if (!list) {
				list = [];
				byBlock.set(m.block, list);
			}
			list.push(m);
		}
		let count = 0;
		internalCommit = true;
		let committed: number | undefined;
		try {
			editor.backend.stopCapturing();
			committed = editor.transact((tx) => {
				let landing: { block: BlockId; offset: number } | null = null;
				for (const [block, list] of byBlock) {
					// Apply splices from highest offset to lowest so earlier offsets stay valid
					for (let i = list.length - 1; i >= 0; i--) {
						const m = list[i]!;
						const text = formatReplacement(m.text, replacement);
						const marks = tx.doc.marksAt({
							block,
							offset: m.end > m.start ? m.start + 1 : m.start
						});
						tx.splice(block, m.start, m.end - m.start, text || undefined, marks);
						count++;
						if (i === 0 && !landing) landing = { block, offset: m.start + text.length };
					}
				}
				if (landing) tx.select(caret(landing.block, landing.offset));
				return count;
			});
			editor.backend.stopCapturing();
		} finally {
			internalCommit = false;
		}
		if (!committed) return 0;
		recompute();
		emit();
		return committed;
	};

	const mountHighlights = (
		host: HTMLElement,
		contentOf: (id: BlockId) => HTMLElement | undefined
	): (() => void) => {
		const doc = host.ownerDocument;
		const win = doc.defaultView;
		const overlay = createOverlay(host);
		const layer = overlay.layer('find');
		let unmounted = false;

		const render = (scrollActive = false) => {
			if (unmounted) return;
			if (!isOpen || !matches.length) {
				layer.replaceChildren();
				return;
			}
			const frag = doc.createDocumentFragment();
			for (let i = 0; i < matches.length; i++) {
				const m = matches[i]!;
				if (isHiddenInCollapsedToggle(m.block)) continue;
				const isActive = i === activeIndex;
				const domStart = pointToDom(contentOf, { block: m.block, offset: m.start });
				const domEnd = pointToDom(contentOf, { block: m.block, offset: m.end });
				if (!domStart || !domEnd) continue;

				const rects: { top: number; left: number; width: number; height: number }[] = [];
				try {
					const range = doc.createRange();
					range.setStart(domStart.node, domStart.offset);
					range.setEnd(domEnd.node, domEnd.offset);
					const clientRects = range.getClientRects?.();
					if (clientRects) {
						for (let rIdx = 0; rIdx < clientRects.length; rIdx++) {
							const r = clientRects[rIdx]!;
							if (r.width > 0 || r.height > 0) rects.push(overlay.rectRelative(r));
						}
					}
				} catch {
					// Transient detached DOM node
				}
				if (!rects.length) {
					const fallback = contentOf(m.block)?.getBoundingClientRect?.();
					if (fallback) rects.push(overlay.rectRelative(fallback));
				}

				for (const r of rects) {
					const box = doc.createElement('span');
					box.setAttribute('data-edytor-find-match', '');
					box.setAttribute('data-edytor-find-block', m.block);
					box.setAttribute('data-edytor-find-index', String(i));
					if (isActive) box.setAttribute('data-edytor-find-active', 'true');
					box.style.cssText =
						`position:absolute;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;` +
						`border-radius:2px;pointer-events:none;background:${isActive ? 'rgba(249,115,22,0.45)' : 'rgba(250,204,21,0.35)'};`;
					frag.appendChild(box);
				}
			}
			layer.replaceChildren(frag);
			if (scrollActive) {
				const activeEl = layer.querySelector(
					'[data-edytor-find-active="true"]'
				) as HTMLElement | null;
				activeEl?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
			}
		};

		let raf = 0;
		const scheduleRender = () => {
			if (!isOpen || !matches.length || raf) return;
			if (win?.requestAnimationFrame) {
				raf = win.requestAnimationFrame(() => {
					raf = 0;
					render(false);
				});
			} else render(false);
		};
		const offSub = subscribe(() => render(true));
		const offEdChange = editor.onChange(() => {
			if (isOpen && matches.length && !query) scheduleRender();
		});
		host.addEventListener('scroll', scheduleRender, { passive: true });
		win?.addEventListener('resize', scheduleRender, { passive: true });
		render(true);

		const cleanup = () => {
			if (unmounted) return;
			unmounted = true;
			if (raf) win?.cancelAnimationFrame?.(raf);
			raf = 0;
			highlightCleanups.delete(cleanup);
			offSub();
			offEdChange();
			host.removeEventListener('scroll', scheduleRender);
			win?.removeEventListener('resize', scheduleRender);
			layer.replaceChildren();
			overlay.destroy();
		};
		highlightCleanups.add(cleanup);
		return cleanup;
	};

	const subscribe = (fn: (state: FindState) => void): (() => void) => {
		listeners.add(fn);
		return () => listeners.delete(fn);
	};

	const destroy = () => {
		if (destroyed) return;
		destroyed = true;
		offChange();
		for (const fn of [...highlightCleanups]) fn();
		highlightCleanups.clear();
		listeners.clear();
		if (controllers.get(editor.keymap) === controller) controllers.delete(editor.keymap);
	};

	const controller: FindController = {
		open,
		close,
		setQuery,
		next: () => step(1),
		prev: () => step(-1),
		replace,
		replaceAll,
		state: snapshot,
		subscribe,
		mountHighlights,
		destroy
	};

	controllers.set(editor.keymap, controller);
	return controller;
};

/** Plugin registering a WeakMap-backed Find & Replace controller bound to `Mod+F` (and `Escape` when open). */
export const findPlugin = (): Plugin => (editor) => {
	const ctrl = findControllerOf(editor) ?? createFindController(editor);
	return {
		keymap: {
			'mod+f': () => {
				ctrl.open();
				return true;
			},
			escape: () => {
				if (!ctrl.state().open) return false;
				ctrl.close();
				return true;
			}
		},
		onDestroy: () => ctrl.destroy()
	};
};
