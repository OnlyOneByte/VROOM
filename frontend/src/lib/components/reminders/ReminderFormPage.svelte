<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { cachedReads } from '#lib/stores/offline.svelte.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { reminderApi } from '#lib/services/reminder-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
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
	let shownEdit = $state<{ owner: string; clientId: string } | undefined>(undefined);

	onDestroy(cachedReads.show());

	async function withQueuedEdit(
		loaded: ReminderWithVehicles
	): Promise<ReminderWithVehicles | string> {
		const owner = authStore.user?.id;
		if (!owner) return loaded;
		const outbox = await import('#lib/utils/sync/reminder-outbox.ts').catch(() => null);
		if (!outbox) return loaded;
		const rows = await outbox.loadQueuedReminders(owner).catch(() => []);
		const queued = rows.find(row => row.kind !== 'create' && row.reminderId === loaded.reminder.id);
		if (!queued || queued.kind === 'create') return loaded;
		if (queued.kind === 'delete') return outbox.DELETE_QUEUED;
		if (queued.expectedUpdatedAt !== loaded.reminder.updatedAt) return loaded;
		const { vehicleIds, timeZone: _timeZone, ...fields } = queued.payload;
		shownEdit = { owner, clientId: queued.clientId };
		return {
			...loaded,
			reminder: { ...loaded.reminder, ...fields },
			vehicleIds: vehicleIds ?? loaded.vehicleIds
		};
	}

	async function load() {
		loadError = null;
		shownEdit = undefined;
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
				const queued = await withQueuedEdit(found);
				if (typeof queued === 'string') {
					loadError = queued;
					return;
				}
				reminder = queued;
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
	<ReminderForm {reminder} {vehicles} {returnTo} {presetQuery} {shownEdit} />
{/if}
