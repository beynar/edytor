<script>
	import { Edytor, richTextPlugin, equationPlugin, createCrdtBackend, connectSync } from 'edytor';

	// Deterministic ids — the driver asserts block identity, not just text.
	const seed = {
		children: [
			{
				type: 'paragraph',
				id: 'p1',
				runs: [{ text: 'packed ' }, { text: 'seed', marks: { bold: true } }]
			},
			{
				type: 'paragraph',
				id: 'p2',
				runs: [{ text: 'second block' }]
			}
		]
	};

	const readonlySeed = {
		children: [
			{
				type: 'paragraph',
				id: 'ro1',
				runs: [{ text: 'readonly surface' }]
			}
		]
	};

	const plugins = [equationPlugin(), richTextPlugin()];

	// Shared CRDT backend — two views on ONE CrdtBackend + real IndexedDB sync.
	const sharedSeed = {
		children: [
			{ type: 'paragraph', id: 's1', runs: [{ text: 'shared alpha' }] },
			{ type: 'paragraph', id: 's2', runs: [{ text: 'shared beta' }] }
		]
	};
	const sharedBackend = createCrdtBackend({ initial: sharedSeed });
	const sharedSync = connectSync(sharedBackend, {
		room: `packed-shared-${crypto.randomUUID()}`
	});

	let editor = $state.raw();
	let readonlyEditor = $state.raw();
	let sharedA = $state.raw();
	let sharedB = $state.raw();

	$effect(() => {
		window.__EDYTOR_PACKED__ = editor;
		window.__EDYTOR_PACKED_READONLY__ = readonlyEditor;
		window.__EDYTOR_PACKED_SHARED__ = {
			backend: sharedBackend,
			sync: sharedSync,
			viewA: sharedA,
			viewB: sharedB,
			createCrdtBackend
		};
	});
</script>

<div data-testid="editable-root">
	<Edytor bind:editor {plugins} initial={seed} />
</div>
<div data-testid="readonly-root">
	<Edytor bind:editor={readonlyEditor} {plugins} initial={readonlySeed} readonly />
</div>
<div data-testid="shared-a">
	<Edytor bind:editor={sharedA} {plugins} backend={sharedBackend} />
</div>
<div data-testid="shared-b">
	<Edytor bind:editor={sharedB} {plugins} backend={sharedBackend} />
</div>
