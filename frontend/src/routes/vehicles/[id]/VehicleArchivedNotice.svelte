<script module lang="ts">
	export const ARCHIVED_NOTICE_ID = 'vehicle-archived-notice';
</script>

<script lang="ts">
	import { tick } from 'svelte';
	import { Archive, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { focusMainHeading } from '#lib/utils/focus.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	let {
		vehicle,
		archivedAt,
		vehicleDisplayName,
		canArchive,
		reload
	}: {
		vehicle: Vehicle;
		archivedAt: string;
		vehicleDisplayName: string;
		canArchive: boolean;
		reload: () => Promise<void>;
	} = $props();

	let isUnarchiving = $state(false);

	let archivedSummary = $derived.by(() => {
		const price =
			vehicle.salePrice != null
				? ` for ${formatCurrency(vehicle.salePrice, vehicle.ownerCurrency)}`
				: '';
		const sale = vehicle.soldAt ? `Sold on ${formatDate(vehicle.soldAt)}${price}. ` : '';
		const next = canArchive ? ' Unarchive it to log expenses or make changes.' : '';
		return `${sale}Its history stays here, read-only.${next}`;
	});

	async function unarchive() {
		if (isUnarchiving) return;
		isUnarchiving = true;
		try {
			await vehicleApi.unarchiveVehicle(vehicle.id);
			await reload();
			await tick();
			focusMainHeading();
			appStore.addNotification({
				type: 'success',
				message: `${vehicleDisplayName} is back in your garage.`
			});
		} catch (error) {
			appStore.addNotification({
				type: 'error',
				message: `Couldn't unarchive ${vehicleDisplayName}. ${userFacingErrorMessage(error)}`
			});
		} finally {
			isUnarchiving = false;
		}
	}
</script>

<Alert
	role="note"
	id={ARCHIVED_NOTICE_ID}
	tabindex={-1}
	class="outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
	data-testid="vehicle-archived-notice"
>
	<Archive class="h-4 w-4" />
	<AlertTitle>Archived on {formatDate(archivedAt)}</AlertTitle>
	<AlertDescription class="space-y-3">
		<p>{archivedSummary}</p>
		{#if vehicle.archiveNote}
			<p class="whitespace-pre-line">{vehicle.archiveNote}</p>
		{/if}
		{#if canArchive}
			<Button variant="outline" size="sm" class="h-10" onclick={unarchive} disabled={isUnarchiving}>
				{#if isUnarchiving}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
				{/if}
				Unarchive
			</Button>
		{/if}
	</AlertDescription>
</Alert>
