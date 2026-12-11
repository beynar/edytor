import type { Editor } from '../core/types.js';

export type PluginKey<T> = {
	readonly name: string;
	get(editor: Editor): T | undefined;
	set(editor: Editor, value: T): T;
	update(editor: Editor, fn: (prev: T | undefined) => T): T;
	delete(editor: Editor): boolean;
	subscribe(editor: Editor, fn: (value: T | undefined) => void): () => void;
};

type Slot<T> = {
	has: boolean;
	value: T | undefined;
	subs: Set<(value: T | undefined) => void>;
};

/**
 * Typed per-editor plugin state backed by a `WeakMap<Editor, ...>` so state is
 * automatically garbage-collected with the editor and isolated across instances.
 */
export const pluginKey = <T>(name = 'plugin'): PluginKey<T> => {
	const store = new WeakMap<Editor, Slot<T>>();
	const slotOf = (editor: Editor): Slot<T> =>
		store.get(editor) ??
		store.set(editor, { has: false, value: undefined, subs: new Set() }).get(editor)!;

	const key: PluginKey<T> = {
		name,
		get: (editor) => store.get(editor)?.value,
		set: (editor, value) => {
			const slot = slotOf(editor);
			slot.has = true;
			slot.value = value;
			for (const fn of slot.subs) fn(value);
			return value;
		},
		update: (editor, fn) => key.set(editor, fn(key.get(editor))),
		delete: (editor) => {
			const slot = store.get(editor);
			if (!slot?.has) return false;
			slot.has = false;
			slot.value = undefined;
			if (!slot.subs.size) store.delete(editor);
			else for (const fn of slot.subs) fn(undefined);
			return true;
		},
		subscribe: (editor, fn) => {
			const slot = slotOf(editor);
			slot.subs.add(fn);
			return () => {
				slot.subs.delete(fn);
				if (!slot.has && !slot.subs.size) store.delete(editor);
			};
		}
	};
	return key;
};
