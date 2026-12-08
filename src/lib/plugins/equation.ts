import { insertAtom } from '../commands/text.js';
import { nextId } from '../core/local.js';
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
import { EQ_BLOCK_PH, EQ_INLINE_PH } from '../labels.js';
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

const loadMod = (p: Promise<unknown>) => p.then(extractKatex, () => null);
const texOf = (d?: Record<string, unknown>): string =>
	typeof d?.tex === 'string' ? d.tex : typeof d?.expression === 'string' ? d.expression : '';

/** Insert an `equation` void block after the current selection. */
export const insertEquation = (editor: Editor, tex = ''): BlockId | undefined =>
	insertVoidAfterSelection(editor, { type: 'equation', data: { tex } });

/** Insert an inline `equation` atom (`\uFFFC`) at the current selection. */
export const insertInlineEquation = (editor: Editor, tex: string): boolean =>
	insertAtom(editor, { type: 'equation', data: { tex } });

/** Update the `tex` source on an `equation` block. */
export const setEquationTex = (editor: Editor, blockId: BlockId, tex: string): boolean =>
	!!editor.transact(
		(tx) =>
			tx.doc.block(blockId)?.type === 'equation' && (tx.patch(blockId, { data: { tex } }), true)
	);

const openEqBlock = (ed: Editor, ev: KeyboardEvent | undefined, id: BlockId | undefined): boolean =>
	!!id &&
	ed.doc.block(id)?.type === 'equation' &&
	dispatchHost(ev, 'edytor:open-equation', { blockId: id }, true);

/** Equation plugin: registers `equation` void block and `equation` / `inlineEquation` inline atoms with KaTeX rendering. */
export const equationPlugin =
	(opts: EquationPluginOptions = {}): Plugin =>
	() => {
		const { katex: opt, macros } = opts;
		let k: KatexRenderer | null = opt && typeof opt === 'object' ? extractKatex(opt) : null;
		let pending: Promise<KatexRenderer | null> | null = null;

		const resolveKatex = (doc: Document): KatexRenderer | Promise<KatexRenderer | null> | null => {
			if (k || opt === false) return k;
			if (typeof opt === 'function') {
				if (!pending) {
					try {
						pending = loadMod(Promise.resolve(opt())).then((r) =>
							r ? (k = r) : ((pending = null), r)
						);
					} catch {
						return null;
					}
				}
				return pending;
			}
			if (
				typeof window === 'undefined' ||
				typeof document === 'undefined' ||
				/jsdom/i.test(navigator.userAgent ?? '')
			)
				return null;
			if (opt === undefined) {
				const g = extractKatex((globalThis as { katex?: unknown }).katex);
				if (g) return (k = g);
			}
			const raw = typeof opt === 'string' ? opt.trim() : opt === undefined ? KATEX_CDN : '';
			const root = raw && SAFE_BASE_RE.test(raw) ? (raw.endsWith('/') ? raw : `${raw}/`) : null;
			if (!root) return null;
			const href = `${root}katex.min.css`;
			if (
				doc.head &&
				!doc.head.querySelector(`link[${KATEX_STYLE_ATTR}][href="${href.replace(/"/g, '\\"')}"]`)
			)
				doc.head.appendChild(
					domEl(doc, 'link', { rel: 'stylesheet', href, [KATEX_STYLE_ATTR]: '' })
				);
			let hit = cdnCache.get(root);
			if (!hit) {
				hit = loadMod(import(/* @vite-ignore */ `${root}katex.mjs`)).then((r) => {
					if (r) cdnCache.set(root, r);
					else cdnCache.delete(root);
					return r;
				});
				cdnCache.set(root, hit);
			}
			return 'renderToString' in hit ? (k = hit) : hit;
		};

		const applyKatex = (
			el: HTMLElement,
			tex: string,
			displayMode: boolean,
			renderer: KatexRenderer
		) => {
			try {
				el.innerHTML = renderer.renderToString(tex, {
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

		const syncTex = (
			el: HTMLElement,
			data: Record<string, unknown> | undefined,
			displayMode: boolean
		) => {
			const tex = texOf(data);
			el.setAttribute('data-tex', tex);
			const doc = el.ownerDocument;
			if (!tex.trim()) {
				const ph = domEl(doc, 'span', { 'data-edytor-equation-placeholder': '' });
				if (displayMode)
					ph.append(
						domEl(doc, 'span', { 'data-edytor-equation-icon': '' }, '√x'),
						domEl(doc, 'span', undefined, EQ_BLOCK_PH)
					);
				else ph.textContent = EQ_INLINE_PH;
				return el.replaceChildren(ph);
			}
			const hit = resolveKatex(doc);
			if (hit && 'renderToString' in hit && applyKatex(el, tex, displayMode, hit)) return;
			el.replaceChildren(
				domEl(doc, 'code', { class: 'v9-tex', 'data-edytor-equation-source': '' }, tex)
			);
			if (hit && 'then' in hit)
				void hit.then(
					(loaded) =>
						loaded &&
						el.isConnected &&
						el.getAttribute('data-tex') === tex &&
						applyKatex(el, tex, displayMode, loaded)
				);
		};
		const mountEq = <T extends { data?: Record<string, unknown> }>(
			el: HTMLElement,
			attrName: string,
			init: T,
			displayMode: boolean
		) => {
			el.setAttribute(attrName, '');
			const update = (x: T) => syncTex(el, x.data, displayMode);
			update(init);
			return { update };
		};
		const blockDef: BlockDef = {
			tag: 'div',
			class: 'v9-equation',
			role: { void: true },
			attrs: (b) => ({ 'data-edytor-equation': '', 'data-tex': texOf(b.data) }),
			mount: (host, { block, contentSlot }) => (
				host.appendChild(contentSlot),
				mountEq<BlockRecord>(contentSlot, 'data-edytor-equation', block, true)
			)
		};
		const atomDef: AtomDef = {
			tag: 'span',
			class: 'v9-inline-equation',
			mount: (host, { atom }) => mountEq<AtomRun>(host, 'data-edytor-inline-equation', atom, false)
		};

		return {
			blocks: { equation: blockDef },
			atoms: { equation: atomDef, inlineEquation: atomDef },
			keymap: {
				enter: (ed, ev) =>
					ed.selection?.kind === 'blocks' &&
					ed.selection.ids.length === 1 &&
					openEqBlock(ed, ev, ed.selection.ids[0]),
				'mod+shift+e': (ed, ev) => {
					const sel = ed.selection;
					if (ed.readonly || !sel) return false;
					if (sel.kind === 'blocks') return openEqBlock(ed, ev, sel.ids[0]);
					const r = orderedRange(ed.doc, sel);
					if (!r || ed.roleOf(ed.doc.block(r.start.block)?.type ?? '')?.island) return false;
					const tex =
						!isCollapsed(sel) && r.start.block === r.end.block
							? ed.doc
									.textOf(r.start.block)
									.slice(r.start.offset, r.end.offset)
									.replace(/\uFFFC/g, '')
							: '';
					ed.backend.stopCapturing();
					const atomId = nextId('a');
					if (!insertAtom(ed, { id: atomId, type: 'equation', data: { tex } })) return false;
					const next = ed.selection;
					if (next?.kind === 'range')
						dispatchHost(ev, 'edytor:open-equation', { blockId: next.focus.block, atomId });
					return true;
				}
			}
		};
	};
