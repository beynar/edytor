import { cleanup } from '@testing-library/svelte';
import { afterEach } from 'vitest';

// A Svelte dev warning fails the test that logs it: library markup must not
// warn in a consumer's dev build.
let svelteWarnings: string[] = [];
const warn = console.warn;
console.warn = (...args: unknown[]) => {
	if (typeof args[0] === 'string' && args[0].includes('[svelte]')) svelteWarnings.push(args[0]);
	warn(...args);
};
afterEach(() => {
	const [first] = svelteWarnings;
	svelteWarnings = [];
	if (first) throw new Error(`Svelte dev warning: ${first.replace(/%c/g, '')}`);
});

afterEach(() => {
	document.getSelection()?.removeAllRanges();
	cleanup();
});

// bits-ui (the registry's shadcn components) releases an implicit pointer
// capture on a press; jsdom has no pointer capture.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};

if (!HTMLElement.prototype.scrollIntoView) {
	HTMLElement.prototype.scrollIntoView = () => {};
}

// jsdom has no hit test: Pragmatic's auto-scroll loop reads `elementsFromPoint`
// on the frame after a test's drag ends (a test stubs it on `document` only
// while it drags). Nothing is under any point here.
if (!Document.prototype.elementsFromPoint) {
	Document.prototype.elementsFromPoint = () => [];
}

// Every supported engine has these; jsdom computes no layout, so nothing
// resizes and every element counts as rendered.
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
Element.prototype.checkVisibility ??= () => true;
// A range's boxes (every supported engine): jsdom lays nothing out, so a range has no box.
Range.prototype.getBoundingClientRect ??= () =>
	document.createElement('span').getBoundingClientRect();
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
// An uncaught error's report (every supported engine), which jsdom has not.
globalThis.reportError ??= (error: unknown) => console.error(error);
// The Popover API (every supported engine): the drag library puts its drag
// preview and its honey pot in the top layer.
HTMLElement.prototype.showPopover ??= () => {};
HTMLElement.prototype.hidePopover ??= () => {};
