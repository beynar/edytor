import type { BlockId, BlockSpec, DocChange, ProjectedBlock } from '../crdt/index.js';
import type { DocAnchor, DocFacade, EdytorDoc, Prepared } from '../crdt/edytor-doc.js';
import { placedEnd, type Flow, type FlowTarget } from '../crdt/flow.js';
import { applyDataPatches as applyPatch } from '../utils/dataPatch.js';
import { REFUSED } from '../crdt/doc/plan.js';
import { id } from '../utils.js';
import { asBlockSpec } from '../utils/json.js';

export const isVirtualId = (value: string): boolean => value.startsWith('v_');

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
	const spec = (extra?: Partial<BlockSpec>): BlockSpec => ({ id: vid, type: type(), ...extra });
	const projected = (): ProjectedBlock => ({ id: vid, type: type(), content: [], children: [] });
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
	const onIt = (name: keyof EdytorDoc['prepare'], when: (...rest: any[]) => Prepared) =>
		over(name, ((b: BlockId, ...rest: any[]) => (on(b) ? when(...rest) : undefined)) as never);
	const one = (extra?: Partial<BlockSpec>) => create([spec(extra)]);

	onIt('insertText', (_o, text, marks) =>
		text ? one({ content: [{ kind: 'text', text, marks }] }) : noop()
	);
	onIt('insertInline', (_o, atom) =>
		one({ content: [{ kind: 'inline', ...atom, id: atom.id ?? id('i') }] })
	);
	onIt('splitBlock', (_o, newId, tail) =>
		create([spec(), { id: newId, type: tail?.type ?? type(), data: tail?.data }])
	);
	onIt('setBlockType', (t) => one({ type: t }));
	onIt('patchData', (ops) => {
		const data = applyPatch({}, ops);
		return data ? one({ data }) : REFUSED;
	});
	onIt('setBlock', (value) => one({ ...value, type: value.type ?? type() }));
	over('insertBlocks', (dest, specs) =>
		specs.length > 0 && dest.parent === null && dest.index > 0 && active()
			? create([spec(), ...specs.map(asBlockSpec)])
			: on(dest.parent)
				? one({ children: specs.map(asBlockSpec) })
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
	const onRange = (from: { block: BlockId }, to: { block: BlockId }) =>
		on(from.block) || on(to.block) ? at(noop(), vid, 0) : undefined;
	over('deleteRange', onRange);
	over('replaceRange', onRange);
	for (const name of 'deleteText formatRange clearMarks removeInline mergeBackward mergeForward deleteBlock'.split(
		' '
	) as (keyof EdytorDoc['prepare'])[])
		onIt(name, noop);
	over('deleteBlocks', (ids) =>
		ids.some(on) ? prepare.deleteBlocks(ids.filter((i) => !on(i))) : undefined
	);

	const reads: Record<string, (...args: any[]) => unknown> = {
		slotOf: () => ({ parent: null, rank: '' }),
		positionOf: () => ({ parent: null, index: 0 }),
		pathOf: () => [0],
		isVisibleBlock: () => true,
		blockTypeOf: type,
		blockDataOf: () => ({}),
		blockJSON: () => ({ id: vid, type: type(), data: {} }),
		blockText: () => '',
		runs: () => [],
		anchorAt: (_b: BlockId, _o: number, affinity: 'left' | 'right' = 'left') => ({
			b: vid,
			a: { i: null, a: affinity === 'left' ? -1 : 0 }
		})
	};
	for (const [k, v] of Object.entries(reads)) {
		const own = (base as unknown as Record<string, (...a: any[]) => unknown>)[k]!;
		(lens as unknown as Record<string, unknown>)[k] = (b: BlockId, ...a: any[]) =>
			on(b) ? v(b, ...a) : own(b, ...a);
	}

	Object.assign(lens, {
		prepare,
		virtual: () => (active() ? vid : null),
		project: () => (active() ? { children: [projected()] } : base.project()),
		childrenIds: (p: BlockId | null) => (p === null && active() ? [vid] : base.childrenIds(p)),
		childSlots: (p: BlockId | null) =>
			p === null && active() ? [{ id: vid, rank: '' }] : base.childSlots(p),
		order: () => (active() ? [vid] : base.order()),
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
				if (now !== null) (added.set(now, projected()), order.set(null, [now]));
				shown = now;
				cb({ ...change, added, removed, order });
			});
		}
	});
	return lens;
};
