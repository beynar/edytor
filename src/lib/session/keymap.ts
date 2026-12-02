import { DEV } from 'esm-env';
import type { Edytor, EdytorOptions } from '$lib/edytor.svelte.js';
import type { InitializedPlugin } from '$lib/plugins.js';
import { vetoable } from '$lib/utils.js';
import { builtInBindings } from './bindings.js';

export type HotKey = (payload: {
	/** The keydown; absent when only the key's input intent arrived (a `beforeinput`). */
	event?: KeyboardEvent;
	edytor: Edytor;
	prevent: (cb?: () => void) => void;
}) => void;

type Chars<S extends string, Acc = never> = S extends `${infer C}${infer R}`
	? Chars<R, Acc | C>
	: Acc;
/** The one-character keys a chord names: `KeyboardEvent.key`, lower case. */
const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789`~!@#$%^&*()-_=+[]{}\\|;:\'",.<>/?';
// prettier-ignore
const NAMED = ['arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'tab', 'enter', 'backspace', 'delete', 'space', 'escape', 'home', 'end', 'pageup', 'pagedown', 'insert', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'] as const;
/** A key a chord names: a one-character key or a named one, lower case. */
export type Key = Chars<typeof CHARS> | (typeof NAMED)[number];
/** A chord's modifier (`mod`: Cmd on Apple platforms, Ctrl elsewhere). */
export type Modifier = 'mod' | 'alt' | 'ctrl' | 'shift';
/** One to three distinct modifiers, in any order. */
export type Modifiers = {
	[A in Modifier]:
		| A
		| {
				[B in Exclude<Modifier, A>]: `${A}+${B}` | `${A}+${B}+${Exclude<Modifier, A | B>}`;
		  }[Exclude<Modifier, A>];
}[Modifier];
/** A chord: a key, after up to three modifiers in any order (matched case-insensitively). */
export type HotKeyCombination = Key | `${Modifiers}+${Key}`;

const MODIFIERS = ['mod', 'alt', 'ctrl', 'shift'];
/** The canonical chord: lower case, modifiers in one order, then the key. */
const chord = (parts: string[]) => {
	const lower = parts.map((p) => p.toLowerCase());
	return [
		...MODIFIERS.filter((m) => lower.includes(m)),
		...lower.filter((p) => p && !MODIFIERS.includes(p))
	].join('+');
};

/**
 * Why a chord never fires (a development hint), or null: a part that is no
 * token a keydown's chord can carry (`#chordOf`); a character Shift types
 * needs `shift` (`mod+shift+?`), Shift turns a key into another character
 * (`shift+/` arrives as `?`: US-layout keys, a keydown reports the
 * character typed; the numeric keypad types `+` and `*` unshifted), and on
 * macOS Option with a character types text (`alt+b` is `∫`) unless `mod` or
 * `ctrl` holds.
 */
const silent = (parts: string[]) => {
	const lower = parts.map((p) => p.toLowerCase());
	const tokens = new Set<string>([...MODIFIERS, ...CHARS, ...NAMED]);
	const dead = lower.find((p) => !tokens.has(p));
	if (dead !== undefined)
		return `"${parts[lower.indexOf(dead)]}" is neither a modifier (mod, alt, ctrl, shift) nor a key name`;
	const key = lower.find((p) => !MODIFIERS.includes(p)) ?? '';
	const has = (m: string) => lower.includes(m);
	const [base, shift] = ["`1234567890-=[]\\;',./", '~!@#$%^&*()_+{}|:"<>?'];
	if (!has('shift') && key && shift.includes(key) && !'+*'.includes(key))
		return `"${key}" is typed with Shift: bind "${chord([...lower, 'shift'])}"`;
	const shifted = key && shift[base.indexOf(key)];
	if (has('shift') && shifted)
		return `Shift turns "${key}" into "${shifted}": bind "${chord([...lower.filter((p) => p !== key), shifted])}"`;
	if (has('alt') && !has('mod') && !has('ctrl') && key.length === 1)
		return `on macOS, Option+${key} types a character; add mod`;
	return null;
};

/** AltGr (Windows Ctrl+Alt, `AltGraph`) and dead keys compose text: never a binding. */
const composesText = (e: KeyboardEvent) =>
	e.key === 'AltGraph' || e.key === 'Dead' || e.getModifierState?.('AltGraph') === true;

/**
 * Non-Latin layouts: a command chord whose produced key is non-ASCII retries
 * with the US-layout key of its physical `event.code` (Mod+Б is Mod+B). ASCII
 * keys keep the produced letter (Dvorak), modifier-less keys are text, and
 * Ctrl+Alt is AltGr.
 */
const layoutKey = (e: KeyboardEvent) =>
	e.key.length === 1 &&
	e.key.charCodeAt(0) >= 128 &&
	(e.ctrlKey || e.metaKey) &&
	!(e.ctrlKey && e.altKey) &&
	/^(Key[A-Z]|Digit\d)$/.test(e.code)
		? e.code.at(-1)!.toLowerCase()
		: null;

export class Keymap {
	/** The chord the last keydown offered and nobody claimed, until the next `beforeinput`. */
	offered: string | null = null;
	get isMac() {
		return typeof window != 'undefined' && /Mac|iPod|iPhone|iPad/.test(window.navigator.platform);
	}
	/** Offer a keydown to its bindings (the produced key first, then the layout key). */
	handle!: (event: KeyboardEvent) => boolean;
	/** Run `chord`'s bindings in precedence order until one claims it. */
	run!: (chord: string, event?: KeyboardEvent) => boolean;

	constructor(
		edytor: Edytor,
		consumer: EdytorOptions['hotkeys'] = {},
		plugins: InitializedPlugin[] = []
	) {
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
		const chordOf = (e: KeyboardEvent, key = e.key === ' ' ? 'space' : e.key.toLowerCase()) => {
			const back = key === 'iso_left_tab' || key === 'backtab';
			const mac = this.isMac;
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
					() => {
						claimed = true;
						event?.preventDefault();
						event?.stopPropagation();
					}
				);
			return claimed;
		};
		this.run = run;
		this.handle = (e: KeyboardEvent): boolean => {
			if (composesText(e)) return false;
			const fb = layoutKey(e);
			const chords = fb ? [chordOf(e), chordOf(e, fb)] : [chordOf(e)];
			this.offered = chords[0]!;
			const claimed = chords.some((at) => run(at, e));
			if (claimed) this.offered = null;
			return claimed;
		};
	}
}
