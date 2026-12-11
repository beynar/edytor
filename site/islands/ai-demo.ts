/**
 * The live editor's AI demo: no model, no key. "Ask AI" (the bar's button or
 * `/ai`) proposes a canned answer at the caret and streams it word by word;
 * "Continue writing" (`/continue`) streams a sentence after the caret's text.
 * The answer is a local AI proposal (`edytor/ai`'s `ProposalsController`): it
 * shows only on this screen and reaches the shared room only once accepted.
 */
import type { Editor, SlashItem } from 'edytor';
import type { ProposalsController } from 'edytor/ai';

const ANSWERS = [
	'Ship the beta to ten teams first, then open it up once the feedback settles. Next up: write the announcement post, record a two-minute demo, and book the launch review.',
	'We agreed to keep the editor local-first and sync through one room per document. Presence shows who is where, and undo only takes back your own edits.',
	'Three ideas for next sprint: a weekly digest of what changed, templates for common pages, and a calmer dark theme.'
];

const CONTINUATIONS = [
	' and everyone sees the result the moment it lands.',
	' which keeps the page tidy while people write together.',
	' so nobody has to wait for a save button.'
];

let next = 0;

const targetBlockId = (editor: Editor): string | undefined => {
	const sel = editor.selection;
	if (sel?.kind === 'range') return sel.focus.block;
	if (sel?.kind === 'blocks' && sel.ids.length) return sel.ids.at(-1);
	return editor.doc.order().at(-1);
};

const streamText = (
	controller: ProposalsController,
	blockId: string,
	offset: number,
	fullText: string
) => {
	const stream = controller.stream(
		{ kind: 'range', blockId, start: offset, end: offset },
		{ label: 'AI', markdown: false }
	);
	const pieces = fullText.split(/(?<=\s)/);
	let index = 0;
	const intervalMs = Math.max(40, Math.round(1800 / Math.max(1, pieces.length)));
	const timer = setInterval(() => {
		if (!controller.get(stream.id)) {
			clearInterval(timer);
			return;
		}
		const chunk = pieces.slice(index, index + 2).join('');
		index += 2;
		if (chunk) stream.append(chunk);
		if (index >= pieces.length) {
			stream.finish();
			clearInterval(timer);
		}
	}, intervalMs);
};

/** Stream a canned AI proposal at the caret (or the end of the document). */
export const askAI = (editor: Editor, proposals: ProposalsController) => {
	const blockId = targetBlockId(editor);
	if (!blockId) return;
	const existing = editor.doc.textOf(blockId);
	const offset = existing.length;
	const prefix = existing.length > 0 && !/\s$/.test(existing) ? ' ' : '';
	const answer = prefix + ANSWERS[next++ % ANSWERS.length]!;
	streamText(proposals, blockId, offset, answer);
};

/** Continue the caret's text with a canned sentence. */
export const continueWriting = (editor: Editor, proposals: ProposalsController) => {
	const blockId = targetBlockId(editor);
	if (!blockId) return;
	const blk = editor.doc.block(blockId);
	if (!blk || editor.roleOf(blk.type)?.void) return;
	const existing = editor.doc.textOf(blockId);
	let sentence = CONTINUATIONS[next++ % CONTINUATIONS.length]!;
	if (/\s$/.test(existing)) sentence = sentence.trimStart();
	streamText(proposals, blockId, existing.length, sentence);
};

/** `/ai` and `/continue` slash items for the live demo. */
export const aiSlashItems = (
	getProposalsCtrl: () => ProposalsController | null
): readonly SlashItem[] => [
	{
		id: 'ai.ask',
		label: 'Ask AI',
		group: 'AI',
		keywords: ['ai', 'write', 'generate', 'draft'],
		run: (ed) => {
			const ctrl = getProposalsCtrl();
			if (ctrl) askAI(ed, ctrl);
		}
	},
	{
		id: 'ai.continue',
		label: 'Continue writing',
		group: 'AI',
		keywords: ['ai', 'continue', 'write', 'complete'],
		run: (ed) => {
			const ctrl = getProposalsCtrl();
			if (ctrl) continueWriting(ed, ctrl);
		}
	}
];
