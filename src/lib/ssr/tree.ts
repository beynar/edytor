/**
 * Pure, deterministic, Worker-safe SSR tree builder for Edytor documents.
 *
 * Converts a `JsonDoc` (or live `Editor`) into a structured, XSS-safe
 * `StaticNode[]` tree matching `createRenderer` DOM structure so SSR markup
 * shares the exact `notion.css` layout rules with zero CLS and zero `{@html}`.
 */
import type {
	AtomDef,
	AtomRun,
	BlockDef,
	BlockRecord,
	BlockSpec,
	ContentRun,
	Editor,
	JsonDoc,
	MarkDef,
	Marks
} from '../core/types.js';
import {
	safeMediaSrc,
	safeWebUrl,
	sanitizeCssColorValue,
	sanitizeLinkHref
} from '../utils/sanitize.js';

export type StaticElementNode = {
	readonly tag: string;
	readonly attrs?: Readonly<Record<string, string>>;
	readonly children?: readonly StaticNode[];
};

export type StaticNode = string | StaticElementNode;

export type StaticTreeKinds = {
	readonly blocks?: Readonly<Record<string, BlockDef>>;
	readonly marks?: Readonly<Record<string, MarkDef>>;
	readonly atoms?: Readonly<Record<string, AtomDef>>;
};

type KindMap<T> = Readonly<Record<string, T>> | ReadonlyMap<string, T>;
type KindsInput =
	| StaticTreeKinds
	| {
			readonly blocks?: KindMap<BlockDef>;
			readonly marks?: KindMap<MarkDef>;
			readonly atoms?: KindMap<AtomDef>;
	  };

const SAFE_TAG = /^[a-z][a-z0-9-]*$/i;
const SAFE_ATTR_NAME = /^[a-z_:][a-z0-9_.:-]*$/i;
const SAFE_DATA_IMAGE = /^data:image\/(?!svg)[a-z0-9.+-]+[;,]/i;
const UNSAFE_STYLE = /(?:url|expression)\s*\(|@import|behavior\s*:|-moz-binding|[<>]/i;
const RTL_RE = /[\u0591-\u07FF\u200F\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const LTR_RE = /[A-Za-z\u00C0-\u02B8\u0370-\u0590\u0800-\u1FFF\u2C00-\uFB1C]/;

const UNSAFE_TAGS: Readonly<Record<string, 1>> = {
	script: 1,
	style: 1,
	iframe: 1,
	object: 1,
	embed: 1,
	link: 1,
	meta: 1,
	base: 1,
	applet: 1,
	form: 1,
	frame: 1,
	frameset: 1,
	noscript: 1,
	template: 1,
	title: 1,
	head: 1,
	html: 1,
	body: 1
};

const VOID_TAGS: Readonly<Record<string, 1>> = {
	area: 1,
	base: 1,
	br: 1,
	col: 1,
	embed: 1,
	hr: 1,
	img: 1,
	input: 1,
	link: 1,
	meta: 1,
	param: 1,
	source: 1,
	track: 1,
	wbr: 1
};

const DEFAULT_MARK_TAGS: Readonly<Record<string, string>> = {
	bold: 'strong',
	italic: 'em',
	underline: 'u',
	strike: 's',
	code: 'code',
	superscript: 'sup',
	subscript: 'sub'
};

const DEFAULT_CONTAINER_TYPES: Readonly<Record<string, 1>> = {
	table: 1,
	tableRow: 1,
	columns: 1,
	column: 1
};

const DEFAULT_VOID_TYPES: Readonly<Record<string, 1>> = {
	divider: 1,
	image: 1,
	video: 1,
	audio: 1,
	file: 1,
	embed: 1,
	bookmark: 1,
	page: 1,
	equation: 1
};

const hasOwn = (obj: Record<string, unknown>, key: string): boolean =>
	Object.prototype.hasOwnProperty.call(obj, key);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const tryCall = <T>(fn: () => T, fallback: T): T => {
	try {
		return fn();
	} catch {
		return fallback;
	}
};

const safeTag = (raw: unknown, fallback: string): string => {
	const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
	return t && SAFE_TAG.test(t) && !hasOwn(UNSAFE_TAGS, t) ? t : fallback;
};

const sanitizeSrc = (raw: unknown): string | null => {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (SAFE_DATA_IMAGE.test(trimmed)) return trimmed;
	return sanitizeLinkHref(trimmed) ?? safeMediaSrc(trimmed);
};

const sanitizeStyle = (raw: string): string | null => {
	const trimmed = raw.trim();
	if (!trimmed || UNSAFE_STYLE.test(trimmed)) return null;
	return trimmed;
};

const lookupKind = <T>(source: KindMap<T> | undefined, key: string): T | undefined => {
	if (!source) return undefined;
	if (typeof (source as ReadonlyMap<string, T>).get === 'function')
		return (source as ReadonlyMap<string, T>).get(key);
	return hasOwn(source as Record<string, unknown>, key)
		? (source as Readonly<Record<string, T>>)[key]
		: undefined;
};

const applySafeAttrs = (
	target: Record<string, string>,
	attrs: Record<string, string | null | undefined> | null | undefined
): void => {
	if (!attrs || typeof attrs !== 'object') return;
	for (const [rawKey, rawVal] of Object.entries(attrs)) {
		const key = rawKey.trim();
		if (!key || !SAFE_ATTR_NAME.test(key)) continue;
		const lower = key.toLowerCase();
		if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'formaction') continue;
		if (rawVal == null) {
			delete target[key];
			continue;
		}
		const val = String(rawVal);
		if (lower === 'href' || lower === 'xlink:href') {
			const safe = sanitizeLinkHref(val);
			if (safe) target[key] = safe;
			else delete target[key];
			continue;
		}
		if (lower === 'src') {
			const safe = sanitizeSrc(val);
			if (safe) target[key] = safe;
			else delete target[key];
			continue;
		}
		if (lower === 'style') {
			const safe = sanitizeStyle(val);
			if (safe) target[key] = safe;
			else delete target[key];
			continue;
		}
		target[key] = val;
	}
};

const el = (
	tag: string,
	attrs?: Record<string, string>,
	children?: readonly StaticNode[]
): StaticElementNode => {
	const safe = safeTag(tag, 'div');
	const hasAttrs = !!attrs && Object.keys(attrs).length > 0;
	const hasChildren = !hasOwn(VOID_TAGS, safe) && !!children && children.length > 0;
	return {
		tag: safe,
		...(hasAttrs ? { attrs } : {}),
		...(hasChildren ? { children } : {})
	};
};

const markEntries = (marks?: Marks): [string, unknown][] =>
	marks
		? Object.entries(marks)
				.filter(([, v]) => v != null && v !== false)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

const headingLevel = (data: Record<string, unknown>): 1 | 2 | 3 => {
	const v = data.level;
	return v === 2 || v === 'h2' ? 2 : v === 3 || v === 'h3' ? 3 : 1;
};

const defaultBlockTag = (type: string, data: Record<string, unknown>): string => {
	if (type === 'heading') return `h${headingLevel(data)}`;
	if (type === 'quote') return 'blockquote';
	if (type === 'code') return 'pre';
	if (type === 'divider') return 'hr';
	if (
		type === 'bullet' ||
		type === 'bulleted-list-item' ||
		type === 'ordered' ||
		type === 'numbered-list-item' ||
		type === 'todo' ||
		type === 'todo-item' ||
		type === 'toggle' ||
		type === 'callout' ||
		type === 'tableCell'
	)
		return 'div';
	return 'p';
};

const defaultBlockAttrs = (
	type: string,
	data: Record<string, unknown>,
	childCount: number
): Record<string, string | null> | undefined => {
	const color = sanitizeCssColorValue(data.color);
	const background = sanitizeCssColorValue(data.background);
	const base: Record<string, string | null> = {};
	if (color) base['data-edytor-color'] = color;
	if (background) base['data-edytor-background'] = background;

	if (type === 'todo' || type === 'todo-item') base['data-checked'] = `${!!data.checked}`;
	else if (type === 'toggle') base['data-open'] = `${!!data.open}`;
	else if (type === 'callout') {
		base['data-icon'] = typeof data.icon === 'string' ? data.icon : '💡';
		const tone = str(data.tone);
		if (tone) base['data-tone'] = tone;
	} else if (type === 'table') {
		base['data-edytor-table'] = '';
		if (data.headerRow) base['data-edytor-table-header-row'] = 'true';
		if (data.headerColumn) base['data-edytor-table-header-column'] = 'true';
		base['data-edytor-table-full-width'] = `${data.fullWidth !== false}`;
	} else if (type === 'tableRow') base['data-edytor-table-row'] = '';
	else if (type === 'tableCell') base['data-edytor-table-cell'] = '';
	else if (type === 'columns') {
		base.class = 'v9-columns';
		base['data-edytor-columns'] = '';
		const cnt = Number(data.count);
		base['data-columns'] = String(
			Number.isFinite(cnt) && cnt > 0 ? Math.floor(cnt) : childCount || 2
		);
	} else if (type === 'column') {
		base.class = 'v9-column';
		base['data-edytor-column'] = '';
		const w = Number(data.width);
		if (Number.isFinite(w) && w > 0) base.style = `flex: ${w} 1 0`;
	}
	return Object.keys(base).length ? base : undefined;
};

const defaultContentAttrs = (
	type: string,
	data: Record<string, unknown>
): Record<string, string | null> | undefined => {
	const attrs: Record<string, string | null> = {};
	const color = sanitizeCssColorValue(data.color);
	const background = sanitizeCssColorValue(data.background);
	if (color) attrs['data-edytor-color'] = color;
	if (background) attrs['data-edytor-background'] = background;

	if (type === 'heading') attrs['data-level'] = `${headingLevel(data)}`;
	else if (type === 'bullet' || type === 'bulleted-list-item') attrs['data-list'] = 'bullet';
	else if (type === 'ordered' || type === 'numbered-list-item') attrs['data-list'] = 'ordered';
	else if (type === 'todo' || type === 'todo-item') {
		attrs.class = 'v9-todo-text';
		attrs['data-checked'] = `${!!data.checked}`;
	} else if (type === 'toggle') {
		attrs.class = 'v9-toggle-summary';
		attrs['data-open'] = `${!!data.open}`;
	} else if (type === 'callout') {
		attrs.class = 'v9-callout-content';
		attrs['data-icon'] = typeof data.icon === 'string' ? data.icon : '💡';
		const tone = str(data.tone);
		if (tone) attrs['data-tone'] = tone;
	} else if (type === 'code') {
		attrs.class = 'th-code';
		attrs['data-language'] = str(data.language);
	}
	return Object.keys(attrs).length ? attrs : undefined;
};

const renderAtom = (run: AtomRun, atoms: KindMap<AtomDef> | undefined): StaticElementNode => {
	const def = lookupKind(atoms, run.type);
	const tag = safeTag(def?.tag, 'span');
	const attrs: Record<string, string> = {
		'data-edytor-atom': str(run.id),
		'data-edytor-atom-type': str(run.type),
		contenteditable: 'false'
	};
	if (def?.class) attrs.class = def.class;
	const d = run.data;

	if (run.type === 'mention') {
		const id = str(d?.id);
		if (id) attrs['data-mention-id'] = id;
		const raw = d?.label ?? id;
		const label = raw != null && String(raw) ? String(raw) : '';
		const text = label ? (label.startsWith('@') ? label : `@${label}`) : '';
		return el(tag, attrs, text ? [text] : undefined);
	}

	if (run.type === 'pageLink') {
		const id = str(d?.id);
		if (id) attrs['data-page-id'] = id;
		const title = str(d?.title) || str(d?.label) || 'Untitled';
		const icon = typeof d?.icon === 'string' ? d.icon : '📄';
		const href = sanitizeLinkHref(d?.href);
		const kids: StaticNode[] = [];
		if (icon) kids.push(el('span', { class: 'icon' }, [icon]), ' ');
		kids.push(
			el(
				href ? 'a' : 'span',
				href ? { class: 'title', href, rel: 'noopener noreferrer' } : { class: 'title' },
				[title]
			)
		);
		return el(tag, attrs, kids);
	}

	if (run.type === 'equation') {
		attrs['data-edytor-inline-equation'] = '';
		const tex = str(d?.tex ?? d?.expression);
		return el(tag, attrs, tex ? [tex] : undefined);
	}

	const label = d?.label != null ? String(d.label) : '';
	return el(tag, attrs, label ? [label] : undefined);
};

const renderRuns = (
	runs: readonly ContentRun[],
	marks: KindMap<MarkDef> | undefined,
	atoms: KindMap<AtomDef> | undefined
): StaticNode[] => {
	if (!runs.length) return [el('br')];
	const out: StaticNode[] = [];
	for (const run of runs) {
		if ('atom' in run) {
			if (run.atom) out.push(renderAtom(run, atoms));
			continue;
		}
		const text = typeof run.text === 'string' ? run.text : '';
		const active = markEntries(run.marks);
		let node: StaticNode = text;
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			const def = lookupKind(marks, name) ?? lookupKind(marks, name.split(':')[0]!);
			const attrs: Record<string, string> = { 'data-edytor-mark': name };
			let tag: string;
			if (def) {
				tag = safeTag(def.tag, 'span');
				if (def.class) attrs.class = def.class;
				if (def.attrs) {
					const custom = tryCall(() => def.attrs!(value), undefined);
					applySafeAttrs(attrs, custom);
				}
			} else if (name === 'link') {
				tag = 'a';
				const rawHref =
					typeof value === 'string'
						? value
						: (value as { href?: unknown } | null | undefined)?.href;
				const href = sanitizeLinkHref(rawHref);
				if (href) {
					attrs.href = href;
					attrs.rel = 'noopener noreferrer';
					attrs.target = '_blank';
				}
			} else if (name === 'highlight') {
				tag = 'mark';
				const c = sanitizeCssColorValue(value);
				if (c) attrs.style = `background:${c}`;
			} else if (name === 'textColor' || name === 'color') {
				tag = 'span';
				const c = sanitizeCssColorValue(value);
				if (c) attrs.style = `color:${c}`;
			} else if (name === 'backgroundColor') {
				tag = 'span';
				const c = sanitizeCssColorValue(value);
				if (c) attrs.style = `background-color:${c}`;
			} else {
				tag = safeTag(
					hasOwn(DEFAULT_MARK_TAGS, name) ? DEFAULT_MARK_TAGS[name] : undefined,
					'span'
				);
			}
			node = hasOwn(VOID_TAGS, tag) ? el(tag, attrs) : el(tag, attrs, [node]);
		}
		out.push(node);
	}
	const lastRun = runs.at(-1);
	if (
		lastRun &&
		!('atom' in lastRun) &&
		typeof lastRun.text === 'string' &&
		lastRun.text.endsWith('\n')
	) {
		out.push(el('br', { 'data-edytor-trailing-br': 'true' }));
	}
	return out;
};

const plainTextOf = (runs: readonly ContentRun[]): string => {
	let s = '';
	for (const r of runs) if (!('atom' in r) && typeof r.text === 'string') s += r.text;
	return s;
};

const normalizeWidth = (v: unknown): number | null => {
	const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
	return Number.isFinite(n) && n >= 48 ? Math.round(n) : null;
};

const renderSpecialVoid = (
	type: string,
	data: Record<string, unknown>,
	runs: readonly ContentRun[],
	kinds: KindsInput | undefined
): StaticNode[] | null => {
	if (type === 'image') {
		const align = data.align === 'left' || data.align === 'right' ? data.align : 'center';
		const src = sanitizeSrc(data.src);
		const alt = str(data.alt);
		const w = normalizeWidth(data.width);
		const figKids: StaticNode[] = [];
		if (src) {
			const imgAttrs: Record<string, string> = { src, alt };
			if (w) {
				imgAttrs.width = `${w}`;
				imgAttrs.style = `width:${w}px`;
			}
			figKids.push(el('div', { class: 'v9-image-media' }, [el('img', imgAttrs)]));
		}
		if (runs.length) {
			figKids.push(
				el(
					'figcaption',
					{ 'data-edytor-content': '', class: 'v9-caption', style: 'white-space:pre-wrap' },
					renderRuns(runs, kinds?.marks, kinds?.atoms)
				)
			);
		} else {
			const cap = str(data.caption);
			if (cap) figKids.push(el('figcaption', { class: 'v9-caption' }, [cap]));
		}
		return [
			el('figure', { class: 'v9-image', 'data-edytor-image': '', 'data-align': align }, figKids)
		];
	}

	if (type === 'video' || type === 'audio') {
		const src = sanitizeSrc(data.src);
		const cap = str(data.caption);
		const kids: StaticNode[] = [];
		if (src) kids.push(el(type, { src, controls: '' }));
		if (cap) kids.push(el('figcaption', { class: 'v9-caption' }, [cap]));
		return [el('figure', { 'data-edytor-content': '' }, kids)];
	}

	if (type === 'file') {
		const src = sanitizeLinkHref(data.src) ?? safeMediaSrc(data.src);
		const name = str(data.name) || 'File';
		return [
			el(
				'div',
				{ 'data-edytor-content': '' },
				src
					? [
							el(
								'a',
								{ class: 'v9-file-link', href: src, rel: 'noopener noreferrer', target: '_blank' },
								[name]
							)
						]
					: undefined
			)
		];
	}

	if (type === 'embed') {
		const href = safeWebUrl(data.url ?? data.src);
		return [
			el(
				'figure',
				{ 'data-edytor-content': '', 'data-edytor-embed': '' },
				href
					? [
							el(
								'a',
								{
									class: 'v9-embed-fallback',
									href,
									rel: 'noopener noreferrer',
									target: '_blank'
								},
								[href]
							)
						]
					: undefined
			)
		];
	}

	if (type === 'bookmark') {
		const href = safeWebUrl(data.url);
		if (!href) return [el('div', { 'data-edytor-content': '' })];
		const title = str(data.title) || href;
		const desc = str(data.description);
		const aKids: StaticNode[] = [el('span', { class: 'v9-bookmark-title' }, [title])];
		if (desc) aKids.push(el('span', { class: 'v9-bookmark-description' }, [desc]));
		return [
			el('div', { 'data-edytor-content': '' }, [
				el(
					'a',
					{ class: 'v9-bookmark-link', href, rel: 'noopener noreferrer', target: '_blank' },
					aKids
				)
			])
		];
	}

	if (type === 'page') {
		const icon = typeof data.icon === 'string' ? data.icon : '📄';
		const title = str(data.title) || 'Untitled';
		return [
			el('div', { 'data-edytor-content': '' }, [
				el('button', { type: 'button', class: 'v9-page-btn' }, [icon ? `${icon} ${title}` : title])
			])
		];
	}

	if (type === 'equation') {
		const tex = str(data.tex ?? data.expression);
		return [
			el(
				'div',
				{ 'data-edytor-content': '', 'data-edytor-equation': '' },
				tex ? [el('code', { 'data-edytor-equation-source': '' }, [tex])] : undefined
			)
		];
	}

	return null;
};

/** Build a pure, XSS-safe static render tree from a `JsonDoc` and optional block/mark/atom definitions. */
export const staticTree = (doc: JsonDoc | null | undefined, kinds?: KindsInput): StaticNode[] => {
	if (!doc || !Array.isArray(doc.children) || !doc.children.length) return [];

	const renderBlocks = (
		specs: readonly BlockSpec[] | undefined,
		parentId: string | null
	): StaticNode[] => {
		if (!Array.isArray(specs) || !specs.length) return [];
		const out: StaticNode[] = [];
		for (const spec of specs) {
			if (!spec || typeof spec !== 'object') continue;
			const type = typeof spec.type === 'string' && spec.type ? spec.type : 'paragraph';
			const id = typeof spec.id === 'string' ? spec.id : '';
			const data = spec.data && typeof spec.data === 'object' ? spec.data : {};
			const rawRuns = Array.isArray(spec.runs) ? spec.runs : [];
			const childSpecs = Array.isArray(spec.children) ? spec.children : [];

			const def = lookupKind(kinds?.blocks, type);
			const record: BlockRecord = { id, type, parent: parentId, data, runs: rawRuns };

			const isContainer = !!def?.role?.container || (!def && hasOwn(DEFAULT_CONTAINER_TYPES, type));
			const isVoid = !!def?.role?.void || (!def && hasOwn(DEFAULT_VOID_TYPES, type));
			const hasCaption = !!def?.hasCaption || (!def && type === 'image');
			const editable = !isContainer && (!isVoid || hasCaption);

			const outerAttrs: Record<string, string> = {};
			if (id) outerAttrs.id = `block-${id}`;
			outerAttrs['data-edytor-block'] = id;
			outerAttrs['data-edytor-type'] = type;
			if (isVoid) outerAttrs.contenteditable = 'false';

			if (!def) applySafeAttrs(outerAttrs, defaultBlockAttrs(type, data, childSpecs.length));
			else if (def.blockAttrs) {
				const custom = tryCall(() => def.blockAttrs!(record), undefined);
				applySafeAttrs(outerAttrs, custom);
			}

			if (editable) {
				const txt = plainTextOf(rawRuns);
				const rtl = RTL_RE.exec(txt);
				const ltr = LTR_RE.exec(txt);
				if (rtl && (!ltr || rtl.index < ltr.index)) outerAttrs.dir = 'rtl';
			}

			if (type === 'table') {
				const kids = renderBlocks(childSpecs, id || null);
				out.push(
					el('div', outerAttrs, [
						el(
							'div',
							{
								class: 'v9-table-scroll',
								'data-edytor-table-scroll': '',
								style: 'position:relative'
							},
							[el('div', { 'data-edytor-children': '', 'data-edytor-table-grid': '' }, kids)]
						)
					])
				);
				continue;
			}

			if (isContainer) {
				const kids = renderBlocks(childSpecs, id || null);
				out.push(el('div', outerAttrs, [el('div', { 'data-edytor-children': '' }, kids)]));
				continue;
			}

			if (isVoid && type !== 'divider') {
				const special = renderSpecialVoid(type, data, rawRuns, kinds);
				if (special) {
					out.push(el('div', outerAttrs, special));
					continue;
				}
			}

			const rawTag = def?.tag
				? typeof def.tag === 'function'
					? tryCall(() => (def.tag as (b: BlockRecord) => string)(record), 'p')
					: def.tag
				: defaultBlockTag(type, data);
			const contentTag = safeTag(rawTag, 'p');

			const contentAttrs: Record<string, string> = { 'data-edytor-content': '' };
			if (def?.class) contentAttrs.class = def.class;
			if (editable && !hasOwn(VOID_TAGS, contentTag)) contentAttrs.style = 'white-space:pre-wrap';

			if (!def) applySafeAttrs(contentAttrs, defaultContentAttrs(type, data));
			else if (def.attrs) {
				const custom = tryCall(() => def.attrs!(record), undefined);
				applySafeAttrs(contentAttrs, custom);
			}
			if (type === 'callout') contentAttrs['data-edytor-callout-title'] = '';

			let contentChildren: StaticNode[] | undefined;
			if (editable && !hasOwn(VOID_TAGS, contentTag)) {
				const runs = def?.decorateRuns
					? tryCall(() => def.decorateRuns!(record), rawRuns)
					: rawRuns;
				contentChildren = renderRuns(runs, kinds?.marks, kinds?.atoms);
			}

			const inner: StaticNode[] = [];
			if (type === 'todo' || type === 'todo-item') {
				const cbAttrs: Record<string, string> = {
					type: 'checkbox',
					class: 'v9-todo-checkbox',
					'data-edytor-todo-checkbox': '',
					'aria-label': 'Toggle todo',
					contenteditable: 'false',
					disabled: ''
				};
				if (data.checked) cbAttrs.checked = '';
				inner.push(el('input', cbAttrs));
			} else if (type === 'toggle') {
				inner.push(
					el('button', {
						type: 'button',
						class: 'v9-toggle-btn',
						'data-edytor-toggle-btn': '',
						'aria-label': 'Toggle section',
						'aria-expanded': `${!!data.open}`,
						contenteditable: 'false'
					})
				);
			} else if (type === 'callout') {
				const icon = typeof data.icon === 'string' ? data.icon : '💡';
				const iconAttrs: Record<string, string> = {
					type: 'button',
					class: 'v9-callout-icon',
					'data-edytor-callout-icon': '',
					contenteditable: 'false',
					disabled: ''
				};
				if (!icon) iconAttrs['data-empty'] = '';
				inner.push(el('button', iconAttrs, icon ? [icon] : undefined));
			}

			inner.push(el(contentTag, contentAttrs, contentChildren));

			if (!isVoid && childSpecs.length) {
				const kids = renderBlocks(childSpecs, id || null);
				const kidsAttrs: Record<string, string> = { 'data-edytor-children': '' };
				if (type === 'toggle' && !data.open) kidsAttrs.hidden = '';
				inner.push(el('div', kidsAttrs, kids));
			}

			out.push(el('div', outerAttrs, inner));
		}
		return out;
	};

	return renderBlocks(doc.children, null);
};

/** Build a pure, XSS-safe static render tree from a live `Editor` instance and its registered definitions. */
export const staticTreeFromEditor = (editor: Editor): StaticNode[] =>
	staticTree(editor.doc.toJSON(), editor);
