import type { Edytor } from '../edytor.svelte.js';
import { vetoable } from '$lib/utils.js';
import {
	createDomRange,
	createDomSelectionSnapshotFromRange,
	focusIn,
	getActiveElement,
	getDomSelection
} from '$lib/selection/domSelection.js';
import { getYIndex } from '$lib/selection/selection.utils.js';
import { sameValue } from '$lib/session/selection.js';
import {
	INTENTS,
	attemptOf,
	intentOf,
	kindOf,
	reproject,
	targetless,
	type Attempt,
	type Drift,
	type Expect,
	type Occurrence
} from '$lib/session/attempt.js';
import { isAndroidChromeBrowser } from './events.utils.js';
import {
	isNativeInteractiveControl,
	isNativeInteractiveEvent,
	ownsEvent
} from './nativeInteractiveControl.js';
import { runBeforeInputCommand } from './beforeInputCommands.js';
import { deleteInText } from './beforeInputDeleteCommands.js';
import { readDomText } from '$lib/surface/observer.svelte.js';

const REPAIR_MS = 150;
const dirOf = (t: string) => INTENTS[t]?.dir;
/** An insertion at the caret the user placed (not a drop point, not a break). */
const inserts = (t: string) => {
	const k = kindOf(t);
	return t.startsWith('insert') && t !== 'insertFromDrop' && !!k && k !== 'break';
};

/**
 * Backspace right after a trailing soft break: the browser mishandles the
 * `<br>` it renders, so the model deletes the break (a command hooks see).
 */
export const isTrailingSoftBreakBackward = ({ inputType, yStart, yEnd, startText }: Attempt) =>
	inputType === 'deleteContentBackward' &&
	yStart === yEnd &&
	!!startText?.stringContent.endsWith('\n') &&
	yStart === startText.length;

/**
 * Whether the range the browser declared, not the model selection, is where
 * the attempt acts: never for history, nor for an insertion the model keeps
 * its selection for, nor over a model range (but for a replacement or a
 * drop); an insertion at the admitted caret keeps its edge side (Chromium
 * re-reports ` tail`@0 as `Link`@4); a delete whose extent the model
 * computes takes only a caret edge inside one text (Firefox declares
 * block-level containers for word and line deletes).
 */
const declares = (edytor: Edytor, a: Attempt, range: StaticRange) => {
	const { reported, inputType: intent, isCollapsed } = a;
	const ins = inserts(intent);
	if (kindOf(reported) === 'history') return false;
	if (
		!isCollapsed &&
		(ins ? intent !== 'insertReplacementText' : kindOf(intent) === 'break' || dirOf(intent))
	)
		return false;
	const start = edytor.selection.getTextOfNode(range.startContainer);
	const end = edytor.selection.getTextOfNode(range.endContainer);
	const from = getYIndex(start, range.startContainer, range.startOffset);
	const to = getYIndex(end, range.endContainer, range.endOffset);
	if (
		ins &&
		isCollapsed &&
		start === a.startText &&
		end === start &&
		from === a.yStart &&
		to === from
	)
		return false;
	const dir = dirOf(reported);
	return (
		!dir ||
		(!!start &&
			start === end &&
			from >= 0 &&
			from <= to &&
			to <= start.length &&
			(from !== to || (dir === 'back' ? from > 0 : from < start.length)))
	);
};

/** The declared range becomes the model selection: the DOM selection is not a transport. */
const adoptDeclared = (edytor: Edytor, a: Attempt, d: StaticRange) => {
	const r = createDomRange(d.startContainer);
	const dir = dirOf(a.reported);
	if (dir && a.isCollapsed) {
		if (dir === 'back') r.setStart(d.endContainer, d.endOffset);
		else r.setStart(d.startContainer, d.startOffset);
		r.collapse(true);
	} else {
		r.setStart(d.startContainer, d.startOffset);
		r.setEnd(d.endContainer, d.endOffset);
	}
	edytor.selection.applySelectionSnapshot(createDomSelectionSnapshotFromRange(r), {
		restoreNormalizedDomRange: false
	});
	reproject(edytor, a);
};

/**
 * Undo-scope walk (Lexical #6714): when a control OUTSIDE the editor exhausts
 * its own undo stack, Chromium/WebKit re-dispatch `historyUndo`/`historyRedo`
 * at the contenteditable root. Those are not the editor's: no
 * `preventDefault`, the owning scope handles them. A focused element outside
 * owns the command; with nothing focused (the body, the document, the shadow
 * host that retargets inner focus) the DOM selection decides.
 */
const isForeignHistory = (edytor: Edytor) => {
	const node = edytor.node;
	if (!node) return true;
	if (focusIn(node)) return false;
	const active = getActiveElement(node);
	const { body, documentElement } = node.ownerDocument;
	const anchor = getDomSelection(node)?.anchorNode;
	return (
		(!!active &&
			![body, documentElement, (node.getRootNode() as ShadowRoot).host].includes(active)) ||
		!anchor ||
		!node.contains(anchor)
	);
};

/**
 * The owner rule, one answer per attempt: the browser performs a text-local
 * change — an insertion it reports without letting the model take it (but a
 * tab or a mention trigger), a replacement or rearrangement (transpose, yank:
 * no data the model could insert), a character delete inside the text (not a
 * trailing soft break's, whose `<br>` it mishandles) — and the attempt
 * expects that change on its host (`deleteCompositionText`: none to check).
 * The model performs everything else; the answer is then how it repairs
 * the DOM drift around it and for how long: a browser write it could not
 * prevent (text, payloads, breaks) is inverted for the window, a delete's
 * also has its caret restored.
 */
const nativeOf = (edytor: Edytor, a: Attempt): Expect | null | [Drift, number] => {
	const { inputType: type, startText: text, cancelable, isCollapsed } = a;
	const kind = kindOf(type);
	const plain = !a.hasDataTransferTextPayload;
	const local =
		!edytor.selection.selectedBlocks.size &&
		!!text &&
		text === a.endText &&
		!a.projection.isTextSpanning &&
		!a.projection.isBlockSpanning;
	const change = (after: string | null = null): Expect => ({ kind: 'change', host: text!, after });
	if (local) {
		if (
			isCollapsed &&
			!cancelable &&
			type === 'insertText' &&
			a.data !== '\t' &&
			!(a.data === '@' && edytor.inlineBlocks.has('mention'))
		) {
			const before = text.stringContent;
			return change(before.slice(0, a.yStart) + a.data + before.slice(a.yStart));
		}
		if (isCollapsed && plain && type === 'insertReplacementText') return change();
		if (
			plain &&
			!a.data &&
			/^insert(Transpose|FromYank)$/.test(type) &&
			!edytor.selection.selectedInlineBlock.size
		)
			return change();
		if (
			!cancelable &&
			!a.isStructuralKeyFallback &&
			/^deleteContent(Back|For)ward$/.test(type) &&
			!isTrailingSoftBreakBackward(a) &&
			!(
				isCollapsed &&
				(dirOf(type) === 'back' ? a.projection.isAtStartOfText : a.projection.isAtEndOfText)
			)
		)
			return change();
	}
	if (type === 'deleteCompositionText') return null;
	if (cancelable) return ['refresh', 0];
	if (kind === 'delete') return ['restore', REPAIR_MS];
	return [
		'refresh',
		kind === 'break' || kind === 'payload' || /^insert(Text|ReplacementText)$/.test(type)
			? REPAIR_MS
			: 0
	];
};

/**
 * Perform a model-owned attempt as one user command (undo policy, prevention
 * scope): the key's bindings first (offered once per occurrence: the key it
 * stands for when no keydown offered it — Android, virtual keyboards; a
 * non-cancelable intent too, its attempt owns the browser's drift either
 * way), then its drift expectation, the extension hook and the intent's
 * command.
 */
const perform = (
	edytor: Edytor,
	attempt: Attempt,
	offered: string | null,
	[mode, win]: [Drift, number]
) =>
	edytor.dispatcher.run(attempt.inputType, async () => {
		const { event, inputType, data } = attempt;
		const kind = kindOf(inputType);
		attempt.phase = 'applied';
		event?.preventDefault();
		const key = inputType === 'insertText' && data === '\t' ? 'tab' : INTENTS[inputType]?.key;
		if (key && key !== offered && edytor.keymap.run(key)) return;
		if (kind !== 'composition') edytor.attempts.drift(attempt, mode, win);
		if (kind === 'history') return edytor[inputType as 'historyUndo' | 'historyRedo']();
		try {
			if (event)
				for (const p of edytor.plugins)
					vetoable((prevent) => p.onBeforeInput?.({ prevent, e: event }));
			await runBeforeInputCommand(edytor, attempt);
		} catch (e) {
			attempt.phase = 'failed';
			throw e;
		}
		if (win) edytor.attempts.arm(attempt, win);
		if (kind !== 'composition') edytor.composition.interrupt();
	});

/**
 * Admit one occurrence and run it: resolve its declared target, fix intent,
 * target and owner, then let the browser perform it or perform it here.
 * `key` is the keydown's attempt when that keydown announced the intent;
 * `reuse` is that attempt itself when its `beforeinput` never came.
 */
const occur = (
	edytor: Edytor,
	occ: Occurrence,
	key: Attempt | null,
	offered: string | null,
	reuse?: Attempt
) => {
	const { event, declared } = occ;
	const intent = intentOf(occ.inputType, occ.data ?? null, key?.inputType);
	if (kindOf(intent) !== 'composition') edytor.composition.occurred(intent);
	const drop = () => reuse && edytor.attempts.close(reuse);
	if (targetless(edytor, intent)) {
		drop();
		edytor.dispatcher.record({ operation: occ.inputType, status: 'refused' });
		edytor.projector.parked();
		if (occ.cancelable || !event) return event?.preventDefault();
		if (kindOf(occ.inputType) === 'composition') return;
		const a = edytor.attempts.admit(attemptOf(edytor, occ, key?.inputType), 'model');
		a.phase = 'failed';
		return edytor.attempts.drift(a, 'refresh', REPAIR_MS);
	}
	const attempt = reuse ? reproject(edytor, reuse) : attemptOf(edytor, occ, key?.inputType);
	if (!reuse && declared && declares(edytor, attempt, declared))
		adoptDeclared(edytor, attempt, declared);
	if (
		edytor.readonly ||
		attempt.isVoidEditableElement ||
		(event && isNativeInteractiveControl(event.target))
	)
		return drop();
	const native = nativeOf(edytor, attempt);
	if (!Array.isArray(native)) {
		edytor.dispatcher.cut(attempt.inputType);
		edytor.attempts.admit(attempt, 'browser', native);
		if (
			isAndroidChromeBrowser() &&
			attempt.inputType === 'deleteContentBackward' &&
			attempt.isCollapsed
		) {
			const text = attempt.startText!;
			setTimeout(() => {
				if (
					attempt.phase === 'applied' ||
					attempt.phase === 'failed' ||
					!text.isInDocument ||
					!sameValue(edytor.selection.value, attempt.target) ||
					readDomText(text) !== text.stringContent
				)
					return;
				attempt.phase = 'applied';
				edytor.attempts.drift(attempt, 'refresh', 0);
				deleteInText(edytor, text, attempt.yStart, true, false);
			}, REPAIR_MS);
		}
		return;
	}
	if (!edytor.dispatcher.permits()) {
		event?.preventDefault();
		return drop();
	}
	if (!reuse) edytor.attempts.admit(attempt, 'model');
	return perform(edytor, attempt, offered, native);
};

/** The keydown's attempt this occurrence confirms, and the chord it offered the bindings. */
const keyed = (edytor: Edytor) => {
	const offered = edytor.keymap.offered;
	edytor.keymap.offered = null;
	return [edytor.attempts.confirm(), offered] as const;
};

/** An occurrence with no `beforeinput` of its own (paste, drop, a line break found in the DOM). */
export const runOccurrence = (edytor: Edytor, occurrence: Occurrence) =>
	occur(edytor, occurrence, ...keyed(edytor));

/**
 * A keydown whose intent some engines never announce (structural keys): an
 * attempt at the keydown's anchored target, run at the missing-`beforeinput`
 * deadline unless a `beforeinput` of the same occurrence confirms it first.
 */
export const admitKeyAttempt = (edytor: Edytor, inputType: string, data?: string) => {
	const attempt = edytor.attempts.admit(
		attemptOf(edytor, { inputType, cancelable: false, data }, inputType),
		'model'
	);
	edytor.attempts.drift(attempt, 'refresh', 50);
	setTimeout(async () => {
		if (edytor.attempts.key !== attempt) return;
		edytor.attempts.arm(attempt, REPAIR_MS);
		edytor.selection.select(attempt.target);
		if (!edytor.selection.projection.start) return edytor.attempts.close(attempt);
		if (edytor.attempts.key !== attempt) return;
		edytor.attempts.ran = attempt.inputType;
		await edytor.userInput(() =>
			occur(
				edytor,
				{ inputType: attempt.inputType, cancelable: false },
				attempt,
				INTENTS[attempt.inputType]?.key ?? null,
				attempt
			)
		);
	});
};

export async function onBeforeInput(this: Edytor, event: InputEvent) {
	const [key, offered] = keyed(this);
	const { inputType } = event;
	const kind = kindOf(inputType);
	const ran = this.attempts.ran;
	this.attempts.ran = null;
	if (ran === inputType) return event.preventDefault();
	if (inputType === 'deleteByDrag' && event.isTrusted) {
		event.preventDefault();
		return this.selection.pointer.release();
	}
	if (
		ownsEvent(this.node, event) ||
		(isNativeInteractiveEvent(event) &&
			!this.selection.selectedBlocks.size &&
			!this.selection.selectedInlineBlock.size)
	)
		return this.attempts.clear((a) => a.owner === 'browser');
	const declared = event.getTargetRanges?.()[0] ?? null;
	const { node } = this;
	if (
		declared &&
		!(node?.contains(declared.startContainer) && node.contains(declared.endContainer))
	)
		return event.preventDefault();
	if (kind === 'history' && isForeignHistory(this)) return;
	if (this.isComposing && (kind === 'history' || kind === 'payload'))
		return kind === 'history' ? event.preventDefault() : undefined;
	return occur(
		this,
		{
			inputType,
			data: event.data,
			dataTransfer: event.dataTransfer,
			declared,
			cancelable: event.cancelable,
			event
		},
		key,
		offered
	);
}
