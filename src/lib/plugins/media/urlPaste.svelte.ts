import type { Snippet } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { Block } from '$lib/block/block.svelte.js';
import type { PluginDefinitions, PluginOperations } from '$lib/plugins.js';
import type { SerializableContent } from '$lib/utils/json.js';
import { convertToKind, holdsNothing } from '$lib/kinds.js';
import { pastedLink } from '../richtext/richTextOperations.js';
import { safeWebUrl } from './media.js';
import { mountChrome, onPressOutside, virtualAnchor, type ChromeAnchor } from '../chrome.js';
import { inPage, listHotkeys, listPopup, optionAttachment } from '../list.svelte.js';

export type UrlPasteOffer = {
	type: string;
	icon: string;
	data: (url: string) => Record<string, SerializableContent> | null;
	created?: (block: Block, url: string) => void;
};

export type UrlPasteOption = { id: string; icon: string; offer?: UrlPasteOffer };

export type UrlPasteController = {
	readonly edytor: Edytor;
	readonly offers: UrlPasteOffer[];
	readonly popup: Attachment<HTMLElement>;
	readonly rowId: (i: number) => string;
	readonly close: () => void;
	readonly move: (step: number) => boolean;
	readonly pick: (opt?: UrlPasteOption) => void;
	readonly readonly: boolean;
	readonly listId: string;
	open: { block: string; url: string; options: UrlPasteOption[] } | null;
	index: number;
	readonly option: (i: number) => Attachment<HTMLElement>;
	readonly anchor: ChromeAnchor;
	readonly claimMenu: (m: Snippet<[UrlPasteController]> | undefined) => void;
	readonly hooks: () => PluginOperations & PluginDefinitions;
};

const createUrlPasteController = (edytor: Edytor): UrlPasteController => {
	const offers: UrlPasteOffer[] = [];
	let open = $state<{ block: string; url: string; options: UrlPasteOption[] } | null>(null);
	let index = $state(0);
	let menu: Snippet<[UrlPasteController]> | undefined;

	const rowId = (i: number) => edytor.popups.idOf(`url-paste-${i}`);
	const popup = listPopup(
		edytor,
		'url-paste',
		'listbox',
		(node) => open && { active: inPage(node, rowId(index)) }
	);
	const close = () => {
		if (open) open = null;
	};
	const move = (step: number) => {
		const c = open?.options.length ?? 0;
		if (c) index = (index + step + c) % c;
		return c > 0;
	};
	const pick = (opt: UrlPasteOption | undefined = open?.options[index]) => {
		const cur = open;
		close();
		const offer = opt?.offer;
		if (!cur || !offer) return;
		const b = edytor.idToBlock.get(cur.block);
		const data = offer.data(cur.url);
		if (!b?.isInTree || !b.convertible || !data) return;
		const converted =
			convertToKind(
				edytor,
				b,
				{ value: { type: offer.type, data, content: [] }, replaces: false },
				true
			) && edytor.idToBlock.get(b.id);
		if (converted) offer.created?.(converted, cur.url);
	};
	const line = () => {
		const b = open && edytor.idToBlock.get(open.block);
		return b ? (b.firstText?.node ?? b.node) : undefined;
	};

	const paste: NonNullable<PluginOperations['onPaste']> = ({ e, prevent }) => {
		const { selection } = edytor;
		const { projection } = selection;
		if (
			selection.value.kind !== 'text' ||
			!projection.isCollapsed ||
			projection.islandRoot !== null ||
			projection.voidRoot !== null
		)
			return;
		const { startText: text } = selection.textRange();
		const block = text?.parent;
		if (!block?.convertible || !text || !holdsNothing(edytor, block)) return;
		const url = safeWebUrl(pastedLink(e.clipboardData?.getData('text/plain')));
		const options: UrlPasteOption[] = url
			? [
					{ id: 'link', icon: '🔗' },
					...offers.flatMap((o) => (o.data(url) ? [{ id: o.type, icon: o.icon, offer: o }] : []))
				]
			: [];
		if (!url || options.length < 2) return;
		prevent(() => {
			close();
			const marks: Record<string, SerializableContent> = edytor.marks.has('link')
				? { link: { href: url } }
				: {};
			edytor.dispatcher.run('insertFromPaste', () => {
				edytor.insertText(block.id, text.segStart, url, marks);
				edytor.dispatcher.caretIn(edytor.idToBlock.get(block.id)?.firstText, url.length);
			});
			if (edytor.dispatcher.last?.status !== 'applied') return;
			open = { block: block.id, url, options };
			index = 0;
			edytor.overlay.invalidate();
		});
	};

	const api: UrlPasteController = {
		edytor,
		offers,
		popup,
		rowId,
		close,
		move,
		pick,
		get readonly() {
			return edytor.readonly;
		},
		get listId() {
			return edytor.popups.idOf('url-paste');
		},
		get open() {
			return open;
		},
		set open(v) {
			open = v;
		},
		get index() {
			return index;
		},
		set index(v) {
			index = v;
		},
		option: (i: number): Attachment<HTMLElement> =>
			optionAttachment(rowId(i), 'option', i === index),
		anchor: virtualAnchor(
			() => line()?.getBoundingClientRect(),
			() => line()
		),
		claimMenu: (m: Snippet<[UrlPasteController]> | undefined) => {
			menu ??= m;
		},
		hooks: (): PluginOperations & PluginDefinitions => ({
			onPaste: paste,
			hotkeys: listHotkeys(() => open !== null && { move, pick: () => pick(), close }),
			onAfterOperation: close,
			onSelectionChange: () => {
				const { value, projection } = edytor.selection;
				if (
					open &&
					!(
						value.kind === 'text' &&
						projection.isCollapsed &&
						projection.start?.block === open.block &&
						projection.start.offset === open.url.length
					)
				)
					close();
			},
			onEdytorAttached: ({ node }) => {
				const offPress = onPressOutside(
					edytor,
					node.ownerDocument,
					'[data-edytor-url-paste-host]',
					close
				);
				const unmount = mountChrome(
					edytor,
					menu,
					api,
					() => open,
					{
						name: 'edytor-url-paste-host',
						zIndex: 50,
						measure: () => (open && !edytor.idToBlock.get(open.block)?.isInTree ? close : undefined)
					},
					close
				);
				return () => {
					offPress();
					unmount();
					close();
				};
			}
		})
	};
	return api;
};

const controllers = new WeakMap<Edytor, UrlPasteController>();

export const urlPaste = (
	edytor: Edytor,
	offer: UrlPasteOffer,
	menu?: Snippet<[UrlPasteController]>
): PluginOperations & PluginDefinitions => {
	const known = controllers.get(edytor);
	if (known) {
		if (!known.offers.some(({ type }) => type === offer.type)) known.offers.push(offer);
		known.claimMenu(menu);
		return {};
	}
	const controller = createUrlPasteController(edytor);
	controllers.set(edytor, controller);
	controller.offers.push(offer);
	controller.claimMenu(menu);
	return controller.hooks();
};
