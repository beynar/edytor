<script lang="ts">
	// The collaborative `<CollaborativeEdytor>`: CRDT document + sync providers +
	// presence, rebuilt on a new document when the room re-seeds (`room.reseed.protocol`).
	import CollaborativeEdytorSession, {
		type CollaborativeEdytorProps
	} from './CollaborativeEdytorSession.svelte';
	import type { EdytorContext } from './Edytor.svelte';

	let {
		// eslint-disable-next-line no-useless-assignment -- bindable: `adopt` assigns it
		edytor = $bindable(),
		adopt,
		...props
	}: CollaborativeEdytorProps & { adopt?: (view: EdytorContext) => void } = $props();
	let epoch = $state(0);
</script>

<!-- A view built again loads the room's document: it never seeds its value over it. -->
{#key epoch}<CollaborativeEdytorSession
		{...props}
		requireHydration={epoch > 0 || props.requireHydration}
		adopt={(view) => {
			edytor = view;
			adopt?.(view);
		}}
		rebuild={() => epoch++}
	/>{/key}
