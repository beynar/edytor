/**
 * The starter editor's public types: its props, the page's stored shape,
 * the properties schema, and plugin toggles (`edytor/starter`).
 */
import type { Snippet } from 'svelte';
import type {
	AnnouncerOptions,
	CommentAuthor,
	CommentsControllerOptions,
	DocBackend,
	Editor,
	EquationPluginOptions,
	JsonDoc,
	KeyHandler,
	MediaPluginOptions,
	MentionItem,
	PageLinkItem,
	Plugin,
	PresenceHandle,
	SlashItem,
	SvelteBlockDef,
	SvelteMarkDef
} from 'edytor';

/** Uploads a picked file (image, video, audio, attachment, cover, icon) and returns its URL. */
export type Uploader = NonNullable<MediaPluginOptions['upload']>;

/** A person the `person` properties and `@` mentions pick from (a mention item). */
export type StarterPerson = MentionItem;

/** One option of a `select` or `multi-select` property. */
export type StarterPropertyOption = {
	/** What the document stores. */
	value: string;
	/** What the page shows (default `value`). */
	label?: string;
	/** A block colour name (`gray`, `brown`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink`, `red`). */
	color?: string;
};

/**
 * The kinds of page properties. A `date` is stored as ISO `YYYY-MM-DD` and
 * shown in the editor's `locale`.
 */
export type StarterPropertyType =
	| 'text'
	| 'number'
	| 'select'
	| 'multi-select'
	| 'date'
	| 'checkbox'
	| 'url'
	| 'person';

/** One page property of the `properties` schema. */
export type StarterProperty = {
	/** The key of its value in the document's `properties`. */
	id: string;
	type: StarterPropertyType;
	/** What the page shows (default `id`). */
	name?: string;
	/** A short icon (an emoji or a character) before the name. */
	icon?: string;
	/** A `select` or `multi-select` property's options. */
	options?: readonly StarterPropertyOption[];
	/** Shown only once a user adds it (default `false`: shown). */
	hidden?: boolean;
	/** Users may hide it (default `true`, when the editor's `editableProperties` allows it). */
	removable?: boolean;
	/** The field's placeholder (default the words' `empty`). */
	placeholder?: string;
};

/** A property's value as stored: a string, a number, a boolean or a list of strings. */
export type StarterPropertyValue = string | number | boolean | string[] | null;

/** The page around the blocks, stored in the document's data (`editor.doc.docData()`). */
export type StarterPageData = {
	title?: string;
	/** An emoji, or an image URL. */
	icon?: { emoji: string } | { url: string };
	/** The cover's image URL and its vertical position, 0 (top) to 100 (bottom). */
	cover?: { url: string; position?: number };
	/** The properties' values by id. */
	properties?: Record<string, StarterPropertyValue>;
	/** A property a user added (`true`) or hid (`false`), over its schema's `hidden`. */
	shownProperties?: Record<string, boolean>;
};

/** Options for the v9 mention plugin inside the starter editor. */
export type StarterMentionOptions = {
	search?: (query: string) => readonly StarterPerson[] | Promise<readonly StarterPerson[]>;
	trigger?: string;
};

/** Options for the v9 page-link plugin inside the starter editor. */
export type StarterPageLinkOptions = {
	search?: (query: string) => readonly PageLinkItem[] | Promise<readonly PageLinkItem[]>;
	trigger?: string;
	onOpen?: (item: { id: string; title: string; href?: string }) => void;
};

/** Each bundled v9 plugin's options, by its key in `plugins`. */
export type StarterPluginOptions = {
	richText: true;
	markdownShortcuts: true;
	code: true;
	table: true;
	columns: true;
	image: MediaPluginOptions;
	video: MediaPluginOptions;
	audio: MediaPluginOptions;
	file: MediaPluginOptions;
	embed: true;
	bookmark: true;
	page: { onOpen?: (blockId: string, data: Record<string, unknown>) => void };
	equation: EquationPluginOptions;
	mention: StarterMentionOptions;
	pageLink: StarterPageLinkOptions;
	toc: true;
	find: true;
	dnd: true;
	comments: true;
	announcer: AnnouncerOptions;
};

/**
 * Which bundled v9 plugins the starter lists, and their options: `false` leaves
 * one out, `true` (or absent) lists it with defaults, an object overrides its options.
 */
export type StarterPlugins = {
	[K in keyof StarterPluginOptions]?: boolean | StarterPluginOptions[K];
};

/** What the cover snippet gets. */
export type StarterCoverPayload = {
	cover: StarterPageData['cover'];
	/** Set (a URL, a position) or remove (`undefined`) the cover: one undo step. */
	set: (cover: StarterPageData['cover']) => void;
	readonly: boolean;
	upload?: Uploader;
};

/** What the icon snippet gets. */
export type StarterIconPayload = {
	icon: StarterPageData['icon'];
	/** Set or remove (`undefined`) the icon: one undo step. */
	set: (icon: StarterPageData['icon']) => void;
	readonly: boolean;
	upload?: Uploader;
};

/** What the title snippet gets. */
export type StarterTitlePayload = {
	title: string;
	set: (title: string) => void;
	/** Put the caret at the start of the first block. */
	enter: () => void;
	readonly: boolean;
};

/** What a property cell snippet gets. */
export type StarterPropertyCellPayload = {
	property: StarterProperty;
	/** Its value (`undefined`: none). */
	value: StarterPropertyValue | undefined;
	/** Write the value (`undefined`, `null`, `''` or `[]` removes it): one undo step. */
	set: (value: StarterPropertyValue | undefined) => void;
	readonly: boolean;
	people: readonly StarterPerson[];
	/** The id of the property's name, for `aria-labelledby`. */
	labelId: string;
	/** The locale a date is shown in. */
	locale: string;
};

/** What the properties snippet gets: the whole block under the title. */
export type StarterPropertiesPayload = {
	/** The properties shown, in schema order. */
	shown: readonly StarterProperty[];
	/** The schema's properties a user may add. */
	addable: readonly StarterProperty[];
	/** The properties not shown (hidden by the schema or a user), in schema order: their values are kept. */
	hidden: readonly StarterProperty[];
	values: Record<string, StarterPropertyValue>;
	set: (id: string, value: StarterPropertyValue | undefined) => void;
	show: (id: string) => void;
	hide: (id: string) => void;
	readonly: boolean;
	/** Users may add and hide properties here (editable, and `editableProperties`). */
	editable: boolean;
	people: readonly StarterPerson[];
	/** The default cell of a property (or the `propertyCells` snippet of its type). */
	cell: Snippet<[StarterProperty]>;
	/** The id of a property's name element, which its cell is labelled by. */
	labelId: (id: string) => string;
};

/** A page part: `false` hides it, a snippet replaces its markup. */
export type StarterPart<T> = boolean | Snippet<[T]>;

export type StarterEditorProps = {
	/** Initial v9 document (blocks + optional `data` for page cover, icon, title, properties). */
	initial?: JsonDoc;
	/** Custom backend (ignored when `room` is set, which uses the collaborative CRDT backend). */
	backend?: DocBackend;
	/** Room ID for collaborative editing via `<CollaborativeEdytor>`. Omit for local-only editing. */
	room?: string;
	/** WebSocket sync server URL when `room` is set. */
	url?: string;
	/** Enable IndexedDB offline persistence when `room` is set (default `true`). */
	offline?: boolean;
	/** Isolate cached documents by account and organisation. */
	storageNamespace?: string;
	/** Auth token (or async getter) sent when connecting to `url`. */
	token?: string | (() => string | Promise<string>);
	/** Additional block definitions. */
	blocks?: Record<string, SvelteBlockDef>;
	/** Additional mark definitions. */
	marks?: Record<string, SvelteMarkDef>;
	/** Additional key bindings. */
	keymap?: Record<string, KeyHandler>;
	defaultBlockType?: string;
	placeholder?: string;
	readonly?: boolean;
	'aria-label'?: string;
	/** Class applied to the editing host. */
	class?: string;
	/** The bundled v9 plugins on or off, and their options. */
	plugins?: StarterPlugins;
	/** Your own plugins, listed before the bundled ones. */
	extraPlugins?: readonly Plugin[];
	/** Stores an image, file, video or audio a user adds, and the cover and icon they upload. */
	upload?: Uploader;
	/** The people of `person` properties and `@` mentions. */
	people?: readonly StarterPerson[];
	/** The pages `[[` links to; the page link plugin is listed only with them (or its own `search`). */
	pages?: readonly PageLinkItem[];
	cover?: StarterPart<StarterCoverPayload>;
	icon?: StarterPart<StarterIconPayload>;
	title?: StarterPart<StarterTitlePayload>;
	/** The page's properties; none: no properties block. */
	properties?: readonly StarterProperty[];
	/** Users may add the schema's hidden properties and hide the removable ones (default `true`). */
	editableProperties?: boolean;
	/** Replaces the whole properties block. */
	propertyList?: Snippet<[StarterPropertiesPayload]>;
	/** Replaces the cell of each property of a type. */
	propertyCells?: Partial<Record<StarterPropertyType, Snippet<[StarterPropertyCellPayload]>>>;
	/** Enable the comments panel (pass `true` or `CommentsControllerOptions`). */
	comments?: boolean | CommentsControllerOptions;
	/** The current user's id among `people`, or an author object (used for presence, comments, suggestions). */
	user?: string | CommentAuthor;
	/** The locale dates are shown in (default `en-US`). */
	locale?: string;
	/** Bindable v9 `Editor` instance. */
	editor?: Editor;
	/** Bindable presence handle (populated when `room` is set). */
	presence?: PresenceHandle;
	/** A class on the starter's root element (`class` is the editing host's). */
	rootClass?: string;
	/**
	 * Enable CRDT track-changes review (`reviewPlugin`) and the Editing / Suggesting controls above the blocks.
	 * - In room mode (`room` set): enabled by default only when an explicit `user` prop is provided (whose `id` must match `authorize().userId`); pass `false` to disable.
	 * - In local mode with a custom CRDT `backend`: enabled by default unless `false`.
	 * - In default local mode (no `room`, no `backend`): off by default so the zero-CRDT local backend is kept; pass `true` to opt into a local CRDT backend for track-changes.
	 */
	review?: boolean;
	/** Chrome toggles forwarded to `<EdytorChrome />`. */
	toolbar?: boolean;
	slashMenu?: boolean | readonly SlashItem[];
	blockHandles?: boolean;
	blockMenu?: boolean;
	find?: boolean;
	dnd?: boolean;
	marquee?: boolean;
};
