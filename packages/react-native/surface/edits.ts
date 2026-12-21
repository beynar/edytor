import { safeWebUrl, type Editor, type SlashItem } from 'edytor/core';
import type {
	BlockEditRequest,
	BlockEditResult,
	BlockEditValue,
	BlockSpec,
	EditableKind
} from '@edytor/react-native/protocol';
import { CommandResult, type NativeActions } from './native.js';

export type InsertAnchor = {
	readonly blockId: string;
	readonly place?: 'before' | 'after';
};

/** Shared empty-block replacement rule for slash items and async insertions. */
export const canReplaceEmptyBlock = (editor: Editor, id: string): boolean => {
	const { doc } = editor;
	return (
		doc.block(id)?.type === editor.defaultBlockType && !doc.lengthOf(id) && !doc.children(id).length
	);
};

/** Resolve the block's current position at commit. A deleted target never falls back to the caret. */
export function insertAtBlock(
	editor: Editor,
	id: string,
	block: BlockSpec,
	place?: 'before' | 'after'
) {
	const { doc } = editor;
	const pos = doc.positionOf(id);
	if (!pos || editor.readonly) throw new Error('Insertion target unavailable');
	const version = doc.version;
	editor.backend.stopCapturing();
	const target = editor.transact((tx) => {
		if (!place && canReplaceEmptyBlock(editor, id) && !block.id && !block.children && !block.runs) {
			tx.patch(id, { type: block.type, data: block.data ?? {} });
			return id;
		}
		return tx.insert(pos.parent, pos.index + (place === 'before' ? 0 : 1), [block])[0];
	});
	editor.backend.stopCapturing();
	if (!target || version === doc.version) throw new Error('Insertion rejected');
	return target;
}

export const isEditableKind = (kind: string): kind is EditableKind =>
	['equation', 'inlineEquation', 'bookmark', 'embed'].includes(kind);

export function blockEdits(
	editor: Editor,
	host: HTMLElement,
	native: NativeActions,
	signal: AbortSignal,
	report: (result: BlockEditResult) => void,
	resolvePath?: (value: unknown) => string | null
) {
	const { doc } = editor;
	const inline = (blockId: string, atomId: string) => {
		let offset = 0;
		for (const run of doc.block(blockId)?.runs ?? []) {
			if (
				'atom' in run &&
				run.id === atomId &&
				(run.type === 'equation' || run.type === 'inlineEquation')
			)
				return { offset, run };
			offset += 'atom' in run ? 1 : run.text.length;
		}
		throw new Error('Equation no longer exists');
	};
	const edit = async (
		blockId: string,
		atomId?: string,
		insert?: EditableKind,
		cmdSignal?: AbortSignal,
		reqId?: number,
		place?: 'before' | 'after'
	) => {
		const original = atomId ? inline(blockId, atomId).run : doc.block(blockId);
		if (!original || editor.readonly) throw new Error('Block unavailable');
		const kind = insert ?? (atomId ? 'inlineEquation' : original.type);
		if (!isEditableKind(kind)) throw new Error('No editor for this block type');
		const data = insert ? {} : (original.data ?? {});
		const request: BlockEditRequest = { kind, blockId, atomId, inserting: !!insert, data };
		const selection = editor.selection;
		const point =
			selection?.kind === 'range' && selection.focus.block === blockId ? selection.focus.offset : 0;
		const initial = kind === 'inlineEquation' && insert && !place ? doc.textOf(blockId) : undefined;
		let target = blockId;
		try {
			const value = await native.request<BlockEditValue | null>(
				{ kind: 'edit', edit: request },
				cmdSignal ?? signal,
				undefined,
				reqId
			);
			if (signal.aborted || cmdSignal?.aborted) throw new Error('Cancelled');
			if (!value) {
				report({ edit: request, blockId, revision: doc.version, committed: false });
				return new CommandResult(null, false);
			}
			const current = doc.block(blockId);
			if (signal.aborted || editor.readonly || !current || !doc.positionOf(blockId))
				throw new Error('Block no longer editable');
			const before = doc.version;
			let patch: Record<string, unknown>;
			if (kind === 'equation' || kind === 'inlineEquation') {
				if (!('tex' in value) || !value.tex.trim()) throw new Error('Expected TeX');
				patch = { tex: value.tex };
			} else {
				const validUrl =
					'url' in value &&
					(safeWebUrl(value.url) || (kind === 'bookmark' && resolvePath?.(value.url)));
				if (!validUrl) throw new Error('Expected a web URL');
				patch = { url: value.url };
				if (kind === 'bookmark') {
					if (value.title !== undefined) patch.title = value.title;
					if (value.description !== undefined) patch.description = value.description;
				}
			}
			if (kind === 'inlineEquation') {
				if (place) {
					target = insertAtBlock(
						editor,
						blockId,
						{
							type: editor.defaultBlockType,
							runs: [
								{
									atom: true,
									id:
										globalThis.crypto?.randomUUID?.() ??
										'eq-' + Math.random().toString(36).slice(2, 10),
									type: 'equation',
									data: patch
								}
							]
						},
						place
					);
				} else {
					const found = atomId ? inline(blockId, atomId) : null;
					if (found ? found.run.data?.tex !== data.tex : initial !== doc.textOf(blockId))
						throw new Error('Equation position changed');
					editor.transact((tx) =>
						tx.splice(blockId, found?.offset ?? point, found ? 1 : 0, {
							type: found?.run.type ?? 'equation',
							id: atomId,
							data: { ...data, ...patch }
						})
					);
				}
			} else if (insert)
				target = insertAtBlock(editor, blockId, { type: kind, data: patch }, place);
			else {
				if (current.type !== kind || Object.keys(patch).some((k) => current.data?.[k] !== data[k]))
					throw new Error('Block changed during editing');
				editor.transact((tx) => tx.patch(blockId, { data: patch }));
			}
			const committed = doc.version !== before;
			report({ edit: request, blockId: target, revision: doc.version, committed });
			return new CommandResult(target, committed);
		} catch (error) {
			if (!signal.aborted && !cmdSignal?.aborted)
				report({
					edit: request,
					blockId: target,
					revision: doc.version,
					committed: false,
					error: String(error)
				});
			throw error;
		}
	};
	// UI activations report through onBlockEdited. Commands also return the receipt.
	const launch = (id: string, atomId?: string, kind?: EditableKind, place?: 'before' | 'after') =>
		void edit(id, atomId, kind, undefined, undefined, place).catch(() => {});
	const activate = (event: Event) => {
		const { blockId, atomId } = (event as CustomEvent<{ blockId: string; atomId?: string }>).detail;
		event.preventDefault();
		launch(blockId, atomId);
	};
	const tap = (event: MouseEvent) => {
		const el = event.target as Element;
		const id = el.closest('[data-edytor-block]')?.getAttribute('data-edytor-block');
		if (!id || editor.readonly) return;
		const atom = el
			.closest('[data-edytor-inline-equation]')
			?.closest('[data-edytor-atom]')
			?.getAttribute('data-edytor-atom');
		if (atom || doc.block(id)?.type === 'equation') {
			event.preventDefault();
			launch(id, atom ?? undefined);
		}
	};
	host.addEventListener('edytor:open-equation', activate, { signal });
	host.addEventListener('click', tap, { signal });
	return {
		edit,
		launch,
		decorate: (item: SlashItem): SlashItem => {
			const kind = item.id;
			return isEditableKind(kind)
				? { ...item, run: (_, blockId) => launch(blockId, undefined, kind) }
				: item;
		}
	};
}
