import {
	autoScrollFor,
	dndState,
	isOutsideWindow,
	makeDropTargets,
	onWin,
	startLifecycle,
	type DropTargetArgs
} from './core.js';

export type ExternalDragPayload = {
	types: readonly string[];
	items: readonly DataTransferItem[];
};

const targets = makeDropTargets<ExternalDragPayload>('copy');
let count = 0;
let offWin: (() => void) | null = null;
let offCap: (() => void) | null = null;

const onEnter = (event: DragEvent) => {
	if (dndState.localDrag || dndState.active || !event.dataTransfer) return;
	if (!isOutsideWindow(event.relatedTarget)) return;
	const types = Array.from(event.dataTransfer.types ?? []);
	if (!types.length) return;
	const locked: ExternalDragPayload = {
		types,
		items: Array.from(event.dataTransfer.items ?? [], ({ kind, type }) => ({
			kind,
			type,
			getAsFile: () => null,
			getAsString: () => {}
		})) as unknown as DataTransferItem[]
	};
	startLifecycle({
		event,
		source: locked,
		isExternal: true,
		targets,
		getDropSource: (e) =>
			e.dataTransfer ? { types, items: Array.from(e.dataTransfer.items ?? []) } : locked
	});
};

export const dropTargetForExternal = (args: DropTargetArgs<ExternalDragPayload>) => {
	if (count++ === 0) {
		offCap = onWin(
			[
				['dragend', () => (dndState.localDrag = false)],
				['drop', () => (dndState.localDrag = false)],
				['pointerdown', () => (dndState.localDrag = false)]
			],
			true
		);
		offWin = onWin([
			[
				'dragstart',
				(e: DragEvent) => {
					if (!e.defaultPrevented) dndState.localDrag = true;
				}
			],
			['dragenter', onEnter]
		]);
	}
	const off = targets.register(args);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		off();
		if (--count === 0) {
			offCap?.();
			offWin?.();
			offCap = offWin = null;
		}
	};
};

export const autoScrollExternal = autoScrollFor;
