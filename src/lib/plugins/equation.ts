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
	/** Optional KaTeX renderer (`katex.renderToString`). Without one, equations render cleanly as styled TeX source. */
	katex?: KatexRenderer;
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
	katex?: KatexRenderer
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
					renderTexInto(contentSlot, tex, true, opts.katex);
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
					renderTexInto(host, tex, false, opts.katex);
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
