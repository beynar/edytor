/**
 * The handles a snippet reads from the page around it (`editor.*`, `doc.*`,
 * `block.*`), for fragments only: `.ts` blocks with no `import` or `export`.
 * A component or a module declares, imports or binds what it uses, as an app
 * does, so `pnpm check:docs` never lets one read these.
 */
import type { AtomRun, BlockRecord, DocBackend, Editor, EdytorDocument } from 'edytor';

declare global {
	/** The editor instance a page bound with `bind:editor` (`editor.*` snippets). */
	const editor: Editor;
	/** A document backend, local or CRDT (`backend.*` snippets). */
	const backend: DocBackend;
	/** A headless CRDT document, as `createDocument()` returns it (`doc.*` snippets). */
	const doc: EdytorDocument;
	/** A block record, as `editor.doc.block(id)` returns it (`block.*` snippets). */
	const block: BlockRecord;
	/** An inline atom run (`atom.*` snippets). */
	const atom: AtomRun;
	/** A block's id (`blockId` in snippets). */
	const blockId: string;
	/** The signed-in user's id, the document's id and a session token your app holds. */
	const userId: string;
	const documentId: string;
	const token: string;
}

export {};
