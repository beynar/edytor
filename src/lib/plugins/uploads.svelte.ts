import { SvelteMap } from 'svelte/reactivity';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { PluginDefinitions, PluginOperations } from '$lib/plugins.js';
import { pasteFlow } from '$lib/clipboard/insertClipboardFragment.js';
import { jsonBlockToSpec } from '$lib/utils/json.js';
import { id as mint } from '$lib/utils.js';
import { placeNew } from '$lib/session/moves.js';
import type { DropAt } from '$lib/session/attempt.js';
import { claimUploads, viewUploads, type ViewUploads } from '$lib/session/uploads.js';
import { createFileDrag, type FileDrag } from './fileDrop.js';

export type UploadReport = { progress(fraction: number): void };
export type Uploader = (file: File, report: UploadReport) => Promise<string>;

export type FileUpload =
	| {
			readonly status: 'uploading';
			readonly preview: string | null;
			readonly name: string;
			readonly size: number;
			readonly progress: number | null;
	  }
	| { readonly status: 'failed' }
	| { readonly status: 'landed'; readonly data: Record<string, unknown> };

export type KindUpload = {
	send: Uploader;
	accepts: (file: File) => boolean;
	fallback?: boolean;
	data: (file: File, answer: string) => Record<string, unknown> | null;
	filled: (data: Record<string, unknown>) => boolean;
};

type UploadKind = KindUpload & { type: string };

const revoke = (u: FileUpload | undefined) => {
	if (u?.status === 'uploading' && u.preview) URL.revokeObjectURL(u.preview);
};

const showsText = (html: string | undefined) =>
	!!html &&
	typeof DOMParser !== 'undefined' &&
	!!new DOMParser().parseFromString(html, 'text/html').body.textContent?.trim();

const createFileUploads = (edytor: Edytor) => {
	const uploads = new SvelteMap<string, FileUpload>();
	const kinds = (): UploadKind[] =>
		[...edytor.blocks].flatMap(([type, { upload }]) => (upload ? [{ type, ...upload }] : []));
	const kindOf = (file: File): UploadKind | undefined => {
		const ks = kinds();
		return (
			ks.find((k) => !k.fallback && k.accepts(file)) ??
			ks.find((k) => k.fallback && k.accepts(file))
		);
	};

	const run = (id: string, kind: KindUpload, file: File) => {
		const preview = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
		uploads.set(id, {
			status: 'uploading',
			preview,
			name: file.name,
			size: file.size,
			progress: null
		});
		return kind.send(file, {
			progress: (fraction) => {
				const u = uploads.get(id);
				if (u?.status === 'uploading' && Number.isFinite(fraction))
					uploads.set(id, { ...u, progress: Math.min(1, Math.max(0, fraction)) });
			}
		});
	};

	const settle = (id: string) => {
		const u = uploads.get(id);
		if (u?.status !== 'uploading') return;
		revoke(u);
		uploads.delete(id);
	};

	const write = (id: string, data: Record<string, unknown>) => {
		edytor.dispatcher.outside(() =>
			edytor.patchData(
				id,
				Object.entries(data).map(([k, v]) => ({ path: [k], value: v }))
			)
		);
		if (edytor.dispatcher.last?.status === 'applied') uploads.delete(id);
		else uploads.set(id, { status: 'landed', data });
	};

	const send = async (id: string, kind: UploadKind, file: File) => {
		let data: Record<string, unknown> | null;
		try {
			data = kind.data(file, await run(id, kind, file));
		} catch {
			data = null;
		}
		if (edytor.destroyed) return;
		const block = edytor.idToBlock.get(id);
		const u = uploads.get(id);
		if (block?.isInTree && kind.filled(block.data)) uploads.delete(id);
		else if (!data) uploads.set(id, { status: 'failed' });
		else if (!block?.isInTree) uploads.set(id, { status: 'landed', data });
		else write(id, data);
		revoke(u);
	};

	const insert = (files: readonly File[], at?: DropAt) => {
		const placed = files.flatMap((file) => {
			const kind = kindOf(file);
			return kind ? [{ file, kind, id: mint('b') }] : [];
		});
		if (!placed.length) return;
		const lines = placed.map(({ kind, id }) =>
			jsonBlockToSpec({ id, type: kind.type, data: {}, content: [] })
		);
		const target = at && edytor.idToBlock.get(at.block);
		if (at && target)
			edytor.dispatcher.run('insertFromDrop', () =>
				placeNew(
					edytor,
					placed.map(({ kind, id }) => ({ id, type: kind.type })),
					target,
					at.position
				)
			);
		else edytor.dispatcher.run('insertFromPaste', () => pasteFlow(edytor, { lines }));
		for (const { file, kind, id } of placed)
			if (edytor.facade.isVisibleBlock(id) && edytor.facade.blockTypeOf(id) === kind.type)
				void send(id, kind, file);
	};

	const drop: FileDrag = createFileDrag(edytor, {
		kindOf: (f) => kindOf(f)?.type,
		get types() {
			return kinds().map((k) => k.type);
		}
	});

	return {
		drop,
		kindOf: (f: File) => kindOf(f)?.type,
		of: (id: string) => uploads.get(id),
		paste: (({ e, prevent, at }) => {
			if (edytor.readonly) return;
			const files = Array.from(e.clipboardData?.files ?? []).filter((f) => kindOf(f));
			if (files.length && !showsText(e.clipboardData?.getData('text/html')))
				prevent(() => insert(files, at));
		}) as NonNullable<PluginOperations['onPaste']>,
		insert,
		pick: async (id: string, file: File, land: (answer: string) => void): Promise<boolean> => {
			const kind = edytor.idToBlock.get(id)?.definition.upload;
			if (!kind) return false;
			try {
				land(await run(id, kind, file));
				return true;
			} catch {
				return false;
			} finally {
				settle(id);
			}
		},
		clear: (id: string) => {
			if (uploads.get(id)?.status !== 'uploading') uploads.delete(id);
		},
		fill: (id: string) => {
			const u = uploads.get(id);
			if (u?.status !== 'landed') return;
			const b = edytor.idToBlock.get(id);
			if (!b?.isInTree || edytor.destroyed) return;
			const kind = b.definition.upload;
			if (!kind || kind.filled(b.data)) return void uploads.delete(id);
			write(id, u.data);
		},
		destroy: () => {
			uploads.forEach(revoke);
			uploads.clear();
		}
	} satisfies ViewUploads & Record<string, unknown>;
};

export type FileUploads = ReturnType<typeof createFileUploads>;

export const fileUploads = (edytor: Edytor | undefined): FileUploads | undefined =>
	viewUploads(edytor) as FileUploads | undefined;

export const uploadHooks = (
	edytor: Edytor | undefined,
	upload: Uploader | undefined
): PluginOperations & PluginDefinitions => {
	if (!edytor || !upload || viewUploads(edytor)) return {};
	const uploads = createFileUploads(edytor);
	claimUploads(edytor, uploads);
	return {
		onPaste: uploads.paste,
		onEdytorAttached: ({ node }) => {
			const detach = uploads.drop.attach(node);
			return () => {
				detach();
				uploads.destroy();
			};
		}
	};
};
