import { registerFilePasteHandler } from '../commands/clipboard.js';
import { nextId } from '../core/local.js';
import { blocksSelection } from '../core/selection.js';
import { englishLabels } from '../labels.js';
import type { BlockDef, BlockId, BlockRecord, BlockSpec, Editor, Plugin } from '../core/types.js';

type MediaKind = 'image' | 'video' | 'audio' | 'file';
type EditorUploaders = Partial<Record<MediaKind, MediaUploadFn>>;
const editorUploaders = new WeakMap<Editor, EditorUploaders>();

const registerUploader = (editor: Editor, kind: MediaKind, upload?: MediaUploadFn) => {
	if (!upload) return;
	let map = editorUploaders.get(editor);
	if (!map) {
		map = {};
		editorUploaders.set(editor, map);
	}
	map[kind] = upload;
	registerFilePasteHandler(editor, (ed, files) => insertUploadedFiles(ed, files));
};

const classifyFile = (file: File, map: EditorUploaders): MediaKind | null => {
	const mime = (file.type || '').toLowerCase();
	if (mime.startsWith('image/') && map.image) return 'image';
	if (mime.startsWith('video/') && map.video) return 'video';
	if (mime.startsWith('audio/') && map.audio) return 'audio';
	if (map.file) return 'file';
	return null;
};

/** True when at least one registered media plugin on `editor` accepts the file's MIME type. */
export const canUploadFile = (editor: Editor, file: File): boolean => {
	const map = editorUploaders.get(editor);
	return !!map && classifyFile(file, map) !== null;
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
	if (editor.readonly) return false;
	const map = editorUploaders.get(editor);
	if (!map) return false;
	const accepted: Array<{
		file: File;
		kind: MediaKind;
		upload: MediaUploadFn;
		id: BlockId;
		previewUrl?: string;
	}> = [];
	for (const file of files) {
		const kind = classifyFile(file, map);
		if (!kind) continue;
		const upload = map[kind];
		if (!upload) continue;
		const canPreview =
			typeof URL !== 'undefined' &&
			typeof URL.createObjectURL === 'function' &&
			(kind === 'image' || kind === 'video' || kind === 'audio');
		accepted.push({
			file,
			kind,
			upload,
			id: nextId('b'),
			previewUrl: canPreview ? URL.createObjectURL(file) : undefined
		});
	}
	if (!accepted.length) return false;

	const specs: BlockSpec[] = accepted.map(({ file, kind, id, previewUrl }) => {
		const data: Record<string, unknown> = { uploading: true };
		if (previewUrl) data.src = previewUrl;
		if (kind === 'file') {
			data.name = file.name;
			data.size = file.size;
		} else if (kind === 'image') {
			data.alt = file.name;
		}
		return { id, type: kind, data };
	});

	editor.transact((tx) => {
		let parent: BlockId | null;
		let index: number;
		if (target) {
			parent = target.parent;
			index = target.index;
		} else {
			const sel = editor.selection;
			const curId = sel?.kind === 'range' ? sel.focus.block : sel?.ids.at(-1);
			const pos = curId ? tx.doc.positionOf(curId) : undefined;
			parent = pos ? pos.parent : null;
			index = pos ? pos.index + 1 : tx.doc.children(null).length;
		}
		tx.insert(parent, index, specs);
		const last = accepted.at(-1);
		if (last) tx.select(blocksSelection([last.id]));
		return true;
	});

	for (const item of accepted) {
		const validate = item.kind === 'image' ? safeImageSrc : safeMediaSrc;
		void Promise.resolve(item.upload(item.file)).then(
			(url) => {
				const safe = validate(url);
				if (safe && editor.doc.block(item.id)) {
					editor.transact((tx) => {
						if (!tx.doc.block(item.id)) return;
						tx.patch(item.id, { data: { src: safe, uploading: undefined } });
					}, 'media-upload');
				}
				if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
			},
			() => {
				if (editor.doc.block(item.id)) {
					editor.transact((tx) => {
						if (!tx.doc.block(item.id)) return;
						tx.patch(item.id, { data: { uploading: undefined } });
					}, 'media-upload');
				}
				if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
			}
		);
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
	onOpen?: (blockId: BlockId, data: Record<string, unknown>) => void;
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

const hrefOf = (value: unknown): string =>
	typeof value === 'string'
		? // eslint-disable-next-line no-control-regex
			value.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
		: '';

const parseUrl = (href: string): URL | undefined => {
	try {
		return new URL(href);
	} catch {
		return undefined;
	}
};

/** Allow only absolute `http:` or `https:` URLs with a non-empty host. */
export const safeWebUrl = (value: unknown): string | null => {
	const href = hrefOf(value);
	const url = href ? parseUrl(href) : undefined;
	return url && (url.protocol === 'http:' || url.protocol === 'https:') && url.host ? href : null;
};

/** Allow `http(s):` or `blob:` (wrapping a safe web URL); never `data:` or `javascript:`. */
export const safeMediaSrc = (value: unknown): string | null => {
	const trimmed = hrefOf(value);
	if (!trimmed) return null;
	const blob = /^blob:(.*)$/i.exec(trimmed);
	if (blob) {
		const inner = safeWebUrl(blob[1]);
		return inner ? `blob:${inner}` : null;
	}
	return safeWebUrl(trimmed);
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
const onHost = (url: URL, hosts: RegExp) => (hosts.test(url.hostname) ? segs(url) : []);

const makeProvider = (
	name: string,
	embed: EmbedProvider['embed'],
	height?: number
): EmbedProvider => (height ? { name, embed, height } : { name, embed });

/** Allowlisted embed providers: YouTube, Vimeo, Loom, Figma, CodePen, Spotify. */
export const EMBED_PROVIDERS: readonly EmbedProvider[] = Object.freeze([
	makeProvider('YouTube', (url) => {
		const [first = '', second] = onHost(
			url,
			/^((www\.|m\.|music\.)?youtube\.com|youtu\.be|www\.youtube-nocookie\.com)$/
		);
		const q = url.searchParams;
		const id =
			url.hostname === 'youtu.be'
				? first
				: first === 'watch'
					? q.get('v')
					: /^(shorts|embed|live)$/.test(first) && second;
		const t = q.get('t') ?? q.get('start');
		return id && /^[\w-]{11}$/.test(id)
			? `https://www.youtube-nocookie.com/embed/${id}${t && /^\d{1,6}s?$/.test(t) ? `?start=${parseInt(t, 10)}` : ''}`
			: null;
	}),
	makeProvider('Vimeo', (url) => {
		const [player, ...video] = onHost(url, /^player\.vimeo\.com$/);
		const [id, hash] = player === 'video' ? video : onHost(url, /^(www\.)?vimeo\.com$/);
		const h = hash && HASH_RE.test(hash) ? hash : url.searchParams.get('h');
		return id && /^\d{1,12}$/.test(id)
			? `https://player.vimeo.com/video/${id}${h && HASH_RE.test(h) ? `?h=${h}` : ''}`
			: null;
	}),
	makeProvider('Loom', (url) => {
		const [kind = '', id = ''] = onHost(url, /^(www\.)?loom\.com$/);
		return /^(share|embed)$/.test(kind) && /^[\da-f]{32}$/i.test(id)
			? `https://www.loom.com/embed/${id}`
			: null;
	}),
	makeProvider('Figma', (url) => {
		const [kind = '', key = ''] = onHost(url, /^(www\.)?figma\.com$/);
		return ID_RE.test(key) && /^(file|design|proto|board|slides|deck)$/.test(kind)
			? `https://www.figma.com/embed?embed_host=edytor&url=${encodeURIComponent(url.href)}`
			: null;
	}),
	makeProvider(
		'CodePen',
		(url) => {
			const [user = '', kind = '', id = ''] = onHost(url, /^codepen\.io$/);
			return ID_RE.test(user) && /^(pen|embed)$/.test(kind) && ID_RE.test(id)
				? `https://codepen.io/${user}/embed/${id}?default-tab=result`
				: null;
		},
		400
	),
	makeProvider(
		'Spotify',
		(url) => {
			let parts = onHost(url, /^open\.spotify\.com$/);
			if (/^(embed|intl-[a-z-]+)$/i.test(parts[0] ?? '')) parts = parts.slice(1);
			const [kind = '', id = ''] = parts;
			return /^(track|album|playlist|episode|show|artist)$/.test(kind) &&
				/^[A-Za-z0-9]{1,64}$/.test(id)
				? `https://open.spotify.com/embed/${kind}/${id}`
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

const insertVoidAfterSelection = (editor: Editor, spec: BlockSpec): BlockId | undefined =>
	editor.transact((tx) => {
		const sel = editor.selection;
		const curId = sel?.kind === 'range' ? sel.focus.block : sel?.ids.at(-1);
		const pos = curId ? tx.doc.positionOf(curId) : undefined;
		const parent = pos ? pos.parent : null;
		const index = pos ? pos.index + 1 : tx.doc.children(null).length;
		const [id] = tx.insert(parent, index, [spec]);
		if (id) tx.select(blocksSelection([id]));
		return id;
	});

/** Insert an `image` void block after the selection (rejects unsafe URLs). */
export const insertImage = (editor: Editor, input: string | ImageAttrs): BlockId | undefined => {
	const attrs: ImageAttrs = typeof input === 'string' ? { src: input } : input;
	const src = safeImageSrc(attrs.src);
	if (!src) return undefined;
	const width = normalizeWidth(attrs.width);
	const data: Record<string, unknown> = { src };
	if (typeof attrs.alt === 'string' && attrs.alt) data.alt = attrs.alt;
	if (typeof attrs.caption === 'string' && attrs.caption) data.caption = attrs.caption;
	if (width !== undefined) data.width = width;
	return insertVoidAfterSelection(editor, { type: 'image', data });
};

/** Set or clear (`null`) the CSS pixel width of an `image` block. */
export const setImageWidth = (editor: Editor, id: BlockId, width: number | null): boolean => {
	const next = width === null ? undefined : normalizeWidth(width);
	if (width !== null && next === undefined) return false;
	return !!editor.transact((tx) => {
		if (tx.doc.block(id)?.type !== 'image') return false;
		tx.patch(id, { data: { width: next } });
		return true;
	});
};

/** Insert a `video` void block after the selection (rejects unsafe URLs). */
export const insertVideo = (
	editor: Editor,
	attrs: { src: string; caption?: string }
): BlockId | undefined => {
	const src = safeMediaSrc(attrs.src);
	if (!src) return undefined;
	const data: Record<string, unknown> = { src };
	if (attrs.caption) data.caption = attrs.caption;
	return insertVoidAfterSelection(editor, { type: 'video', data });
};

/** Insert an `audio` void block after the selection (rejects unsafe URLs). */
export const insertAudio = (
	editor: Editor,
	attrs: { src: string; caption?: string }
): BlockId | undefined => {
	const src = safeMediaSrc(attrs.src);
	if (!src) return undefined;
	const data: Record<string, unknown> = { src };
	if (attrs.caption) data.caption = attrs.caption;
	return insertVoidAfterSelection(editor, { type: 'audio', data });
};

/** Insert a `file` void block after the selection (rejects unsafe URLs). */
export const insertFile = (
	editor: Editor,
	attrs: { src: string; name?: string; size?: number }
): BlockId | undefined => {
	const src = safeMediaSrc(attrs.src);
	if (!src) return undefined;
	const data: Record<string, unknown> = { src };
	if (attrs.name) data.name = attrs.name;
	if (typeof attrs.size === 'number' && Number.isFinite(attrs.size) && attrs.size >= 0) {
		data.size = attrs.size;
	}
	return insertVoidAfterSelection(editor, { type: 'file', data });
};

/** Insert an `embed` void block for an allowlisted provider URL. */
export const insertEmbed = (
	editor: Editor,
	url: string,
	providers: readonly EmbedProvider[] = EMBED_PROVIDERS
): BlockId | undefined => {
	const resolved = embedSourceOf(url, providers);
	if (!resolved) return undefined;
	return insertVoidAfterSelection(editor, {
		type: 'embed',
		data: { url: safeWebUrl(url)!, provider: resolved.provider.name }
	});
};

/** Insert a `bookmark` void block for an `http(s):` URL. */
export const insertBookmark = (
	editor: Editor,
	attrs: { url: string; title?: string; description?: string }
): BlockId | undefined => {
	const url = safeWebUrl(attrs.url);
	if (!url) return undefined;
	const data: Record<string, unknown> = { url };
	if (attrs.title) data.title = attrs.title;
	if (attrs.description) data.description = attrs.description;
	return insertVoidAfterSelection(editor, { type: 'bookmark', data });
};

/** Insert a `page` sub-page link void block. */
export const insertPage = (
	editor: Editor,
	attrs: { title?: string; icon?: string; pageId?: string } = {}
): BlockId | undefined => {
	const data: Record<string, unknown> = { title: attrs.title ?? englishLabels.page.untitled };
	if (attrs.icon !== undefined) data.icon = attrs.icon;
	if (attrs.pageId !== undefined) data.pageId = attrs.pageId;
	return insertVoidAfterSelection(editor, { type: 'page', data });
};

const createUploadControl = (
	doc: Document,
	accept: string,
	editor: Editor,
	blockId: BlockId,
	upload: MediaUploadFn,
	validate: (src: unknown) => string | null,
	extraPatch?: (file: File) => Record<string, unknown>
): { el: HTMLInputElement; destroy: () => void } => {
	const input = doc.createElement('input');
	input.type = 'file';
	input.accept = accept;
	input.className = 'v9-upload-input';
	const onChange = () => {
		const file = input.files?.[0];
		if (!file || editor.readonly) return;
		void Promise.resolve(upload(file)).then((url) => {
			const safe = validate(url);
			if (!safe) return;
			editor.transact((tx) => {
				if (!tx.doc.block(blockId)) return;
				tx.patch(blockId, { data: { src: safe, ...(extraPatch?.(file) ?? {}) } });
			});
		});
	};
	input.addEventListener('change', onChange);
	return { el: input, destroy: () => input.removeEventListener('change', onChange) };
};

/** Image void block plugin (`src`, `alt`, `caption`, `width`, optional `upload`). */
export const imagePlugin =
	(opts: MediaPluginOptions = {}): Plugin =>
	(editor) => {
		registerUploader(editor, 'image', opts.upload);
		const def: BlockDef = {
			tag: 'figcaption',
			class: 'v9-caption',
			role: { void: true },
			hasCaption: true,
			mount: (host, { block, editor, contentSlot }) => {
				host.contentEditable = 'false';
				const doc = host.ownerDocument;
				const figure = doc.createElement('figure');
				figure.className = 'v9-image';
				figure.setAttribute('data-edytor-image', '');
				const mediaWrap = doc.createElement('div');
				mediaWrap.className = 'v9-image-media';
				contentSlot.contentEditable = 'true';
				const cleanups: (() => void)[] = [];

				const render = (b: BlockRecord) => {
					for (const fn of cleanups.splice(0)) fn();
					mediaWrap.replaceChildren();
					const align =
						b.data?.align === 'left' || b.data?.align === 'right' ? b.data.align : 'center';
					figure.setAttribute('data-align', align);
					const src = safeImageSrc(b.data?.src);
					if (src) {
						const img = doc.createElement('img');
						img.src = src;
						img.alt = typeof b.data?.alt === 'string' ? b.data.alt : '';
						const w = normalizeWidth(b.data?.width);
						if (w !== undefined) {
							img.style.width = `${w}px`;
							img.setAttribute('width', String(w));
						}
						mediaWrap.appendChild(img);
						if (b.data?.uploading) {
							figure.setAttribute('data-uploading', 'true');
						} else {
							figure.removeAttribute('data-uploading');
						}
						// Side resize handles (`left` & `right`) with live preview, Escape cancel, and 1-undo commit
						if (!editor.readonly) {
							for (const side of ['left', 'right'] as const) {
								const handle = doc.createElement('div');
								handle.setAttribute('data-edytor-image-resize', side);
								handle.setAttribute('data-edytor-control', '');
								handle.setAttribute('role', 'separator');
								handle.setAttribute('aria-label', `Resize image ${side}`);
								handle.contentEditable = 'false';
								const onDown = (e: PointerEvent) => {
									if (e.button !== 0 || editor.readonly) return;
									e.preventDefault();
									e.stopPropagation();
									const win = doc.defaultView ?? window;
									const startX = e.clientX;
									const startW =
										img.getBoundingClientRect().width || normalizeWidth(b.data?.width) || 320;
									const origStyle = img.style.width;
									const maxW = figure.getBoundingClientRect().width || 800;
									const curAlign = figure.getAttribute('data-align') || 'center';
									const mult = curAlign === 'center' ? 2 : 1;
									let latestW = Math.round(startW);
									let cancelled = false;
									figure.setAttribute('data-resizing', 'true');

									const finish = (commit: boolean) => {
										win.removeEventListener('pointermove', onMove, true);
										win.removeEventListener('pointerup', onUp, true);
										win.removeEventListener('keydown', onKey, true);
										figure.removeAttribute('data-resizing');
										if (commit && !cancelled && latestW !== Math.round(startW)) {
											setImageWidth(editor, b.id, latestW);
										} else {
											img.style.width = origStyle;
										}
									};
									const onMove = (me: PointerEvent) => {
										const dx = me.clientX - startX;
										const signed = side === 'right' ? dx : -dx;
										latestW = Math.round(
											Math.max(MIN_IMAGE_WIDTH, Math.min(maxW, startW + signed * mult))
										);
										img.style.width = `${latestW}px`;
									};
									const onUp = () => finish(true);
									const onKey = (ke: KeyboardEvent) => {
										if (ke.key === 'Escape') {
											ke.preventDefault();
											cancelled = true;
											finish(false);
										}
									};
									win.addEventListener('pointermove', onMove, true);
									win.addEventListener('pointerup', onUp, true);
									win.addEventListener('keydown', onKey, true);
								};
								handle.addEventListener('pointerdown', onDown);
								cleanups.push(() => handle.removeEventListener('pointerdown', onDown));
								mediaWrap.appendChild(handle);
							}
						}
					} else if (opts.upload) {
						const ctrl = createUploadControl(
							doc,
							'image/*',
							editor,
							b.id,
							opts.upload,
							safeImageSrc
						);
						cleanups.push(ctrl.destroy);
						mediaWrap.appendChild(ctrl.el);
					}
					const hasTextCaption = typeof b.data?.caption === 'string' && b.data.caption.length > 0;
					const hasRunCaption = b.runs.length > 0;
					if (hasTextCaption && !hasRunCaption) {
						const cap = doc.createElement('figcaption');
						cap.className = 'v9-caption';
						cap.textContent = b.data.caption as string;
						mediaWrap.appendChild(cap);
						contentSlot.hidden = true;
						contentSlot.removeAttribute('data-placeholder');
					} else {
						const showEditable = Boolean(src) && !editor.readonly;
						contentSlot.hidden = !hasRunCaption && !showEditable;
						if (!hasRunCaption && showEditable) {
							contentSlot.setAttribute(
								'data-placeholder',
								englishLabels.richText.placeholders.caption
							);
						} else {
							contentSlot.removeAttribute('data-placeholder');
						}
					}
					contentSlot.contentEditable = editor.readonly ? 'false' : 'true';
				};

				render(block);
				figure.append(mediaWrap, contentSlot);
				host.appendChild(figure);
				return {
					update: render,
					destroy: () => {
						for (const fn of cleanups.splice(0)) fn();
					}
				};
			}
		};
		return { blocks: { image: def } };
	};

/** Video void block plugin (`src`, `caption`, optional `upload`). */
export const videoPlugin =
	(opts: MediaPluginOptions = {}): Plugin =>
	(editor) => {
		registerUploader(editor, 'video', opts.upload);
		const def: BlockDef = {
			tag: 'figure',
			class: 'v9-video',
			role: { void: true },
			mount: (host, { block, editor, contentSlot }) => {
				host.contentEditable = 'false';
				const doc = host.ownerDocument;
				const cleanups: (() => void)[] = [];

				const render = (b: BlockRecord) => {
					for (const fn of cleanups.splice(0)) fn();
					contentSlot.replaceChildren();
					const src = safeMediaSrc(b.data?.src);
					if (src) {
						const video = doc.createElement('video');
						video.controls = true;
						video.src = src;
						contentSlot.appendChild(video);
					} else if (opts.upload) {
						const ctrl = createUploadControl(
							doc,
							'video/*',
							editor,
							b.id,
							opts.upload,
							safeMediaSrc
						);
						cleanups.push(ctrl.destroy);
						contentSlot.appendChild(ctrl.el);
					}
					if (typeof b.data?.caption === 'string' && b.data.caption) {
						const cap = doc.createElement('figcaption');
						cap.className = 'v9-caption';
						cap.textContent = b.data.caption;
						contentSlot.appendChild(cap);
					}
				};

				render(block);
				host.appendChild(contentSlot);
				return {
					update: render,
					destroy: () => {
						for (const fn of cleanups.splice(0)) fn();
					}
				};
			}
		};
		return { blocks: { video: def } };
	};

/** Audio void block plugin (`src`, `caption`, optional `upload`). */
export const audioPlugin =
	(opts: MediaPluginOptions = {}): Plugin =>
	(editor) => {
		registerUploader(editor, 'audio', opts.upload);
		const def: BlockDef = {
			tag: 'figure',
			class: 'v9-audio',
			role: { void: true },
			mount: (host, { block, editor, contentSlot }) => {
				host.contentEditable = 'false';
				const doc = host.ownerDocument;
				const cleanups: (() => void)[] = [];

				const render = (b: BlockRecord) => {
					for (const fn of cleanups.splice(0)) fn();
					contentSlot.replaceChildren();
					const src = safeMediaSrc(b.data?.src);
					if (src) {
						const audio = doc.createElement('audio');
						audio.controls = true;
						audio.src = src;
						contentSlot.appendChild(audio);
					} else if (opts.upload) {
						const ctrl = createUploadControl(
							doc,
							'audio/*',
							editor,
							b.id,
							opts.upload,
							safeMediaSrc
						);
						cleanups.push(ctrl.destroy);
						contentSlot.appendChild(ctrl.el);
					}
					if (typeof b.data?.caption === 'string' && b.data.caption) {
						const cap = doc.createElement('figcaption');
						cap.className = 'v9-caption';
						cap.textContent = b.data.caption;
						contentSlot.appendChild(cap);
					}
				};

				render(block);
				host.appendChild(contentSlot);
				return {
					update: render,
					destroy: () => {
						for (const fn of cleanups.splice(0)) fn();
					}
				};
			}
		};
		return { blocks: { audio: def } };
	};

/** File attachment void block plugin (`src`, `name`, `size`, optional `upload`). */
export const filePlugin =
	(opts: MediaPluginOptions = {}): Plugin =>
	(editor) => {
		registerUploader(editor, 'file', opts.upload);
		const def: BlockDef = {
			tag: 'div',
			class: 'v9-file',
			role: { void: true },
			mount: (host, { block, editor, contentSlot }) => {
				host.contentEditable = 'false';
				const doc = host.ownerDocument;
				const cleanups: (() => void)[] = [];

				const render = (b: BlockRecord) => {
					for (const fn of cleanups.splice(0)) fn();
					contentSlot.replaceChildren();
					const src = safeMediaSrc(b.data?.src);
					if (src) {
						const a = doc.createElement('a');
						a.className = 'v9-file-link';
						a.href = src;
						a.target = '_blank';
						a.rel = 'noopener noreferrer';
						a.textContent =
							typeof b.data?.name === 'string' && b.data.name ? b.data.name : fileNameOf(src);
						contentSlot.appendChild(a);
					} else if (opts.upload) {
						const ctrl = createUploadControl(
							doc,
							'*/*',
							editor,
							b.id,
							opts.upload,
							safeMediaSrc,
							(f) => ({ name: f.name, size: f.size })
						);
						cleanups.push(ctrl.destroy);
						contentSlot.appendChild(ctrl.el);
					}
				};

				render(block);
				host.appendChild(contentSlot);
				return {
					update: render,
					destroy: () => {
						for (const fn of cleanups.splice(0)) fn();
					}
				};
			}
		};
		return { blocks: { file: def } };
	};

/** Sandboxed allowlisted embed void block plugin (YouTube, Vimeo, Loom, Figma, CodePen, Spotify). */
export const embedPlugin =
	(opts: EmbedPluginOptions = {}): Plugin =>
	() => {
		const providers = opts.providers ?? EMBED_PROVIDERS;
		const def: BlockDef = {
			tag: 'figure',
			class: 'v9-embed',
			role: { void: true },
			mount: (host, { block, contentSlot }) => {
				host.contentEditable = 'false';
				const doc = host.ownerDocument;

				const render = (b: BlockRecord) => {
					contentSlot.replaceChildren();
					const raw = b.data?.url ?? b.data?.src;
					const resolved = embedSourceOf(raw, providers);
					if (resolved) {
						const iframe = doc.createElement('iframe');
						iframe.className = 'v9-embed-frame';
						iframe.src = resolved.src;
						iframe.title = resolved.provider.name;
						iframe.setAttribute('sandbox', EMBED_SANDBOX);
						iframe.setAttribute('allow', EMBED_ALLOW);
						iframe.setAttribute('loading', 'lazy');
						iframe.setAttribute('referrerpolicy', 'no-referrer');
						if (resolved.provider.height) {
							iframe.style.height = `${resolved.provider.height}px`;
						} else {
							iframe.style.aspectRatio = resolved.provider.aspectRatio ?? '16 / 9';
						}
						contentSlot.appendChild(iframe);
					} else {
						const fallbackUrl = safeWebUrl(raw);
						if (fallbackUrl) {
							const a = doc.createElement('a');
							a.className = 'v9-embed-fallback';
							a.href = fallbackUrl;
							a.target = '_blank';
							a.rel = 'noopener noreferrer';
							a.textContent = fallbackUrl;
							contentSlot.appendChild(a);
						}
					}
				};

				render(block);
				host.appendChild(contentSlot);
				return { update: render };
			}
		};
		return { blocks: { embed: def } };
	};

/** Web bookmark void block plugin (`url`, `title`, `description`). */
export const bookmarkPlugin = (): Plugin => () => {
	const def: BlockDef = {
		tag: 'div',
		class: 'v9-bookmark',
		role: { void: true },
		mount: (host, { block, contentSlot }) => {
			host.contentEditable = 'false';
			const doc = host.ownerDocument;

			const render = (b: BlockRecord) => {
				contentSlot.replaceChildren();
				const href = safeWebUrl(b.data?.url);
				if (!href) return;
				const a = doc.createElement('a');
				a.className = 'v9-bookmark-link';
				a.href = href;
				a.target = '_blank';
				a.rel = 'noopener noreferrer';

				const title = doc.createElement('span');
				title.className = 'v9-bookmark-title';
				title.textContent = typeof b.data?.title === 'string' && b.data.title ? b.data.title : href;
				a.appendChild(title);

				if (typeof b.data?.description === 'string' && b.data.description) {
					const desc = doc.createElement('span');
					desc.className = 'v9-bookmark-description';
					desc.textContent = b.data.description;
					a.appendChild(desc);
				}
				contentSlot.appendChild(a);
			};

			render(block);
			host.appendChild(contentSlot);
			return { update: render };
		}
	};
	return { blocks: { bookmark: def } };
};

/** Sub-page void block plugin (`title`, `icon`, `pageId`, optional `onOpen`). */
export const pagePlugin =
	(opts: PagePluginOptions = {}): Plugin =>
	() => {
		const def: BlockDef = {
			tag: 'div',
			class: 'v9-page',
			role: { void: true },
			mount: (host, { block, contentSlot }) => {
				host.contentEditable = 'false';
				const doc = host.ownerDocument;
				let current = block;

				const btn = doc.createElement('button');
				btn.type = 'button';
				btn.className = 'v9-page-btn';

				const sync = (b: BlockRecord) => {
					current = b;
					const icon = typeof b.data?.icon === 'string' ? b.data.icon : '📄';
					const title =
						typeof b.data?.title === 'string' && b.data.title
							? b.data.title
							: englishLabels.page.untitled;
					btn.textContent = icon ? `${icon} ${title}` : title;
				};

				const onClick = () => opts.onOpen?.(current.id, current.data ?? {});
				btn.addEventListener('click', onClick);

				sync(block);
				contentSlot.appendChild(btn);
				host.appendChild(contentSlot);

				return {
					update: sync,
					destroy: () => btn.removeEventListener('click', onClick)
				};
			}
		};
		return {
			blocks: { page: def },
			keymap: {
				enter: (ed) => {
					const sel = ed.selection;
					if (sel?.kind !== 'blocks' || sel.ids.length !== 1) return false;
					const b = ed.doc.block(sel.ids[0]!);
					if (b?.type !== 'page') return false;
					opts.onOpen?.(b.id, b.data ?? {});
					return true;
				}
			}
		};
	};

/** Convenience bundle combining image, video, audio, file, embed, bookmark, and page plugins. */
export const mediaPlugin = (opts: MediaBundleOptions = {}): Plugin => {
	const subPlugins: Plugin[] = [
		imagePlugin(opts),
		videoPlugin(opts),
		audioPlugin(opts),
		filePlugin(opts),
		embedPlugin(opts),
		bookmarkPlugin(),
		pagePlugin(opts)
	];
	return (editor) => {
		const blocks: Record<string, BlockDef> = {};
		const keymap: Record<string, (ed: Editor, ev?: KeyboardEvent) => boolean | void> = {};
		const destroyFns: (() => void)[] = [];
		for (const p of subPlugins) {
			const res = p(editor);
			if (!res) continue;
			if (res.blocks) Object.assign(blocks, res.blocks);
			if (res.keymap) Object.assign(keymap, res.keymap);
			if (res.onDestroy) destroyFns.push(res.onDestroy);
		}
		return {
			blocks,
			...(Object.keys(keymap).length ? { keymap } : {}),
			...(destroyFns.length
				? {
						onDestroy: () => {
							for (const fn of destroyFns) fn();
						}
					}
				: {})
		};
	};
};
