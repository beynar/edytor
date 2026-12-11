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

const LAYER_NAME = 'ai-proposals';

const escapeAttrValue = (value: string): string =>
	typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
		? CSS.escape(value)
		: value.replace(/["\\]/g, '\\$&');

const blockSelector = (id: BlockId): string => `[data-edytor-block="${escapeAttrValue(id)}"]`;

const collectBlockLines = (
	specs: readonly BlockSpec[],
	depth = 0,
	out: { type: string; text: string; depth: number }[] = []
): { type: string; text: string; depth: number }[] => {
	for (const spec of specs) {
		const text = spec.runs?.length ? runsText(spec.runs) : '';
		out.push({ type: spec.type, text, depth });
		if (spec.children?.length) collectBlockLines(spec.children, depth + 1, out);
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
		return {
			attachHost: () => {},
			render: () => {},
			destroy: () => {}
		};
	}

	let explicitHost: HTMLElement | null = opts.host ?? null;
	let boundHost: HTMLElement | null = null;
	let overlay: OverlayHandle | null = null;
	let layer: HTMLElement | null = null;
	let lastEntries: readonly GhostOverlayEntry[] = [];
	let destroyed = false;

	const teardownOverlay = () => {
		if (layer) layer.replaceChildren();
		overlay?.destroy();
		overlay = null;
		layer = null;
		boundHost = null;
	};

	const resolveHost = (entries: readonly GhostOverlayEntry[]): HTMLElement | null => {
		if (explicitHost?.isConnected) return explicitHost;
		if (explicitHost) return explicitHost;
		for (const entry of entries) {
			const el = document.querySelector(blockSelector(entry.anchorBlockId));
			const host = el?.closest('[data-edytor]');
			if (host instanceof HTMLElement) return host;
		}
		return boundHost?.isConnected ? boundHost : null;
	};

	const ensureOverlay = (host: HTMLElement): { overlay: OverlayHandle; layer: HTMLElement } => {
		if (boundHost !== host || !overlay || !layer) {
			teardownOverlay();
			boundHost = host;
			overlay = createOverlay(host);
			layer = overlay.layer(LAYER_NAME);
		}
		return { overlay, layer };
	};

	const render = (entries: readonly GhostOverlayEntry[]) => {
		if (destroyed) return;
		lastEntries = entries;
		if (!entries.length) {
			layer?.replaceChildren();
			return;
		}
		const host = resolveHost(entries);
		if (!host) {
			layer?.replaceChildren();
			return;
		}

		const { overlay: ov, layer: targetLayer } = ensureOverlay(host);
		const doc = host.ownerDocument;
		const nodes: HTMLElement[] = [];

		for (const entry of entries) {
			const anchorEl =
				host.querySelector(blockSelector(entry.anchorBlockId)) ??
				doc.querySelector(blockSelector(entry.anchorBlockId));
			if (!(anchorEl instanceof HTMLElement)) continue;

			const rel = ov.rectRelative(anchorEl.getBoundingClientRect());
			const card = doc.createElement('div');
			card.setAttribute('data-edytor-ai-ghost', '');
			card.setAttribute('data-edytor-ai-proposal', entry.id);
			card.setAttribute('aria-hidden', 'true');
			card.style.position = 'absolute';
			card.style.pointerEvents = 'none';
			card.style.top = `${rel.top + rel.height}px`;
			card.style.left = `${rel.left}px`;
			if (rel.width > 0) card.style.width = `${rel.width}px`;

			if (entry.label) {
				const header = doc.createElement('div');
				header.setAttribute('data-edytor-ai-ghost-label', '');
				header.textContent = entry.label;
				card.appendChild(header);
			}

			const lines = collectBlockLines(entry.blocks);
			for (const line of lines) {
				const row = doc.createElement('div');
				row.setAttribute('data-edytor-ai-ghost-block', '');
				row.setAttribute('data-edytor-ai-ghost-type', line.type);
				if (line.depth > 0) row.style.paddingInlineStart = `${line.depth * 16}px`;
				row.textContent = line.type === 'divider' && !line.text ? '---' : line.text;
				card.appendChild(row);
			}

			nodes.push(card);
		}

		targetLayer.replaceChildren(...nodes);
	};

	return {
		attachHost: (host) => {
			if (destroyed) return;
			explicitHost = host;
			if (!host) {
				teardownOverlay();
				return;
			}
			render(lastEntries);
		},
		render,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			lastEntries = [];
			explicitHost = null;
			teardownOverlay();
		}
	};
};
