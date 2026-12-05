import type { Edytor } from '../edytor.svelte.js';
export { ownText } from '../crdt/parts.js';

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

const LONGHANDS: Record<string, RegExp> = {
	outline: /^outline-(width|style|color)$/,
	'white-space': /^(white-space-collapse|text-wrap(-mode)?)$/
};
const STRONG = /[\p{L}\u200E\u200F]/u;
const RTL =
	/[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Mende_Kikakui}\p{Script=Old_Hungarian}\u200F]/u;

export const blockDir = (text: string): 'rtl' | 'ltr' | null => {
	const s = STRONG.exec(text)?.[0];
	return s === undefined ? null : RTL.test(s) ? 'rtl' : 'ltr';
};

export const insideVoid = ({ facade }: Edytor, block: string) =>
	facade.isVoid(block) || facade.ancestorsOf(block).some(facade.isVoid);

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
	const attr = (k: string) => el.getAttribute(k);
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
			{ display: 'none' }
		);
	if (e.k === 'atom')
		return table(
			{
				'data-edytor-inline-block': e.h?.type ?? attr('data-edytor-inline-block'),
				'data-edytor-id': e.h?.id ?? attr('data-edytor-id'),
				contenteditable: 'false'
			},
			true
		);
	const v = insideVoid(edytor, e.b);
	return table(
		{
			'data-edytor-text': 'true',
			'data-edytor-id': e.h?.id ?? attr('data-edytor-id'),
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
		const styleKeys = Object.keys(t.style);
		for (const p of [...st])
			if (!Object.hasOwn(t.style, p) && !styleKeys.some((n) => LONGHANDS[n]?.test(p)))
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
