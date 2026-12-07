<script lang="ts">
	import {
		Edytor,
		addTableColumn,
		addTableRow,
		insertTable,
		richTextPlugin,
		tablePlugin,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();

	function activeTableId(): string | null {
		const sel = editor?.selection;
		if (!editor || !sel) return null;
		let cur: string | null = sel.kind === 'range' ? sel.focus.block : (sel.ids[0] ?? null);
		while (cur) {
			if (editor.doc.block(cur)?.type === 'table') return cur;
			cur = editor.doc.parentOf(cur);
		}
		return null;
	}

	function addRow() {
		const id = activeTableId();
		if (editor && id) addTableRow(editor, id);
	}

	function addColumn() {
		const id = activeTableId();
		if (editor && id) addTableColumn(editor, id);
	}
</script>

<div class="bar">
	<button type="button" onclick={() => editor && insertTable(editor, 3, 3)}>Insert 3×3 table</button>
	<button type="button" onclick={addRow}>+ Row</button>
	<button type="button" onclick={addColumn}>+ Column</button>
</div>

<Edytor {initial} plugins={[richTextPlugin(), tablePlugin(), ...plugins]} bind:editor aria-label="Table demo" />
