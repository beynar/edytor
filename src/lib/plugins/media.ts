import type { MediaRenderer } from './mediaResolver.js';
import { isString } from '../utils/collections.js';
import { isReadonly } from '../core/editor.js';
import { registerFilePasteHandler } from '../commands/clipboard.js';
import { nextId, portsOf, str as strVal } from '../core/local.js';
import { blocksSelection, isBlocks } from '../core/selection.js';
import { CAPTION_PLACEHOLDER, IMAGE_LABEL, UNTITLED } from '../labels.js';
import type { BlockDef, BlockId, BlockRecord, BlockSpec, Editor, Plugin } from '../core/types.js';
import { clamp } from '../utils/dom.js';
import { edAttr } from '../view/domSelection.js';
import { attr } from '../view/render.js';
import {
	controlText,
	addEl,
	addResizeHandle,
	cleanHref,
	EXT_REL,
	flowInsertPos,
	flushFns,
	insertVoidAfterSelection,
	on,
	rect,
	setKids
} from './dom.js';

type MediaKind = 'image' | 'video' | 'audio' | 'file';
type EditorUploaders = Partial<Record<MediaKind, MediaUploadFn>>;
type UploadMap = Map<BlockId, string>;
const F = 'file';
const I = 'image';
const { round } = Math;
const ports = (ed: Editor) => portsOf(ed.keymap);
const resolverOf = (ed: Editor) => ports(ed).mediaResolver as MediaRenderer | undefined;
const mediaSource = (editor: Editor, value: unknown, check = safeMediaSrc) =>
	resolverOf(editor)?.path(value) ?? check(value);
const uploadersOf = (ed: Editor) => ports(ed).uploaders as EditorUploaders | undefined;
const uploadsOf = (ed: Editor) => ports(ed).uploads as UploadMap | undefined;

const classifyFile = (file: File, map: EditorUploaders): MediaKind | null => {
	const k = /^(image|video|audio)\//.exec(strVal(file.type).toLowerCase())?.[1] as
		| MediaKind
		| undefined;
	return k && map[k] ? k : map.file ? F : null;
};

/** True when at least one registered media plugin on `editor` accepts the file's MIME type. */
export const canUploadFile = (editor: Editor, file: File): boolean => {
	const map = uploadersOf(editor);
	return !!map && !!classifyFile(file, map);
};

/** Return the upload callback registered for `kind` on `editor`, if any. */
export const mediaUploaderOf = (editor: Editor, kind: MediaKind): MediaUploadFn | undefined =>
	uploadersOf(editor)?.[kind];

/** True while `blockId` has an in-flight optimistic file upload. */
export const isMediaUploading = (editor: Editor, blockId: BlockId): boolean =>
	!!uploadsOf(editor)?.has(blockId);

const patchMedia = (
	ed: Editor,
	id: BlockId,
	kind: MediaKind,
	url: unknown,
	file?: File,
	rm?: 1,
	origin?: string
) => {
	const safe = mediaSource(ed, url, kind === I ? safeImageSrc : safeMediaSrc);
	if (safe || rm)
		ed.transact((tx) => {
			const cur = tx.doc.block(id);
			if (cur)
				safe
					? tx.patch(id, {
							data:
								file && kind === F ? { src: safe, name: file.name, size: file.size } : { src: safe }
						})
					: !cur.data.src && tx.remove([id]);
		}, origin);
};

/**
 * Insert one or more dropped/pasted external `File`s in a single atomic undo step,
 * using optimistic `blob:` previews and updating `src` silently when each upload resolves.
 */
export const insertUploadedFiles = (
	editor: Editor,
	files: readonly File[],
	target?: { parent: BlockId | null; index: number }
): boolean => {
	const map = editor.readonly ? undefined : uploadersOf(editor);
	if (!map) return false;
	const specs: BlockSpec[] = [];
	const jobs: [BlockId, MediaKind, File, string | undefined][] = [];
	const uploads = (ports(editor).uploads ??= new Map()) as UploadMap;
	for (const file of files) {
		const kind = classifyFile(file, map);
		if (!kind) continue;
		const id = nextId('b'),
			{ name, size } = file,
			preview = kind !== F ? globalThis.URL?.createObjectURL?.(file) : undefined;
		uploads.set(id, preview ?? '');
		specs.push({
			id,
			type: kind,
			data: kind === F ? { name, size } : kind === I ? { alt: name } : {}
		});
		jobs.push([id, kind, file, preview]);
	}
	if (!specs.length) return false;

	editor.transact((tx) => {
		const { parent, index } = target ?? flowInsertPos(editor, tx);
		tx.insert(parent, index, specs);
		tx.select(blocksSelection([jobs.at(-1)![0]]));
	});

	for (const [id, kind, file, preview] of jobs) {
		const finish = (url?: unknown) => {
			uploads.delete(id);
			if (preview) URL.revokeObjectURL(preview);
			patchMedia(editor, id, kind, url, undefined, 1, 'media-upload');
		};
		void Promise.resolve(map[kind]!(file)).then(finish, () => finish());
	}
	return true;
};

export type MediaUploadFn = (file: File) => Promise<string>;

export type MediaPluginOptions = {
	upload?: MediaUploadFn;
};

export type EmbedProvider = {
	readonly name: string;
	readonly embed: (url: URL) => string | null;
	readonly aspectRatio?: string;
	readonly height?: number;
};

export type EmbedPluginOptions = {
	providers?: readonly EmbedProvider[];
};

export type PagePluginOptions = {
	onOpen?: (blockId: BlockId, data: Record<string, unknown>, inNewTab?: boolean) => void;
};

export type MediaBundleOptions = MediaPluginOptions &
	EmbedPluginOptions &
	PagePluginOptions & {
		/** Display-time resolver created with createMediaResolver. */
		mediaResolver?: MediaRenderer;
	};

export type ImageAttrs = {
	src: string;
	alt?: string;
	caption?: string;
	width?: number;
};

export const EMBED_SANDBOX =
	'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox';

export const EMBED_ALLOW = 'fullscreen; picture-in-picture; encrypted-media; clipboard-write';

const ID_RE = /^[\w-]{1,128}$/;
const HASH_RE = /^[\da-f]{1,32}$/i;

const parseUrl = (href: string): URL | undefined => {
	try {
		return new URL(href);
	} catch {
		return undefined;
	}
};

/** Allow only absolute `http:` or `https:` URLs with a non-empty host. */
export const safeWebUrl = (value: unknown): string | null => {
	const href = cleanHref(value);
	const url = parseUrl(href);
	return url?.host && /^https?:$/.test(url.protocol) ? href : null;
};

/** Allow `http(s):` or `blob:` (wrapping a safe web URL); never `data:` or `javascript:`. */
export const safeMediaSrc = (value: unknown): string | null => {
	const m = /^blob:(.*)$/i.exec(cleanHref(value));
	const inner = safeWebUrl(m ? m[1] : value);
	return inner && (m ? `blob:${inner}` : inner);
};

/** Allow `http(s):`, `blob:`, safe same-origin `/...` paths, or safe raster `data:image/*` (excluding `svg`) URLs. */
export const safeImageSrc = (value: unknown): string | null => {
	const media = safeMediaSrc(value);
	if (media || !isString(value)) return media;
	const t = value.trim();
	return /^\/(?![/\\])[^\\\p{Cc}]*$|^data:image\/(?!svg)[a-z0-9.+-]+[;,]/iu.test(t) ? t : null;
};

const re = (p: RegExp, s?: string | false | null) => !!s && p.test(s);
const segs = (url: URL) => url.pathname.split('/').filter(Boolean);

type ProviderSpec = readonly [
	string,
	RegExp,
	(p: string[], u: URL, h: string, q: URLSearchParams) => string | false | null | undefined,
	number?
];

/** Allowlisted embed providers: YouTube, Vimeo, Loom, Figma, CodePen, Spotify. */
export const EMBED_PROVIDERS: readonly EmbedProvider[] = /* @__PURE__ */ Object.freeze(
	(
		[
			[
				'YouTube',
				/^((www|m|music)\.)?youtube\.com$|^youtu\.be$|^www\.youtube-nocookie\.com$/,
				([a = '', b], _u, h, q) => {
					const id =
						h === 'youtu.be' ? a : a === 'watch' ? q.get('v') : re(/^(shorts|embed|live)$/, a) && b;
					const t = q.get('t') ?? q.get('start');
					return (
						re(/^[\w-]{11}$/, id) &&
						`www.youtube-nocookie.com/embed/${id}${re(/^\d{1,6}s?$/, t) ? `?start=${parseInt(t!)}` : ''}`
					);
				}
			],
			[
				'Vimeo',
				/^((www|player)\.)?vimeo\.com$/,
				(p, _u, h, q) => {
					if (h[0] === 'p' && p.shift() !== 'video') return;
					const [id, hash] = p,
						tk = re(HASH_RE, hash) ? hash : q.get('h');
					return (
						re(/^\d{1,12}$/, id) &&
						`player.vimeo.com/video/${id}${re(HASH_RE, tk) ? `?h=${tk}` : ''}`
					);
				}
			],
			[
				'Loom',
				/^(www\.)?loom\.com$/,
				([k, id]) =>
					re(/^(share|embed)$/, k) && re(/^[\da-f]{32}$/i, id) && `www.loom.com/embed/${id}`
			],
			[
				'Figma',
				/^(www\.)?figma\.com$/,
				([k, key], u) =>
					re(ID_RE, key) &&
					re(/^(file|design|proto|board|slides|deck)$/, k) &&
					`www.figma.com/embed?embed_host=edytor&url=${encodeURIComponent(u.href)}`
			],
			[
				'CodePen',
				/^codepen\.io$/,
				([u, k, id]) =>
					re(ID_RE, u) &&
					re(/^(pen|embed)$/, k) &&
					re(ID_RE, id) &&
					`codepen.io/${u}/embed/${id}?default-tab=result`,
				400
			],
			[
				'Spotify',
				/^open\.spotify\.com$/,
				(p) => {
					if (re(/^(embed|intl-[a-z-]+)$/i, p[0])) p.shift();
					const [k, id] = p;
					return (
						re(/^(track|album|playlist|episode|show|artist)$/, k) &&
						re(/^[a-z\d]{1,64}$/i, id) &&
						`open.spotify.com/embed/${k}/${id}`
					);
				},
				352
			]
		] as readonly ProviderSpec[]
	).map(
		([name, host, fn, height]): EmbedProvider => ({
			name,
			...(height && { height }),
			embed: (u) => {
				const h = u.hostname,
					s = host.test(h) && fn(segs(u), u, h, u.searchParams);
				return s ? `https://${s}` : null;
			}
		})
	)
);

/** Resolve an untrusted URL into a safe allowlisted `https:` embed player URL. */
export const embedSourceOf = (
	value: unknown,
	providers: readonly EmbedProvider[] = EMBED_PROVIDERS
): { src: string; provider: EmbedProvider } | null => {
	const href = safeWebUrl(value);
	if (!href) return null;
	for (const provider of providers) {
		let src: string | null;
		try {
			src = provider.embed(new URL(href));
		} catch {
			continue;
		}
		if (!src) continue;
		const player = parseUrl(src);
		return player?.protocol === 'https:' &&
			safeWebUrl(src) === src &&
			player.origin !== (globalThis as { location?: { origin?: unknown } }).location?.origin
			? { src, provider }
			: null;
	}
	return null;
};

const fileNameOf = (src: string): string => {
	const u = parseUrl(src);
	const last = u && segs(u).at(-1);
	try {
		return last ? decodeURIComponent(last) : src;
	} catch {
		return last!;
	}
};

const normalizeWidth = (w: unknown): number | undefined =>
	Number.isFinite(w) && (w as number) > 0 ? Math.max(48, round(w as number)) : undefined;

const optStr = (v: unknown) => strVal(v) || undefined;
const insertVoid = (editor: Editor, type: string, data: Record<string, unknown>) =>
	insertVoidAfterSelection(editor, {
		type,
		data: Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))
	});
const insertChecked = (
	editor: Editor,
	type: string,
	key: string,
	val: string | null,
	extra?: Record<string, unknown>
): BlockId | undefined => (val ? insertVoid(editor, type, { [key]: val, ...extra }) : undefined);

/** Insert an `image` void block after the selection (rejects unsafe URLs). */
export const insertImage = (editor: Editor, input: string | ImageAttrs): BlockId | undefined => {
	const a: ImageAttrs = isString(input) ? { src: input } : input;
	return insertChecked(editor, 'image', 'src', mediaSource(editor, a.src, safeImageSrc), {
		alt: optStr(a.alt),
		caption: optStr(a.caption),
		width: normalizeWidth(a.width)
	});
};

/** Set or clear (`null`) the CSS pixel width of an `image` block. */
export const setImageWidth = (editor: Editor, id: BlockId, width: number | null): boolean => {
	const next = width === null ? undefined : normalizeWidth(width);
	return (
		(width === null || next !== undefined) &&
		!!editor.transact(
			(tx) => tx.doc.block(id)?.type === I && (tx.patch(id, { data: { width: next } }), true)
		)
	);
};

const insertMediaKind =
	(type: 'video' | 'audio') =>
	(editor: Editor, attrs: { src: string; caption?: string }): BlockId | undefined =>
		insertChecked(editor, type, 'src', mediaSource(editor, attrs.src), {
			caption: optStr(attrs.caption)
		});

/** Insert a `video` void block after the selection (rejects unsafe URLs). */
export const insertVideo = /* @__PURE__ */ insertMediaKind('video');

/** Insert an `audio` void block after the selection (rejects unsafe URLs). */
export const insertAudio = /* @__PURE__ */ insertMediaKind('audio');

/** Insert a `file` void block after the selection (rejects unsafe URLs). */
export const insertFile = (
	editor: Editor,
	a: { src: string; name?: string; size?: number }
): BlockId | undefined =>
	insertChecked(editor, 'file', 'src', mediaSource(editor, a.src), {
		name: optStr(a.name),
		size: Number.isFinite(a.size) && a.size! >= 0 ? a.size : undefined
	});

/** Insert an `embed` void block for an allowlisted provider URL. */
export const insertEmbed = (
	editor: Editor,
	url: string,
	providers: readonly EmbedProvider[] = EMBED_PROVIDERS
): BlockId | undefined => {
	const r = embedSourceOf(url, providers);
	return insertChecked(editor, 'embed', 'url', r ? safeWebUrl(url) : null, {
		provider: r?.provider.name
	});
};

/** Insert a bookmark for a web URL or a path handled by the media resolver. */
export const insertBookmark = (
	editor: Editor,
	a: { url: string; title?: string; description?: string }
): BlockId | undefined =>
	insertChecked(editor, 'bookmark', 'url', mediaSource(editor, a.url, safeWebUrl), {
		title: optStr(a.title),
		description: optStr(a.description)
	});

/** Insert a `page` sub-page link void block. */
export const insertPage = (
	editor: Editor,
	a: { title?: string; icon?: string; pageId?: string } = {}
): BlockId | undefined =>
	insertVoid(editor, 'page', {
		title: a.title ?? controlText(editor, UNTITLED),
		icon: a.icon,
		pageId: a.pageId
	});

const addLink = (parent: Element, cls: string, href: string, text?: string) =>
	addEl(parent, 'a', { class: `v9-${cls}`, href, target: '_blank', rel: EXT_REL }, text);

const syncCaption = (parent: HTMLElement, cur: HTMLElement | null, text: string) => {
	if (text) {
		const el = cur ?? addEl(parent, 'figcaption', { class: 'v9-caption' });
		el.textContent = text;
		return el;
	}
	cur?.remove();
	return null;
};

const voidPlugin =
	(
		type: string,
		tag: string,
		setup: (
			slot: HTMLElement,
			ed: Editor,
			cleanups: (() => void)[],
			block: BlockRecord,
			host: HTMLElement,
			addUpload: (target: HTMLElement, id: BlockId) => void
		) => (b: BlockRecord) => void,
		upload?: MediaUploadFn,
		extra?: Partial<BlockDef>,
		keymap?: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean | void>
	): Plugin =>
	(editor) => {
		if (upload) {
			((ports(editor).uploaders ??= {}) as EditorUploaders)[type as MediaKind] = upload;
			registerFilePasteHandler(editor, insertUploadedFiles);
		}
		const def: BlockDef = {
			tag,
			class: `v9-${type}`,
			role: { void: true },
			...extra,
			mount: (host, { block, editor: ed, contentSlot }) => {
				const cleanups: (() => void)[] = [],
					addUpload = (target: HTMLElement, id: BlockId) => {
						if (!upload) return;
						const input = addEl(target, 'input', {
							type: F,
							accept: type === F ? '*/*' : `${type}/*`,
							class: 'v9-upload-input'
						});
						on(
							input,
							'change',
							() => {
								const file = input.files?.[0];
								if (!file || isReadonly(ed)) return;
								void Promise.resolve(upload(file)).then((url) =>
									patchMedia(ed, id, type as MediaKind, url, file)
								);
							},
							cleanups
						);
					},
					render = setup(contentSlot, ed, cleanups, block, host, addUpload),
					resolver = resolverOf(ed)?.mount(type, host, render),
					update = resolver?.update ?? render;
				update(block);
				if (!contentSlot.parentNode) host.appendChild(contentSlot);
				return {
					update,
					destroy: () => {
						resolver?.destroy();
						flushFns(cleanups);
					}
				};
			}
		};
		return { blocks: { [type]: def }, keymap };
	};

/** Image void block plugin (`src`, `alt`, `caption`, `width`, optional `upload`). */
export const imagePlugin = (opts: MediaPluginOptions = {}): Plugin =>
	voidPlugin(
		I,
		'figcaption',
		(contentSlot, ed, cleanups, { id }, host, addUpload) => {
			const figure = addEl(host, 'figure', { class: 'v9-image', [edAttr(I)]: '' }),
				mediaWrap = addEl(figure, 'div', { class: 'v9-image-media' });
			figure.appendChild(contentSlot);
			let renderedKey: string | null = null,
				imgEl: HTMLImageElement | null = null,
				capEl: HTMLElement | null = null;

			return (b) => {
				const d = b.data,
					ro = isReadonly(ed),
					ds = figure.dataset,
					al = d.align;
				ds.align = al === 'left' || al === 'right' ? al : 'center';
				const pending = uploadsOf(ed)?.get(id),
					src = safeImageSrc(d.src) ?? (pending || null),
					key = `${src ?? ''}\0${+ro}`;
				if (key !== renderedKey) {
					renderedKey = key;
					imgEl = capEl = null;
					flushFns(cleanups);
					setKids(mediaWrap);
					if (src) {
						const img = (imgEl = addEl(mediaWrap, 'img', { src }));
						if (!ro) {
							const drag: { c: (() => void) | null } = { c: null };
							cleanups.push(() => drag.c?.());
							for (const sign of [-1, 1]) {
								const side = sign < 0 ? 'left' : 'right';
								addResizeHandle(
									mediaWrap,
									{
										[edAttr('image-resize')]: side,
										'aria-label': controlText(ed, `${IMAGE_LABEL} (${side})`),
										contenteditable: 'false'
									},
									ed,
									cleanups,
									drag,
									(e) => {
										const startW =
												rect(img).width ||
												normalizeWidth((ed.doc.block(id) ?? b).data.width) ||
												320,
											st = img.style,
											origStyle = st.width,
											maxW = Math.max(48, rect(figure).width || 800),
											mult = (ds.align === 'center' ? 2 : 1) * sign,
											initW = round(startW);
										let latestW = initW;
										return {
											onMove: (me) => {
												latestW = round(clamp(startW + (me.clientX - e.clientX) * mult, 48, maxW));
												st.width = `${latestW}px`;
											},
											onEnd: (commit) =>
												commit && !isReadonly(ed) && latestW !== initW
													? ed.transact(
															(tx) =>
																tx.doc.block(id)?.type === I &&
																tx.patch(id, { data: { width: latestW } })
														)
													: (st.width = origStyle)
										};
									},
									figure,
									'data-resizing'
								);
							}
						}
					} else addUpload(mediaWrap, id);
				}
				if (imgEl) {
					imgEl.alt = strVal(d.alt);
					if (!('resizing' in ds)) {
						const w = normalizeWidth(d.width),
							ws = w ? `${w}` : '';
						imgEl.style.width = ws && `${ws}px`;
						attr(imgEl, 'width', ws || null);
					}
				}
				attr(figure, 'data-uploading', pending !== undefined ? 'true' : null);

				const hasRun = b.runs.length > 0;
				capEl = syncCaption(mediaWrap, capEl, hasRun ? '' : strVal(d.caption));
				const ph = !hasRun && !capEl && !!src && !ro;
				contentSlot.hidden = !hasRun && !ph;
				attr(contentSlot, 'data-placeholder', ph ? controlText(ed, CAPTION_PLACEHOLDER) : null);
				contentSlot.contentEditable = `${!ro}`;
			};
		},
		opts.upload,
		{ class: 'v9-caption', hasCaption: true }
	);

const mediaElementPlugin =
	(kind: 'video' | 'audio') =>
	(opts: MediaPluginOptions = {}): Plugin =>
		voidPlugin(
			kind,
			'figure',
			(slot, ed, cleanups, _b, _h, addUpload) => {
				let renderedSrc: string | null | undefined,
					capEl: HTMLElement | null = null;
				return (b) => {
					const src = safeMediaSrc(b.data.src) ?? (uploadsOf(ed)?.get(b.id) || null);
					if (src !== renderedSrc) {
						renderedSrc = src;
						capEl = null;
						flushFns(cleanups);
						setKids(slot);
						if (src) addEl(slot, kind, { src, controls: '' });
						else addUpload(slot, b.id);
					}
					capEl = syncCaption(slot, capEl, strVal(b.data.caption));
				};
			},
			opts.upload
		);

/** Video void block plugin (`src`, `caption`, optional `upload`). */
export const videoPlugin = /* @__PURE__ */ mediaElementPlugin('video');

/** Audio void block plugin (`src`, `caption`, optional `upload`). */
export const audioPlugin = /* @__PURE__ */ mediaElementPlugin('audio');

/** File attachment void block plugin (`src`, `name`, `size`, optional `upload`). */
export const filePlugin = (opts: MediaPluginOptions = {}): Plugin =>
	voidPlugin(
		F,
		'div',
		(slot, _ed, cleanups, _b, _h, addUpload) => (b) => {
			flushFns(cleanups);
			setKids(slot);
			const src = safeMediaSrc(b.data.src);
			if (src) addLink(slot, 'file-link', src, strVal(b.data.name) || fileNameOf(src));
			else addUpload(slot, b.id);
		},
		opts.upload
	);

/** Sandboxed allowlisted embed void block plugin (YouTube, Vimeo, Loom, Figma, CodePen, Spotify). */
export const embedPlugin = (opts: EmbedPluginOptions = {}): Plugin => {
	const providers = opts.providers ?? EMBED_PROVIDERS;
	return voidPlugin('embed', 'figure', (slot) => {
		attr(slot, edAttr('embed'), '');
		let renderedRaw: unknown = {};
		return (b) => {
			const raw = b.data.url ?? b.data.src;
			if (raw === renderedRaw) return;
			renderedRaw = raw;
			setKids(slot);
			const r = embedSourceOf(raw, providers);
			if (r) {
				const p = r.provider;
				addEl(slot, 'iframe', {
					class: 'v9-embed-frame',
					src: r.src,
					title: p.name,
					sandbox: EMBED_SANDBOX,
					allow: EMBED_ALLOW,
					loading: 'lazy',
					referrerpolicy: 'no-referrer',
					style: p.height ? `height:${p.height}px` : `aspect-ratio:${p.aspectRatio ?? '16 / 9'}`
				});
			} else {
				const fb = safeWebUrl(raw);
				if (fb) addLink(slot, 'embed-fallback', fb, fb);
			}
		};
	});
};

/** Web bookmark void block plugin (`url`, `title`, `description`). */
export const bookmarkPlugin = (): Plugin =>
	voidPlugin('bookmark', 'div', (slot, ed) => (b) => {
		setKids(slot);
		const d = b.data,
			href = (resolverOf(ed) ? safeMediaSrc : safeWebUrl)(d.url);
		if (!href) return;
		const a = addLink(slot, 'bookmark-link', href),
			add = (k: string, t: string) => t && addEl(a, 'span', { class: `v9-bookmark-${k}` }, t);
		add('title', strVal(d.title) || href);
		add('description', strVal(d.description));
	});

/** Sub-page void block plugin (`title`, `icon`, `pageId`, optional `onOpen`). */
export const pagePlugin = (opts: PagePluginOptions = {}): Plugin =>
	voidPlugin(
		'page',
		'div',
		(slot, _ed, cleanups, block) => {
			const btn = addEl(slot, 'button', { type: 'button', class: 'v9-page-btn' });
			on(
				btn,
				'click',
				((e: MouseEvent) =>
					opts.onOpen?.(
						block.id,
						block.data,
						e.metaKey || e.ctrlKey || e.shiftKey
					)) as EventListener,
				cleanups
			);
			return (b) => {
				block = b;
				const d = b.data,
					icon = isString(d.icon) ? d.icon : '📄',
					title = strVal(d.title) || controlText(_ed, UNTITLED);
				btn.textContent = icon ? `${icon} ${title}` : title;
			};
		},
		undefined,
		undefined,
		{
			enter: (ed) => {
				const sel = ed.selection;
				const b = isBlocks(sel) && sel.ids.length === 1 ? ed.doc.block(sel.ids[0]!) : null;
				return b?.type === 'page' && (opts.onOpen?.(b.id, b.data), true);
			}
		}
	);

/** Convenience bundle combining image, video, audio, file, embed, bookmark, and page plugins. */
export const mediaPlugin =
	(opts: MediaBundleOptions = {}): Plugin =>
	(editor) => {
		ports(editor).mediaResolver = opts.mediaResolver;
		const res = (
			[
				imagePlugin,
				videoPlugin,
				audioPlugin,
				filePlugin,
				embedPlugin,
				bookmarkPlugin,
				pagePlugin
			] as ((o: MediaBundleOptions) => Plugin)[]
		).map((p) => p(opts)(editor));
		return {
			blocks: Object.assign({}, ...res.map((r) => r!.blocks)),
			keymap: res.at(-1)!.keymap
		};
	};
