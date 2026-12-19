<script lang="ts">
	import { onMount } from 'svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { locationApi } from '#lib/services/location-api.ts';
	import { loadActiveTrip } from '#lib/active-trip/events.ts';
	import { markLocationsCleared } from '#lib/location/location-cleared.ts';
	import { cadenceOf } from '#lib/active-trip/auto-checkin.ts';
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';
	import SettingsLoaded from '#lib/components/settings/SettingsLoaded.svelte';
	import LocationCard from '#lib/components/settings/cards/LocationCard.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { createSettingsSaver } from '#lib/components/settings/settings-saver.svelte.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { focusTitleIn } from '#lib/utils/focus-recovered.ts';
	import type { LocationSettingsUpdate } from '#lib/types/index.ts';

	const saver = createSettingsSaver(() => undefined);
	const providersCard = lazyChunk(
		() => import('#lib/components/settings/cards/FormProvidersCard.svelte'),
		"Couldn't load the place finder"
	);

	onMount(() => trackPendingSave(() => saver.busy));
	onMount(() => {
		if (authStore.user?.demo !== true) void providersCard.promise.catch(() => {});
	});

	async function saveLocation(updates: LocationSettingsUpdate) {
		try {
			await saver.persist(updates);
		} catch (error) {
			appStore.showError(`Couldn't save location settings. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		appStore.showSuccess(savedMessage(updates));
	}

	function savedMessage(updates: LocationSettingsUpdate): string {
		if (updates.locationEnabled !== undefined) {
			return updates.locationEnabled ? 'Location tags turned on' : 'Location tags turned off';
		}
		if (updates.locationAutoTag !== undefined) {
			return updates.locationAutoTag
				? 'Automatic tagging turned on'
				: 'Automatic tagging turned off';
		}
		if (updates.checkinSettings !== undefined) return 'Automatic check-ins saved';
		return 'Precision saved';
	}

	async function clearTripQueue(labels: boolean): Promise<boolean> {
		const account = authStore.user?.id;
		if (!account) return true;
		try {
			const { activeTrip } = await loadActiveTrip();
			return await activeTrip.clearLocations(account, labels);
		} catch {
			return false;
		}
	}

	async function clearReadingQueue(labels: boolean): Promise<boolean> {
		const account = authStore.user?.id;
		if (!account) return true;
		return import('#lib/utils/sync/odometer-outbox.ts')
			.then(({ clearQueuedReadingLocations }) => clearQueuedReadingLocations(account, labels))
			.then(
				() => true,
				() => false
			);
	}

	async function deleteAll(options: { labels: boolean }) {
		const account = authStore.user?.id;
		if (account) markLocationsCleared(account, options.labels);
		const [outboxCleared, tripCleared, readingsCleared] = await Promise.all([
			import('#lib/utils/sync/expense-outbox.ts').then(
				({ clearQueuedLocations }) => clearQueuedLocations(options.labels),
				() => false
			),
			clearTripQueue(options.labels),
			clearReadingQueue(options.labels)
		]);
		const queueCleared = outboxCleared && tripCleared && readingsCleared;
		try {
			const deleted = await locationApi.deleteAll(options);
			if (account) markLocationsCleared(account, options.labels);
			const total =
				deleted.expenses + deleted.odometer + deleted.trips + deleted.drafts + deleted.checkins;
			if (!queueCleared) {
				appStore.showError(
					'Location data was deleted, but entries waiting to sync on this device still have it. Try again.'
				);
				return;
			}
			appStore.showSuccess(
				total === 0
					? 'No location data to delete'
					: `Location data removed from ${total} ${total === 1 ? 'entry' : 'entries'}`
			);
		} catch (error) {
			const prefix = queueCleared
				? "Entries waiting to sync on this device no longer have location data, but it couldn't be deleted from your account."
				: "Couldn't delete location data.";
			appStore.showError(`${prefix} ${userFacingErrorMessage(error)}`);
			throw error;
		}
	}
</script>

<svelte:head>
	<title>Location - VROOM Car Tracker</title>
	<meta
		name="description"
		content="Choose whether entries can be tagged with where they happened"
	/>
</svelte:head>

<SettingsPageHeader
	title="Location"
	description="Choose whether your entries can remember where they happened."
/>

<SettingsLoaded>
	{#snippet children(settings)}
		<div class="grid grid-cols-1 gap-y-6">
			<LocationCard
				enabled={settings.locationEnabled ?? false}
				precision={settings.locationPrecision ?? 'exact'}
				autoTag={settings.locationAutoTag ?? false}
				cadence={cadenceOf(settings.checkinSettings)}
				distanceUnit={settings.unitPreferences.distanceUnit}
				readonly={authStore.user?.demo === true}
				onSave={saveLocation}
				onDeleteAll={deleteAll}
			/>
			{#if authStore.user?.demo !== true}
				{#await providersCard.promise then { default: FormProvidersCard }}
					<FormProvidersCard domain="geo" />
				{:catch}
					<LoadErrorCard
						compact
						title="Couldn't load the place finder"
						message={providersCard.message}
						onRetry={providersCard.retry}
						onRecovered={focusTitleIn}
					/>
				{/await}
			{/if}
		</div>
	{/snippet}
</SettingsLoaded>
