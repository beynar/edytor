import { insertAtom, roleOfBlock } from '../commands/text.js';
import { nextId, str } from '../core/local.js';
import { isBlocks, isRange, orderedRange } from '../core/selection.js';
import type { AtomDef, AtomRun, BlockId, BlockRecord, Editor, Plugin } from '../core/types.js';
import { EQ_BLOCK_PH, EQ_INLINE_PH } from '../labels.js';
import { uaMatches } from '../utils/dom.js';
import { edAttr, ga } from '../view/domSelection.js';
import { attr } from '../view/render.js';
import {
	controlText,
	addEl,
	dispatchHost,
	insertVoidAfterSelection,
	setKids,
	stopCap
} from './dom.js';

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

const EQ_TYPE = 'equation';
const EQ = edAttr(EQ_TYPE);
const TEX = 'data-tex';
const KATEX_ATTR = edAttr('katex');
const OPEN_EV = 'edytor:open-equation';
const SAFE_BASE_RE = /^(https:\/\/|\/(?!\/))/i;
const cdnCache = new Map<string, KatexRenderer | Promise<KatexRenderer | null>>();

const isK = (v: unknown): v is KatexRenderer =>
	typeof (v as KatexRenderer | null | undefined)?.renderToString === 'function';
const extractKatex = (mod: unknown): KatexRenderer | null =>
	isK(mod)
		? mod
		: isK((mod as { default?: unknown } | null)?.default)
			? (mod as { default: KatexRenderer }).default
			: null;
const loadMod = (p: Promise<unknown>, done: (r: KatexRenderer | null) => void) =>
	p.then(extractKatex, () => null).then((r) => (done(r), r));
const texOf = (d?: Record<string, unknown>): string => str(d?.tex) || str(d?.expression);

/** Insert an `equation` void block after the current selection. */
export const insertEquation = (editor: Editor, tex = ''): BlockId | undefined =>
	insertVoidAfterSelection(editor, { type: EQ_TYPE, data: { tex } });

/** Insert an inline `equation` atom (`\uFFFC`) at the current selection. */
export const insertInlineEquation = (editor: Editor, tex: string): boolean =>
	insertAtom(editor, { type: EQ_TYPE, data: { tex } });

/** Update the `tex` source on an `equation` block. */
export const setEquationTex = (editor: Editor, blockId: BlockId, tex: string): boolean =>
	!!editor.transact(
		(tx) => tx.doc.block(blockId)?.type === EQ_TYPE && (tx.patch(blockId, { data: { tex } }), true)
	);

const openEqBlock = (ed: Editor, ev: KeyboardEvent | undefined, id: BlockId | undefined): boolean =>
	!!id && ed.doc.block(id)?.type === EQ_TYPE && dispatchHost(ev, OPEN_EV, { blockId: id }, true);

/** Equation plugin: registers `equation` void block and `equation` / `inlineEquation` inline atoms with KaTeX rendering. */
export const equationPlugin =
	(opts: EquationPluginOptions = {}): Plugin =>
	(editor) => {
		const { katex: opt, macros } = opts;
		let k: KatexRenderer | null = typeof opt === 'object' ? extractKatex(opt) : null;
		let pending: Promise<KatexRenderer | null> | null = null;

		const resolveKatex = (doc: Document): KatexRenderer | Promise<KatexRenderer | null> | null => {
			if (k || opt === false) return k;
			if (typeof opt === 'function')
				return (
					pending ??
					(() => {
						try {
							return (pending = loadMod(Promise.resolve(opt()), (r) =>
								r ? (k = r) : (pending = null)
							));
						} catch {
							return null;
						}
					})()
				);
			if (!doc.defaultView || uaMatches(/jsdom/i)) return null;
			const isUndef = opt === undefined,
				g = isUndef ? extractKatex((globalThis as { katex?: unknown }).katex) : null;
			if (g) return (k = g);
			const raw = (typeof opt === 'string' ? opt : isUndef ? KATEX_CDN : '').trim(),
				root = SAFE_BASE_RE.test(raw) ? raw.replace(/\/?$/, '/') : '';
			if (!root) return null;
			const href = `${root}katex.min.css`,
				head = doc.head;
			if (head && !head.querySelector(`link[${KATEX_ATTR}][href="${href.replace(/"/g, '\\"')}"]`))
				addEl(head, 'link', { rel: 'stylesheet', href, [KATEX_ATTR]: '' });
			let hit = cdnCache.get(root);
			if (!hit)
				cdnCache.set(
					root,
					(hit = loadMod(import(/* @vite-ignore */ `${root}katex.mjs`), (r) =>
						r ? cdnCache.set(root, r) : cdnCache.delete(root)
					))
				);
			return isK(hit) ? (k = hit) : hit;
		};

		const syncTex = (
			el: HTMLElement,
			data: Record<string, unknown> | undefined,
			displayMode: boolean
		) => {
			const tex = texOf(data);
			attr(el, TEX, tex);
			if (!tex.trim()) {
				setKids(el);
				const ph = addEl(
					el,
					'span',
					{ [`${EQ}-placeholder`]: '' },
					displayMode ? undefined : controlText(editor, EQ_INLINE_PH)
				);
				if (displayMode)
					(addEl(ph, 'span', { [`${EQ}-icon`]: '' }, '√x'),
						addEl(ph, 'span', undefined, controlText(editor, EQ_BLOCK_PH)));
				return;
			}
			const hit = resolveKatex(el.ownerDocument);
			const apply = (r: KatexRenderer) => {
				try {
					el.innerHTML = r.renderToString(tex, {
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
			if (isK(hit) && apply(hit)) return;
			setKids(el);
			addEl(el, 'code', { class: 'v9-tex', [`${EQ}-source`]: '' }, tex);
			if (hit && !isK(hit))
				void hit.then((r) => r && el.isConnected && ga(el, TEX) === tex && apply(r));
		};
		const mountEq = <T extends { data?: Record<string, unknown> }>(
			el: HTMLElement,
			attrName: string,
			init: T,
			displayMode: boolean
		) => {
			attr(el, attrName, '');
			const update = (x: T) => syncTex(el, x.data, displayMode);
			return (update(init), { update });
		};
		const atomDef: AtomDef = {
			tag: 'span',
			class: 'v9-inline-equation',
			mount: (host, { atom }) => mountEq<AtomRun>(host, edAttr('inline-equation'), atom, false)
		};

		return {
			blocks: {
				[EQ_TYPE]: {
					tag: 'div',
					class: 'v9-equation',
					role: { void: true },
					attrs: (b) => ({ [EQ]: '', [TEX]: texOf(b.data) }),
					mount: (host, { block, contentSlot }) => (
						host.appendChild(contentSlot),
						mountEq<BlockRecord>(contentSlot, EQ, block, true)
					)
				}
			},
			atoms: { [EQ_TYPE]: atomDef, inlineEquation: atomDef },
			keymap: {
				enter: (ed, ev) =>
					isBlocks(ed.selection) &&
					ed.selection.ids.length === 1 &&
					openEqBlock(ed, ev, ed.selection.ids[0]),
				'mod+shift+e': (ed, ev) => {
					const { doc, selection: sel } = ed;
					if (ed.readonly || !sel) return false;
					if (isBlocks(sel)) return openEqBlock(ed, ev, sel.ids[0]);
					const r = orderedRange(doc, sel);
					if (!r || roleOfBlock(ed, r.start.block)?.island) return false;
					const { block: sb, offset: so } = r.start;
					const tex =
						sb === r.end.block
							? doc
									.textOf(sb)
									.slice(so, r.end.offset)
									.replace(/\uFFFC/g, '')
							: '';
					stopCap(ed);
					const atomId = nextId('a');
					if (!insertAtom(ed, { id: atomId, type: EQ_TYPE, data: { tex } })) return false;
					if (isRange(ed.selection))
						dispatchHost(ev, OPEN_EV, { blockId: ed.selection.focus.block, atomId });
					return true;
				}
			}
		};
	};
