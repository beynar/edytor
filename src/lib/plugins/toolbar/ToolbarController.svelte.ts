import type { Attachment } from 'svelte/attachments';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { EdytorSelection } from '$lib/selection/selection.svelte.js';
import type { SelectionValue } from '$lib/session/selection.js';
import { isRecord, type SerializableContent } from '$lib/utils/json.js';
import {
	linkAt,
	openLink,
	richTextOperations,
	type LinkRun,
	type RichTextMark
} from '$lib/plugins/richtext/richTextOperations.js';
import { selectedTextSpans } from '$lib/selection/visibility.js';
import {
	getYIndex,
	SUGGESTION,
	SYNTHETIC_TEXT_OVERLAY_SELECTOR
} from '$lib/selection/selection.utils.js';
import type { Text } from '$lib/text/text.svelte.js';
import { convertBlocks, convertibleKinds, rowOf, type KindRow } from '$lib/kinds.js';
import { getSelectionBlocks } from '$lib/selection/replaceSelection.js';
import { elAnchor, focusEl, identify, isRtl, virtualAnchor } from '../chrome.js';
import { all, listen } from '$lib/utils/listen.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { keysOf } from '../list.svelte.js';

const STOPS = 'button:not([disabled]), input:not([disabled]), select:not([disabled])';

const getLinkHref = (value: SerializableContent | undefined) =>
	isRecord(value) && typeof value.href === 'string' ? value.href : null;

export const createToolbarController = (edytor: Edytor) => {
	let shown = $state(false);
	let linkUrl = $state('');
	let panel = $state<null | 'turn' | 'link' | 'color'>(null);
	let hovered = $state.raw<HTMLAnchorElement | null>(null);
	let snapshot: SelectionValue | null = null;
	let lastRect: DOMRect | null = null;
	let restoring = false;
	let focusField = false;
	let activeStop: string | number = 0;

	const ops = richTextOperations(edytor);
	const isVisible = () => shown && !edytor.readonly;
	const barId = () => edytor.popups.idOf('toolbar');
	const linkFieldId = () => edytor.popups.idOf('toolbar-link');

	const restoreSelection = (s: SelectionValue) => {
		restoring = true;
		try {
			edytor.selection.select(s);
		} finally {
			restoring = false;
		}
	};

	const runWithSelection = (cb: () => void) => {
		if (!isVisible() || !snapshot) return;
		const s = snapshot;
		restoreSelection(s);
		cb();
		restoreSelection(s);
	};

	const canShow = (sel: EdytorSelection) => {
		const { projection: p, selectedBlocks, selectedInlineBlock } = sel;
		const r = sel.textRange();
		return (
			!p.isCollapsed &&
			Boolean(r.startText && r.endText && r.texts.length) &&
			!selectedBlocks.size &&
			!selectedInlineBlock.size &&
			!p.voidRoot &&
			!p.islandRoot
		);
	};

	const getSelectedLinkUrl = () => {
		for (const { text, start, end } of selectedTextSpans(edytor))
			for (const seg of text.getMarksAtRange(start, end)) {
				const href = getLinkHref(seg.marks?.link);
				if (href) return href;
			}
		return '';
	};

	const updateFromSelection = (sel = edytor.selection) => {
		if (!canShow(sel)) {
			shown = false;
			linkUrl = '';
			panel = null;
			snapshot = null;
			lastRect = null;
			return;
		}
		shown = true;
		if (!restoring) linkUrl = getSelectedLinkUrl();
		snapshot = sel.value.kind === 'text' ? sel.value : null;
	};

	const openPanel = () => {
		updateFromSelection();
		if (!isVisible()) return false;
		panel = 'link';
		return (focusField = true);
	};

	const closePanel = (focus = false) => {
		panel = null;
		const s = snapshot;
		if (!focus || edytor.readonly) return;
		takeKeys(edytor);
		if (s) restoreSelection(s);
	};
	const release = () => {
		const s = snapshot;
		panel = null;
		if (s) restoreSelection(s);
		takeKeys(edytor);
	};

	const removeLink = () =>
		runWithSelection(() => {
			ops.removeLinkAtRange();
			linkUrl = '';
		});

	const applyLink = () => {
		const href = linkUrl.trim();
		if (!href) removeLink();
		else
			runWithSelection(() => {
				ops.setLinkAtRange({ href });
				linkUrl = href;
			});
	};

	const takeFieldFocus = () => {
		const f = focusField;
		focusField = false;
		return f;
	};

	const hover = (a: HTMLAnchorElement | null) => {
		if (hovered === a) return;
		hovered = a;
		edytor.overlay.invalidate();
	};

	const hoveredLink = (): (LinkRun & { text: Text }) | null => {
		const a = hovered;
		if (!a?.isConnected || a.closest(`${SUGGESTION}, ${SYNTHETIC_TEXT_OVERLAY_SELECTOR}`))
			return null;
		const text = edytor.selection.getTextOfNode(a);
		const leaf = a.ownerDocument.createTreeWalker(a, NodeFilter.SHOW_TEXT).nextNode();
		if (!text?.node || !leaf || !text.node.contains(a)) return null;
		const run = linkAt(text, getYIndex(text, leaf, 0));
		return run && { ...run, text };
	};

	const popup: Attachment<HTMLElement> = (node) => {
		const id = barId();
		identify(node, id, 'toolbar');
		node.setAttribute('data-edytor-toolbar-bar', '');
		edytor.popups.set('toolbar', { id, keys: 'Alt+F10' });
		return () => edytor.popups.set('toolbar', null);
	};

	const keys: Attachment<HTMLElement> = (node) => {
		const stops = () => [...node.querySelectorAll<HTMLElement>(STOPS)];
		const keyOf = (s: HTMLElement, at: number) => s.dataset.stop ?? at;
		const rove = () => {
			const list = stops();
			const at = list.findIndex((s, i) => keyOf(s, i) === activeStop);
			list.forEach((s, i) => (s.tabIndex = i === Math.max(0, at) ? 0 : -1));
		};
		rove();
		return all(
			listen(node, 'focusin', (e: FocusEvent) => {
				const list = stops();
				const at = list.indexOf(e.target as HTMLElement);
				if (at === -1) return;
				activeStop = keyOf(list[at]!, at);
				rove();
			}),
			listen(node, 'keydown', (e: KeyboardEvent) => {
				e.stopPropagation();
				if (e.defaultPrevented) return;
				const list = stops();
				const at = list.indexOf(e.target as HTMLElement);
				const step =
					(e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0) * (isRtl(node) ? -1 : 1);
				const next = step
					? (at + step + list.length) % list.length
					: e.key === 'Home'
						? 0
						: e.key === 'End'
							? list.length - 1
							: undefined;
				if (e.key === 'Escape') {
					e.preventDefault();
					release();
				} else if (next !== undefined && at !== -1) {
					e.preventDefault();
					list[next]?.focus();
				}
			})
		);
	};

	const linkField: Attachment<HTMLInputElement> = (node) => {
		node.id = linkFieldId();
		if (takeFieldFocus()) focusEl(node);
		return listen(
			node,
			'keydown',
			keysOf({
				Enter: () => {
					applyLink();
					closePanel(true);
				},
				Escape: () => closePanel(true)
			})
		);
	};

	return {
		get linkUrl() {
			return linkUrl;
		},
		set linkUrl(v: string) {
			linkUrl = v;
		},
		get panel() {
			return panel;
		},
		set panel(v) {
			panel = v;
		},
		get hovered() {
			return hovered;
		},
		set hovered(v) {
			hovered = v;
		},
		get isVisible() {
			return isVisible();
		},
		get barId() {
			return barId();
		},
		get linkFieldId() {
			return linkFieldId();
		},
		popup,
		keys,
		linkField,
		release,
		updateFromSelection,
		setLinkUrl: (v: string) => {
			linkUrl = v;
		},
		get marks() {
			return [...edytor.marks].flatMap(([mark, { toolbar }]) =>
				toolbar ? [{ mark, ...toolbar }] : []
			);
		},
		isActive: (mark: string) => {
			const runs = selectedTextSpans(edytor)
				.flatMap(({ text, start, end }) => text.getMarksAtRange(start, end))
				.filter((r) => r.text);
			return runs.length > 0 && runs.every((r) => Boolean(r.marks?.[mark]));
		},
		get kinds(): KindRow[] {
			return convertibleKinds(edytor);
		},
		get currentKind(): KindRow | undefined {
			return rowOf(edytor, edytor.selection.textRange().startText?.parent);
		},
		togglePanel: (p: 'turn' | 'link' | 'color') => {
			panel = panel === p ? null : p;
			focusField = panel === 'link';
		},
		takeFieldFocus,
		openLinkPanel: () => {
			const { selection } = edytor;
			const { startText, yStart } = selection.textRange();
			const { isCollapsed, voidRoot, islandRoot } = selection.projection;
			if (selection.value.kind !== 'text' || !startText || voidRoot !== null || islandRoot !== null)
				return false;
			if (isCollapsed) {
				const run = linkAt(startText, yStart - 1) ?? linkAt(startText, yStart);
				if (!run) return false;
				selection.selectText(startText, run.start, startText, run.end);
			}
			return openPanel();
		},
		closePanel,
		get card() {
			return hovered !== null && !edytor.readonly;
		},
		get hoveredHref() {
			return hovered?.getAttribute('href') ?? '';
		},
		anchor: virtualAnchor(
			() => {
				const editor = edytor.node;
				const sel = editor?.ownerDocument.getSelection();
				if (sel?.rangeCount && editor?.contains(sel.anchorNode)) {
					const r = sel.getRangeAt(0).getBoundingClientRect();
					return (lastRect = r.width || r.height ? r : (lastRect ?? r));
				}
				return lastRect;
			},
			() => edytor.node
		),
		cardAnchor: elAnchor(() => hovered),
		hover,
		openHovered: () => {
			const href = hovered?.getAttribute('href') ?? '';
			if (href) openLink(href, edytor.node?.ownerDocument.defaultView ?? null);
		},
		editHovered: () => {
			const link = hoveredLink();
			hover(null);
			if (!link) return;
			edytor.selection.selectText(link.text, link.start, link.text, link.end);
			openPanel();
		},
		removeHovered: () => {
			const link = hoveredLink();
			hover(null);
			if (link) ops.unlinkText(link.text, link.start, link.end);
		},
		turnInto: (kind: KindRow) => {
			panel = null;
			runWithSelection(() => convertBlocks(edytor, getSelectionBlocks(edytor), kind));
		},
		setColor: (mark: 'color' | 'highlight', value: string | null) => {
			panel = null;
			runWithSelection(() =>
				value ? ops.setMarkValueAtRange(mark, value) : ops.removeMarkAtRange(mark)
			);
		},
		toggleMark: (mark: string) => {
			const run = edytor.marks.get(mark)?.toolbar?.run;
			if (run) return run(edytor);
			runWithSelection(() => ops.setMarkAtRange(mark as RichTextMark));
		},
		applyLink,
		removeLink
	};
};

export type ToolbarController = ReturnType<typeof createToolbarController>;
