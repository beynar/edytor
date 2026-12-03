<script lang="ts">
	// The public `<Edytor>`, each view it builds handed to `onView` (a re-seed builds another).
	import Edytor from '$lib/components/EdytorRoot.svelte';
	import type { EdytorContext } from '$lib/components/Edytor.svelte';
	import type { CollaborativeEdytorProps } from '$lib/components/CollaborativeEdytorSession.svelte';

	let { onView, ...props }: CollaborativeEdytorProps & { onView: (view: EdytorContext) => void } =
		$props();
	let edytor = $state<EdytorContext>();
	$effect(() => {
		if (edytor) onView(edytor);
	});
</script>

<Edytor {...props} bind:edytor />
