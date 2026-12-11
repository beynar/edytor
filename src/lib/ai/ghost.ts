import { runsText } from '../core/local.js';
import type { BlockId, BlockSpec } from '../core/types.js';
import { createOverlay, type OverlayHandle } from '../view/overlay.js';

/** A single multi-block or trailing ghost preview rendered in the editor overlay. */
export type GhostOverlayEntry = {
	readonly id: string;
	readonly anchorBlockId: BlockId;
	readonly label?: string;
	readonly blocks: readonly BlockSpec[];
};

/** Options for {@link createGhostOverlay}. */
export type GhostOverlayOptions = {
	readonly host?: HTMLElement | null;
};

/** Read-only overlay renderer for AI multi-block and trailing ghost previews. */
export type GhostOverlay = {
	attachHost(host: HTMLElement | null): void;
	render(entries: readonly GhostOverlayEntry[]): void;
	destroy(): void;
};

const G = 'data-edytor-ai-ghost';
const sa = (el: Element, k: string, v = '') => el.setAttribute(k, v);
const blockSel = (id: BlockId) =>
	`[data-edytor-block="${typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&')}"]`;

const collectLines = (
	specs: readonly BlockSpec[],
	depth = 0,
	out: [string, string, number][] = []
) => {
	for (const s of specs) {
		out.push([s.type, s.runs?.length ? runsText(s.runs) : '', depth]);
		if (s.children?.length) collectLines(s.children, depth + 1, out);
	}
	return out;
};

/**
 * Create a read-only overlay renderer for multi-block and `after` AI proposal previews.
 *
 * Safe to instantiate in SSR/Node environments (becomes a no-op when `document` is absent).
 * Never mutates the `[data-edytor]` host DOM directly; renders exclusively into the shared
 * overlay layer managed by `createOverlay`.
 */
export const createGhostOverlay = (opts: GhostOverlayOptions = {}): GhostOverlay => {
	if (typeof document === 'undefined') {
		const noop = () => {};
		return { attachHost: noop, render: noop, destroy: noop };
	}

	let explicitHost: HTMLElement | null = opts.host ?? null;
	let boundHost: HTMLElement | null = null;
	let overlay: OverlayHandle | null = null;
	let layer: HTMLElement | null = null;
	let lastEntries: readonly GhostOverlayEntry[] = [];
	let destroyed = false;

	const teardown = () => {
		layer?.replaceChildren();
		overlay?.destroy();
		overlay = layer = boundHost = null;
	};

	const resolveHost = (entries: readonly GhostOverlayEntry[]): HTMLElement | null => {
		if (explicitHost) return explicitHost;
		for (const e of entries) {
			const host = document.querySelector(blockSel(e.anchorBlockId))?.closest('[data-edytor]');
			if (host instanceof HTMLElement) return host;
		}
		return boundHost?.isConnected ? boundHost : null;
	};

	const render = (entries: readonly GhostOverlayEntry[]) => {
		if (destroyed) return;
		lastEntries = entries;
		const host = entries.length ? resolveHost(entries) : null;
		if (!host) {
			layer?.replaceChildren();
			return;
		}
		if (boundHost !== host || !overlay || !layer) {
			teardown();
			boundHost = host;
			overlay = createOverlay(host);
			layer = overlay.layer('ai-proposals');
		}
		const doc = host.ownerDocument;
		const mk = () => doc.createElement('div');
		const nodes: HTMLElement[] = [];

		for (const e of entries) {
			const sel = blockSel(e.anchorBlockId);
			const anchor = host.querySelector(sel) ?? doc.querySelector(sel);
			if (!(anchor instanceof HTMLElement)) continue;
			const rel = overlay.rectRelative(anchor.getBoundingClientRect());
			const card = mk();
			sa(card, G);
			sa(card, 'data-edytor-ai-proposal', e.id);
			sa(card, 'aria-hidden', 'true');
			card.style.cssText = `position:absolute;pointer-events:none;top:${rel.top + rel.height}px;left:${rel.left}px${rel.width > 0 ? `;width:${rel.width}px` : ''}`;
			if (e.label) {
				const h = mk();
				sa(h, `${G}-label`);
				h.textContent = e.label;
				card.appendChild(h);
			}
			for (const [type, text, depth] of collectLines(e.blocks)) {
				const row = mk();
				sa(row, `${G}-block`);
				sa(row, `${G}-type`, type);
				if (depth > 0) row.style.paddingInlineStart = `${depth * 16}px`;
				row.textContent = type === 'divider' && !text ? '---' : text;
				card.appendChild(row);
			}
			nodes.push(card);
		}
		layer.replaceChildren(...nodes);
	};

	return {
		attachHost: (host) => {
			if (destroyed) return;
			explicitHost = host;
			if (!host) teardown();
			else render(lastEntries);
		},
		render,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			lastEntries = [];
			explicitHost = null;
			teardown();
		}
	};
};
