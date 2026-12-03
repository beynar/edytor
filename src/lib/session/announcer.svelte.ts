/**
 * What a view tells assistive technology about a change a screen does not
 * say by itself: a block move or a block delete this view made, in the
 * view's `editor` labels (`labelsOf`).
 * DOM-free: the surface renders `message` in a polite live region beside
 * the host (`components/Announcer.svelte`), a new node per announcement
 * (`serial`), so the same words twice are read twice. Only this view's own
 * gestures are announced, never a peer's.
 */
import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { kindLabel } from '$lib/kinds.js';
import { editorEnglish, labelsOf } from '$lib/labels.js';
import type { BlockMoveRequest } from './moves.js';

/** The label saying a move, by direction (`to`: a placement, a drop). */
const MOVED = {
	up: 'movedUp',
	down: 'movedDown',
	in: 'indented',
	out: 'outdented',
	to: 'moved'
} as const;

export type Announcer = {
	message: string;
	serial: number;
	say: (message: string) => void;
	what: (blocks: readonly Block[]) => string;
	moved: (request: BlockMoveRequest, moved: readonly Block[]) => void;
	deleted: (what: string) => void;
};

export const createAnnouncer = (edytor: Edytor): Announcer => {
	let message = $state('');
	let serial = $state(0);
	const labels = () => labelsOf(edytor, 'editor', editorEnglish);
	const say = (m: string) => ((message = m), serial++);
	const what = (blocks: readonly Block[]) => {
		const l = labels();
		return blocks.length === 1 ? l.block(kindLabel(edytor, blocks[0])) : l.blocks(blocks.length);
	};
	return {
		get message() {
			return message;
		},
		set message(v: string) {
			message = v;
		},
		get serial() {
			return serial;
		},
		set serial(v: number) {
			serial = v;
		},
		say,
		what,
		moved(request, moved) {
			if (moved.length)
				say(labels()[MOVED['direction' in request ? request.direction : 'to']](what(moved)));
		},
		deleted: (w) => say(labels().deleted(w))
	};
};
