import type { Edytor } from '../edytor.svelte.js';
import type { ContentRun } from '../crdt/index.js';

export type Owned = {
	owned: Record<string, string | null>;
	style: Record<string, string | null>;
	strict: boolean;
};
export type Kind = 'block' | 'text' | 'mark' | 'atom' | 'anchor' | 'preview';
export type RegistryEntry = {
	k: Kind;
	b: string;
	n?: string;
	o?: () => Owned;
	h?: { id: string; type?: string; isEmpty?: boolean };
};

const LONGHANDS: Record<string, readonly string[]> = {
	outline: ['outline-width', 'outline-style', 'outline-color'],
	'white-space': ['white-space-collapse', 'text-wrap-mode', 'text-wrap']
};
const STRONG = /[\p{L}\u200E\u200F]/u;
const RTL =
	/[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Mende_Kikakui}\p{Script=Old_Hungarian}\u200F]/u;

export const blockDir = (text: string): 'rtl' | 'ltr' | null => {
	const s = STRONG.exec(text)?.[0];
	return s === undefined ? null : RTL.test(s) ? 'rtl' : 'ltr';
};

export const ownText = (runs: readonly ContentRun[], atom = '') =>
	runs.map((r) => (r.kind === 'text' ? r.text : atom)).join('');

export const insideVoid = (edytor: Edytor, block: string) => {
	for (let id: string | null = block; id; id = edytor.facade.parentOf(id))
		if (edytor.definitionOf(edytor.cells?.get(id)?.type ?? '').void) return true;
	return false;
};

const table = (
	owned: Record<string, string | null>,
	strict = false,
	style: Record<string, string | null> = {}
): Owned => ({ owned, strict, style });

export const ownedOf = (edytor: Edytor, el: Element, e?: RegistryEntry | null): Owned | null => {
	if (el === edytor.node)
		return table({ 'data-edytor': '', contenteditable: edytor.readonly ? 'false' : 'true' });
	if (!e || e.k === 'preview') return null;
	if (e.o) return e.o();
	if (e.k === 'mark') {
		const n = e.n ?? null;
		const v = Boolean(n && edytor.marks.get(n)?.void);
		return table({
			'data-edytor-mark': n,
			'data-edytor-mark-void': v ? '' : null,
			contenteditable: v ? 'false' : null
		});
	}
	if (e.k === 'anchor')
		return table(
			{ 'data-edytor-render-anchor': '', contenteditable: 'false', 'aria-hidden': 'true' },
			true,
			{
				display: 'none'
			}
		);
	if (e.k === 'atom')
		return table(
			{
				'data-edytor-inline-block': e.h?.type ?? el.getAttribute('data-edytor-inline-block'),
				'data-edytor-id': e.h?.id ?? el.getAttribute('data-edytor-id'),
				contenteditable: 'false'
			},
			true
		);
	const v = insideVoid(edytor, e.b);
	return table(
		{
			'data-edytor-text': 'true',
			'data-edytor-id': e.h?.id ?? el.getAttribute('data-edytor-id'),
			'data-edytor-text-empty': String(e.h ? e.h.isEmpty : true),
			'data-placeholder': edytor.placeholderAt(e.b),
			contenteditable: v ? 'true' : null
		},
		true,
		{ 'white-space': 'break-spaces', outline: v ? 'none' : null }
	);
};

export const heal = (el: HTMLElement, t: Owned) => {
	let h = false;
	const st = el.style;
	for (const [k, v] of Object.entries(t.owned)) {
		if (v === null ? !el.hasAttribute(k) : el.getAttribute(k) === v) continue;
		if (v === null) el.removeAttribute(k);
		else el.setAttribute(k, v);
		h = true;
	}
	if (t.strict) {
		for (const p of [...st])
			if (
				!Object.hasOwn(t.style, p) &&
				!Object.keys(t.style).some((n) => LONGHANDS[n]?.includes(p))
			)
				(st.removeProperty(p), (h = true));
		for (const { name } of [...el.attributes])
			if (name !== 'style' && !Object.hasOwn(t.owned, name)) (el.removeAttribute(name), (h = true));
	}
	for (const [p, v] of Object.entries(t.style)) {
		const cur = st.getPropertyValue(p);
		if (v === null) {
			if (cur !== '' && (st.removeProperty(p), st.getPropertyValue(p) === '')) h = true;
		} else if (cur !== v || st.getPropertyPriority(p)) {
			st.removeProperty(p);
			st.setProperty(p, v);
			if (st.getPropertyValue(p) === v) h = true;
		}
	}
	if (el.hasAttribute('style') && !st.length) (el.removeAttribute('style'), (h = true));
	return h;
};

export const diverges = (el: HTMLElement, t: Owned) => heal(el.cloneNode(false) as HTMLElement, t);
