import { untrack, type Snippet } from 'svelte';
import { blockSelection } from '$lib/session/selection.js';
import type { Attachment } from 'svelte/attachments';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { Block } from '$lib/block/block.svelte.js';
import { InlineBlock } from '$lib/block/inlineBlock.svelte.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { createAnchored } from '../anchored.svelte.js';
import { focusEl } from '../chrome.js';
import { expressionOf, sourceMathml } from './tex.js';
import { all, listen } from '$lib/utils/listen.js';
import { keysOf } from '../list.svelte.js';

export { TEX, expressionOf, parseEquation, sourceMathml, type EquationData } from './tex.js';

export type KatexLike = {
	renderToString: (tex: string, options?: Record<string, unknown>) => string;
};

export type KatexLoader = () => Promise<KatexLike | { default: KatexLike }>;

export type EquationPluginOptions = {
	katex?: KatexLoader | string | false;
	macros?: Record<string, string>;
	panel?: Snippet<[EquationEditor]>;
	placeholder?: Snippet<[EquationPlaceholderPayload]>;
	error?: Snippet<[EquationErrorPayload]>;
};

export type EquationPlaceholderPayload = { display: boolean; label: string };
export type EquationErrorPayload = {
	display: boolean;
	expression: string;
	error: string;
	label: string;
};
export type Drawn = { html: string } | { error: string } | null;

const CACHE = 256;

export const createEquationRenderer = (
	load: KatexLoader | undefined,
	macros: Record<string, string> | undefined
) => {
	let katex = $state.raw<KatexLike | null>(null);
	let loading = false;
	const cache = new Map<string, Drawn>();
	const opts = (display: boolean, output: 'htmlAndMathml' | 'mathml') => ({
		displayMode: display,
		output,
		throwOnError: true,
		trust: false,
		strict: 'ignore',
		macros: { ...macros }
	});
	const start = () => {
		if (loading || !load || typeof window === 'undefined') return;
		loading = true;
		load().then(
			(mod) => {
				const k = 'renderToString' in mod ? mod : mod.default;
				if (typeof k?.renderToString === 'function') katex = k;
			},
			(err: unknown) => console.error('[edytor] KaTeX failed to load', err)
		);
	};
	return {
		get katex() {
			return katex;
		},
		draw: (tex: string, display: boolean): Drawn => {
			if (!katex) {
				start();
				return null;
			}
			const key = `${display ? 'd' : 'i'}${tex}`;
			const known = cache.get(key);
			if (known) return known;
			let drawn: Drawn;
			try {
				drawn = { html: katex.renderToString(tex, opts(display, 'htmlAndMathml')) };
			} catch (e) {
				drawn = { error: e instanceof Error ? e.message : String(e) };
			}
			if (cache.size >= CACHE) cache.delete(cache.keys().next().value!);
			cache.set(key, drawn);
			return drawn;
		},
		mathml: (tex: string, display: boolean): string => {
			if (katex) {
				try {
					return katex.renderToString(tex, opts(display, 'mathml'));
				} catch {
					/* fall through */
				}
			}
			return sourceMathml(tex, display);
		}
	};
};

export type EquationRenderer = ReturnType<typeof createEquationRenderer>;
export type EquationTarget = { block: string; atom?: string };

const offsetOf = (block: Block, atom: InlineBlock) => {
	let offset = 0;
	for (const part of block.content) {
		if (part === atom) return offset;
		offset += part instanceof InlineBlock ? 1 : part.length;
	}
	return offset;
};

export const createEquationEditor = (edytor: Edytor, renderer: EquationRenderer) => {
	let target = $state.raw<EquationTarget | null>(null);

	const blockOf = (t: EquationTarget): Block | undefined => {
		const b = edytor.idToBlock.get(t.block);
		return b?.isInTree ? b : undefined;
	};
	const atomOf = (t: EquationTarget): InlineBlock | undefined => {
		const a = blockOf(t)?.content.find(
			(p): p is InlineBlock => p instanceof InlineBlock && p.id === t.atom
		);
		return a?.isInDocument ? a : undefined;
	};
	const nodeOf = (t: EquationTarget): HTMLElement | null =>
		t.atom
			? (atomOf(t)?.node ?? null)
			: (blockOf(t)?.node?.querySelector<HTMLElement>('[data-edytor-equation]') ?? null);

	const display = () => target !== null && target.atom === undefined;
	const expression = (): string =>
		target ? expressionOf(target.atom ? atomOf(target)?.data : blockOf(target)?.data) : '';

	const close = (keys = true) => {
		const t = target;
		if (!t) return;
		target = null;
		edytor.overlay.invalidate();
		const b = blockOf(t);
		if (!b) return;
		const { selection } = edytor;
		if (t.atom) {
			const a = atomOf(t);
			if (!a) return;
			const offset = offsetOf(b, a);
			if (!expressionOf(a.data) && edytor.dispatcher.permits()) {
				edytor.removeInline(b.id, a.id);
				if (keys) selection.setCaret({ block: b, offset });
			} else if (keys) selection.setCaret({ block: b, offset: offset + 1 });
		} else if (keys) selection.select(blockSelection([b.id]));
		if (keys) takeKeys(edytor);
	};

	const panel = createAnchored(
		edytor,
		'edytor-equation-editor-host',
		() => (target ? nodeOf(target) : undefined),
		() => close(false)
	);

	return {
		renderer,
		panel,
		get target() {
			return target;
		},
		set target(v) {
			target = v;
		},
		get readonly() {
			return edytor.readonly;
		},
		get anchor() {
			return panel.anchor;
		},
		get display() {
			return display();
		},
		get expression() {
			return expression();
		},
		get error() {
			const drawn = renderer.draw(expression(), display());
			return drawn && 'error' in drawn ? drawn.error : null;
		},
		open: (t: EquationTarget) => {
			if (!edytor.dispatcher.permits() || !(t.atom ? atomOf(t) : blockOf(t))) return;
			target = t;
			edytor.overlay.invalidate();
		},
		editing: (t: EquationTarget) => target?.block === t.block && target.atom === t.atom,
		set: (expr: string) => {
			if (!target || expr === expression()) return;
			const at = target.atom ? { block: target.block, atom: target.atom } : target.block;
			if (target.atom ? atomOf(target) : blockOf(target))
				edytor.patchData(at, [{ path: ['expression'], value: expr }]);
		},
		close,
		field: ((node) =>
			untrack(() => {
				const el: HTMLElement = node;
				$effect(() => {
					if (!target) return;
					untrack(() => {
						if (node.ownerDocument.activeElement === node) return;
						focusEl(node);
						node.setSelectionRange(node.value.length, node.value.length);
					});
				});
				return all(
					listen(
						el,
						'keydown',
						keysOf(
							{ Enter: (e) => !(e.shiftKey && display()) && close(), Escape: () => close() },
							true
						)
					),
					listen(el, 'focusout', panel.blurred)
				);
			})) as Attachment<HTMLTextAreaElement | HTMLInputElement>
	};
};

export type EquationEditor = ReturnType<typeof createEquationEditor>;

export type EquationView = {
	renderer: EquationRenderer;
	editor: EquationEditor;
	placeholder?: Snippet<[EquationPlaceholderPayload]>;
	error?: Snippet<[EquationErrorPayload]>;
};

export const equationViews = new WeakMap<Edytor, EquationView>();
