/**
 * Pure, Worker-safe JSON schema types and converters between v8 `JSONDoc` (`content`)
 * and canonical v9 `JsonDoc` (`runs`). Zero engine/Yjs or DOM imports.
 */
import type {
	JSONBlock,
	JSONDoc,
	JSONInlineBlock,
	JSONText,
	SerializableContent
} from '../../utils/json.js';

export type BlockId = string;
export type Marks = Record<string, unknown>;
export type TextRun = { readonly text: string; readonly marks?: Marks };
export type AtomRun = {
	readonly atom: true;
	readonly id: string;
	readonly type: string;
	readonly data?: Record<string, unknown>;
};
export type ContentRun = TextRun | AtomRun;
export type BlockSpec = {
	readonly id?: BlockId;
	readonly type: string;
	readonly data?: Record<string, unknown>;
	readonly runs?: readonly ContentRun[];
	readonly children?: readonly BlockSpec[];
};
export type JsonDoc = {
	readonly data?: Record<string, unknown>;
	readonly children: readonly BlockSpec[];
};

type AnyBlock = Record<string, unknown>;
type AnyPart = Record<string, unknown>;

const hasEntries = (o: unknown): o is Record<string, unknown> =>
	typeof o === 'object' && o !== null && !Array.isArray(o) && Object.keys(o).length > 0;

const shallowEqMarks = (a?: Marks, b?: Marks): boolean => {
	if (a === b) return true;
	if (!a || !b) return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const k of ka) {
		const va = a[k];
		const vb = b[k];
		if (va !== vb) {
			if (typeof va !== 'object' || typeof vb !== 'object' || va === null || vb === null)
				return false;
			if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
		}
	}
	return true;
};

const cleanMarks = (raw: unknown): Marks | undefined => {
	if (!hasEntries(raw)) return undefined;
	const out: Marks = {};
	let count = 0;
	for (const [k, v] of Object.entries(raw)) {
		if (v === undefined || v === null || v === false) continue;
		out[k] = v;
		count++;
	}
	return count > 0 ? out : undefined;
};

const toV9Run = (item: unknown): ContentRun | null => {
	if (typeof item !== 'object' || item === null) return null;
	const rec = item as AnyPart;
	const isInline =
		rec.atom === true ||
		rec.kind === 'inline' ||
		(typeof rec.type === 'string' && !('text' in rec));
	if (isInline) {
		const atom: AtomRun = {
			atom: true,
			id: typeof rec.id === 'string' ? rec.id : '',
			type: typeof rec.type === 'string' ? rec.type : '',
			...(hasEntries(rec.data) ? { data: { ...rec.data } } : {})
		};
		return atom;
	}
	if (typeof rec.text === 'string') {
		if (!rec.text) return null;
		const marks = cleanMarks(rec.marks);
		return marks ? { text: rec.text, marks } : { text: rec.text };
	}
	return null;
};

const blockToRuns = (raw: AnyBlock): BlockSpec => {
	const list = Array.isArray(raw.runs) ? raw.runs : Array.isArray(raw.content) ? raw.content : [];
	const runs: ContentRun[] = [];
	for (const item of list) {
		const r = toV9Run(item);
		if (r) runs.push(r);
	}
	const children = Array.isArray(raw.children)
		? (raw.children as AnyBlock[]).map((c) => blockToRuns(c ?? {}))
		: [];
	return {
		...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
		type: typeof raw.type === 'string' && raw.type ? raw.type : 'paragraph',
		...(hasEntries(raw.data) ? { data: { ...raw.data } } : {}),
		...(runs.length ? { runs } : {}),
		...(children.length ? { children } : {})
	};
};

/** Convert a v8 `JSONDoc` (`content`) or v9 `JsonDoc` (`runs`) into v9 `JsonDoc` (`runs`). */
export const toRuns = (doc: JSONDoc | JsonDoc): JsonDoc => {
	const raw = doc as { data?: Record<string, unknown>; children?: readonly unknown[] };
	const children = (Array.isArray(raw?.children) ? raw.children : []).map((b) =>
		blockToRuns((b ?? {}) as AnyBlock)
	);
	return {
		...(hasEntries(raw?.data) ? { data: { ...raw.data } } : {}),
		children
	};
};

const toV8Part = (item: unknown): JSONText | JSONInlineBlock | null => {
	if (typeof item !== 'object' || item === null) return null;
	const rec = item as AnyPart;
	const isInline =
		rec.atom === true ||
		rec.kind === 'inline' ||
		(typeof rec.type === 'string' && !('text' in rec));
	if (isInline) {
		const out: JSONInlineBlock = {
			...(typeof rec.id === 'string' && rec.id ? { id: rec.id } : {}),
			type: typeof rec.type === 'string' ? rec.type : '',
			...(hasEntries(rec.data) ? { data: { ...rec.data } } : {})
		};
		return out;
	}
	if (typeof rec.text === 'string') {
		const marks = cleanMarks(rec.marks) as Record<string, SerializableContent> | undefined;
		return marks ? { text: rec.text, marks } : { text: rec.text };
	}
	return null;
};

const blockToContent = (raw: AnyBlock): JSONBlock => {
	const list = Array.isArray(raw.content) ? raw.content : Array.isArray(raw.runs) ? raw.runs : [];
	const content: (JSONText | JSONInlineBlock)[] = [];
	for (const item of list) {
		const p = toV8Part(item);
		if (p) content.push(p);
	}
	const children = Array.isArray(raw.children)
		? (raw.children as AnyBlock[]).map((c) => blockToContent(c ?? {}))
		: [];
	return {
		...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
		type: typeof raw.type === 'string' && raw.type ? raw.type : 'paragraph',
		...(hasEntries(raw.data)
			? { data: { ...(raw.data as Record<string, SerializableContent>) } }
			: {}),
		content,
		...(children.length ? { children } : {})
	};
};

/** Convert a v9 `JsonDoc` (`runs`) or v8 `JSONDoc` (`content`) into v8 `JSONDoc` (`content`). */
export const toContent = (doc: JsonDoc | JSONDoc): JSONDoc => {
	const raw = doc as { data?: Record<string, SerializableContent>; children?: readonly unknown[] };
	const children = (Array.isArray(raw?.children) ? raw.children : []).map((b) =>
		blockToContent((b ?? {}) as AnyBlock)
	);
	return {
		...(hasEntries(raw?.data) ? { data: { ...raw.data } } : {}),
		children
	};
};

const V9_TO_FORM_TYPE: Record<string, string> = {
	bullet: 'bulleted-list-item',
	ordered: 'numbered-list-item',
	todo: 'todo-item'
};

const formMarks = (raw: unknown): Record<string, SerializableContent> | undefined => {
	if (!hasEntries(raw)) return undefined;
	const out: Record<string, SerializableContent> = {};
	let count = 0;
	for (const [k, v] of Object.entries(raw)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === 'link' && typeof v === 'string') {
			out.link = { href: v };
			count++;
			continue;
		}
		if (k === 'textColor') {
			if (out.color === undefined && raw.color === undefined) {
				out.color = v as SerializableContent;
				count++;
			}
			continue;
		}
		if (k === 'backgroundColor') {
			if (out.highlight === undefined && raw.highlight === undefined) {
				out.highlight = v as SerializableContent;
				count++;
			}
			continue;
		}
		out[k] = v as SerializableContent;
		count++;
	}
	return count > 0 ? out : undefined;
};

const toFormPart = (item: unknown): JSONText | JSONInlineBlock | null => {
	if (typeof item !== 'object' || item === null) return null;
	const rec = item as AnyPart;
	const isInline =
		rec.atom === true ||
		rec.kind === 'inline' ||
		(typeof rec.type === 'string' && !('text' in rec));
	if (isInline) {
		const rawType = typeof rec.type === 'string' ? rec.type : '';
		const data = hasEntries(rec.data) ? { ...rec.data } : undefined;
		if (rawType === 'equation') {
			const eqData = { ...(data ?? {}) };
			if (typeof eqData.tex === 'string' && eqData.expression === undefined) {
				eqData.expression = eqData.tex;
			}
			return {
				...(typeof rec.id === 'string' && rec.id ? { id: rec.id } : {}),
				type: 'inlineEquation',
				data: eqData
			};
		}
		return {
			...(typeof rec.id === 'string' && rec.id ? { id: rec.id } : {}),
			type: rawType,
			...(data ? { data } : {})
		};
	}
	if (typeof rec.text === 'string') {
		const marks = formMarks(rec.marks);
		return marks ? { text: rec.text, marks } : { text: rec.text };
	}
	return null;
};

const blockToForm = (raw: AnyBlock): JSONBlock => {
	const rawType = typeof raw.type === 'string' && raw.type ? raw.type : 'paragraph';
	const type = V9_TO_FORM_TYPE[rawType] ?? rawType;
	const data = hasEntries(raw.data)
		? ({ ...raw.data } as Record<string, SerializableContent>)
		: undefined;

	if (type === 'heading' && data && (data.level === 1 || data.level === 2 || data.level === 3)) {
		data.level = `h${data.level}`;
	}
	if (
		type === 'equation' &&
		data &&
		typeof data.tex === 'string' &&
		data.expression === undefined
	) {
		data.expression = data.tex;
	}

	const rawParts = Array.isArray(raw.runs)
		? raw.runs
		: Array.isArray(raw.content)
			? raw.content
			: [];
	const content: (JSONText | JSONInlineBlock)[] = [];
	for (const item of rawParts) {
		const p = toFormPart(item);
		if (p) content.push(p);
	}

	const rawChildren = Array.isArray(raw.children) ? (raw.children as AnyBlock[]) : [];
	if (
		type === 'code' &&
		content.length > 0 &&
		!rawChildren.some((c) => c && typeof c === 'object' && c.type === 'codeLine')
	) {
		const text = content.map((p) => ('text' in p ? p.text : '')).join('');
		const lines: JSONBlock[] = text
			.split('\n')
			.map((line) => ({ type: 'codeLine', content: line ? [{ text: line }] : [] }));
		const extra = rawChildren.map((c) => blockToForm(c ?? {}));
		return {
			...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
			type: 'code',
			...(data ? { data } : {}),
			content: [],
			children: [...lines, ...extra]
		};
	}

	const children = rawChildren.map((c) => blockToForm(c ?? {}));
	return {
		...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
		type,
		...(data ? { data } : {}),
		content,
		...(children.length ? { children } : {})
	};
};

/**
 * Convert a v9 `JsonDoc`, v8 `JSONDoc`, or block array into the `JSONDoc` form shape
 * consumed by `edytor/export` (`forms.ts` HTML/Markdown writers).
 */
export const toFormShape = (
	input: JsonDoc | JSONDoc | readonly (BlockSpec | JSONBlock)[]
): JSONDoc => {
	if (Array.isArray(input)) {
		return { children: input.map((b) => blockToForm((b ?? {}) as AnyBlock)) };
	}
	const raw = input as {
		data?: Record<string, SerializableContent>;
		children?: readonly unknown[];
	};
	const children = (Array.isArray(raw?.children) ? raw.children : []).map((b) =>
		blockToForm((b ?? {}) as AnyBlock)
	);
	return {
		...(hasEntries(raw?.data) ? { data: { ...raw.data } } : {}),
		children
	};
};

const stripBlockMarkSuggestions = (block: BlockSpec): BlockSpec => {
	let runs: ContentRun[] | undefined;
	if (block.runs?.length) {
		const next: ContentRun[] = [];
		for (const r of block.runs) {
			if ('atom' in r) {
				next.push(r);
				continue;
			}
			const m = r.marks;
			if (m && m.suggestionInsert) continue;
			let cleaned = m;
			if (m && 'suggestionDelete' in m) {
				const copy: Marks = { ...m };
				delete copy.suggestionDelete;
				cleaned = Object.keys(copy).length ? copy : undefined;
			}
			const prev = next.at(-1);
			if (prev && !('atom' in prev) && shallowEqMarks(prev.marks, cleaned)) {
				next[next.length - 1] = cleaned
					? { text: (prev as TextRun).text + r.text, marks: cleaned }
					: { text: (prev as TextRun).text + r.text };
			} else {
				next.push(cleaned ? { text: r.text, marks: cleaned } : { text: r.text });
			}
		}
		runs = next;
	}
	const children = block.children?.map(stripBlockMarkSuggestions);
	return {
		...(block.id !== undefined ? { id: block.id } : {}),
		type: block.type,
		...(block.data ? { data: block.data } : {}),
		...(runs?.length ? { runs } : {}),
		...(children?.length ? { children } : {})
	};
};

/**
 * Strip legacy mark-based suggestions (`suggestionInsert` / `suggestionDelete`)
 * from a v9 `JsonDoc`, returning the accepted-base projection (insertions omitted,
 * proposed deletions restored as normal text, adjacent runs coalesced).
 */
export const withoutMarkSuggestions = (doc: JsonDoc): JsonDoc => ({
	...(doc.data ? { data: doc.data } : {}),
	children: doc.children.map(stripBlockMarkSuggestions)
});
