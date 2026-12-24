<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import type { LocationFix } from '#lib/location/position.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { LazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import type { ExpenseFormState } from './expense-form-state.svelte';

	interface Props {
		form: ExpenseFormState;
		demo: boolean;
		locationChip: LazyChunk<typeof import('#lib/location/LocationChip.svelte')>;
		locating?: boolean;
	}

	let { form, demo, locationChip, locating = $bindable(false) }: Props = $props();

	const locationPrecision = $derived(settingsStore.settings?.locationPrecision ?? 'exact');
	const showsLocation = $derived(
		settingsStore.settings?.locationEnabled === true &&
			!form.isLoading &&
			!form.isSplit &&
			!form.isGroupEditMode &&
			!form.isInsuranceManaged &&
			(!form.isEditMode || form.originalExpense?.canEditLocation === true)
	);
	const autoLocates = $derived(
		settingsStore.settings?.locationAutoTag === true &&
			!form.isEditMode &&
			!form.queuedExpense &&
			!form.formData.pointEdited
	);

	function setPoint(point: LocationFix | null) {
		form.formData.point = point;
		form.formData.pointPrecision = point ? locationPrecision : null;
		form.formData.pointEdited = true;
	}
</script>

{#if showsLocation}
	{#await locationChip.promise then { default: LocationChip }}
		<LocationChip
			id="expense-location"
			value={form.formData.point}
			precision={locationPrecision}
			{demo}
			auto={autoLocates}
			label={form.formData.location}
			prefer={form.showFuelFields ? 'fuel' : undefined}
			onChange={setPoint}
			onLabel={picked => (form.formData.location = picked)}
			onLocating={busy => (locating = busy)}
		/>
	{:catch}
		<LoadErrorCard
			compact
			data-testid="location-chip-load-error"
			title={m.expf_location_failed()}
			message={locationChip.message}
			onRetry={locationChip.retry}
		/>
	{/await}
{:else if form.isSplit && form.formData.point}
	<p class="text-sm text-muted-foreground" data-testid="split-drops-location">
		{m.expf_split_drops_location()}
	</p>
{/if}
