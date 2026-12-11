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

/**
 * Screen-reader live region announcer plugin: mounts a visually hidden
 * `aria-live="polite"` status node and announces local structural edits and history steps.
 */
export const announcerPlugin =
	(options: AnnouncerOptions = {}): Plugin =>
	(editor) => {
		const labels: Required<AnnouncerLabels> = { ...announcerLabels, ...options.labels };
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
		let historyDir: 'undo' | 'redo' | null = null;

		const { backend } = editor;
		const origUndo = backend.undo;
		const origRedo = backend.redo;
		backend.undo = () => {
			historyDir = 'undo';
			try {
				return origUndo();
			} finally {
				historyDir = null;
			}
		};
		backend.redo = () => {
			historyDir = 'redo';
			try {
				return origRedo();
			} finally {
				historyDir = null;
			}
		};

		return {
			onBeforeCommit: (tx) => {
				pending = describeTx(tx, labels);
			},
			onChange: (change) => {
				if (!change.local) return;
				if (change.history) {
					pending = null;
					say(historyDir === 'redo' ? labels.redo : labels.undo);
					return;
				}
				if (pending) {
					const msg = pending;
					pending = null;
					say(msg);
				}
			},
			onDestroy: () => {
				backend.undo = origUndo;
				backend.redo = origRedo;
				if (ports.announce === say) delete ports.announce;
				el?.remove();
				el = null;
				pending = null;
			}
		};
	};
