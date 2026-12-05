export type RelativeRect = {
	readonly top: number;
	readonly left: number;
	readonly width: number;
	readonly height: number;
};

export type RectLike = Pick<DOMRect, 'top' | 'left' | 'width' | 'height'>;

export type OverlayHandle = {
	readonly root: HTMLElement;
	layer(name: string): HTMLElement;
	rectRelative(rect: RectLike): RelativeRect;
	destroy(): void;
};

type SharedOverlay = {
	root: HTMLElement;
	layers: Map<string, { el: HTMLElement; refs: number }>;
	refs: number;
};

const overlays = new WeakMap<HTMLElement, SharedOverlay>();

const isNonZeroRect = (r?: RectLike | null): r is RectLike =>
	!!r && (r.top !== 0 || r.left !== 0 || r.width !== 0 || r.height !== 0);

const attachRoot = (host: HTMLElement, root: HTMLElement) => {
	if (host.hasAttribute('data-edytor') && host.parentElement) {
		if (root.parentElement !== host.parentElement || root.previousElementSibling !== host) {
			host.after(root);
		}
	} else if (!root.isConnected) {
		host.appendChild(root);
	}
};

/**
 * Mounts a single `aria-hidden="true"`, `pointer-events: none` overlay layer
 * relative to `host` (as a sibling when `host` is a `[data-edytor]` node so
 * the renderer and MutationObserver never touch it, otherwise as a child).
 * Multiple callers on the same `host` safely share one ref-counted root.
 */
export const createOverlay = (host: HTMLElement): OverlayHandle => {
	const doc = host.ownerDocument;
	let shared = overlays.get(host);
	if (!shared) {
		const root = doc.createElement('div');
		root.setAttribute('aria-hidden', 'true');
		root.setAttribute('data-edytor-overlay', '');
		root.style.cssText =
			'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:20;overflow:visible;';
		shared = { root, layers: new Map(), refs: 0 };
		overlays.set(host, shared);
	}
	shared.refs++;
	attachRoot(host, shared.root);

	const ownedLayers = new Set<string>();
	let destroyed = false;

	const layer = (name: string): HTMLElement => {
		if (!destroyed) attachRoot(host, shared.root);
		let entry = shared.layers.get(name);
		if (!entry) {
			const el = doc.createElement('div');
			el.setAttribute('data-edytor-overlay-layer', name);
			el.style.cssText =
				'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;overflow:visible;';
			shared.root.appendChild(el);
			entry = { el, refs: 0 };
			shared.layers.set(name, entry);
		}
		if (!ownedLayers.has(name)) {
			ownedLayers.add(name);
			entry.refs++;
		}
		return entry.el;
	};

	const rectRelative = (rect: RectLike): RelativeRect => {
		if (!destroyed) attachRoot(host, shared.root);
		const rootRect = shared.root.getBoundingClientRect?.();
		const useHostFallback =
			!isNonZeroRect(rootRect) &&
			shared.root.parentElement === host &&
			doc.documentElement.clientHeight === 0;
		const origin = useHostFallback
			? (host.getBoundingClientRect?.() ?? { top: 0, left: 0 })
			: (rootRect ?? { top: 0, left: 0 });
		return {
			top: rect.top - origin.top,
			left: rect.left - origin.left,
			width: rect.width,
			height: rect.height
		};
	};

	const destroy = () => {
		if (destroyed) return;
		destroyed = true;
		for (const name of ownedLayers) {
			const entry = shared.layers.get(name);
			if (!entry) continue;
			entry.refs--;
			if (entry.refs <= 0) {
				entry.el.remove();
				shared.layers.delete(name);
			}
		}
		ownedLayers.clear();
		shared.refs--;
		if (shared.refs <= 0) {
			shared.root.remove();
			if (overlays.get(host) === shared) overlays.delete(host);
		}
	};

	return {
		root: shared.root,
		layer,
		rectRelative,
		destroy
	};
};
