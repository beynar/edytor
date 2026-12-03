import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Commands } from '$lib/plugins.js';
import type { DocAnchor } from '$lib/crdt/index.js';
import type { Prepared } from '$lib/crdt/edytor-doc.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { CommandResult } from '$lib/session/commands.js';
import { marksForInsertion } from '$lib/session/editing/text.js';
import { showText } from '../planned.js';
import { findMatches, type FindMatch } from './search.js';
import { listen } from '$lib/utils/listen.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { keysOf } from '../list.svelte.js';
import { virtualAnchor } from '../chrome.js';

export type ReplaceMatches = Commands['replaceMatches'];

export const createFindController = (edytor: Edytor) => {
	let isOpen = $state(false);
	let replacement = $state('');
	let query = $state('');
	let caseSensitive = $state(false);
	let revision = $state(0);
	let at = $state.raw<DocAnchor | null>(null);
	let off: (() => void) | null = null;
	let fieldNode: HTMLInputElement | null = null;

	const matches: FindMatch[] = $derived.by(() => {
		void revision;
		return isOpen ? findMatches(edytor, query, { caseSensitive }) : [];
	});

	const current: number = $derived.by(() => {
		if (!matches.length) return -1;
		const pos = at && edytor.facade.resolveAnchor(at);
		if (!pos) return 0;
		const { compare } = edytor.facade;
		const i = matches.findIndex(
			(m) =>
				(m.block === pos.blockId && m.offset >= pos.offset) ||
				(m.block !== pos.blockId && compare(m.block, pos.blockId) > 0)
		);
		return Math.max(i, 0);
	});

	const show = () => {
		const m = matches[current];
		if (m) showText(edytor, m.block, m.offset);
		edytor.overlay.invalidate();
	};

	const focus = () => {
		if (!isOpen || !fieldNode) return;
		fieldNode.focus();
		fieldNode.select();
	};

	const step = (by: 1 | -1) => {
		if (!matches.length) return;
		const m = matches[(current + by + matches.length) % matches.length]!;
		at = edytor.facade.anchorAt(m.block, m.offset, 'right');
		show();
	};

	const doReplace = (list: FindMatch[]): CommandResult['status'] => {
		const { facade, idToBlock } = edytor;
		if (!list.length) return 'noop';
		const prepare = (p: ReplaceMatches): Prepared =>
			facade.compose(
				...[...p.matches].reverse().flatMap(({ block, offset, length }) => {
					const hit = idToBlock.get(block)?.textAtOffset(offset);
					const marks = hit
						? marksForInsertion(hit.text, hit.offset, {
								replaced: hit.text.getMarksAtRange(hit.offset, hit.offset + length)
							})
						: undefined;
					return [
						facade.prepare.deleteText(block, offset, length),
						facade.prepare.insertText(block, offset, p.replacement, marks)
					];
				})
			);
		return edytor.dispatcher.plan(
			'replaceMatches',
			{ matches: list, replacement },
			prepare,
			idToBlock.get(list[0]!.block)
		).status;
	};

	const close = ({ select = true }: { select?: boolean } = {}) => {
		if (!isOpen) return;
		const m = matches[current];
		isOpen = false;
		off?.();
		off = null;
		if (!select) return;
		const b = m && edytor.idToBlock.get(m.block);
		const s = b?.textAtOffset(m!.offset);
		const e = b?.textAtOffset(m!.offset + m!.length);
		if (s && e) edytor.selection.selectText(s.text, s.offset, e.text, e.offset);
		takeKeys(edytor);
	};

	const next = () => step(1);
	const previous = () => step(-1);
	const replace = (): CommandResult['status'] => {
		const m = matches[current];
		if (!m) return 'noop';
		const status = doReplace([m]);
		if (status === 'applied') {
			at = edytor.facade.anchorAt(m.block, m.offset + replacement.length, 'left');
			show();
		}
		return status;
	};

	const bindKeys = (node: HTMLInputElement, isQuery: boolean) => {
		const select = (e: KeyboardEvent) =>
			isQuery && (edytor.keymap.isMac ? e.metaKey : e.ctrlKey) && node.select();
		return listen(
			node,
			'keydown',
			keysOf({
				Enter: (e) => (isQuery ? (e.shiftKey ? previous : next) : replace)(),
				Escape: () => close(),
				f: select,
				F: select
			})
		);
	};

	return {
		anchor: virtualAnchor(
			() => edytor.node?.getBoundingClientRect(),
			() => edytor.node
		),
		get isOpen() {
			return isOpen;
		},
		set isOpen(v) {
			isOpen = v;
		},
		get replacement() {
			return replacement;
		},
		set replacement(v) {
			replacement = v;
		},
		get query() {
			return query;
		},
		set query(v: string) {
			query = v;
			show();
		},
		get caseSensitive() {
			return caseSensitive;
		},
		set caseSensitive(v: boolean) {
			caseSensitive = v;
			show();
		},
		get matches() {
			return matches;
		},
		get current() {
			return current;
		},
		get canReplace() {
			return edytor.dispatcher.permits();
		},
		open: (q?: string) => {
			if (!isOpen || q !== undefined) {
				const { startText, yStart } = edytor.selection.textRange();
				at = startText?.isInDocument
					? edytor.facade.anchorAt(startText.blockId, startText.segStart + yStart, 'right')
					: null;
			}
			if (!isOpen) {
				off = edytor.facade.onChange(() => revision++);
				isOpen = true;
			}
			if (q !== undefined) query = q;
			show();
			focus();
		},
		close,
		next,
		previous,
		replace,
		replaceAll: () => doReplace(matches),
		field: ((node) =>
			untrack(() => {
				fieldNode = node;
				focus();
				const unbind = bindKeys(node, true);
				return () => {
					unbind();
					if (fieldNode === node) fieldNode = null;
				};
			})) as Attachment<HTMLInputElement>,
		replaceField: ((node) => bindKeys(node, false)) as Attachment<HTMLInputElement>,
		destroy: () => close({ select: false })
	};
};

export type FindController = ReturnType<typeof createFindController>;
