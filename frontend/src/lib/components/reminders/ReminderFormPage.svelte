<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { cachedReads } from '#lib/stores/offline.svelte.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { reminderApi } from '#lib/services/reminder-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import type { ReminderWithVehicles, Vehicle } from '#lib/types/index.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import ReminderForm from './ReminderForm.svelte';

	interface Props {
		reminderId?: string;
		returnTo: string;
		presetQuery?: string;
	}

	let { reminderId, returnTo, presetQuery = '' }: Props = $props();

	let vehicles = $state<Vehicle[] | null>(null);
	let reminder = $state<ReminderWithVehicles | null>(null);
	let loadError = $state<string | null>(null);

	onDestroy(cachedReads.show());

	async function load() {
		loadError = null;
		try {
			const [vehicleList, reminderList] = await Promise.all([
				vehicleApi.getVehicles(),
				reminderId ? reminderApi.list() : Promise.resolve([])
			]);
			if (reminderId) {
				const found = reminderList.find(r => r.reminder.id === reminderId) ?? null;
				if (!found) {
					loadError = 'This reminder no longer exists. It may have been deleted.';
					return;
				}
				reminder = found;
			}
			vehicles = vehicleList;
		} catch (error) {
			loadError = userFacingErrorMessage(error);
		}
	}

	onMount(load);
</script>

{#if loadError}
	<FormLayout>
		<LoadErrorCard
			title={reminderId ? "Couldn't load this reminder" : "Couldn't load your vehicles"}
			message={loadError}
			onRetry={load}
		/>
	</FormLayout>
{:else if vehicles === null}
	<FormLayout>
		<div class="space-y-4" aria-busy="true" aria-label="Loading the reminder form">
			<Skeleton class="h-12 w-2/3" />
			<Skeleton class="h-12 w-full" />
			<Skeleton class="h-12 w-full" />
			<Skeleton class="h-12 w-full" />
		</div>
	</FormLayout>
{:else}
	<ReminderForm {reminder} {vehicles} {returnTo} {presetQuery} />
{/if}
