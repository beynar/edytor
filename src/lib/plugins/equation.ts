import { insertAtom } from '../commands/text.js';
import { isCollapsed, orderedRange } from '../core/selection.js';
import type {
	AtomDef,
	AtomRun,
	BlockDef,
	BlockId,
	BlockRecord,
	Editor,
	Plugin
} from '../core/types.js';
import { equationEnglish } from '../labels.js';
import { dispatchHost, domEl, insertVoidAfterSelection } from './dom.js';

export const KATEX_VERSION = '0.18.7';
export const KATEX_CDN = `https://cdn.jsdelivr.net/npm/katex@${KATEX_VERSION}/dist/`;

export type KatexRenderOptions = {
	displayMode?: boolean;
	throwOnError?: boolean;
	trust?: boolean;
	strict?: boolean;
	macros?: Record<string, string>;
};

export type KatexRenderer = {
	renderToString: (tex: string, opts?: KatexRenderOptions) => string;
};

export type KatexLoader = () => Promise<KatexRenderer | { default: KatexRenderer }>;

export type EquationPluginOptions = {
	/**
	 * KaTeX source:
	 * - omitted: lazily loads pinned `KATEX_CDN` (`katex.mjs` + `katex.min.css`) in real browsers
	 * - `string`: custom `https://` or same-origin `/...` base URL holding `katex.mjs` + `katex.min.css`
	 * - `KatexLoader`: lazy module loader (e.g. `() => import('katex')`; app imports `katex.min.css`)
	 * - `KatexRenderer`: direct KaTeX renderer (`katex.renderToString`)
	 * - `false`: source-only mode (never loads KaTeX)
	 */
	katex?: KatexRenderer | KatexLoader | string | false;
	/** Optional TeX macros passed to KaTeX (e.g. `{ '\\RR': '\\mathbb{R}' }`). */
	macros?: Record<string, string>;
};

const KATEX_STYLE_ATTR = 'data-edytor-katex';
const SAFE_BASE_RE = /^(?:https:\/\/|\/(?!\/))/i;
const cdnCache = new Map<string, KatexRenderer | Promise<KatexRenderer | null>>();

const extractKatex = (mod: unknown): KatexRenderer | null => {
	const obj = mod as
		| (Partial<KatexRenderer> & { default?: Partial<KatexRenderer> })
		| null
		| undefined;
	const k = typeof obj?.renderToString === 'function' ? obj : obj?.default;
	return typeof k?.renderToString === 'function' ? (k as KatexRenderer) : null;
};

const safeKatexBaseUrl = (raw: string): string | null => {
	const s = raw.trim();
	return s && SAFE_BASE_RE.test(s) ? (s.endsWith('/') ? s : `${s}/`) : null;
};

const loadMod = (p: Promise<unknown>) => p.then(extractKatex, () => null);

type KatexState = {
	k: KatexRenderer | null;
	p: Promise<KatexRenderer | null> | null;
};

const resolveKatex = (
	doc: Document,
	opt: EquationPluginOptions['katex'],
	state: KatexState
): KatexRenderer | Promise<KatexRenderer | null> | null => {
	if (state.k || opt === false) return state.k;
	if (typeof opt === 'function') {
		if (!state.p) {
			try {
				state.p = loadMod(Promise.resolve(opt())).then((k) => {
					if (k) state.k = k;
					else state.p = null;
					return k;
				});
			} catch {
				return null;
			}
		}
		return state.p;
	}
	if (
		typeof window === 'undefined' ||
		typeof document === 'undefined' ||
		/jsdom/i.test(navigator.userAgent ?? '')
	)
		return null;
	if (opt === undefined) {
		const g = extractKatex((globalThis as { katex?: unknown }).katex);
		if (g) return (state.k = g);
	}
	const root =
		typeof opt === 'string' ? safeKatexBaseUrl(opt) : opt === undefined ? KATEX_CDN : null;
	if (!root) return null;
	const head = doc.head;
	const href = `${root}katex.min.css`;
	if (
		head &&
		![...head.querySelectorAll(`link[${KATEX_STYLE_ATTR}]`)].some(
			(l) => l.getAttribute('href') === href
		)
	) {
		const link = Object.assign(doc.createElement('link'), { rel: 'stylesheet', href });
		link.setAttribute(KATEX_STYLE_ATTR, '');
		head.appendChild(link);
	}
	let hit = cdnCache.get(root);
	if (!hit) {
		hit = loadMod(import(/* @vite-ignore */ `${root}katex.mjs`)).then((k) => {
			if (k) cdnCache.set(root, k);
			else cdnCache.delete(root);
			return k;
		});
		cdnCache.set(root, hit);
	}
	return 'renderToString' in hit ? (state.k = hit) : hit;
};

const texOf = (d?: Record<string, unknown>): string =>
	typeof d?.tex === 'string' ? d.tex : typeof d?.expression === 'string' ? d.expression : '';

const applyKatex = (
	el: HTMLElement,
	tex: string,
	displayMode: boolean,
	katex: KatexRenderer,
	macros?: Record<string, string>
): boolean => {
	try {
		el.innerHTML = katex.renderToString(tex, {
			displayMode,
			throwOnError: false,
			trust: false,
			strict: false,
			macros
		});
		return true;
	} catch {
		return false;
	}
};

const renderTexInto = (
	el: HTMLElement,
	tex: string,
	displayMode: boolean,
	opt: EquationPluginOptions['katex'],
	state: KatexState,
	macros?: Record<string, string>
): void => {
	const doc = el.ownerDocument;
	if (!tex.trim()) {
		const ph = domEl(doc, 'span', { 'data-edytor-equation-placeholder': '' });
		if (displayMode) {
			ph.append(
				domEl(doc, 'span', { 'data-edytor-equation-icon': '' }, '√x'),
				domEl(doc, 'span', undefined, equationEnglish.blockPlaceholder)
			);
		} else {
			ph.textContent = equationEnglish.inlinePlaceholder;
		}
		el.replaceChildren(ph);
		return;
	}
	const hit = resolveKatex(doc, opt, state);
	if (hit && 'renderToString' in hit && applyKatex(el, tex, displayMode, hit, macros)) return;
	el.replaceChildren(
		domEl(doc, 'code', { class: 'v9-tex', 'data-edytor-equation-source': '' }, tex)
	);

	if (hit && 'then' in hit) {
		void hit.then((loaded) => {
			if (!loaded || !el.isConnected || el.getAttribute('data-tex') !== tex) return;
			applyKatex(el, tex, displayMode, loaded, macros);
		});
	}
};

/** Insert an `equation` void block after the current selection. */
export const insertEquation = (editor: Editor, tex = ''): BlockId | undefined =>
	insertVoidAfterSelection(editor, { type: 'equation', data: { tex } });

/** Insert an inline `equation` atom (`\uFFFC`) at the current selection. */
export const insertInlineEquation = (editor: Editor, tex: string): boolean =>
	insertAtom(editor, { type: 'equation', data: { tex } });

/** Update the `tex` source on an `equation` block. */
export const setEquationTex = (editor: Editor, blockId: BlockId, tex: string): boolean =>
	!!editor.transact((tx) => {
		if (tx.doc.block(blockId)?.type !== 'equation') return false;
		tx.patch(blockId, { data: { tex } });
		return true;
	});

/** Equation plugin: registers `equation` void block and `equation` / `inlineEquation` inline atoms with KaTeX rendering. */
export const equationPlugin =
	(opts: EquationPluginOptions = {}): Plugin =>
	() => {
		const state: KatexState = {
			k: opts.katex && typeof opts.katex === 'object' ? extractKatex(opts.katex) : null,
			p: null
		};
		const blockDef: BlockDef = {
			tag: 'div',
			class: 'v9-equation',
			role: { void: true },
			attrs: (b) => ({
				'data-edytor-equation': '',
				'data-tex': texOf(b.data)
			}),
			mount: (host, { block, contentSlot }) => {
				host.contentEditable = 'false';
				contentSlot.setAttribute('data-edytor-equation', '');
				const sync = (b: BlockRecord) => {
					const tex = texOf(b.data);
					contentSlot.setAttribute('data-tex', tex);
					renderTexInto(contentSlot, tex, true, opts.katex, state, opts.macros);
				};
				sync(block);
				host.appendChild(contentSlot);
				return { update: sync };
			}
		};

		const atomDef: AtomDef = {
			tag: 'span',
			class: 'v9-inline-equation',
			mount: (host, { atom }) => {
				host.setAttribute('data-edytor-inline-equation', '');
				const sync = (a: AtomRun) => {
					const tex = texOf(a.data);
					host.setAttribute('data-tex', tex);
					renderTexInto(host, tex, false, opts.katex, state, opts.macros);
				};
				sync(atom);
				return { update: sync };
			}
		};

		return {
			blocks: { equation: blockDef },
			atoms: { equation: atomDef, inlineEquation: atomDef },
			keymap: {
				enter: (ed, ev) => {
					const sel = ed.selection;
					const id = sel?.kind === 'blocks' && sel.ids.length === 1 ? sel.ids[0] : undefined;
					return (
						!!id &&
						ed.doc.block(id)?.type === 'equation' &&
						dispatchHost(ev, 'edytor:open-equation', { blockId: id }, true)
					);
				},
				'mod+shift+e': (ed, ev) => {
					if (ed.readonly || !ed.selection) return false;
					if (ed.selection.kind === 'blocks') {
						const id = ed.selection.ids[0];
						return (
							!!id &&
							ed.doc.block(id)?.type === 'equation' &&
							dispatchHost(ev, 'edytor:open-equation', { blockId: id }, true)
						);
					}
					const r = orderedRange(ed.doc, ed.selection);
					if (!r || ed.roleOf(ed.doc.block(r.start.block)?.type ?? '')?.island) return false;
					const tex =
						!isCollapsed(ed.selection) && r.start.block === r.end.block
							? ed.doc
									.textOf(r.start.block)
									.slice(r.start.offset, r.end.offset)
									.replace(/\uFFFC/g, '')
							: '';
					ed.backend.stopCapturing();
					if (!insertInlineEquation(ed, tex)) return false;
					const next = ed.selection;
					if (next?.kind === 'range') {
						let off = 0;
						for (const run of ed.doc.block(next.focus.block)?.runs ?? []) {
							if ('atom' in run && off === next.focus.offset - 1) {
								dispatchHost(ev, 'edytor:open-equation', {
									blockId: next.focus.block,
									atomId: run.id
								});
								break;
							}
							off += 'atom' in run ? 1 : run.text.length;
						}
					}
					return true;
				}
			}
		};
	};
