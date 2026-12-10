<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
</script>

<p>Running cost by month</p>
<LoadErrorCard title="Couldn't load the ranking" message="Server unavailable." onRetry={() => {}} />
