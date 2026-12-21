import type { BridgeClient, InsertionHandle } from './bridgeClient.js';

export type MediaKind = 'image' | 'video' | 'audio' | 'file';
export type PickedMedia = {
	/** Canonical source. An authenticated path can be displayed via mediaResolver. */
	readonly src: string;
	readonly type?: MediaKind;
	readonly alt?: string;
	readonly caption?: string;
	readonly width?: number;
	readonly name?: string;
	readonly size?: number;
};
export type MediaPicker = (
	kind: MediaKind,
	handle: InsertionHandle
) => PickedMedia | null | undefined | Promise<PickedMedia | null | undefined>;

/** Capture the target before opening a native modal. Never follow the live selection on return. */
export async function pickMedia(
	bridge: BridgeClient,
	kind: MediaKind,
	picker: MediaPicker,
	itemId?: string,
	signal?: AbortSignal
): Promise<boolean> {
	const owner = bridge.session;
	if (!owner) return false;
	const handle = await bridge.beginInsertion(itemId, signal);
	try {
		const picked = await picker(kind, handle);
		if (!picked?.src || handle.signal.aborted) return false;
		const { type = kind, ...data } = picked;
		return (await handle.insert({ type, data })).committed;
	} finally {
		handle.cancel();
		if (
			!signal?.aborted &&
			!owner.signal.aborted &&
			bridge.session?.epoch === owner.epoch &&
			!bridge.getState().doc.readonly
		)
			bridge.focus();
	}
}
