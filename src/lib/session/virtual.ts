import type { BlockId, BlockSpec, DocChange, ProjectedBlock } from '../crdt/index.js';
import type { DocAnchor, DocFacade, EdytorDoc, Prepared } from '../crdt/edytor-doc.js';
import { placedEnd, type Flow, type FlowTarget } from '../crdt/flow.js';
import { applyDataPatches as applyPatch } from '../utils/dataPatch.js';
import { REFUSED } from '../crdt/doc/plan.js';
import { id } from '../utils.js';
import { asBlockSpec } from '../utils/json.js';

/** A virtual paragraph's id (materialized blocks keep theirs): what a peer's caret names. */
export const isVirtualId = (value: string): boolean => value.startsWith('v_');

/** The document as a view reads it: `virtual()` names the shown virtual paragraph, if any. */
export type ViewDoc = DocFacade & { virtual: () => BlockId | null };

export const virtualLens = (
	base: DocFacade,
	ready: () => boolean,
	type: () => string,
	roleOf: (kind: string) => { childless: boolean; rendersContent: boolean }
): ViewDoc => {
	let vid = id('v');
	const active = (): boolean => {
		if (!ready() || base.childSlots(null).length > 0) return false;
		if (base.hasBlock(vid)) vid = id('v');
		return true;
	};
	const on = (b: BlockId | null | undefined) => b === vid && active();
	const projected = (): ProjectedBlock => ({ id: vid, type: type(), content: [], children: [] });
	const spec = (extra?: Partial<BlockSpec>): BlockSpec => ({ id: vid, type: type(), ...extra });
	const noop = (): Prepared => base.prepare.insertBlocks({ parent: null, index: 0 }, []);
	const at = (p: Prepared, block: BlockId, offset: number): Prepared =>
		'writes' in p ? { ...p, at: { block, offset } } : p;
	const create = (specs: BlockSpec[]): Prepared => {
		const p = base.prepare.insertBlocks({ parent: null, index: 0 }, specs);
		if (!('writes' in p) || p.ids.length < 2) return p;
		const last = (ids: readonly BlockId[]) => [...ids.filter((i) => i !== vid), vid];
		return { ...p, ids: last(p.ids), effect: { ...p.effect, creates: last(p.effect.creates) } };
	};
	const flowInto = (flow: Flow, keep: boolean): Prepared => {
		const lines = flow.lines.map((l) => ({ ...l, type: l.type ?? type() }));
		if (!lines.length) return noop();
		const endOf = placedEnd(roleOf);
		if (!endOf(lines.at(-1)!)) lines.push({ id: id('b'), type: type() });
		if (keep) lines[0] = { ...lines[0]!, id: vid };
		const end = endOf(lines.at(-1)!)!;
		return at(create(lines), end.block, end.offset);
	};

	const prepare: EdytorDoc['prepare'] = Object.create(base.prepare);
	const lens: ViewDoc = Object.create(base);
	const over = <K extends keyof EdytorDoc['prepare']>(
		name: K,
		when: (...args: Parameters<EdytorDoc['prepare'][K]>) => Prepared | undefined
	) => {
		const own = base.prepare[name] as (...args: unknown[]) => Prepared;
		const fn = (...args: Parameters<EdytorDoc['prepare'][K]>) => when(...args) ?? own(...args);
		(prepare as Record<string, unknown>)[name] = fn;
		(lens as unknown as Record<string, unknown>)[name] = (
			...args: Parameters<EdytorDoc['prepare'][K]>
		) => base.apply(fn(...args));
	};
	type Rest<K extends keyof EdytorDoc['prepare']> =
		Parameters<EdytorDoc['prepare'][K]> extends [unknown, ...infer R] ? R : never;
	const onIt = <K extends keyof EdytorDoc['prepare']>(
		name: K,
		when: (...rest: Rest<K>) => Prepared
	) =>
		over(name, (b: unknown, ...rest: unknown[]) =>
			on(b as BlockId) ? (when as (...r: unknown[]) => Prepared)(...rest) : undefined
		);

	onIt('insertText', (_o, text, marks) =>
		text ? create([spec({ content: [{ kind: 'text', text, marks }] })]) : noop()
	);
	onIt('insertInline', (_o, atom) =>
		create([spec({ content: [{ kind: 'inline', ...atom, id: atom.id ?? id('i') }] })])
	);
	onIt('splitBlock', (_o, newId, tail) =>
		create([spec(), { id: newId, type: tail?.type ?? type(), data: tail?.data }])
	);
	onIt('setBlockType', (t) => create([spec({ type: t })]));
	onIt('patchData', (ops) => {
		const data = applyPatch({}, ops);
		return data ? create([spec({ data })]) : REFUSED;
	});
	onIt('setBlock', (value) =>
		create([spec({ ...value, type: value.type ?? type() } as Partial<BlockSpec>)])
	);
	over('insertBlocks', (dest, specs) =>
		specs.length > 0 && dest.parent === null && dest.index > 0 && active()
			? create([spec(), ...specs.map(asBlockSpec)])
			: on(dest.parent)
				? create([spec({ children: specs.map(asBlockSpec) })])
				: undefined
	);
	over('insertFlow', (target: FlowTarget, flow: Flow) =>
		'replace' in target
			? target.replace.some(on)
				? flowInto(flow, false)
				: undefined
			: 'slot' in target
				? (target.slot.parent === null || on(target.slot.parent)) && active()
					? flowInto(flow, false)
					: undefined
				: on(target.block)
					? flowInto(flow, !flow.whole)
					: undefined
	);
	for (const name of ['deleteRange', 'replaceRange'] as const)
		over(name, (from, to) => (on(from.block) || on(to.block) ? at(noop(), vid, 0) : undefined));
	for (const name of [
		'deleteText',
		'formatRange',
		'clearMarks',
		'removeInline',
		'mergeBackward',
		'mergeForward',
		'deleteBlock'
	] as const)
		onIt(name, noop);
	over('deleteBlocks', (ids) =>
		ids.some(on) ? prepare.deleteBlocks(ids.filter((i) => !on(i))) : undefined
	);

	Object.assign(lens, {
		prepare,
		virtual: () => (active() ? vid : null),
		project: () => (active() ? { children: [projected()] } : base.project()),
		childrenIds: (p: BlockId | null) => (p === null && active() ? [vid] : base.childrenIds(p)),
		childSlots: (p: BlockId | null) =>
			p === null && active() ? [{ id: vid, rank: '' }] : base.childSlots(p),
		order: () => (active() ? [vid] : base.order()),
		slotOf: (b: BlockId) => (on(b) ? { parent: null, rank: '' } : base.slotOf(b)),
		positionOf: (b: BlockId) => (on(b) ? { parent: null, index: 0 } : base.positionOf(b)),
		pathOf: (b: BlockId) => (on(b) ? [0] : base.pathOf(b)),
		isVisibleBlock: (b: BlockId) => on(b) || base.isVisibleBlock(b),
		blockTypeOf: (b: BlockId) => (on(b) ? type() : base.blockTypeOf(b)),
		blockDataOf: (b: BlockId) => (on(b) ? {} : base.blockDataOf(b)),
		blockJSON: (b: BlockId) => (on(b) ? { id: vid, type: type(), data: {} } : base.blockJSON(b)),
		blockText: (b: BlockId) => (on(b) ? '' : base.blockText(b)),
		runs: (b: BlockId) => (on(b) ? [] : base.runs(b)),
		anchorAt: (b: BlockId, offset: number, affinity: 'left' | 'right' = 'left') =>
			on(b)
				? { b: vid, a: { i: null, a: affinity === 'left' ? -1 : 0 } }
				: base.anchorAt(b, offset, affinity),
		resolveAnchor: (anchor: DocAnchor) =>
			base.resolveAnchor(anchor) ??
			(active() && anchor.a.i === null && isVirtualId(anchor.b)
				? { blockId: vid, offset: 0 }
				: null),
		onChange: (cb: (change: DocChange) => void) => {
			let shown = active() ? vid : null;
			return base.onChange((change) => {
				const now = active() ? vid : null;
				if (now === shown) return cb(change);
				const added = new Map(change.added);
				const removed = new Set(change.removed);
				const order = new Map(change.order);
				if (shown !== null) removed.add(shown);
				if (now !== null) {
					added.set(now, projected());
					order.set(null, [now]);
				}
				shown = now;
				cb({ ...change, added, removed, order });
			});
		}
	});
	return lens;
};
