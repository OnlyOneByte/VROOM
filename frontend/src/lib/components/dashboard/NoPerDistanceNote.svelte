<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { cn } from '#lib/utils.ts';
	import { noPerDistanceReason } from './dashboard-data';

	interface Props {
		distanceLabel: string;
		periodChip: string;
		class?: string;
	}

	let { distanceLabel, periodChip, class: className }: Props = $props();
</script>

<p class={cn('text-sm text-muted-foreground', className)} data-testid="no-per-distance-note">
	{m.dash_no_per_distance({ unit: distanceLabel })}
	<span aria-hidden="true">(—)</span>: {noPerDistanceReason(periodChip)}
</p>
