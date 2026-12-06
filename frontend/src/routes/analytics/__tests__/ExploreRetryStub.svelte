<script module lang="ts">
	let mounts = 0;
</script>

<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';

	mounts += 1;
	const first = mounts === 1;
</script>

{#if first}
	<LoadErrorCard
		wholeTab
		title="Couldn't load this chart"
		message="Server unavailable."
		onRetry={() => {}}
	/>
{:else}
	<p>Loading the chart</p>
{/if}
