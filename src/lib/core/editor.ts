import { createLocalBackend, nextId } from './local.js';
import { caret, repairSelection, sameSelection } from './selection.js';
import type {
	Anchor,
	AtomDef,
	AtomSpec,
	BlockDef,
	BlockRole,
	BlockSpec,
	ChangeReport,
	DocBackend,
	Editor,
	JsonDoc,
	KeyHandler,
	MarkDef,
	Marks,
	Op,
	Plugin,
	Selection,
	Tx
} from './types.js';

export type EditorOptions = {
	backend?: DocBackend;
	initial?: JsonDoc;
	plugins?: readonly Plugin[];
	blocks?: Record<string, BlockDef>;
	marks?: Record<string, MarkDef>;
	atoms?: Record<string, AtomDef>;
	keymap?: Record<string, KeyHandler>;
	defaultBlockType?: string;
	placeholder?: string;
	readonly?: boolean;
};

/** Normalize a key chord string such as `Mod+Shift+B` into canonical `mod+shift+b`. */
export const normalizeChord = (chord: string): string => {
	const parts = chord
		.toLowerCase()
		.split('+')
		.map((p) => p.trim())
		.filter(Boolean);
	const key = parts.pop() ?? '';
	const mods = ['mod', 'ctrl', 'alt', 'shift'].filter((m) => parts.includes(m));
	return [...mods, key].join('+');
};

export const eventChord = (e: KeyboardEvent): string => {
	const isMac =
		typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');
	const mod = isMac ? e.metaKey : e.ctrlKey;
	const mods: string[] = [];
	if (mod) mods.push('mod');
	if (isMac ? e.ctrlKey : e.metaKey) mods.push('ctrl');
	if (e.altKey) mods.push('alt');
	if (e.shiftKey) mods.push('shift');
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase();
	return [...mods, k].join('+');
};

export const createEditor = (options: EditorOptions = {}): Editor => {
	const backend = options.backend ?? createLocalBackend({ initial: options.initial });
	const ownsBackend = !options.backend;
	if (options.backend && options.initial && backend.children(null).length === 0) {
		backend.seed(options.initial);
	}
	const blocks = new Map<string, BlockDef>([['paragraph', { tag: 'p' }]]);
	const marks = new Map<string, MarkDef>();
	const atoms = new Map<string, AtomDef>();
	const keymap = new Map<string, KeyHandler[]>();
	const beforeCommitHooks: ((tx: Tx) => boolean | void)[] = [];
	const destroyHooks: (() => void)[] = [];
	const changeListeners = new Set<(c: ChangeReport) => void>();
	const selListeners = new Set<(s: Selection) => void>();
	const anyListeners = new Set<() => void>();
	const invalidateListeners = new Set<(ids: readonly string[] | null) => void>();

	const defaultBlockType = options.defaultBlockType ?? 'paragraph';
	let selection: Selection = null;
	let readonly = options.readonly ?? false;
	let version = 0;

	const notifyAny = () => {
		version++;
		for (const fn of anyListeners) fn();
	};

	const setSelection = (next: Selection, emit = true) => {
		const repaired = repairSelection(backend, next);
		if (sameSelection(selection, repaired)) return;
		selection = repaired;
		if (emit) {
			for (const fn of selListeners) fn(selection);
			notifyAny();
		}
	};

	const registerKeymap = (map?: Record<string, KeyHandler>) => {
		if (!map) return;
		for (const [chord, fn] of Object.entries(map)) {
			const k = normalizeChord(chord);
			const list = keymap.get(k) ?? [];
			list.push(fn);
			keymap.set(k, list);
		}
	};

	// Save & restore selection across remote CRDT updates using anchors only at the boundary
	let savedRemote: { a: Anchor | null; f: Anchor | null } | null = null;
	const offBeforeRemote = backend.onBeforeRemote?.(() => {
		if (selection?.kind === 'range') {
			savedRemote = {
				a: backend.anchorAt(selection.anchor),
				f: backend.anchorAt(selection.focus)
			};
		} else {
			savedRemote = null;
		}
	});

	let pendingTxSelection: Selection | undefined = undefined;

	const offBackend = backend.onChange((change) => {
		let nextSel: Selection;
		if (pendingTxSelection !== undefined) {
			nextSel = repairSelection(backend, pendingTxSelection);
			pendingTxSelection = undefined;
		} else if (!change.local && savedRemote) {
			const a = savedRemote.a ? backend.resolveAnchor(savedRemote.a) : null;
			const f = savedRemote.f ? backend.resolveAnchor(savedRemote.f) : null;
			savedRemote = null;
			nextSel =
				a && f ? { kind: 'range', anchor: a, focus: f } : repairSelection(backend, selection);
		} else {
			nextSel = repairSelection(backend, selection);
		}
		const selChanged = !sameSelection(nextSel, selection);
		if (selChanged) selection = nextSel;
		for (const fn of changeListeners) fn(change);
		if (selChanged) for (const fn of selListeners) fn(selection);
		notifyAny();
	});

	const transact = <R = void>(fn: (tx: Tx) => R, origin: unknown = 'local'): R | undefined => {
		if (readonly) return undefined;
		const ops: Op[] = [];
		const tx: Tx = {
			doc: backend,
			ops,
			selection: undefined,
			origin,
			push: (op) => ops.push(op),
			splice: (block, offset, del, ins?: string | AtomSpec, m?: Marks) =>
				ops.push({ op: 'splice', block, offset, del, ins, marks: m }),
			format: (block, offset, len, m) => ops.push({ op: 'format', block, offset, len, marks: m }),
			insert: (parent, index, specs: readonly BlockSpec[]) => {
				const withIds = specs.map((s) => (s.id ? s : { ...s, id: nextId('b') }));
				ops.push({ op: 'insert', parent, index, blocks: withIds });
				return withIds.map((s) => s.id!);
			},
			remove: (ids, promote) => ops.push({ op: 'remove', ids, promote }),
			move: (ids, parent, index) => ops.push({ op: 'move', ids, parent, index }),
			patch: (target, change) => ops.push({ op: 'patch', target, ...change }),
			split: (block, offset, type, newId = nextId('b')) => {
				ops.push({ op: 'split', block, offset, newId, type });
				return newId;
			},
			merge: (from, into) => ops.push({ op: 'merge', from, into }),
			select: (sel) => {
				tx.selection = sel;
			}
		};

		// Materialize virtual empty paragraph on first write if document is empty
		if (backend.order().length === 0) {
			const first = nextId('b');
			backend.commit(
				[{ op: 'insert', parent: null, index: 0, blocks: [{ id: first, type: defaultBlockType }] }],
				'materialize'
			);
			selection = caret(first, 0);
		}

		const res = fn(tx);
		for (const hook of beforeCommitHooks) {
			if (hook(tx) === false) return undefined;
		}
		if (ops.length) {
			pendingTxSelection = tx.selection;
			let committed: ChangeReport | null;
			try {
				committed = backend.commit(ops, tx.origin ?? origin);
			} finally {
				pendingTxSelection = undefined;
			}
			if (!committed && tx.selection !== undefined) setSelection(tx.selection);
		} else if (tx.selection !== undefined) {
			setSelection(tx.selection);
		}
		return res;
	};

	const roleOf = (type: string): BlockRole | undefined => blocks.get(type)?.role;

	const isStructuralChild = (type: string): boolean => {
		for (const def of blocks.values()) {
			if (def.role?.container && def.defaultChild === type && type !== defaultBlockType) {
				return true;
			}
		}
		return false;
	};

	const holdsLayout = (id: string): boolean => {
		const b = backend.block(id);
		if (!b) return false;
		if (roleOf(b.type)?.layout) return true;
		for (const kid of backend.children(id)) {
			if (holdsLayout(kid)) return true;
		}
		return false;
	};

	const insideIsland = (id: string): boolean => {
		let cur = backend.parentOf(id);
		while (cur !== null) {
			const b = backend.block(cur);
			if (b && roleOf(b.type)?.island) return true;
			cur = backend.parentOf(cur);
		}
		return false;
	};

	const insideLayoutItem = (id: string): boolean => {
		let cur: string | null = id;
		while (cur !== null) {
			const p = backend.parentOf(cur);
			if (p !== null) {
				const pb = backend.block(p);
				if (pb && roleOf(pb.type)?.layout) return true;
			}
			cur = p;
		}
		return false;
	};

	const fitsIn = (parentId: string | null, childType: string): boolean => {
		if (parentId === null) return !isStructuralChild(childType);
		const p = backend.block(parentId);
		if (!p) return false;
		const pDef = blocks.get(p.type);
		const pRole = pDef?.role;
		if (pRole?.void || pRole?.island) return false;
		if (pRole?.container) {
			const expected = pDef?.defaultChild;
			if (expected && expected !== defaultBlockType) return childType === expected;
			return !isStructuralChild(childType);
		}
		return !isStructuralChild(childType);
	};

	const canPlace = (ids: readonly string[], parent?: string | null): boolean => {
		if (!ids.length) return false;
		const seen = new Set<string>();
		for (const id of ids) {
			if (seen.has(id)) return false;
			seen.add(id);
			const b = backend.block(id);
			if (!b || insideIsland(id)) return false;
			// Structural children (tableCell, tableRow, column) cannot leave their owning container.
			const curParent = backend.parentOf(id);
			if (isStructuralChild(b.type)) {
				const curP = curParent ? backend.block(curParent) : undefined;
				const curPRole = curP ? roleOf(curP.type) : undefined;
				// tableCell (child of tableRow) is never independently movable.
				if (curPRole?.container && !curPRole.table && !curPRole.layout) return false;
				// tableRow / column may only reorder within their own table / columns parent.
				if (parent !== undefined && parent !== curParent) return false;
			}
		}
		if (parent === undefined || parent === null) {
			return parent === undefined ? true : ids.every((id) => fitsIn(null, backend.block(id)!.type));
		}
		if (!backend.block(parent)) return false;
		// No cycles and never place inside an island (or any descendant of an island).
		let anc: string | null = parent;
		while (anc !== null) {
			if (seen.has(anc)) return false;
			const ab = backend.block(anc);
			if (ab && roleOf(ab.type)?.island) return false;
			anc = backend.parentOf(anc);
		}
		// Never nest a columns layout inside a column (layout item).
		if (insideLayoutItem(parent) && ids.some(holdsLayout)) return false;
		return ids.every((id) => fitsIn(parent, backend.block(id)!.type));
	};

	const editor: Editor = {
		doc: backend,
		backend,
		blocks,
		marks,
		atoms,
		keymap,
		defaultBlockType,
		placeholder: options.placeholder ?? '',
		get readonly() {
			return readonly;
		},
		set readonly(v: boolean) {
			readonly = v;
			notifyAny();
		},
		get selection() {
			return selection;
		},
		get version() {
			return version;
		},
		setSelection,
		transact,
		undo: () => {
			if (readonly) return false;
			return backend.undo() !== null;
		},
		redo: () => {
			if (readonly) return false;
			return backend.redo() !== null;
		},
		onChange: (fn) => {
			changeListeners.add(fn);
			return () => changeListeners.delete(fn);
		},
		onSelection: (fn) => {
			selListeners.add(fn);
			return () => selListeners.delete(fn);
		},
		subscribe: (fn) => {
			anyListeners.add(fn);
			return () => anyListeners.delete(fn);
		},
		invalidate: (ids) => {
			const payload = ids ? [...ids] : null;
			for (const fn of invalidateListeners) fn(payload);
		},
		onInvalidate: (fn) => {
			invalidateListeners.add(fn);
			return () => invalidateListeners.delete(fn);
		},
		roleOf,
		canPlace,
		destroy: () => {
			for (const fn of destroyHooks) fn();
			offBeforeRemote?.();
			offBackend();
			if (ownsBackend) backend.destroy();
			changeListeners.clear();
			selListeners.clear();
			anyListeners.clear();
			invalidateListeners.clear();
		}
	};

	// User-provided definitions take precedence
	if (options.blocks) for (const [k, v] of Object.entries(options.blocks)) blocks.set(k, v);
	if (options.marks) for (const [k, v] of Object.entries(options.marks)) marks.set(k, v);
	if (options.atoms) for (const [k, v] of Object.entries(options.atoms)) atoms.set(k, v);
	registerKeymap(options.keymap);

	// Initialize plugins
	if (options.plugins) {
		for (const plugin of options.plugins) {
			const res = plugin(editor);
			if (!res) continue;
			if (res.blocks)
				for (const [k, v] of Object.entries(res.blocks)) if (!blocks.has(k)) blocks.set(k, v);
			if (res.marks)
				for (const [k, v] of Object.entries(res.marks)) if (!marks.has(k)) marks.set(k, v);
			if (res.atoms)
				for (const [k, v] of Object.entries(res.atoms)) if (!atoms.has(k)) atoms.set(k, v);
			registerKeymap(res.keymap);
			if (res.onBeforeCommit) beforeCommitHooks.push(res.onBeforeCommit);
			if (res.onChange) changeListeners.add(res.onChange);
			if (res.onDestroy) destroyHooks.push(res.onDestroy);
		}
	}

	return editor;
};
