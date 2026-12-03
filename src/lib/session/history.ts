import type { Edytor } from '$lib/edytor.svelte.js';
import { project, sameEnds, textSelection, type SelectionValue } from './selection.js';

type Entry = { before: SelectionValue; after?: SelectionValue };
type StackItem = { meta: Map<string, unknown> };

const KEY = 'edytor:selection';
/** A stack item's last dispatched write was an insertion (`wrote`): typing may continue it. */
const INSERTING = 'edytor:inserting';
const entries = (item: StackItem): Map<unknown, Entry> => {
	let map = item.meta.get(KEY) as Map<unknown, Entry> | undefined;
	if (!map) item.meta.set(KEY, (map = new Map()));
	return map;
};

export const createHistory = (edytor: Edytor) => {
	let start: SelectionValue | null = null;
	let open: { entry: Entry; gesture: number } | null = null;
	let off: (() => void) | null = null;
	let inserting: boolean | null = null;

	const top = () => {
		const item = edytor.undoManager?.undoStack.at(-1) as StackItem | undefined;
		return { item, entry: item && entries(item).get(edytor.transaction) };
	};
	const unbind = () => {
		off?.();
		off = null;
	};
	const run = (command: 'undo' | 'redo'): boolean => {
		const { undoManager: um, transaction: key, selection, facade } = edytor;
		edytor.dataWrites.flush();
		open = null;
		selection.expectHistoryRestore = true;
		let item: StackItem | null;
		try {
			item = (command === 'undo' ? um.undo() : um.redo()) as StackItem | null;
		} finally {
			selection.expectHistoryRestore = false;
		}
		const entry = item && entries(item).get(key);
		const value = command === 'undo' ? entry?.before : entry?.after;
		if (!value) return !!item;
		const follow = facade.followUndo;
		const anchor = value.kind === 'text' ? follow(value.anchor) : null;
		const restored =
			value.kind === 'text'
				? textSelection(anchor!, value.focus === value.anchor ? anchor! : follow(value.focus))
				: value;
		if (restored.kind === 'text' && !project(restored, facade).start) {
			selection.restoreDeadSelectionEndpoints();
			return true;
		}
		selection.commit(restored, 'history');
		return true;
	};

	return {
		bind() {
			unbind();
			const { doc, undoManager: um, transaction: key } = edytor;
			const value = () => edytor.selection.value;
			const begin = () => {
				start = value();
				open = null;
				inserting = null;
			};
			const record = ({ stackItem }: { stackItem: StackItem }) => {
				if (um.undoing || um.redoing) {
					const popped = um.currStackItem as StackItem | null;
					const entry = popped && entries(popped).get(key);
					if (entry) entries(stackItem).set(key, entry);
					return;
				}
				if (inserting !== null) stackItem.meta.set(INSERTING, inserting);
				const map = entries(stackItem);
				const entry = map.get(key) ?? { before: start ?? value() };
				entry.after = value();
				map.set(key, entry);
				open = { entry, gesture: edytor.intentSerial };
			};
			doc.on('beforeTransaction', begin);
			const stop = um.observe(record);
			off = () => {
				doc.off('beforeTransaction', begin);
				stop();
			};
		},
		unbind,
		selected(value: SelectionValue) {
			if (!open) return;
			if (open.gesture === edytor.intentSerial) open.entry.after = value;
			else open = null;
		},
		began(value: SelectionValue) {
			const { entry } = top();
			if (entry) entry.before = value;
		},
		wrote(insertion: boolean) {
			inserting = (inserting ?? true) && insertion;
		},
		continues(value: SelectionValue) {
			const { item, entry } = top();
			const after = entry?.after;
			if (item?.meta.get(INSERTING) !== true || after?.kind !== 'text' || value.kind !== 'text')
				return false;
			const a = project(after, edytor.facade);
			return !!a.start && sameEnds(a, project(value, edytor.facade));
		},
		replay: (command: 'undo' | 'redo'): 'refused' | 'noop' | 'applied' =>
			!edytor.dispatcher.permits() ? 'refused' : run(command) ? 'applied' : 'noop'
	};
};
export type History = ReturnType<typeof createHistory>;
