import { docOf, rect as rectOf } from '../utils/dom.js';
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

type LayerEntry = [el: HTMLElement, refs: number];
type SharedOverlay = [root: HTMLElement, layers: Map<string, LayerEntry>, refs: number];

const overlays = new WeakMap<HTMLElement, SharedOverlay>();
const BASE_CSS =
	'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;overflow:visible;';

export const createOverlay = (host: HTMLElement): OverlayHandle => {
	const doc = docOf(host);
	let shared = overlays.get(host);
	if (!shared)
		overlays.set(
			host,
			(shared = [
				domEl(doc, 'div', {
					'aria-hidden': 'true',
					'data-edytor-overlay': '',
					style: `${BASE_CSS}z-index:20;`
				}),
				new Map(),
				0
			])
		);
	const [root, layers] = shared;
	shared[2]++;
	const ownedLayers = new Set<string>();
	let destroyed = false;
	const sync = () => {
		if (destroyed) return;
		if (host.hasAttribute('data-edytor') && host.parentElement) {
			if (root.previousElementSibling !== host) host.after(root);
		} else if (!root.isConnected) host.appendChild(root);
	};
	sync();

	return {
		root,
		layer: (name) => {
			sync();
			let entry = layers.get(name);
			if (!entry)
				layers.set(
					name,
					(entry = [
						root.appendChild(
							domEl(doc, 'div', { 'data-edytor-overlay-layer': name, style: BASE_CSS })
						),
						0
					])
				);
			if (!ownedLayers.has(name)) (ownedLayers.add(name), entry[1]++);
			return entry[0];
		},
		rectRelative: (rect) => {
			sync();
			const rr = rectOf(root),
				origin =
					!(rr.top || rr.left || rr.width || rr.height) &&
					root.parentElement === host &&
					!doc.documentElement.clientHeight
						? rectOf(host)
						: rr;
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
				const entry = layers.get(name)!;
				if (!--entry[1]) (entry[0].remove(), layers.delete(name));
			}
			ownedLayers.clear();
			if (!--shared[2]) (root.remove(), overlays.delete(host));
		}
	};
};
