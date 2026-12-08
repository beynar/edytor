import { registerFilePasteHandler } from '../commands/clipboard.js';
import { nextId, portsOf } from '../core/local.js';
import { blocksSelection } from '../core/selection.js';
import { CAPTION_PLACEHOLDER, IMAGE_LABEL, UNTITLED } from '../labels.js';
import type { BlockDef, BlockId, BlockRecord, BlockSpec, Editor, Plugin } from '../core/types.js';
import { attr } from '../view/render.js';
import {
	bindResize,
	cleanHref,
	domEl,
	flowInsertPos,
	insertVoidAfterSelection,
	on
} from './dom.js';

type MediaKind = 'image' | 'video' | 'audio' | 'file';
type EditorUploaders = Partial<Record<MediaKind, MediaUploadFn>>;
type UploadMap = Map<BlockId, { previewUrl?: string }>;
const uploadersOf = (ed: Editor) => portsOf(ed.keymap).uploaders as EditorUploaders | undefined;
const uploadsOf = (ed: Editor) => portsOf(ed.keymap).uploads as UploadMap | undefined;
const getUploads = (ed: Editor): UploadMap =>
	uploadsOf(ed) ?? ((portsOf(ed.keymap).uploads = new Map()) as UploadMap);

const registerUploader = (editor: Editor, kind: MediaKind, upload?: MediaUploadFn) => {
	if (!upload) return;
	const map = uploadersOf(editor) ?? ((portsOf(editor.keymap).uploaders = {}) as EditorUploaders);
	map[kind] = upload;
	registerFilePasteHandler(editor, insertUploadedFiles);
};

const classifyFile = (file: File, map: EditorUploaders): MediaKind | null => {
	const mime = (file.type || '').toLowerCase();
	for (const k of ['image', 'video', 'audio'] as const)
		if (mime.startsWith(`${k}/`) && map[k]) return k;
	return map.file ? 'file' : null;
};

/** True when at least one registered media plugin on `editor` accepts the file's MIME type. */
export const canUploadFile = (editor: Editor, file: File): boolean => {
	const map = uploadersOf(editor);
	return !!map && classifyFile(file, map) !== null;
};

/** Return the upload callback registered for `kind` on `editor`, if any. */
export const mediaUploaderOf = (editor: Editor, kind: MediaKind): MediaUploadFn | undefined =>
	uploadersOf(editor)?.[kind];

/** True while `blockId` has an in-flight optimistic file upload. */
export const isMediaUploading = (editor: Editor, blockId: BlockId): boolean =>
	!!uploadsOf(editor)?.has(blockId);

/**
 * Insert one or more dropped/pasted external `File`s in a single atomic undo step,
 * using optimistic `blob:` previews and updating `src` silently when each upload resolves.
 */
export const insertUploadedFiles = (
	editor: Editor,
	files: readonly File[],
	target?: { parent: BlockId | null; index: number }
): boolean => {
	const map = !editor.readonly ? uploadersOf(editor) : undefined;
	if (!map) return false;
	const canUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
	const accepted: {
		file: File;
		kind: MediaKind;
		upload: MediaUploadFn;
		id: BlockId;
		previewUrl?: string;
	}[] = [];
	for (const file of files) {
		const kind = classifyFile(file, map);
		const upload = kind && map[kind];
		if (kind && upload)
			accepted.push({
				file,
				kind,
				upload,
				id: nextId('b'),
				previewUrl: canUrl && kind !== 'file' ? URL.createObjectURL(file) : undefined
			});
	}
	if (!accepted.length) return false;

	const uploads = getUploads(editor);
	const specs: BlockSpec[] = accepted.map(
		({ file, kind, id, previewUrl }) => (
			uploads.set(id, { previewUrl }),
			{
				id,
				type: kind,
				data:
					kind === 'file'
						? { name: file.name, size: file.size }
						: kind === 'image'
							? { alt: file.name }
							: {}
			}
		)
	);

	editor.transact((tx) => {
		const { parent, index } = target ?? flowInsertPos(editor, tx, () => false);
		tx.insert(parent, index, specs);
		tx.select(blocksSelection([accepted.at(-1)!.id]));
	});

	for (const { id, kind, file, upload, previewUrl } of accepted) {
		const finish = (url?: unknown) => {
			uploads.delete(id);
			if (previewUrl) URL.revokeObjectURL(previewUrl);
			const safe = (kind === 'image' ? safeImageSrc : safeMediaSrc)(url);
			editor.transact((tx) => {
				const cur = tx.doc.block(id);
				if (!cur) return;
				if (safe) tx.patch(id, { data: { src: safe } });
				else if (!cur.data?.src) tx.remove([id]);
			}, 'media-upload');
		};
		void Promise.resolve(upload(file)).then(finish, () => finish());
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

export type MediaBundleOptions = MediaPluginOptions & EmbedPluginOptions & PagePluginOptions;

export type ImageAttrs = {
	src: string;
	alt?: string;
	caption?: string;
	width?: number;
};

export const EMBED_SANDBOX =
	'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation';

export const EMBED_ALLOW = 'fullscreen; picture-in-picture; encrypted-media; clipboard-write';

const MIN_IMAGE_WIDTH = 48;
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
	const url = href ? parseUrl(href) : undefined;
	return url && (url.protocol === 'http:' || url.protocol === 'https:') && url.host ? href : null;
};

/** Allow `http(s):` or `blob:` (wrapping a safe web URL); never `data:` or `javascript:`. */
export const safeMediaSrc = (value: unknown): string | null => {
	const t = cleanHref(value);
	const blob = t ? /^blob:(.*)$/i.exec(t) : null;
	const inner = t ? safeWebUrl(blob ? blob[1] : t) : null;
	return inner ? (blob ? `blob:${inner}` : inner) : null;
};

/** Allow `http(s):`, `blob:`, safe same-origin `/...` paths, or safe raster `data:image/*` (excluding `svg`) URLs. */
export const safeImageSrc = (value: unknown): string | null => {
	const media = safeMediaSrc(value);
	if (media) return media;
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
	return /^data:image\/(?!svg)[a-z0-9.+-]+[;,]/i.test(trimmed) ? trimmed : null;
};

const segs = (url: URL) => url.pathname.split('/').filter(Boolean);
const hostSegs = (url: URL, domain: string, www = false) =>
	url.hostname === domain || (www && url.hostname === `www.${domain}`) ? segs(url) : [];
const makeProvider = (
	name: string,
	embed: EmbedProvider['embed'],
	height?: number
): EmbedProvider => (height ? { name, embed, height } : { name, embed });
const https = (s: string) => `https://${s}`;

/** Allowlisted embed providers: YouTube, Vimeo, Loom, Figma, CodePen, Spotify. */
export const EMBED_PROVIDERS: readonly EmbedProvider[] = Object.freeze([
	makeProvider('YouTube', (url) => {
		const [a = '', b] =
			/^(?:(?:www|m|music)\.)?youtube\.com$|^youtu\.be$|^www\.youtube-nocookie\.com$/.test(
				url.hostname
			)
				? segs(url)
				: [];
		const q = url.searchParams;
		const id =
			url.hostname === 'youtu.be'
				? a
				: a === 'watch'
					? q.get('v')
					: /^(?:shorts|embed|live)$/.test(a) && b;
		const t = q.get('t') ?? q.get('start');
		return id && /^[\w-]{11}$/.test(id)
			? https(
					`www.youtube-nocookie.com/embed/${id}${t && /^\d{1,6}s?$/.test(t) ? `?start=${parseInt(t, 10)}` : ''}`
				)
			: null;
	}),
	makeProvider('Vimeo', (url) => {
		const [p, ...v] = hostSegs(url, 'player.vimeo.com');
		const [id, hash] = p === 'video' ? v : hostSegs(url, 'vimeo.com', true);
		const h = hash && HASH_RE.test(hash) ? hash : url.searchParams.get('h');
		return id && /^\d{1,12}$/.test(id)
			? https(`player.vimeo.com/video/${id}${h && HASH_RE.test(h) ? `?h=${h}` : ''}`)
			: null;
	}),
	makeProvider('Loom', (url) => {
		const [k = '', id = ''] = hostSegs(url, 'loom.com', true);
		return /^(?:share|embed)$/.test(k) && /^[\da-f]{32}$/i.test(id)
			? https(`www.loom.com/embed/${id}`)
			: null;
	}),
	makeProvider('Figma', (url) => {
		const [k = '', key = ''] = hostSegs(url, 'figma.com', true);
		return ID_RE.test(key) && /^(?:file|design|proto|board|slides|deck)$/.test(k)
			? https(`www.figma.com/embed?embed_host=edytor&url=${encodeURIComponent(url.href)}`)
			: null;
	}),
	makeProvider(
		'CodePen',
		(url) => {
			const [u = '', k = '', id = ''] = hostSegs(url, 'codepen.io');
			return ID_RE.test(u) && /^(?:pen|embed)$/.test(k) && ID_RE.test(id)
				? https(`codepen.io/${u}/embed/${id}?default-tab=result`)
				: null;
		},
		400
	),
	makeProvider(
		'Spotify',
		(url) => {
			let p = hostSegs(url, 'open.spotify.com');
			if (/^(?:embed|intl-[a-z-]+)$/i.test(p[0] ?? '')) p = p.slice(1);
			const [k = '', id = ''] = p;
			return /^(?:track|album|playlist|episode|show|artist)$/.test(k) &&
				/^[A-Za-z0-9]{1,64}$/.test(id)
				? https(`open.spotify.com/embed/${k}/${id}`)
				: null;
		},
		352
	)
]);

const sameOrigin = (url: URL): boolean => {
	const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin;
	return typeof origin === 'string' && url.origin === origin;
};

/** Resolve an untrusted URL into a safe allowlisted `https:` embed player URL. */
export const embedSourceOf = (
	value: unknown,
	providers: readonly EmbedProvider[] = EMBED_PROVIDERS
): { src: string; provider: EmbedProvider } | null => {
	const href = safeWebUrl(value);
	if (!href) return null;
	const url = parseUrl(href);
	if (!url) return null;
	for (const provider of providers) {
		let src: string | null;
		try {
			src = provider.embed(new URL(url.href));
		} catch {
			continue;
		}
		if (!src) continue;
		const player = parseUrl(src);
		if (player && player.protocol === 'https:' && safeWebUrl(src) === src && !sameOrigin(player)) {
			return { src, provider };
		}
		return null;
	}
	return null;
};

const fileNameOf = (src: string): string => {
	const url = parseUrl(src);
	const last = url ? segs(url).at(-1) : undefined;
	if (!last) return src;
	try {
		return decodeURIComponent(last);
	} catch {
		return last;
	}
};

const normalizeWidth = (width: unknown): number | undefined =>
	typeof width === 'number' && Number.isFinite(width) && width > 0
		? Math.max(MIN_IMAGE_WIDTH, Math.round(width))
		: undefined;

const cleanData = (d: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined));

/** Insert an `image` void block after the selection (rejects unsafe URLs). */
export const insertImage = (editor: Editor, input: string | ImageAttrs): BlockId | undefined => {
	const a: ImageAttrs = typeof input === 'string' ? { src: input } : input;
	const src = safeImageSrc(a.src);
	return src
		? insertVoidAfterSelection(editor, {
				type: 'image',
				data: cleanData({
					src,
					alt: typeof a.alt === 'string' && a.alt ? a.alt : undefined,
					caption: typeof a.caption === 'string' && a.caption ? a.caption : undefined,
					width: normalizeWidth(a.width)
				})
			})
		: undefined;
};

/** Set or clear (`null`) the CSS pixel width of an `image` block. */
export const setImageWidth = (editor: Editor, id: BlockId, width: number | null): boolean => {
	const next = width === null ? undefined : normalizeWidth(width);
	return (
		(width === null || next !== undefined) &&
		!!editor.transact(
			(tx) => tx.doc.block(id)?.type === 'image' && (tx.patch(id, { data: { width: next } }), true)
		)
	);
};

const insertMediaKind =
	(type: 'video' | 'audio') =>
	(editor: Editor, attrs: { src: string; caption?: string }): BlockId | undefined => {
		const src = safeMediaSrc(attrs.src);
		return src
			? insertVoidAfterSelection(editor, {
					type,
					data: cleanData({ src, caption: attrs.caption || undefined })
				})
			: undefined;
	};

/** Insert a `video` void block after the selection (rejects unsafe URLs). */
export const insertVideo = insertMediaKind('video');

/** Insert an `audio` void block after the selection (rejects unsafe URLs). */
export const insertAudio = insertMediaKind('audio');

/** Insert a `file` void block after the selection (rejects unsafe URLs). */
export const insertFile = (
	editor: Editor,
	a: { src: string; name?: string; size?: number }
): BlockId | undefined => {
	const src = safeMediaSrc(a.src);
	return src
		? insertVoidAfterSelection(editor, {
				type: 'file',
				data: cleanData({
					src,
					name: a.name || undefined,
					size:
						typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0
							? a.size
							: undefined
				})
			})
		: undefined;
};

/** Insert an `embed` void block for an allowlisted provider URL. */
export const insertEmbed = (
	editor: Editor,
	url: string,
	providers: readonly EmbedProvider[] = EMBED_PROVIDERS
): BlockId | undefined => {
	const resolved = embedSourceOf(url, providers);
	return resolved
		? insertVoidAfterSelection(editor, {
				type: 'embed',
				data: { url: safeWebUrl(url)!, provider: resolved.provider.name }
			})
		: undefined;
};

/** Insert a `bookmark` void block for an `http(s):` URL. */
export const insertBookmark = (
	editor: Editor,
	a: { url: string; title?: string; description?: string }
): BlockId | undefined => {
	const url = safeWebUrl(a.url);
	return url
		? insertVoidAfterSelection(editor, {
				type: 'bookmark',
				data: cleanData({
					url,
					title: a.title || undefined,
					description: a.description || undefined
				})
			})
		: undefined;
};

/** Insert a `page` sub-page link void block. */
export const insertPage = (
	editor: Editor,
	a: { title?: string; icon?: string; pageId?: string } = {}
): BlockId | undefined =>
	insertVoidAfterSelection(editor, {
		type: 'page',
		data: cleanData({ title: a.title ?? UNTITLED, icon: a.icon, pageId: a.pageId })
	});

const extLink = (doc: Document, className: string, href: string, text?: string) =>
	domEl(doc, 'a', { class: className, href, target: '_blank', rel: 'noopener noreferrer' }, text);

const mountUpload = (
	doc: Document,
	target: HTMLElement,
	cleanups: (() => void)[],
	accept: string,
	editor: Editor,
	blockId: BlockId,
	upload: MediaUploadFn,
	validate: (src: unknown) => string | null,
	extraPatch?: (file: File) => Record<string, unknown>
) => {
	const input = domEl(doc, 'input', { type: 'file', accept, class: 'v9-upload-input' });
	on(
		input,
		'change',
		() => {
			const file = input.files?.[0];
			if (!file || editor.readonly) return;
			void Promise.resolve(upload(file)).then((url) => {
				const safe = validate(url);
				if (safe)
					editor.transact((tx) => {
						if (tx.doc.block(blockId))
							tx.patch(blockId, { data: { src: safe, ...(extraPatch?.(file) ?? {}) } });
					});
			});
		},
		cleanups
	);
	target.appendChild(input);
};

/** Image void block plugin (`src`, `alt`, `caption`, `width`, optional `upload`). */
export const imagePlugin =
	(opts: MediaPluginOptions = {}): Plugin =>
	(editor) => {
		registerUploader(editor, 'image', opts.upload);
		return {
			blocks: {
				image: {
					tag: 'figcaption',
					class: 'v9-caption',
					role: { void: true },
					hasCaption: true,
					mount: (host, { block, editor: ed, contentSlot }) => {
						const doc = host.ownerDocument;
						const figure = domEl(doc, 'figure', { class: 'v9-image', 'data-edytor-image': '' });
						const mediaWrap = domEl(doc, 'div', { class: 'v9-image-media' });
						const cleanups: (() => void)[] = [];
						let renderedKey: string | null = null;
						let imgEl: HTMLImageElement | null = null;
						let capEl: HTMLElement | null = null;

						const render = (b: BlockRecord) => {
							const align =
								b.data?.align === 'left' || b.data?.align === 'right' ? b.data.align : 'center';
							figure.setAttribute('data-align', align);
							const pending = uploadsOf(ed)?.get(b.id);
							const src = safeImageSrc(b.data?.src) ?? pending?.previewUrl ?? null;
							const key = `${src ?? ''}\0${ed.readonly ? 1 : 0}`;
							if (key !== renderedKey) {
								renderedKey = key;
								imgEl = capEl = null;
								flushFns(cleanups);
								mediaWrap.replaceChildren();
								if (src) {
									const img = (imgEl = doc.createElement('img'));
									img.src = src;
									mediaWrap.appendChild(img);
									if (!ed.readonly) {
										const drag: { c: (() => void) | null } = { c: null };
										cleanups.push(() => drag.c?.());
										for (const side of ['left', 'right'] as const) {
											const handle = domEl(doc, 'div', {
												'data-edytor-image-resize': side,
												'data-edytor-control': '',
												role: 'separator',
												'aria-label': `${IMAGE_LABEL} (${side})`,
												contenteditable: 'false'
											});
											bindResize(handle, ed, cleanups, drag, figure, 'data-resizing', (e) => {
												const startW =
													img.getBoundingClientRect().width ||
													normalizeWidth((ed.doc.block(b.id) ?? b).data?.width) ||
													320;
												const origStyle = img.style.width;
												const maxW = figure.getBoundingClientRect().width || 800;
												const mult = figure.getAttribute('data-align') === 'center' ? 2 : 1;
												let latestW = Math.round(startW);
												return {
													onMove: (me) => {
														const signed = (me.clientX - e.clientX) * (side === 'right' ? 1 : -1);
														latestW = Math.round(
															Math.max(MIN_IMAGE_WIDTH, Math.min(maxW, startW + signed * mult))
														);
														img.style.width = `${latestW}px`;
													},
													onEnd: (commit) => {
														if (commit && !ed.readonly && latestW !== Math.round(startW))
															setImageWidth(ed, b.id, latestW);
														else img.style.width = origStyle;
													}
												};
											});
											mediaWrap.appendChild(handle);
										}
									}
								} else if (opts.upload) {
									mountUpload(
										doc,
										mediaWrap,
										cleanups,
										'image/*',
										ed,
										b.id,
										opts.upload,
										safeImageSrc
									);
								}
							}
							if (imgEl) {
								imgEl.alt = strVal(b.data?.alt);
								if (!figure.hasAttribute('data-resizing')) {
									const w = normalizeWidth(b.data?.width);
									imgEl.style.width = w !== undefined ? `${w}px` : '';
									attr(imgEl, 'width', w !== undefined ? String(w) : null);
								}
							}
							attr(figure, 'data-uploading', pending ? 'true' : null);

							const textCap = strVal(b.data?.caption);
							const hasRunCaption = b.runs.length > 0;
							capEl = syncCaption(doc, mediaWrap, capEl, textCap && !hasRunCaption ? textCap : '');
							const showEd = !capEl && !!src && !ed.readonly;
							contentSlot.hidden = !!capEl || (!hasRunCaption && !showEd);
							attr(
								contentSlot,
								'data-placeholder',
								!hasRunCaption && showEd ? CAPTION_PLACEHOLDER : null
							);
							contentSlot.contentEditable = ed.readonly ? 'false' : 'true';
						};

						render(block);
						figure.append(mediaWrap, contentSlot);
						host.appendChild(figure);
						return { update: render, destroy: () => flushFns(cleanups) };
					}
				}
			}
		};
	};

const syncCaption = (doc: Document, parent: HTMLElement, cur: HTMLElement | null, text: string) => {
	if (text) {
		const el = cur ?? parent.appendChild(domEl(doc, 'figcaption', { class: 'v9-caption' }));
		el.textContent = text;
		return el;
	}
	cur?.remove();
	return null;
};
const strVal = (v: unknown): string => (typeof v === 'string' ? v : '');
const flushFns = (list: (() => void)[]) => {
	for (const fn of list.splice(0)) fn();
};

const voidBlock = (
	tag: string,
	className: string,
	setup: (ctx: {
		doc: Document;
		block: BlockRecord;
		editor: Editor;
		slot: HTMLElement;
		cleanups: (() => void)[];
	}) => (b: BlockRecord) => void
): BlockDef => ({
	tag,
	class: className,
	role: { void: true },
	mount: (host, { block, editor, contentSlot }) => {
		const cleanups: (() => void)[] = [];
		const update = setup({
			doc: host.ownerDocument,
			block,
			editor,
			slot: contentSlot,
			cleanups
		});
		update(block);
		host.appendChild(contentSlot);
		return { update, destroy: () => flushFns(cleanups) };
	}
});

const voidPlugin =
	(
		type: string,
		tag: string,
		setup: Parameters<typeof voidBlock>[2],
		upload?: MediaUploadFn,
		keymap?: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean | void>
	): Plugin =>
	(editor) => {
		if (upload) registerUploader(editor, type as MediaKind, upload);
		return {
			blocks: { [type]: voidBlock(tag, `v9-${type}`, setup) },
			...(keymap ? { keymap } : {})
		};
	};

const mediaElementPlugin =
	(kind: 'video' | 'audio') =>
	(opts: MediaPluginOptions = {}): Plugin =>
		voidPlugin(
			kind,
			'figure',
			({ doc, editor: ed, slot, cleanups }) => {
				let renderedSrc: string | null | undefined;
				let capEl: HTMLElement | null = null;
				return (b) => {
					const src = safeMediaSrc(b.data?.src) ?? uploadsOf(ed)?.get(b.id)?.previewUrl ?? null;
					if (src !== renderedSrc) {
						renderedSrc = src;
						capEl = null;
						flushFns(cleanups);
						slot.replaceChildren();
						if (src) {
							const el = doc.createElement(kind);
							el.controls = true;
							el.src = src;
							slot.appendChild(el);
						} else if (opts.upload)
							mountUpload(doc, slot, cleanups, `${kind}/*`, ed, b.id, opts.upload, safeMediaSrc);
					}
					capEl = syncCaption(doc, slot, capEl, strVal(b.data?.caption));
				};
			},
			opts.upload
		);

/** Video void block plugin (`src`, `caption`, optional `upload`). */
export const videoPlugin = mediaElementPlugin('video');

/** Audio void block plugin (`src`, `caption`, optional `upload`). */
export const audioPlugin = mediaElementPlugin('audio');

/** File attachment void block plugin (`src`, `name`, `size`, optional `upload`). */
export const filePlugin = (opts: MediaPluginOptions = {}): Plugin =>
	voidPlugin(
		'file',
		'div',
		({ doc, editor: ed, slot, cleanups }) =>
			(b) => {
				flushFns(cleanups);
				slot.replaceChildren();
				const src = safeMediaSrc(b.data?.src);
				if (src)
					slot.appendChild(
						extLink(doc, 'v9-file-link', src, strVal(b.data?.name) || fileNameOf(src))
					);
				else if (opts.upload)
					mountUpload(doc, slot, cleanups, '*/*', ed, b.id, opts.upload, safeMediaSrc, (f) => ({
						name: f.name,
						size: f.size
					}));
			},
		opts.upload
	);

/** Sandboxed allowlisted embed void block plugin (YouTube, Vimeo, Loom, Figma, CodePen, Spotify). */
export const embedPlugin = (opts: EmbedPluginOptions = {}): Plugin => {
	const providers = opts.providers ?? EMBED_PROVIDERS;
	return voidPlugin('embed', 'figure', ({ doc, slot }) => {
		slot.setAttribute('data-edytor-embed', '');
		let renderedRaw: unknown = Symbol();
		return (b) => {
			const raw = b.data?.url ?? b.data?.src;
			if (raw === renderedRaw) return;
			renderedRaw = raw;
			slot.replaceChildren();
			const resolved = embedSourceOf(raw, providers);
			if (resolved) {
				const iframe = domEl(doc, 'iframe', {
					class: 'v9-embed-frame',
					src: resolved.src,
					title: resolved.provider.name,
					sandbox: EMBED_SANDBOX,
					allow: EMBED_ALLOW,
					loading: 'lazy',
					referrerpolicy: 'no-referrer',
					style: resolved.provider.height
						? `height:${resolved.provider.height}px`
						: `aspect-ratio:${resolved.provider.aspectRatio ?? '16 / 9'}`
				});
				slot.appendChild(iframe);
			} else {
				const fallbackUrl = safeWebUrl(raw);
				if (fallbackUrl)
					slot.appendChild(extLink(doc, 'v9-embed-fallback', fallbackUrl, fallbackUrl));
			}
		};
	});
};

/** Web bookmark void block plugin (`url`, `title`, `description`). */
export const bookmarkPlugin = (): Plugin =>
	voidPlugin('bookmark', 'div', ({ doc, slot }) => (b) => {
		slot.replaceChildren();
		const href = safeWebUrl(b.data?.url);
		if (!href) return;
		const a = extLink(doc, 'v9-bookmark-link', href);
		a.appendChild(
			domEl(doc, 'span', { class: 'v9-bookmark-title' }, strVal(b.data?.title) || href)
		);
		const desc = strVal(b.data?.description);
		if (desc) a.appendChild(domEl(doc, 'span', { class: 'v9-bookmark-description' }, desc));
		slot.appendChild(a);
	});

/** Sub-page void block plugin (`title`, `icon`, `pageId`, optional `onOpen`). */
export const pagePlugin = (opts: PagePluginOptions = {}): Plugin =>
	voidPlugin(
		'page',
		'div',
		({ doc, block, slot, cleanups }) => {
			let current = block;
			const btn = domEl(doc, 'button', { type: 'button', class: 'v9-page-btn' });
			on(
				btn,
				'click',
				((e: MouseEvent) =>
					opts.onOpen?.(
						current.id,
						current.data ?? {},
						e.metaKey || e.ctrlKey || e.shiftKey
					)) as EventListener,
				cleanups
			);
			slot.appendChild(btn);
			return (b) => {
				current = b;
				const icon = typeof b.data?.icon === 'string' ? b.data.icon : '📄';
				const title = strVal(b.data?.title) || UNTITLED;
				btn.textContent = icon ? `${icon} ${title}` : title;
			};
		},
		undefined,
		{
			enter: (ed) => {
				const sel = ed.selection;
				const b = sel?.kind === 'blocks' && sel.ids.length === 1 ? ed.doc.block(sel.ids[0]!) : null;
				return b?.type === 'page' && (opts.onOpen?.(b.id, b.data ?? {}), true);
			}
		}
	);

/** Convenience bundle combining image, video, audio, file, embed, bookmark, and page plugins. */
export const mediaPlugin =
	(opts: MediaBundleOptions = {}): Plugin =>
	(editor) => {
		const blocks: Record<string, BlockDef> = {};
		const keymap: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean | void> = {};
		for (const p of [
			imagePlugin(opts),
			videoPlugin(opts),
			audioPlugin(opts),
			filePlugin(opts),
			embedPlugin(opts),
			bookmarkPlugin(),
			pagePlugin(opts)
		]) {
			const res = p(editor);
			Object.assign(blocks, res?.blocks);
			Object.assign(keymap, res?.keymap);
		}
		return { blocks, keymap };
	};
