<script lang="ts">
	import { mount, unmount } from 'svelte';
	import {
		attachBlockDnd,
		attachMarquee,
		canMergeTableCells,
		canSplitTableCell,
		caret,
		cellRect,
		createBlockHandlesController,
		createBlockMenuController,
		createFindController,
		createSlashMenuController,
		createToolbarController,
		embedSourceOf,
		findControllerOf,
		getTriggerController,
		isMediaUploading,
		mediaUploaderOf,
		onUrlPaste,
		rangeSelection,
		safeImageSrc,
		safeMediaSrc,
		safeWebUrl,
		useEdytor,
		type BlockHandlesController,
		type BlockId,
		type BlockMenuController,
		type ChangeReport,
		type CommentsController,
		type CommentsState,
		type Editor,
		type FindController,
		type MediaPluginOptions,
		type MentionItem,
		type PageLinkItem,
		type Selection,
		type SlashItem,
		type SlashMenuController,
		type ToolbarController,
		type TriggerController
	} from 'edytor';
	import BlockHandle from './BlockHandle.svelte';
	import BlockMenu from './BlockMenu.svelte';
	import CalloutIcons from './CalloutIcons.svelte';
	import CodeHeader from './CodeHeader.svelte';
	import CommentCard from './CommentCard.svelte';
	import CommentsHeader from './CommentsHeader.svelte';
	import EquationPanel from './EquationPanel.svelte';
	import FindBar from './FindBar.svelte';
	import ImageToolbar from './ImageToolbar.svelte';
	import LanguageMenu from './LanguageMenu.svelte';
	import LinkCard from './LinkCard.svelte';
	import MediaEmpty, { type MediaEmptyKind } from './MediaEmpty.svelte';
	import MentionMenu from './MentionMenu.svelte';
	import PageLinkMenu from './PageLinkMenu.svelte';
	import SlashMenu from './SlashMenu.svelte';
	import SuggestionBar, { type BarSuggestion } from './SuggestionBar.svelte';
	import TableChrome from './TableChrome.svelte';
	import Toolbar from './Toolbar.svelte';
	import UrlPasteMenu, { type UrlPasteOption } from './UrlPasteMenu.svelte';
	import { float, virtualAnchor } from './float.js';
	import { defaultSlashItems } from './plugins.js';

	type ReviewStateLike = {
		readonly suggesting: boolean;
		readonly items: readonly BarSuggestion[];
	};
	type ReviewControllerLike = {
		readonly state: ReviewStateLike;
		accept(id: string): boolean;
		reject(id: string): boolean;
		canAccept?(id?: string): boolean;
		canReject?(id?: string): boolean;
		subscribe(fn: (s: ReviewStateLike) => void): () => void;
	};

	/**
	 * All-in-one Notion-style chrome for Edytor v9.
	 *
	 * Render inside `<Edytor>` (resolving the `Editor` via `useEdytor()`) or pass
	 * an explicit `editor` prop. Automatically attaches headless v9 controllers
	 * for the selection toolbar, slash menu, block handles, block menu, find &
	 * replace, drag-and-drop, marquee selection, mentions, page links, comments,
	 * and suggestions.
	 */
	let {
		editor: editorProp,
		host: hostProp = null,
		toolbar = true,
		slashMenu = true,
		blockHandles = true,
		blockMenu = true,
		find = true,
		dnd = true,
		marquee = true,
		mentions = true,
		pageLinks = true,
		comments = null,
		suggestions = null,
		readonly = false,
		upload
	}: {
		editor?: Editor;
		host?: HTMLElement | null;
		toolbar?: boolean;
		slashMenu?: boolean | readonly SlashItem[];
		blockHandles?: boolean;
		blockMenu?: boolean;
		find?: boolean;
		dnd?: boolean;
		marquee?: boolean | { container?: HTMLElement | string; threshold?: number };
		mentions?: boolean | TriggerController<MentionItem>;
		pageLinks?: boolean | TriggerController<PageLinkItem>;
		comments?: CommentsController | null;
		suggestions?: ReviewControllerLike | null;
		readonly?: boolean;
		upload?: MediaPluginOptions['upload'];
	} = $props();

	let contextEditor: Editor | undefined;
	try {
		contextEditor = useEdytor();
	} catch {
		contextEditor = undefined;
	}

	const ed = $derived(editorProp ?? contextEditor);
	let probeEl = $state<HTMLElement | null>(null);
	let discoveredHost = $state<HTMLElement | null>(null);
	let liveAnnouncement = $state('');

	$effect(() => {
		const el = hostProp ?? discoveredHost;
		const e = ed;
		if (!el || !e) return;
		const kindName = (t: string) =>
			t === 'paragraph' ? 'Text' : t[0] ? t[0].toUpperCase() + t.slice(1) : 'Block';
		const onKey = (ev: KeyboardEvent) => {
			if (
				(ev.metaKey || ev.ctrlKey) &&
				ev.shiftKey &&
				(ev.key === 'ArrowUp' || ev.key === 'ArrowDown')
			) {
				const sel = e.selection;
				const id = sel?.kind === 'range' ? sel.anchor.block : sel?.ids[0];
				const blk = id ? e.doc.block(id) : undefined;
				if (!blk) return;
				const dir = ev.key === 'ArrowUp' ? 'up' : 'down';
				queueMicrotask(() => {
					liveAnnouncement = `Moved ${kindName(blk.type)} block ${dir}`;
				});
			}
		};
		el.addEventListener('keydown', onKey, true);
		return () => el.removeEventListener('keydown', onKey, true);
	});

	$effect(() => {
		if (hostProp || !probeEl) {
			discoveredHost = null;
			return;
		}
		let prev: Element | null = probeEl.previousElementSibling;
		while (prev) {
			if (prev.hasAttribute('data-edytor')) {
				discoveredHost = prev as HTMLElement;
				return;
			}
			const inner = prev.querySelector('[data-edytor]') as HTMLElement | null;
			if (inner) {
				discoveredHost = inner;
				return;
			}
			prev = prev.previousElementSibling;
		}
		const fallback = probeEl.parentElement?.querySelector('[data-edytor]') as HTMLElement | null;
		discoveredHost = fallback;
	});

	const hostEl = $derived(hostProp ?? discoveredHost);
	let editorReadonly = $state(false);
	$effect(() => {
		const editor = ed;
		if (!editor) {
			editorReadonly = false;
			return;
		}
		editorReadonly = editor.readonly;
		return editor.subscribe(() => {
			if (editorReadonly !== editor.readonly) editorReadonly = editor.readonly;
		});
	});
	const isReadonly = $derived(readonly || editorReadonly);

	const contentOf = (root: HTMLElement, id: BlockId): HTMLElement | undefined => {
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
		const blockEl = root.querySelector(`[data-edytor-block="${safeId}"]`);
		if (!blockEl) return undefined;
		for (const el of blockEl.querySelectorAll('[data-edytor-content]')) {
			if (el.closest('[data-edytor-block]') === blockEl) return el as HTMLElement;
		}
		return undefined;
	};

	// ── Toolbar controller ─────────────────────────────────────────────────
	let toolbarCtrl = $state.raw<ToolbarController | null>(null);
	$effect(() => {
		if (!ed || !toolbar) {
			toolbarCtrl = null;
			return;
		}
		const ctrl = createToolbarController(ed);
		toolbarCtrl = ctrl;
		return () => {
			ctrl.destroy();
			toolbarCtrl = null;
		};
	});

	// ── Slash menu controller (+ searchable insert mode from BlockHandle `+`) ──
	let slashCtrl = $state.raw<SlashMenuController | null>(null);
	let slashSearchable = $state(false);
	let slashInsertAnchor = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!ed || !slashMenu) {
			slashCtrl = null;
			slashSearchable = false;
			slashInsertAnchor = null;
			return;
		}
		const items = Array.isArray(slashMenu) ? slashMenu : defaultSlashItems();
		const ctrl = createSlashMenuController(ed, items);
		slashCtrl = ctrl;
		const offSlash = ctrl.subscribe((s) => {
			if (!s.open) {
				slashSearchable = false;
				slashInsertAnchor = null;
			}
		});
		return () => {
			offSlash();
			ctrl.destroy();
			slashCtrl = null;
			slashSearchable = false;
			slashInsertAnchor = null;
		};
	});

	const openPlusInsertMenu = (blockId: BlockId, event: MouseEvent) => {
		const ctrl = slashCtrl;
		if (!ctrl?.openInsert || isReadonly) return;
		const root = hostEl;
		const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(blockId) : blockId;
		const blockEl =
			(root?.querySelector(`[data-edytor-block="${safeId}"]`) as HTMLElement | null) ??
			(event.currentTarget as HTMLElement | null);
		slashSearchable = true;
		slashInsertAnchor = blockEl;
		ctrl.openInsert(blockId, event.altKey ? 'before' : 'after');
	};

	// ── Block handles controller & hover tracking ──────────────────────────
	let handlesCtrl = $state.raw<BlockHandlesController | null>(null);
	$effect(() => {
		if (!ed || !blockHandles) {
			handlesCtrl = null;
			return;
		}
		const ctrl = createBlockHandlesController(ed);
		handlesCtrl = ctrl;
		return () => {
			ctrl.destroy();
			handlesCtrl = null;
		};
	});

	// ── Block menu controller & handle locking ─────────────────────────────
	let blockMenuCtrl = $state.raw<BlockMenuController | null>(null);
	let blockMenuOpen = $state(false);
	let blockMenuBlockId = $state<BlockId | null>(null);
	$effect(() => {
		if (!ed || !blockMenu) {
			blockMenuCtrl = null;
			blockMenuOpen = false;
			blockMenuBlockId = null;
			return;
		}
		const ctrl = createBlockMenuController(ed, {
			editorHost: () => hostEl,
			focusReturn: 'document'
		});
		blockMenuCtrl = ctrl;
		blockMenuOpen = ctrl.state.isOpen;
		blockMenuBlockId = ctrl.state.blockId;
		const off = ctrl.subscribe((next) => {
			blockMenuOpen = next.isOpen;
			blockMenuBlockId = next.blockId;
		});
		return () => {
			off();
			ctrl.destroy();
			blockMenuCtrl = null;
			blockMenuOpen = false;
			blockMenuBlockId = null;
		};
	});

	// Track active block drag on `hostEl` so handles freeze & hide cleanly during DnD.
	let dndActive = $state(false);
	$effect(() => {
		const root = hostEl;
		if (!root) {
			dndActive = false;
			return;
		}
		dndActive = root.hasAttribute('data-edytor-dnd-active');
		const mo = new MutationObserver(() => {
			dndActive = root.hasAttribute('data-edytor-dnd-active');
		});
		mo.observe(root, { attributes: true, attributeFilter: ['data-edytor-dnd-active'] });
		return () => {
			mo.disconnect();
			dndActive = false;
		};
	});

	// Resolve hover target block: never attach block handles to internal tableCell/tableRow/column wrappers,
	// and descend into nested child blocks whose vertical band matches `clientY` so sliding left across
	// a parent's indent gutter (toggle/bullet/callout) to reach a child's `+ ⋮⋮` handle never jumps to the parent.
	const resolveHandleTarget = (
		el: HTMLElement | null,
		root: HTMLElement,
		clientY: number
	): BlockId | null => {
		let cur = el?.closest('[data-edytor-block]') as HTMLElement | null;
		while (cur && root.contains(cur)) {
			const id = cur.getAttribute('data-edytor-block');
			const type = id ? ed?.doc.block(id)?.type : undefined;
			if (type === 'tableCell' || type === 'tableRow') {
				cur = cur.parentElement?.closest('[data-edytor-block]') as HTMLElement | null;
				continue;
			}
			if (type === 'column' || type === 'columns') {
				return null;
			}
			let best: HTMLElement = cur;
			for (;;) {
				const bId = best.getAttribute('data-edytor-block');
				const bType = bId ? ed?.doc.block(bId)?.type : undefined;
				if (bType === 'table' || bType === 'columns') break;
				const kidsWrap = best.querySelector(
					':scope > [data-edytor-children]'
				) as HTMLElement | null;
				if (!kidsWrap) break;
				let matchedKid: HTMLElement | null = null;
				for (const kid of kidsWrap.children) {
					if (!(kid instanceof HTMLElement) || !kid.hasAttribute('data-edytor-block')) continue;
					const kr = kid.getBoundingClientRect();
					if (kr.height > 0 && clientY >= kr.top && clientY <= kr.bottom) {
						matchedKid = kid;
						break;
					}
				}
				if (!matchedKid) break;
				best = matchedKid;
			}
			return best.getAttribute('data-edytor-block');
		}
		return null;
	};

	const resolveGutterBlock = (root: HTMLElement, clientY: number): BlockId | null => {
		const children = root.children;
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (!(child instanceof HTMLElement) || !child.hasAttribute('data-edytor-block')) continue;
			const r = child.getBoundingClientRect();
			if (r.height > 0 && clientY >= r.top - 4 && clientY <= r.bottom + 4) {
				const type = ed?.doc.block(child.getAttribute('data-edytor-block') ?? '')?.type;
				if (type === 'columns') {
					const firstCol = child.querySelector('[data-edytor-column]') as HTMLElement | null;
					const colKids = firstCol?.querySelector(':scope > [data-edytor-children]');
					if (colKids) {
						for (const k of colKids.children) {
							if (!(k instanceof HTMLElement) || !k.hasAttribute('data-edytor-block')) continue;
							const kr = k.getBoundingClientRect();
							if (kr.height > 0 && clientY >= kr.top - 4 && clientY <= kr.bottom + 4) {
								return resolveHandleTarget(k, root, clientY);
							}
						}
					}
					return null;
				}
				return resolveHandleTarget(child, root, clientY);
			}
		}
		return null;
	};

	let noHover = $state(false);
	$effect(() => {
		const win = hostEl?.ownerDocument.defaultView;
		if (!win?.matchMedia) {
			noHover = false;
			return;
		}
		const mq = win.matchMedia('(hover: none)');
		noHover = mq.matches;
		const onChange = (event: MediaQueryListEvent) => {
			noHover = event.matches;
		};
		mq.addEventListener?.('change', onChange);
		return () => mq.removeEventListener?.('change', onChange);
	});

	let handleHovering = $state(false);
	let handleCloseTimer: ReturnType<typeof setTimeout> | null = null;
	const cancelHandleClose = () => {
		if (handleCloseTimer !== null) {
			clearTimeout(handleCloseTimer);
			handleCloseTimer = null;
		}
	};
	const scheduleHandleClose = () => {
		if (handleCloseTimer !== null) return;
		handleCloseTimer = setTimeout(() => {
			handleCloseTimer = null;
			if (!blockMenuOpen) {
				handleHovering = false;
				handlesCtrl?.hover(null);
			}
		}, 150);
	};

	$effect(() => {
		const ctrl = handlesCtrl;
		const root = hostEl;
		if (!ctrl || !root || noHover) {
			cancelHandleClose();
			handleHovering = false;
			ctrl?.hover(null);
			return;
		}
		const doc = root.ownerDocument;
		const onMove = (event: PointerEvent) => {
			if (event.pointerType === 'touch') return;
			// Never move the block handle while a block menu is open or a block drag is active.
			if (blockMenuOpen || dndActive) return;
			if (!(event.target instanceof Node)) {
				scheduleHandleClose();
				return;
			}
			const el =
				event.target.nodeType === 1 ? (event.target as HTMLElement) : event.target.parentElement;
			if (el?.closest('[data-edytor-block-handle-host]')) {
				cancelHandleClose();
				handleHovering = true;
				return;
			}
			if (el && root.contains(el)) {
				const id = resolveHandleTarget(el, root, event.clientY);
				if (id) {
					cancelHandleClose();
					handleHovering = true;
					ctrl.hover(id);
					return;
				}
			}
			// Keep handle reachable when the pointer moves in the left gutter beside a block (like edytor.dev / Notion).
			const rr = root.getBoundingClientRect();
			if (
				event.clientX >= rr.left - 72 &&
				event.clientX <= rr.left + 8 &&
				event.clientY >= rr.top &&
				event.clientY <= rr.bottom
			) {
				const id = resolveGutterBlock(root, event.clientY);
				if (id) {
					cancelHandleClose();
					handleHovering = true;
					ctrl.hover(id);
					return;
				}
			}
			scheduleHandleClose();
		};
		const onLeave = () => {
			if (!blockMenuOpen) scheduleHandleClose();
		};
		doc.addEventListener('pointermove', onMove, { passive: true });
		doc.addEventListener('pointerleave', onLeave);
		return () => {
			cancelHandleClose();
			doc.removeEventListener('pointermove', onMove);
			doc.removeEventListener('pointerleave', onLeave);
		};
	});

	// Anchor BlockMenu directly to the opened block's left gutter so hovering other blocks never moves it.
	const blockMenuAnchor = $derived.by(() => {
		const id = blockMenuBlockId;
		const root = hostEl;
		if (!id || !root) return null;
		return virtualAnchor(() => {
			const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
			const blockEl = root.querySelector(`[data-edytor-block="${safeId}"]`) as HTMLElement | null;
			if (!blockEl) return null;
			const r = blockEl.getBoundingClientRect();
			const bType = blockEl.getAttribute('data-edytor-type');
			const content =
				bType !== 'code' && bType !== 'image' && bType !== 'equation' && bType !== 'table'
					? (blockEl.querySelector(':scope > [data-edytor-content]') as HTMLElement | null)
					: null;
			const cr = content ? (content.getClientRects()[0] ?? content.getBoundingClientRect()) : null;
			const centerY =
				cr && cr.height > 0
					? cr.top + Math.min(cr.height, 44) / 2
					: r.top + Math.min(r.height, 28) / 2;
			const left = r.left - 22;
			return {
				top: centerY - 12,
				left,
				right: left + 18,
				bottom: centerY + 12,
				width: 18,
				height: 24
			};
		});
	});

	const openBlockMenu = (blockId: BlockId, trigger: HTMLElement) => {
		if (!blockMenuCtrl) return;
		if (blockMenuCtrl.isOpen && blockMenuCtrl.blockId === blockId) {
			blockMenuCtrl.close('action');
			return;
		}
		blockMenuCtrl.open(blockId, trigger);
	};

	// ── Find & Replace controller + highlights ─────────────────────────────
	let findCtrl = $state.raw<FindController | null>(null);
	$effect(() => {
		if (!ed || !find) {
			findCtrl = null;
			return;
		}
		const existing = findControllerOf(ed);
		const owned = !existing;
		const ctrl = existing ?? createFindController(ed);
		findCtrl = ctrl;
		return () => {
			if (owned) ctrl.destroy();
			findCtrl = null;
		};
	});

	$effect(() => {
		const ctrl = findCtrl;
		const root = hostEl;
		if (!ctrl || !root) return;
		return ctrl.mountHighlights(root, (id) => contentOf(root, id));
	});

	// ── Block DnD ──────────────────────────────────────────────────────────
	$effect(() => {
		if (!ed || !hostEl || !dnd) return;
		const handle = attachBlockDnd(ed, hostEl);
		return () => handle.destroy();
	});

	// ── Marquee selection ──────────────────────────────────────────────────
	$effect(() => {
		if (!ed || !hostEl || !marquee) return;
		let container: HTMLElement | undefined;
		let threshold: number | undefined;
		if (typeof marquee === 'object') {
			threshold = marquee.threshold;
			if (typeof marquee.container === 'string') {
				container =
					(hostEl.closest(marquee.container) as HTMLElement | null) ??
					(hostEl.ownerDocument.querySelector(marquee.container) as HTMLElement | null) ??
					undefined;
			} else {
				container = marquee.container;
			}
		}
		const handle = attachMarquee(ed, hostEl, { container, threshold });
		return () => handle.destroy();
	});

	// ── Mention & page link trigger controllers ────────────────────────────
	const mentionCtrl = $derived.by(() => {
		if (!ed || !mentions) return null;
		if (typeof mentions === 'object') return mentions;
		return getTriggerController<MentionItem>(ed, '@') ?? null;
	});

	const pageLinkCtrl = $derived.by(() => {
		if (!ed || !pageLinks) return null;
		if (typeof pageLinks === 'object') return pageLinks;
		return getTriggerController<PageLinkItem>(ed, '[[') ?? null;
	});

	// ── Callout icon picker state ──────────────────────────────────────────
	let calloutPicker = $state<{ blockId: BlockId; anchor: HTMLElement } | null>(null);
	$effect(() => {
		const root = hostEl;
		if (!root) return;
		const onCalloutIcon = (event: Event) => {
			const detail = (event as CustomEvent<{ blockId?: BlockId; anchor?: HTMLElement }>).detail;
			if (!detail?.blockId || !detail.anchor) return;
			if (calloutPicker?.blockId === detail.blockId) {
				calloutPicker = null;
			} else {
				calloutPicker = { blockId: detail.blockId, anchor: detail.anchor };
			}
		};
		const onDocDown = (event: MouseEvent) => {
			if (!calloutPicker) return;
			const t = event.target as HTMLElement | null;
			if (t?.closest('.callout-icons') || t?.closest('[data-edytor-callout-icon]')) return;
			calloutPicker = null;
		};
		root.addEventListener('edytor:callout-icon', onCalloutIcon);
		root.ownerDocument.addEventListener('mousedown', onDocDown);
		return () => {
			root.removeEventListener('edytor:callout-icon', onCalloutIcon);
			root.ownerDocument.removeEventListener('mousedown', onDocDown);
		};
	});

	// ── Equation panel state (block & inline equations) ───────────────────
	let equationTarget = $state<{
		blockId: BlockId;
		atomId?: string;
		display: boolean;
		expression: string;
		anchor: HTMLElement;
		createdEmpty?: boolean;
		edited?: boolean;
	} | null>(null);

	const resolveEquationAnchor = (
		root: HTMLElement | null,
		blockId: BlockId,
		atomId?: string
	): HTMLElement | null => {
		if (!root) return null;
		const escBlock = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(blockId) : blockId;
		if (atomId) {
			const escAtom = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(atomId) : atomId;
			const atomEl = root.querySelector(
				`[data-edytor-block="${escBlock}"] [data-edytor-atom="${escAtom}"]`
			) as HTMLElement | null;
			return (
				(atomEl?.matches('[data-edytor-inline-equation]')
					? atomEl
					: (atomEl?.querySelector('[data-edytor-inline-equation]') as HTMLElement | null)) ??
				atomEl
			);
		}
		return (
			(root.querySelector(
				`[data-edytor-block="${escBlock}"] [data-edytor-equation]`
			) as HTMLElement | null) ??
			(root.querySelector(`[data-edytor-block="${escBlock}"]`) as HTMLElement | null)
		);
	};

	const eqTargetKey = $derived(
		equationTarget ? `${equationTarget.blockId}\0${equationTarget.atomId ?? ''}` : null
	);
	const equationAnchor = $derived.by(() => {
		const key = eqTargetKey;
		const root = hostEl;
		if (!key || !root) return null;
		const sep = key.indexOf('\0');
		const blockId = key.slice(0, sep);
		const atomId = key.slice(sep + 1) || undefined;
		return virtualAnchor(() => {
			const el = resolveEquationAnchor(root, blockId, atomId);
			return el ? el.getBoundingClientRect() : null;
		});
	});

	const updateInlineEquation = (blockId: BlockId, atomId: string, tex: string) => {
		if (!ed) return;
		const blk = ed.doc.block(blockId);
		if (!blk) return;
		let offset = 0;
		for (const run of blk.runs) {
			if ('atom' in run && run.id === atomId) {
				if (equationTarget?.atomId === atomId) equationTarget.edited = true;
				ed.transact((tx) => {
					tx.splice(blockId, offset, 1, { id: atomId, type: run.type, data: { ...run.data, tex } });
				});
				const fresh = resolveEquationAnchor(hostEl, blockId, atomId);
				if (fresh && equationTarget?.atomId === atomId && equationTarget.anchor !== fresh) {
					equationTarget.anchor = fresh;
				}
				return;
			}
			offset += 'atom' in run ? 1 : run.text.length;
		}
	};

	const closeEquationPanel = (restoreFocus = false) => {
		const target = equationTarget;
		if (target?.atomId && !target.expression.trim() && ed) {
			if (target.createdEmpty && !target.edited) {
				ed.undo();
			} else {
				const blk = ed.doc.block(target.blockId);
				let offset = 0;
				for (const run of blk?.runs ?? []) {
					if ('atom' in run && run.id === target.atomId) {
						ed.transact((tx) => {
							tx.splice(target.blockId, offset, 1);
							tx.select(caret(target.blockId, offset));
						});
						break;
					}
					offset += 'atom' in run ? 1 : run.text.length;
				}
			}
		}
		equationTarget = null;
		if (restoreFocus) hostEl?.focus({ preventScroll: true });
	};

	const openEquationTarget = (blockId: BlockId, atomId?: string, createdEmpty = false): boolean => {
		const editor = ed;
		const root = hostEl;
		if (!editor || !root || isReadonly) return false;
		if (
			equationTarget &&
			(equationTarget.blockId !== blockId || equationTarget.atomId !== atomId)
		) {
			closeEquationPanel(false);
		}
		if (atomId) {
			const inlineEl = resolveEquationAnchor(root, blockId, atomId);
			if (!inlineEl) return false;
			const expr = inlineEl.getAttribute('data-tex') ?? '';
			equationTarget = {
				blockId,
				atomId,
				display: false,
				expression: expr,
				anchor: inlineEl,
				createdEmpty: createdEmpty && !expr.trim(),
				edited: false
			};
			return true;
		}
		const blk = editor.doc.block(blockId);
		if (blk?.type !== 'equation') return false;
		const anchor = resolveEquationAnchor(root, blockId);
		if (!anchor) return false;
		const expr =
			typeof blk.data?.tex === 'string'
				? blk.data.tex
				: typeof blk.data?.expression === 'string'
					? blk.data.expression
					: '';
		equationTarget = { blockId, display: true, expression: expr, anchor };
		return true;
	};

	$effect(() => {
		const anchor = equationTarget?.anchor ?? null;
		if (!anchor) return;
		anchor.setAttribute('data-editing', 'true');
		return () => anchor.removeAttribute('data-editing');
	});

	$effect(() => {
		const root = hostEl;
		const editor = ed;
		if (!root || !editor || isReadonly) {
			equationTarget = null;
			return;
		}
		const onClick = (event: MouseEvent) => {
			const t = event.target as HTMLElement | null;
			if (!t) return;
			const inlineEl = t.closest('[data-edytor-inline-equation]') as HTMLElement | null;
			if (inlineEl && root.contains(inlineEl)) {
				const blockEl = inlineEl.closest('[data-edytor-block]') as HTMLElement | null;
				const atomEl = inlineEl.closest('[data-edytor-atom]') as HTMLElement | null;
				const blockId = blockEl?.getAttribute('data-edytor-block');
				const atomId = atomEl?.getAttribute('data-edytor-atom') ?? undefined;
				if (blockId && atomId) {
					openEquationTarget(blockId, atomId, false);
					return;
				}
			}
			const eqEl = t.closest('[data-edytor-equation]') as HTMLElement | null;
			if (eqEl && root.contains(eqEl)) {
				const blockEl = eqEl.closest('[data-edytor-block]') as HTMLElement | null;
				const blockId = blockEl?.getAttribute('data-edytor-block');
				if (blockId) openEquationTarget(blockId);
			}
		};
		const onOpenEquation = (event: Event) => {
			const detail = (event as CustomEvent<{ blockId?: BlockId; atomId?: string }>).detail;
			if (detail?.blockId && openEquationTarget(detail.blockId, detail.atomId, true)) {
				event.preventDefault();
			}
		};
		const onOpenBlockMenu = (event: Event) => {
			if (!blockMenuCtrl) return;
			const detail = (event as CustomEvent<{ blockId?: BlockId }>).detail;
			const id =
				detail?.blockId ??
				(editor.selection?.kind === 'range'
					? editor.selection.focus.block
					: editor.selection?.ids[0]);
			if (!id || !editor.doc.block(id)) return;
			const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
			const blockEl = root.querySelector(`[data-edytor-block="${esc}"]`) as HTMLElement | null;
			blockMenuCtrl.open(id, blockEl);
		};
		const onDocDown = (event: MouseEvent) => {
			if (!equationTarget) return;
			const t = event.target as HTMLElement | null;
			if (
				t?.closest('[data-edytor-equation-editor]') ||
				t?.closest('[data-edytor-equation]') ||
				t?.closest('[data-edytor-inline-equation]')
			) {
				return;
			}
			closeEquationPanel(false);
		};
		root.addEventListener('click', onClick);
		root.addEventListener('edytor:open-equation', onOpenEquation);
		root.addEventListener('edytor:open-block-menu', onOpenBlockMenu);
		root.ownerDocument.addEventListener('mousedown', onDocDown);
		return () => {
			root.removeEventListener('click', onClick);
			root.removeEventListener('edytor:open-equation', onOpenEquation);
			root.removeEventListener('edytor:open-block-menu', onOpenBlockMenu);
			root.ownerDocument.removeEventListener('mousedown', onDocDown);
		};
	});

	// ── Link hover card state ─────────────────────────────────────────────
	let linkHover = $state<{
		href: string;
		blockId: BlockId;
		linkText: string;
		anchor: HTMLAnchorElement;
	} | null>(null);
	let linkCloseTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelLinkClose = () => {
		if (linkCloseTimer !== null) {
			clearTimeout(linkCloseTimer);
			linkCloseTimer = null;
		}
	};
	const scheduleLinkClose = () => {
		if (linkCloseTimer !== null) return;
		linkCloseTimer = setTimeout(() => {
			linkCloseTimer = null;
			linkHover = null;
		}, 160);
	};

	const findLinkRunRange = (
		editor: Editor,
		blockId: BlockId,
		href: string,
		linkText: string
	): { start: number; end: number } | null => {
		const blk = editor.doc.block(blockId);
		if (!blk) return null;
		let pos = 0;
		let fallback: { start: number; end: number } | null = null;
		for (const run of blk.runs) {
			const len = 'atom' in run ? 1 : run.text.length;
			if (!('atom' in run)) {
				const raw = run.marks?.link;
				const runHref =
					typeof raw === 'string'
						? raw
						: raw && typeof raw === 'object' && 'href' in raw
							? String((raw as { href?: unknown }).href ?? '')
							: '';
				if (runHref && (runHref === href || href.endsWith(runHref))) {
					const span = { start: pos, end: pos + len };
					if (!fallback) fallback = span;
					if (run.text === linkText) return span;
				}
			}
			pos += len;
		}
		return fallback;
	};

	$effect(() => {
		const root = hostEl;
		if (!root) {
			linkHover = null;
			return;
		}
		const onMove = (event: PointerEvent) => {
			const t = event.target as HTMLElement | null;
			const a = t?.closest('a[href]') as HTMLAnchorElement | null;
			if (a && root.contains(a)) {
				const blockEl = a.closest('[data-edytor-block]') as HTMLElement | null;
				const blockId = blockEl?.getAttribute('data-edytor-block');
				const href = a.getAttribute('href') ?? '';
				if (blockId && href) {
					cancelLinkClose();
					if (linkHover?.anchor !== a) {
						linkHover = { href, blockId, linkText: a.textContent ?? '', anchor: a };
					}
					return;
				}
			}
			if (linkHover && !t?.closest('[data-edytor-link-card]')) {
				scheduleLinkClose();
			}
		};
		const onLeave = () => {
			if (linkHover) scheduleLinkClose();
		};
		root.addEventListener('pointermove', onMove, { passive: true });
		root.addEventListener('pointerleave', onLeave);
		return () => {
			cancelLinkClose();
			root.removeEventListener('pointermove', onMove);
			root.removeEventListener('pointerleave', onLeave);
		};
	});

	// ── Image toolbar state (hovered or selected image block) ─────────────
	let imageTarget = $state<{ blockId: BlockId; anchor: HTMLElement } | null>(null);
	let imageCloseTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelImageClose = () => {
		if (imageCloseTimer !== null) {
			clearTimeout(imageCloseTimer);
			imageCloseTimer = null;
		}
	};
	const scheduleImageClose = () => {
		if (imageCloseTimer !== null) return;
		imageCloseTimer = setTimeout(() => {
			imageCloseTimer = null;
			imageTarget = null;
		}, 160);
	};

	$effect(() => {
		const root = hostEl;
		const editor = ed;
		if (!root || !editor || isReadonly) {
			imageTarget = null;
			return;
		}
		const onMove = (event: PointerEvent) => {
			const t = event.target as HTMLElement | null;
			const imgBlock = t?.closest('[data-edytor-type="image"]') as HTMLElement | null;
			if (imgBlock && root.contains(imgBlock)) {
				const blockId = imgBlock.getAttribute('data-edytor-block');
				if (blockId) {
					cancelImageClose();
					const anchor =
						(imgBlock.querySelector('.v9-image-media') as HTMLElement | null) ?? imgBlock;
					if (imageTarget?.blockId !== blockId || imageTarget.anchor !== anchor) {
						imageTarget = { blockId, anchor };
					}
					return;
				}
			}
			if (imageTarget && !t?.closest('[data-image-toolbar]')) {
				scheduleImageClose();
			}
		};
		const onLeave = () => {
			if (imageTarget) scheduleImageClose();
		};
		root.addEventListener('pointermove', onMove, { passive: true });
		root.addEventListener('pointerleave', onLeave);
		return () => {
			cancelImageClose();
			root.removeEventListener('pointermove', onMove);
			root.removeEventListener('pointerleave', onLeave);
		};
	});

	// ── Chrome-active marker, CodeHeader + LanguageMenu, and MediaEmpty islands ──
	const MEDIA_EMPTY_KINDS = new Set<string>([
		'image',
		'video',
		'audio',
		'file',
		'embed',
		'bookmark'
	]);
	let codeLangTarget = $state<{ blockId: BlockId; anchor: HTMLElement } | null>(null);

	$effect(() => {
		const root = hostEl;
		const editor = ed;
		const ro = isReadonly;
		if (!root || !editor) {
			codeLangTarget = null;
			return;
		}
		root.setAttribute('data-edytor-chrome-active', 'true');
		const codeMounts = new Map<
			BlockId,
			{
				slot: HTMLElement;
				header: HTMLElement;
				fallbackCopy: HTMLElement | null;
				inst: Record<string, unknown>;
			}
		>();
		const mediaMounts = new Map<
			BlockId,
			{ slot: HTMLElement; kind: MediaEmptyKind; host: HTMLElement; inst: Record<string, unknown> }
		>();
		const esc = (id: string) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id);

		const isEmptyMedia = (id: BlockId, type: string, data: Record<string, unknown>): boolean => {
			if (isMediaUploading(editor, id)) return false;
			if (type === 'image') return !safeImageSrc(data.src);
			if (type === 'embed' || type === 'bookmark') return !safeWebUrl(data.url ?? data.src);
			return !safeMediaSrc(data.src);
		};

		const dropCode = (id: BlockId) => {
			const entry = codeMounts.get(id);
			if (!entry) return;
			void unmount(entry.inst);
			entry.slot.remove();
			if (entry.fallbackCopy?.isConnected) {
				entry.fallbackCopy.setAttribute('data-edytor-code-copy', '');
			}
			codeMounts.delete(id);
			if (codeLangTarget?.blockId === id) codeLangTarget = null;
		};

		const dropMedia = (id: BlockId) => {
			const entry = mediaMounts.get(id);
			if (!entry) return;
			void unmount(entry.inst);
			entry.slot.remove();
			mediaMounts.delete(id);
		};

		const syncOne = (id: BlockId) => {
			const blk = editor.doc.block(id);
			if (!blk) {
				dropCode(id);
				dropMedia(id);
				return;
			}
			if (blk.type === 'code') {
				dropMedia(id);
				const prev = codeMounts.get(id);
				if (prev && prev.slot.isConnected && prev.header.isConnected) return;
				const header = root.querySelector(
					`[data-edytor-block="${esc(id)}"] > [data-edytor-code-header]`
				) as HTMLElement | null;
				if (!header) {
					dropCode(id);
					return;
				}
				if (prev) dropCode(id);
				const fallbackCopy = header.querySelector(
					':scope > .edytor-code-copy-btn'
				) as HTMLElement | null;
				fallbackCopy?.removeAttribute('data-edytor-code-copy');
				const slot = root.ownerDocument.createElement('div');
				slot.className = 'edytor-code-header-slot';
				slot.setAttribute('data-edytor-control', '');
				header.appendChild(slot);
				const inst = mount(CodeHeader, {
					target: slot,
					props: {
						editor,
						blockId: id,
						editable: !ro,
						onOpenLanguages: (trigger: HTMLElement) => {
							codeLangTarget =
								codeLangTarget?.blockId === id ? null : { blockId: id, anchor: trigger };
						}
					}
				});
				codeMounts.set(id, { slot, header, fallbackCopy, inst });
				return;
			}
			dropCode(id);
			if (MEDIA_EMPTY_KINDS.has(blk.type) && isEmptyMedia(id, blk.type, blk.data)) {
				const kind = blk.type as MediaEmptyKind;
				const prev = mediaMounts.get(id);
				if (prev && prev.kind === kind && prev.slot.isConnected && prev.host.isConnected) return;
				const blockEl = root.querySelector(
					`[data-edytor-block="${esc(id)}"]`
				) as HTMLElement | null;
				if (!blockEl) {
					dropMedia(id);
					return;
				}
				if (prev) dropMedia(id);
				const resolvedUpload =
					upload ??
					(kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'file'
						? mediaUploaderOf(editor, kind)
						: undefined);
				const slot = root.ownerDocument.createElement('div');
				slot.className = 'edytor-media-empty-slot';
				slot.setAttribute('data-edytor-control', '');
				slot.contentEditable = 'false';
				blockEl.appendChild(slot);
				const inst = mount(MediaEmpty, {
					target: slot,
					props: { editor, blockId: id, kind, upload: resolvedUpload, readonly: ro }
				});
				mediaMounts.set(id, { slot, kind, host: blockEl, inst });
				return;
			}
			dropMedia(id);
		};

		const syncIslands = (change?: ChangeReport) => {
			if (!change) {
				for (const id of editor.doc.order()) syncOne(id);
				return;
			}
			for (const id of change.removed) {
				dropCode(id);
				dropMedia(id);
			}
			for (const id of change.dirty) syncOne(id);
			if (change.orderChanged.size > 0) {
				for (const [id, entry] of [...codeMounts]) {
					if (!entry.slot.isConnected) syncOne(id);
				}
				for (const [id, entry] of [...mediaMounts]) {
					if (!entry.slot.isConnected) syncOne(id);
				}
			}
		};

		syncIslands();
		const offChange = editor.onChange((c) => syncIslands(c));
		const onDocDown = (event: MouseEvent) => {
			if (!codeLangTarget) return;
			const t = event.target as HTMLElement | null;
			if (
				t?.closest('[data-edytor-code-language-menu]') ||
				t?.closest('[data-edytor-code-language]')
			) {
				return;
			}
			codeLangTarget = null;
		};
		root.ownerDocument.addEventListener('mousedown', onDocDown);
		return () => {
			offChange();
			root.ownerDocument.removeEventListener('mousedown', onDocDown);
			root.removeAttribute('data-edytor-chrome-active');
			for (const entry of codeMounts.values()) {
				void unmount(entry.inst);
				entry.slot.remove();
				if (entry.fallbackCopy?.isConnected) {
					entry.fallbackCopy.setAttribute('data-edytor-code-copy', '');
				}
			}
			codeMounts.clear();
			for (const entry of mediaMounts.values()) {
				void unmount(entry.inst);
				entry.slot.remove();
			}
			mediaMounts.clear();
			codeLangTarget = null;
		};
	});

	// ── Table chrome state (row/col grips, menus, + add bars) ─────────────
	type TableHover = {
		tableId: BlockId;
		rowId: BlockId;
		rowIndex: number;
		colIndex: number;
		tableEl: HTMLElement;
		rowEl: HTMLElement;
		cellEl: HTMLElement;
	};
	let tableHover = $state<TableHover | null>(null);
	let tableRect = $state<{ width: number; height: number } | null>(null);
	let tableSpanAction = $state<{
		tableId: BlockId;
		cornerIds: readonly BlockId[];
		canMerge: boolean;
		canSplit: boolean;
	} | null>(null);

	$effect(() => {
		const editor = ed;
		if (!editor || isReadonly) {
			tableSpanAction = null;
			return;
		}
		// A text edit confined to the same nonempty anchor cannot change its
		// resolved span. Invalidate on structural edits or changes to other cells.
		let active: { id: BlockId; cols: unknown; rows: unknown; filled: boolean } | undefined;
		const offChange = editor.onChange((change) => {
			if (
				change.orderChanged.size ||
				change.removed.size ||
				change.dirty.size !== 1 ||
				!active ||
				!change.dirty.has(active.id)
			)
				active = undefined;
		});
		const update = () => {
			const sel = editor.selection;
			const previous = active;
			active = undefined;
			// Never overlap the formatting toolbar during an expanded text selection inside a cell.
			if (
				sel?.kind === 'range' &&
				(sel.anchor.block !== sel.focus.block || sel.anchor.offset !== sel.focus.offset)
			) {
				tableSpanAction = null;
				return;
			}
			if (sel?.kind === 'range') {
				const id = sel.anchor.block;
				const cell = editor.doc.block(id);
				const cols = cell?.data.colspan,
					rows = cell?.data.rowspan;
				if (cell?.type !== 'tableCell' || (!cols && !rows)) {
					tableSpanAction = null;
					return;
				}
				const filled = editor.doc.lengthOf(id) > 0;
				active = { id, cols, rows, filled };
				if (
					previous?.id === id &&
					previous.cols === cols &&
					previous.rows === rows &&
					previous.filled === filled
				)
					return;
			}
			const canMerge = canMergeTableCells(editor);
			const canSplit = canSplitTableCell(editor);
			if (!canMerge && !canSplit) {
				tableSpanAction = null;
				return;
			}
			const rect = cellRect(editor);
			if (rect) {
				// Pick at most 4 boundary cells from the rectangular selection for O(1) frame measurements.
				const rows = editor.doc.children(rect.tableId);
				const topRow = rows[rect.r0] ? editor.doc.children(rows[rect.r0]!) : [];
				const botRow = rows[rect.r1] ? editor.doc.children(rows[rect.r1]!) : [];
				const rawCorners = [
					rect.cellIds[0],
					topRow[rect.c0],
					topRow[rect.c1],
					botRow[rect.c0],
					botRow[rect.c1],
					rect.cellIds[rect.cellIds.length - 1]
				];
				const cornerIds = [...new Set(rawCorners.filter((id): id is BlockId => Boolean(id)))];
				tableSpanAction = { tableId: rect.tableId, cornerIds, canMerge, canSplit };
				return;
			}
			if (sel?.kind === 'range') {
				const cid = sel.anchor.block;
				const rid = editor.doc.parentOf(cid);
				const tid = rid ? editor.doc.parentOf(rid) : null;
				if (tid && editor.doc.block(tid)?.type === 'table') {
					tableSpanAction = { tableId: tid, cornerIds: [cid], canMerge, canSplit };
					return;
				}
			}
			tableSpanAction = null;
		};
		update();
		const off = editor.subscribe(update);
		return () => {
			off();
			offChange();
		};
	});

	const tableSpanAnchor = $derived.by(() => {
		const act = tableSpanAction;
		const root = hostEl;
		if (!act || !root) return null;
		// Resolve the boundary DOM elements once per selection change (0 querySelector calls per frame).
		const els: HTMLElement[] = [];
		for (const id of act.cornerIds) {
			const safe = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
			const el = root.querySelector<HTMLElement>(
				`[data-edytor-block="${safe}"]:not([data-edytor-table-covered="true"])`
			);
			if (el) els.push(el);
		}
		if (!els.length) return null;
		const scrollEl = els[0]!.closest<HTMLElement>('[data-edytor-table-scroll]');
		const win = root.ownerDocument.defaultView;
		const zero = {
			left: 0,
			top: 0,
			right: 0,
			bottom: 0,
			width: 0,
			height: 0,
			x: 0,
			y: 0,
			toJSON: () => ({})
		};
		return virtualAnchor(() => {
			let left = Infinity;
			let top = Infinity;
			let right = -Infinity;
			let bottom = -Infinity;
			for (const el of els) {
				if (!el.isConnected || el.getAttribute('data-edytor-table-covered') === 'true') continue;
				const r = el.getBoundingClientRect();
				if (r.width === 0 && r.height === 0) continue;
				if (r.left < left) left = r.left;
				if (r.top < top) top = r.top;
				if (r.right > right) right = r.right;
				if (r.bottom > bottom) bottom = r.bottom;
			}
			if (!Number.isFinite(left)) return zero;
			// Clip against the table's scroll container and the viewport so off-screen bars hide cleanly.
			if (scrollEl?.isConnected) {
				const sr = scrollEl.getBoundingClientRect();
				if (sr.left > left) left = sr.left;
				if (sr.top > top) top = sr.top;
				if (sr.right < right) right = sr.right;
				if (sr.bottom < bottom) bottom = sr.bottom;
			}
			if (win) {
				if (left < 0) left = 0;
				if (top < 0) top = 0;
				if (right > win.innerWidth) right = win.innerWidth;
				if (bottom > win.innerHeight) bottom = win.innerHeight;
			}
			if (right <= left || bottom <= top) return zero;
			return {
				left,
				top,
				right,
				bottom,
				width: right - left,
				height: bottom - top,
				x: left,
				y: top,
				toJSON: () => ({})
			};
		});
	});

	$effect(() => {
		const th = tableHover;
		const editor = ed;
		if (!th || !editor) {
			tableRect = null;
			return;
		}
		const el = th.tableEl;
		const win = el.ownerDocument.defaultView;
		let raf = 0;
		let lastW = -1;
		let lastH = -1;
		const measure = () => {
			if (!el.isConnected) return;
			const r = el.getBoundingClientRect();
			const width = Math.round(r.width);
			const height = Math.round(r.height);
			if (lastW !== width || lastH !== height) {
				lastW = width;
				lastH = height;
				tableRect = { width, height };
			}
		};
		const schedule = () => {
			if (raf) return;
			if (win?.requestAnimationFrame) {
				raf = win.requestAnimationFrame(() => {
					raf = 0;
					measure();
				});
			} else {
				measure();
			}
		};
		measure();
		const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
		ro?.observe(el);
		win?.addEventListener('resize', schedule, { passive: true });
		const offChange = editor.onChange((c) => {
			if (
				!th.cellEl.isConnected ||
				th.cellEl.getAttribute('data-edytor-table-covered') === 'true'
			) {
				tableHover = null;
				return;
			}
			if (c.dirty.has(th.tableId) || c.orderChanged.has(th.tableId)) schedule();
		});
		return () => {
			if (raf) win?.cancelAnimationFrame?.(raf);
			ro?.disconnect();
			win?.removeEventListener('resize', schedule);
			offChange();
		};
	});
	let tableMenu = $state<{
		kind: 'row' | 'column';
		tableId: BlockId;
		rowId: BlockId;
		rowIndex: number;
		colIndex: number;
		anchor: HTMLElement;
	} | null>(null);
	let tableDragging = $state(false);
	let tableCloseTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelTableClose = () => {
		if (tableCloseTimer !== null) {
			clearTimeout(tableCloseTimer);
			tableCloseTimer = null;
		}
	};
	const scheduleTableClose = () => {
		if (tableCloseTimer !== null) return;
		tableCloseTimer = setTimeout(() => {
			tableCloseTimer = null;
			if (!tableMenu && !tableDragging) tableHover = null;
		}, 160);
	};

	$effect(() => {
		const root = hostEl;
		const editor = ed;
		if (!root || !editor || isReadonly) {
			tableHover = null;
			tableMenu = null;
			return;
		}
		const doc = root.ownerDocument;
		const onMove = (event: PointerEvent) => {
			if (dndActive || blockMenuOpen || tableDragging) return;
			const t = event.target as HTMLElement | null;
			if (t?.closest('[data-edytor-table-chrome]') || t?.closest('.table-menu')) {
				cancelTableClose();
				return;
			}
			const cellEl = t?.closest('[data-edytor-type="tableCell"]') as HTMLElement | null;
			if (cellEl && root.contains(cellEl)) {
				const rowEl = cellEl.closest('[data-edytor-type="tableRow"]') as HTMLElement | null;
				const tableEl = rowEl?.closest('[data-edytor-type="table"]') as HTMLElement | null;
				const tableId = tableEl?.getAttribute('data-edytor-block');
				const rowId = rowEl?.getAttribute('data-edytor-block');
				const cellId = cellEl.getAttribute('data-edytor-block');
				if (tableId && rowId && cellId && tableEl && rowEl) {
					cancelTableClose();
					const rowIndex = editor.doc.children(tableId).indexOf(rowId);
					const colIndex = editor.doc.children(rowId).indexOf(cellId);
					if (rowIndex >= 0 && colIndex >= 0) {
						if (
							tableHover?.tableId !== tableId ||
							tableHover.rowId !== rowId ||
							tableHover.colIndex !== colIndex
						) {
							tableHover = { tableId, rowId, rowIndex, colIndex, tableEl, rowEl, cellEl };
						}
					}
					return;
				}
			}
			if (tableHover) {
				scheduleTableClose();
			}
		};
		const onLeave = () => {
			if (tableHover) scheduleTableClose();
		};
		const onDocDown = (event: MouseEvent) => {
			if (!tableMenu) return;
			const t = event.target as HTMLElement | null;
			if (t?.closest('.table-menu') || t?.closest('[data-edytor-table-grip]')) return;
			tableMenu = null;
		};
		doc.addEventListener('pointermove', onMove, { passive: true });
		doc.addEventListener('pointerleave', onLeave);
		doc.addEventListener('mousedown', onDocDown);
		return () => {
			cancelTableClose();
			doc.removeEventListener('pointermove', onMove);
			doc.removeEventListener('pointerleave', onLeave);
			doc.removeEventListener('mousedown', onDocDown);
		};
	});

	// ── URL paste menu state (Link / Embed / Bookmark on empty line) ──────
	let urlPaste = $state<{ blockId: BlockId; url: string; anchor: HTMLElement } | null>(null);
	$effect(() => {
		const editor = ed;
		const root = hostEl;
		if (!editor || !root || isReadonly) {
			urlPaste = null;
			return;
		}
		const offPaste = onUrlPaste(editor, ({ blockId, url }) => {
			const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(blockId) : blockId;
			const anchor =
				(root.querySelector(`[data-edytor-block="${safeId}"]`) as HTMLElement | null) ?? root;
			urlPaste = { blockId, url, anchor };
		});
		const onDocDown = (e: PointerEvent) => {
			if (!urlPaste || !(e.target instanceof Node)) return;
			const el = e.target.nodeType === 1 ? (e.target as HTMLElement) : e.target.parentElement;
			if (el?.closest('[data-edytor-url-paste-menu]')) return;
			urlPaste = null;
		};
		const doc = root.ownerDocument;
		doc.addEventListener('pointerdown', onDocDown, true);
		return () => {
			offPaste();
			doc.removeEventListener('pointerdown', onDocDown, true);
		};
	});

	const urlPasteOptions = $derived.by<UrlPasteOption[]>(() => {
		const up = urlPaste;
		const editor = ed;
		if (!up || !editor) return [];
		const opts: UrlPasteOption[] = [
			{
				id: 'link',
				icon: '🔗',
				run: () => {
					// Already inserted as linked text
					hostEl?.focus({ preventScroll: true });
				}
			}
		];
		const embed = embedSourceOf(up.url);
		if (embed && editor.blocks.has('embed')) {
			opts.push({
				id: 'embed',
				icon: '📺',
				label: `Create ${embed.provider.name} embed`,
				run: () => {
					editor.backend.stopCapturing();
					editor.transact((tx) => {
						if (!tx.doc.block(up.blockId)) return;
						const len = tx.doc.lengthOf(up.blockId);
						if (len > 0) tx.splice(up.blockId, 0, len);
						tx.patch(up.blockId, { type: 'embed', data: { url: up.url } });
						tx.select({ kind: 'blocks', ids: [up.blockId] });
					});
					editor.backend.stopCapturing();
					hostEl?.focus({ preventScroll: true });
				}
			});
		}
		if (editor.blocks.has('bookmark')) {
			opts.push({
				id: 'bookmark',
				icon: '🔖',
				run: () => {
					editor.backend.stopCapturing();
					editor.transact((tx) => {
						if (!tx.doc.block(up.blockId)) return;
						const len = tx.doc.lengthOf(up.blockId);
						if (len > 0) tx.splice(up.blockId, 0, len);
						tx.patch(up.blockId, { type: 'bookmark', data: { url: up.url } });
						tx.select({ kind: 'blocks', ids: [up.blockId] });
					});
					editor.backend.stopCapturing();
					hostEl?.focus({ preventScroll: true });
				}
			});
		}
		return opts;
	});

	// ── Comments state ─────────────────────────────────────────────────────
	let commentsState = $state<CommentsState>({ threads: [], activeThreadId: null });
	let showResolvedComments = $state(false);
	let commentingDraft = $state(false);
	let commentDraftSelection = $state<Selection>(null);
	$effect(() => {
		if (!comments) {
			commentsState = { threads: [], activeThreadId: null };
			commentingDraft = false;
			commentDraftSelection = null;
			return;
		}
		commentsState = comments.state;
		return comments.subscribe((next) => {
			commentsState = next;
		});
	});
	// Sync resolved/active styling on rendered `.v9-comment` highlights & handle clicks to activate thread
	$effect(() => {
		const root = hostEl;
		const ctrl = comments;
		const threads = commentsState.threads;
		const activeId = commentsState.activeThreadId;
		if (!root || !ctrl) return;
		const resolvedMap = new Map(threads.map((t) => [t.id, Boolean(t.resolved)]));
		for (const markEl of root.querySelectorAll<HTMLElement>('[data-comment-id]')) {
			const ids = (markEl.getAttribute('data-comment-id') ?? '')
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			const allResolved = ids.length > 0 && ids.every((id) => resolvedMap.get(id) === true);
			if (allResolved) markEl.setAttribute('data-resolved', 'true');
			else markEl.removeAttribute('data-resolved');
			if (activeId && ids.includes(activeId)) markEl.setAttribute('data-active', 'true');
			else markEl.removeAttribute('data-active');
		}
		const onClick = (e: MouseEvent) => {
			const el = e.target instanceof Element ? e.target : null;
			const markEl = el?.closest(
				'[data-comment-id], [data-edytor-mark="comment"]'
			) as HTMLElement | null;
			if (!markEl || !root.contains(markEl)) return;
			const raw = markEl.getAttribute('data-comment-id') ?? '';
			const id = raw
				.split(',')
				.map((s) => s.trim())
				.find(Boolean);
			if (id) ctrl.selectThread(id);
		};
		root.addEventListener('click', onClick);
		return () => root.removeEventListener('click', onClick);
	});
	const visibleThreads = $derived(
		commentsState.threads.filter((t) => showResolvedComments || !t.resolved)
	);
	const canComment = $derived.by(() => {
		void commentsState;
		void isReadonly;
		return comments ? (comments.canComment ?? !isReadonly) : false;
	});

	// ── Suggestions state ──────────────────────────────────────────────────
	let suggestionsState = $state<ReviewStateLike>({ suggesting: false, items: [] });
	$effect(() => {
		if (!suggestions) {
			suggestionsState = { suggesting: false, items: [] };
			return;
		}
		suggestionsState = suggestions.state;
		return suggestions.subscribe((next) => {
			suggestionsState = next;
		});
	});
</script>

<span class="edytor-chrome-probe" aria-hidden="true" bind:this={probeEl}></span>

{#if ed}
	{#if toolbarCtrl}
		<Toolbar
			controller={toolbarCtrl}
			editor={ed}
			host={hostEl}
			onComment={canComment
				? () => {
						commentDraftSelection = ed.selection;
						commentingDraft = true;
					}
				: undefined}
		/>
	{/if}
	{#if slashCtrl}
		<SlashMenu
			controller={slashCtrl}
			host={hostEl}
			searchable={slashSearchable}
			anchor={slashSearchable ? slashInsertAnchor : undefined}
		/>
	{/if}
	{#if urlPaste && urlPasteOptions.length > 0 && !isReadonly}
		<UrlPasteMenu
			options={urlPasteOptions}
			anchor={urlPaste.anchor}
			onClose={() => (urlPaste = null)}
		/>
	{/if}
	{#if handlesCtrl}
		<BlockHandle
			controller={handlesCtrl}
			editor={ed}
			host={hostEl}
			draggable={Boolean(dnd)}
			readonly={isReadonly}
			pinnedBlockId={blockMenuOpen ? blockMenuBlockId : null}
			hidden={dndActive || (!noHover && !handleHovering && !blockMenuOpen)}
			onAdd={slashCtrl ? openPlusInsertMenu : undefined}
			onOpenMenu={openBlockMenu}
		/>
	{/if}
	{#if blockMenuCtrl}
		<BlockMenu controller={blockMenuCtrl} editor={ed} anchor={blockMenuAnchor} />
	{/if}
	{#if calloutPicker && !isReadonly}
		<CalloutIcons
			editor={ed}
			blockId={calloutPicker.blockId}
			current={String(ed.doc.block(calloutPicker.blockId)?.data?.icon ?? '')}
			anchor={calloutPicker.anchor}
			onClose={() => (calloutPicker = null)}
		/>
	{/if}
	{#if equationTarget && !isReadonly}
		<EquationPanel
			editor={ed}
			blockId={equationTarget.blockId}
			display={equationTarget.display}
			bind:expression={equationTarget.expression}
			anchor={equationAnchor ?? equationTarget.anchor}
			onChange={equationTarget.atomId
				? (tex) => updateInlineEquation(equationTarget!.blockId, equationTarget!.atomId!, tex)
				: undefined}
			onClose={() => closeEquationPanel(true)}
		/>
	{/if}
	{#if linkHover}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="edytor-chrome-hover-bridge"
			onpointerenter={cancelLinkClose}
			onpointerleave={scheduleLinkClose}
		>
			<LinkCard
				href={linkHover.href}
				anchor={linkHover.anchor}
				onEdit={!isReadonly
					? () => {
							const lh = linkHover;
							if (!lh || !ed) return;
							const range = findLinkRunRange(ed, lh.blockId, lh.href, lh.linkText);
							if (range) {
								ed.setSelection(
									rangeSelection(
										{ block: lh.blockId, offset: range.start },
										{ block: lh.blockId, offset: range.end }
									)
								);
								hostEl?.focus({ preventScroll: true });
							}
							linkHover = null;
						}
					: undefined}
				onRemove={!isReadonly
					? () => {
							const lh = linkHover;
							if (!lh || !ed) return;
							const range = findLinkRunRange(ed, lh.blockId, lh.href, lh.linkText);
							if (range) {
								ed.transact((tx) => {
									tx.format(lh.blockId, range.start, range.end - range.start, { link: null });
								});
							}
							linkHover = null;
						}
					: undefined}
			/>
		</div>
	{/if}
	{#if imageTarget && !isReadonly}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="edytor-chrome-hover-bridge"
			onpointerenter={cancelImageClose}
			onpointerleave={scheduleImageClose}
		>
			<ImageToolbar editor={ed} blockId={imageTarget.blockId} anchor={imageTarget.anchor} />
		</div>
	{/if}
	{#if tableHover && !isReadonly}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="edytor-table-chrome-slot"
			data-edytor-table-chrome
			onpointerenter={cancelTableClose}
			onpointerleave={scheduleTableClose}
			{@attach float(
				() => {
					const th = tableHover;
					if (!th) return null;
					return {
						getBoundingClientRect: () => {
							const tr = th.tableEl.getBoundingClientRect();
							const cr = th.cellEl.getBoundingClientRect();
							return {
								top: cr.top,
								bottom: cr.bottom,
								left: tr.left,
								right: tr.left,
								width: 0,
								height: cr.height,
								x: tr.left,
								y: cr.top,
								toJSON: () => ({})
							};
						}
					};
				},
				{ placement: 'left', gap: -9 }
			)}
		>
			<TableChrome
				editor={ed}
				tableId={tableHover.tableId}
				tableEl={tableHover.tableEl}
				rowId={tableHover.rowId}
				rowIndex={tableHover.rowIndex}
				colIndex={tableHover.colIndex}
				kind="row"
				mode="grip"
				onDragChange={(d) => {
					tableDragging = d;
					if (d) {
						cancelTableClose();
						tableMenu = null;
					}
				}}
				onOpenMenu={(trigger) => {
					const th = tableHover;
					if (!th) return;
					tableMenu =
						tableMenu?.kind === 'row' && tableMenu.rowId === th.rowId
							? null
							: {
									kind: 'row',
									tableId: th.tableId,
									rowId: th.rowId,
									rowIndex: th.rowIndex,
									colIndex: th.colIndex,
									anchor: trigger
								};
				}}
			/>
		</div>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="edytor-table-chrome-slot"
			data-edytor-table-chrome
			onpointerenter={cancelTableClose}
			onpointerleave={scheduleTableClose}
			{@attach float(
				() => {
					const th = tableHover;
					if (!th) return null;
					return {
						getBoundingClientRect: () => {
							const tr = th.tableEl.getBoundingClientRect();
							const cr = th.cellEl.getBoundingClientRect();
							return {
								top: tr.top,
								bottom: tr.top,
								left: cr.left,
								right: cr.right,
								width: cr.width,
								height: 0,
								x: cr.left,
								y: tr.top,
								toJSON: () => ({})
							};
						}
					};
				},
				{ placement: 'top', gap: -9 }
			)}
		>
			<TableChrome
				editor={ed}
				tableId={tableHover.tableId}
				tableEl={tableHover.tableEl}
				rowId={tableHover.rowId}
				rowIndex={tableHover.rowIndex}
				colIndex={tableHover.colIndex}
				kind="column"
				mode="grip"
				onDragChange={(d) => {
					tableDragging = d;
					if (d) {
						cancelTableClose();
						tableMenu = null;
					}
				}}
				onOpenMenu={(trigger) => {
					const th = tableHover;
					if (!th) return;
					tableMenu =
						tableMenu?.kind === 'column' && tableMenu.colIndex === th.colIndex
							? null
							: {
									kind: 'column',
									tableId: th.tableId,
									rowId: th.rowId,
									rowIndex: th.rowIndex,
									colIndex: th.colIndex,
									anchor: trigger
								};
				}}
			/>
		</div>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="edytor-table-chrome-slot edytor-table-add-row"
			data-edytor-table-chrome
			onpointerenter={cancelTableClose}
			onpointerleave={scheduleTableClose}
			style:width={tableRect ? `${tableRect.width}px` : undefined}
			{@attach float(() => tableHover?.tableEl ?? null, { placement: 'bottom', gap: 4 })}
		>
			<TableChrome editor={ed} tableId={tableHover.tableId} kind="row" mode="add" />
		</div>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="edytor-table-chrome-slot edytor-table-add-col"
			data-edytor-table-chrome
			onpointerenter={cancelTableClose}
			onpointerleave={scheduleTableClose}
			style:height={tableRect ? `${tableRect.height}px` : undefined}
			{@attach float(() => tableHover?.tableEl ?? null, { placement: 'right', gap: 4 })}
		>
			<TableChrome editor={ed} tableId={tableHover.tableId} kind="column" mode="add" />
		</div>
	{/if}
	{#if codeLangTarget && !isReadonly}
		<LanguageMenu
			editor={ed}
			blockId={codeLangTarget.blockId}
			current={String(ed.doc.block(codeLangTarget.blockId)?.data?.language ?? 'javascript')}
			anchor={codeLangTarget.anchor}
			onClose={() => (codeLangTarget = null)}
		/>
	{/if}
	{#if tableMenu && !isReadonly}
		<TableChrome
			editor={ed}
			tableId={tableMenu.tableId}
			rowId={tableMenu.rowId}
			rowIndex={tableMenu.rowIndex}
			colIndex={tableMenu.colIndex}
			kind={tableMenu.kind}
			mode="menu"
			anchor={tableMenu.anchor}
			onClose={() => (tableMenu = null)}
		/>
	{/if}
	{#if tableSpanAction && tableSpanAnchor && !isReadonly && !tableDragging && !tableMenu}
		<TableChrome
			editor={ed}
			tableId={tableSpanAction.tableId}
			mode="span"
			anchor={tableSpanAnchor}
			host={hostEl}
			canMerge={tableSpanAction.canMerge}
			canSplit={tableSpanAction.canSplit}
		/>
	{/if}
	{#if findCtrl}
		<FindBar controller={findCtrl} anchor={hostEl} host={hostEl} canReplace={!isReadonly} />
	{/if}
	{#if mentionCtrl}
		<MentionMenu controller={mentionCtrl} host={hostEl} />
	{/if}
	{#if pageLinkCtrl}
		<PageLinkMenu controller={pageLinkCtrl} host={hostEl} />
	{/if}
	{#if suggestions && suggestionsState.items.length > 0}
		<div class="edytor-chrome-suggestions" data-edytor-chrome-suggestions>
			{#each suggestionsState.items as item (item.id)}
				<SuggestionBar controller={suggestions} suggestion={item} readonly={isReadonly} />
			{/each}
		</div>
	{/if}
	{#if comments && (commentingDraft || visibleThreads.length > 0 || commentsState.threads.length > 0)}
		<aside class="edytor-chrome-comments" data-edytor-chrome-comments>
			{#if commentsState.threads.length > 0}
				<CommentsHeader controller={comments} bind:showResolved={showResolvedComments} />
			{/if}
			{#if commentingDraft && canComment}
				<CommentCard
					controller={comments}
					selection={commentDraftSelection}
					onCancel={() => {
						commentingDraft = false;
						commentDraftSelection = null;
					}}
					onSubmit={() => {
						commentingDraft = false;
						commentDraftSelection = null;
					}}
				/>
			{/if}
			{#each visibleThreads as thread (thread.id)}
				<CommentCard
					controller={comments}
					{thread}
					active={commentsState.activeThreadId === thread.id}
					readonly={!canComment}
				/>
			{/each}
		</aside>
	{/if}
{/if}
<div data-edytor-live aria-live="polite" aria-atomic="true" class="edytor-live-region">
	{liveAnnouncement}
</div>

<style>
	.edytor-live-region {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.edytor-chrome-probe {
		display: none;
	}
	:global(
		[data-edytor][data-edytor-chrome-active='true']
			[data-edytor-code-header]
			> .edytor-code-lang-select
	),
	:global(
		[data-edytor][data-edytor-chrome-active='true']
			[data-edytor-code-header]
			> .edytor-code-copy-btn
	),
	:global([data-edytor][data-edytor-chrome-active='true'] .v9-upload-input) {
		display: none;
	}
	:global(.edytor-code-header-slot) {
		display: flex;
		align-items: center;
		justify-content: space-between;
		width: 100%;
		gap: 8px;
	}
	:global(.edytor-media-empty-slot) {
		width: 100%;
	}
	.edytor-chrome-hover-bridge {
		display: contents;
	}
	.edytor-table-chrome-slot {
		z-index: 35;
		display: flex;
		align-items: center;
		justify-content: center;
	}
	.edytor-table-add-row :global(.table-add),
	.edytor-table-add-col :global(.table-add) {
		opacity: 0.25;
	}
	.edytor-table-add-row :global(.table-add:hover),
	.edytor-table-add-col :global(.table-add:hover) {
		opacity: 1;
	}
	.edytor-chrome-suggestions {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin-top: 8px;
	}
	.edytor-chrome-comments {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 12px;
	}
</style>
