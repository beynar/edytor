import {
	createLocalBackend,
	nextId,
	portsOf,
	textDiff,
	type HistoryHook,
	type SavedSel
} from './local.js';
import {
	blocksSelection,
	caret,
	isCollapsed,
	isRange,
	rangeSelection,
	repairSelection,
	sameSelection
} from './selection.js';
import type {
	Anchor,
	AtomDef,
	AtomSpec,
	BlockDecorator,
	BlockDef,
	BlockId,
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
	return [...['mod', 'ctrl', 'alt', 'shift'].filter((m) => parts.includes(m)), key].join('+');
};

export const isMacPlatform = (): boolean =>
	typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');

export const isMac = isMacPlatform();

export const isEditableDef = (def: BlockDef | undefined): boolean =>
	!def?.role?.container && (!def?.role?.void || Boolean(def.hasCaption));

export const isStructuralChild = (
	editor: Pick<Editor, 'blocks' | 'defaultBlockType'>,
	type: string
): boolean =>
	type !== editor.defaultBlockType &&
	[...editor.blocks.values()].some((d) => d.role?.container && d.defaultChild === type);

export const isCompKey = (e: KeyboardEvent): boolean =>
	e.isComposing || e.keyCode === 229 || e.key === 'Process';

export const eventChord = (e: KeyboardEvent): string => {
	if (isCompKey(e) || e.key === 'Dead') return '';
	if (e.getModifierState?.('AltGraph') && e.key.length === 1) return '';
	const mac = isMacPlatform();
	const mods: string[] = [];
	if (e.metaKey || (!mac && e.ctrlKey)) mods.push('mod');
	if (mac && e.ctrlKey) mods.push('ctrl');
	if (e.altKey) mods.push('alt');
	const isBackTab = e.key === 'BackTab' || e.key === 'ISO_Left_Tab';
	if (e.shiftKey || isBackTab) mods.push('shift');
	let key = isBackTab ? 'tab' : e.key.toLowerCase();
	const code = e.code ?? '';
	if (mac && e.altKey && /^Digit\d$/.test(code)) key = code[5]!;
	else if (
		(e.metaKey || (e.ctrlKey && !e.altKey)) &&
		/^Key[A-Z]$/.test(code) &&
		!/^[a-z]$/.test(key)
	) {
		key = code[3]!.toLowerCase();
	}
	return [...mods, key].join('+');
};

export const buildEditor = (
	backend: DocBackend,
	options: Omit<EditorOptions, 'backend'> = {},
	ownsBackend = false
): Editor => {
	const isCrdt = !!backend.isCrdt;
	const historyHook: HistoryHook = {};
	const resolveAnchors = (a?: Anchor | null, f?: Anchor | null, marks?: Marks): Selection => {
		const pa = a ? backend.resolveAnchor(a) : null;
		const pf = f ? backend.resolveAnchor(f) : null;
		return pa && pf ? rangeSelection(pa, pf, marks) : null;
	};
	const dropSaved = (s: SavedSel | null) => {
		const set = s && (portsOf(backend).anchors as Set<Anchor> | undefined);
		if (set) (s.a && set.delete(s.a), s.f && set.delete(s.f));
	};
	let remoteSeq = 0;
	const captureSel = (sel: Selection, withAnchors = true): SavedSel =>
		withAnchors && isRange(sel)
			? { sel, a: backend.anchorAt(sel.anchor), f: backend.anchorAt(sel.focus), remoteSeq }
			: { sel, remoteSeq };
	const restoreSel = (saved: SavedSel): Selection =>
		(isRange(saved.sel) &&
			saved.remoteSeq !== remoteSeq &&
			resolveAnchors(saved.a, saved.f, saved.sel.marks)) ||
		saved.sel;
	portsOf(backend).hist = historyHook;
	if (!ownsBackend && options.initial && !backend.children(null).length)
		backend.seed(options.initial);

	const blocks = new Map<string, BlockDef>([['paragraph', { tag: 'p' }]]);
	const marks = new Map<string, MarkDef>();
	const atoms = new Map<string, AtomDef>();
	const keymap = new Map<string, KeyHandler[]>();
	const beforeCommitHooks: ((tx: Tx) => boolean | void)[] = [];
	const normalizeHooks: ((tx: Tx, touched: ReadonlySet<BlockId | null>) => void)[] = [];
	const decos = new Set<BlockDecorator>();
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

	const isEdBlock = (id: string) => isEditableDef(blocks.get(backend.block(id)?.type ?? ''));
	const sanitizeSel = (raw: Selection): Selection => {
		const repaired = repairSelection(backend, raw);
		if (!isRange(repaired) || isEdBlock(repaired.anchor.block)) return repaired;
		const firstEd = backend.order().find(isEdBlock);
		return firstEd
			? caret(firstEd, 0)
			: roleAt(repaired.anchor.block)?.void
				? blocksSelection([repaired.anchor.block])
				: null;
	};

	const setSelection = (next: Selection, emit = true) => {
		const repaired = sanitizeSel(next);
		if (sameSelection(selection, repaired)) return;
		selection = repaired;
		if (emit) {
			for (const fn of selListeners) fn(selection);
			notifyAny();
		}
	};

	let savedRemote: SavedSel | null = null;
	const runBeforeTransact = () => {
		for (const fn of (portsOf(editor).beforeTx as Set<() => void> | undefined) ?? []) fn();
		dropSaved(savedRemote);
		savedRemote = isRange(selection) ? captureSel(selection) : null;
	};
	const offBeforeRemote = backend.onBeforeRemote?.(() => {
		remoteSeq++;
		runBeforeTransact();
	});

	let pendingTxSelection: Selection | undefined;
	let inNorm = false;

	const touchedOf = (
		list: readonly Op[],
		parents: boolean,
		out = new Set<BlockId | null>()
	): Set<BlockId | null> => {
		const add = (id?: BlockId | null) => {
			if (id !== undefined) (out.add(id), parents && id !== null && out.add(backend.parentOf(id)));
		};
		for (const o of list as readonly Record<string, unknown>[]) {
			for (const k of ['block', 'from', 'into', 'target']) add(o[k] as BlockId | null | undefined);
			if (o.newId) out.add(o.newId as BlockId);
			if ('parent' in o) out.add(o.parent as BlockId | null);
			for (const id of (o.ids as BlockId[] | undefined) ?? []) add(id);
			for (const b of (o.blocks as BlockSpec[] | undefined) ?? []) if (b.id) out.add(b.id);
		}
		return out;
	};

	const makeTx = (ops: Op[], origin: unknown, sel?: Selection): Tx => {
		const push = (op: Op) => ops.push(op);
		const tx: Tx = {
			doc: backend,
			ops,
			selection: sel,
			origin,
			push,
			splice: (block, offset, del, ins?: string | AtomSpec, m?: Marks) =>
				push({ op: 'splice', block, offset, del, ins, marks: m }),
			format: (block, offset, len, m) => push({ op: 'format', block, offset, len, marks: m }),
			insert: (parent, index, specs: readonly BlockSpec[]) => {
				const withIds = specs.map((s) => (s.id ? s : { ...s, id: nextId('b') }));
				push({ op: 'insert', parent, index, blocks: withIds });
				return withIds.map((s) => s.id!);
			},
			remove: (ids, promote) => push({ op: 'remove', ids, promote }),
			move: (ids, parent, index) => push({ op: 'move', ids, parent, index }),
			patch: (target, change) => push({ op: 'patch', target, ...change }),
			split: (block, offset, type, newId = nextId('b')) => (
				push({ op: 'split', block, offset, newId, type }),
				newId
			),
			merge: (from, into) => push({ op: 'merge', from, into }),
			select: (s) => void (tx.selection = s)
		};
		return tx;
	};

	const offBackend = backend.onChange((change) => {
		if (change.origin === 'remote') remoteSeq++;
		const r =
			pendingTxSelection === undefined && savedRemote
				? resolveAnchors(savedRemote.a, savedRemote.f)
				: null;
		const nextSel =
			pendingTxSelection !== undefined
				? sanitizeSel(pendingTxSelection)
				: isRange(r)
					? rangeSelection(
							r.anchor,
							r.focus,
							isRange(selection) && selection.marks !== undefined && isCollapsed(r)
								? selection.marks
								: undefined
						)
					: sanitizeSel(selection);
		pendingTxSelection = undefined;
		dropSaved(savedRemote);
		savedRemote = null;
		const selChanged = !sameSelection(nextSel, selection);
		if (selChanged) selection = nextSel;
		for (const fn of changeListeners) fn(change);
		if (selChanged) for (const fn of selListeners) fn(selection);
		notifyAny();
	});

	const transact = <R = void>(fn: (tx: Tx) => R, origin: unknown = 'local'): R | undefined => {
		if (inNorm) throw new Error('transact inside normalize');
		if (readonly) return undefined;
		const ops: Op[] = [];
		const tx = makeTx(ops, origin);
		const res = fn(tx);
		for (const hook of beforeCommitHooks) if (hook(tx) === false) return undefined;
		if (!ops.length) return (tx.selection !== undefined && setSelection(tx.selection), res);
		if (tx.selection === undefined) runBeforeTransact();
		const prevPending = pendingTxSelection;
		pendingTxSelection = tx.selection;
		historyHook.before = captureSel(selection, isCrdt);
		historyHook.last = undefined;
		const eff = tx.origin ?? origin;
		let pre =
			normalizeHooks.length &&
			!/^(?:remote|seed|history|suggestion)$/.test(String(eff)) &&
			!portsOf(editor).suggestOnly
				? touchedOf(ops, true)
				: null;
		const next = pre
			? (batch: readonly Op[]): readonly Op[] => {
					const touched = touchedOf(
						batch,
						batch.some((o) => 'ids' in o || 'newId' in o || 'from' in o || 'blocks' in o),
						pre!
					);
					const out: Op[] = [];
					inNorm = true;
					try {
						for (const hook of normalizeHooks) {
							const nOps: Op[] = [];
							const prevSel = pendingTxSelection;
							const nTx = makeTx(nOps, eff, prevSel);
							try {
								hook(nTx, touched);
							} catch (e) {
								console.error(e);
								continue;
							}
							if (nOps.length) {
								out.push(...nOps);
								if (nTx.selection !== prevSel) pendingTxSelection = nTx.selection;
							}
						}
					} finally {
						inNorm = false;
					}
					pre = out.length ? touchedOf(out, true) : new Set();
					return out;
				}
			: undefined;
		let committed: ChangeReport | null;
		try {
			committed = backend.commit(ops, eff, next);
		} finally {
			pendingTxSelection = prevPending;
			dropSaved(savedRemote);
			savedRemote = null;
		}
		if (!committed && tx.selection !== undefined) setSelection(tx.selection);
		const last = (historyHook as HistoryHook).last;
		if (last) last.after = captureSel(selection, isCrdt);
		return res;
	};

	const roleOf = (type: string): BlockRole | undefined => blocks.get(type)?.role;
	const roleAt = (id: string | null) => (id ? roleOf(backend.block(id)?.type ?? '') : undefined);
	const holdsLayout = (id: string): boolean =>
		!!backend.block(id) && (!!roleAt(id)?.layout || backend.children(id).some(holdsLayout));
	const someAncestor = (
		start: string | null,
		pred: (id: string, parent: string | null) => boolean
	): boolean => {
		for (let cur = start; cur; cur = backend.parentOf(cur))
			if (pred(cur, backend.parentOf(cur))) return true;
		return false;
	};

	const fitsIn = (parentId: string | null, childType: string): boolean => {
		if (!parentId) return !isStructuralChild(editor, childType);
		const p = backend.block(parentId);
		const pDef = p && blocks.get(p.type);
		const pr = pDef?.role;
		return (
			!!p &&
			!pr?.void &&
			!pr?.island &&
			(pr?.container && pDef?.defaultChild && pDef.defaultChild !== defaultBlockType
				? childType === pDef.defaultChild
				: !isStructuralChild(editor, childType))
		);
	};

	const canPlace = (ids: readonly string[], parent?: string | null): boolean => {
		if (!ids.length) return false;
		const seen = new Set<string>();
		const isIsland = (c: string) => !!roleAt(c)?.island;
		for (const id of ids) {
			const b = !seen.has(id) && backend.block(id);
			const curParent = backend.parentOf(id);
			if (!b || someAncestor(curParent, isIsland)) return false;
			seen.add(id);
			if (isStructuralChild(editor, b.type)) {
				const pr = roleAt(curParent);
				if (
					(pr?.container && !pr.table && !pr.layout) ||
					(parent !== undefined && parent !== curParent)
				)
					return false;
			}
		}
		if (parent === undefined) return true;
		if (
			parent &&
			(!backend.block(parent) ||
				someAncestor(parent, (c) => seen.has(c) || isIsland(c)) ||
				(someAncestor(parent, (_, p) => !!roleAt(p)?.layout) && ids.some(holdsLayout)))
		)
			return false;
		return ids.every((id) => fitsIn(parent, backend.block(id)!.type));
	};

	const addListener =
		<T>(set: Set<T>) =>
		(fn: T) => (set.add(fn), () => set.delete(fn));
	const setDefs = <T>(map: Map<string, T>, src?: Record<string, T>, keep = false) => {
		for (const [k, v] of Object.entries(src ?? {})) if (!keep || !map.has(k)) map.set(k, v);
	};

	const runHistory = (fn: () => ChangeReport | null): boolean => {
		if (readonly) return false;
		const id = isRange(selection) ? selection.anchor.block : null;
		const before = id ? backend.textOf(id) : null;
		historyHook.restored = undefined;
		const rep = fn();
		if (!rep) return false;
		const restored = historyHook.restored;
		historyHook.restored = undefined;
		if (restored !== undefined) return (setSelection(restoreSel(restored)), true);
		if (id && before !== null && rep.dirty.size === 1 && rep.dirty.has(id) && backend.block(id)) {
			const after = backend.textOf(id);
			if (after !== before) setSelection(caret(id, after.length - textDiff(before, after).suffix));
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
			for (const s of [changeListeners, selListeners, anyListeners, invalidateListeners, decos])
				s.clear();
		}
	};
	portsOf(editor).decos = decos;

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
		for (const [chord, fn] of Object.entries(src.keymap ?? {})) {
			const k = normalizeChord(chord);
			(keymap.get(k) ?? keymap.set(k, []).get(k)!).push(fn);
		}
	};
	applyDefs(options);
	for (const plugin of options.plugins ?? []) {
		const res = plugin(editor);
		if (!res) continue;
		applyDefs(res, true);
		if (res.onBeforeCommit) beforeCommitHooks.push(res.onBeforeCommit);
		if (res.normalize) normalizeHooks.push(res.normalize);
		if (res.decorate) decos.add(res.decorate);
		if (res.onChange) changeListeners.add(res.onChange);
		if (res.onDestroy) destroyHooks.push(res.onDestroy);
	}

	return editor;
};

export const createEditor = (options: EditorOptions = {}): Editor => {
	const backend = options.backend ?? createLocalBackend({ initial: options.initial });
	return buildEditor(backend, options, !options.backend);
};
