import type { Edytor } from '$lib/edytor.svelte.js';
import type { DropAt } from '$lib/session/attempt.js';
import { canPlaceNew } from '$lib/session/moves.js';
import { autoScrollExternal, dropTargetForExternal } from '$lib/dnd/external.js';
import { createDropSession, isDropTarget, type Drag, type Input } from '$lib/dnd/placement.js';
import { isKindControl } from '$lib/events/nativeInteractiveControl.js';

export type DropUploads = {
	kindOf(file: File): string | undefined;
	readonly types: readonly string[];
};

export const createFileDrag = (edytor: Edytor, uploads: DropUploads) => {
	const drop = createDropSession(edytor, {
		group: () => [],
		handle: () => null,
		targetOf: (node) => {
			const block = edytor.idToBlock.get(node.dataset.edytorId ?? '');
			return block?.node === node && isDropTarget(edytor, block) ? block : undefined;
		}
	});
	let scrolling: (() => void) | null = null;
	let dropped: DropAt | null = null;
	let begun = false;
	let kinds: readonly string[] = [];

	const draggedKinds = (items: readonly { kind: string; type: string }[]): readonly string[] => {
		const files = items.filter((item) => item.kind === 'file');
		if (!files.length || files.some((item) => !item.type)) return uploads.types;
		const out = new Set<string>();
		for (const { type } of files) {
			const kind = uploads.kindOf(new File([], 'file', { type }));
			if (kind) out.add(kind);
		}
		return [...out];
	};

	const over = (ks: readonly string[], input: Input) => {
		const host = edytor.node;
		const doc = host?.ownerDocument;
		if (!doc) return null;
		if (!begun) {
			begun = true;
			drop.begin(doc);
		}
		const at = doc.elementsFromPoint?.(input.clientX, input.clientY)[0] ?? null;
		const control = at !== null && isKindControl(host, at);
		const drag: Drag = {
			group: [],
			fits: ({ target, position }) => canPlaceNew(edytor, ks, target, position)
		};
		const node = control ? null : drop.hitAt(input);
		const placement = control
			? null
			: node
				? drop.over(drag, node, input)
				: drop.margin(drag, input);
		if (!placement) {
			drop.clear();
			return null;
		}
		drop.show(node ?? doc.body, placement);
		return placement;
	};

	const end = () => {
		scrolling?.();
		scrolling = null;
		begun = false;
		drop.end();
	};

	return {
		attach(host: HTMLElement) {
			const release = dropTargetForExternal({
				element: host,
				canDrop: ({ source }) =>
					!edytor.readonly && source.types.includes('Files') && uploads.types.length > 0,
				onDragEnter: ({ source, location }) => {
					kinds = draggedKinds(source.items);
					dropped = null;
					scrolling ??= autoScrollExternal(host, () => !edytor.readonly);
					over(kinds, location.current.input);
				},
				onDrag: ({ location }) => over(kinds, location.current.input),
				onDragLeave: end,
				onDrop: ({ source, location }) => {
					const ks = new Set(
						source.items.flatMap((i) => {
							const f = i.kind === 'file' ? i.getAsFile() : null;
							const k = f && uploads.kindOf(f);
							return k ? [k] : [];
						})
					);
					const placement = ks.size ? over([...ks], location.current.input) : null;
					end();
					dropped = placement && { block: placement.target.id, position: placement.position };
				}
			});
			return () => {
				release();
				end();
			};
		},
		take(): DropAt | null {
			const out = dropped;
			dropped = null;
			return out;
		}
	};
};

export type FileDrag = ReturnType<typeof createFileDrag>;
