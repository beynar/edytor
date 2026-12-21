import {
	createContext,
	createElement,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ComponentType,
	type CSSProperties,
	type ReactNode
} from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { buildEditor, createEditor, type EditorOptions } from '../core/editor.js';
import type {
	AtomDef,
	BlockDef,
	BlockId,
	BlockRecord,
	Editor,
	JsonDoc,
	KeyHandler,
	MarkDef,
	Plugin,
	Selection
} from '../core/types.js';
import type { DocumentSemanticsConfig } from '../crdt/document.js';
import {
	applyRoomAccess,
	connectSync,
	createCrdtBackend,
	createPresence,
	mountRemoteCarets,
	type CrdtBackend,
	type PresenceHandle,
	type PresenceUser,
	type RoomAccess,
	type SyncHandle
} from '../collab-entry.js';
import {
	staticTree,
	staticTreeFromEditor,
	type StaticElementNode,
	type StaticNode
} from '../ssr/tree.js';
import { BLOCK_ATTR, CONTENT_ATTR } from '../view/domSelection.js';
import { createView } from '../view/view.js';

export type {
	BlockDef,
	BlockRecord,
	Editor,
	EditorOptions,
	JsonDoc,
	MarkDef,
	Plugin,
	PresenceHandle,
	PresenceUser,
	RoomAccess,
	SyncHandle
};

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const NOOP = () => {};
const WRAPPER_STYLE: CSSProperties = { position: 'relative' };

let mountingViews = 0;
const destroyedEditors = new WeakSet<Editor>();

const renderRoot = (root: Root, element: ReactNode): void => {
	if (mountingViews === 0) {
		mountingViews++;
		try {
			flushSync(() => {
				root.render(element);
			});
		} finally {
			mountingViews--;
		}
	} else {
		root.render(element);
	}
};

// ── Static SSR Tree → React Elements ────────────────────────────────────────

const VOID_TAGS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr'
]);

const ATTR_MAP: Record<string, string> = {
	class: 'className',
	for: 'htmlFor',
	tabindex: 'tabIndex',
	readonly: 'readOnly',
	contenteditable: 'contentEditable',
	spellcheck: 'spellCheck',
	colspan: 'colSpan',
	rowspan: 'rowSpan',
	autocorrect: 'autoCorrect',
	autocomplete: 'autoComplete',
	autocapitalize: 'autoCapitalize',
	autoplay: 'autoPlay',
	playsinline: 'playsInline',
	maxlength: 'maxLength',
	minlength: 'minLength',
	crossorigin: 'crossOrigin',
	datetime: 'dateTime',
	srcset: 'srcSet'
};

const BOOL_ATTRS = new Set([
	'disabled',
	'hidden',
	'readonly',
	'open',
	'controls',
	'loop',
	'muted',
	'autoplay',
	'playsinline'
]);

const NUMERIC_ATTRS = new Set(['colspan', 'rowspan', 'tabindex']);

const parseStyle = (css: string): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const part of css.split(';')) {
		const colon = part.indexOf(':');
		if (colon <= 0) continue;
		const rawKey = part.slice(0, colon).trim();
		const val = part.slice(colon + 1).trim();
		if (!rawKey || !val) continue;
		const key = rawKey.startsWith('--')
			? rawKey
			: rawKey.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
		out[key] = val;
	}
	return out;
};

const mapStaticAttrs = (
	tag: string,
	attrs: Readonly<Record<string, string>> | undefined,
	index: number
): Record<string, unknown> => {
	const props: Record<string, unknown> = { key: attrs?.id ?? String(index) };
	if (!attrs) return props;
	for (const [rawKey, value] of Object.entries(attrs)) {
		const lower = rawKey.toLowerCase();
		if (
			lower === 'data-edytor-block' ||
			lower === 'data-edytor-atom' ||
			(tag === 'a' && lower === 'href' && value.startsWith('#'))
		) {
			props.suppressHydrationWarning = true;
		}
		if (lower === 'style') {
			props.style = parseStyle(value);
			continue;
		}
		if (lower === 'checked') {
			if (value !== 'false') {
				props.defaultChecked = true;
				props.readOnly = true;
			}
			continue;
		}
		if (lower === 'value' && tag === 'input') {
			props.defaultValue = value;
			props.readOnly = true;
			continue;
		}
		if (lower === 'contenteditable') {
			props.contentEditable = value;
			props.suppressContentEditableWarning = true;
			continue;
		}
		if (lower === 'spellcheck') {
			props.spellCheck = value !== 'false';
			continue;
		}
		const mapped = ATTR_MAP[lower] ?? rawKey;
		if (BOOL_ATTRS.has(lower)) {
			props[mapped] = value !== 'false';
			continue;
		}
		if (NUMERIC_ATTRS.has(lower)) {
			const num = Number(value);
			props[mapped] = Number.isNaN(num) ? value : num;
			continue;
		}
		props[mapped] = value;
	}
	return props;
};

const renderStaticNode = (node: StaticNode, index: number): ReactNode => {
	if (typeof node === 'string') return node;
	const el: StaticElementNode = node;
	const tag = el.tag;
	const props = mapStaticAttrs(tag, el.attrs, index);
	if (VOID_TAGS.has(tag) || !el.children?.length) {
		return createElement(tag, props);
	}
	let preLeadingDone = tag !== 'pre';
	const children = el.children.map((child, i) => {
		if (!preLeadingDone) {
			if (typeof child === 'string') {
				if (child.length === 0) return child;
				preLeadingDone = true;
				if (child.startsWith('\n') || child.startsWith('\r')) {
					return createElement('span', { key: String(i) }, child);
				}
				return child;
			}
			preLeadingDone = true;
		}
		return renderStaticNode(child, i);
	});
	return createElement(tag, props, ...children);
};

const renderStaticNodes = (nodes: readonly StaticNode[]): ReactNode[] =>
	nodes.map(renderStaticNode);

// ── Shallow Equality for Selector Snapshots ─────────────────────────────────

const isPlainObject = (v: object): boolean => {
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
};

const shallowEqual = (a: unknown, b: unknown): boolean => {
	if (Object.is(a, b)) return true;
	if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!Object.is(a[i], b[i])) return false;
		}
		return true;
	}
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	const aObj = a as Record<string, unknown>;
	const bObj = b as Record<string, unknown>;
	const aKeys = Object.keys(aObj);
	const bKeys = Object.keys(bObj);
	if (aKeys.length !== bKeys.length) return false;
	for (const k of aKeys) {
		if (!Object.prototype.hasOwnProperty.call(bObj, k) || !Object.is(aObj[k], bObj[k])) {
			return false;
		}
	}
	return true;
};

// ── Editor Context ──────────────────────────────────────────────────────────

const EditorContext = createContext<Editor | null>(null);

/**
 * Read the nearest {@link Editor} instance provided by `<Edytor>`, `<CollaborativeEdytor>`,
 * or a custom block mounted with {@link reactBlock}.
 */
export const useEdytorContext = (): Editor => {
	const editor = useContext(EditorContext);
	if (!editor) {
		throw new Error('useEdytorContext() must be called inside <Edytor> or <CollaborativeEdytor>.');
	}
	return editor;
};

// ── Hooks ───────────────────────────────────────────────────────────────────

/**
 * Create and manage a single stable {@link Editor} instance for the lifetime of a React component.
 * Safe under React 18/19 StrictMode and SSR; synchronizes `options.readonly` updates automatically.
 */
export const useEdytor = (options?: EditorOptions): Editor => {
	const optsRef = useRef(options);
	optsRef.current = options;

	const [, forceRender] = useState(0);
	const stateRef = useRef<{
		editor: Editor;
		alive: boolean;
		destroyed: boolean;
		snapshot: JsonDoc | null;
	} | null>(null);
	if (!stateRef.current) {
		stateRef.current = {
			editor: createEditor(options),
			alive: true,
			destroyed: false,
			snapshot: null
		};
	}

	const readonly = options?.readonly;
	const lastRoRef = useRef(readonly);
	useEffect(() => {
		if (readonly === lastRoRef.current) return;
		lastRoRef.current = readonly;
		if (!stateRef.current!.destroyed) {
			mountingViews++;
			try {
				stateRef.current!.editor.readonly = Boolean(readonly);
			} finally {
				mountingViews--;
			}
		}
	}, [readonly]);

	useEffect(() => {
		const state = stateRef.current!;
		state.alive = true;
		if (state.destroyed) {
			const latestOpts = optsRef.current;
			state.editor = createEditor({
				...latestOpts,
				initial: state.snapshot ?? latestOpts?.initial
			});
			state.destroyed = false;
			state.snapshot = null;
			lastRoRef.current = latestOpts?.readonly;
			forceRender((n) => n + 1);
		}
		return () => {
			state.alive = false;
			queueMicrotask(() => {
				if (!state.alive && !state.destroyed) {
					state.snapshot = state.editor.doc.toJSON();
					state.destroyed = true;
					destroyedEditors.add(state.editor);
					state.editor.destroy();
				}
			});
		};
	}, []);

	return stateRef.current.editor;
};

/** Options for {@link useCollaborativeEdytor}. */
export type UseCollaborativeEdytorOptions = {
	/** Room identifier for collaboration and local persistence. */
	room: string;
	/** Optional WebSocket server base URL. Omit for offline-only CRDT persistence. */
	url?: string;
	/** Persist document updates locally in IndexedDB (defaults to `true`). */
	offline?: boolean;
	/** Separate cached copies by signed-in account and organisation. */
	storageNamespace?: string;
	/** Auth token string or async token getter passed to the sync server. */
	token?: string | (() => string | Promise<string>);
	/** Local collaborator identity published to awareness. */
	user?: PresenceUser;
	/** Initial document seeded once when the room has no blocks after syncing. */
	initial?: JsonDoc;
	/** Plugins installed on the collaborative editor. */
	plugins?: readonly Plugin[];
	/** Custom block definitions registered on the editor. */
	blocks?: Record<string, BlockDef>;
	/** Custom mark definitions registered on the editor. */
	marks?: Record<string, MarkDef>;
	/** Custom inline atom definitions registered on the editor. */
	atoms?: Record<string, AtomDef>;
	/** Custom keyboard shortcut handlers. */
	keymap?: Record<string, KeyHandler>;
	/** Default block type created for new paragraphs (defaults to `'paragraph'`). */
	defaultBlockType?: string;
	/** Structural roles and mark edges adopted by the CRDT index. */
	semantics?: DocumentSemanticsConfig;
	/** Placeholder text shown when the document or default block is empty. */
	placeholder?: string;
	/** Force read-only mode regardless of room access level. */
	readonly?: boolean;
	/** Initial access before the server grant. Rooms default to read and local sessions to write. */
	initialAccess?: RoomAccess;
	/** Called whenever the room's granted access level changes. */
	onAccess?: (access: RoomAccess) => void;
	/** Called when the server triggers a room re-seed (`4410`) and the session rebuilds. */
	onReseed?: () => void;
	/** Called when the server refuses a connection (e.g. authentication failure). */
	onRefused?: (refusal: { code: number; reason: string }) => void;
	/** Optional extra query parameters attached to the WebSocket URL. */
	params?: Record<string, string>;
};

/** Return value of {@link useCollaborativeEdytor}. */
export type CollaborativeEdytorHandle = {
	/** Active editor instance (ephemeral read-only local editor during SSR, CRDT-backed on client). */
	readonly editor: Editor;
	/** Live presence handle on the client once connected, or `null` during SSR / before mount. */
	readonly presence: PresenceHandle | null;
	/** Current room access level (`'write' | 'suggest' | 'comment' | 'read'`). */
	readonly access: RoomAccess;
	/** Live sync handle on the client once connected, or `null` during SSR / before mount. */
	readonly sync: SyncHandle | null;
};

type CollabSession = {
	key: string;
	backend: CrdtBackend | null;
	editor: Editor;
	alive: boolean;
	destroyed: boolean;
	recreating: boolean;
};

const hasInitialBlocks = (doc?: JsonDoc): boolean =>
	Boolean(doc && Array.isArray(doc.children) && doc.children.length > 0);

const createCollabSession = (key: string, opts: UseCollaborativeEdytorOptions): CollabSession => {
	if (typeof window === 'undefined') {
		const editor = createEditor({
			initial: opts.initial,
			plugins: opts.plugins,
			blocks: opts.blocks,
			marks: opts.marks,
			atoms: opts.atoms,
			keymap: opts.keymap,
			defaultBlockType: opts.defaultBlockType,
			placeholder: opts.placeholder,
			readonly: true
		});
		return { key, backend: null, editor, alive: true, destroyed: false, recreating: false };
	}
	const backend = createCrdtBackend({
		defaultType: opts.defaultBlockType,
		...(opts.semantics !== undefined ? { semantics: opts.semantics } : {})
	});
	const initialRo =
		Boolean(opts.readonly) ||
		(!!opts.url && !opts.initialAccess) ||
		opts.initialAccess === 'read' ||
		opts.initialAccess === 'comment' ||
		hasInitialBlocks(opts.initial);
	const editor = buildEditor(
		backend,
		{
			plugins: opts.plugins,
			blocks: opts.blocks,
			marks: opts.marks,
			atoms: opts.atoms,
			keymap: opts.keymap,
			defaultBlockType: opts.defaultBlockType,
			placeholder: opts.placeholder,
			readonly: initialRo
		},
		false
	);
	return { key, backend, editor, alive: true, destroyed: false, recreating: false };
};

const useCollaborativeSession = (
	options: UseCollaborativeEdytorOptions
): { handle: CollaborativeEdytorHandle; ready: boolean } => {
	const [generation, setGeneration] = useState(0);
	const offline = options.offline !== false;
	const roomKey = `${options.room}\0${options.url ?? ''}\0${offline ? 1 : 0}\0${options.storageNamespace ?? ''}\0${generation}`;

	const optsRef = useRef(options);
	optsRef.current = options;

	const sessionRef = useRef<CollabSession | null>(null);
	if (!sessionRef.current || sessionRef.current.key !== roomKey) {
		sessionRef.current = createCollabSession(roomKey, options);
	}
	const session = sessionRef.current;

	const [connection, setConnection] = useState<{
		session: CollabSession | null;
		sync: SyncHandle | null;
		presence: PresenceHandle | null;
		access: RoomAccess;
		ready: boolean;
	}>(() => ({
		session: null,
		sync: null,
		presence: null,
		access: options.initialAccess ?? (options.url ? 'read' : 'write'),
		ready: false
	}));
	const lastTokenRef = useRef(options.token);

	useEffect(() => {
		const current = session;
		if (!current.backend) return;
		if (current.destroyed) {
			if (!current.recreating) {
				current.recreating = true;
				setGeneration((g) => g + 1);
			}
			return;
		}
		current.alive = true;

		const o = optsRef.current;
		lastTokenRef.current = o.token;
		const backend = current.backend;
		let isReady = !hasInitialBlocks(o.initial) || backend.order().length > 0;
		const markReady = () => {
			if (isReady || !current.alive) return;
			isReady = true;
			setConnection((prev) =>
				prev.session === current && !prev.ready ? { ...prev, ready: true } : prev
			);
		};
		let offReady: (() => void) | null = null;
		if (!isReady) {
			offReady = backend.onChange(() => {
				if (backend.order().length > 0) {
					offReady?.();
					offReady = null;
					markReady();
				}
			});
		}

		const sync = connectSync(backend, {
			room: o.room,
			url: o.url,
			offline: o.offline,
			storageNamespace: o.storageNamespace,
			token: o.token,
			user: o.user,
			initialAccess: o.initialAccess,
			params: o.params,
			onSynced: () => {
				const init = optsRef.current.initial;
				if (init && sync.access === 'write' && backend.order().length === 0) {
					backend.seed(init);
				}
				offReady?.();
				offReady = null;
				markReady();
			},
			onRefused: (refusal) => optsRef.current.onRefused?.(refusal),
			onReseed: () => {
				optsRef.current.onReseed?.();
				setGeneration((g) => g + 1);
			}
		});
		const presence = createPresence(current.editor, sync.awareness, o.user);
		if (!isReady && backend.order().length > 0) {
			isReady = true;
			offReady?.();
			offReady = null;
		}
		setConnection({
			session: current,
			sync,
			presence,
			access: sync.access,
			ready: isReady
		});

		return () => {
			offReady?.();
			offReady = null;
			presence.destroy();
			sync.destroy();
			current.alive = false;
			queueMicrotask(() => {
				if (!current.alive && !current.destroyed) {
					current.destroyed = true;
					destroyedEditors.add(current.editor);
					current.editor.destroy();
					current.backend?.destroy();
				}
			});
		};
	}, [session]);

	const activeConnection = connection.session === session ? connection : null;
	const sync = activeConnection ? activeConnection.sync : null;
	const presence = activeConnection ? activeConnection.presence : null;
	const access = activeConnection
		? activeConnection.access
		: (options.initialAccess ?? (options.url ? 'read' : 'write'));
	const ready =
		Boolean(activeConnection?.ready) ||
		(session.backend !== null && !session.destroyed && session.backend.order().length > 0);

	useEffect(() => {
		if (!sync || session.destroyed) return;
		mountingViews++;
		let off: (() => void) | undefined;
		try {
			off = applyRoomAccess(session.editor, sync, {
				readonly: Boolean(options.readonly) || !ready,
				onAccess: (nextAccess) => {
					setConnection((prev) =>
						prev.session === session && prev.access !== nextAccess
							? { ...prev, access: nextAccess }
							: prev
					);
					optsRef.current.onAccess?.(nextAccess);
				}
			});
		} finally {
			mountingViews--;
		}
		return off;
	}, [session, sync, options.readonly, ready]);

	useEffect(() => {
		if (!sync || session.destroyed) {
			lastTokenRef.current = options.token;
			return;
		}
		if (options.token === lastTokenRef.current) return;
		lastTokenRef.current = options.token;
		sync.setToken(options.token);
	}, [session, sync, options.token]);

	const userName = options.user?.name;
	const userColor = options.user?.color;
	useEffect(() => {
		if (!sync || session.destroyed || userName === undefined) return;
		const prev = sync.awareness.getLocalState()?.user as { color?: string } | undefined;
		const color = userColor ?? (typeof prev?.color === 'string' ? prev.color : undefined);
		sync.awareness.setLocalStateField('user', {
			name: userName,
			...(color ? { color } : {})
		});
	}, [session, sync, userName, userColor]);

	const handle = useMemo(
		() => ({ editor: session.editor, presence, access, sync }),
		[session.editor, presence, access, sync]
	);

	return { handle, ready };
};

/**
 * Create and manage a CRDT-backed collaborative {@link Editor} with sync, room access enforcement,
 * and awareness presence. Completely SSR-safe: creates an ephemeral read-only local editor on the
 * server without opening WebSockets or IndexedDB.
 */
export const useCollaborativeEdytor = (
	options: UseCollaborativeEdytorOptions
): CollaborativeEdytorHandle => useCollaborativeSession(options).handle;

/**
 * Subscribe to a derived slice of {@link Editor} state using `useSyncExternalStore`.
 * Caches snapshots by editor version, selection, and readonly state and preserves object identity
 * via `equals` (defaulting to shallow equality) so inline object selectors never loop in React 19.
 */
export const useEditorState = <T>(
	editor: Editor | null | undefined,
	selector: (editor: Editor) => T,
	equals?: (a: T, b: T) => boolean
): T | undefined => {
	const selectorRef = useRef(selector);
	selectorRef.current = selector;
	const equalsRef = useRef(equals);
	equalsRef.current = equals;

	const cacheRef = useRef<{
		has: boolean;
		editor: Editor | null | undefined;
		selector: ((editor: Editor) => T) | null;
		version: number;
		sel: Selection;
		ro: boolean;
		value: T | undefined;
	}>({
		has: false,
		editor: undefined,
		selector: null,
		version: -1,
		sel: null,
		ro: false,
		value: undefined
	});

	const subscribe = useCallback(
		(onStoreChange: () => void) => (editor ? editor.subscribe(onStoreChange) : NOOP),
		[editor]
	);

	const getSnapshot = useCallback((): T | undefined => {
		const cache = cacheRef.current;
		if (!editor) {
			if (!cache.has || cache.editor !== null) {
				cache.has = true;
				cache.editor = null;
				cache.selector = null;
				cache.version = -1;
				cache.sel = null;
				cache.ro = false;
				cache.value = undefined;
			}
			return undefined;
		}
		const selFn = selectorRef.current;
		if (
			cache.has &&
			cache.editor === editor &&
			cache.selector === selFn &&
			cache.version === editor.version &&
			cache.sel === editor.selection &&
			cache.ro === editor.readonly
		) {
			return cache.value;
		}
		const next = selFn(editor);
		const same =
			cache.has &&
			cache.editor === editor &&
			(equalsRef.current
				? equalsRef.current(cache.value as T, next)
				: shallowEqual(cache.value, next));
		const value = same ? cache.value : next;
		cache.has = true;
		cache.editor = editor;
		cache.selector = selFn;
		cache.version = editor.version;
		cache.sel = editor.selection;
		cache.ro = editor.readonly;
		cache.value = value;
		return value;
	}, [editor]);

	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
};

// ── Components ──────────────────────────────────────────────────────────────

/** Props for {@link EdytorContent}. */
export type EdytorContentProps = {
	/** The editor instance to mount into the contentEditable host element. */
	editor: Editor;
	/** Render static semantic SSR HTML prior to client mount (defaults to `true`). */
	ssr?: boolean;
	/** Optional document JSON used for static SSR rendering instead of `editor.doc`. */
	ssrDoc?: JsonDoc;
	/** Optional HTML `id` on the host element. */
	id?: string;
	/** Optional CSS class name on the host element. */
	className?: string;
	/** HTML `translate` attribute (defaults to `'no'`). */
	translate?: 'yes' | 'no';
	/** HTML `spellCheck` attribute (defaults to `true`). */
	spellCheck?: boolean;
	/** HTML `autocorrect` attribute written onto the host element (defaults to `'off'`). */
	autoCorrect?: 'on' | 'off';
	/** HTML `autocomplete` attribute written onto the host element (defaults to `'off'`). */
	autoComplete?: 'on' | 'off';
	/** Optional HTML `autoCapitalize` attribute on the host element. */
	autoCapitalize?: string;
	/** Accessible label for the editing surface. */
	'aria-label'?: string;
	/** Accessible labelledby ID reference for the editing surface. */
	'aria-labelledby'?: string;
	/** Accessible describedby ID reference for the editing surface. */
	'aria-describedby'?: string;
};

const EdytorHost = ({
	editor,
	ssr = true,
	ssrDoc,
	holdSsr = false,
	id,
	className,
	translate = 'no',
	spellCheck = true,
	autoCorrect = 'off',
	autoComplete = 'off',
	autoCapitalize,
	'aria-label': ariaLabel,
	'aria-labelledby': ariaLabelledby,
	'aria-describedby': ariaDescribedby
}: EdytorContentProps & { holdSsr?: boolean }): ReactNode => {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const [mounted, setMounted] = useState(false);

	useIsomorphicLayoutEffect(() => {
		setMounted(true);
	}, []);

	const live = mounted && !holdSsr;

	useIsomorphicLayoutEffect(() => {
		const host = hostRef.current;
		if (!live || !host) return;
		host.setAttribute('autocorrect', autoCorrect);
		host.setAttribute('autocomplete', autoComplete);
	}, [live, autoCorrect, autoComplete]);

	useIsomorphicLayoutEffect(() => {
		const host = hostRef.current;
		if (!host || destroyedEditors.has(editor)) return;
		if (!live) {
			host.setAttribute('data-edytor', '');
			host.setAttribute('role', 'textbox');
			host.setAttribute('aria-multiline', 'true');
			return;
		}
		mountingViews++;
		let view: ReturnType<typeof createView>;
		try {
			view = createView(editor, host);
		} finally {
			mountingViews--;
		}
		return () => {
			view.destroy();
		};
	}, [live, editor]);

	const showSsr = (!mounted || holdSsr) && ssr !== false;
	const ssrChildren = showSsr
		? renderStaticNodes(
				ssrDoc !== undefined ? staticTree(ssrDoc, editor) : staticTreeFromEditor(editor)
			)
		: null;

	return createElement(
		'div',
		{
			ref: hostRef,
			id,
			className,
			role: 'textbox',
			'aria-multiline': true,
			'aria-label': ariaLabel,
			'aria-labelledby': ariaLabelledby,
			'aria-describedby': ariaDescribedby,
			'data-edytor': '',
			translate,
			spellCheck,
			autoCapitalize
		},
		ssrChildren
	);
};

/**
 * Mounts the imperative Edytor DOM view for an existing {@link Editor} instance.
 * Renders a static React element tree during SSR and the initial hydration pass for zero hydration
 * warnings, then swaps seamlessly to the live imperative view before browser paint for zero CLS.
 */
export const EdytorContent = (props: EdytorContentProps): ReactNode =>
	createElement(EdytorHost, props);

/** Props for {@link Edytor}. */
export type EdytorProps = EditorOptions &
	Omit<EdytorContentProps, 'editor'> & {
		/** Called when the editor instance is ready. */
		onEditor?: (editor: Editor) => void;
		/** Optional React children or render function receiving the {@link Editor} instance. */
		children?: ReactNode | ((editor: Editor) => ReactNode);
	};

/**
 * All-in-one React editor component combining {@link useEdytor}, {@link EdytorContent},
 * and `EditorContext` (accessible via {@link useEdytorContext}).
 */
export const Edytor = ({
	backend,
	initial,
	plugins,
	blocks,
	marks,
	atoms,
	keymap,
	defaultBlockType,
	placeholder,
	readonly,
	ssr,
	ssrDoc,
	id,
	className,
	translate,
	spellCheck,
	autoCorrect,
	autoComplete,
	autoCapitalize,
	'aria-label': ariaLabel,
	'aria-labelledby': ariaLabelledby,
	'aria-describedby': ariaDescribedby,
	onEditor,
	children
}: EdytorProps): ReactNode => {
	const editor = useEdytor({
		backend,
		initial,
		plugins,
		blocks,
		marks,
		atoms,
		keymap,
		defaultBlockType,
		placeholder,
		readonly
	});

	const onEditorRef = useRef(onEditor);
	onEditorRef.current = onEditor;
	useEffect(() => {
		if (destroyedEditors.has(editor)) return;
		onEditorRef.current?.(editor);
	}, [editor]);

	const renderedChildren = typeof children === 'function' ? children(editor) : children;

	return createElement(
		EditorContext.Provider,
		{ value: editor },
		createElement(EdytorContent, {
			editor,
			ssr,
			ssrDoc,
			id,
			className,
			translate,
			spellCheck,
			autoCorrect,
			autoComplete,
			autoCapitalize,
			'aria-label': ariaLabel,
			'aria-labelledby': ariaLabelledby,
			'aria-describedby': ariaDescribedby
		}),
		renderedChildren
	);
};

const contentOf = (root: HTMLElement, id: BlockId): HTMLElement | undefined => {
	const blockEl = root.querySelector(`[${BLOCK_ATTR}="${id.replace(/["\\]/g, '\\$&')}"]`);
	return blockEl
		? ([...blockEl.querySelectorAll(`[${CONTENT_ATTR}]`)].find(
				(el) => el.closest(`[${BLOCK_ATTR}]`) === blockEl
			) as HTMLElement | undefined)
		: undefined;
};

/** Props for {@link CollaborativeEdytor}. */
export type CollaborativeEdytorProps = UseCollaborativeEdytorOptions &
	Omit<EdytorContentProps, 'editor' | 'ssrDoc'> & {
		/** Called whenever the collaborative editor instance is created or rebuilt. */
		onEditor?: (editor: Editor) => void;
		/** Called whenever the collaborative presence handle connects or resets. */
		onPresence?: (presence: PresenceHandle | null) => void;
		/** Optional React children or render function receiving the editor and collaborative handle. */
		children?: ReactNode | ((editor: Editor, handle: CollaborativeEdytorHandle) => ReactNode);
	};

/**
 * All-in-one collaborative React editor combining {@link useCollaborativeEdytor},
 * {@link EdytorContent}, remote caret overlays, and `EditorContext`.
 */
export const CollaborativeEdytor = ({
	room,
	url,
	offline,
	storageNamespace,
	token,
	user,
	initial,
	plugins,
	blocks,
	marks,
	atoms,
	keymap,
	defaultBlockType,
	semantics,
	placeholder,
	readonly,
	initialAccess,
	onAccess,
	onReseed,
	onRefused,
	params,
	ssr,
	id,
	className,
	translate,
	spellCheck,
	autoCorrect,
	autoComplete,
	autoCapitalize,
	'aria-label': ariaLabel,
	'aria-labelledby': ariaLabelledby,
	'aria-describedby': ariaDescribedby,
	onEditor,
	onPresence,
	children
}: CollaborativeEdytorProps): ReactNode => {
	const { handle, ready } = useCollaborativeSession({
		room,
		url,
		offline,
		storageNamespace,
		token,
		user,
		initial,
		plugins,
		blocks,
		marks,
		atoms,
		keymap,
		defaultBlockType,
		semantics,
		placeholder,
		readonly,
		initialAccess,
		onAccess,
		onReseed,
		onRefused,
		params
	});

	const wrapperRef = useRef<HTMLDivElement | null>(null);
	const onEditorRef = useRef(onEditor);
	onEditorRef.current = onEditor;
	const onPresenceRef = useRef(onPresence);
	onPresenceRef.current = onPresence;

	useEffect(() => {
		if (destroyedEditors.has(handle.editor)) return;
		onEditorRef.current?.(handle.editor);
	}, [handle.editor]);

	useEffect(() => {
		if (destroyedEditors.has(handle.editor)) return;
		onPresenceRef.current?.(handle.presence);
	}, [handle.editor, handle.presence]);

	useEffect(() => {
		const host = wrapperRef.current;
		if (!host || !handle.presence || destroyedEditors.has(handle.editor)) return;
		const editorEl = host.querySelector<HTMLElement>('[data-edytor]');
		if (!editorEl) return;
		const carets = mountRemoteCarets(
			handle.editor,
			host,
			(blockId) => contentOf(editorEl, blockId),
			handle.presence
		);
		return () => {
			carets.destroy();
		};
	}, [handle.editor, handle.presence, ready]);

	const renderedChildren =
		typeof children === 'function' ? children(handle.editor, handle) : children;
	const holdSsr = !ready && hasInitialBlocks(initial) && ssr !== false;

	return createElement(
		EditorContext.Provider,
		{ value: handle.editor },
		createElement(
			'div',
			{ ref: wrapperRef, style: WRAPPER_STYLE },
			createElement(EdytorHost, {
				editor: handle.editor,
				ssr,
				ssrDoc: initial,
				holdSsr,
				id,
				className,
				translate,
				spellCheck,
				autoCorrect,
				autoComplete,
				autoCapitalize,
				'aria-label': ariaLabel,
				'aria-labelledby': ariaLabelledby,
				'aria-describedby': ariaDescribedby
			})
		),
		renderedChildren
	);
};

// ── Custom Block & Mark Island Adapters ─────────────────────────────────────

const makeSlotRef =
	(slot: HTMLElement) =>
	(node: HTMLElement | null): void => {
		if (node && slot.parentNode !== node) {
			node.replaceChildren(slot);
		}
	};

/** Props received by a custom React block component wrapped with {@link reactBlock}. */
export type ReactBlockProps = {
	/** Current block record (re-rendered whenever the block changes). */
	readonly block: BlockRecord;
	/** Active editor instance. */
	readonly editor: Editor;
	/** Callback ref attaching the block's editable content slot element. */
	readonly contentRef: (node: HTMLElement | null) => void;
	/** Callback ref attaching the block's nested children container element. */
	readonly childrenRef: (node: HTMLElement | null) => void;
};

/**
 * Wrap a React component as a custom Edytor {@link BlockDef} island.
 * Attach `contentRef` and `childrenRef` to wrapper elements inside the component to host
 * Edytor's imperative editable text and nested child blocks.
 */
export const reactBlock = (
	Component: ComponentType<ReactBlockProps>,
	def?: Omit<BlockDef, 'mount'>
): BlockDef => ({
	...def,
	mount: (host, { block, editor, contentSlot, childrenSlot }) => {
		const root: Root = createRoot(host);
		const contentRef = makeSlotRef(contentSlot);
		const childrenRef = makeSlotRef(childrenSlot);
		let destroyed = false;

		const render = (current: BlockRecord, sync: boolean) => {
			if (destroyed) return;
			const el = createElement(
				EditorContext.Provider,
				{ value: editor },
				createElement(Component, { block: current, editor, contentRef, childrenRef })
			);
			if (sync) renderRoot(root, el);
			else root.render(el);
		};

		render(block, true);
		return {
			update: (next) => render(next, false),
			destroy: () => {
				if (destroyed) return;
				destroyed = true;
				queueMicrotask(() => {
					root.unmount();
				});
			}
		};
	}
});

/** Props received by a custom React mark component wrapped with {@link reactMark}. */
export type ReactMarkProps<T = unknown> = {
	/** Active mark value for this run. */
	readonly value: T;
	/** Callback ref attaching the mark's live editable text slot element. */
	readonly slotRef: (node: HTMLElement | null) => void;
};

/**
 * Wrap a React component as a custom Edytor {@link MarkDef} island.
 * Attach `slotRef` to an inline element inside the component to host the marked text run.
 */
export const reactMark = <T = unknown>(
	Component: ComponentType<ReactMarkProps<T>>,
	def?: Omit<MarkDef, 'mount'>
): MarkDef => ({
	...def,
	mount: (host, { value, slot }) => {
		const root: Root = createRoot(host);
		const slotRef = makeSlotRef(slot);
		let destroyed = false;

		renderRoot(root, createElement(Component, { value: value as T, slotRef }));
		return () => {
			if (destroyed) return;
			destroyed = true;
			queueMicrotask(() => {
				root.unmount();
			});
		};
	}
});
