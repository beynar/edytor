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
			readonly readonly?: boolean;
	  };

const MAX_DEPTH = 64;
const ED = 'data-edytor-';
const CONTENT = 'data-edytor-content';
const CHILDREN = 'data-edytor-children';
const CE = 'contenteditable';
const NOOPENER = 'noopener noreferrer';
const CAP_CLS = 'v9-caption';
const UNTITLED = 'Untitled';

const SAFE_TAG = /^[a-z][a-z0-9-]*$/i;
const SAFE_ATTR_NAME = /^[a-z_:][a-z0-9_.:-]*$/i;
const SAFE_DATA_IMAGE = /^data:image\/(?!svg)[a-z0-9.+-]+[;,]/i;
const UNSAFE_STYLE = /(?:url|expression)\s*\(|@import|behavior\s*:|-moz-binding|[<>]/i;
const RTL_RE = /[\u0591-\u07FF\u200F\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const LTR_RE = /[A-Za-z\u00C0-\u02B8\u0370-\u0590\u0800-\u1FFF\u2C00-\uFB1C]/;
const EMBED_ID_RE = /^[\w-]{1,128}$/;

const UNSAFE_TAG_RE =
	/^(?:script|style|iframe|object|embed|link|meta|base|applet|form|frame|frameset|noscript|template|title|head|html|body)$/;
const VOID_TAG_RE = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const CONTAINER_RE = /^(?:table|tableRow|columns|column)$/;
const VOID_TYPE_RE = /^(?:divider|image|video|audio|file|embed|bookmark|page|equation|toc)$/;
const DIV_BLOCK_RE =
	/^(?:bullet|bulleted-list-item|ordered|numbered-list-item|todo|todo-item|toggle|callout|tableCell)$/;

const DEFAULT_MARK_TAGS: Readonly<Record<string, string>> = {
	bold: 'strong',
	italic: 'em',
	underline: 'u',
	strike: 's',
	code: 'code',
	superscript: 'sup',
	subscript: 'sub'
};

const hasOwn = (obj: Record<string, unknown>, key: string): boolean =>
	Object.prototype.hasOwnProperty.call(obj, key);

const isRec = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === 'object' && !Array.isArray(v);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const safeStr = (v: unknown): string =>
	typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? `${v}` : '';

const safeNum = (v: unknown): number =>
	typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;

const tryCall = <T>(fn: () => T, fallback: T): T => {
	try {
		return fn();
	} catch {
		return fallback;
	}
};

const tableColW = (e: unknown): number | undefined => {
	const v = typeof e === 'number' ? e : isRec(e) ? e.width : 0;
	return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
};

const safeTag = (raw: unknown, fallback: string): string => {
	const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
	return t && SAFE_TAG.test(t) && !UNSAFE_TAG_RE.test(t) ? t : fallback;
};

const sanitizeSrc = (raw: unknown): string | null => {
	const t = typeof raw === 'string' ? raw.trim() : '';
	if (!t) return null;
	return SAFE_DATA_IMAGE.test(t) ? t : (sanitizeLinkHref(t) ?? safeMediaSrc(t));
};

const sanitizeStyle = (raw: string): string | null => {
	const t = raw.trim();
	return t && !UNSAFE_STYLE.test(t) ? t : null;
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
		const val =
			typeof rawVal === 'string'
				? rawVal
				: typeof rawVal === 'number' || typeof rawVal === 'boolean'
					? `${rawVal}`
					: null;
		if (val === null) continue;
		const safe =
			lower === 'href' || lower === 'xlink:href'
				? sanitizeLinkHref(val)
				: lower === 'src'
					? sanitizeSrc(val)
					: lower === 'style'
						? sanitizeStyle(val)
						: val;
		if (safe !== null) target[key] = safe;
		else delete target[key];
	}
};

const el = (
	tag: string,
	attrs?: Record<string, string>,
	children?: readonly StaticNode[]
): StaticElementNode => {
	const safe = safeTag(tag, 'div');
	return {
		tag: safe,
		...(attrs && Object.keys(attrs).length ? { attrs } : {}),
		...(!VOID_TAG_RE.test(safe) && children?.length ? { children } : {})
	};
};

const extA = (cls: string, href: string, kids: readonly StaticNode[]): StaticElementNode =>
	el('a', { class: cls, href, rel: NOOPENER, target: '_blank' }, kids);

const markEntries = (marks?: Marks): [string, unknown][] =>
	isRec(marks)
		? Object.entries(marks)
				.filter(([, v]) => v != null && v !== false)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

const headingLevel = (data: Record<string, unknown>): 1 | 2 | 3 => {
	const v = data.level;
	return v === 2 || v === 'h2' ? 2 : v === 3 || v === 'h3' ? 3 : 1;
};

const defaultBlockTag = (type: string, data: Record<string, unknown>): string =>
	type === 'heading'
		? `h${headingLevel(data)}`
		: type === 'quote'
			? 'blockquote'
			: type === 'code'
				? 'pre'
				: type === 'divider'
					? 'hr'
					: DIV_BLOCK_RE.test(type)
						? 'div'
						: 'p';

const colorAttrs = (data: Record<string, unknown>): Record<string, string | null> => {
	const out: Record<string, string | null> = {};
	const c = sanitizeCssColorValue(data.color);
	const bg = sanitizeCssColorValue(data.background);
	if (c) out[`${ED}color`] = c;
	if (bg) out[`${ED}background`] = bg;
	return out;
};

const defaultBlockAttrs = (
	type: string,
	data: Record<string, unknown>,
	childCount: number
): Record<string, string | null> | undefined => {
	const base = colorAttrs(data);
	if (type === 'todo' || type === 'todo-item') base['data-checked'] = `${!!data.checked}`;
	else if (type === 'toggle') base['data-open'] = `${!!data.open}`;
	else if (type === 'callout') {
		base['data-icon'] = typeof data.icon === 'string' ? data.icon : '💡';
		const tone = str(data.tone);
		if (tone) base['data-tone'] = tone;
	} else if (type === 'table') {
		base[`${ED}table`] = '';
		if (data.headerRow) base[`${ED}table-header-row`] = 'true';
		if (data.headerColumn) base[`${ED}table-header-column`] = 'true';
		base[`${ED}table-full-width`] = `${data.fullWidth !== false}`;
	} else if (type === 'tableRow') base[`${ED}table-row`] = '';
	else if (type === 'tableCell') base[`${ED}table-cell`] = '';
	else if (type === 'columns') {
		base.class = 'v9-columns';
		base[`${ED}columns`] = '';
		const cnt = safeNum(data.count);
		base['data-columns'] = `${Number.isFinite(cnt) && cnt > 0 ? Math.floor(cnt) : childCount || 2}`;
	} else if (type === 'column') {
		base.class = 'v9-column';
		base[`${ED}column`] = '';
		const w = safeNum(data.width);
		if (Number.isFinite(w) && w > 0) base.style = `flex: ${w} 1 0`;
	}
	return Object.keys(base).length ? base : undefined;
};

const defaultContentAttrs = (
	type: string,
	data: Record<string, unknown>
): Record<string, string | null> | undefined => {
	const attrs = colorAttrs(data);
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
	const atomType = str(run.type);
	const def = lookupKind(atoms, atomType);
	const tag = safeTag(def?.tag, 'span');
	const attrs: Record<string, string> = {
		[`${ED}atom`]: str(run.id),
		[`${ED}atom-type`]: atomType,
		[CE]: 'false'
	};
	if (typeof def?.class === 'string' && def.class) attrs.class = def.class;
	const d = isRec(run.data) ? run.data : undefined;

	if (atomType === 'mention') {
		const id = str(d?.id);
		if (id) attrs['data-mention-id'] = id;
		const label = safeStr(d?.label) || id;
		const text = label ? (label.startsWith('@') ? label : `@${label}`) : '';
		return el(tag, attrs, text ? [text] : undefined);
	}

	if (atomType === 'pageLink') {
		const id = str(d?.id);
		if (id) attrs['data-page-id'] = id;
		const title = str(d?.title) || str(d?.label) || UNTITLED;
		const icon = typeof d?.icon === 'string' ? d.icon : '📄';
		const href = sanitizeLinkHref(d?.href);
		const kids: StaticNode[] = [];
		if (icon) kids.push(el('span', { class: 'icon' }, [icon]), ' ');
		kids.push(
			el(href ? 'a' : 'span', href ? { class: 'title', href, rel: NOOPENER } : { class: 'title' }, [
				title
			])
		);
		return el(tag, attrs, kids);
	}

	if (atomType === 'equation') {
		attrs[`${ED}inline-equation`] = '';
		const tex = str(d?.tex) || str(d?.expression);
		return el(tag, attrs, tex ? [tex] : undefined);
	}

	const label = safeStr(d?.label);
	return el(tag, attrs, label ? [label] : undefined);
};

const renderRuns = (
	runs: readonly ContentRun[],
	marks: KindMap<MarkDef> | undefined,
	atoms: KindMap<AtomDef> | undefined
): StaticNode[] => {
	if (!runs.length) return [el('br')];
	const out: StaticNode[] = [];
	let lastRun: ContentRun | undefined;
	for (const run of runs) {
		if (!run || typeof run !== 'object') continue;
		lastRun = run;
		if ('atom' in run) {
			if (run.atom) out.push(renderAtom(run, atoms));
			continue;
		}
		const active = markEntries(run.marks);
		let node: StaticNode = typeof run.text === 'string' ? run.text : '';
		for (let i = active.length - 1; i >= 0; i--) {
			const [name, value] = active[i]!;
			const def = lookupKind(marks, name) ?? lookupKind(marks, name.split(':')[0]!);
			const attrs: Record<string, string> = { [`${ED}mark`]: name };
			let tag = 'span';
			if (def) {
				tag = safeTag(def.tag, 'span');
				if (typeof def.class === 'string' && def.class) attrs.class = def.class;
				if (def.attrs)
					applySafeAttrs(
						attrs,
						tryCall(() => def.attrs!(value), undefined)
					);
			} else if (name === 'link') {
				tag = 'a';
				const href = sanitizeLinkHref(
					typeof value === 'string' ? value : isRec(value) ? value.href : undefined
				);
				if (href) Object.assign(attrs, { href, rel: NOOPENER, target: '_blank' });
			} else if (
				name === 'highlight' ||
				name === 'textColor' ||
				name === 'color' ||
				name === 'backgroundColor'
			) {
				if (name === 'highlight') tag = 'mark';
				const c = sanitizeCssColorValue(value);
				if (c)
					attrs.style = `${name === 'highlight' ? 'background' : name === 'backgroundColor' ? 'background-color' : 'color'}:${c}`;
			} else {
				tag = safeTag(
					hasOwn(DEFAULT_MARK_TAGS, name) ? DEFAULT_MARK_TAGS[name] : undefined,
					'span'
				);
			}
			node = VOID_TAG_RE.test(tag) ? el(tag, attrs) : el(tag, attrs, [node]);
		}
		out.push(node);
	}
	if (!out.length) return [el('br')];
	if (
		lastRun &&
		!('atom' in lastRun) &&
		typeof lastRun.text === 'string' &&
		lastRun.text.endsWith('\n')
	) {
		out.push(el('br', { [`${ED}trailing-br`]: 'true' }));
	}
	return out;
};

const plainTextOf = (runs: readonly ContentRun[]): string => {
	let s = '';
	for (const r of runs)
		if (r && typeof r === 'object' && !('atom' in r) && typeof r.text === 'string') s += r.text;
	return s;
};

const normalizeWidth = (v: unknown): number | null => {
	const n = safeNum(v);
	return Number.isFinite(n) && n >= 48 ? Math.round(n) : null;
};

const fileNameOf = (src: string): string =>
	tryCall(() => {
		const last = new URL(src).pathname.split('/').filter(Boolean).at(-1);
		return last ? tryCall(() => decodeURIComponent(last), last) : src;
	}, src);

const resolveEmbed = (raw: unknown): [string, string] | null => {
	const href = safeWebUrl(raw);
	const u = href ? tryCall(() => new URL(href), null) : null;
	if (!u) return null;
	const h = u.hostname,
		p = u.pathname.split('/').filter(Boolean),
		[a = '', b = '', c = ''] = p,
		ratio = 'width:100%;aspect-ratio:16 / 9';
	if (/^(?:(?:www|m|music)\.)?youtube\.com$|^youtu\.be$|^www\.youtube-nocookie\.com$/.test(h)) {
		const id =
			h === 'youtu.be'
				? a
				: a === 'watch'
					? u.searchParams.get('v')
					: /^(?:shorts|embed|live)$/.test(a)
						? b
						: '';
		return id && /^[\w-]{11}$/.test(id) ? ['YouTube', ratio] : null;
	}
	if (/^(?:(?:www|player)\.)?vimeo\.com$/.test(h))
		return /^\d{1,12}$/.test(h[0] === 'p' ? (a === 'video' ? b : '') : a) ? ['Vimeo', ratio] : null;
	if (/^(?:www\.)?loom\.com$/.test(h))
		return /^(?:share|embed)$/.test(a) && /^[\da-f]{32}$/i.test(b) ? ['Loom', ratio] : null;
	if (/^(?:www\.)?figma\.com$/.test(h))
		return /^(?:file|design|proto|board|slides|deck)$/.test(a) && EMBED_ID_RE.test(b)
			? ['Figma', ratio]
			: null;
	if (h === 'codepen.io')
		return EMBED_ID_RE.test(a) && /^(?:pen|embed)$/.test(b) && EMBED_ID_RE.test(c)
			? ['CodePen', 'width:100%;height:400px']
			: null;
	if (h === 'open.spotify.com') {
		const q = /^(?:embed|intl-[a-z-]+)$/i.test(a) ? p.slice(1) : p;
		return /^(?:track|album|playlist|episode|show|artist)$/.test(q[0] ?? '') &&
			/^[a-z\d]{1,64}$/i.test(q[1] ?? '')
			? ['Spotify', 'width:100%;height:352px']
			: null;
	}
	return null;
};

type TocHeading = { readonly id: string; readonly level: number; readonly text: string };

const voidSlot = (
	tag: string,
	def: BlockDef | undefined,
	record: BlockRecord,
	defaultClass: string,
	extra?: Record<string, string>,
	kids?: readonly StaticNode[]
): StaticElementNode => {
	const attrs: Record<string, string> = { [CONTENT]: '', ...extra };
	const cls = def ? (typeof def.class === 'string' ? def.class : '') : defaultClass;
	if (cls) attrs.class = cls;
	if (def?.attrs)
		applySafeAttrs(
			attrs,
			tryCall(() => def.attrs!(record), undefined)
		);
	return el(tag, attrs, kids);
};

const renderSpecialVoid = (
	type: string,
	data: Record<string, unknown>,
	runs: readonly ContentRun[],
	kinds: KindsInput | undefined,
	def: BlockDef | undefined,
	record: BlockRecord,
	getHeadings: () => readonly TocHeading[]
): StaticNode[] | null => {
	if (type === 'image') {
		const align = data.align === 'left' || data.align === 'right' ? data.align : 'center';
		const src = sanitizeSrc(data.src);
		const w = normalizeWidth(data.width);
		const figKids: StaticNode[] = [];
		if (src) {
			const imgAttrs: Record<string, string> = { src, alt: str(data.alt) };
			if (w) Object.assign(imgAttrs, { width: `${w}`, style: `width:${w}px` });
			figKids.push(el('div', { class: 'v9-image-media' }, [el('img', imgAttrs)]));
		}
		if (runs.length) {
			figKids.push(
				voidSlot(
					'figcaption',
					def,
					record,
					CAP_CLS,
					{ style: 'white-space:pre-wrap' },
					renderRuns(runs, kinds?.marks, kinds?.atoms)
				)
			);
		} else {
			const cap = str(data.caption);
			const capCls = def ? (typeof def.class === 'string' ? def.class : '') : CAP_CLS;
			if (cap) figKids.push(el('figcaption', capCls ? { class: capCls } : undefined, [cap]));
		}
		return [el('figure', { class: 'v9-image', [`${ED}image`]: '', 'data-align': align }, figKids)];
	}

	if (type === 'video' || type === 'audio') {
		const src = sanitizeSrc(data.src);
		const cap = str(data.caption);
		const kids: StaticNode[] = [];
		if (src) kids.push(el(type, { src, controls: 'true' }));
		if (cap) kids.push(el('figcaption', { class: CAP_CLS }, [cap]));
		return [voidSlot('figure', def, record, `v9-${type}`, undefined, kids)];
	}

	if (type === 'file') {
		const src = sanitizeLinkHref(data.src) ?? safeMediaSrc(data.src);
		const name = str(data.name) || (src ? fileNameOf(src) : '') || 'File';
		return [
			voidSlot(
				'div',
				def,
				record,
				'v9-file',
				undefined,
				src ? [extA('v9-file-link', src, [name])] : undefined
			)
		];
	}

	if (type === 'embed') {
		const raw = data.url ?? data.src;
		const resolved = resolveEmbed(raw);
		const href = !resolved ? safeWebUrl(raw) : null;
		return [
			voidSlot(
				'figure',
				def,
				record,
				'v9-embed',
				{ [`${ED}embed`]: '' },
				resolved
					? [
							el('div', {
								class: 'v9-embed-frame',
								role: 'region',
								'aria-label': resolved[0],
								style: resolved[1]
							})
						]
					: href
						? [extA('v9-embed-fallback', href, [href])]
						: undefined
			)
		];
	}

	if (type === 'bookmark') {
		const href = safeWebUrl(data.url);
		if (!href) return [voidSlot('div', def, record, 'v9-bookmark')];
		const aKids: StaticNode[] = [
			el('span', { class: 'v9-bookmark-title' }, [str(data.title) || href])
		];
		const desc = str(data.description);
		if (desc) aKids.push(el('span', { class: 'v9-bookmark-description' }, [desc]));
		return [
			voidSlot('div', def, record, 'v9-bookmark', undefined, [
				extA('v9-bookmark-link', href, aKids)
			])
		];
	}

	if (type === 'page') {
		const icon = typeof data.icon === 'string' ? data.icon : '📄';
		const title = str(data.title) || UNTITLED;
		return [
			voidSlot('div', def, record, 'v9-page', undefined, [
				el('button', { type: 'button', class: 'v9-page-btn' }, [icon ? `${icon} ${title}` : title])
			])
		];
	}

	if (type === 'equation') {
		const tex = str(data.tex) || str(data.expression);
		return [
			voidSlot(
				'div',
				def,
				record,
				'v9-equation',
				{ [`${ED}equation`]: '', 'data-tex': tex },
				tex.trim()
					? [
							el('span', { class: 'katex-display', style: 'display:block;margin:1em 0' }, [
								el('code', { class: 'v9-tex', [`${ED}equation-source`]: '' }, [tex])
							])
						]
					: [
							el('span', { [`${ED}equation-placeholder`]: '' }, [
								el('span', { [`${ED}equation-icon`]: '' }, ['√x']),
								el('span', undefined, ['Add a TeX equation'])
							])
						]
			)
		];
	}

	if (type === 'toc') {
		return [
			voidSlot('nav', def, record, '', { [`${ED}toc`]: '', 'aria-label': 'Table of contents' }, [
				el(
					'ul',
					{ [`${ED}toc-list`]: '' },
					getHeadings().map((h) => {
						const lvl = `${h.level}`;
						return el('li', { [`${ED}toc-item`]: '', 'data-level': lvl }, [
							el(
								'a',
								{
									href: `#${tryCall(() => encodeURIComponent(h.id), '')}`,
									[`${ED}toc-link`]: h.id,
									'data-level': lvl
								},
								[h.text || UNTITLED]
							)
						]);
					})
				)
			])
		];
	}

	return null;
};

/** Build a pure, XSS-safe static render tree from a `JsonDoc` and optional block/mark/atom definitions. */
export const staticTree = (doc: JsonDoc | null | undefined, kinds?: KindsInput): StaticNode[] => {
	if (!doc || !Array.isArray(doc.children) || !doc.children.length) return [];

	const isReadonly = !!(kinds && 'readonly' in kinds && kinds.readonly);
	let cachedHeadings: TocHeading[] | null = null;
	const collectHeadings = (
		specs: readonly BlockSpec[] | undefined,
		out: TocHeading[],
		depth = 0
	): void => {
		if (depth >= MAX_DEPTH || !Array.isArray(specs)) return;
		for (const spec of specs) {
			if (!spec || typeof spec !== 'object') continue;
			if (spec.type === 'heading') {
				const data = isRec(spec.data) ? spec.data : {};
				const n = safeNum(data.level ?? 1);
				out.push({
					id: str(spec.id),
					level: Number.isFinite(n) ? Math.min(6, Math.max(1, Math.floor(n))) : 1,
					text: Array.isArray(spec.runs) ? plainTextOf(spec.runs) : ''
				});
			}
			if (Array.isArray(spec.children) && spec.children.length)
				collectHeadings(spec.children, out, depth + 1);
		}
	};
	const getHeadings = (): readonly TocHeading[] => {
		if (!cachedHeadings) collectHeadings(doc.children, (cachedHeadings = []), 0);
		return cachedHeadings;
	};

	const renderBlocks = (
		specs: readonly BlockSpec[] | undefined,
		parentId: string | null,
		depth = 0
	): StaticNode[] => {
		if (depth >= MAX_DEPTH || !Array.isArray(specs) || !specs.length) return [];
		const out: StaticNode[] = [];
		for (const spec of specs) {
			if (!spec || typeof spec !== 'object') continue;
			const type = typeof spec.type === 'string' && spec.type ? spec.type : 'paragraph';
			const id = str(spec.id);
			const data = isRec(spec.data) ? spec.data : {};
			const rawRuns = Array.isArray(spec.runs) ? spec.runs : [];
			const childSpecs = Array.isArray(spec.children) ? spec.children : [];

			const def = lookupKind(kinds?.blocks, type);
			const record: BlockRecord = { id, type, parent: parentId, data, runs: rawRuns };

			const isContainer = !!def?.role?.container || (!def && CONTAINER_RE.test(type));
			const isVoid = !!def?.role?.void || (!def && VOID_TYPE_RE.test(type));
			const editable = !isContainer && (!isVoid || !!def?.hasCaption || (!def && type === 'image'));

			const outerAttrs: Record<string, string> = {};
			if (id) outerAttrs.id = `block-${id}`;
			outerAttrs[`${ED}block`] = id;
			outerAttrs[`${ED}type`] = type;
			if (isVoid) outerAttrs[CE] = 'false';

			if (!def) applySafeAttrs(outerAttrs, defaultBlockAttrs(type, data, childSpecs.length));
			else if (def.blockAttrs)
				applySafeAttrs(
					outerAttrs,
					tryCall(() => def.blockAttrs!(record), undefined)
				);

			if (editable) {
				const txt = plainTextOf(rawRuns);
				const rtl = RTL_RE.exec(txt);
				const ltr = LTR_RE.exec(txt);
				if (rtl && (!ltr || rtl.index < ltr.index)) outerAttrs.dir = 'rtl';
			}

			if (type === 'table') {
				const n = Array.isArray(childSpecs[0]?.children) ? childSpecs[0]!.children.length : 0;
				const cols =
					Array.isArray(data.columns) && data.columns.some(tableColW) ? data.columns : null;
				const ws =
					n && (cols || data.fullWidth === false)
						? Array.from({ length: n }, (_, i) =>
								Math.max(60, Math.round(tableColW(cols?.[i]) ?? 120))
							)
						: null;
				const kids = renderBlocks(childSpecs, id || null, depth + 1);
				if (ws) {
					for (const r of kids) {
						const rowWrap = typeof r !== 'string' ? r.children?.[0] : null;
						const cells = rowWrap && typeof rowWrap !== 'string' ? rowWrap.children : null;
						if (!cells) continue;
						let i = 0;
						for (const c of cells)
							if (typeof c !== 'string' && c.attrs?.[`${ED}type`] === 'tableCell') {
								const w = ws[i++] ?? 120;
								const s = `width:${w}px;min-width:${w}px;max-width:${w}px`;
								(c.attrs as Record<string, string>).style = c.attrs.style
									? `${c.attrs.style};${s}`
									: s;
							}
					}
				}
				const gridAttrs: Record<string, string> = {
					[CHILDREN]: '',
					[`${ED}table-grid`]: '',
					...(ws ? { style: `width:${ws.reduce((a, b) => a + b, 0)}px` } : {})
				};
				out.push(
					el('div', outerAttrs, [
						el(
							'div',
							{ class: 'v9-table-scroll', [`${ED}table-scroll`]: '', style: 'position:relative' },
							[el('div', gridAttrs, kids)]
						)
					])
				);
				continue;
			}

			if (isContainer) {
				out.push(
					el('div', outerAttrs, [
						el('div', { [CHILDREN]: '' }, renderBlocks(childSpecs, id || null, depth + 1))
					])
				);
				continue;
			}

			if (isVoid && type !== 'divider') {
				const special = renderSpecialVoid(type, data, rawRuns, kinds, def, record, getHeadings);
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

			const contentAttrs: Record<string, string> = { [CONTENT]: '' };
			if (typeof def?.class === 'string' && def.class) contentAttrs.class = def.class;
			if (editable && !VOID_TAG_RE.test(contentTag)) contentAttrs.style = 'white-space:pre-wrap';

			if (!def) applySafeAttrs(contentAttrs, defaultContentAttrs(type, data));
			else if (def.attrs)
				applySafeAttrs(
					contentAttrs,
					tryCall(() => def.attrs!(record), undefined)
				);
			if (type === 'callout') contentAttrs[`${ED}callout-title`] = '';

			let contentChildren: StaticNode[] | undefined;
			if (editable && !VOID_TAG_RE.test(contentTag)) {
				const decorated = def?.decorateRuns
					? tryCall(() => def.decorateRuns!(record), rawRuns)
					: rawRuns;
				contentChildren = renderRuns(
					Array.isArray(decorated) ? decorated : rawRuns,
					kinds?.marks,
					kinds?.atoms
				);
				// HTML5 parser strips a single leading LF immediately inside `<pre>`; wrapping
				// the leading text node in `<span>` preserves `\n` across SSR + React hydration.
				if (contentTag === 'pre') {
					for (let i = 0; i < contentChildren.length; i++) {
						const child = contentChildren[i]!;
						if (typeof child !== 'string') break;
						if (!child) continue;
						if (child.startsWith('\n') || child.startsWith('\r'))
							contentChildren[i] = el('span', undefined, [child]);
						break;
					}
				}
			}

			const inner: StaticNode[] = [];
			if (type === 'todo' || type === 'todo-item') {
				inner.push(
					el('input', {
						type: 'checkbox',
						class: 'v9-todo-checkbox',
						[`${ED}todo-checkbox`]: '',
						'aria-label': 'Toggle todo',
						[CE]: 'false',
						disabled: 'true',
						...(data.checked ? { checked: 'true' } : {})
					})
				);
			} else if (type === 'toggle') {
				inner.push(
					el('button', {
						type: 'button',
						class: 'v9-toggle-btn',
						[`${ED}toggle-btn`]: '',
						'aria-label': 'Toggle section',
						'aria-expanded': `${!!data.open}`,
						[CE]: 'false'
					})
				);
			} else if (type === 'callout') {
				const icon = typeof data.icon === 'string' ? data.icon : '💡';
				inner.push(
					el(
						'button',
						{
							type: 'button',
							class: 'v9-callout-icon',
							[`${ED}callout-icon`]: '',
							[CE]: 'false',
							disabled: 'true',
							...(!icon ? { 'data-empty': '' } : {})
						},
						icon ? [icon] : undefined
					)
				);
			}

			inner.push(el(contentTag, contentAttrs, contentChildren));

			if (!isVoid && childSpecs.length) {
				inner.push(
					el(
						'div',
						{ [CHILDREN]: '', ...(type === 'toggle' && !data.open ? { hidden: 'true' } : {}) },
						renderBlocks(childSpecs, id || null, depth + 1)
					)
				);
			} else if (type === 'toggle' && !!data.open && !isReadonly) {
				inner.push(
					el('div', { [`${ED}empty-body`]: '', [CE]: 'false' }, [
						'Empty toggle. Click or drop blocks inside.'
					])
				);
			}

			out.push(el('div', outerAttrs, inner));
		}
		return out;
	};

	return renderBlocks(doc.children, null, 0);
};

/** Build a pure, XSS-safe static render tree from a live `Editor` instance and its registered definitions. */
export const staticTreeFromEditor = (editor: Editor): StaticNode[] =>
	staticTree(editor.doc.toJSON(), editor);
