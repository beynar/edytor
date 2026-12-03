import type { Edytor } from '$lib/edytor.svelte.js';
import {
	resolvePeerSelection,
	type EdytorAwarenessUser
} from './awarenessSelection.js';
import { renderSkipped } from '$lib/surface/overlay.js';
import {
	fallbackRect,
	findDomPoint,
	getSelectionRects,
	rangeRects,
	toRect,
	type DomPoint,
	type RemoteSelectionRect
} from '$lib/surface/rangeRects.js';
import { isRecord } from '$lib/utils/json.js';

export { rangeRects, type RemoteSelectionRect };
export type RenderedRemoteSelection = {
	clientId: number;
	color: string;
	label: string | null;
	cursor: RemoteSelectionRect;
	rects: RemoteSelectionRect[];
	/** A block presence: `cursor` is a bar beside the blocks, not a caret. */
	block?: true;
};

const normalizeColor = (v: unknown) =>
	typeof v === 'string' && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v.trim())
		? v.trim()
		: '#2563eb';

const getCaretRect = (point: DomPoint, origin: DOMRect, editor: HTMLElement) => {
	if (point.text.node && renderSkipped(point.text.node)) return fallbackRect(point, origin, editor);
	const range = (point.node.ownerDocument ?? editor.ownerDocument).createRange();
	range.setStart(point.node, point.offset);
	range.collapse(true);
	const r = range.getBoundingClientRect();
	return r.width || r.height ? toRect(r, origin) : fallbackRect(point, origin, editor);
};

/** A bar beside `ids`' own rows (a block's children excluded), relative to `origin`. */
const blockBar = (edytor: Edytor, ids: string[], origin: DOMRect): RemoteSelectionRect | null => {
	let [top, bottom, left] = [Infinity, -Infinity, Infinity];
	for (const id of ids) {
		const node = edytor.idToBlock.get(id)?.node;
		if (!node) continue;
		const r = node.getBoundingClientRect();
		const ch = node.querySelector(':scope > [data-edytor-children]');
		[top, bottom, left] = [
			Math.min(top, r.top),
			Math.max(bottom, ch ? ch.getBoundingClientRect().top : r.bottom),
			Math.min(left, r.left)
		];
	}
	return top === Infinity
		? null
		: toRect({ left: left - 6, top, width: 2, height: bottom - top }, origin);
};

/** The peers' carets, ranges and block bars, relative to the overlay's `origin`. */
export const getRenderedRemoteSelections = (
	edytor: Edytor,
	origin: DOMRect
): RenderedRemoteSelection[] => {
	const editor = edytor.node;
	if (!editor) return [];
	type Entry = {
		clientId: number;
		user: EdytorAwarenessUser;
		ids?: string[];
		sel?: { collapsed: boolean; reversed: boolean; start: DomPoint; end: DomPoint };
	};
	const found: Entry[] = [];
	for (const [clientId, state] of edytor.awareness.getStates()) {
		if (clientId === edytor.doc.clientID) continue;
		const resolved = resolvePeerSelection(edytor, state);
		if (!resolved) continue;
		const u = isRecord(state) && isRecord(state.user) ? state.user : {};
		const user: EdytorAwarenessUser = {
			name: typeof u.name === 'string' ? u.name : undefined,
			color: typeof u.color === 'string' ? u.color : undefined
		};
		if ('blocks' in resolved) found.push({ clientId, user, ids: resolved.blocks });
		else {
			const [start, end] = [findDomPoint(resolved.start), findDomPoint(resolved.end)];
			if (start && end)
				found.push({
					clientId,
					user,
					sel: { collapsed: resolved.collapsed, reversed: resolved.reversed, start, end }
				});
		}
	}
	const out: RenderedRemoteSelection[] = [];
	for (const { clientId, user, ids, sel } of found) {
		const base = { clientId, color: normalizeColor(user.color), label: user.name ?? null };
		if (ids) {
			const cursor = blockBar(edytor, ids, origin);
			if (cursor) out.push({ ...base, cursor, rects: [], block: true });
		} else if (sel)
			out.push({
				...base,
				cursor: getCaretRect(sel.reversed ? sel.start : sel.end, origin, editor),
				rects: sel.collapsed ? [] : getSelectionRects(sel.start, sel.end, origin, editor)
			});
	}
	return out;
};
