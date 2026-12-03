import { DEV } from 'esm-env';
import type { Edytor, EdytorOptions } from '$lib/edytor.svelte.js';
import type { InitializedPlugin } from '$lib/plugins.js';
import { vetoable } from '$lib/utils.js';
import { builtInBindings } from './bindings.js';

export type HotKey = (payload: {
	event?: KeyboardEvent;
	edytor: Edytor;
	prevent: (cb?: () => void) => void;
}) => void;

type Chars<S extends string, Acc = never> = S extends `${infer C}${infer R}`
	? Chars<R, Acc | C>
	: Acc;
const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789`~!@#$%^&*()-_=+[]{}\\|;:\'",.<>/?';
// prettier-ignore
const NAMED = ['arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'tab', 'enter', 'backspace', 'delete', 'space', 'escape', 'home', 'end', 'pageup', 'pagedown', 'insert', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'] as const;
export type Key = Chars<typeof CHARS> | (typeof NAMED)[number];
export type Modifier = 'mod' | 'alt' | 'ctrl' | 'shift';
export type Modifiers = {
	[A in Modifier]:
		| A
		| {
				[B in Exclude<Modifier, A>]: `${A}+${B}` | `${A}+${B}+${Exclude<Modifier, A | B>}`;
		  }[Exclude<Modifier, A>];
}[Modifier];
export type HotKeyCombination = Key | `${Modifiers}+${Key}`;

const MODS = ['mod', 'alt', 'ctrl', 'shift'];
const chord = (parts: string[]) => {
	const l = parts.map((p) => p.toLowerCase());
	return [...MODS.filter((m) => l.includes(m)), ...l.filter((p) => p && !MODS.includes(p))].join(
		'+'
	);
};

const silent = (parts: string[]) => {
	const l = parts.map((p) => p.toLowerCase());
	const tokens = new Set<string>([...MODS, ...CHARS, ...NAMED]);
	const dead = l.find((p) => !tokens.has(p));
	if (dead !== undefined)
		return `"${parts[l.indexOf(dead)]}" is neither a modifier (mod, alt, ctrl, shift) nor a key name`;
	const key = l.find((p) => !MODS.includes(p)) ?? '';
	const has = (m: string) => l.includes(m);
	const [base, shift] = ["`1234567890-=[]\\;',./", '~!@#$%^&*()_+{}|:"<>?'];
	if (!has('shift') && key && shift.includes(key) && !'+*'.includes(key))
		return `"${key}" is typed with Shift: bind "${chord([...l, 'shift'])}"`;
	const shifted = key && shift[base.indexOf(key)];
	if (has('shift') && shifted)
		return `Shift turns "${key}" into "${shifted}": bind "${chord([...l.filter((p) => p !== key), shifted])}"`;
	if (has('alt') && !has('mod') && !has('ctrl') && key.length === 1)
		return `on macOS, Option+${key} types a character; add mod`;
	return null;
};

const composesText = (e: KeyboardEvent) =>
	e.key === 'AltGraph' || e.key === 'Dead' || e.getModifierState?.('AltGraph') === true;

const layoutKey = (e: KeyboardEvent) =>
	e.key.length === 1 &&
	e.key.charCodeAt(0) >= 128 &&
	(e.ctrlKey || e.metaKey) &&
	!(e.ctrlKey && e.altKey) &&
	/^(Key[A-Z]|Digit\d)$/.test(e.code)
		? e.code.at(-1)!.toLowerCase()
		: null;

export const createKeymap = (
	edytor: Edytor,
	consumer: EdytorOptions['hotkeys'] = {},
	plugins: InitializedPlugin[] = []
) => {
	const table = new Map<string, HotKey[]>();
	for (const rows of [consumer, ...plugins.map((p) => p.hotkeys ?? {}), builtInBindings])
		for (const [keys, binding] of Object.entries(rows ?? {})) {
			if (typeof binding !== 'function') {
				if (DEV) console.warn(`[edytor] hotkey "${keys}" is not a function; it is skipped.`);
				continue;
			}
			const parts = keys.split(/\+(?!$)/);
			const hint = DEV && silent(parts);
			if (hint) console.warn(`[edytor] hotkey "${keys}" never fires: ${hint}.`);
			const at = chord(parts);
			table.set(at, [...(table.get(at) ?? []), binding as HotKey]);
		}
	const isMac = () =>
		typeof window != 'undefined' && /Mac|iPod|iPhone|iPad/.test(window.navigator.platform);
	const chordOf = (e: KeyboardEvent, key = e.key === ' ' ? 'space' : e.key.toLowerCase()) => {
		const back = key === 'iso_left_tab' || key === 'backtab';
		const mac = api.isMac;
		return chord([
			e.metaKey || (e.ctrlKey && !mac) ? 'mod' : '',
			e.altKey ? 'alt' : '',
			e.ctrlKey && mac ? 'ctrl' : '',
			e.shiftKey || back ? 'shift' : '',
			back ? 'tab' : key === 'shift' ? '' : key
		]);
	};
	const run = (at: string, event?: KeyboardEvent): boolean => {
		const bindings = table.get(at);
		let claimed = false;
		if (bindings)
			edytor.dispatcher.scope(
				() => bindings.forEach((b) => vetoable((prevent) => b({ event, edytor, prevent }))),
				() => ((claimed = true), event?.preventDefault(), event?.stopPropagation())
			);
		return claimed;
	};
	const api = {
		offered: null as string | null,
		get isMac() {
			return isMac();
		},
		run,
		handle(e: KeyboardEvent): boolean {
			if (composesText(e)) return false;
			const fb = layoutKey(e);
			const chords = fb ? [chordOf(e), chordOf(e, fb)] : [chordOf(e)];
			api.offered = chords[0]!;
			const claimed = chords.some((at) => run(at, e));
			if (claimed) api.offered = null;
			return claimed;
		}
	};
	return api;
};
export type Keymap = ReturnType<typeof createKeymap>;
