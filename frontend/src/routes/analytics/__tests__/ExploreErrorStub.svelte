<script module lang="ts">
	let mounts = 0;
</script>

<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';

	mounts += 1;
	const mount = mounts;
</script>

<span data-testid="explore-mount" hidden>{mount}</span>
<LoadErrorCard
	wholeTab
	title="Couldn't load this chart"
	message="Server unavailable."
	onRetry={() => {}}
/>
