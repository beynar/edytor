import { comparePoint } from '../core/selection.js';
import type { BlockId, Editor } from '../core/types.js';
import type { PresenceHandle } from '../crdt/v9/presence.js';
import { pointToDom } from './domSelection.js';

export type RemoteCaretsHandle = {
	update(): void;
	destroy(): void;
};

const DEFAULT_HEIGHT = 18;
const ABS = 'position:absolute;pointer-events:none;';
const SAFE_HEX_COLOR_RE = /^#[0-9a-f]{3,8}$/i;
const safePeerColor = (color: unknown): string =>
	typeof color === 'string' && SAFE_HEX_COLOR_RE.test(color) ? color : '#3b82f6';

/**
 * Lightweight imperative remote-carets DOM overlay.
 * Mounts an `aria-hidden`, `pointer-events: none` layer positioned relative to `host`
 * (as a sibling when `host` is the contentEditable `[data-edytor]` node so the
 * block renderer never clears it or triggers its MutationObserver).
 */
export const mountRemoteCarets = (
	editor: Editor,
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined,
	presence: PresenceHandle
): RemoteCaretsHandle => {
	const doc = host.ownerDocument;
	const win = doc.defaultView;
	const overlay = doc.createElement('div');
	overlay.setAttribute('aria-hidden', 'true');
	overlay.setAttribute('data-edytor-remote-carets', '');
	overlay.style.cssText = `${ABS}top:0;left:0;width:0;height:0;z-index:20;overflow:visible;`;

	const attachOverlay = () => {
		if (host.hasAttribute('data-edytor')) {
			if (host.parentElement) host.after(overlay);
		} else {
			host.appendChild(overlay);
		}
	};
	attachOverlay();

	let destroyed = false;

	const update = () => {
		if (destroyed) return;
		if (!overlay.isConnected) attachOverlay();

		const peers = presence.peers();
		if (!peers.length) {
			overlay.replaceChildren();
			return;
		}

		const origin = overlay.getBoundingClientRect?.() ?? { left: 0, top: 0 };
		const frag = doc.createDocumentFragment();

		for (const peer of peers) {
			const sel = peer.selection;
			if (!sel) continue;
			const domFocus = pointToDom(contentOf, sel.focus);
			if (!domFocus) continue;
			const domAnchor = pointToDom(contentOf, sel.anchor);

			const collapsed =
				sel.anchor.block === sel.focus.block && sel.anchor.offset === sel.focus.offset;
			const color = safePeerColor(peer.color);

			if (!collapsed && domAnchor) {
				const forward = comparePoint(editor.doc, sel.anchor, sel.focus) <= 0;
				const startDom = forward ? domAnchor : domFocus;
				const endDom = forward ? domFocus : domAnchor;
				try {
					const range = doc.createRange();
					range.setStart(startDom.node, startDom.offset);
					range.setEnd(endDom.node, endDom.offset);
					for (const r of range.getClientRects?.() ?? []) {
						if (r.width <= 0 && r.height <= 0) continue;
						const selEl = doc.createElement('span');
						selEl.setAttribute('data-edytor-remote-selection', String(peer.clientId));
						selEl.style.cssText = `${ABS}left:${r.left - origin.left}px;top:${r.top - origin.top}px;width:${r.width}px;height:${r.height}px;opacity:0.22;border-radius:2px;`;
						selEl.style.background = color;
						frag.appendChild(selEl);
					}
				} catch {
					// Detached DOM boundary during transient render
				}
			}

			let left = 0;
			let top = 0;
			let height = DEFAULT_HEIGHT;
			try {
				const r = doc.createRange();
				r.setStart(domFocus.node, domFocus.offset);
				r.collapse(true);
				const rects = r.getClientRects?.();
				const cr = rects?.length ? rects[0]! : r.getBoundingClientRect?.();
				const box =
					cr && (cr.width > 0 || cr.height > 0)
						? cr
						: contentOf(sel.focus.block)?.getBoundingClientRect?.();
				if (box && (box.width > 0 || box.height > 0)) {
					left = box.left - origin.left;
					top = box.top - origin.top;
					height = box.height || DEFAULT_HEIGHT;
				}
			} catch {
				// Graceful fallback when layout rects are unavailable (e.g. jsdom)
			}

			const caretEl = doc.createElement('span');
			caretEl.setAttribute('data-edytor-remote-caret', String(peer.clientId));
			caretEl.setAttribute('data-edytor-peer-name', peer.name);
			caretEl.style.cssText = `${ABS}left:${left}px;top:${top}px;width:2px;height:${height}px;`;
			caretEl.style.background = color;

			if (peer.name) {
				const labelEl = doc.createElement('span');
				labelEl.setAttribute('data-edytor-remote-label', '');
				labelEl.textContent = peer.name;
				labelEl.style.cssText =
					`${ABS}left:-1px;bottom:100%;padding:1px 5px;border-radius:3px 3px 3px 0;` +
					'color:#fff;font-size:11px;line-height:1.3;font-weight:500;white-space:nowrap;user-select:none;';
				labelEl.style.background = color;
				caretEl.appendChild(labelEl);
			}

			frag.appendChild(caretEl);
		}

		overlay.replaceChildren(frag);
	};

	const offPresence = presence.subscribe(update);
	const offChange = editor.onChange(update);
	host.addEventListener('scroll', update, { passive: true });
	win?.addEventListener('resize', update, { passive: true });
	update();

	return {
		update,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			offPresence();
			offChange();
			host.removeEventListener('scroll', update);
			win?.removeEventListener('resize', update);
			overlay.remove();
		}
	};
};
