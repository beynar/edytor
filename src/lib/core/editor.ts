import { beforeTransactHooks, createLocalBackend, historyHooks, nextId } from './local.js';
import { caret, rangeSelection, repairSelection, sameSelection } from './selection.js';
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

export const isMacPlatform = (): boolean =>
	typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');

export const isMac = isMacPlatform();

export const eventChord = (e: KeyboardEvent): string => {
	if (e.isComposing || e.keyCode === 229 || e.key === 'Process' || e.key === 'Dead') return '';
	if (e.getModifierState?.('AltGraph') && e.key.length === 1) return '';
	const mac = isMacPlatform();
	const mods: string[] = [];
	if (e.metaKey || (!mac && e.ctrlKey)) mods.push('mod');
	if (mac && e.ctrlKey) mods.push('ctrl');
	if (e.altKey) mods.push('alt');
	const isBackTab = e.key === 'BackTab' || e.key === 'ISO_Left_Tab';
	if (e.shiftKey || isBackTab) mods.push('shift');
	let key = isBackTab ? 'tab' : e.key.toLowerCase();
	if (mac && e.altKey && e.code?.length === 6 && e.code.startsWith('Digit')) {
		key = e.code[5]!;
	} else if (
		(e.metaKey || (e.ctrlKey && !e.altKey)) &&
		e.code?.length === 4 &&
		e.code.startsWith('Key') &&
		!/^[a-z]$/.test(key)
	) {
		key = e.code[3]!.toLowerCase();
	}
	return [...mods, key].join('+');
};

export const createEditor = (options: EditorOptions = {}): Editor => {
	const backend = options.backend ?? createLocalBackend({ initial: options.initial });
	const ownsBackend = !options.backend;
	const historyHook: {
		before?: Selection;
		last?: { before?: Selection; after?: Selection };
		restored?: Selection;
	} = {};
	historyHooks.set(backend, historyHook);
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

	// Save & restore selection across remote CRDT updates (and foreign tx without explicit selection)
	let savedRemote: { a: Anchor | null; f: Anchor | null } | null = null;
	const saveAnchors = () => {
		if (selection?.kind === 'range') {
			savedRemote = {
				a: backend.anchorAt(selection.anchor),
				f: backend.anchorAt(selection.focus)
			};
		} else {
			savedRemote = null;
		}
	};
	const offBeforeRemote = backend.onBeforeRemote?.(() => {
		for (const fn of beforeTransactHooks.get(editor) ?? []) fn();
		saveAnchors();
	});

	let pendingTxSelection: Selection | undefined = undefined;

	const offBackend = backend.onChange((change) => {
		let nextSel: Selection;
		if (pendingTxSelection !== undefined) {
			nextSel = repairSelection(backend, pendingTxSelection);
			pendingTxSelection = undefined;
			savedRemote = null;
		} else if (savedRemote) {
			const a = savedRemote.a ? backend.resolveAnchor(savedRemote.a) : null;
			const f = savedRemote.f ? backend.resolveAnchor(savedRemote.f) : null;
			savedRemote = null;
			const keepMarks =
				selection?.kind === 'range' &&
				selection.marks !== undefined &&
				a &&
				f &&
				a.block === f.block &&
				a.offset === f.offset
					? selection.marks
					: undefined;
			nextSel = a && f ? rangeSelection(a, f, keepMarks) : repairSelection(backend, selection);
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

		const res = fn(tx);
		for (const hook of beforeCommitHooks) {
			if (hook(tx) === false) return undefined;
		}
		if (ops.length) {
			if (tx.selection === undefined) {
				for (const fn of beforeTransactHooks.get(editor) ?? []) fn();
				saveAnchors();
			}
			const prevPending = pendingTxSelection;
			pendingTxSelection = tx.selection;
			historyHook.before = selection;
			historyHook.last = undefined;
			let committed: ChangeReport | null;
			try {
				committed = backend.commit(ops, tx.origin ?? origin);
			} finally {
				pendingTxSelection = prevPending;
				savedRemote = null;
			}
			if (!committed && tx.selection !== undefined) setSelection(tx.selection);
			if (historyHook.last) historyHook.last.after = selection;
		} else if (tx.selection !== undefined) {
			setSelection(tx.selection);
		}
		return res;
	};

	const roleOf = (type: string): BlockRole | undefined => blocks.get(type)?.role;
	const roleAt = (id: string | null) => (id ? roleOf(backend.block(id)?.type ?? '') : undefined);

	const isStructuralChild = (type: string): boolean =>
		type !== defaultBlockType &&
		[...blocks.values()].some((d) => d.role?.container && d.defaultChild === type);

	const holdsLayout = (id: string): boolean =>
		!!backend.block(id) && (!!roleAt(id)?.layout || backend.children(id).some(holdsLayout));

	const someAncestor = (
		start: string | null,
		pred: (id: string, parent: string | null) => boolean
	): boolean => {
		for (let cur = start; cur !== null; cur = backend.parentOf(cur)) {
			if (pred(cur, backend.parentOf(cur))) return true;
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
		if (pRole?.container && pDef?.defaultChild && pDef.defaultChild !== defaultBlockType) {
			return childType === pDef.defaultChild;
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
			const curParent = backend.parentOf(id);
			if (!b || someAncestor(curParent, (c) => !!roleAt(c)?.island)) return false;
			if (isStructuralChild(b.type)) {
				const pr = roleAt(curParent);
				if (
					(pr?.container && !pr.table && !pr.layout) ||
					(parent !== undefined && parent !== curParent)
				)
					return false;
			}
		}
		if (parent === undefined) return true;
		if (parent === null) return ids.every((id) => fitsIn(null, backend.block(id)!.type));
		if (
			!backend.block(parent) ||
			someAncestor(parent, (c) => seen.has(c) || !!roleAt(c)?.island) ||
			(someAncestor(parent, (_c, p) => !!roleAt(p)?.layout) && ids.some(holdsLayout))
		) {
			return false;
		}
		return ids.every((id) => fitsIn(parent, backend.block(id)!.type));
	};

	const addListener =
		<T>(set: Set<T>) =>
		(fn: T) => {
			set.add(fn);
			return () => set.delete(fn);
		};
	const setDefs = <T>(map: Map<string, T>, src?: Record<string, T>, keep = false) => {
		if (!src) return;
		for (const [k, v] of Object.entries(src)) if (!keep || !map.has(k)) map.set(k, v);
	};

	const runHistory = (fn: () => ChangeReport | null): boolean => {
		if (readonly) return false;
		const id = selection?.kind === 'range' ? selection.anchor.block : null;
		const before = id ? backend.textOf(id) : null;
		historyHook.restored = undefined;
		const rep = fn();
		if (!rep) return false;
		const restored = historyHook.restored;
		historyHook.restored = undefined;
		if (restored !== undefined) {
			setSelection(restored);
			return true;
		}
		if (id && before !== null && rep.dirty.size === 1 && rep.dirty.has(id) && backend.block(id)) {
			const after = backend.textOf(id);
			if (after !== before) {
				let s = 0;
				while (s < before.length && s < after.length && before.charCodeAt(s) === after.charCodeAt(s))
					s++;
				let e = 0;
				while (
					e < before.length - s &&
					e < after.length - s &&
					before.charCodeAt(before.length - 1 - e) === after.charCodeAt(after.length - 1 - e)
				)
					e++;
				setSelection(caret(id, after.length - e));
			}
		}
		return true;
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
		undo: () => runHistory(() => backend.undo()),
		redo: () => runHistory(() => backend.redo()),
		onChange: addListener(changeListeners),
		onSelection: addListener(selListeners),
		subscribe: addListener(anyListeners),
		invalidate: (ids) => {
			const payload = ids ? [...ids] : null;
			for (const fn of invalidateListeners) fn(payload);
		},
		onInvalidate: addListener(invalidateListeners),
		roleOf,
		canPlace,
		destroy: () => {
			for (const fn of destroyHooks) fn();
			offBeforeRemote?.();
			offBackend();
			if (ownsBackend) backend.destroy();
			for (const s of [changeListeners, selListeners, anyListeners, invalidateListeners]) s.clear();
		}
	};

	const applyDefs = (
		src: {
			blocks?: Record<string, BlockDef>;
			marks?: Record<string, MarkDef>;
			atoms?: Record<string, AtomDef>;
			keymap?: Record<string, KeyHandler>;
		},
		keep = false
	) => {
		setDefs(blocks, src.blocks, keep);
		setDefs(marks, src.marks, keep);
		setDefs(atoms, src.atoms, keep);
		registerKeymap(src.keymap);
	};
	applyDefs(options);
	for (const plugin of options.plugins ?? []) {
		const res = plugin(editor);
		if (!res) continue;
		applyDefs(res, true);
		if (res.onBeforeCommit) beforeCommitHooks.push(res.onBeforeCommit);
		if (res.onChange) changeListeners.add(res.onChange);
		if (res.onDestroy) destroyHooks.push(res.onDestroy);
	}

	return editor;
};
