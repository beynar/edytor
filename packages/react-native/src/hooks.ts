/**
 * React hooks over a bridge: each returns one slice of the surface's state and
 * the commands that act on it.
 *
 * A slice keeps its identity until the surface reports a change to it, so a
 * component that reads the toolbar does not re-render when the find bar types.
 * The commands only name controller actions: no hook decides anything.
 */
import { useMemo, useRef, useSyncExternalStore } from 'react';
import { createBridgeClient, type BridgeClient, type BridgeClientOptions } from './bridgeClient.js';
import {
	INITIAL_LAYOUT,
	INITIAL_STATE,
	type DocumentDataSnapshot,
	type FindOptionsPatch,
	type SurfaceLayoutSnapshot,
	type SurfaceStateSnapshot
} from './protocol.js';

/**
 * A bridge that lives as long as the component. Pass it to `<EdytorView bridge>`
 * and to the chrome and hooks that read the same editor.
 */
export const useEdytorBridge = (options?: BridgeClientOptions): BridgeClient => {
	const ref = useRef<BridgeClient | null>(null);
	if (!ref.current) ref.current = createBridgeClient(options);
	// It is not destroyed on unmount: strict mode unmounts and remounts with the same
	// ref, and a bridge with no WebView attached holds nothing but plain objects.
	return ref.current;
};

// Remount drafts and active items for each document, including a same-key reseed.
export const useEpoch = (bridge: BridgeClient) =>
	useSyncExternalStore(
		bridge.subscribe,
		() => bridge.current?.epoch,
		() => undefined
	);

type StateHook = {
	(bridge: BridgeClient): SurfaceStateSnapshot;
	<T>(bridge: BridgeClient, selector: (state: SurfaceStateSnapshot) => T): T;
};

type LayoutHook = {
	(bridge: BridgeClient): SurfaceLayoutSnapshot;
	<T>(bridge: BridgeClient, selector: (layout: SurfaceLayoutSnapshot) => T): T;
};

/**
 * The whole state, or what `selector` picks from it. A selector returns a slice
 * or a primitive, never a new object: its result is compared by identity.
 */
export const useEdytorState: StateHook = <T>(
	bridge: BridgeClient,
	selector?: (state: SurfaceStateSnapshot) => T
): T | SurfaceStateSnapshot =>
	useSyncExternalStore(
		bridge.subscribe,
		() => (selector ? selector(bridge.getState()) : bridge.getState()),
		() => (selector ? selector(INITIAL_STATE) : INITIAL_STATE)
	);

export const useEdytorDocumentData = <T = DocumentDataSnapshot>(
	bridge: BridgeClient,
	selector?: (metadata: DocumentDataSnapshot) => T
): T =>
	useEdytorState(bridge, (state) =>
		selector ? selector(state.documentData) : (state.documentData as T)
	);

/** The page's layout: content height, scroll offset and the caret's rectangle. */
export const useEdytorLayout: LayoutHook = <T>(
	bridge: BridgeClient,
	selector?: (layout: SurfaceLayoutSnapshot) => T
): T | SurfaceLayoutSnapshot =>
	useSyncExternalStore(
		bridge.subscribeLayout,
		() => (selector ? selector(bridge.getLayout()) : bridge.getLayout()),
		() => (selector ? selector(INITIAL_LAYOUT) : INITIAL_LAYOUT)
	);

const pickToolbar = (s: SurfaceStateSnapshot) => s.toolbar;
const pickCanUndo = (s: SurfaceStateSnapshot) => s.doc.canUndo;
const pickCanRedo = (s: SurfaceStateSnapshot) => s.doc.canRedo;
const pickReadonly = (s: SurfaceStateSnapshot) => s.doc.readonly;
const pickFocused = (s: SurfaceStateSnapshot) => s.doc.focused;
const pickHasSelection = (s: SurfaceStateSnapshot) => s.selection.kind !== 'none';
const pickSelectionBlockType = (s: SurfaceStateSnapshot) => s.selection.blockType;
const pickSlash = (s: SurfaceStateSnapshot) => s.slash;
const pickTrigger = (s: SurfaceStateSnapshot) => s.trigger;
const pickBlockMenu = (s: SurfaceStateSnapshot) => s.blockMenu;
const pickTable = (s: SurfaceStateSnapshot) => s.table;
const pickFind = (s: SurfaceStateSnapshot) => s.find;
const pickLink = (s: SurfaceStateSnapshot) => s.link;

/**
 * Marks, block type and history of the selection, and the commands a toolbar runs.
 *
 * Uses primitive selectors for `doc` and `selection` so ordinary typing
 * (`doc.version` increments) causes zero React re-renders of the toolbar.
 */
export const useEdytorToolbar = (bridge: BridgeClient) => {
	const toolbar = useEdytorState(bridge, pickToolbar);
	const canUndo = useEdytorState(bridge, pickCanUndo);
	const canRedo = useEdytorState(bridge, pickCanRedo);
	const readonly = useEdytorState(bridge, pickReadonly);
	const focused = useEdytorState(bridge, pickFocused);
	const hasSelection = useEdytorState(bridge, pickHasSelection);
	const selectionBlockType = useEdytorState(bridge, pickSelectionBlockType);
	const actions = useMemo(
		() => ({
			toggleMark: (mark: string, value?: unknown) =>
				bridge.command({ name: 'toggleMark', mark, ...(value !== undefined ? { value } : {}) }),
			setBlockType: (type: string, data?: Record<string, unknown>) =>
				bridge.command({ name: 'setBlockType', type, ...(data ? { data } : {}) }),
			undo: () => bridge.command({ name: 'undo' }),
			redo: () => bridge.command({ name: 'redo' }),
			indent: () => bridge.command({ name: 'indent' }),
			outdent: () => bridge.command({ name: 'outdent' }),
			focus: () => bridge.focus(),
			blur: () => bridge.command({ name: 'blur' })
		}),
		[bridge]
	);
	return {
		...actions,
		marks: toolbar.marks,
		/** The type of the selection's first block. */
		blockType: toolbar.blockType ?? selectionBlockType,
		/** The selection is collapsed (a caret). */
		collapsed: toolbar.collapsed,
		isActive: (mark: string) => !!toolbar.marks[mark],
		canUndo,
		canRedo,
		readonly,
		focused,
		hasSelection
	};
};

/** The slash menu: its filtered items and the commands of its controller. */
export const useEdytorSlash = (bridge: BridgeClient) => {
	const slash = useEdytorState(bridge, pickSlash);
	const actions = useMemo(
		() => ({
			/** Open the searchable insert menu on the selection's block. */
			openInsert: (place?: 'before' | 'after') =>
				bridge.command({ name: 'slash.openInsert', ...(place ? { place } : {}) }),
			setQuery: (query: string) => bridge.command({ name: 'slash.setQuery', query }),
			move: (delta: number) => bridge.command({ name: 'slash.move', delta }),
			/** Run an item, by id or index; the highlighted one when omitted. */
			choose: (item?: string | number) =>
				bridge.command({
					name: 'slash.choose',
					...(typeof item === 'string' ? { id: item } : {}),
					...(typeof item === 'number' ? { index: item } : {})
				}),
			close: () => bridge.command({ name: 'slash.close' })
		}),
		[bridge]
	);
	return { ...slash, ...actions };
};

/** The open trigger menu (`@`, `[[`): its items, loading flag and commands. */
export const useEdytorTrigger = (bridge: BridgeClient) => {
	const trigger = useEdytorState(bridge, pickTrigger);
	const actions = useMemo(
		() => ({
			move: (delta: number) => bridge.command({ name: 'trigger.move', delta }),
			choose: (index?: number) =>
				bridge.command({ name: 'trigger.choose', ...(index !== undefined ? { index } : {}) }),
			close: () => bridge.command({ name: 'trigger.close' })
		}),
		[bridge]
	);
	return { ...trigger, ...actions };
};

/** The block menu of the selection's block: its items, submenus and commands. */
export const useEdytorBlockMenu = (bridge: BridgeClient) => {
	const menu = useEdytorState(bridge, pickBlockMenu);
	const actions = useMemo(
		() => ({
			openMenu: (blockId?: string) =>
				bridge.command({ name: 'blockMenu.open', ...(blockId ? { blockId } : {}) }),
			openSubmenu: (id: string) => bridge.command({ name: 'blockMenu.openSubmenu', id }),
			closeSubmenu: () => bridge.command({ name: 'blockMenu.closeSubmenu' }),
			activate: (id: string) => bridge.command({ name: 'blockMenu.activate', id }),
			close: () => bridge.command({ name: 'blockMenu.close' })
		}),
		[bridge]
	);
	return { ...menu, ...actions };
};

/** The table around the selection, and its row, column and cell commands. */
export const useEdytorTable = (bridge: BridgeClient) => {
	const table = useEdytorState(bridge, pickTable);
	const actions = useMemo(
		() => ({
			insert: (rows?: number, cols?: number) =>
				bridge.command({
					name: 'table.insert',
					...(rows !== undefined ? { rows } : {}),
					...(cols !== undefined ? { cols } : {})
				}),
			addRow: (where: 'above' | 'below' = 'below') =>
				bridge.command({ name: 'table.addRow', where }),
			addColumn: (where: 'left' | 'right' = 'right') =>
				bridge.command({ name: 'table.addColumn', where }),
			deleteRow: () => bridge.command({ name: 'table.deleteRow' }),
			deleteColumn: () => bridge.command({ name: 'table.deleteColumn' }),
			moveRow: (delta: -1 | 1) => bridge.command({ name: 'table.moveRow', delta }),
			moveColumn: (delta: -1 | 1) => bridge.command({ name: 'table.moveColumn', delta }),
			merge: () => bridge.command({ name: 'table.merge' }),
			split: () => bridge.command({ name: 'table.split' })
		}),
		[bridge]
	);
	return { ...table, ...actions };
};

/** Find and replace: the query, the match count and the controller's commands. */
export const useEdytorFind = (bridge: BridgeClient) => {
	const find = useEdytorState(bridge, pickFind);
	const actions = useMemo(
		() => ({
			open: () => bridge.command({ name: 'find.open' }),
			close: () => bridge.command({ name: 'find.close' }),
			setQuery: (query: string, options?: FindOptionsPatch) =>
				bridge.command({ name: 'find.setQuery', query, ...(options ? { options } : {}) }),
			next: () => bridge.command({ name: 'find.next' }),
			prev: () => bridge.command({ name: 'find.prev' }),
			replace: (replacement: string) => bridge.command({ name: 'find.replace', replacement }),
			replaceAll: (replacement: string) =>
				bridge.request<number>({ name: 'find.replaceAll', replacement })
		}),
		[bridge]
	);
	return { ...find, ...actions };
};

/** The link at the selection, and the commands that set or remove it. */
export const useEdytorLink = (bridge: BridgeClient) => {
	const link = useEdytorState(bridge, pickLink);
	const actions = useMemo(
		() => ({
			setLink: (href: string) => bridge.command({ name: 'link.set', href }),
			removeLink: () => bridge.command({ name: 'link.remove' })
		}),
		[bridge]
	);
	return { ...link, ...actions };
};
