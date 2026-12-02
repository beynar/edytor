import { mount, unmount, type Component } from 'svelte';

/**
 * Whether the browser does not render `node`: an ancestor's
 * `content-visibility: auto` skips it off screen, or it is not
 * displayed. Its geometry is not computed — reading it would force a layout
 * of that subtree, every frame a measure asks — so measures read its nearest
 * rendered ancestor instead (`checkVisibility`).
 */
export const renderSkipped = (node: Element): boolean =>
	!node.checkVisibility({ contentVisibilityAuto: true });

/** `node`, or its nearest ancestor whose rendering the browser does not skip. */
export const rendered = (node: Element): Element => {
	let at: Element = node;
	while (at.parentElement !== null && renderSkipped(at)) at = at.parentElement;
	return at;
};

/** Reads layout with the layer's origin; returns the writes to apply after every read. */
export type Measure = (origin: DOMRect) => (() => void) | void;

/**
 * The run of `count` items in vertical order (a parent's children, the
 * top-level blocks) whose boxes (`boxAt`, client px) meet the band from
 * `top` to `bottom`, edges included unless `strict`: two binary searches,
 * O(log n) boxes read, an item without a box counted as above the band.
 * Answers its first index and the index after its last.
 */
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

/** A box relative to the layer. */
export type LayerBox = { x: number; y: number; width: number; height: number };

/** `element`'s box relative to the layer (`origin`), `null` when it is not in the page. */
export const layerBox = (element: Element | null | undefined, origin: DOMRect): LayerBox | null => {
	const r = element?.isConnected ? element.getBoundingClientRect() : null;
	return r && { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height };
};

/** Whether two measures hold the same values (`a`'s): a state is written only when one moved. */
export const sameValues = <T extends object>(a: T | null, b: T | null) =>
	a === b ||
	(a !== null && b !== null && Object.keys(a).every((k) => a[k as keyof T] === b[k as keyof T]));

/** A mounted host whose chrome places itself layer-relative: pinned at the layer's origin. */
export const pin = (host: HTMLElement) =>
	Object.assign(host.style, { position: 'absolute', left: '0px', top: '0px' });

export class Overlay {
	/** The layer: absolutely positioned at its static place right after the host. */
	layer: HTMLElement | null = null;
	/**
	 * Invalidate whenever `node` (a block's element) changes size: what lays the
	 * blocks out again with no commit, no scroll and no resize of the host — a
	 * font or a stylesheet that loads, a kind's markup drawn later (KaTeX, an
	 * image), a host whose height its page fixes — moves the blocks under the
	 * chrome. Watched while it is a top-level block near the viewport
	 * (`near`): a nested block's resize resizes its top-level block, and a
	 * block farther away moves no chrome in view (one above it scrolls the
	 * page, by scroll anchoring, or resizes the host). Answers the release.
	 */
	observe!: (node: Element) => () => void;
	/** @internal */
	/**
	 * The host's children within `NEAR_SCREENS` of the viewport, above or
	 * below, as this frame measured them (before any measure runs): the
	 * chrome that lives only near the viewport reads it (the block handles).
	 * @internal
	 */
	near: readonly Element[] = [];
	/** Run `measure` on every invalidated frame, starting with the next one. */
	add!: (measure: Measure) => () => void;
	/** Position the chrome in the next frame (once, however many invalidations). */
	invalidate!: () => void;
	/**
	 * Mount `component` in a fixed host of the layer (`data-<name>`), placed by
	 * `measure` on every invalidated frame — a measure like any other: it reads
	 * (the host, the layer's origin) and returns the host's style writes.
	 * Answers the teardown.
	 */
	mount!: <Props extends Record<string, unknown>>(
		component: Component<Props>,
		props: Props,
		name: string,
		zIndex: number,
		measure: (host: HTMLElement, origin: DOMRect) => (() => void) | void
	) => () => void;
	/**
	 * Create the layer after `host`; invalidated by resizes (the host's, its
	 * blocks', the window's) and by scrolls of any container.
	 */
	attach!: (host: HTMLElement) => () => void;

	constructor() {
		const measures = new Set<Measure>();
		let frame: number | null = null;
		const observed = new Set<Element>();
		const watched = new Set<Element>();
		let host: HTMLElement | null = null;
		let resize: ResizeObserver | null = null;

		const run = () => {
			frame = null;
			const origin = this.layer?.getBoundingClientRect();
			if (!origin) return;
			const view = host?.ownerDocument.defaultView;
			if (host && view) {
				const kids = host.children;
				const screen = view.innerHeight;
				const [first, last] = bandRun(
					kids.length,
					(i) => kids[i]!.getBoundingClientRect(),
					-screen,
					2 * screen
				);
				this.near = Array.from({ length: last - first }, (_, i) => kids[first + i]!);
				if (resize) {
					const next = new Set(this.near.filter((n) => observed.has(n)));
					for (const n of watched) if (!next.has(n)) (watched.delete(n), resize.unobserve(n));
					for (const n of next) if (!watched.has(n)) (watched.add(n), resize.observe(n));
				}
			}
			for (const w of Array.from(measures, (m) => m(origin))) w?.();
		};
		const invalidate = () => {
			const view = this.layer?.ownerDocument.defaultView;
			if (frame === null && view) frame = view.requestAnimationFrame(run);
		};
		const add = (measure: Measure) => {
			measures.add(measure);
			invalidate();
			return () => void measures.delete(measure);
		};
		this.invalidate = invalidate;
		this.add = add;
		this.observe = (node) => {
			observed.add(node);
			invalidate();
			return () => {
				observed.delete(node);
				if (watched.delete(node)) resize?.unobserve(node);
			};
		};
		this.mount = (component, props, name, zIndex, measure) => {
			const el = (this.layer?.ownerDocument ?? document).createElement('div');
			el.setAttribute(`data-${name}`, 'true');
			el.style.cssText = `position: fixed; z-index: ${zIndex}`;
			this.layer?.append(el);
			const instance = mount(component, { target: el, props });
			const off = add((origin) => measure(el, origin));
			return () => {
				off();
				void unmount(instance);
				el.remove();
			};
		};
		this.attach = (h) => {
			const doc = h.ownerDocument;
			const view = doc.defaultView;
			const layer = doc.createElement('div');
			layer.dataset.edytorOverlay = '';
			layer.style.cssText = 'position: absolute; width: 0; height: 0';
			h.after(layer);
			this.layer = layer;
			const ro = (resize = new ResizeObserver(invalidate));
			host = h;
			ro.observe(h);
			doc.addEventListener('scroll', invalidate, { capture: true, passive: true });
			view?.addEventListener('resize', invalidate);
			invalidate();
			return () => {
				ro.disconnect();
				watched.clear();
				this.near = [];
				if (resize === ro) resize = null;
				if (host === h) host = null;
				doc.removeEventListener('scroll', invalidate, { capture: true });
				view?.removeEventListener('resize', invalidate);
				if (frame !== null) view?.cancelAnimationFrame(frame);
				frame = null;
				layer.remove();
				if (this.layer === layer) this.layer = null;
			};
		};
	}
}
