import type { BlockRecord } from '../core/types.js';
import { safeImageSrc, safeMediaSrc, safeWebUrl } from './media.js';

export type MediaRequest = {
	readonly kind: 'image' | 'file' | 'video' | 'audio' | 'bookmark';
	readonly blockId: string;
	readonly src: string;
	readonly data: Readonly<Record<string, unknown>>;
};

export type MediaResolutionContext = {
	readonly signal: AbortSignal;
	progress(fraction: number): void;
};

export type MediaResolver = (
	request: MediaRequest,
	context: MediaResolutionContext
) => string | Promise<string>;

export type MediaRenderer = {
	path(value: unknown): string | null;
	mount(
		kind: string,
		host: HTMLElement,
		render: (block: BlockRecord) => void
	):
		| {
				update(block: BlockRecord): void;
				destroy(): void;
		  }
		| undefined;
};

export type MediaResolverOptions = {
	resolve?: MediaResolver;
	onOpen?: (request: MediaRequest) => void;
	retryLabel?: string;
};

const appPath = (value: unknown) =>
	typeof value === 'string' && /^(?!\/\/)(?![a-z][\w+.-]*:)[^\s\\][^\\\p{Cc}]*$/iu.test(value)
		? value
		: null;

/** Resolve display URLs at mount/update only. Neither the block nor export ever sees them. */
export const createMediaResolver = ({
	resolve,
	onOpen,
	retryLabel = 'Retry'
}: MediaResolverOptions): MediaRenderer => ({
	path: (value) => (resolve ? appPath(value) : null),
	mount: (kind, host, render) => {
		if (kind === 'page' || kind === 'embed') return;
		let current: BlockRecord;
		let request: MediaRequest | undefined;
		let abort: AbortController | undefined;
		let url: string | undefined;
		let owned: string | undefined;
		let status: HTMLElement | undefined;
		const clear = () => {
			abort?.abort();
			status?.remove();
			if (owned) URL.revokeObjectURL(owned);
			owned = url = undefined;
		};
		const paint = () => {
			const data = { ...current.data, [kind === 'bookmark' ? 'url' : 'src']: url };
			// Avoid printing a signed URL as the fallback link title.
			if (kind === 'bookmark' && !data.title) data.title = request?.src;
			if (kind === 'file' && !data.name)
				data.name = request?.src.split(/[?#]/)[0]?.split('/').at(-1);
			render({ ...current, data });
		};
		const load = async (media: MediaRequest) => {
			clear();
			const { signal } = (abort = new AbortController());
			const bar = host.ownerDocument.createElement('progress');
			status = bar;
			host.append(bar);
			try {
				const value = await resolve!(media, {
					signal,
					progress: (fraction) => {
						if (!signal.aborted && Number.isFinite(fraction))
							bar.value = Math.min(1, Math.max(0, fraction));
					}
				});
				if (signal.aborted) return;
				// Only the resolver can opt in to an inline non-image payload. Keep
				// the document URL checks unchanged, and own this temporary object URL.
				const match =
					/^data:((?:audio|video)\/[\w.+-]+|application\/(?:pdf|octet-stream));base64,/i.exec(
						value
					);
				if (match && media.kind !== 'image' && media.kind !== 'bookmark') {
					const bytes = Uint8Array.from(atob(value.slice(match[0].length)), (c) => c.charCodeAt(0));
					url = owned = URL.createObjectURL(new Blob([bytes], { type: match[1]! }));
				} else
					url = (media.kind === 'image' ? safeImageSrc(value) : safeMediaSrc(value)) ?? undefined;
				if (!url) throw new Error('Invalid display URL');
				bar.remove();
				paint();
			} catch {
				if (signal.aborted) return;
				const button = host.ownerDocument.createElement('button');
				button.type = 'button';
				button.textContent = retryLabel;
				button.onclick = () => void load(media);
				bar.replaceWith(button);
				status = button;
			}
		};
		const activate = (event: Event) => {
			if (request && (event.target as Element)?.closest?.('img,a,audio,video')) {
				event.preventDefault();
				onOpen!(request);
			}
		};
		if (onOpen) host.addEventListener('click', activate);
		return {
			update(block) {
				current = block;
				const kind = block.type as MediaRequest['kind'];
				const data = block.data ?? {};
				const src = data[kind === 'bookmark' ? 'url' : 'src'];
				const validate =
					kind === 'image' ? safeImageSrc : kind === 'bookmark' ? safeWebUrl : safeMediaSrc;
				if (typeof src !== 'string' || !(appPath(src) || validate(src))) {
					if (request) clear();
					request = undefined;
					return render(block);
				}
				const changed = request?.src !== src || request.blockId !== block.id;
				request = { kind, src, blockId: block.id, data };
				if (!resolve) return render(block);
				if (changed) {
					url = undefined;
					paint();
					void load(request);
				} else paint();
			},
			destroy() {
				clear();
				host.removeEventListener('click', activate);
			}
		};
	}
});
