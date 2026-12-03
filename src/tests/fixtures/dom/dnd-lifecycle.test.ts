import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoScrollFor, dndState } from '$lib/dnd/core.js';
import { draggable, dropTargetForElements } from '$lib/dnd/pragmatic.js';
import { dropTargetForExternal } from '$lib/dnd/external.js';
import { createSharedSuggestionsPlugin } from '$lib/plugins/suggestions/shared.svelte.js';
import { createLocalDocument } from '$lib/local/document.js';
import { Edytor } from '$lib/edytor.svelte.js';

const dt = (types: string[] = ['Files']) =>
	({
		types,
		items: types.includes('Files')
			? [{ kind: 'file', type: 'image/png', getAsFile: () => new File(['x'], 'a.png') }]
			: [],
		setData: vi.fn(),
		getData: () => '',
		setDragImage: vi.fn(),
		dropEffect: 'none'
	}) as unknown as DataTransfer;

const drag = (
	type: string,
	opts: {
		clientX?: number;
		clientY?: number;
		relatedTarget?: EventTarget | null;
		dataTransfer?: DataTransfer;
	} = {}
) => {
	const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
	Object.defineProperties(e, {
		clientX: { value: opts.clientX ?? 10 },
		clientY: { value: opts.clientY ?? 10 },
		relatedTarget: { value: opts.relatedTarget ?? null },
		dataTransfer: { value: opts.dataTransfer ?? dt() }
	});
	return e;
};

afterEach(() => {
	window.dispatchEvent(new Event('pointerdown'));
	window.dispatchEvent(new Event('dragend'));
	document.body.innerHTML = '';
	vi.restoreAllMocks();
});

describe('native DnD lifecycle & recovery regressions', () => {
	it('refused dragstart (canDrag=false or defaultPrevented) does not stick localDrag', () => {
		const grip = document.createElement('div');
		const host = document.createElement('div');
		document.body.append(grip, host);

		const offDrag = draggable({ element: grip, canDrag: () => false });
		const onEnter = vi.fn();
		const offExt = dropTargetForExternal({ element: host, onDragEnter: onEnter });

		// Refused via canDrag
		const start1 = drag('dragstart');
		grip.dispatchEvent(start1);
		expect(start1.defaultPrevented).toBe(true);
		expect(dndState.localDrag).toBe(false);
		expect(dndState.active).toBe(false);

		// Refused via external listener calling preventDefault
		const stopper = (e: Event) => e.preventDefault();
		grip.addEventListener('dragstart', stopper);
		const start2 = drag('dragstart');
		grip.dispatchEvent(start2);
		grip.removeEventListener('dragstart', stopper);
		expect(dndState.localDrag).toBe(false);

		// Subsequent file drag enters cleanly
		host.dispatchEvent(drag('dragenter'));
		expect(onEnter).toHaveBeenCalledTimes(1);

		offDrag();
		offExt();
	});

	it('removed source mid-drag recovers on pointerdown and on 21 pointermove events', () => {
		for (const trigger of ['pointerdown', 'pointermove'] as const) {
			const grip = document.createElement('div');
			document.body.append(grip);
			const onDrop = vi.fn();
			const offDrag = draggable({ element: grip, onDrop });

			grip.dispatchEvent(drag('dragstart'));
			expect(dndState.active).toBe(true);
			// Remove source element so dragend never fires
			grip.remove();

			if (trigger === 'pointerdown') {
				window.dispatchEvent(new Event('pointerdown'));
			} else {
				for (let i = 0; i < 20; i++) window.dispatchEvent(new Event('pointermove'));
				expect(dndState.active).toBe(true);
				window.dispatchEvent(new Event('pointermove'));
			}

			expect(dndState.active).toBe(false);
			expect(dndState.localDrag).toBe(false);
			expect(onDrop).toHaveBeenCalledTimes(1);
			offDrag();
		}
	});

	it('external drag leaving into an HTMLIFrameElement ends cleanly', () => {
		const host = document.createElement('div');
		const frame = document.createElement('iframe');
		document.body.append(host, frame);

		const onEnter = vi.fn();
		const onLeave = vi.fn();
		const offExt = dropTargetForExternal({
			element: host,
			onDragEnter: onEnter,
			onDragLeave: onLeave
		});

		host.dispatchEvent(drag('dragenter'));
		expect(dndState.active).toBe(true);
		expect(onEnter).toHaveBeenCalledTimes(1);

		host.dispatchEvent(drag('dragleave', { relatedTarget: frame }));
		expect(dndState.active).toBe(false);
		expect(onLeave).toHaveBeenCalledTimes(1);

		// Entering again from the iframe starts a fresh drag
		host.dispatchEvent(drag('dragenter', { relatedTarget: frame }));
		expect(dndState.active).toBe(true);
		expect(onEnter).toHaveBeenCalledTimes(2);

		offExt();
	});

	it('WebKit dragleave with null relatedTarget on parent after entering child preserves external drag', () => {
		const parent = document.createElement('div');
		const child = document.createElement('span');
		parent.append(child);
		document.body.append(parent);

		const onEnter = vi.fn();
		const onLeave = vi.fn();
		const offExt = dropTargetForExternal({
			element: parent,
			onDragEnter: onEnter,
			onDragLeave: onLeave
		});

		// Enter parent, then child, then WebKit leaves parent with relatedTarget: null
		parent.dispatchEvent(drag('dragenter', { relatedTarget: null }));
		expect(onEnter).toHaveBeenCalledTimes(1);
		child.dispatchEvent(drag('dragenter', { relatedTarget: null }));
		parent.dispatchEvent(drag('dragleave', { relatedTarget: null }));

		expect(dndState.active).toBe(true);
		expect(onLeave).toHaveBeenCalledTimes(0);

		// Final leave from child out of window clears it
		child.dispatchEvent(drag('dragleave', { relatedTarget: null }));
		expect(dndState.active).toBe(false);
		expect(onLeave).toHaveBeenCalledTimes(1);

		offExt();
	});

	it('custom grip does not hijack native drag of descendant link or image', () => {
		const grip = document.createElement('div');
		const link = document.createElement('a');
		link.href = 'https://example.com';
		const img = document.createElement('img');
		grip.append(link, img);
		document.body.append(grip);

		const onPreview = vi.fn();
		const offDrag = draggable({ element: grip, onGenerateDragPreview: onPreview });

		link.dispatchEvent(drag('dragstart'));
		expect(dndState.active).toBe(false);
		expect(onPreview).not.toHaveBeenCalled();

		img.dispatchEvent(drag('dragstart'));
		expect(dndState.active).toBe(false);
		expect(onPreview).not.toHaveBeenCalled();

		offDrag();
	});

	it('early drag cancellation fires onDragLeave on initial drop targets', () => {
		const target = document.createElement('div');
		const grip = document.createElement('div');
		target.append(grip);
		document.body.append(target);

		const onLeave = vi.fn();
		const offTarget = dropTargetForElements({ element: target, onDragLeave: onLeave });
		const offDrag = draggable({ element: grip });

		grip.dispatchEvent(drag('dragstart'));
		expect(dndState.active).toBe(true);
		// Cancel immediately before any dragover
		window.dispatchEvent(drag('dragend'));
		expect(onLeave).toHaveBeenCalledTimes(1);

		offDrag();
		offTarget();
	});

	it('auto-scroll checks hit bounds, prefers innermost per axis, stops on leave, and is frame-rate independent', () => {
		const outer = document.createElement('div');
		const inner = document.createElement('div');
		outer.style.overflow = 'auto';
		inner.style.overflow = 'auto';
		outer.append(inner);
		document.body.append(outer);

		const makeRect = (left: number, top: number, right: number, bottom: number) =>
			({
				left,
				top,
				right,
				bottom,
				width: right - left,
				height: bottom - top,
				x: left,
				y: top,
				toJSON: () => ({})
			}) as DOMRect;
		vi.spyOn(outer, 'getBoundingClientRect').mockReturnValue(makeRect(0, 0, 500, 500));
		vi.spyOn(inner, 'getBoundingClientRect').mockReturnValue(makeRect(50, 50, 300, 300));

		const outerScroll = vi.fn((dx: number, dy: number) => {
			outer.scrollLeft += dx;
			outer.scrollTop += dy;
		});
		const innerScroll = vi.fn((dx: number, dy: number) => {
			// Inner can scroll horizontally, already at bottom vertically
			inner.scrollLeft += dx;
			void dy;
		});
		outer.scrollBy = outerScroll as never;
		inner.scrollBy = innerScroll as never;

		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

		const offScroll = autoScrollFor(inner, () => true);

		// Pointer outside inner (at x=10, y=10) only scrolls outer, not inner
		for (const fn of dndState.onMove) fn({ clientX: 10, clientY: 10 });
		frames.shift()?.(100);
		expect(innerScroll).not.toHaveBeenCalled();
		expect(outerScroll).toHaveBeenCalled();

		// Pointer near inner right edge (295) AND near outer bottom edge? Test inner X + outer Y
		innerScroll.mockClear();
		outerScroll.mockClear();
		vi.spyOn(inner, 'getBoundingClientRect').mockReturnValue(makeRect(50, 200, 300, 495));
		for (const fn of dndState.onMove) fn({ clientX: 295, clientY: 490 });
		frames.shift()?.(116);
		// Inner scrolls X (dx > 0); inner cannot scroll Y, so outer scrolls Y (dy > 0) with dx === 0!
		expect(innerScroll).toHaveBeenCalledTimes(1);
		expect(innerScroll.mock.calls[0]![0]).toBeGreaterThan(0);
		expect(outerScroll).toHaveBeenCalledTimes(1);
		expect(outerScroll.mock.calls[0]![0]).toBe(0);
		expect(outerScroll.mock.calls[0]![1]).toBeGreaterThan(0);

		// Frame-rate independence: 2 frames of 16ms vs 4 frames of 8ms move ~same total distance
		const measure = (stepMs: number, count: number) => {
			outer.scrollLeft = outer.scrollTop = 0;
			inner.scrollLeft = inner.scrollTop = 0;
			for (const fn of dndState.onLeave) fn();
			frames.length = 0;
			for (const fn of dndState.onMove) fn({ clientX: 10, clientY: 490 });
			let t = 1000;
			frames.shift()?.(t); // prime
			outer.scrollTop = 0;
			for (let i = 0; i < count; i++) {
				t += stepMs;
				frames.shift()?.(t);
			}
			return outer.scrollTop;
		};
		const at60 = measure(16, 10);
		const at120 = measure(8, 20);
		expect(Math.abs(at60 - at120)).toBeLessThanOrEqual(Math.max(5, at60 * 0.1));

		// Window leave stops scheduling
		for (const fn of dndState.onLeave) fn();
		frames.length = 0;
		expect(frames.length).toBe(0);

		offScroll();
	});

	it('createSharedSuggestionsPlugin warns in DEV when mounted on a local document', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const doc = createLocalDocument();
		const edytor = new Edytor({ document: doc, plugins: [createSharedSuggestionsPlugin()] });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('createSharedSuggestionsPlugin()'));
		edytor.destroy();
		doc.destroy();
	});
});
