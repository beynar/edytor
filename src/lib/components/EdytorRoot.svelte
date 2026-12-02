<script lang="ts">
	// Legacy internal alias for `<CollaborativeEdytor>` (rebuilds on room re-seed).
	import CollaborativeEdytor from './CollaborativeEdytor.svelte';
	import type { CollaborativeEdytorProps } from './CollaborativeEdytorSession.svelte';

	let { edytor = $bindable(), ...props }: CollaborativeEdytorProps = $props();
</script>

<CollaborativeEdytor {...props} bind:edytor />
