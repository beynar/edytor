import type { Scrollers } from './autoScroll.js';
import {
	dndState,
	makeDropTargets,
	makeScrollers,
	onWin,
	startLifecycle,
	type DropTargetArgs
} from './core.js';

export type ExternalDragPayload = {
	types: readonly string[];
	items: readonly DataTransferItem[];
	getStringData: (mediaType: string) => string | null;
};

const targets = makeDropTargets<ExternalDragPayload>('external', 'copy');
let count = 0;
let offWin: (() => void) | null = null;
let offCap: (() => void) | null = null;

const onEnter = (event: DragEvent) => {
	if (dndState.localDrag || dndState.active || !event.dataTransfer) return;
	if (event.relatedTarget instanceof Node) return;
	const types = Array.from(event.dataTransfer.types ?? []);
	if (!types.length) return;
	const locked: ExternalDragPayload = {
		types,
		items: Array.from(event.dataTransfer.items ?? [], ({ kind, type }) => ({
			kind,
			type,
			getAsFile: () => null,
			getAsString: () => {}
		})) as unknown as DataTransferItem[],
		getStringData: () => null
	};
	startLifecycle({
		event,
		source: locked,
		isExternal: true,
		targets,
		getDropSource: (e) => {
			const dt = e.dataTransfer;
			if (!dt) return locked;
			return {
				types,
				items: Array.from(dt.items ?? []),
				getStringData: (t) => (types.includes(t) ? dt.getData(t) || null : null)
			};
		}
	});
};

export const dropTargetForExternal = (args: DropTargetArgs<ExternalDragPayload>) => {
	if (count++ === 0) {
		offCap = onWin(
			[
				['dragstart', () => (dndState.localDrag = true)],
				['dragend', () => (dndState.localDrag = false)]
			],
			true
		);
		offWin = onWin([['dragenter', onEnter]]);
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

export const containsFiles = ({ source }: { source: { types: readonly string[] } }) =>
	source.types.includes('Files');

export const getFiles = ({ source }: { source: { items: readonly DataTransferItem[] } }): File[] =>
	source.items
		.filter((i) => i.kind === 'file')
		.map((i) => i.getAsFile())
		.filter((f): f is File => f !== null);

export const externalScrollers = (ours: () => boolean): Scrollers => makeScrollers(ours);
