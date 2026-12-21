import type { CommentFeed, CommentPayload, CommentRequest } from './comments.js';
/**
 * The bridge protocol between the React Native host and the WebView surface
 * (`@edytor/react-native/protocol`), version 1.
 *
 * Both sides import this one file: the surface (`surface/`, bundled into the
 * HTML strings) and the host (`src/`). It is pure TypeScript with no DOM, React
 * Native or Node dependency, so it runs the same in Hermes, JSC, WKWebView,
 * Android WebView and Node.
 *
 * The surface owns every editing fact. What crosses the bridge is a serialized
 * copy of the headless controllers' state (`surface.state`) and the host's
 * commands (`host.cmd`), each of which names a controller action. The host
 * never decides what a selection, a filter or a mark is.
 */

export const PROTOCOL_VERSION = 1 as const;

// ── Document shapes (structurally the same as `edytor`'s `JsonDoc`) ─────────

export type Marks = Record<string, unknown>;

export type TextRun = { readonly text: string; readonly marks?: Marks };

export type AtomRun = {
	readonly atom: true;
	readonly id: string;
	readonly type: string;
	readonly data?: Record<string, unknown>;
};

export type ContentRun = TextRun | AtomRun;

export type BlockSpec = {
	readonly id?: string;
	readonly type: string;
	readonly data?: Record<string, unknown>;
	readonly runs?: readonly ContentRun[];
	readonly children?: readonly BlockSpec[];
};

export type JsonDoc = {
	readonly data?: Record<string, unknown>;
	readonly children: readonly BlockSpec[];
};

export type BridgePoint = { readonly block: string; readonly offset: number };

export type BridgeSelection =
	| { readonly kind: 'range'; readonly anchor: BridgePoint; readonly focus: BridgePoint }
	| { readonly kind: 'blocks'; readonly ids: readonly string[] }
	| null;

// ── Configuration carried by `host.init` / `host.reset` ─────────────────────

export type SurfaceMode = 'core' | 'full';

export type ThemeScheme = 'light' | 'dark';

/** A custom font the surface declares with `@font-face`. */
export type ThemeFont = {
	/** The family name, as used in `fontFamily`. Letters, digits, spaces, `-` and `_`. */
	readonly family: string;
	/** A `data:font/…;base64,…` URL (zero network) or an `https://` URL. */
	readonly src: string;
	readonly weight?: string | number;
	readonly style?: 'normal' | 'italic';
};

/** What an app passes as `theme`: a scheme plus optional unified tokens for both surface and chrome. */
export type EdytorTheme = {
	readonly scheme?: ThemeScheme;
	/** The page background. Also the WebView's own background, so nothing flashes. */
	readonly background?: string;
	/** The text colour. */
	readonly foreground?: string;
	/** Named colours, mapped onto both the surface's CSS variables and the native chrome's palette. */
	readonly colors?: {
		readonly surface?: string;
		readonly raised?: string;
		readonly muted?: string;
		readonly mutedForeground?: string;
		readonly accent?: string;
		readonly active?: string;
		readonly activeText?: string;
		readonly border?: string;
		readonly ring?: string;
		readonly primary?: string;
		readonly destructive?: string;
		readonly popover?: string;
		readonly scrim?: string;
	};
	/** Spacing scale in px (used by native chrome and optional surface padding). */
	readonly spacing?: {
		readonly xs?: number;
		readonly sm?: number;
		readonly md?: number;
		readonly lg?: number;
	};
	/** Border radius scale in px (`md` also maps to `--radius` on the surface). */
	readonly radius?: {
		readonly sm?: number;
		readonly md?: number;
		readonly lg?: number;
	};
	/** Typography tokens shared between surface and chrome. */
	readonly typography?: {
		readonly fontFamily?: string;
		readonly monoFontFamily?: string;
		readonly fontSize?: number;
		readonly labelSize?: number;
		readonly descriptionSize?: number;
		readonly titleSize?: number;
	};
	readonly fontFamily?: string;
	readonly monoFontFamily?: string;
	/** Base font size in px. */
	readonly fontSize?: number;
	/** Horizontal and vertical page padding in px. */
	readonly paddingHorizontal?: number;
	readonly paddingVertical?: number;
	/** Any other CSS custom property of the theme, by its `--name`. */
	readonly vars?: Readonly<Record<string, string>>;
	readonly fonts?: readonly ThemeFont[];
};

/** A theme after validation: only values that passed the CSS sanitizer. */
export type ResolvedThemeVars = {
	readonly scheme: ThemeScheme;
	readonly background: string;
	readonly foreground: string;
	/** CSS custom properties by name (`--background`, `--notion-font`, …). */
	readonly vars: Readonly<Record<string, string>>;
	readonly fonts: readonly {
		readonly family: string;
		readonly src: string;
		readonly weight: string;
		readonly style: 'normal' | 'italic';
	}[];
};

/** A declarative slash menu item appended without rebuilding the surface. */
export type CustomSlashItemConfig = {
	readonly id: string;
	readonly label: string;
	readonly group?: string;
	readonly description?: string;
	readonly icon?: string;
	readonly keywords?: readonly string[];
	/** Turn the current block into / insert this block type (works for built-in and custom surface blocks). */
	readonly blockType?: string;
	readonly data?: Record<string, unknown>;
	/** Fire `intent.custom` on the host instead of (or after) inserting a block. */
	readonly customEvent?: string;
	readonly payload?: unknown;
};

/** Which bundled plugins a document mounts. Every flag defaults to `true` unless noted. */
export type PluginPresetConfig = {
	readonly richText?: boolean;
	readonly markdownShortcuts?: boolean;
	readonly code?: boolean;
	readonly table?: boolean;
	readonly columns?: boolean;
	readonly media?: boolean;
	/** Restrict embeds to these provider names, or disable all iframe players. */
	readonly embeds?: false | readonly string[];
	readonly equation?: boolean;
	readonly toc?: boolean;
	readonly find?: boolean;
	/** Touch long-press block selection & drag-and-drop (`dndPlugin` + `attachBlockDnd`). Default `true`. */
	readonly dnd?:
		| boolean
		| {
				readonly handleOnly?: boolean;
				readonly longPressMs?: number;
				readonly touchSlop?: number;
				readonly dragThreshold?: number;
		  };
	/** `@` mentions, searched by the host (`intent.triggerSearch`). Default `false`. */
	readonly mention?: boolean | { readonly trigger?: string };
	/** `[[` page links, searched by the host. Default `false`. */
	readonly pageLink?: boolean | { readonly trigger?: string };
	/** Comment threads (`commentsPlugin`). Default `false`. */
	readonly comments?: boolean;
	/** Suggesting mode (`reviewPlugin`); `full` surface only. Default `false`. */
	readonly review?: boolean | { readonly mode?: 'edit' | 'suggest' };
	/** Extra slash items registered in the surface's slash controller. */
	readonly slashItems?: readonly CustomSlashItemConfig[];
};

export type RoomAccess = 'write' | 'suggest' | 'comment' | 'read';

export type RoomCredentials = {
	readonly url: string;
	readonly token?: string;
	readonly expiresAt?: number;
};
export type StorageTarget = {
	readonly storageNamespace: string;
	readonly url?: string;
	readonly room: string;
};
export type CollabUser = {
	readonly id?: string;
	readonly name: string;
	readonly color?: string;
};

/**
 * How a `full` surface syncs.
 *
 * - `webview` (Mode A): the surface owns the transport. It dials the room over
 *   `WebSocket` and persists to `IndexedDB` itself (`connectSync`).
 * - `host` (Mode B): the host owns the transport. The surface posts its updates
 *   as base64 (`crdt.update`) and applies the host's (`crdt.apply`).
 */
export type CollabInitConfig =
	| {
			readonly mode: 'webview';
			readonly room: string;
			/** The room server's base URL. Omit for offline-only persistence. */
			readonly url?: string;
			readonly token?: string;
			readonly expiresAt?: number;
			/** Without a nonempty account and organisation scope, IndexedDB is disabled. */
			readonly storageNamespace?: string;
			/** Stable storage server identity across endpoint rotation. */
			readonly storageUrl?: string;
			readonly reseed?: 'clear' | 'preserve';
			/** 'manual' allows retry on demand, 'readonly' requires a new session. */
			readonly quota?: 'manual' | 'readonly';
			/** Set false to disable IndexedDB even with a namespace. */
			readonly offline?: boolean;
			readonly params?: Readonly<Record<string, string>>;
			readonly user?: CollabUser;
			readonly initialAccess?: RoomAccess;
	  }
	| {
			readonly mode: 'host';
			/** A full CRDT state, base64, applied before anything else. */
			readonly state?: string;
			readonly user?: CollabUser;
	  };

/** Insets in CSS px: the safe area and what the keyboard and native chrome cover. */
export type ViewportInsets = {
	readonly top?: number;
	readonly right?: number;
	readonly bottom?: number;
	readonly left?: number;
	/** The height the keyboard and the docked native chrome cover at the bottom. */
	readonly keyboard?: number;
};

export type MediaRequest = {
	readonly kind: 'image' | 'file' | 'audio' | 'video' | 'bookmark';
	readonly blockId: string;
	readonly src: string;
	readonly data: Readonly<Record<string, unknown>>;
};
export type EditableKind = 'equation' | 'inlineEquation' | 'bookmark' | 'embed';
export type BlockEditRequest = {
	readonly kind: EditableKind;
	readonly blockId: string;
	readonly atomId?: string;
	readonly inserting: boolean;
	readonly data: Readonly<Record<string, unknown>>;
};
export type LinkPreview = { readonly title?: string; readonly description?: string };
export type BlockEditValue = { readonly tex: string } | ({ readonly url: string } & LinkPreview);
export type BlockEditResult = {
	readonly edit: BlockEditRequest;
	readonly blockId: string;
	readonly committed: boolean;
	readonly revision: number;
	readonly error?: string;
};
export type NativeRequest =
	| { readonly kind: 'edit'; readonly edit: BlockEditRequest }
	| { readonly kind: 'comments.list' }
	| { readonly kind: 'comments.send'; readonly request: CommentRequest }
	| { readonly kind: 'resolveMedia'; readonly media: MediaRequest };
export type SurfaceInit = {
	/** Last posted CRDT state, only when recovering the same session after a renderer exit. */
	readonly recoveryState?: string;
	readonly native?: { media?: boolean; openMedia?: boolean; comments?: boolean; edit?: boolean };
	/** The session's number: the surface echoes it, the host drops older sessions' messages. */
	readonly epoch: number;
	/** The app's name for the document. */
	readonly docKey: string;
	/** The document. With `collab`, it seeds a room that turns out empty. */
	readonly doc?: JsonDoc;
	readonly theme?: ResolvedThemeVars;
	readonly readonly?: boolean;
	readonly placeholder?: string;
	readonly locale?: string;
	readonly labels?: Readonly<Record<string, string>>;
	readonly plugins?: PluginPresetConfig;
	readonly collab?: CollabInitConfig;
	readonly insets?: ViewportInsets;
	/** The page grows with its content and never scrolls itself. */
	readonly autoHeight?: boolean;
	/** Emit `surface.layout` updates on scroll/resize. Default `false` unless `autoHeight` or a host listener is active. */
	readonly watchLayout?: boolean;
	readonly autoFocus?: boolean;
	/** Post the document back (`surface.doc`) after changes, for crash recovery. Default `true` (off by default in Mode A with offline IndexedDB). */
	readonly retainDoc?: boolean;
	/** Debounce delay in ms before posting `surface.doc`. Default 300 ms. */
	readonly retainDelayMs?: number;
	/** Maximum wait in ms before posting `surface.doc` during continuous typing. Default 1000 ms. */
	readonly retainMaxWaitMs?: number;
	readonly user?: CollabUser;
	/** Arbitrary JSON-serializable options forwarded to custom surface extensions (`bootSurface({ extend })`). */
	readonly custom?: Readonly<Record<string, unknown>>;
};

// ── The state the native chrome draws ───────────────────────────────────────

export type MenuItemSnapshot = {
	readonly id: string;
	readonly label: string;
	readonly group?: string;
	readonly description?: string;
	readonly icon?: string;
	readonly disabled?: boolean;
	readonly checked?: boolean;
	readonly danger?: boolean;
	readonly submenu?: string;
};

export type TriggerItemSnapshot = {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly icon?: string;
	readonly avatar?: string;
	/** A page link's address: opening the inserted link reports it (`intent.openLink`). */
	readonly href?: string;
};

export type ReviewChangeSnapshot = {
	readonly kind: string;
	readonly block: string;
	readonly offset: number;
	readonly length: number;
	readonly text: string;
	readonly marks?: Readonly<Record<string, unknown>>;
	readonly at: number;
};
export type ReviewItemSnapshot = {
	readonly offset: number;
	readonly changes: readonly ReviewChangeSnapshot[];
	readonly id: string;
	readonly kind: string;
	readonly blockId: string;
	readonly content: string;
	readonly deletedText?: string;
	readonly author?: { readonly id: string; readonly name?: string; readonly color?: string };
	readonly canAccept: boolean;
	readonly canReject: boolean;
};

export type CommentThreadSnapshot = {
	readonly blockId: string | null;
	readonly offset: number;
	readonly length: number;
	readonly quote: string;
	readonly rev: number;
	readonly canReply: boolean;
	readonly canResolve: boolean;
	readonly canDelete: boolean;
	readonly id: string;
	readonly resolved: boolean;
	readonly comments: readonly {
		readonly id: string;
		readonly author: string;
		readonly authorId: string;
		readonly body: string;
		readonly at: number;
	}[];
};

/**
 * One slice per headless controller. Each is replaced whole when it changes, and
 * only changed slices cross the bridge (`diffSlices`).
 */
export type FlushBarrier = 'bridge' | 'local' | 'server';

export type DocumentDataSnapshot = {
	readonly data: Readonly<Record<string, unknown>>;
	readonly changedKeys: readonly string[];
	readonly origin: string | null;
	readonly revision: number;
	readonly access: RoomAccess | 'pending';
};

export type SurfaceStateSnapshot = {
	readonly documentData: DocumentDataSnapshot;
	readonly doc: {
		readonly version: number;
		readonly blocks: number;
		readonly empty: boolean;
		readonly readonly: boolean;
		readonly focused: boolean;
		readonly canUndo: boolean;
		readonly canRedo: boolean;
	};
	readonly selection: {
		readonly kind: 'none' | 'caret' | 'range' | 'blocks';
		readonly blockId: string | null;
		readonly blockType: string | null;
		readonly blockIds: readonly string[];
	};
	readonly toolbar: {
		readonly visible: boolean;
		readonly marks: Marks;
		readonly blockType: string | null;
		readonly collapsed: boolean;
	};
	readonly slash: {
		readonly open: boolean;
		readonly query: string;
		readonly items: readonly MenuItemSnapshot[];
		readonly selectedIndex: number;
	};
	readonly trigger: {
		readonly open: boolean;
		readonly trigger: string | null;
		readonly query: string;
		readonly items: readonly TriggerItemSnapshot[];
		readonly selectedIndex: number;
		readonly loading: boolean;
	};
	readonly blockMenu: {
		readonly open: boolean;
		readonly blockId: string | null;
		readonly items: readonly MenuItemSnapshot[];
		readonly selectedIndex: number;
		readonly submenu: string | null;
		readonly submenuItems: readonly MenuItemSnapshot[];
		readonly submenuIndex: number;
	};
	readonly find: {
		readonly available: boolean;
		readonly open: boolean;
		readonly query: string;
		readonly caseSensitive: boolean;
		readonly wholeWord: boolean;
		readonly regex: boolean;
		readonly count: number;
		readonly activeIndex: number;
		readonly error: string | null;
	};
	readonly table: {
		readonly active: boolean;
		readonly tableId: string | null;
		readonly rowIndex: number;
		readonly colIndex: number;
		readonly rows: number;
		readonly cols: number;
		readonly canMerge: boolean;
		readonly canSplit: boolean;
	};
	readonly link: {
		/** The caret or the range is on a link. */
		readonly active: boolean;
		readonly href: string | null;
		/** A link can be set here (an editable range or caret). */
		readonly canLink: boolean;
	};
	readonly review: {
		readonly available: boolean;
		readonly mode: 'edit' | 'suggest';
		readonly access: RoomAccess;
		readonly items: readonly ReviewItemSnapshot[];
	};
	readonly comments: {
		readonly available: boolean;
		readonly canComment: boolean;
		readonly loading: boolean;
		readonly pendingWrites: number;
		readonly error?: string;
		readonly activeThreadId: string | null;
		readonly threads: readonly CommentThreadSnapshot[];
	};
	readonly collab: {
		readonly mode: 'none' | 'webview' | 'host';
		readonly synced: boolean;
		readonly connectionState:
			| 'offline'
			| 'connecting'
			| 'connected'
			| 'disconnected'
			| 'refreshing'
			| 'refused';
		readonly persistenceState:
			| 'disabled'
			| 'loading'
			| 'ready'
			| 'saving'
			| 'blocked'
			| 'error'
			| 'clearing';
		readonly localReady: boolean;
		readonly roomSynced: boolean;
		readonly accessConfirmed: RoomAccess | 'pending';
		readonly pendingWrites: number;
		readonly saved: boolean;
		readonly refusal: { readonly code: number; readonly reason: string } | null;
		readonly access: RoomAccess;
		readonly peers: readonly {
			readonly clientId: number;
			readonly name: string;
			readonly color: string;
		}[];
	};
};

export type StateSlice = keyof SurfaceStateSnapshot;

export const INITIAL_STATE: SurfaceStateSnapshot = {
	documentData: { data: {}, changedKeys: [], origin: null, revision: 0, access: 'pending' },
	doc: {
		version: 0,
		blocks: 0,
		empty: true,
		readonly: false,
		focused: false,
		canUndo: false,
		canRedo: false
	},
	selection: { kind: 'none', blockId: null, blockType: null, blockIds: [] },
	toolbar: { visible: false, marks: {}, blockType: null, collapsed: true },
	slash: { open: false, query: '', items: [], selectedIndex: 0 },
	trigger: { open: false, trigger: null, query: '', items: [], selectedIndex: 0, loading: false },
	blockMenu: {
		open: false,
		blockId: null,
		items: [],
		selectedIndex: 0,
		submenu: null,
		submenuItems: [],
		submenuIndex: 0
	},
	find: {
		available: false,
		open: false,
		query: '',
		caseSensitive: false,
		wholeWord: false,
		regex: false,
		count: 0,
		activeIndex: -1,
		error: null
	},
	table: {
		active: false,
		tableId: null,
		rowIndex: -1,
		colIndex: -1,
		rows: 0,
		cols: 0,
		canMerge: false,
		canSplit: false
	},
	link: { active: false, href: null, canLink: false },
	review: { available: false, mode: 'edit', access: 'write', items: [] },
	comments: {
		loading: false,
		pendingWrites: 0,
		available: false,
		canComment: false,
		activeThreadId: null,
		threads: []
	},
	collab: {
		mode: 'none',
		synced: false,
		access: 'write',
		peers: [],
		connectionState: 'offline',
		persistenceState: 'disabled',
		localReady: true,
		roomSynced: false,
		accessConfirmed: 'write',
		pendingWrites: 0,
		saved: false,
		refusal: null
	}
};

export type BridgeRect = {
	readonly top: number;
	readonly left: number;
	readonly right: number;
	readonly bottom: number;
	readonly width: number;
	readonly height: number;
};

export type SurfaceLayoutSnapshot = {
	/** The document's height in CSS px (what an auto-height WebView takes). */
	readonly contentHeight: number;
	readonly viewportHeight: number;
	readonly scrollY: number;
	/** The caret (or the range's focus end) relative to the viewport. */
	readonly caretRect: BridgeRect | null;
	/** The caret's top relative to the document: `caretRect.top + scrollY`. */
	readonly caretDocY: number | null;
};

export const INITIAL_LAYOUT: SurfaceLayoutSnapshot = {
	contentHeight: 0,
	viewportHeight: 0,
	scrollY: 0,
	caretRect: null,
	caretDocY: null
};

// ── Commands ────────────────────────────────────────────────────────────────

export type ExportFormat = 'json' | 'html' | 'markdown' | 'yjs';

export type FindOptionsPatch = {
	readonly caseSensitive?: boolean;
	readonly wholeWord?: boolean;
	readonly regex?: boolean;
};

/** Every action the host can ask for. Each names an editor command or a controller action. */
export type HostCommand =
	| { readonly name: 'document.data' }
	| { readonly name: 'document.patch'; readonly patch: Record<string, unknown> }
	| { readonly name: 'focus' }
	| { readonly name: 'blur' }
	| { readonly name: 'undo' }
	| { readonly name: 'redo' }
	| { readonly name: 'toggleMark'; readonly mark: string; readonly value?: unknown }
	| { readonly name: 'setMark'; readonly mark: string; readonly value: unknown }
	| {
			readonly name: 'setBlockType';
			readonly type: string;
			readonly data?: Record<string, unknown>;
	  }
	| { readonly name: 'insertText'; readonly text: string }
	| { readonly name: 'insertBlocks'; readonly blocks: readonly BlockSpec[] }
	| { readonly name: 'indent' }
	| { readonly name: 'outdent' }
	| { readonly name: 'setSelection'; readonly selection: BridgeSelection }
	| { readonly name: 'scrollToCaret' }
	| { readonly name: 'export'; readonly format: ExportFormat }
	| { readonly name: 'link.set'; readonly href: string }
	| { readonly name: 'link.remove' }
	| { readonly name: 'insertion.begin'; readonly itemId?: string }
	| { readonly name: 'insertion.cancel'; readonly anchor: number }
	| { readonly name: 'insertion.commit'; readonly anchor: number; readonly block: BlockSpec }
	| { readonly name: 'slash.openInsert'; readonly place?: 'before' | 'after' }
	| { readonly name: 'slash.setQuery'; readonly query: string }
	| { readonly name: 'slash.move'; readonly delta: number }
	| { readonly name: 'slash.choose'; readonly id?: string; readonly index?: number }
	| { readonly name: 'slash.close' }
	| { readonly name: 'trigger.move'; readonly delta: number }
	| { readonly name: 'trigger.choose'; readonly index?: number }
	| { readonly name: 'trigger.close' }
	| { readonly name: 'blockMenu.open'; readonly blockId?: string }
	| { readonly name: 'blockMenu.openSubmenu'; readonly id: string }
	| { readonly name: 'blockMenu.closeSubmenu' }
	| { readonly name: 'blockMenu.activate'; readonly id: string }
	| { readonly name: 'blockMenu.close' }
	| { readonly name: 'find.open' }
	| { readonly name: 'find.close' }
	| {
			readonly name: 'find.setQuery';
			readonly query: string;
			readonly options?: FindOptionsPatch;
	  }
	| { readonly name: 'find.next' }
	| { readonly name: 'find.prev' }
	| { readonly name: 'find.replace'; readonly replacement: string }
	| { readonly name: 'find.replaceAll'; readonly replacement: string }
	| { readonly name: 'table.insert'; readonly rows?: number; readonly cols?: number }
	| { readonly name: 'table.addRow'; readonly where?: 'above' | 'below' }
	| { readonly name: 'table.addColumn'; readonly where?: 'left' | 'right' }
	| { readonly name: 'table.deleteRow' }
	| { readonly name: 'table.deleteColumn' }
	| { readonly name: 'table.moveRow'; readonly delta: -1 | 1 }
	| { readonly name: 'table.moveColumn'; readonly delta: -1 | 1 }
	| { readonly name: 'table.selectCells'; readonly ids: readonly string[] }
	| { readonly name: 'table.merge' }
	| { readonly name: 'table.split' }
	| { readonly name: 'review.select'; readonly id: string; readonly change?: number }
	| { readonly name: 'block.edit'; readonly blockId: string; readonly atomId?: string }
	| { readonly name: 'comments.reload' }
	| { readonly name: 'review.setMode'; readonly mode: 'edit' | 'suggest' }
	| { readonly name: 'review.accept'; readonly id: string }
	| { readonly name: 'review.reject'; readonly id: string }
	| { readonly name: 'review.acceptAll' }
	| { readonly name: 'review.rejectAll' }
	| { readonly name: 'comments.add'; readonly body: string }
	| { readonly name: 'comments.reply'; readonly threadId: string; readonly body: string }
	| {
			readonly name: 'comments.resolve';
			readonly threadId: string;
			readonly resolved?: boolean;
	  }
	| { readonly name: 'comments.remove'; readonly threadId: string }
	| { readonly name: 'comments.select'; readonly threadId: string | null }
	| {
			readonly name: 'block.patch';
			readonly blockId: string;
			readonly data: Record<string, unknown>;
	  }
	| { readonly name: 'custom'; readonly action: string; readonly payload?: unknown };

export type HostCommandName = HostCommand['name'];

// ── Messages ────────────────────────────────────────────────────────────────

export type HostToSurfaceMessage =
	| { readonly type: 'host.comments'; readonly message: CommentPayload<CommentFeed> }
	| {
			readonly type: 'host.result';
			readonly id: number;
			readonly progress?: number;
			readonly value?: unknown;
			readonly error?: string;
	  }
	| ({ readonly type: 'host.init' } & SurfaceInit)
	| ({ readonly type: 'host.reset' } & SurfaceInit)
	| { readonly type: 'host.theme'; readonly theme: ResolvedThemeVars }
	| { readonly type: 'host.readonly'; readonly readonly: boolean }
	| { readonly type: 'host.insets'; readonly insets: ViewportInsets }
	| { readonly type: 'host.watchLayout'; readonly enabled: boolean }
	| { readonly type: 'host.autoHeight'; readonly enabled: boolean }
	| { readonly type: 'host.close'; readonly reqId?: number }
	| { readonly type: 'host.resume'; readonly reqId?: number }
	| { readonly type: 'host.cancel'; readonly reqId: number }
	| {
			readonly type: 'host.flush';
			readonly reqId?: number;
			readonly barrier?: FlushBarrier;
			readonly close?: boolean;
	  }
	| { readonly type: 'host.cmd'; readonly cmd: HostCommand; readonly reqId?: number }
	| {
			readonly type: 'host.triggerResults';
			readonly searchId: number;
			readonly items: readonly TriggerItemSnapshot[];
	  }
	| { readonly type: 'crdt.apply'; readonly updates: readonly string[] }
	| { readonly type: 'collab.setCredentials'; readonly credentials: RoomCredentials }
	| { readonly type: 'collab.retry' }
	| { readonly type: 'host.purge'; readonly target: StorageTarget | string; readonly reqId: number }
	| { readonly type: 'collab.setToken'; readonly token: string | null }
	| { readonly type: 'collab.setUser'; readonly user: CollabUser };

export type SurfaceToHostMessage =
	| {
			readonly type: 'intent.native';
			readonly id: number;
			readonly action: NativeRequest;
			readonly reqId?: number;
	  }
	| { readonly type: 'intent.abort'; readonly id: number }
	| { readonly type: 'intent.edited'; readonly result: BlockEditResult }
	| { readonly type: 'intent.openMedia'; readonly media: MediaRequest }
	| {
			readonly type: 'surface.ready';
			readonly mode: SurfaceMode;
			readonly protocol: number;
			readonly edytor: string;
	  }
	| {
			readonly type: 'surface.hydrated';
			readonly docKey: string;
			/** The time the surface took to tear the previous document down and build this one. */
			readonly ms: number;
			readonly blocks: number;
	  }
	| { readonly type: 'surface.state'; readonly patch: Partial<SurfaceStateSnapshot> }
	| { readonly type: 'surface.layout'; readonly patch: Partial<SurfaceLayoutSnapshot> }
	| {
			readonly type: 'surface.doc';
			readonly doc: JsonDoc;
			/** The full CRDT state, base64 (CRDT-backed documents only). */
			readonly state?: string;
	  }
	| {
			readonly type: 'surface.ack';
			readonly reqId: number;
			readonly ok: boolean;
			readonly committed?: boolean;
			readonly revision?: number;
			readonly retain?: boolean;
			readonly state?: string;
			readonly result?: unknown;
			readonly error?: string;
	  }
	| { readonly type: 'surface.error'; readonly message: string; readonly stack?: string }
	| {
			readonly type: 'intent.openLink' | 'intent.openInternalLink' | 'intent.openExternalLink';
			readonly href: string;
	  }
	| {
			readonly type: 'intent.openPageLink';
			readonly page: { id: string; title: string; href?: string };
	  }
	| { readonly type: 'intent.copyBlockLink'; readonly blockId: string }
	| {
			readonly type: 'intent.openPage';
			readonly blockId: string;
			readonly data: Record<string, unknown>;
	  }
	| {
			readonly type: 'intent.triggerSearch';
			readonly searchId: number;
			readonly trigger: string;
			readonly query: string;
	  }
	| { readonly type: 'intent.token' }
	| { readonly type: 'intent.reseed'; readonly reopen?: boolean }
	| { readonly type: 'intent.refused'; readonly code: number; readonly reason: string }
	| { readonly type: 'intent.custom'; readonly event: string; readonly payload?: unknown }
	| {
			readonly type: 'intent.dnd';
			readonly phase: DndPhase;
			readonly blockIds: readonly string[];
			readonly targetBlockId?: string | null;
			readonly placement?: DndPlacement | null;
	  }
	| { readonly type: 'crdt.update'; readonly updates: readonly string[] };

export type DndPhase = 'pickup' | 'target' | 'drop' | 'select' | 'cancel';
export type DndPlacement = 'before' | 'after' | 'inside' | 'left' | 'right';
export type DndEvent = {
	readonly phase: DndPhase;
	readonly blockIds: readonly string[];
	readonly targetBlockId?: string | null;
	readonly placement?: DndPlacement | null;
};

export type HostMessageType = HostToSurfaceMessage['type'];
export type SurfaceMessageType = SurfaceToHostMessage['type'];

/** One transport frame: every message a side sends in one go. */
export type BridgeEnvelope<M> = {
	readonly docKey?: string;
	readonly v: typeof PROTOCOL_VERSION;
	/** The sender's session (`SurfaceInit.epoch`); `0` before the first `host.init`. */
	readonly epoch: number;
	readonly msgs: readonly M[];
};

const HOST_TYPES: ReadonlySet<string> = new Set<HostMessageType>([
	'host.init',
	'host.reset',
	'host.theme',
	'host.readonly',
	'host.insets',
	'host.watchLayout',
	'host.autoHeight',
	'host.close',
	'host.resume',
	'host.cancel',
	'host.flush',
	'host.cmd',
	'host.triggerResults',
	'host.result',
	'host.comments',
	'crdt.apply',
	'collab.setCredentials',
	'collab.retry',
	'host.purge',
	'collab.setToken',
	'collab.setUser'
]);

const SURFACE_TYPES: ReadonlySet<string> = new Set<SurfaceMessageType>([
	'surface.ready',
	'surface.hydrated',
	'surface.state',
	'surface.layout',
	'surface.doc',
	'surface.ack',
	'surface.error',
	'intent.native',
	'intent.abort',
	'intent.openMedia',
	'intent.edited',
	'intent.openLink',
	'intent.openInternalLink',
	'intent.openExternalLink',
	'intent.openPageLink',
	'intent.copyBlockLink',
	'intent.openPage',
	'intent.triggerSearch',
	'intent.token',
	'intent.reseed',
	'intent.refused',
	'intent.custom',
	'intent.dnd',
	'crdt.update'
]);

/** The surface's messages a host handles whatever session they come from. */
export const SESSIONLESS: ReadonlySet<string> = new Set<SurfaceMessageType>([
	'surface.ready',
	'surface.error'
]);

/** The surface's messages that leave at once, not with the next frame's batch. */
export const isUrgent = (type: string): boolean =>
	type === 'surface.ready' ||
	type === 'surface.hydrated' ||
	type === 'surface.ack' ||
	type === 'surface.error' ||
	type.startsWith('intent.');

export const envelope = <M>(msgs: readonly M[], epoch = 0, docKey?: string): BridgeEnvelope<M> => ({
	...(docKey !== undefined ? { docKey } : {}),
	v: PROTOCOL_VERSION,
	epoch,
	msgs
});

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const parse = <M>(raw: unknown, types: ReadonlySet<string>): BridgeEnvelope<M> | null => {
	let value: unknown = raw;
	if (typeof raw === 'string') {
		try {
			value = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!isObject(value) || value.v !== PROTOCOL_VERSION || !Array.isArray(value.msgs)) return null;
	const epoch = typeof value.epoch === 'number' && Number.isFinite(value.epoch) ? value.epoch : 0;
	const msgs = value.msgs.filter(
		(msg): msg is M => isObject(msg) && typeof msg.type === 'string' && types.has(msg.type)
	);
	return envelope(msgs, epoch, typeof value.docKey === 'string' ? value.docKey : undefined);
};

/**
 * Parse a frame the surface sent. `null` when it is not a version 1 envelope;
 * messages of an unknown type are dropped, so a newer surface degrades instead
 * of breaking an older host.
 */
export const parseSurfaceEnvelope = (raw: unknown): BridgeEnvelope<SurfaceToHostMessage> | null =>
	parse<SurfaceToHostMessage>(raw, SURFACE_TYPES);

const hasControlChar = (text: string): boolean => {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
};

/** Whether an external link URL is safe to hand to the host (`http:`, `https:`, `mailto:`, `tel:`). */
export const isSafeOpenHref = (href: unknown): href is string =>
	typeof href === 'string' &&
	href.length > 0 &&
	!hasControlChar(href) &&
	/^(https?:|mailto:|tel:)/i.test(href.trim());

/** Relative app routes only. Never reinterpret a scheme or authority as an internal path. */
export const isInternalHref = (href: unknown): href is string =>
	typeof href === 'string' &&
	!!href.trim() &&
	!hasControlChar(href) &&
	!/^(?:[a-z][\w+.-]*:|\/\/)|\\/i.test(href.trim());

/** Parse a frame the host sent (see `parseSurfaceEnvelope`). */
export const parseHostEnvelope = (raw: unknown): BridgeEnvelope<HostToSurfaceMessage> | null =>
	parse<HostToSurfaceMessage>(raw, HOST_TYPES);

/** U+2028 and U+2029: line terminators to an older JavaScript parser. */
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]`, 'g');

/**
 * The JavaScript a host injects to deliver a frame. The JSON travels as a string
 * literal, with every character that could end a script or a line escaped, so no
 * document content can ever run as code.
 */
export const injectionScript = (frame: BridgeEnvelope<HostToSurfaceMessage>): string => {
	const literal = JSON.stringify(JSON.stringify(frame))
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(LINE_SEPARATORS, (ch) => (ch.charCodeAt(0) === 0x2028 ? '\\u2028' : '\\u2029'));
	return `window.__edytorRecv&&window.__edytorRecv(${literal});true;`;
};

// ── Base64 ──────────────────────────────────────────────────────────────────

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = /* @__PURE__ */ (() => {
	const table = new Uint8Array(128).fill(255);
	for (let i = 0; i < B64.length; i++) table[B64.charCodeAt(i)] = i;
	// The URL-safe alphabet decodes too.
	table[45] = 62;
	table[95] = 63;
	return table;
})();

/** Bytes per chunk: a multiple of 3, so every chunk but the last encodes without padding. */
const CHUNK = 3 * 4096;

/**
 * Encode bytes as base64. It builds the string in chunks, never spreading the
 * bytes as arguments, so an update of any size stays off the call stack. No
 * `Buffer`, `btoa` or `TextEncoder`.
 */
export const encodeBase64 = (bytes: Uint8Array): string => {
	const parts: string[] = [];
	for (let start = 0; start < bytes.length; start += CHUNK) {
		const end = Math.min(start + CHUNK, bytes.length);
		let out = '';
		let i = start;
		for (; i + 2 < end; i += 3) {
			const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
			out += B64[n >> 18]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
		}
		if (i < end) {
			const rest = end - i;
			const n = (bytes[i]! << 16) | (rest === 2 ? bytes[i + 1]! << 8 : 0);
			out += B64[n >> 18]! + B64[(n >> 12) & 63]!;
			out += rest === 2 ? B64[(n >> 6) & 63]! + '=' : '==';
		}
		parts.push(out);
	}
	return parts.join('');
};

/**
 * Decode base64 (standard or URL-safe alphabet, padded or not, whitespace
 * ignored). Throws a `RangeError` on any other character or a truncated input.
 */
export const decodeBase64 = (text: string): Uint8Array => {
	let length = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 61 || code === 32 || code === 10 || code === 13 || code === 9) continue;
		if (code > 127 || B64_LOOKUP[code] === 255) throw new RangeError('Invalid base64 input');
		length++;
	}
	if (length % 4 === 1) throw new RangeError('Invalid base64 length');
	const out = new Uint8Array(Math.floor((length * 3) / 4));
	let acc = 0;
	let bits = 0;
	let at = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 61 || code === 32 || code === 10 || code === 13 || code === 9) continue;
		acc = ((acc << 6) | B64_LOOKUP[code]!) & 0xffffff;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[at++] = (acc >> bits) & 255;
		}
	}
	return out;
};

/** UTF-8 bytes of a string (no `TextEncoder`: Hermes has shipped without one). */
export const utf8Encode = (text: string): Uint8Array => {
	const out: number[] = [];
	for (let i = 0; i < text.length; i++) {
		let code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
				i++;
			}
		}
		if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
		if (code < 0x80) out.push(code);
		else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
		else if (code < 0x10000)
			out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
		else
			out.push(
				0xf0 | (code >> 18),
				0x80 | ((code >> 12) & 63),
				0x80 | ((code >> 6) & 63),
				0x80 | (code & 63)
			);
	}
	return Uint8Array.from(out);
};

/** The string a UTF-8 byte sequence spells; malformed bytes decode to U+FFFD. */
export const utf8Decode = (bytes: Uint8Array): string => {
	const parts: string[] = [];
	let out = '';
	for (let i = 0; i < bytes.length; ) {
		const lead = bytes[i++]!;
		let code = 0xfffd;
		const more = lead < 0x80 ? 0 : lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : -1;
		if (more === 0) code = lead;
		else if (more > 0 && lead < 0xf8 && i + more <= bytes.length) {
			let value = lead & (0xff >> (more + 2));
			let ok = true;
			for (let k = 0; k < more; k++) {
				const next = bytes[i + k]!;
				if ((next & 0xc0) !== 0x80) ok = false;
				value = (value << 6) | (next & 63);
			}
			if (ok) {
				i += more;
				code = value;
			}
		}
		if (code > 0x10ffff) code = 0xfffd;
		if (code >= 0x10000) {
			code -= 0x10000;
			out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
		} else out += String.fromCharCode(code);
		if (out.length >= 8192) {
			parts.push(out);
			out = '';
		}
	}
	parts.push(out);
	return parts.join('');
};

// ── Slice diffing ───────────────────────────────────────────────────────────

/**
 * The slices of `next` that differ from the last ones seen, or `null` when none
 * does. A slice is compared by its JSON, so a controller that rebuilds an equal
 * object costs nothing on the bridge: an idle editor sends no state at all.
 */
export type SliceDiffer<T extends object> = {
	diff(next: T): Partial<T> | null;
	/** Forget what was sent: the next `diff` returns every slice. */
	reset(): void;
};

export const createSliceDiffer = <T extends object>(): SliceDiffer<T> => {
	let sent = new Map<keyof T, string>();
	return {
		diff(next) {
			const patch: Partial<T> = {};
			let changed = false;
			for (const key of Object.keys(next) as (keyof T)[]) {
				const json = JSON.stringify(next[key]) ?? 'null';
				if (sent.get(key) === json) continue;
				sent.set(key, json);
				patch[key] = next[key];
				changed = true;
			}
			return changed ? patch : null;
		},
		reset() {
			sent = new Map();
		}
	};
};

/** One-off form of `createSliceDiffer`: the slices of `next` that differ from `prev`. */
export const diffSlices = <T extends object>(prev: T, next: T): Partial<T> | null => {
	const patch: Partial<T> = {};
	let changed = false;
	for (const key of Object.keys(next) as (keyof T)[]) {
		if (prev[key] === next[key]) continue;
		if (JSON.stringify(prev[key]) === JSON.stringify(next[key])) continue;
		patch[key] = next[key];
		changed = true;
	}
	return changed ? patch : null;
};

/**
 * Apply a patch of slices. Untouched slices keep their identity, so a React
 * selector over one slice does not re-render when another changes; with nothing
 * to apply, `prev` itself is returned.
 */
export const applySlices = <T extends object>(prev: T, patch: Partial<T>): T => {
	let next: T | null = null;
	for (const key of Object.keys(patch) as (keyof T)[]) {
		const value = patch[key];
		if (value === undefined || !(key in prev) || prev[key] === value) continue;
		(next ??= { ...prev })[key] = value as T[keyof T];
	}
	return next ?? prev;
};

export type {
	CommentFeed,
	CommentPayload,
	CommentPermissions,
	CommentRequest,
	CommentResult,
	CommentSnapshot
} from './comments.js';
