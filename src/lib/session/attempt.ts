import type { Edytor } from '$lib/edytor.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { BlockMovePosition } from './moves.js';

type Kind = 'text' | 'composition' | 'payload' | 'break' | 'delete' | 'history';
export type IntentRow = {
	kind: Kind;
	/** The key a binding sees when no keydown offered it. */
	key?: string;
	/** A delete whose extent the model computes; a declared range only locates the caret edge. */
	dir?: 'back' | 'fwd';
	/** A delete's unit at a collapsed caret (none: a cut, drag or composition fragment, which deletes nothing there). */
	unit?: 'char' | 'word' | 'soft' | 'hard' | 'line';
	/** Rearrangement text intent (`insertFromYank`, `insertTranspose`): carries no data payload. */
	rearrange?: true;
};
const KEYS: Record<string, string> = {
	insertParagraph: 'enter',
	insertLineBreak: 'shift+enter',
	deleteContentBackward: 'backspace',
	deleteContentForward: 'delete'
};

/** The one inputType → intent table; everything downstream switches on its rows. */
export const INTENTS: Record<string, IntentRow | undefined> = {};
const addIntent = (kind: Kind, types: string, extra?: Partial<IntentRow>) => {
	for (const t of types.split(' ')) INTENTS[t] = { kind, key: KEYS[t], ...extra };
};
addIntent('text', 'insertText insertReplacementText');
addIntent('text', 'insertFromYank insertTranspose', { rearrange: true });
addIntent('composition', 'insertCompositionText insertFromComposition deleteCompositionText');
addIntent('payload', 'insertFromPaste insertFromPasteAsQuotation insertFromDrop');
addIntent('break', 'insertParagraph insertLineBreak');
addIntent('delete', 'deleteByCut deleteByDrag deleteByComposition');
addIntent('delete', 'deleteContent', { unit: 'char' });
addIntent('delete', 'deleteEntireSoftLine', { unit: 'line' });
addIntent('history', 'historyUndo historyRedo');
for (const [part, unit] of [
	['Content', 'char'],
	['Word', 'word'],
	['SoftLine', 'soft'],
	['HardLine', 'hard']
] as const)
	for (const [side, dir] of [
		['Backward', 'back'],
		['Forward', 'fwd']
	] as const)
		addIntent('delete', `delete${part}${side}`, { dir, unit });

export const kindOf = (inputType: string) => INTENTS[inputType]?.kind;

/** The intent a key stands for (Enter, Shift+Enter, Backspace, Delete): the table's `key`, read back. */
export const keyIntentOf = (key: string, shift: boolean) => {
	const name = key.toLowerCase();
	const hotkey = shift && name === 'enter' ? 'shift+enter' : name;
	for (const t in KEYS) if (KEYS[t] === hotkey) return t;
	return null;
};

/**
 * The intent of a reported inputType (misreport overrides): a text insertion
 * of `\n`/`\r` is a line break/paragraph, and a line break the engine reports
 * for a key whose keydown announced another intent is that key's intent
 * (Android Backspace reported as `insertParagraph`).
 */
export const intentOf = (reported: string, data: string | null, keyIntent?: string) => {
	const nl = reported === 'insertText' && (data === '\n' || data === '\r');
	return keyIntent && (nl || kindOf(reported) === 'break')
		? keyIntent
		: nl
			? data === '\n'
				? 'insertLineBreak'
				: 'insertParagraph'
			: reported;
};

/** Nowhere to act: the selection value is `none` and no gesture placed the host's DOM caret. */
export const untargeted = (edytor: Edytor) =>
	edytor.selection.value.kind === 'none' && !edytor.ports.surface.placed();

/**
 * An occurrence with nowhere to act (Notion: typing with no caret does
 * nothing): a text, delete or line-break intent while the selection value is
 * `none` and the host holds no DOM caret a gesture placed
 * (`projector.placed`): none at all (an undo gave back no selection), or the
 * one the browser parked itself (the editor's own focus, `takeKeys`; a key
 * refused before; any key after a history step or a closing menu gave back
 * `none`). Its declared range is never a target then. A block or atom
 * selection is a target (typing replaces it). A composition's target is its
 * session's, fixed at its start (`composition.targetless`: refused there by
 * the same rule, `untargeted`; `projector.park` over a block selection).
 */
export const targetless = (edytor: Edytor, intent: string) => {
	const k = kindOf(intent);
	return k === 'composition'
		? edytor.composition.targetless
		: (k === 'text' || k === 'delete' || k === 'break') && untargeted(edytor);
};

/**
 * The target as a command reads it when the attempt runs: the anchored
 * value, its projection (edges, spans, island and void roots) and its
 * endpoints lowered to text segments (`selection.textRange`), with the
 * mark-edge side the DOM showed a caret with and whether focus is in a
 * void's own field.
 */
const facts = ({ selection }: Edytor) => {
	const projection = selection.projection;
	return {
		target: selection.value,
		...selection.textRange(projection),
		projection,
		isCollapsed: projection.isCollapsed,
		edge: selection.edge,
		isVoidEditableElement: selection.voidField
	};
};

/**
 * How DOM drift around a model-owned attempt is repaired: the observer
 * inverts it (`refresh`), and its `input` also shows the caret again and
 * re-renders the text it landed in (`restore`).
 */
export type Drift = 'refresh' | 'restore';
export type TextPoint = { text: Text; offset: number };
export type Expect =
	| { kind: 'drift'; mode: Drift; input: boolean; caret: TextPoint | null }
	| { kind: 'change'; host: Text; after: string | null };

export type Occurrence = {
	/** The inputType the browser reported (or the key's intent). */
	inputType: string;
	data?: string | null;
	dataTransfer?: DataTransfer | null;
	/** The range the browser declared (`getTargetRanges()`, a drop point). */
	declared?: StaticRange | null;
	/** Where a file drop lands, the indicator's placement (`plugins/fileDrop.ts`). */
	placement?: DropAt | null;
	cancelable: boolean;
	event?: InputEvent;
};

/** A drop's placement in block terms: beside, before, after or inside `block`. */
export type DropAt = { block: string; position: BlockMovePosition };

export type Attempt = ReturnType<typeof facts> & {
	id: number;
	inputType: string;
	reported: string;
	event?: InputEvent;
	cancelable: boolean;
	data: string | null;
	dataTransfer: DataTransfer | null;
	hasDataTransferTextPayload: boolean;
	declared: StaticRange | null;
	placement: DropAt | null;
	isStructuralKeyFallback: boolean;
	owner: 'model' | 'browser';
	expect: Expect | null;
	phase: 'open' | 'applied' | 'failed' | 'closed';
	_t?: ReturnType<typeof setTimeout>;
};

let seq = 0;
/** An attempt for `occurrence` at the current selection (not yet queued). */
export const attemptOf = (edytor: Edytor, o: Occurrence, keyIntent?: string): Attempt => {
	const data = o.data ?? null;
	const payload =
		data === null && kindOf(o.inputType) === 'text'
			? o.dataTransfer?.getData('text/plain') || null
			: null;
	return {
		...facts(edytor),
		id: ++seq,
		inputType: intentOf(o.inputType, data, keyIntent),
		reported: o.inputType,
		event: o.event,
		cancelable: o.cancelable,
		data: data ?? payload,
		dataTransfer: o.dataTransfer ?? null,
		hasDataTransferTextPayload: payload !== null,
		declared: o.declared ?? null,
		placement: o.placement ?? null,
		isStructuralKeyFallback: Boolean(keyIntent),
		owner: 'model',
		expect: null,
		phase: 'open'
	};
};

/** A key binding's intent at the current selection: a command with no browser event. */
export const intentSnapshot = (edytor: Edytor, inputType: string) =>
	attemptOf(edytor, { inputType, cancelable: true });

/** A model-performed command's caret: selected now, and where drift repair puts it back. */
export const caretAt = (edytor: Edytor, text: Text | null | undefined, offset: number) => {
	if (!text) return;
	edytor.attempts.caret(text, offset);
	edytor.selection.selectText(text, offset);
};

/** Re-project an attempt's anchored target when it runs later than its admission. */
export const reproject = (edytor: Edytor, attempt: Attempt) =>
	Object.assign(attempt, facts(edytor));

const compatible = (a: string, b: string) =>
	!a || a === b || (kindOf(a) === 'text' && kindOf(b) === 'text');

export const createAttempts = (closed: () => void = () => {}) => {
	let queue: Attempt[] = [];
	const close = (a: Attempt) => {
		clearTimeout(a._t);
		a._t = undefined;
		queue = queue.filter((x) => x !== a);
		if (a.phase === 'open') a.phase = 'closed';
		closed();
	};
	const arm = (a: Attempt, ms: number) => {
		clearTimeout(a._t);
		if (queue.includes(a)) a._t = setTimeout(() => close(a), ms);
	};
	const isDrift = (a: Attempt) => a.expect?.kind === 'drift';
	const api = {
		last: null as Attempt | null,
		ran: undefined as string | null | undefined,
		admit(a: Attempt, owner: Attempt['owner'], expect: Expect | null = null) {
			for (const live of [...queue]) if (owner === 'model' || live.owner === 'browser') close(live);
			Object.assign(a, { owner, expect });
			queue.push(a);
			return (api.last = a);
		},
		drift(a: Attempt, mode: Drift, ms: number) {
			a.expect = { kind: 'drift', mode, input: true, caret: null };
			arm(a, ms);
		},
		arm,
		close,
		clear(which: (a: Attempt) => boolean = () => true) {
			for (const a of [...queue]) if (which(a)) close(a);
		},
		get key() {
			return queue.find((a) => a.isStructuralKeyFallback && a.phase === 'open') ?? null;
		},
		confirm() {
			const k = api.key;
			if (k) close(k);
			return k;
		},
		inputOf(inputType: string) {
			return (
				queue.findLast((a) =>
					isDrift(a)
						? (a.expect as { input: boolean }).input
						: a.expect?.kind === 'change' && compatible(inputType, a.reported)
				) ?? null
			);
		},
		drifting: (host: Text) => queue.some((a) => isDrift(a) && a.startText === host),
		caret(text: Text, offset: number) {
			const e = queue.findLast(isDrift)?.expect;
			if (e?.kind === 'drift') e.caret = { text, offset };
		},
		on: (host: Text) =>
			queue.findLast(
				(a) => a.expect?.kind === 'change' && a.expect.host === host && a.phase === 'open'
			) ?? null,
		get busy() {
			return queue.some(isDrift);
		}
	};
	return api;
};
export type Attempts = ReturnType<typeof createAttempts>;
