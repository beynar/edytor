import { portsOf } from '../core/local.js';
import type { Editor, Plugin, Tx } from '../core/types.js';
import { announcerLabels } from '../labels.js';

export type AnnouncerLabels = {
	readonly blockTypeChanged?: (type: string) => string;
	readonly undo?: string;
	readonly redo?: string;
	readonly rowAdded?: string;
	readonly rowDeleted?: string;
	readonly columnAdded?: string;
	readonly columnDeleted?: string;
};

export type AnnouncerOptions = {
	/** Custom announcement strings (merged with English defaults). */
	readonly labels?: AnnouncerLabels;
	/** Optional container for the live region (defaults to `document.body`). */
	readonly container?: HTMLElement | null;
	/** Live region politeness (`'polite'` by default). */
	readonly politeness?: 'polite' | 'assertive';
};

const SR_ONLY =
	'position:fixed;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';

/** Announce a status message through the editor's mounted `announcerPlugin` live region. */
export const announce = (editor: Editor, message: string): void => {
	(portsOf(editor).announce as ((msg: string) => void) | undefined)?.(message);
};

const describeTx = (tx: Tx, labels: Required<AnnouncerLabels>): string | null => {
	for (const op of tx.ops) {
		if (op.op === 'patch' && op.target !== null && op.type !== undefined) {
			if (tx.doc.block(op.target)?.type !== op.type) return labels.blockTypeChanged(op.type);
		} else if (op.op === 'insert' && op.parent !== null) {
			const parentType = tx.doc.block(op.parent)?.type;
			if (parentType === 'table' && op.blocks.some((b) => b.type === 'tableRow'))
				return labels.rowAdded;
			if (parentType === 'tableRow' && op.blocks.some((b) => b.type === 'tableCell'))
				return labels.columnAdded;
		} else if (op.op === 'remove') {
			if (op.ids.some((id) => tx.doc.block(id)?.type === 'tableRow')) return labels.rowDeleted;
			if (op.ids.some((id) => tx.doc.block(id)?.type === 'tableCell')) return labels.columnDeleted;
		}
	}
	return null;
};

type HistoryTracker = {
	dir: 'undo' | 'redo' | null;
	refs: number;
	origUndo: Editor['backend']['undo'];
	origRedo: Editor['backend']['redo'];
};

const retainHistoryTracker = (backend: Editor['backend']): HistoryTracker => {
	const bp = portsOf(backend);
	let tracker = bp.announcerHist as HistoryTracker | undefined;
	if (!tracker) {
		const origUndo = backend.undo;
		const origRedo = backend.redo;
		const t: HistoryTracker = { dir: null, refs: 0, origUndo, origRedo };
		backend.undo = () => {
			t.dir = 'undo';
			try {
				return origUndo();
			} finally {
				t.dir = null;
			}
		};
		backend.redo = () => {
			t.dir = 'redo';
			try {
				return origRedo();
			} finally {
				t.dir = null;
			}
		};
		bp.announcerHist = tracker = t;
	}
	tracker.refs++;
	return tracker;
};

const releaseHistoryTracker = (backend: Editor['backend'], tracker: HistoryTracker): void => {
	if (--tracker.refs > 0) return;
	backend.undo = tracker.origUndo;
	backend.redo = tracker.origRedo;
	const bp = portsOf(backend);
	if (bp.announcerHist === tracker) delete bp.announcerHist;
};

const mergeLabels = (overrides?: AnnouncerLabels): Required<AnnouncerLabels> => {
	const out: Record<string, unknown> = { ...announcerLabels };
	if (overrides) {
		for (const [k, v] of Object.entries(overrides)) if (v !== undefined) out[k] = v;
	}
	return out as Required<AnnouncerLabels>;
};

/**
 * Screen-reader live region announcer plugin: mounts a visually hidden
 * `aria-live="polite"` status node and announces local structural edits and history steps.
 */
export const announcerPlugin =
	(options: AnnouncerOptions = {}): Plugin =>
	(editor) => {
		const labels = mergeLabels(options.labels);
		const host = options.container ?? (typeof document !== 'undefined' ? document.body : null);
		let el: HTMLDivElement | null = null;
		if (host) {
			el = host.ownerDocument.createElement('div');
			el.setAttribute('role', 'status');
			el.setAttribute('aria-live', options.politeness ?? 'polite');
			el.setAttribute('aria-atomic', 'true');
			el.setAttribute('data-edytor-announcer', '');
			el.style.cssText = SR_ONLY;
			host.appendChild(el);
		}

		const say = (message: string) => {
			if (!el || !message) return;
			if (el.textContent === message) {
				el.textContent = '';
				void el.offsetHeight;
			}
			el.textContent = message;
		};

		const ports = portsOf(editor);
		ports.announce = say;

		let pending: string | null = null;
		const { backend } = editor;
		const tracker = retainHistoryTracker(backend);

		return {
			onBeforeCommit: (tx) => {
				pending = describeTx(tx, labels);
			},
			onChange: (change) => {
				if (!change.local) return;
				if (change.history) {
					pending = null;
					say(tracker.dir === 'redo' ? labels.redo : labels.undo);
					return;
				}
				if (pending) {
					const msg = pending;
					pending = null;
					say(msg);
				}
			},
			onDestroy: () => {
				releaseHistoryTracker(backend, tracker);
				if (ports.announce === say) delete ports.announce;
				el?.remove();
				el = null;
				pending = null;
			}
		};
	};
