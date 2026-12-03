<script lang="ts">
	// Legacy internal alias for `<CollaborativeEdytor>` (rebuilds on room re-seed).
	import CollaborativeEdytor from './CollaborativeEdytor.svelte';
	import type { CollaborativeEdytorProps } from './CollaborativeEdytorSession.svelte';

	// eslint-disable-next-line no-useless-assignment -- bindable: `adopt` assigns it
	let { edytor = $bindable(), ...props }: CollaborativeEdytorProps = $props();
</script>

<CollaborativeEdytor {...props} adopt={(view) => (edytor = view)} />
