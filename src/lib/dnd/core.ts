import type { Scrollers } from './autoScroll.js';

export type DragInput = { clientX: number; clientY: number };

export type DropTargetRecord = {
	element: Element;
	data: Record<string | symbol, unknown>;
	dropEffect: DataTransfer['dropEffect'];
};

export type DragLocation = { input: DragInput; dropTargets: DropTargetRecord[] };
export type DragLocationHistory = {
	initial: DragLocation;
	previous: { dropTargets: DropTargetRecord[] };
	current: DragLocation;
};

export type DropTargetEventPayload<S> = {
	source: S;
	location: DragLocationHistory;
	self: DropTargetRecord;
};

export type DropTargetArgs<S> = {
	element: Element;
	canDrop?: (a: { source: S; element: Element; input: DragInput }) => boolean;
	getData?: (a: { source: S; element: Element; input: DragInput }) => Record<string | symbol, unknown>;
	getIsSticky?: (a: { source: S; element: Element; input: DragInput }) => boolean;
	onDragEnter?: (a: DropTargetEventPayload<S>) => void;
	onDrag?: (a: DropTargetEventPayload<S>) => void;
	onDragLeave?: (a: DropTargetEventPayload<S>) => void;
	onDrop?: (a: DropTargetEventPayload<S>) => void;
};

export const inputOf = (e: MouseEvent): DragInput => ({ clientX: e.clientX, clientY: e.clientY });

export const onWin = (
	evs: [string, (e: DragEvent) => void][],
	capture = false
): (() => void) => {
	for (const [t, fn] of evs) window.addEventListener(t, fn as EventListener, capture);
	return () => {
		for (const [t, fn] of evs) window.removeEventListener(t, fn as EventListener, capture);
	};
};

export const dndState = {
	active: false,
	localDrag: false,
	source: null as unknown,
	onBegin: new Set<() => void>(),
	onMove: new Set<(input: DragInput) => void>(),
	onEnd: new Set<() => void>()
};

export const makeDropTargets = <S>(key: string, eff: DataTransfer['dropEffect']) => {
	const reg = new WeakMap<Element, DropTargetArgs<S>>();
	const attr = `data-drop-target-for-${key}`;
	const sel = `[${attr}]`;

	const register = (args: DropTargetArgs<S>) => {
		const el = args.element;
		reg.set(el, args);
		el.setAttribute(attr, 'true');
		let done = false;
		return () => {
			if (done) return;
			done = true;
			if (reg.get(el) === args) {
				reg.delete(el);
				el.removeAttribute(attr);
			}
		};
	};

	const over = (
		source: S,
		target: EventTarget | null,
		input: DragInput,
		current: DropTargetRecord[]
	): DropTargetRecord[] => {
		const fresh: DropTargetRecord[] = [];
		let cur: Element | null =
			target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
		while (cur) {
			const hit = cur.closest(sel);
			if (!hit) break;
			const a = reg.get(hit);
			if (!a) break;
			const fb = { input, source, element: hit };
			if (!a.canDrop || a.canDrop(fb))
				fresh.push({ element: hit, data: a.getData?.(fb) ?? {}, dropEffect: eff });
			cur = hit.parentElement;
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

	const notify = (
		kind: 0 | 1 | 2, // 0 = change, 1 = drag, 2 = drop
		source: S,
		location: DragLocationHistory
	) => {
		const c = location.current.dropTargets;
		if (!kind) {
			const p = location.previous.dropTargets;
			const cs = new Set(c.map((r) => r.element));
			const ps = new Set(p.map((r) => r.element));
			for (const self of p)
				if (!cs.has(self.element)) reg.get(self.element)?.onDragLeave?.({ source, location, self });
			for (const self of c)
				if (!ps.has(self.element)) reg.get(self.element)?.onDragEnter?.({ source, location, self });
			return;
		}
		const m = kind === 1 ? 'onDrag' : 'onDrop';
		for (const self of c) reg.get(self.element)?.[m]?.({ source, location, self });
	};

	return { register, over, notify };
};

export type DropTargetManager<S> = ReturnType<typeof makeDropTargets<S>>;

const setEff = (e: DragEvent, dts: DropTargetRecord[]) => {
	if (dts[0] && e.dataTransfer) e.dataTransfer.dropEffect = dts[0].dropEffect;
};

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
	const initial: DragLocation = {
		input,
		dropTargets: isExternal ? [] : targets.over(source, event.target, input, [])
	};
	let cur = initial;
	let prev: DropTargetRecord[] = [];
	const loc = (p = prev): DragLocationHistory => ({
		initial,
		previous: { dropTargets: p },
		current: cur
	});
	setEff(event, cur.dropTargets);

	const runStart = () => {
		startFrame = 0;
		onStart?.({ source, location: { initial, previous: { dropTargets: [] }, current: initial } });
		for (const fn of [...dndState.onBegin]) fn();
	};
	let startFrame = requestAnimationFrame(runStart);
	const flushStart = () => {
		if (!startFrame) return;
		cancelAnimationFrame(startFrame);
		runStart();
	};

	let dragFrame = 0;
	const cancelDrag = () => {
		if (dragFrame) {
			cancelAnimationFrame(dragFrame);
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
			targets.notify(0, source, loc());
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
		cancelDrag();
		flushStart();
		if (cancelled && cur.dropTargets.length) update({ input: cur.input, dropTargets: [] });
		const l = loc();
		const s = dropSource ?? source;
		if (!cancelled) targets.notify(2, s, l);
		onDrop?.({ source: s, location: l });
		dndState.active = dndState.localDrag = false;
		dndState.source = null;
		unbind();
		for (const fn of [...dndState.onEnd]) fn();
	};

	const unbind = onWin(
		[
			[
				'dragover',
				(e) => {
					onUpdate(e);
					if (!dragFrame)
						dragFrame = requestAnimationFrame(() => {
							dragFrame = 0;
							flushStart();
							targets.notify(1, source, loc());
							prev = cur.dropTargets;
						});
				}
			],
			['dragenter', onUpdate],
			[
				'dragleave',
				(e) => {
					if (e.relatedTarget instanceof Node) return;
					update({ input: cur.input, dropTargets: [] });
					if (isExternal) finish(undefined, true);
				}
			],
			[
				'drop',
				(e) => {
					cur = { dropTargets: cur.dropTargets, input: inputOf(e) };
					if (!cur.dropTargets.length) return finish(undefined, true);
					e.preventDefault();
					setEff(e, cur.dropTargets);
					finish(getDropSource?.(e), false);
				}
			],
			[
				'dragend',
				(e) => {
					cur = { dropTargets: cur.dropTargets, input: inputOf(e) };
					finish(undefined, true);
				}
			]
		],
		true
	);

	onPreview?.({
		source,
		location: loc([]),
		nativeSetDragImage: event.dataTransfer?.setDragImage?.bind(event.dataTransfer) ?? null
	});
};

// Edge auto-scroll during drag: smooth quadratic ramp, innermost scroller first.
const EDGE = 64;
const axisStep = (p: number, a: number, b: number) =>
	p >= a && p < a + EDGE
		? -Math.ceil(((a + EDGE - p) / EDGE) ** 2 * 20)
		: p <= b && p > b - EDGE
			? Math.ceil(((p - (b - EDGE)) / EDGE) ** 2 * 20)
			: 0;

type ScrollEntry = { target: Element | null; canScroll: () => boolean };
const scrollers = new Set<ScrollEntry>();
let scrollPointer: DragInput | null = null;
let scrollFrame = 0;

const stopScroll = () => {
	if (scrollFrame) {
		cancelAnimationFrame(scrollFrame);
		scrollFrame = 0;
	}
	scrollPointer = null;
};

const scrollTick = () => {
	scrollFrame = 0;
	if (!scrollPointer || !scrollers.size) return;
	const { clientX: x, clientY: y } = scrollPointer;
	for (const { target: el, canScroll } of [...scrollers].reverse()) {
		if (!canScroll()) continue;
		const r = el
			? el.getBoundingClientRect()
			: { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
		const dx = axisStep(x, r.left, r.right);
		const dy = axisStep(y, r.top, r.bottom);
		if (!dx && !dy) continue;
		if (el) {
			const bx = el.scrollLeft;
			const by = el.scrollTop;
			el.scrollBy?.(dx, dy);
			if (el.scrollLeft !== bx || el.scrollTop !== by) break;
		} else {
			const de = document.documentElement;
			const sx =
				(dx < 0 && window.scrollX > 0) || (dx > 0 && window.scrollX + window.innerWidth < de.scrollWidth)
					? dx
					: 0;
			const sy =
				(dy < 0 && window.scrollY > 0) || (dy > 0 && window.scrollY + window.innerHeight < de.scrollHeight)
					? dy
					: 0;
			if (sx || sy) {
				window.scrollBy?.(sx, sy);
				break;
			}
		}
	}
	scrollFrame = requestAnimationFrame(scrollTick);
};

dndState.onMove.add((inp) => {
	scrollPointer = inp;
	if (scrollers.size && !scrollFrame) scrollFrame = requestAnimationFrame(scrollTick);
});
dndState.onEnd.add(stopScroll);

export const makeScrollers = (canScroll: () => boolean): Scrollers => {
	const add = (target: Element | null) => {
		const entry: ScrollEntry = { target, canScroll };
		scrollers.add(entry);
		return () => {
			scrollers.delete(entry);
			if (!scrollers.size) stopScroll();
		};
	};
	return { window: () => add(null), element: (el) => add(el) };
};
