import type {
	AtomRun,
	BlockId,
	BlockSpec,
	ContentRun,
	JsonDoc,
	Marks,
	TextRun
} from '../crdt/v9/json.js';

export type { AtomRun, BlockId, BlockSpec, ContentRun, JsonDoc, Marks, TextRun };

/** A single canonical address inside the document. Inline atoms occupy length 1 ('\uFFFC'). */
export type Point = {
	readonly block: BlockId;
	readonly offset: number;
};

/** One unified selection shape: collapsed/expanded range, multi-block selection, or none. */
export type Selection =
	| {
			readonly kind: 'range';
			readonly anchor: Point;
			readonly focus: Point;
			readonly marks?: Marks;
	  }
	| { readonly kind: 'blocks'; readonly ids: readonly BlockId[] }
	| null;

export type BlockRecord = {
	readonly id: BlockId;
	readonly type: string;
	readonly parent: BlockId | null;
	readonly data: Record<string, unknown>;
	readonly runs: readonly ContentRun[];
};

export type AtomSpec = {
	readonly id?: string;
	readonly type: string;
	readonly data?: Record<string, unknown>;
};

/** The 8 atomic primitives understood by both the local backend and the Yjs v14 streams CRDT. */
export type Op =
	| {
			readonly op: 'splice';
			readonly block: BlockId;
			readonly offset: number;
			readonly del: number;
			readonly ins?: string | AtomSpec;
			readonly marks?: Marks;
	  }
	| {
			readonly op: 'format';
			readonly block: BlockId;
			readonly offset: number;
			readonly len: number;
			readonly marks: Marks;
	  }
	| {
			readonly op: 'insert';
			readonly parent: BlockId | null;
			readonly index: number;
			readonly blocks: readonly BlockSpec[];
	  }
	| {
			readonly op: 'remove';
			readonly ids: readonly BlockId[];
			readonly promote?: boolean;
	  }
	| {
			readonly op: 'move';
			readonly ids: readonly BlockId[];
			readonly parent: BlockId | null;
			readonly index: number;
	  }
	| {
			readonly op: 'patch';
			readonly target: BlockId | null;
			readonly type?: string;
			readonly data?: Record<string, unknown>;
	  }
	| {
			readonly op: 'split';
			readonly block: BlockId;
			readonly offset: number;
			readonly newId: BlockId;
			readonly type?: string;
	  }
	| {
			readonly op: 'merge';
			readonly from: BlockId;
			readonly into: BlockId;
	  };

export type ChangeReport = {
	readonly version: number;
	readonly local: boolean;
	readonly history?: boolean;
	readonly origin: unknown;
	readonly dirty: ReadonlySet<BlockId>;
	readonly orderChanged: ReadonlySet<BlockId | null>;
	readonly removed: ReadonlySet<BlockId>;
	readonly dataChanged: boolean;
};

/** Read-only query surface over any document backend (local or CRDT). */
export interface DocView {
	readonly version: number;
	docData(): Record<string, unknown>;
	children(parent: BlockId | null): readonly BlockId[];
	block(id: BlockId): BlockRecord | undefined;
	order(): readonly BlockId[];
	indexOf(id: BlockId): number;
	parentOf(id: BlockId): BlockId | null;
	positionOf(id: BlockId): { parent: BlockId | null; index: number } | undefined;
	lengthOf(id: BlockId): number;
	textOf(id: BlockId): string;
	marksAt(point: Point): Marks;
	toJSON(): JsonDoc;
}

export type Anchor = unknown;

/** Pluggable backend: tiny local store or Edytor's Yjs v14 streams CRDT. */
export interface DocBackend extends DocView {
	readonly isCrdt?: boolean;
	commit(
		ops: readonly Op[],
		origin?: unknown,
		next?: (applied: readonly Op[]) => readonly Op[]
	): ChangeReport | null;
	seed(doc: JsonDoc): void;
	canUndo(): boolean;
	canRedo(): boolean;
	undo(): ChangeReport | null;
	redo(): ChangeReport | null;
	stopCapturing(): void;
	anchorAt(point: Point): Anchor | null;
	resolveAnchor(anchor: Anchor): Point | null;
	onChange(fn: (change: ChangeReport) => void): () => void;
	onBeforeRemote?(fn: () => void): () => void;
	destroy(): void;
}

/** Transaction builder passed to editor.transact(tx => ...). */
export interface Tx {
	readonly doc: DocView;
	readonly ops: Op[];
	selection: Selection | undefined;
	origin?: unknown;
	push(op: Op): void;
	splice(block: BlockId, offset: number, del: number, ins?: string | AtomSpec, marks?: Marks): void;
	format(block: BlockId, offset: number, len: number, marks: Marks): void;
	insert(parent: BlockId | null, index: number, blocks: readonly BlockSpec[]): readonly BlockId[];
	remove(ids: readonly BlockId[], promote?: boolean): void;
	move(ids: readonly BlockId[], parent: BlockId | null, index: number): void;
	patch(target: BlockId | null, change: { type?: string; data?: Record<string, unknown> }): void;
	split(block: BlockId, offset: number, type?: string, newId?: BlockId): BlockId;
	merge(from: BlockId, into: BlockId): void;
	select(sel: Selection): void;
}

export type DomDescriptor = {
	tag: string;
	class?: string;
	attrs?: Record<string, string | null | undefined>;
	style?: string;
};

/** Option 2A mark definition: fast DOM descriptor by default, or Svelte/framework island mount on demand. */
export type MarkDef = {
	tag?: string;
	class?: string;
	attrs?: (value: unknown) => Record<string, string | null | undefined>;
	/** Optional framework island mount: receives the host element, mark value, and live imperative text slot. */
	mount?: (host: HTMLElement, props: { value: unknown; slot: HTMLElement }) => (() => void) | void;
};

export type BlockRole = {
	void?: boolean;
	island?: boolean;
	container?: boolean;
	layout?: boolean;
	table?: boolean;
};

export type BlockMenuAction = {
	readonly id: string;
	readonly label: string;
	readonly icon?: string;
	readonly disabled?: boolean;
	readonly checked?: boolean;
	readonly danger?: boolean;
	readonly run?: (editor: Editor, blockId: BlockId, host?: HTMLElement | null) => boolean | void;
};

/** Block definition: fast DOM tag by default, or framework island mount on demand. */
export type BlockDef = {
	tag?: string | ((block: BlockRecord) => string);
	class?: string;
	attrs?: (block: BlockRecord) => Record<string, string | null | undefined>;
	/** Attributes written onto the outer `[data-edytor-block]` wrapper element. */
	blockAttrs?: (block: BlockRecord) => Record<string, string | null | undefined>;
	/** Optional visual run decoration (e.g. code syntax tokens) without mutating document runs. */
	decorateRuns?: (block: BlockRecord) => readonly ContentRun[];
	/** Focused empty-block placeholder text (or callback deriving it from the block record). */
	placeholder?: string | ((block: BlockRecord) => string);
	/** Void block with an editable caption rendered into `contentSlot`. */
	hasCaption?: boolean;
	role?: BlockRole;
	defaultChild?: string;
	/** Optional block-specific actions appended to the block menu when opened on this block kind. */
	menu?: (editor: Editor, blockId: BlockId) => readonly BlockMenuAction[];
	/** Optional HTML serializer used by `edytor/export` (`kinds: editor`) and clipboard export. */
	html?: string | ((block: BlockSpec, content: string, children: string) => string);
	/** Optional Markdown serializer used by `edytor/export` (`kinds: editor`). */
	markdown?: (
		block: BlockSpec,
		content: string,
		children: string,
		context: {
			index: number;
			indent: (text: string, prefix: string) => string;
			inline: (parts: readonly ContentRun[] | undefined) => string;
		}
	) => string;
	/** Optional HTML element parser returning custom block `data` (or `undefined` to decline). */
	parse?: (element: HTMLElement) => Record<string, unknown> | undefined;
	/** Optional framework island mount: receives host, block record, editor, and imperative content/children slots. */
	mount?: (
		host: HTMLElement,
		props: {
			block: BlockRecord;
			editor: Editor;
			contentSlot: HTMLElement;
			childrenSlot: HTMLElement;
		}
	) => { update?: (block: BlockRecord) => void; destroy?: () => void } | (() => void) | void;
};

export type AtomDef = {
	tag?: string;
	class?: string;
	mount?: (
		host: HTMLElement,
		props: { atom: AtomRun; blockId: BlockId; editor: Editor }
	) => { update?: (atom: AtomRun) => void; destroy?: () => void } | (() => void) | void;
};

export type DecorationAttrs = Readonly<Record<string, string | null | undefined>>;

export type InlineDecoration = {
	readonly from: number;
	readonly to: number;
	readonly class?: string;
	readonly attrs?: DecorationAttrs;
	/** Visual-only text via CSS ::before / ::after (never in DOM text, selection, or clipboard). */
	readonly before?: string;
	readonly after?: string;
};

export type BlockDecorations = {
	readonly inline?: readonly InlineDecoration[];
	/** Attributes diffed on `[data-edytor-block]` (use `class` or `data-*`; never collide with `blockAttrs`). */
	readonly attrs?: DecorationAttrs;
};

export type BlockDecorator = (block: BlockRecord) => BlockDecorations | null | undefined;

export type KeyHandler = (editor: Editor, event: KeyboardEvent) => boolean | void;

export type Plugin = (editor: Editor) => {
	blocks?: Record<string, BlockDef>;
	marks?: Record<string, MarkDef>;
	atoms?: Record<string, AtomDef>;
	keymap?: Record<string, KeyHandler>;
	onBeforeCommit?: (tx: Tx) => boolean | void;
	normalize?: (tx: Tx, touched: ReadonlySet<BlockId | null>) => void;
	decorate?: BlockDecorator;
	onChange?: (change: ChangeReport) => void;
	onDestroy?: () => void;
} | void;

export interface Editor {
	readonly doc: DocView;
	readonly backend: DocBackend;
	readonly blocks: Map<string, BlockDef>;
	readonly marks: Map<string, MarkDef>;
	readonly atoms: Map<string, AtomDef>;
	readonly keymap: Map<string, KeyHandler[]>;
	readonly defaultBlockType: string;
	readonly placeholder: string;
	readonly: boolean;
	readonly selection: Selection;
	readonly version: number;
	setSelection(sel: Selection, emit?: boolean): void;
	transact<R = void>(fn: (tx: Tx) => R, origin?: unknown): R | undefined;
	undo(): boolean;
	redo(): boolean;
	onChange(fn: (change: ChangeReport) => void): () => void;
	onSelection(fn: (sel: Selection) => void): () => void;
	subscribe(fn: () => void): () => void;
	/** Request a visual-only re-render of specific blocks (or all blocks when omitted). */
	invalidate(ids?: readonly BlockId[]): void;
	onInvalidate(fn: (ids: readonly BlockId[] | null) => void): () => void;
	roleOf(type: string): BlockRole | undefined;
	/** Structural placement check (v8 `canPlace`): returns true iff `ids` may legally be placed under `parent`. */
	canPlace(ids: readonly BlockId[], parent?: BlockId | null): boolean;
	destroy(): void;
}
