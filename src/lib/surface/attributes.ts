import type { Edytor } from '../edytor.svelte.js';
import type { ContentRun } from '../crdt/index.js';

export type Owned = {
	owned: Record<string, string | null>;
	style: Record<string, string | null>;
	strict: boolean;
};
export type Kind = 'block' | 'text' | 'mark' | 'atom' | 'anchor' | 'preview';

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

export const ownedOf = (
	edytor: Edytor,
	element: Element,
	entry?: {
		kind: Kind;
		block: string;
		name?: string;
		owned?: () => Owned;
		handle?: { id: string; type?: string; isEmpty?: boolean };
	} | null
): Owned | null => {
	if (element === edytor.node)
		return {
			strict: false,
			owned: { 'data-edytor': '', contenteditable: edytor.readonly ? 'false' : 'true' },
			style: {}
		};
	if (!entry || entry.kind === 'preview') return null;
	if (entry.owned) return entry.owned();
	if (entry.kind === 'mark') {
		const name = entry.name ?? null;
		const v = Boolean(name && edytor.marks.get(name)?.void);
		return {
			strict: false,
			owned: {
				'data-edytor-mark': name,
				'data-edytor-mark-void': v ? '' : null,
				contenteditable: v ? 'false' : null
			},
			style: {}
		};
	}
	if (entry.kind === 'anchor')
		return {
			strict: true,
			owned: { 'data-edytor-render-anchor': '', contenteditable: 'false', 'aria-hidden': 'true' },
			style: { display: 'none' }
		};
	if (entry.kind === 'atom') {
		const atom = entry.handle as { id: string; type?: string } | undefined;
		return {
			strict: true,
			owned: {
				'data-edytor-inline-block': atom?.type ?? element.getAttribute('data-edytor-inline-block'),
				'data-edytor-id': atom?.id ?? element.getAttribute('data-edytor-id'),
				contenteditable: 'false'
			},
			style: {}
		};
	}
	const text = entry.handle as { id: string; isEmpty?: boolean } | undefined;
	const voided = insideVoid(edytor, entry.block);
	return {
		strict: true,
		owned: {
			'data-edytor-text': 'true',
			'data-edytor-id': text?.id ?? element.getAttribute('data-edytor-id'),
			'data-edytor-text-empty': String(text ? text.isEmpty : true),
			'data-placeholder': edytor.placeholderAt(entry.block),
			contenteditable: voided ? 'true' : null
		},
		style: { 'white-space': 'break-spaces', outline: voided ? 'none' : null }
	};
};

export const heal = (el: HTMLElement, table: Owned) => {
	let healed = false;
	for (const [k, v] of Object.entries(table.owned)) {
		if (v === null ? !el.hasAttribute(k) : el.getAttribute(k) === v) continue;
		if (v === null) el.removeAttribute(k);
		else el.setAttribute(k, v);
		healed = true;
	}
	if (table.strict) {
		for (const p of Array.from(el.style))
			if (
				!Object.hasOwn(table.style, p) &&
				!Object.keys(table.style).some((n) => LONGHANDS[n]?.includes(p))
			) {
				el.style.removeProperty(p);
				healed = true;
			}
		for (const { name } of Array.from(el.attributes))
			if (name !== 'style' && !Object.hasOwn(table.owned, name)) {
				el.removeAttribute(name);
				healed = true;
			}
	}
	for (const [p, v] of Object.entries(table.style)) {
		const cur = el.style.getPropertyValue(p);
		if (v === null) {
			if (cur !== '') {
				el.style.removeProperty(p);
				if (el.style.getPropertyValue(p) === '') healed = true;
			}
		} else if (cur !== v || el.style.getPropertyPriority(p)) {
			el.style.removeProperty(p);
			el.style.setProperty(p, v);
			if (el.style.getPropertyValue(p) === v) healed = true;
		}
	}
	if (el.hasAttribute('style') && !el.style.length) {
		el.removeAttribute('style');
		healed = true;
	}
	return healed;
};

export const diverges = (el: HTMLElement, table: Owned) =>
	heal(el.cloneNode(false) as HTMLElement, table);
