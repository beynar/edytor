/** Parse a valid integer span (`>= 2`, else `1`). */
export const spanNum = (v: unknown): number =>
	typeof v === 'number' && Number.isFinite(v) && v >= 2 ? Math.trunc(v) : 1;

export type SpanCell = {
	readonly r: number;
	readonly c: number;
	readonly cs: number;
	readonly rs: number;
};

export type ResolvedGrid<T> = {
	readonly owner: (T | undefined)[][];
	readonly spans: Map<T, SpanCell>;
	readonly covered: Set<T>;
	readonly cols: number;
	readonly hasSpans: boolean;
};

/** Deterministic, CRDT-safe row-major span resolver: earlier anchors win overlaps, non-empty cells refuse to be hidden. */
export const resolveTableSpans = <T>(
	grid: readonly (readonly T[])[],
	rawSpan: (cell: T) => readonly [cs: number, rs: number],
	isEmpty: (cell: T) => boolean
): ResolvedGrid<T> => {
	const R = grid.length;
	let cols = 0;
	for (const row of grid) if (row.length > cols) cols = row.length;
	const owner: (T | undefined)[][] = Array.from({ length: R }, () => Array(cols)),
		spans = new Map<T, SpanCell>(),
		covered = new Set<T>();
	let hasSpans = false;
	for (let r = 0; r < R; r++) {
		const row = grid[r]!;
		for (let c = 0; c < row.length; c++) {
			const cell = row[c]!;
			if (owner[r]![c] !== undefined) {
				covered.add(cell);
				continue;
			}
			const [rcs, rrs] = rawSpan(cell),
				mcs = Math.min(rcs, row.length - c),
				mrs = Math.min(rrs, R - r);
			let cs = 1,
				rs = 1;
			while (cs < mcs && owner[r]![c + cs] === undefined && isEmpty(row[c + cs]!)) cs++;
			outer: while (rs < mrs) {
				for (let dc = 0; dc < cs; dc++) {
					const nb = grid[r + rs]![c + dc];
					if (nb === undefined || owner[r + rs]![c + dc] !== undefined || !isEmpty(nb)) break outer;
				}
				rs++;
			}
			if (cs > 1 || rs > 1) hasSpans = true;
			spans.set(cell, { r, c, cs, rs });
			for (let dr = 0; dr < rs; dr++) for (let dc = 0; dc < cs; dc++) owner[r + dr]![c + dc] = cell;
		}
	}
	return { owner, spans, covered, cols, hasSpans };
};
