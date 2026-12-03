import type { DataPatch } from '../crdt/data.js';
import type { DataTarget } from '../crdt/doc/types.js';
import { propsProxy } from '../crdt/props.js';
import type { Edytor } from '../edytor.svelte.js';

type Pending = { target: DataTarget; patches: DataPatch[] };
type Preview = { version: number; count: number; data: Record<string, unknown> | null };
const keyOf = (target: DataTarget) => JSON.stringify(target);

export const createDataWrites = (edytor: Edytor) => {
	const pending = new Map<string, Pending>();
	let scheduled = false;

	const flush = () => {
		if (!pending.size) return;
		const all = [...pending.values()];
		pending.clear();
		if (all.length === 1) return void edytor.patchData(all[0]!.target, all[0]!.patches);
		edytor.dispatcher.run('patchData', () =>
			edytor.transact(() => all.forEach(({ target, patches }) => edytor.patchData(target, patches)))
		);
	};
	const write = (target: DataTarget, patches: DataPatch[]) => {
		if (!edytor.dispatcher.permits()) return void edytor.patchData(target, patches);
		const key = keyOf(target);
		const q = pending.get(key);
		if (q) q.patches.push(...patches);
		else pending.set(key, { target, patches: [...patches] });
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			if (!edytor.destroyed) flush();
		});
	};

	return {
		proxy<T extends object>(target: DataTarget, read: () => Record<string, unknown>): T {
			let preview: Preview | undefined;
			const get = () => pending.get(keyOf(target));
			return propsProxy<T>(
				() => {
					const base = read();
					const q = get();
					if (!q) return base;
					const { version } = edytor.facade;
					const count = q.patches.length;
					if (preview?.version !== version || preview.count !== count)
						preview = {
							version,
							count,
							data: edytor.facade.dataPreview(target, q.patches)?.data ?? null
						};
					return preview.data ?? base;
				},
				(patches) => write(target, patches),
				(path) => {
					const q = get();
					return q
						? (edytor.facade.dataPreview(target, q.patches)?.ids(path) ?? [])
						: edytor.facade.dataItemIds(target, path);
				}
			);
		},
		write,
		flush
	};
};
export type DataWrites = ReturnType<typeof createDataWrites>;
