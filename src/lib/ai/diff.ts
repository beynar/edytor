import { isSurrSplit } from '../core/local.js';
import type { BlockSpec } from '../core/types.js';
import { toRuns } from '../crdt/v9/json.js';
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

const MAX_DIFF_TOKENS = 2000;
const MAX_DIFF_CELLS = 400_000;
const TOKEN_RE = /\s+|[\p{L}\p{N}_]+|\S/gu;

const tokenize = (text: string): string[] => text.match(TOKEN_RE) ?? [];

const pushPart = (out: TextDiffPart[], part: TextDiffPart): void => {
	if (!part.text) return;
	const prev = out.at(-1);
	if (prev && prev.kind === part.kind) {
		out[out.length - 1] = {
			kind: prev.kind,
			text: prev.text + part.text,
			beforeStart: prev.beforeStart,
			beforeEnd: part.beforeEnd
		};
		return;
	}
	out.push(part);
};

/**
 * Compute a code-point-safe word-level diff between `before` and `after`.
 *
 * Never splits UTF-16 surrogate pairs, coalesces adjacent edits of the same kind,
 * emits deletions before paired insertions, and falls back to a single replacement
 * when the middle diff exceeds bounded token limits.
 */
export const diffText = (before: string, after: string): TextDiffPart[] => {
	if (before === after) {
		return before.length
			? [{ kind: 'equal', text: before, beforeStart: 0, beforeEnd: before.length }]
			: [];
	}
	if (!before) {
		return [{ kind: 'insert', text: after, beforeStart: 0, beforeEnd: 0 }];
	}
	if (!after) {
		return [{ kind: 'delete', text: before, beforeStart: 0, beforeEnd: before.length }];
	}

	const bl = before.length;
	const al = after.length;
	const minLen = Math.min(bl, al);

	let prefix = 0;
	while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
	if (isSurrSplit(before, prefix) || isSurrSplit(after, prefix)) prefix--;

	let suffix = 0;
	const maxSuffix = minLen - prefix;
	while (
		suffix < maxSuffix &&
		before.charCodeAt(bl - 1 - suffix) === after.charCodeAt(al - 1 - suffix)
	) {
		suffix++;
	}
	if (isSurrSplit(before, bl - suffix) || isSurrSplit(after, al - suffix)) suffix--;

	const out: TextDiffPart[] = [];
	if (prefix > 0) {
		pushPart(out, {
			kind: 'equal',
			text: before.slice(0, prefix),
			beforeStart: 0,
			beforeEnd: prefix
		});
	}

	const beforeMidEnd = bl - suffix;
	const beforeMid = before.slice(prefix, beforeMidEnd);
	const afterMid = after.slice(prefix, al - suffix);

	if (!beforeMid) {
		pushPart(out, { kind: 'insert', text: afterMid, beforeStart: prefix, beforeEnd: prefix });
	} else if (!afterMid) {
		pushPart(out, {
			kind: 'delete',
			text: beforeMid,
			beforeStart: prefix,
			beforeEnd: beforeMidEnd
		});
	} else {
		const aTokens = tokenize(beforeMid);
		const bTokens = tokenize(afterMid);
		const n = aTokens.length;
		const m = bTokens.length;

		if (n > MAX_DIFF_TOKENS || m > MAX_DIFF_TOKENS || n * m > MAX_DIFF_CELLS) {
			pushPart(out, {
				kind: 'delete',
				text: beforeMid,
				beforeStart: prefix,
				beforeEnd: beforeMidEnd
			});
			pushPart(out, {
				kind: 'insert',
				text: afterMid,
				beforeStart: beforeMidEnd,
				beforeEnd: beforeMidEnd
			});
		} else {
			// Compute LCS table over token arrays (bottom-up from end so forward walk is natural).
			const cols = m + 1;
			const dp = new Int32Array((n + 1) * cols);
			for (let i = n - 1; i >= 0; i--) {
				const a = aTokens[i]!;
				const row = i * cols;
				const nextRow = (i + 1) * cols;
				for (let j = m - 1; j >= 0; j--) {
					if (a === bTokens[j]) {
						dp[row + j] = dp[nextRow + j + 1]! + 1;
					} else {
						const down = dp[nextRow + j]!;
						const right = dp[row + j + 1]!;
						dp[row + j] = down >= right ? down : right;
					}
				}
			}

			// Walk matched anchors, emitting deletions before insertions for every unmatched hunk.
			let i = 0;
			let j = 0;
			let bOff = prefix;
			let delBuf = '';
			let delStart = bOff;
			let insBuf = '';

			const flushHunk = () => {
				if (delBuf) {
					pushPart(out, {
						kind: 'delete',
						text: delBuf,
						beforeStart: delStart,
						beforeEnd: bOff
					});
					delBuf = '';
				}
				if (insBuf) {
					pushPart(out, {
						kind: 'insert',
						text: insBuf,
						beforeStart: bOff,
						beforeEnd: bOff
					});
					insBuf = '';
				}
			};

			while (i < n && j < m) {
				if (aTokens[i] === bTokens[j]) {
					flushHunk();
					const tok = aTokens[i]!;
					pushPart(out, {
						kind: 'equal',
						text: tok,
						beforeStart: bOff,
						beforeEnd: bOff + tok.length
					});
					bOff += tok.length;
					i++;
					j++;
				} else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
					if (!delBuf) delStart = bOff;
					const tok = aTokens[i]!;
					delBuf += tok;
					bOff += tok.length;
					i++;
				} else {
					insBuf += bTokens[j]!;
					j++;
				}
			}
			while (i < n) {
				if (!delBuf) delStart = bOff;
				const tok = aTokens[i]!;
				delBuf += tok;
				bOff += tok.length;
				i++;
			}
			while (j < m) {
				insBuf += bTokens[j]!;
				j++;
			}
			flushHunk();
		}
	}

	if (suffix > 0) {
		pushPart(out, {
			kind: 'equal',
			text: before.slice(beforeMidEnd),
			beforeStart: beforeMidEnd,
			beforeEnd: bl
		});
	}

	return out;
};

/**
 * Parse markdown (or plain text) into canonical v9 `BlockSpec[]`, reusing
 * Edytor's streaming markdown parser and v9 schema normalization.
 */
export const streamMarkdownBlocks = (
	markdown: string,
	opts?: StreamMarkdownOptions
): BlockSpec[] => {
	if (!markdown) return [];
	const raw = textToBlocks(markdown, {
		streaming: opts?.streaming ?? false,
		markdown: opts?.markdown ?? true
	});
	if (!raw.length) return [];
	const migrated = migrateV8Json({ children: raw }).doc;
	return [...toRuns(migrated).children];
};
