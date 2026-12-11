import { isSurrSplit } from '../core/local.js';
import type { BlockSpec } from '../core/types.js';
import { migrateV8Json } from '../crdt/v9/migrate-json.js';
import { textToBlocks } from '../export/markdown.js';

/** A single segment of a text diff anchored to UTF-16 offsets in the `before` string. */
export type TextDiffPart = {
	readonly kind: 'equal' | 'delete' | 'insert';
	readonly text: string;
	readonly beforeStart: number;
	readonly beforeEnd: number;
};

/** Options for converting markdown or plain text into canonical v9 blocks. */
export type StreamMarkdownOptions = {
	/** Hold back incomplete trailing markdown markers while chunks are still arriving (default `false`). */
	readonly streaming?: boolean;
	/** Parse markdown syntax (default `true`); `false` treats text as plain paragraphs. */
	readonly markdown?: boolean;
};

const MAX_TOKENS = 2000;
const MAX_CELLS = 400_000;
const TOKEN_RE = /\s+|[\p{L}\p{N}_]+|\S/gu;
const LONE_SURR_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Replace any unpaired UTF-16 surrogates with U+FFFD while preserving valid pairs. */
export const toWellFormed = (s: string): string => {
	const fn = (s as { toWellFormed?: () => string }).toWellFormed;
	return typeof fn === 'function' ? fn.call(s) : s.replace(LONE_SURR_RE, '\uFFFD');
};

const pushPart = (
	out: TextDiffPart[],
	kind: TextDiffPart['kind'],
	text: string,
	beforeStart: number,
	beforeEnd: number
) => {
	if (!text) return;
	const prev = out.at(-1);
	if (prev?.kind === kind) {
		out[out.length - 1] = {
			kind,
			text: prev.text + text,
			beforeStart: prev.beforeStart,
			beforeEnd
		};
		return;
	}
	out.push({ kind, text, beforeStart, beforeEnd });
};

/**
 * Compute a code-point-safe word-level diff between `before` and `after`.
 *
 * Never splits UTF-16 surrogate pairs, coalesces adjacent edits of the same kind,
 * emits deletions before paired insertions, and falls back to a single replacement
 * when the middle diff exceeds bounded token limits.
 */
export const diffText = (before: string, after: string): TextDiffPart[] => {
	before = toWellFormed(before);
	after = toWellFormed(after);
	const bl = before.length;
	const al = after.length;
	if (before === after)
		return bl ? [{ kind: 'equal', text: before, beforeStart: 0, beforeEnd: bl }] : [];
	if (!bl) return [{ kind: 'insert', text: after, beforeStart: 0, beforeEnd: 0 }];
	if (!al) return [{ kind: 'delete', text: before, beforeStart: 0, beforeEnd: bl }];

	const minLen = Math.min(bl, al);
	let pre = 0;
	while (pre < minLen && before.charCodeAt(pre) === after.charCodeAt(pre)) pre++;
	if (isSurrSplit(before, pre) || isSurrSplit(after, pre)) pre--;

	let suf = 0;
	while (suf < minLen - pre && before.charCodeAt(bl - 1 - suf) === after.charCodeAt(al - 1 - suf))
		suf++;
	if (isSurrSplit(before, bl - suf) || isSurrSplit(after, al - suf)) suf--;

	const out: TextDiffPart[] = [];
	const midEnd = bl - suf;
	const bMid = before.slice(pre, midEnd);
	const aMid = after.slice(pre, al - suf);
	if (pre) pushPart(out, 'equal', before.slice(0, pre), 0, pre);

	if (!bMid) pushPart(out, 'insert', aMid, pre, pre);
	else if (!aMid) pushPart(out, 'delete', bMid, pre, midEnd);
	else {
		const aToks = bMid.match(TOKEN_RE) ?? [];
		const bToks = aMid.match(TOKEN_RE) ?? [];
		const n = aToks.length;
		const m = bToks.length;
		if (n > MAX_TOKENS || m > MAX_TOKENS || n * m > MAX_CELLS) {
			pushPart(out, 'delete', bMid, pre, midEnd);
			pushPart(out, 'insert', aMid, midEnd, midEnd);
		} else {
			const cols = m + 1;
			const dp = new Int32Array((n + 1) * cols);
			for (let i = n - 1; i >= 0; i--) {
				const a = aToks[i]!;
				const row = i * cols;
				const nr = row + cols;
				for (let j = m - 1; j >= 0; j--) {
					dp[row + j] =
						a === bToks[j] ? dp[nr + j + 1]! + 1 : Math.max(dp[nr + j]!, dp[row + j + 1]!);
				}
			}
			let i = 0;
			let j = 0;
			let bOff = pre;
			let delBuf = '';
			let delStart = pre;
			let insBuf = '';
			const flush = () => {
				if (delBuf) (pushPart(out, 'delete', delBuf, delStart, bOff), (delBuf = ''));
				if (insBuf) (pushPart(out, 'insert', insBuf, bOff, bOff), (insBuf = ''));
			};
			const takeDel = () => {
				if (!delBuf) delStart = bOff;
				const t = aToks[i++]!;
				delBuf += t;
				bOff += t.length;
			};
			while (i < n && j < m) {
				if (aToks[i] === bToks[j]) {
					flush();
					const t = aToks[i++]!;
					j++;
					pushPart(out, 'equal', t, bOff, (bOff += t.length));
				} else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) takeDel();
				else insBuf += bToks[j++]!;
			}
			while (i < n) takeDel();
			while (j < m) insBuf += bToks[j++]!;
			flush();
		}
	}

	if (suf) pushPart(out, 'equal', before.slice(midEnd), midEnd, bl);
	return out;
};

/**
 * Parse markdown (or plain text) into canonical v9 `BlockSpec[]`, reusing
 * Edytor's streaming markdown parser and v9 schema normalization.
 */
const dropEmptyRuns = (b: BlockSpec): BlockSpec => {
	const runs = b.runs?.filter((r) => 'atom' in r || r.text.length > 0);
	const children = b.children?.map(dropEmptyRuns);
	return {
		...(b.id ? { id: b.id } : {}),
		type: b.type,
		...(b.data && Object.keys(b.data).length ? { data: b.data } : {}),
		...(runs?.length ? { runs } : {}),
		...(children?.length ? { children } : {})
	};
};

export const streamMarkdownBlocks = (
	markdown: string,
	opts?: StreamMarkdownOptions
): BlockSpec[] => {
	if (!markdown) return [];
	const streaming = opts?.streaming ?? false;
	const clean = toWellFormed(
		streaming && (markdown.charCodeAt(markdown.length - 1) & 0xfc00) === 0xd800
			? markdown.slice(0, -1)
			: markdown
	);
	if (!clean) return [];
	const raw = textToBlocks(clean, { streaming, markdown: opts?.markdown ?? true });
	return raw.length ? migrateV8Json({ children: raw }).doc.children.map(dropEmptyRuns) : [];
};
