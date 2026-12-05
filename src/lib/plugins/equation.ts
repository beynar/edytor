import { insertAtom } from '../commands/text.js';
import { blocksSelection } from '../core/selection.js';
import type {
	AtomDef,
	AtomRun,
	BlockDef,
	BlockId,
	BlockRecord,
	Editor,
	Plugin
} from '../core/types.js';

export type KatexRenderer = {
	renderToString: (tex: string, opts?: { displayMode?: boolean; throwOnError?: boolean }) => string;
};

export type EquationPluginOptions = {
	katex?: KatexRenderer;
	/** Optional KaTeX CDN base URL (defaults to jsDelivr `katex@0.18.7/dist/`; set `false` to disable auto-load). */
	cdn?: string | false;
};

const KATEX_CDN = 'https://cdn.jsdelivr.net/npm/katex@0.18.7/dist/';
const KATEX_STYLE_ATTR = 'data-edytor-katex';
const cdnCache = new Map<string, Promise<KatexRenderer | null>>();

const isRealBrowser = (): boolean =>
	typeof window !== 'undefined' &&
	typeof document !== 'undefined' &&
	!/jsdom/i.test(navigator.userAgent ?? '');

const ensureKatexStylesheet = (base: string) => {
	const href = `${base}katex.min.css`;
	const head = document.head;
	if (!head) return;
	if (
		[...head.querySelectorAll<HTMLLinkElement>(`link[${KATEX_STYLE_ATTR}]`)].some(
			(l) => l.href === href
		)
	)
		return;
	const link = document.createElement('link');
	link.rel = 'stylesheet';
	link.href = href;
	link.setAttribute(KATEX_STYLE_ATTR, '');
	head.appendChild(link);
};

const loadCdnKatex = (base: string): Promise<KatexRenderer | null> => {
	if (!isRealBrowser()) return Promise.resolve(null);
	const root = base.endsWith('/') ? base : `${base}/`;
	let pending = cdnCache.get(root);
	if (!pending) {
		ensureKatexStylesheet(root);
		const url = `${root}katex.mjs`;
		pending = (new Function('u', 'return import(u)')(url) as Promise<unknown>)
			.then((mod) => {
				const obj = mod as Partial<KatexRenderer> & { default?: Partial<KatexRenderer> };
				const k = typeof obj?.renderToString === 'function' ? obj : obj?.default;
				return typeof k?.renderToString === 'function' ? (k as KatexRenderer) : null;
			})
			.catch(() => {
				cdnCache.delete(root);
				return null;
			});
		cdnCache.set(root, pending);
	}
	return pending;
};

const texOf = (data?: Record<string, unknown>): string => {
	if (typeof data?.tex === 'string') return data.tex;
	if (typeof data?.expression === 'string') return data.expression;
	return '';
};

const renderTexInto = (
	el: HTMLElement,
	tex: string,
	displayMode: boolean,
	katex?: KatexRenderer,
	cdn?: string | false
): void => {
	if (katex) {
		try {
			el.innerHTML = katex.renderToString(tex, { displayMode, throwOnError: false });
			return;
		} catch {
			// Fall through to plain TeX code fallback
		}
	}
	const code = el.ownerDocument.createElement('code');
	code.className = 'v9-tex';
	code.setAttribute('data-edytor-equation-source', '');
	code.textContent = tex;
	el.replaceChildren(code);

	if (!katex && cdn !== false && tex && isRealBrowser()) {
		void loadCdnKatex(typeof cdn === 'string' ? cdn : KATEX_CDN).then((loaded) => {
			if (!loaded || !el.isConnected) return;
			try {
				el.innerHTML = loaded.renderToString(tex, { displayMode, throwOnError: false });
			} catch {
				// Keep fallback
			}
		});
	}
};

/** Insert an `equation` void block after the current selection. */
export const insertEquation = (editor: Editor, tex = ''): BlockId | undefined =>
	editor.transact((tx) => {
		const sel = editor.selection;
		const curId = sel?.kind === 'range' ? sel.focus.block : sel?.ids.at(-1);
		const pos = curId ? tx.doc.positionOf(curId) : undefined;
		const parent = pos ? pos.parent : null;
		const index = pos ? pos.index + 1 : tx.doc.children(null).length;
		const [id] = tx.insert(parent, index, [{ type: 'equation', data: { tex } }]);
		if (id) tx.select(blocksSelection([id]));
		return id;
	});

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
					renderTexInto(contentSlot, tex, true, opts.katex, opts.cdn);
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
					renderTexInto(host, tex, false, opts.katex, opts.cdn);
				};
				sync(atom);
				return { update: sync };
			}
		};

		return {
			blocks: { equation: blockDef },
			atoms: { equation: atomDef, inlineEquation: atomDef }
		};
	};
