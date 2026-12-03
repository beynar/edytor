import { mount, unmount, type Component } from 'svelte';

export const renderSkipped = (node: Element): boolean =>
	!node.checkVisibility({ contentVisibilityAuto: true });

export const rendered = (node: Element): Element => {
	let at: Element = node;
	while (at.parentElement !== null && renderSkipped(at)) at = at.parentElement;
	return at;
};

export type Measure = (origin: DOMRect) => (() => void) | void;

export const bandRun = (
	count: number,
	boxAt: (index: number) => DOMRect | undefined,
	top: number,
	bottom: number,
	strict = false
): [number, number] => {
	const search = (past: (box: DOMRect) => boolean, lo = 0) => {
		let hi = count;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			const box = boxAt(mid);
			if (!box || past(box)) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	};
	const first = search((b) => (strict ? b.bottom <= top : b.bottom < top));
	return [first, search((b) => (strict ? b.top < bottom : b.top <= bottom), first)];
};

export type LayerBox = { x: number; y: number; width: number; height: number };

export const layerBox = (element: Element | null | undefined, origin: DOMRect): LayerBox | null => {
	const r = element?.isConnected ? element.getBoundingClientRect() : null;
	return r && { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height };
};

export const sameValues = <T extends object>(a: T | null, b: T | null) =>
	a === b ||
	(a !== null && b !== null && Object.keys(a).every((k) => a[k as keyof T] === b[k as keyof T]));

export const pin = (host: HTMLElement) =>
	Object.assign(host.style, { position: 'absolute', left: '0px', top: '0px' });

export const createOverlay = () => {
	const measures = new Set<Measure>();
	const observed = new Set<Element>();
	const watched = new Set<Element>();
	let frame: number | null = null;
	let host: HTMLElement | null = null;
	let resize: ResizeObserver | null = null;

	const run = () => {
		frame = null;
		const origin = api.layer?.getBoundingClientRect();
		if (!origin) return;
		const view = host?.ownerDocument.defaultView;
		if (host && view) {
			const kids = host.children;
			const s = view.innerHeight;
			const [first, last] = bandRun(
				kids.length,
				(i) => kids[i]!.getBoundingClientRect(),
				-s,
				2 * s
			);
			api.near = Array.from({ length: last - first }, (_, i) => kids[first + i]!);
			if (resize) {
				const next = new Set(api.near.filter((n) => observed.has(n)));
				for (const n of watched) if (!next.has(n)) (watched.delete(n), resize.unobserve(n));
				for (const n of next) if (!watched.has(n)) (watched.add(n), resize.observe(n));
			}
		}
		for (const w of Array.from(measures, (m) => m(origin))) w?.();
	};
	const invalidate = () => {
		const view = api.layer?.ownerDocument.defaultView;
		if (frame === null && view) frame = view.requestAnimationFrame(run);
	};
	const add = (measure: Measure) => {
		measures.add(measure);
		invalidate();
		return () => void measures.delete(measure);
	};
	const api = {
		layer: null as HTMLElement | null,
		near: [] as readonly Element[],
		invalidate,
		add,
		observe(node: Element) {
			observed.add(node);
			invalidate();
			return () => {
				observed.delete(node);
				if (watched.delete(node)) resize?.unobserve(node);
			};
		},
		mount<Props extends Record<string, unknown>>(
			component: Component<Props>,
			props: Props,
			name: string,
			zIndex: number,
			measure: (host: HTMLElement, origin: DOMRect) => (() => void) | void
		) {
			const el = (api.layer?.ownerDocument ?? document).createElement('div');
			el.setAttribute(`data-${name}`, 'true');
			el.style.cssText = `position: fixed; z-index: ${zIndex}`;
			api.layer?.append(el);
			const instance = mount(component, { target: el, props });
			const off = add((origin) => measure(el, origin));
			return () => (off(), void unmount(instance), el.remove());
		},
		attach(h: HTMLElement) {
			const doc = h.ownerDocument;
			const view = doc.defaultView;
			const layer = doc.createElement('div');
			layer.dataset.edytorOverlay = '';
			layer.style.cssText = 'position: absolute; width: 0; height: 0';
			h.after(layer);
			api.layer = layer;
			const ro = (resize = new ResizeObserver(invalidate));
			host = h;
			ro.observe(h);
			doc.addEventListener('scroll', invalidate, { capture: true, passive: true });
			view?.addEventListener('resize', invalidate);
			invalidate();
			return () => {
				ro.disconnect();
				watched.clear();
				api.near = [];
				if (resize === ro) resize = null;
				if (host === h) host = null;
				doc.removeEventListener('scroll', invalidate, { capture: true });
				view?.removeEventListener('resize', invalidate);
				if (frame !== null) view?.cancelAnimationFrame(frame);
				frame = null;
				layer.remove();
				if (api.layer === layer) api.layer = null;
			};
		}
	};
	return api;
};
export type Overlay = ReturnType<typeof createOverlay>;
