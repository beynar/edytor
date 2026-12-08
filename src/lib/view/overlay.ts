import { domEl } from './render.js';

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
const BASE_CSS =
	'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;overflow:visible;';

const attachRoot = (host: HTMLElement, root: HTMLElement) => {
	if (host.hasAttribute('data-edytor') && host.parentElement) {
		if (root.parentElement !== host.parentElement || root.previousElementSibling !== host)
			host.after(root);
	} else if (!root.isConnected) host.appendChild(root);
};

export const createOverlay = (host: HTMLElement): OverlayHandle => {
	const doc = host.ownerDocument;
	let shared: SharedOverlay | undefined = overlays.get(host);
	if (!shared) {
		const root = domEl(doc, 'div', {
			'aria-hidden': 'true',
			'data-edytor-overlay': '',
			style: `${BASE_CSS}z-index:20;`
		});
		overlays.set(host, (shared = { root, layers: new Map(), refs: 0 }));
	}
	shared.refs++;
	const ownedLayers = new Set<string>();
	let destroyed = false;
	const sync = () => !destroyed && attachRoot(host, shared!.root);
	sync();

	return {
		root: shared.root,
		layer: (name) => {
			sync();
			let entry = shared!.layers.get(name);
			if (!entry) {
				const el = domEl(doc, 'div', { 'data-edytor-overlay-layer': name, style: BASE_CSS });
				shared!.root.appendChild(el);
				shared!.layers.set(name, (entry = { el, refs: 0 }));
			}
			if (!ownedLayers.has(name)) (ownedLayers.add(name), entry.refs++);
			return entry.el;
		},
		rectRelative: (rect) => {
			sync();
			const rr = shared!.root.getBoundingClientRect?.();
			const nz = !!rr && (rr.top || rr.left || rr.width || rr.height);
			const origin = (!nz &&
			shared!.root.parentElement === host &&
			!doc.documentElement.clientHeight
				? host.getBoundingClientRect?.()
				: rr) ?? { top: 0, left: 0 };
			return {
				top: rect.top - origin.top,
				left: rect.left - origin.left,
				width: rect.width,
				height: rect.height
			};
		},
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			for (const name of ownedLayers) {
				const entry: { el: HTMLElement; refs: number } | undefined = shared!.layers.get(name);
				if (entry && --entry.refs <= 0) (entry.el.remove(), shared!.layers.delete(name));
			}
			ownedLayers.clear();
			if (--shared!.refs <= 0) {
				shared!.root.remove();
				if (overlays.get(host) === shared) overlays.delete(host);
			}
		}
	};
};
