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

	const offBackend = backend.onChange((change) => {
		if (!change.local && savedRemote) {
			const a = savedRemote.a ? backend.resolveAnchor(savedRemote.a) : null;
			const f = savedRemote.f ? backend.resolveAnchor(savedRemote.f) : null;
			savedRemote = null;
			if (a && f) selection = { kind: 'range', anchor: a, focus: f };
			else selection = repairSelection(backend, selection);
			for (const fn of selListeners) fn(selection);
		} else {
			const repaired = repairSelection(backend, selection);
			if (!sameSelection(repaired, selection)) {
				selection = repaired;
				for (const fn of selListeners) fn(selection);
			}
		}
		for (const fn of changeListeners) fn(change);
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
		if (backend.children(null).length === 0) {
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
		if (ops.length) backend.commit(ops, tx.origin ?? origin);
		if (tx.selection !== undefined) setSelection(tx.selection);
		return res;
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
		roleOf: (type: string): BlockRole | undefined => blocks.get(type)?.role,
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
