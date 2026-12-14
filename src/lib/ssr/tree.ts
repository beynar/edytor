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
	MarkDef
} from '../core/types.js';
import {
	safeMediaSrc,
	safeWebUrl,
	sanitizeCssColorValue,
	sanitizeLinkHref
} from '../utils/sanitize.js';
import { type ResolvedGrid, resolveTableSpans, spanNum } from '../utils/tableSpan.js';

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

const COLOR_MARK_PROP: Readonly<Record<string, string>> = {
	highlight: 'background',
	backgroundColor: 'background-color',
	textColor: 'color',
	color: 'color'
};

const isArr = (v: unknown): v is readonly unknown[] => Array.isArray(v);
const isRec = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === 'object' && !isArr(v);
const str = (v: unknown, fb = ''): string => (typeof v === 'string' ? v : fb);
const prim = (v: unknown): string | null =>
	typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? `${v}` : null;
const safeNum = (v: unknown): number =>
	typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
const tryCall = <T>(fn: () => T, fb: T): T => {
	try {
		return fn();
	} catch {
		return fb;
	}
};

const tableColW = (e: unknown): number => {
	const v = typeof e === 'number' ? e : isRec(e) ? e.width : 0;
	return Number.isFinite(v) && (v as number) > 0 ? (v as number) : 0;
};

const safeTag = (raw: unknown, fb: string): string => {
	const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
	return t && SAFE_TAG.test(t) && !UNSAFE_TAG_RE.test(t) ? t : fb;
};

const sanitizeSrc = (raw: unknown, allowDataImg = false): string | null => {
	const t = typeof raw === 'string' ? raw.trim() : '';
	if (!t) return null;
	return allowDataImg && SAFE_DATA_IMAGE.test(t) ? t : (sanitizeLinkHref(t) ?? safeMediaSrc(t));
};

const lookupKind = <T>(source: KindMap<T> | undefined, key: string): T | undefined =>
	!source
		? undefined
		: typeof (source as ReadonlyMap<string, T>).get === 'function'
			? (source as ReadonlyMap<string, T>).get(key)
			: Object.hasOwn(source, key)
				? (source as Readonly<Record<string, T>>)[key]
				: undefined;

const applySafeAttrs = <T>(
	target: Record<string, string>,
	fn: ((arg: T) => Record<string, string | null | undefined> | null | undefined) | undefined,
	arg: T
): void => {
	if (!fn) return;
	const attrs = tryCall(() => fn(arg), undefined);
	if (!attrs || typeof attrs !== 'object') return;
	for (const [rawKey, rawVal] of Object.entries(attrs)) {
		const key = rawKey.trim();
		if (!SAFE_ATTR_NAME.test(key)) continue;
		const lower = key.toLowerCase();
		if (/^(?:on|srcdoc$|formaction$)/.test(lower)) continue;
		if (rawVal == null) {
			delete target[key];
			continue;
		}
		const val = prim(rawVal);
		if (val === null) continue;
		const safe =
			lower === 'href' || lower === 'xlink:href'
				? sanitizeLinkHref(val)
				: lower === 'src'
					? sanitizeSrc(val, true)
					: lower === 'style'
						? val.trim() && !UNSAFE_STYLE.test(val)
							? val.trim()
							: null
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
	const node: { tag: string; attrs?: Record<string, string>; children?: readonly StaticNode[] } = {
		tag: safe
	};
	if (attrs && Object.keys(attrs).length) node.attrs = attrs;
	if (!VOID_TAG_RE.test(safe) && children?.length) node.children = children;
	return node;
};

const extA = (cls: string, href: string, kids: readonly StaticNode[]): StaticElementNode =>
	el('a', { class: cls, href, rel: NOOPENER, target: '_blank' }, kids);

const headingLevel = (data: Record<string, unknown>): 1 | 2 | 3 => {
	const v = data.level;
	return v === 2 || v === 'h2' ? 2 : v === 3 || v === 'h3' ? 3 : 1;
};

const addDefaultAttrs = (
	out: Record<string, string>,
	type: string,
	data: Record<string, unknown>,
	content: boolean,
	childCount = 0
): void => {
	const c = sanitizeCssColorValue(data.color);
	const bg = sanitizeCssColorValue(data.background);
	if (c) out[`${ED}color`] = c;
	if (bg) out[`${ED}background`] = bg;

	if (type === 'todo' || type === 'todo-item') {
		out['data-checked'] = `${!!data.checked}`;
		if (content) out.class = 'v9-todo-text';
	} else if (type === 'toggle') {
		out['data-open'] = `${!!data.open}`;
		if (content) out.class = 'v9-toggle-summary';
	} else if (type === 'callout') {
		out['data-icon'] = str(data.icon, '💡');
		const tone = str(data.tone);
		if (tone) out['data-tone'] = tone;
		if (content) out.class = 'v9-callout-content';
	} else if (content) {
		if (type === 'heading') out['data-level'] = `${headingLevel(data)}`;
		else if (type === 'bullet' || type === 'bulleted-list-item') out['data-list'] = 'bullet';
		else if (type === 'ordered' || type === 'numbered-list-item') out['data-list'] = 'ordered';
		else if (type === 'code') {
			out.class = 'th-code';
			out['data-language'] = str(data.language);
		}
	} else if (type === 'table') {
		out[`${ED}table`] = '';
		if (data.headerRow) out[`${ED}table-header-row`] = 'true';
		if (data.headerColumn) out[`${ED}table-header-column`] = 'true';
		out[`${ED}table-full-width`] = `${data.fullWidth !== false}`;
	} else if (type === 'tableRow' || type === 'tableCell') {
		out.role = type === 'tableRow' ? 'row' : 'cell';
		out[`${ED}table-${out.role}`] = '';
	} else if (type === 'columns' || type === 'column') {
		out.class = `v9-${type}`;
		out[`${ED}${type}`] = '';
		const n = safeNum(type === 'columns' ? data.count : data.width);
		if (type === 'columns')
			out['data-columns'] = `${Number.isFinite(n) && n > 0 ? Math.floor(n) : childCount || 2}`;
		else if (Number.isFinite(n) && n > 0) out.style = `flex: ${n} 1 0`;
	}
};

const renderAtom = (run: AtomRun, atoms: KindMap<AtomDef> | undefined): StaticElementNode => {
	const atomType = str(run.type);
	const def = lookupKind(atoms, atomType);
	const attrs: Record<string, string> = {
		[`${ED}atom`]: str(run.id),
		[`${ED}atom-type`]: atomType,
		[CE]: 'false'
	};
	if (str(def?.class)) attrs.class = def!.class as string;
	const d = isRec(run.data) ? run.data : undefined;
	let kids: StaticNode[] | undefined;

	if (atomType === 'mention') {
		const id = str(d?.id);
		if (id) attrs['data-mention-id'] = id;
		const label = (prim(d?.label) ?? '') || id;
		if (label) kids = [label.startsWith('@') ? label : `@${label}`];
	} else if (atomType === 'pageLink') {
		const id = str(d?.id);
		if (id) attrs['data-page-id'] = id;
		const icon = str(d?.icon, '📄');
		const href = sanitizeLinkHref(d?.href);
		kids = [
			...(icon ? [el('span', { class: 'icon' }, [icon]), ' '] : []),
			el(href ? 'a' : 'span', { class: 'title', ...(href ? { href, rel: NOOPENER } : {}) }, [
				str(d?.title) || str(d?.label) || UNTITLED
			])
		];
	} else if (atomType === 'equation') {
		attrs[`${ED}inline-equation`] = '';
		const tex = str(d?.tex) || str(d?.expression);
		if (tex) kids = [tex];
	} else {
		const label = prim(d?.label);
		if (label) kids = [label];
	}
	return el(safeTag(def?.tag, 'span'), attrs, kids);
};

const renderRuns = (
	runs: readonly ContentRun[],
	marks: KindMap<MarkDef> | undefined,
	atoms: KindMap<AtomDef> | undefined
): StaticNode[] => {
	const out: StaticNode[] = [];
	let trailingNl = false;
	for (const run of runs) {
		if (!run || typeof run !== 'object') continue;
		if ('atom' in run) {
			trailingNl = false;
			if (run.atom) out.push(renderAtom(run, atoms));
			continue;
		}
		const text = str(run.text);
		trailingNl = text.endsWith('\n');
		let node: StaticNode = text;
		const marksObj = isRec(run.marks) ? run.marks : null;
		if (marksObj) {
			const keys = Object.keys(marksObj).sort();
			for (let i = keys.length - 1; i >= 0; i--) {
				const name = keys[i]!;
				const value = marksObj[name];
				if (value == null || value === false) continue;
				const def = lookupKind(marks, name) ?? lookupKind(marks, name.split(':')[0]!);
				const attrs: Record<string, string> = { [`${ED}mark`]: name };
				let tag = 'span';
				if (def) {
					tag = safeTag(def.tag, 'span');
					if (str(def.class)) attrs.class = def.class as string;
					applySafeAttrs(attrs, def.attrs, value);
				} else if (name === 'link') {
					tag = 'a';
					const href = sanitizeLinkHref(
						typeof value === 'string' ? value : isRec(value) ? value.href : undefined
					);
					if (href) Object.assign(attrs, { href, rel: NOOPENER, target: '_blank' });
				} else if (Object.hasOwn(COLOR_MARK_PROP, name)) {
					if (name === 'highlight') tag = 'mark';
					const c = sanitizeCssColorValue(value);
					if (c) attrs.style = `${COLOR_MARK_PROP[name]}:${c}`;
				} else if (Object.hasOwn(DEFAULT_MARK_TAGS, name)) {
					tag = DEFAULT_MARK_TAGS[name]!;
				}
				node = el(tag, attrs, [node]);
			}
		}
		out.push(node);
	}
	if (!out.length) return [el('br')];
	if (trailingNl) out.push(el('br', { [`${ED}trailing-br`]: 'true' }));
	return out;
};

const plainTextOf = (runs: readonly ContentRun[]): string => {
	let s = '';
	for (const r of runs)
		if (r && typeof r === 'object' && !('atom' in r) && typeof r.text === 'string') s += r.text;
	return s;
};

const resolveEmbed = (href: string): [string, string] | null => {
	const u = new URL(href),
		h = u.hostname,
		p = u.pathname.split('/').filter(Boolean),
		[a = '', b = '', c = ''] = p,
		R = 'aspect-ratio:16 / 9';
	const hit: [string, string] | false =
		/^(?:(?:(?:www|m|music)\.)?youtube|www\.youtube-nocookie)\.com$|^youtu\.be$/.test(h)
			? /^[\w-]{11}$/.test(
					(h === 'youtu.be'
						? a
						: a === 'watch'
							? u.searchParams.get('v')
							: /^(?:shorts|embed|live)$/.test(a)
								? b
								: '') ?? ''
				) && ['YouTube', R]
			: /^(?:(?:www|player)\.)?vimeo\.com$/.test(h)
				? /^\d{1,12}$/.test(h[0] === 'p' ? (a === 'video' ? b : '') : a) && ['Vimeo', R]
				: /^(?:www\.)?loom\.com$/.test(h)
					? /^(?:share|embed)$/.test(a) && /^[\da-f]{32}$/i.test(b) && ['Loom', R]
					: /^(?:www\.)?figma\.com$/.test(h)
						? /^(?:file|design|proto|board|slides|deck)$/.test(a) &&
							EMBED_ID_RE.test(b) && ['Figma', R]
						: h === 'codepen.io'
							? EMBED_ID_RE.test(a) &&
								/^(?:pen|embed)$/.test(b) &&
								EMBED_ID_RE.test(c) && ['CodePen', 'height:400px']
							: h === 'open.spotify.com' &&
								(([x = '', y = '']) =>
									/^(?:track|album|playlist|episode|show|artist)$/.test(x) &&
									/^[a-z\d]{1,64}$/i.test(y) && ['Spotify', 'height:352px'])(
									/^(?:embed|intl-[a-z-]+)$/i.test(a) ? p.slice(1) : p
								);
	return hit ? [hit[0], `width:100%;${hit[1]}`] : null;
};

const renderSpecialVoid = (
	type: string,
	data: Record<string, unknown>,
	runs: readonly ContentRun[],
	kinds: KindsInput | undefined,
	def: BlockDef | undefined,
	record: BlockRecord,
	getTocItems: () => readonly StaticElementNode[]
): StaticNode[] | null => {
	const slot = (
		tag: string,
		defaultClass: string,
		kids?: readonly StaticNode[],
		extra?: Record<string, string>
	): StaticNode[] => {
		const attrs: Record<string, string> = { [CONTENT]: '', ...extra };
		const cls = def ? str(def.class) : defaultClass;
		if (cls) attrs.class = cls;
		applySafeAttrs(attrs, def?.attrs, record);
		return [el(tag, attrs, kids)];
	};

	if (type === 'image') {
		const align = data.align === 'left' || data.align === 'right' ? data.align : 'center';
		const src = sanitizeSrc(data.src, true);
		const n = safeNum(data.width);
		const w = Number.isFinite(n) && n >= 48 ? Math.round(n) : 0;
		const figKids: StaticNode[] = [];
		if (src)
			figKids.push(
				el('div', { class: 'v9-image-media' }, [
					el('img', {
						src,
						alt: str(data.alt),
						...(w ? { width: `${w}`, style: `width:${w}px` } : {})
					})
				])
			);
		if (runs.length) {
			figKids.push(
				...slot('figcaption', CAP_CLS, renderRuns(runs, kinds?.marks, kinds?.atoms), {
					style: 'white-space:pre-wrap'
				})
			);
		} else {
			const cap = str(data.caption);
			const capCls = def ? str(def.class) : CAP_CLS;
			if (cap) figKids.push(el('figcaption', capCls ? { class: capCls } : undefined, [cap]));
		}
		return [el('figure', { class: 'v9-image', [`${ED}image`]: '', 'data-align': align }, figKids)];
	}

	if (type === 'video' || type === 'audio') {
		const src = sanitizeSrc(data.src, true);
		const cap = str(data.caption);
		return slot('figure', `v9-${type}`, [
			...(src ? [el(type, { src, controls: 'true' })] : []),
			...(cap ? [el('figcaption', { class: CAP_CLS }, [cap])] : [])
		]);
	}

	if (type === 'file') {
		const src = sanitizeSrc(data.src);
		const last = src
			? tryCall(() => new URL(src).pathname.split('/').filter(Boolean).at(-1), '')
			: '';
		const name =
			str(data.name) ||
			(src ? (last ? tryCall(() => decodeURIComponent(last), last) : src) : '') ||
			'File';
		return slot('div', 'v9-file', src ? [extA('v9-file-link', src, [name])] : undefined);
	}

	if (type === 'embed') {
		const href = safeWebUrl(data.url ?? data.src);
		const resolved = href ? resolveEmbed(href) : null;
		return slot(
			'figure',
			'v9-embed',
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
					: undefined,
			{ [`${ED}embed`]: '' }
		);
	}

	if (type === 'bookmark') {
		const href = safeWebUrl(data.url);
		const desc = str(data.description);
		return slot(
			'div',
			'v9-bookmark',
			href
				? [
						extA('v9-bookmark-link', href, [
							el('span', { class: 'v9-bookmark-title' }, [str(data.title) || href]),
							...(desc ? [el('span', { class: 'v9-bookmark-description' }, [desc])] : [])
						])
					]
				: undefined
		);
	}

	if (type === 'page') {
		const icon = str(data.icon, '📄');
		const title = str(data.title) || UNTITLED;
		return slot('div', 'v9-page', [
			el('button', { type: 'button', class: 'v9-page-btn' }, [icon ? `${icon} ${title}` : title])
		]);
	}

	if (type === 'equation') {
		const tex = str(data.tex) || str(data.expression);
		return slot(
			'div',
			'v9-equation',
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
					],
			{ [`${ED}equation`]: '', 'data-tex': tex }
		);
	}

	if (type === 'toc') {
		return slot('nav', '', [el('ul', { [`${ED}toc-list`]: '' }, getTocItems())], {
			[`${ED}toc`]: '',
			'aria-label': 'Table of contents'
		});
	}

	return null;
};

const ctrl = (
	tag: 'input' | 'button',
	name: string,
	extra: Record<string, string>,
	kids?: readonly StaticNode[]
): StaticElementNode =>
	el(
		tag,
		{
			type: tag === 'input' ? 'checkbox' : 'button',
			class: `v9-${name}`,
			[`${ED}${name}`]: '',
			[CE]: 'false',
			...extra
		},
		kids
	);

/** Build a pure, XSS-safe static render tree from a `JsonDoc` and optional block/mark/atom definitions. */
export const staticTree = (doc: JsonDoc | null | undefined, kinds?: KindsInput): StaticNode[] => {
	if (!doc || !isArr(doc.children) || !doc.children.length) return [];

	const isReadonly = !!(kinds && 'readonly' in kinds && kinds.readonly);
	let cachedToc: StaticElementNode[] | null = null;
	const collectToc = (
		specs: readonly BlockSpec[] | undefined,
		out: StaticElementNode[],
		depth = 0
	): void => {
		if (depth >= MAX_DEPTH || !isArr(specs)) return;
		for (const spec of specs) {
			if (!spec || typeof spec !== 'object') continue;
			if (spec.type === 'heading') {
				const n = safeNum(isRec(spec.data) ? spec.data.level : NaN);
				const lvl = `${Number.isFinite(n) ? Math.min(6, Math.max(1, Math.floor(n))) : 1}`;
				const id = str(spec.id);
				const text = isArr(spec.runs) ? plainTextOf(spec.runs) : '';
				out.push(
					el('li', { [`${ED}toc-item`]: '', 'data-level': lvl }, [
						el(
							'a',
							{
								href: `#${tryCall(() => encodeURIComponent(id), '')}`,
								[`${ED}toc-link`]: id,
								'data-level': lvl
							},
							[text || UNTITLED]
						)
					])
				);
			}
			collectToc(spec.children, out, depth + 1);
		}
	};
	const getTocItems = (): readonly StaticElementNode[] =>
		cachedToc ?? (collectToc(doc.children, (cachedToc = []), 0), cachedToc);

	const renderBlocks = (
		specs: readonly BlockSpec[] | undefined,
		parentId: string | null,
		depth = 0,
		tableGrid?: ResolvedGrid<BlockSpec>
	): StaticNode[] => {
		if (depth >= MAX_DEPTH || !isArr(specs) || !specs.length) return [];
		const out: StaticNode[] = [];
		for (const spec of specs) {
			if (!spec || typeof spec !== 'object') continue;
			const type = str(spec.type) || 'paragraph';
			const id = str(spec.id);
			const data = isRec(spec.data) ? spec.data : {};
			const rawRuns: readonly ContentRun[] = isArr(spec.runs) ? spec.runs : [];
			const childSpecs: readonly BlockSpec[] = isArr(spec.children) ? spec.children : [];

			const def = lookupKind(kinds?.blocks, type);
			const record: BlockRecord = { id, type, parent: parentId, data, runs: rawRuns };

			const isContainer = !!def?.role?.container || (!def && CONTAINER_RE.test(type));
			const isVoid = !!def?.role?.void || (!def && VOID_TYPE_RE.test(type));
			const editable = !isContainer && (!isVoid || !!def?.hasCaption || (!def && type === 'image'));

			const outerAttrs: Record<string, string> = {
				...(id ? { id: `block-${id}` } : {}),
				[`${ED}block`]: id,
				[`${ED}type`]: type,
				...(isVoid ? { [CE]: 'false' } : {})
			};

			if (!def) addDefaultAttrs(outerAttrs, type, data, false, childSpecs.length);
			else applySafeAttrs(outerAttrs, def.blockAttrs, record);

			if (type === 'tableCell' && tableGrid) {
				if (tableGrid.covered.has(spec)) {
					outerAttrs[`${ED}table-covered`] = outerAttrs['aria-hidden'] = 'true';
					outerAttrs[CE] = 'false';
				} else {
					const sp = tableGrid.spans.get(spec);
					if (sp) {
						if (sp.cs > 1)
							outerAttrs['aria-colspan'] = outerAttrs[`${ED}table-colspan`] = `${sp.cs}`;
						if (sp.rs > 1)
							outerAttrs['aria-rowspan'] = outerAttrs[`${ED}table-rowspan`] = `${sp.rs}`;
						const s = `grid-column:${sp.c + 1}/span ${sp.cs};grid-row:${sp.r + 1}/span ${sp.rs}`;
						outerAttrs.style = outerAttrs.style ? `${outerAttrs.style};${s}` : s;
					}
				}
			}

			if (editable) {
				const txt = plainTextOf(rawRuns);
				const rtl = RTL_RE.exec(txt);
				const ltr = LTR_RE.exec(txt);
				if (rtl && (!ltr || rtl.index < ltr.index)) outerAttrs.dir = 'rtl';
			}

			if (type === 'table') {
				const rawGrid: readonly (readonly BlockSpec[])[] = childSpecs.map((r) =>
					isRec(r) && isArr(r.children) ? (r.children as readonly BlockSpec[]) : []
				);
				const g = resolveTableSpans(
					rawGrid,
					(c) => {
						const cd = isRec(c.data) ? c.data : undefined;
						return [spanNum(cd?.colspan), spanNum(cd?.rowspan)];
					},
					(c) =>
						!(
							isArr(c.runs) && c.runs.some((r: ContentRun) => isRec(r) && ('atom' in r || !!r.text))
						)
				);
				const n = g.cols;
				const cols = isArr(data.columns) && data.columns.some(tableColW) ? data.columns : null;
				const ws =
					n && (cols || data.fullWidth === false)
						? Array.from({ length: n }, (_, i) =>
								Math.max(60, Math.round(tableColW(cols?.[i]) || 120))
							)
						: null;
				const gridStyle = ws
					? `width:${ws.reduce((a, b) => a + b, 0)}px;grid-template-columns:${ws.map((w) => `${w}px`).join(' ')}`
					: n
						? `grid-template-columns:repeat(${n},minmax(0,1fr))`
						: '';
				out.push(
					el('div', outerAttrs, [
						el(
							'div',
							{ class: 'v9-table-scroll', [`${ED}table-scroll`]: '', style: 'position:relative' },
							[
								el(
									'div',
									{
										[CHILDREN]: '',
										[`${ED}table-grid`]: '',
										role: 'table',
										...(gridStyle ? { style: gridStyle } : {})
									},
									renderBlocks(childSpecs, id || null, depth + 1, g.hasSpans ? g : undefined)
								)
							]
						)
					])
				);
				continue;
			}

			if (isContainer) {
				out.push(
					el('div', outerAttrs, [
						el(
							'div',
							{ [CHILDREN]: '' },
							renderBlocks(
								childSpecs,
								id || null,
								depth + 1,
								type === 'tableRow' ? tableGrid : undefined
							)
						)
					])
				);
				continue;
			}

			if (isVoid && type !== 'divider') {
				const special = renderSpecialVoid(type, data, rawRuns, kinds, def, record, getTocItems);
				if (special) {
					out.push(el('div', outerAttrs, special));
					continue;
				}
			}

			const rawTag = def?.tag
				? typeof def.tag === 'function'
					? tryCall(() => (def.tag as (b: BlockRecord) => string)(record), 'p')
					: def.tag
				: type === 'heading'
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
			const contentTag = safeTag(rawTag, 'p');
			const hasContent = editable && !VOID_TAG_RE.test(contentTag);

			const contentAttrs: Record<string, string> = {
				[CONTENT]: '',
				...(str(def?.class) ? { class: def!.class as string } : {}),
				...(hasContent ? { style: 'white-space:pre-wrap' } : {})
			};

			if (!def) addDefaultAttrs(contentAttrs, type, data, true);
			else applySafeAttrs(contentAttrs, def.attrs, record);
			if (type === 'callout') contentAttrs[`${ED}callout-title`] = '';

			let contentChildren: StaticNode[] | undefined;
			if (hasContent) {
				const decorated = def?.decorateRuns
					? tryCall(() => def.decorateRuns!(record), rawRuns)
					: rawRuns;
				contentChildren = renderRuns(
					isArr(decorated) ? decorated : rawRuns,
					kinds?.marks,
					kinds?.atoms
				);
				// HTML5 parser strips a single leading LF immediately inside `<pre>`; wrapping
				// the leading text node in `<span>` preserves `\n` across SSR + React hydration.
				if (contentTag === 'pre') {
					const i = contentChildren.findIndex((c) => c !== '');
					const first = contentChildren[i];
					if (typeof first === 'string' && /^[\r\n]/.test(first))
						contentChildren[i] = el('span', undefined, [first]);
				}
			}

			const inner: StaticNode[] = [];
			if (type === 'todo' || type === 'todo-item') {
				inner.push(
					ctrl('input', 'todo-checkbox', {
						'aria-label': 'Toggle todo',
						disabled: 'true',
						...(data.checked ? { checked: 'true' } : {})
					})
				);
			} else if (type === 'toggle') {
				inner.push(
					ctrl('button', 'toggle-btn', {
						'aria-label': 'Toggle section',
						'aria-expanded': `${!!data.open}`
					})
				);
			} else if (type === 'callout') {
				const icon = str(data.icon, '💡');
				inner.push(
					ctrl(
						'button',
						'callout-icon',
						{ disabled: 'true', ...(!icon ? { 'data-empty': '' } : {}) },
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
