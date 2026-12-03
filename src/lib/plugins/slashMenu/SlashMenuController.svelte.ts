import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import type { Text } from '$lib/text/text.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import type { EditorCommand } from '$lib/plugins.js';
import { noSelection, project, type SelectionValue } from '$lib/session/selection.js';
import { BASIC_BLOCKS, matchesQuery } from '$lib/kinds.js';
import type { BlockAddition } from '$lib/plugins/blockHandles/BlockHandleController.svelte.js';
import { createTextTrigger } from '$lib/plugins/triggers/TriggerController.svelte.js';
import { caretRect } from '$lib/plugins/triggers/place.js';
import { attribute, isField, keepFocus } from '../chrome.js';
import { holdKeys } from '../list.svelte.js';
import { rect } from '$lib/utils/dom.js';
import { all, listen } from '$lib/utils/listen.js';
import { takeKeys } from '$lib/events/onFocus.js';

const through = <T extends object>(target: T, own: Record<PropertyKey, unknown>): T =>
	new Proxy(target, {
		get: (object, key) => {
			if (key in own) return own[key];
			const value = Reflect.get(object, key, object);
			return typeof value === 'function' ? value.bind(object) : value;
		}
	});

const additionView = (edytor: Edytor, { block }: BlockAddition): Edytor => {
	const type = block.parent && edytor.defaultChild(block.parent);
	const reused = block.type === type && block.isEmpty;
	const idx = block.index + 1;
	const added = reused
		? block
		: through(block, {
				id: '',
				type,
				index: idx,
				path: [...block.path.slice(0, -1), idx],
				data: {},
				content: [],
				children: [],
				hasChildren: false,
				isEmpty: true,
				node: undefined,
				firstText: undefined,
				lastText: undefined,
				movable: true,
				convertible: true
			});
	const text = added.firstText ?? ({ parent: added } as Text);
	const range = { startText: text, endText: text, yStart: 0, yEnd: 0, texts: [text] };
	const selection = through(edytor.selection, {
		textRange: () => range,
		caret: { block: added, offset: 0 },
		voidField: false,
		value: noSelection,
		projection: project(noSelection, edytor.facade),
		selectedBlocks: new Set(),
		selectedInlineBlock: new Set()
	});
	return through(edytor, { selection });
};

export const createSlashMenuController = (edytor: Edytor) => {
	let addition = $state<BlockAddition | null>(null);
	let held: SelectionValue = { kind: 'none' };

	const enabled = (cmd: EditorCommand) => {
		if (!addition) return cmd.isEnabled?.(edytor) !== false;
		try {
			return cmd.isEnabled?.(additionView(edytor, addition)) !== false;
		} catch {
			return false;
		}
	};

	const commands = () => {
		const queried = Boolean(base.query.trim());
		const matching = Array.from(edytor.commands.values()).filter(
			(cmd) => (queried || !cmd.searchOnly) && enabled(cmd) && matchesQuery(cmd, base.query)
		);
		const groups = [...new Set(matching.map((c) => c.group ?? ''))].sort(
			(a, b) => Number(b === BASIC_BLOCKS) - Number(a === BASIC_BLOCKS)
		);
		return matching.sort((a, b) => groups.indexOf(a.group ?? '') - groups.indexOf(b.group ?? ''));
	};

	const base = createTextTrigger(edytor, '/', 'slash-menu', {
		count: () => (base.isOpen ? commands().length : 0),
		admits: (b) => b.convertible,
		onClose: () => (addition = null),
		anchorRect: () => {
			const anchor = addition?.anchor?.isConnected ? addition.anchor : addition?.block.node;
			const box = anchor && rect(anchor);
			return box && (box.width || box.height) ? box : caretRect(edytor);
		},
		popupOf: (active) =>
			addition
				? { id: base.listId, haspopup: 'listbox', opener: { block: addition.block.id, control: 'add' } }
				: { id: base.listId, haspopup: 'listbox', active },
		queried: (q) => {
			const n = commands().length;
			if (q && (n === 0 || /^\s/.test(q) || !/[^-\s]/.test(q))) base.close();
			else base.index = Math.max(0, Math.min(base.index, n - 1));
		}
	});

	const search = (q: string) => {
		base.query = q;
		base.index = 0;
	};

	const dismiss = (focus = true) => {
		const add = addition;
		const prev = held;
		base.close();
		if (!add) return;
		if (prev.kind === 'none' || project(prev, edytor.facade).start) edytor.selection.select(prev);
		if (!focus || edytor.readonly) return;
		takeKeys(edytor);
	};

	const run = async (command: EditorCommand | undefined) => {
		const add = addition;
		if (add && command) {
			if (!enabled(command)) return false;
			base.close();
			const then = () => command.isEnabled?.(edytor) !== false && edytor.runCommand(command.id);
			return (await add.insert(then)) === true;
		}
		if (!base.getRange() || !command) return false;
		const ran = await base.replaceTrigger(
			() => edytor.runCommand(command.id),
			(text) => edytor.selection.textRange().startText === text
		);
		return ran ?? false;
	};

	const runSelected = () => run(commands()[base.index]);

	const keys: Attachment<HTMLElement> = (node) => {
		if (!untrack(() => addition)) return;
		const menu = node.closest<HTMLElement>('[data-edytor-slash-menu-host]') ?? node;
		const field = isField(node);
		const keydown = (e: KeyboardEvent) => {
			if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
			const { key, ctrlKey, metaKey } = e;
			const mv = { ArrowDown: 1, ArrowUp: -1 }[key];
			const typed = !field && e.target === node;
			if (typed && key === 'Backspace') search(base.query.slice(0, -1));
			else if (typed && key.length === 1 && !ctrlKey && !metaKey) search(base.query + key);
			else if (mv) base.move(mv);
			else if (key === 'Enter') void runSelected();
			else if (key === 'Escape') dismiss();
			else return;
			e.preventDefault();
		};
		if (field) attribute(node, 'aria-controls', base.listId);
		return all(
			holdKeys(
				node,
				keydown,
				() => (field && base.isOpen && commands().length ? base.rowId(base.index) : undefined),
				field ? menu : node
			),
			listen(menu, 'focusin', (e: FocusEvent) => {
				const t = e.target as HTMLElement;
				if (!field || t === node) return;
				const i = commands().findIndex((_, idx) => t.closest?.(`[id="${base.rowId(idx)}"]`) !== null);
				if (i !== -1) base.index = i;
				node.focus({ preventScroll: true });
			}),
			listen(menu, 'focusout', (e: FocusEvent) => {
				const to = e.relatedTarget;
				if (addition && to instanceof Node && !menu.contains(to)) dismiss(false);
			}),
			listen(menu, 'mousedown', keepFocus)
		);
	};

	return Object.defineProperties(base, {
		addition: { get: () => addition, set: (v) => (addition = v) },
		commands: { get: commands },
		keys: { value: keys },
		offer: {
			value: (add: BlockAddition) => {
				base.close();
				addition = add;
				base.isOpen = true;
				held = edytor.selection.value;
			}
		},
		search: { value: search },
		dismiss: { value: dismiss },
		runSelected: { value: runSelected },
		run: { value: run }
	}) as typeof base & {
		addition: BlockAddition | null;
		readonly commands: EditorCommand[];
		readonly keys: Attachment<HTMLElement>;
		offer: (addition: BlockAddition) => void;
		search: (query: string) => void;
		dismiss: (focus?: boolean) => void;
		runSelected: () => Promise<boolean>;
		run: (command: EditorCommand | undefined) => Promise<boolean>;
	};
};

export type SlashMenuController = ReturnType<typeof createSlashMenuController>;
