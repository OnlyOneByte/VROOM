<script lang="ts">
	import LoadErrorScope from '#lib/components/common/LoadErrorScope.svelte';
	import DriversTab from '../DriversTab.svelte';
	import type { Vehicle } from '#lib/types/index.ts';

	let { vehicles }: { vehicles: Vehicle[] } = $props();
	let count = $state(0);
</script>

<LoadErrorScope bind:count>
	<DriversTab
		{vehicles}
		dateRange={{ startDate: 0, endDate: 86400, ytdStart: 0 }}
		rangeText="This year"
	/>
</LoadErrorScope>
<span data-testid="whole-tab-errors">{count}</span>
