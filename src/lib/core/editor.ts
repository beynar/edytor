import { max, newMap, newSet } from '../utils/collections.js';
import {
	defaultTypeOf,
	blockOf,
	blockOrder,
	blockText,
	childrenOf,
	parentOfBlock
} from './access.js';
import {
	addListener,
	cleanMarks,
	eq,
	hasAncestor,
	lowerCase,
	stringify,
	createLocalBackend,
	nextId,
	portsOf,
	textDiff,
	type HistoryHook,
	type HistorySelSlot,
	type SavedSel
} from './local.js';
import {
	blocksSelection,
	caret,
	point,
	samePoint,
	isRange,
	rangeSelection,
	repairSelection,
	sameSelection
} from './selection.js';
import type {
	Anchor,
	AtomDef,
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
	Point,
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

const MODS = ['mod', 'ctrl', 'alt', 'shift'];
const joinChord = (has: (m: string, i: number) => unknown, key: string) =>
	[...MODS.filter(has), lowerCase(key)].join('+');

const TX_OPS =
	'splice block offset del ins marks|format block offset len marks|remove ids promote|move ids parent index|merge from into'
		.split('|')
		.map((s) => s.split(' '));

/** Normalize a key chord string such as `Mod+Shift+B` into canonical `mod+shift+b`. */
export const normalizeChord = (chord: string): string => {
	const parts: string[] = lowerCase(chord).match(/[^+\s]+/g) ?? [];
	return joinChord((m) => parts.includes(m), parts.pop() ?? '');
};

export const isMacPlatform = (): boolean =>
	/mac|ip(hone|ad)/i.test(globalThis.navigator?.platform as string);

export const isReadonly = (editor: Editor) => editor.readonly;

export const isEditableDef = (def: BlockDef | undefined): boolean =>
	!def?.role?.container && (!def?.role?.void || !!def.hasCaption);

export const isStructuralChild = (
	editor: Pick<Editor, 'blocks' | 'defaultBlockType'>,
	type: string
): boolean =>
	type !== defaultTypeOf(editor) &&
	[...editor.blocks.values()].some((d) => d.role?.container && d.defaultChild === type);

export const isCompKey = (e: KeyboardEvent): boolean =>
	e.isComposing || e.keyCode === 229 || e.key === 'Process';

export const eventChord = (e: KeyboardEvent): string => {
	const k = e.key;
	if (isCompKey(e) || k === 'Dead' || (e.getModifierState?.('AltGraph') && k && !k[1])) return '';
	const mac = isMacPlatform(),
		{ metaKey: m, ctrlKey: c, altKey: a, shiftKey: s, code } = e,
		isBackTab = /^(Back|ISO_Left_)Tab$/.test(k),
		on = [m || (!mac && c), mac && c, a, s || isBackTab],
		raw = isBackTab ? 'tab' : k;
	return joinChord(
		(_, i) => on[i],
		(mac && a && /^Digit\d$/.test(code)) ||
			((m || (c && !a)) && /^Key[A-Z]$/.test(code) && !/^[a-z]$/i.test(raw))
			? code.at(-1)!
			: raw
	);
};

export const historyAction = (chord: string) =>
	chord === 'mod+z'
		? 'undo'
		: chord === 'mod+shift+z' || (chord === 'mod+y' && !isMacPlatform())
			? 'redo'
			: undefined;

export const buildEditor = (
	backend: DocBackend,
	options: Omit<EditorOptions, 'backend'> = {},
	ownsBackend?: boolean
): Editor => {
	const historyHook: HistoryHook = {};
	const resolveAnchors = ({ a, f, sel }: SavedSel, remote?: boolean): Selection => {
		const res = (x?: Anchor | null) =>
				(x && backend.resolveAnchor(x)) as ReturnType<DocBackend['resolveAnchor']>,
			pa = res(a),
			pf = res(f);
		return (pa &&
			pf &&
			rangeSelection(
				pa,
				pf,
				((remote ? samePoint(pa, pf) && selection : sel) as { marks?: Marks } | null)?.marks
			)) as Selection;
	};
	let remoteSeq = 0;
	const captureSel = (withAnchors = backend.isCrdt): SavedSel => ({
		sel: selection,
		remoteSeq,
		...(withAnchors &&
			isRange(selection) && {
				a: backend.anchorAt(selection.anchor),
				f: backend.anchorAt(selection.focus)
			})
	});
	const bPorts = portsOf(backend);
	bPorts.hist = historyHook;
	if (!ownsBackend && options.initial && !childrenOf(backend)[0]) backend.seed(options.initial);

	const DEF = 'paragraph',
		blocks = newMap<string, BlockDef>([[DEF, { tag: 'p' }]]);
	const keymap = newMap<string, KeyHandler[]>();
	const beforeCommitHooks = newSet<(tx: Tx) => boolean | void>();
	const normalizeHooks = newSet<(tx: Tx, touched: ReadonlySet<BlockId | null>) => void>();
	const decos = newSet<BlockDecorator>();
	const destroyHooks = newSet<() => void>();
	const changeListeners = newSet<(c: ChangeReport) => void>();
	const selListeners = newSet<(s: Selection) => void>();
	const anyListeners = newSet<() => void>();
	const invalidateListeners = newSet<(ids: readonly string[] | null) => void>();

	const defaultBlockType = options.defaultBlockType ?? DEF;
	let selection: Selection = null;
	let readonly = !!options.readonly;
	let version = 0;

	const fire = <A extends unknown[]>(list?: Set<(...a: A) => void>, ...a: A) =>
		list?.forEach((fn) => fn(...a));
	const notifyAny = () => {
		version++;
		fire(anyListeners);
	};

	const isEdBlock = (id: string) => isEditableDef(defAt(id));
	const setSelection = (next: Selection, emit = true) => {
		let repaired = repairSelection(backend, next);
		const b = isRange(repaired) && repaired.anchor.block;
		if (b && !isEdBlock(b)) {
			const firstEd = blockOrder(backend).find(isEdBlock);
			repaired = firstEd ? caret(firstEd, 0) : roleAt(b)?.void ? blocksSelection([b]) : null;
		}
		if (sameSelection(selection, repaired)) return;
		selection = repaired;
		if (emit) (fire(selListeners, selection), notifyAny());
	};

	const isDef = (v: unknown) => v !== undefined;
	let savedRemote: SavedSel | null | undefined;
	const dropRemote = () => {
		const s = savedRemote,
			set = s && (bPorts.anchors as Set<Anchor> | undefined);
		if (set) (set.delete(s.a!), set.delete(s.f!));
		savedRemote = null;
	};
	const runBeforeTransact = () => {
		fire(ePorts.beforeTx as Set<() => void> | undefined);
		dropRemote();
		savedRemote = isRange(selection) ? captureSel(true) : null;
	};
	const offBeforeRemote = backend.onBeforeRemote?.(() => {
		remoteSeq++;
		runBeforeTransact();
	});

	let pendingTxSelection: Selection | undefined;
	let inNorm: boolean | undefined;
	let inBeforeCommit = 0;

	const touchedOf = (
		list: readonly Op[],
		parents: boolean,
		out = newSet<BlockId | null>()
	): Set<BlockId | null> => {
		const add = (id?: BlockId | null) => isDef(id) && out.add(id);
		for (const o of list as readonly Record<string, unknown>[]) {
			for (const id of [o.block, o.from, o.into, o.target, ...((o.ids as BlockId[]) ?? [])] as (
				| BlockId
				| null
				| undefined
			)[])
				add(id) && parents && hasAncestor(backend, id!, (_, p) => (out.add(p), false));
			add(o.newId as BlockId);
			add(o.parent as BlockId | null);
			(o.blocks as BlockSpec[] | undefined)?.forEach((b) => add(b.id));
		}
		return out;
	};

	const makeTx = (origin: unknown, sel?: Selection): Tx => {
		const ops: Op[] = [],
			push = (op: Op) => ops.push(op),
			tx = {
				doc: backend,
				ops,
				selection: sel,
				origin,
				push,
				insert(parent: BlockId | null, index: number, specs: readonly BlockSpec[]) {
					const blocks = specs.map((s) => (s.id ? s : { ...s, id: nextId() }));
					return (push({ op: 'insert', parent, index, blocks }), blocks.map((s) => s.id!));
				},
				patch: (target: BlockId, change: Record<string, unknown>) =>
					push({ op: 'patch', target, ...change } as Op),
				split: (block: BlockId, offset: number, type?: string, newId = nextId()) => (
					push({ op: 'split', block, offset, newId, type }),
					newId
				),
				select: (s: Selection) => (tx.selection = s)
			} as Record<string, unknown>;
		for (const [op, ...ks] of TX_OPS)
			tx[op!] = (...args: unknown[]) =>
				push(
					ks.reduce((o, k, i) => ((o[k] = args[i]), o), { op } as Record<string, unknown>) as Op
				);
		return tx as unknown as Tx;
	};

	const deferredSels = new WeakMap<
		ChangeReport,
		[Selection | undefined, HistorySelSlot | undefined]
	>();
	const offBackend = backend.onChange((change) => {
		if (change.origin === 'remote') remoteSeq++;
		const prev = selection,
			def = deferredSels.get(change),
			loc = !def && change.local,
			txSel = def ? def[0] : loc ? pendingTxSelection : undefined,
			slot = def ? def[1] : loc && !change.history ? historyHook.last : undefined;
		if (loc) pendingTxSelection = undefined;
		setSelection(
			isDef(txSel) ? txSel : ((savedRemote && resolveAnchors(savedRemote, true)) ?? selection),
			false
		);
		if (slot) ((slot.after = captureSel()), !def && (historyHook.last = undefined));
		dropRemote();
		const selChanged = selection !== prev;
		fire(changeListeners, change);
		if (selChanged) fire(selListeners, selection);
		notifyAny();
	});

	const transact = <R = void>(fn: (tx: Tx) => R, origin: unknown = 'local'): R | undefined => {
		if (inNorm) throw new Error('transact inside normalize');
		if (readonly) return;
		const tx = makeTx(origin),
			{ ops } = tx,
			res = fn(tx);
		if (beforeCommitHooks.size) {
			// Rewritten input belongs to the final commit. A provisional
			// insertion needs exact offsets for its next replacement.
			const pv = (tx as PreviewTx)[PREVIEW],
				lastSp = (list: readonly Op[]) => list.findLastIndex((o) => o.op === 'splice');
			let expected: string | undefined,
				expectedSel: Selection | undefined,
				baseOps: Op[] | undefined;
			const snap = () => (
				(expected = stringify(ops)),
				(expectedSel = tx.selection),
				(baseOps = ops.slice())
			);
			if (pv) snap();
			inBeforeCommit++;
			try {
				for (const hook of beforeCommitHooks) {
					const hv = backend.version;
					if (hook(tx) === false || pv?.alive?.() === false) return;
					if (pv && backend.version !== hv) {
						const same =
								stringify(ops) === expected &&
								sameSelection(tx.selection ?? null, expectedSel ?? null),
							bi = lastSp(baseOps!);
						if (same || bi >= 0) {
							const t = same ? ((ops.length = 0), (tx.selection = undefined), tx) : makeTx(origin);
							if ((fn(t) as unknown) === false) return;
							if (same) snap();
							else {
								const lo = t.ops,
									ni = lastSp(lo);
								if (ni >= 0) {
									let insAt = 0;
									const idxs: number[] = [],
										dropKey = (o: Op) =>
											o.op === 'splice'
												? [o.block, o.offset, o.del, o.ins ?? '', cleanMarks(o.marks)]
												: stringify(o);
									for (let i = 0, k = 0; i < bi; i++) {
										while (ops[k] && !eq(dropKey(ops[k]!), dropKey(baseOps![i]!))) k++;
										if (ops[k]) idxs.push(k++);
									}
									if (bi && idxs.length === bi) {
										insAt = idxs[0]!;
										for (let i = bi; i--; ) ops.splice(idxs[i]!, 1);
									}
									const {
											block: fromB,
											offset: bo,
											del: bd
										} = baseOps![bi] as Extract<Op, { op: 'splice' }>,
										{ block: toB, offset: no, del: nd } = lo[ni] as Extract<Op, { op: 'splice' }>,
										sh = (n: number, d = no - bo) => max(0, n + d),
										sp = (p: Point) => (p.block === fromB ? point(toB, sh(p.offset)) : p);
									for (const o of ops as {
										block?: BlockId;
										target?: BlockId;
										offset?: number;
										del?: number;
									}[]) {
										if (o.target === fromB) o.target = toB;
										if (o.block === fromB) {
											const oo = o.offset!;
											if (oo <= bo && oo + o.del! >= bo + bd) o.del = sh(o.del!, nd - bd);
											o.block = toB;
											o.offset = sh(oo);
										}
									}
									ops.splice(insAt, 0, ...lo.slice(0, ni));
									const s = tx.selection;
									if (isRange(s!))
										tx.selection = rangeSelection(sp(s.anchor), sp(s.focus), s.marks);
									baseOps = lo;
								}
							}
						}
					}
				}
			} finally {
				inBeforeCommit--;
			}
			if (pv && !pv.final && (tx.origin !== origin || expected !== stringify(ops))) return;
		}
		const sel = tx.selection,
			hasSel = isDef(sel);
		if (!ops[0]) return (hasSel && setSelection(sel), res);
		if (!hasSel) runBeforeTransact();
		const prevPending = pendingTxSelection,
			prevBefore = historyHook.before,
			prevLast = historyHook.last;
		pendingTxSelection = sel;
		historyHook.before = captureSel();
		historyHook.last = undefined;
		const eff = tx.origin ?? origin;
		let pre =
			normalizeHooks.size &&
			!/^(remote|seed|history|suggestion)$/.test(String(eff)) &&
			touchedOf(ops, true);
		let committed: ChangeReport | null;
		const saved = inBeforeCommit && [bPorts.seal, bPorts.coalesce];
		if (saved) bPorts.seal = bPorts.coalesce = undefined;
		let deferredSel: Selection | undefined, last: HistorySelSlot | undefined;
		try {
			committed = backend.commit(
				ops,
				eff,
				(pre &&
					((batch: readonly Op[]): readonly Op[] => {
						const touched = touchedOf(
								batch,
								(batch as readonly Record<string, unknown>[]).some(
									(o) => (o.ids || o.newId || o.from || o.blocks) as boolean
								),
								pre as Set<BlockId | null>
							),
							out: Op[] = [];
						inNorm = true;
						for (const hook of normalizeHooks) {
							const nTx = makeTx(eff, pendingTxSelection);
							try {
								hook(nTx, touched);
								if (nTx.ops[0]) (out.push(...nTx.ops), (pendingTxSelection = nTx.selection));
							} catch (e) {
								console.error(e);
							}
						}
						return ((inNorm = false), (pre = touchedOf(out, true)), out);
					})) as ((applied: readonly Op[]) => readonly Op[]) | undefined
			);
			last = (historyHook as HistoryHook).last;
			deferredSel = pendingTxSelection;
		} finally {
			if (saved) [bPorts.seal, bPorts.coalesce] = saved;
			pendingTxSelection = prevPending;
			historyHook.before = prevBefore;
			historyHook.last = prevLast;
			dropRemote();
		}
		if (committed) {
			if (isDef(deferredSel) || last) deferredSels.set(committed, [deferredSel, last]);
		} else {
			if (hasSel) setSelection(sel);
			if (last) last.after = captureSel();
		}
		return res;
	};

	const get = (id?: string | null) =>
		(id && blockOf(backend, id)) as ReturnType<DocBackend['block']>;
	const defAt = (id?: string | null) => blocks.get(get(id)?.type!);
	const roleAt = (id?: string | null) => defAt(id)?.role;
	const holdsLayout = (id: string): boolean =>
		!!roleAt(id)?.layout || childrenOf(backend, id).some(holdsLayout);

	const canPlace = (ids: readonly string[], parent?: string | null): boolean => {
		const pDef = defAt(parent),
			pr = pDef?.role,
			dc = pr?.container && pDef!.defaultChild,
			req = dc !== defaultBlockType && dc;
		if (!ids[0] || (parent && (!get(parent) || pr?.void))) return false;
		const seen = newSet<string>(),
			isIsland = (c: string) => roleAt(c)?.island as boolean;
		for (const id of ids) {
			const b = !seen.has(id) && get(id),
				curParent = parentOfBlock(backend, id);
			if (!b || hasAncestor(backend, curParent, isIsland)) return false;
			seen.add(id);
			const struct = isStructuralChild(editor, b.type),
				cpr = (struct && roleAt(curParent)) as BlockRole | undefined;
			if (
				(isDef(parent) && (req ? b.type !== req || (struct && parent !== curParent) : struct)) ||
				(cpr?.container && !cpr.table && !cpr.layout)
			)
				return false;
		}
		return (
			!parent ||
			!hasAncestor(
				backend,
				parent,
				(c, p) =>
					(seen.has(c) || isIsland(c) || (roleAt(p)?.layout && ids.some(holdsLayout))) as boolean
			)
		);
	};

	let histSeq = 0;
	const runHistory = (key: 'undo' | 'redo'): boolean => {
		const mySeq = ++histSeq,
			id = isRange(selection) && selection.anchor.block,
			before = id && blockText(backend, id);
		historyHook.restored = undefined;
		const rep = backend[key]();
		if (!rep) return false;
		const restored = (historyHook as HistoryHook).restored;
		historyHook.restored = undefined;
		if (histSeq !== mySeq) return true;
		if (restored)
			setSelection(
				((isRange(restored.sel) &&
					(restored.remoteSeq !== remoteSeq || bPorts.resolveSel) &&
					resolveAnchors(restored)) ||
					restored.sel) as Selection
			);
		else if (id && rep.dirty.size === 1 && rep.dirty.has(id) && get(id)) {
			const after = blockText(backend, id);
			if (after !== before)
				setSelection(caret(id, after.length - textDiff(before as string, after).suffix));
		}
		return true;
	};

	const undo = () => runHistory('undo');
	const editor: Editor = {
		doc: backend,
		backend,
		blocks,
		marks: newMap(),
		atoms: newMap(),
		keymap,
		defaultBlockType,
		placeholder: options.placeholder ?? '',
		get readonly() {
			return readonly;
		},
		set readonly(v: boolean) {
			if (v !== readonly) ((readonly = v), notifyAny());
		},
		get selection() {
			return selection;
		},
		get version() {
			return version;
		},
		setSelection,
		transact,
		undo: () =>
			!readonly && ((bPorts.previewUndo as (() => boolean | undefined) | undefined)?.() ?? undo()),
		redo: () => !readonly && runHistory('redo'),
		onChange: addListener(changeListeners),
		onSelection: addListener(selListeners),
		subscribe: addListener(anyListeners),
		invalidate: (ids) => fire(invalidateListeners, ids ? [...ids] : null),
		onInvalidate: addListener(invalidateListeners),
		roleOf: (type: string): BlockRole | undefined => blocks.get(type)?.role,
		canPlace,
		destroy() {
			fire(destroyHooks);
			offBeforeRemote?.();
			offBackend();
			if (ownsBackend) backend.destroy();
			[changeListeners, selListeners, anyListeners, invalidateListeners, decos].forEach((s) =>
				s.clear()
			);
		}
	};
	const ePorts = portsOf(editor);
	ePorts.decos = decos;
	// Revocation restores the pre-composition selection even if the view became read-only.
	ePorts.revoke = undo;

	const applyDefs = (
		src: {
			blocks?: Record<string, BlockDef>;
			marks?: Record<string, MarkDef>;
			atoms?: Record<string, AtomDef>;
			keymap?: Record<string, KeyHandler>;
		},
		keep?: boolean
	) => {
		for (const n of ['blocks', 'marks', 'atoms'] as const) {
			const s = src[n],
				m = editor[n];
			for (const k in s) if (!keep || !m.has(k)) m.set(k, s[k]! as never);
		}
		for (const chord in src.keymap) {
			const k = normalizeChord(chord);
			(keymap.get(k) ?? keymap.set(k, []).get(k)!).push(src.keymap[chord]!);
		}
	};
	applyDefs(options);
	const hookMap: Record<string, Set<unknown>> = {
		onBeforeCommit: beforeCommitHooks as Set<unknown>,
		normalize: normalizeHooks as Set<unknown>,
		decorate: decos as Set<unknown>,
		onChange: changeListeners as Set<unknown>,
		onDestroy: destroyHooks as Set<unknown>
	};
	options.plugins?.forEach((plugin) => {
		const res = plugin(editor);
		if (!res) return;
		applyDefs(res, true);
		for (const k in hookMap) {
			const fn = (res as Record<string, unknown>)[k];
			if (fn) hookMap[k]!.add(fn);
		}
	});

	return editor;
};

export const createEditor = (options: EditorOptions = {}): Editor =>
	buildEditor(options.backend ?? createLocalBackend(options), options, !options.backend);

export const PREVIEW = Symbol();
export type PreviewTx = Tx & { [PREVIEW]?: { final: boolean; alive?: () => boolean } };
