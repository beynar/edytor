import type { Edytor } from '$lib/edytor.svelte.js';
import type { InlineBlockDefinition } from '$lib/plugins.js';
import type { JSONInlineBlock } from '$lib/utils/json.js';
import type { Block } from './block.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { AtomPart } from '$lib/crdt/parts.js';

const isTextPart = (part: Block['content'][number] | undefined): part is Text =>
	part !== undefined && !(part instanceof InlineBlock);

/**
 * An id-only, read-only inline-atom handle: atom `id`, shown in block
 * `blockId`. Getters read the document index; writes are the view's
 * operations (`edytor.patchData({ block: atom.blockId, atom: atom.id }, …)`).
 * `node` is the element that renders it (a Surface fact). A reactive reader
 * of a getter depends on the block's cell, so it re-runs when a commit
 * changes the block's content.
 */
export class InlineBlock {
	readonly = false;
	readonly edytor: Edytor;
	readonly id: string;
	/** The block that shows the atom (the view updates it when the atom moves). */
	blockId: string;
	node: HTMLElement | undefined;
	#attachedNodes = new Set<HTMLElement>();
	#props?: Record<string, any>;

	constructor(edytor: Edytor, blockId: string, id: string) {
		this.edytor = edytor;
		this.blockId = blockId;
		this.id = id;
	}

	get parent(): Block {
		return this.edytor.idToBlock.block(this.blockId);
	}

	get #item() {
		if ($effect.tracking()) this.edytor.cells?.get(this.blockId);
		return this.edytor.idToBlock
			.parts(this.blockId)
			.find((p): p is AtomPart => p.kind === 'inline' && p.id === this.id);
	}

	get selected() {
		return this.edytor.selection.selectedInlineBlock.has(this);
	}

	get type(): string {
		return this.#item?.type ?? '';
	}

	/**
	 * The atom's `data` as plain state: reactive at any depth (through its
	 * block's cell), and writable; each write is its `patchData` operation
	 * (`session/props`).
	 */
	get data(): Record<string, any> {
		return (this.#props ??= this.edytor.dataWrites.proxy(
			{ block: this.blockId, atom: this.id },
			() => this.#item?.data ?? {}
		));
	}

	get definition(): InlineBlockDefinition {
		return this.edytor.inlineBlocks.get(this.type) ?? ({} as InlineBlockDefinition);
	}

	/** Position among the block's content parts. */
	get index(): number {
		return this.parent.content.indexOf(this);
	}

	/** The atom is shown by a live block. */
	get isInDocument(): boolean {
		return this.parent.isInTree && this.#item !== undefined;
	}

	get value(): JSONInlineBlock {
		return { id: this.id, type: this.type, data: { ...this.#item?.data } };
	}

	/** @internal */
	attach(node: HTMLElement) {
		const { edytor } = this;
		node.setAttribute('contenteditable', 'false');
		node.dataset.edytorId = this.id;
		node.dataset.edytorInlineBlock = this.type;
		this.#attachedNodes.add(node);
		this.node = node;
		const release = edytor.surface.register(node, 'atom', this.blockId, undefined, undefined, this);
		const onDown = (e: PointerEvent) => {
			if (e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			edytor.expectInternalFocus();
			edytor.node?.focus();
			const r = node.getBoundingClientRect();
			const content = this.parent.content;
			const i = content.indexOf(this);
			const [before, after] = [content[i - 1], content[i + 1]];
			const { selection } = edytor;
			if (e.clientX <= r.left + 4 && isTextPart(before))
				return selection.selectText(before, before.length);
			if (e.clientX >= r.right - 4 && isTextPart(after)) return selection.selectText(after, 0);
			selection.selectInlineBlock(this);
			edytor.ports.surface.clear();
			edytor.ports.surface.parked();
		};
		node.addEventListener('pointerdown', onDown);
		return {
			destroy: () => {
				node.removeEventListener('pointerdown', onDown);
				this.#attachedNodes.delete(node);
				if (this.node === node) this.node = this.#attachedNodes.values().next().value;
				release();
			}
		};
	}
}
