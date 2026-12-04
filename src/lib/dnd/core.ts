import { rect, styleOf } from '$lib/utils/dom.js';

export type DragInput = { clientX: number; clientY: number };

export type DropTargetRecord = {
	element: Element;
	data: Record<string | symbol, unknown>;
};

export type DragLocation = { input: DragInput; dropTargets: DropTargetRecord[] };
export type DragLocationHistory = { current: DragLocation };

export type DropTargetEventPayload<S> = {
	source: S;
	location: DragLocationHistory;
};

export type DropTargetArgs<S> = {
	element: Element;
	canDrop?: (a: { source: S; element: Element; input: DragInput }) => boolean;
	getData?: (a: {
		source: S;
		element: Element;
		input: DragInput;
	}) => Record<string | symbol, unknown>;
	getIsSticky?: (a: { source: S; element: Element; input: DragInput }) => boolean;
	onDragEnter?: (a: DropTargetEventPayload<S>) => void;
	onDrag?: (a: DropTargetEventPayload<S>) => void;
	onDragLeave?: (a: DropTargetEventPayload<S>) => void;
	onDrop?: (a: DropTargetEventPayload<S>) => void;
};

export const elOf = (t: EventTarget | null): Element | null =>
	t instanceof Element ? t : t instanceof Node ? t.parentElement : null;

export const inputOf = (e: MouseEvent): DragInput => ({ clientX: e.clientX, clientY: e.clientY });

export const isOutsideWindow = (rt: EventTarget | null): boolean =>
	!(rt instanceof Node) || rt instanceof HTMLIFrameElement || rt.ownerDocument !== document;

const fire = (set: Set<() => void>) => {
	for (const fn of [...set]) fn();
};

export const onWin = (
	evs: [string, (e: any) => void][],
	capture = false,
	target: EventTarget = window
): (() => void) => {
	for (const [t, fn] of evs) target.addEventListener(t, fn as EventListener, capture);
	return () => {
		for (const [t, fn] of evs) target.removeEventListener(t, fn as EventListener, capture);
	};
};

export const dndState = {
	active: false,
	localDrag: false,
	source: null as unknown,
	onBegin: new Set<() => void>(),
	onMove: new Set<(input: DragInput) => void>(),
	onLeave: new Set<() => void>(),
	onEnd: new Set<() => void>()
};

export const makeDropTargets = <S>(eff: DataTransfer['dropEffect']) => {
	const reg = new WeakMap<Element, DropTargetArgs<S>>();

	const register = (args: DropTargetArgs<S>) => {
		const el = args.element;
		reg.set(el, args);
		return () => {
			if (reg.get(el) === args) reg.delete(el);
		};
	};

	const over = (
		source: S,
		target: EventTarget | null,
		input: DragInput,
		current: DropTargetRecord[]
	): DropTargetRecord[] => {
		const fresh: DropTargetRecord[] = [];
		for (let cur = elOf(target); cur; cur = cur.parentElement) {
			const a = reg.get(cur);
			if (!a) continue;
			const fb = { input, source, element: cur };
			if (!a.canDrop || a.canDrop(fb)) fresh.push({ element: cur, data: a.getData?.(fb) ?? {} });
		}
		if (fresh.length >= current.length) return fresh;
		const lc = [...current].reverse();
		const fc = [...fresh].reverse();
		const out: DropTargetRecord[] = [];
		for (let i = 0; i < lc.length; i++) {
			if (fc[i]) {
				out.push(fc[i]!);
				continue;
			}
			if (out[i - 1]?.element !== lc[i - 1]?.element) break;
			const last = lc[i]!;
			const a = reg.get(last.element);
			const fb = a && { input, source, element: a.element };
			if (!a || (a.canDrop && !a.canDrop(fb!)) || !a.getIsSticky?.(fb!)) break;
			out.push(last);
		}
		return out.reverse();
	};

	const notify = (kind: 0 | 1 | 2, source: S, current: DragLocation, prev: DropTargetRecord[]) => {
		const c = current.dropTargets;
		const payload = { source, location: { current } };
		if (!kind) {
			const cs = new Set(c.map((r) => r.element));
			const ps = new Set(prev.map((r) => r.element));
			for (const r of prev) if (!cs.has(r.element)) reg.get(r.element)?.onDragLeave?.(payload);
			for (const r of c) if (!ps.has(r.element)) reg.get(r.element)?.onDragEnter?.(payload);
			return;
		}
		const m = kind === 1 ? 'onDrag' : 'onDrop';
		for (const r of c) reg.get(r.element)?.[m]?.(payload);
	};

	return { register, over, notify, eff };
};

export type DropTargetManager<S> = ReturnType<typeof makeDropTargets<S>>;

export const startLifecycle = <S>({
	event,
	source,
	isExternal,
	targets,
	onPreview,
	onStart,
	onDrop,
	getDropSource
}: {
	event: DragEvent;
	source: S;
	isExternal: boolean;
	targets: DropTargetManager<S>;
	onPreview?: (a: {
		source: S;
		location: DragLocationHistory;
		nativeSetDragImage: DataTransfer['setDragImage'] | null;
	}) => void;
	onStart?: (a: { source: S; location: DragLocationHistory }) => void;
	onDrop?: (a: { source: S; location: DragLocationHistory }) => void;
	getDropSource?: (e: DragEvent) => S;
}) => {
	if (dndState.active) return;
	dndState.active = true;
	dndState.source = source;
	const input = inputOf(event);
	let cur: DragLocation = {
		input,
		dropTargets: isExternal ? [] : targets.over(source, event.target, input, [])
	};
	let prev: DropTargetRecord[] = cur.dropTargets;
	let enterCount = isExternal ? 1 : 0;
	let moveCount = 0;
	let ended = false;
	const setEff = (e: DragEvent, dts: DropTargetRecord[]) => {
		if (dts[0] && e.dataTransfer) e.dataTransfer.dropEffect = targets.eff;
	};
	setEff(event, cur.dropTargets);

	const raf = requestAnimationFrame;
	const caf = cancelAnimationFrame;
	const runStart = () => {
		startFrame = 0;
		onStart?.({ source, location: { current: cur } });
		fire(dndState.onBegin);
	};
	let startFrame = raf(runStart);
	const flushStart = () => {
		if (!startFrame) return;
		caf(startFrame);
		runStart();
	};

	let dragFrame = 0;
	const cancelDrag = () => {
		if (dragFrame) {
			caf(dragFrame);
			dragFrame = 0;
		}
	};

	const update = (next: DragLocation) => {
		const changed =
			next.dropTargets.length !== cur.dropTargets.length ||
			next.dropTargets.some((r, i) => r.element !== cur.dropTargets[i]!.element);
		cur = next;
		if (changed) {
			flushStart();
			cancelDrag();
			targets.notify(0, source, cur, prev);
			prev = cur.dropTargets;
		}
	};

	const onUpdate = (e: DragEvent) => {
		const inp = inputOf(e);
		const dts = targets.over(source, e.target, inp, cur.dropTargets);
		if (dts.length) {
			e.preventDefault();
			setEff(e, dts);
		}
		update({ input: inp, dropTargets: dts });
		for (const fn of dndState.onMove) fn(inp);
	};

	const finish = (dropSource: S | undefined, cancelled: boolean) => {
		if (ended) return;
		ended = true;
		cancelDrag();
		flushStart();
		if (cancelled && cur.dropTargets.length) update({ input: cur.input, dropTargets: [] });
		const s = dropSource ?? source;
		if (!cancelled) targets.notify(2, s, cur, prev);
		onDrop?.({ source: s, location: { current: cur } });
		dndState.active = dndState.localDrag = false;
		dndState.source = null;
		unbind();
		fire(dndState.onEnd);
	};

	const unbind = onWin(
		[
			[
				'dragover',
				(e: DragEvent) => {
					onUpdate(e);
					if (!dragFrame)
						dragFrame = raf(() => {
							dragFrame = 0;
							if (ended) return;
							flushStart();
							targets.notify(1, source, cur, prev);
							prev = cur.dropTargets;
						});
				}
			],
			[
				'dragenter',
				(e: DragEvent) => {
					enterCount++;
					onUpdate(e);
				}
			],
			[
				'dragleave',
				(e: DragEvent) => {
					if (enterCount > 0) enterCount--;
					const rt = e.relatedTarget;
					if (rt instanceof Node) {
						if (!isOutsideWindow(rt)) return;
						enterCount = 0;
					} else if (enterCount > 0) return;
					update({ input: cur.input, dropTargets: [] });
					fire(dndState.onLeave);
					if (isExternal) finish(undefined, true);
				}
			],
			[
				'drop',
				(e: DragEvent) => {
					cur = { dropTargets: cur.dropTargets, input: inputOf(e) };
					if (!cur.dropTargets.length) return finish(undefined, true);
					e.preventDefault();
					setEff(e, cur.dropTargets);
					finish(getDropSource?.(e), false);
				}
			],
			[
				'dragend',
				(e: DragEvent) => {
					cur = { dropTargets: cur.dropTargets, input: inputOf(e) };
					finish(undefined, true);
				}
			],
			['pointerdown', () => finish(undefined, true)],
			[
				'pointermove',
				() => {
					if (++moveCount > 20) finish(undefined, true);
				}
			]
		],
		true
	);

	onPreview?.({
		source,
		location: { current: cur },
		nativeSetDragImage: event.dataTransfer?.setDragImage?.bind(event.dataTransfer) ?? null
	});
	if (isExternal) onUpdate(event);
};

// Edge auto-scroll during drag: smooth quadratic + time ramp, frame-rate independent,
// innermost scroller first per axis, bounded to the scroller's box.
const EDGE = 64;
const axisStep = (p: number, a: number, b: number, dt: number, ramp: number) => {
	const d = p >= a && p < a + EDGE ? -(a + EDGE - p) : p <= b && p > b - EDGE ? p - (b - EDGE) : 0;
	return d
		? Math.sign(d) * Math.max(1, Math.round((Math.abs(d) / EDGE) ** 2 * 1.2 * dt * ramp))
		: 0;
};

type ScrollEntry = { target: Element | null; canScroll: () => boolean };
const scrollers = new Set<ScrollEntry>();
let scrollPointer: DragInput | null = null;
let scrollFrame = 0;
let scrollLast = 0;
let scrollStart = 0;

const stopScroll = () => {
	if (scrollFrame) {
		cancelAnimationFrame(scrollFrame);
		scrollFrame = 0;
	}
	scrollPointer = null;
	scrollLast = scrollStart = 0;
};

const scrollTick = (now: number) => {
	scrollFrame = 0;
	if (!scrollPointer || !scrollers.size) return;
	const dt = scrollLast ? Math.min(50, Math.max(1, now - scrollLast)) : 16;
	scrollLast = now;
	const ramp = scrollStart ? Math.min(1, 0.25 + (now - scrollStart) / 400) : 0.25;
	const { clientX: x, clientY: y } = scrollPointer;
	const ordered = [...scrollers].sort((a, b) =>
		!a.target
			? 1
			: !b.target
				? -1
				: a.target.contains(b.target)
					? 1
					: b.target.contains(a.target)
						? -1
						: 0
	);
	let sxDone = false;
	let syDone = false;
	for (const { target: el, canScroll } of ordered) {
		if (sxDone && syDone) break;
		if (!canScroll()) continue;
		const r = el
			? rect(el)
			: { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
		if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
		const dx = sxDone ? 0 : axisStep(x, r.left, r.right, dt, ramp);
		const dy = syDone ? 0 : axisStep(y, r.top, r.bottom, dt, ramp);
		if (!dx && !dy) continue;
		if (el) {
			const bx = el.scrollLeft;
			const by = el.scrollTop;
			el.scrollBy?.(dx, dy);
			if (dx && el.scrollLeft !== bx) sxDone = true;
			if (dy && el.scrollTop !== by) syDone = true;
		} else {
			const de = document.documentElement;
			const sx =
				(dx < 0 && window.scrollX > 0) ||
				(dx > 0 && window.scrollX + window.innerWidth < de.scrollWidth)
					? dx
					: 0;
			const sy =
				(dy < 0 && window.scrollY > 0) ||
				(dy > 0 && window.scrollY + window.innerHeight < de.scrollHeight)
					? dy
					: 0;
			if (sx || sy) {
				window.scrollBy?.(sx, sy);
				if (sx) sxDone = true;
				if (sy) syDone = true;
			}
		}
	}
	scrollStart = sxDone || syDone ? scrollStart || now : 0;
	scrollFrame = requestAnimationFrame(scrollTick);
};

dndState.onMove.add((inp) => {
	scrollPointer = inp;
	if (scrollers.size && !scrollFrame) scrollFrame = requestAnimationFrame(scrollTick);
});
dndState.onLeave.add(stopScroll);
dndState.onEnd.add(stopScroll);

export const scrollAncestors = (start: Element | null, overflowProp: 'all' | 'y' = 'all') => {
	const out: Element[] = [];
	if (!start) return out;
	const { body, documentElement } = start.ownerDocument;
	for (
		let el: Element | null = start;
		el && el !== body && el !== documentElement;
		el = el.parentElement
	) {
		const s = styleOf(el);
		if (
			s &&
			/auto|scroll|overlay/.test(
				overflowProp === 'y' ? s.overflowY : `${s.overflow} ${s.overflowX} ${s.overflowY}`
			)
		)
			out.push(el);
	}
	return out;
};

/** Register every scrolling ancestor of `root` and the window for edge auto-scroll during a drag. */
export const autoScrollFor = (root: HTMLElement, canScroll: () => boolean): (() => void) => {
	const entries: ScrollEntry[] = [
		...scrollAncestors(root).map((target) => ({ target, canScroll })),
		{ target: null, canScroll }
	];
	for (const e of entries) scrollers.add(e);
	return () => {
		for (const e of entries) scrollers.delete(e);
		if (!scrollers.size) stopScroll();
	};
};
