<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { addVehicleFirstTo } from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import DriverChip from '#lib/components/drivers/DriverChip.svelte';
	import { showsDriverChip } from '#lib/utils/driver-helpers.ts';
	import { LoaderCircle } from '@lucide/svelte';
	import { tripApi } from '#lib/services/trip-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { capitalize, dateOnlyToISO, toDateInputValue } from '#lib/utils/formatters.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import type { LocationFix } from '#lib/location/position.ts';
	import { clearedSinceFormOpened, type LocationsCleared } from '#lib/location/location-cleared.ts';
	import { TRIP_PURPOSES, type Trip, type TripPurpose, type Vehicle } from '#lib/types/index.ts';
	import {
		parseOdometer,
		validateTripFields,
		type TripFormData,
		type TripFormErrors
	} from './trip-form-validation';

	interface Props {
		open: boolean;
		vehicles: Vehicle[];
		onSaved: () => void;
		trip?: Trip | null;
		listedAt?: number;
	}

	let { open = $bindable(), vehicles, onSaved, trip = null, listedAt = Infinity }: Props = $props();

	let isEdit = $derived(!!trip);

	let vehicleId = $state('');
	let startOdometer = $state<string | number | null>('');
	let endOdometer = $state<string | number | null>('');
	let purpose = $state<TripPurpose>('business');
	let tripDate = $state(toDateInputValue(new Date()));
	let startLocation = $state('');
	let endLocation = $state('');
	let note = $state('');
	let driverId = $state<string | null | undefined>(undefined);
	let tripEntry = $derived(
		trip ? { vehicleId: trip.vehicleId, driverId: trip.driverId ?? null } : undefined
	);

	const locationChip = lazyChunk(
		() => import('#lib/location/LocationChip.svelte'),
		"Couldn't load the location picker"
	);
	let startPoint = $state<LocationFix | null>(null);
	let endPoint = $state<LocationFix | null>(null);
	let pointsEdited = $state(false);
	let showsPoints = $derived(
		settingsStore.settings?.locationEnabled === true && (!trip || trip.canEditLocation === true)
	);

	function pointOf(lat: number | null | undefined, lng: number | null | undefined) {
		return typeof lat === 'number' && typeof lng === 'number'
			? { latE6: lat, lngE6: lng, accuracyM: null }
			: null;
	}

	let openedAt = 0;

	function pointPayload(cleared: LocationsCleared | null) {
		if (cleared || !pointsEdited || (!trip && !startPoint && !endPoint)) return {};
		return {
			startLatE6: startPoint?.latE6 ?? null,
			startLngE6: startPoint?.lngE6 ?? null,
			endLatE6: endPoint?.latE6 ?? null,
			endLngE6: endPoint?.lngE6 ?? null
		};
	}

	let isSubmitting = $state(false);

	onMount(() => trackPendingSave(() => isSubmitting));
	let errors = $state<TripFormErrors>({});

	let unitLabel = $derived.by(() => {
		const v = vehicles.find(veh => veh.id === vehicleId);
		return getDistanceUnitLabel(
			(v?.unitPreferences ?? settingsStore.unitPreferences).distanceUnit,
			true
		);
	});

	let lastOpen = $state(false);
	$effect(() => {
		if (open === lastOpen) return;
		lastOpen = open;
		if (!open) return;
		openedAt = trip
			? Math.min(
					Date.now(),
					untrack(() => listedAt)
				)
			: Date.now();
		errors = {};
		if (trip) {
			vehicleId = trip.vehicleId;
			startOdometer = trip.startOdometer;
			endOdometer = trip.endOdometer;
			purpose = trip.purpose;
			tripDate = toDateInputValue(trip.tripDate);
			startLocation = trip.startLocation ?? '';
			endLocation = trip.endLocation ?? '';
			note = trip.note ?? '';
			startPoint = pointOf(trip.startLatE6, trip.startLngE6);
			endPoint = pointOf(trip.endLatE6, trip.endLngE6);
		} else {
			vehicleId = vehicles.length === 1 && vehicles[0] ? vehicles[0].id : '';
			startOdometer = '';
			endOdometer = '';
			purpose = 'business';
			tripDate = toDateInputValue(new Date());
			startLocation = '';
			endLocation = '';
			note = '';
			startPoint = null;
			endPoint = null;
		}
		pointsEdited = false;
	});

	function currentForm(): TripFormData {
		return {
			vehicleId,
			startOdometer,
			endOdometer,
			purpose,
			tripDate,
			startLocation,
			endLocation,
			note
		};
	}

	async function handleSubmit() {
		errors = validateTripFields(currentForm());
		if (Object.keys(errors).length > 0) return;

		const startValue = parseOdometer(startOdometer) ?? 0;
		const endValue = parseOdometer(endOdometer) ?? 0;

		isSubmitting = true;
		try {
			const cleared = clearedSinceFormOpened(authStore.user?.id, openedAt);
			const place = (label: string) => (!cleared?.labels && label.trim()) || null;
			const payload = {
				startOdometer: startValue,
				endOdometer: endValue,
				purpose,
				tripDate: dateOnlyToISO(tripDate)
			};
			if (trip) {
				const changedDriver = driverId !== (trip.driverId ?? null);
				await tripApi.update(trip.id, {
					...payload,
					startLocation: place(startLocation),
					endLocation: place(endLocation),
					note: note.trim() || null,
					...(changedDriver && { driverId }),
					...pointPayload(cleared)
				});
				appStore.addNotification({ type: 'success', message: 'Trip updated' });
			} else {
				await tripApi.create({
					vehicleId,
					...payload,
					startLocation: place(startLocation) ?? undefined,
					endLocation: place(endLocation) ?? undefined,
					note: note.trim() || undefined,
					...(driverId !== undefined && { driverId }),
					...pointPayload(cleared)
				});
				appStore.addNotification({ type: 'success', message: 'Trip logged' });
			}
			open = false;
			onSaved();
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to save trip:', error);
			appStore.showError(
				`Couldn't ${trip ? 'update' : 'log'} the trip. ${userFacingErrorMessage(error)}`
			);
		} finally {
			isSubmitting = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>{isEdit ? 'Edit trip' : 'Log a trip'}</Dialog.Title>
			<Dialog.Description>
				Record a trip's start and end odometer, purpose, and date. The end reading also updates the
				vehicle's odometer history.
			</Dialog.Description>
		</Dialog.Header>

		<form
			onsubmit={e => {
				e.preventDefault();
				handleSubmit();
			}}
			class="space-y-4"
		>
			<div class="space-y-2">
				<Label for="trip-vehicle">Vehicle *</Label>
				{#if vehicles.length === 0}
					<p class="text-sm text-muted-foreground">{addVehicleFirstTo('log a trip')}</p>
				{:else if isEdit}
					<Input
						id="trip-vehicle"
						value={getVehicleDisplayName(vehicles.find(v => v.id === vehicleId)) ?? 'Vehicle'}
						disabled
					/>
				{:else}
					<Select.Root type="single" bind:value={vehicleId}>
						<Select.Trigger id="trip-vehicle" class="w-full" aria-invalid={!!errors.vehicleId}>
							{vehicleId
								? (getVehicleDisplayName(vehicles.find(v => v.id === vehicleId)) ??
									'Select a vehicle')
								: 'Select a vehicle'}
						</Select.Trigger>
						<Select.Content>
							{#each vehicles as v (v.id)}
								<Select.Item value={v.id} label={getVehicleDisplayName(v)}>
									{getVehicleDisplayName(v)}
								</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				{/if}
				{#if errors.vehicleId}<FormFieldError>{errors.vehicleId}</FormFieldError>{/if}
			</div>

			<div class="grid grid-cols-2 gap-3">
				<div class="space-y-2">
					<Label for="trip-start">Start odometer *</Label>
					<div class="relative">
						<Input
							id="trip-start"
							type="number"
							min="0"
							bind:value={startOdometer}
							placeholder="0"
							class="pr-10"
							aria-invalid={!!errors.startOdometer}
						/>
						<div class="absolute inset-y-0 right-0 pr-3 flex items-center pointer-events-none">
							<span class="text-muted-foreground text-sm">{unitLabel}</span>
						</div>
					</div>
					{#if errors.startOdometer}<FormFieldError>{errors.startOdometer}</FormFieldError>{/if}
				</div>
				<div class="space-y-2">
					<Label for="trip-end">End odometer *</Label>
					<div class="relative">
						<Input
							id="trip-end"
							type="number"
							min="0"
							bind:value={endOdometer}
							placeholder="0"
							class="pr-10"
							aria-invalid={!!errors.endOdometer}
						/>
						<div class="absolute inset-y-0 right-0 pr-3 flex items-center pointer-events-none">
							<span class="text-muted-foreground text-sm">{unitLabel}</span>
						</div>
					</div>
					{#if errors.endOdometer}<FormFieldError>{errors.endOdometer}</FormFieldError>{/if}
				</div>
			</div>

			<div class="grid grid-cols-2 gap-3">
				<div class="space-y-2">
					<Label for="trip-purpose">Purpose *</Label>
					<Select.Root type="single" bind:value={purpose}>
						<Select.Trigger id="trip-purpose" class="w-full">
							{capitalize(purpose)}
						</Select.Trigger>
						<Select.Content>
							{#each TRIP_PURPOSES as p (p)}
								<Select.Item value={p} label={capitalize(p)}>{capitalize(p)}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
				<div class="space-y-2">
					<Label for="trip-date">Date *</Label>
					<DatePicker
						id="trip-date"
						bind:value={tripDate}
						placeholder="Select date"
						aria-invalid={!!errors.tripDate}
						aria-describedby={errors.tripDate ? 'trip-date-error' : undefined}
					/>
					{#if errors.tripDate}<FormFieldError id="trip-date-error">
							{errors.tripDate}
						</FormFieldError>{/if}
				</div>
			</div>

			<DriverChip
				id="trip-driver"
				{vehicleId}
				bind:value={driverId}
				sharing={showsDriverChip(vehicles.find(v => v.id === vehicleId)) ?? false}
				entry={tripEntry}
			/>

			<div class="grid grid-cols-2 gap-3">
				<div class="space-y-2">
					<Label for="trip-start-loc">From (optional)</Label>
					<Input
						id="trip-start-loc"
						bind:value={startLocation}
						placeholder="e.g. Home"
						aria-invalid={!!errors.startLocation}
					/>
					{#if errors.startLocation}<FormFieldError>{errors.startLocation}</FormFieldError>{/if}
				</div>
				<div class="space-y-2">
					<Label for="trip-end-loc">To (optional)</Label>
					<Input
						id="trip-end-loc"
						bind:value={endLocation}
						placeholder="e.g. Office"
						aria-invalid={!!errors.endLocation}
					/>
					{#if errors.endLocation}<FormFieldError>{errors.endLocation}</FormFieldError>{/if}
				</div>
			</div>

			{#if showsPoints && settingsStore.settings}
				{@const precision = settingsStore.settings.locationPrecision ?? 'exact'}
				{@const demo = authStore.user?.demo === true}
				{#await locationChip.promise then { default: LocationChip }}
					<div class="grid gap-2 sm:grid-cols-2" data-testid="trip-points">
						<LocationChip
							id="trip-start-point"
							addLabel="Add start location"
							pinnedLabel="Start pinned"
							removeLabel="Remove start location"
							value={startPoint}
							{precision}
							{demo}
							label={startLocation}
							onChange={next => {
								startPoint = next;
								pointsEdited = true;
							}}
							onLabel={picked => (startLocation = picked)}
						/>
						<LocationChip
							id="trip-end-point"
							addLabel="Add end location"
							pinnedLabel="End pinned"
							removeLabel="Remove end location"
							value={endPoint}
							{precision}
							{demo}
							auto={!trip && settingsStore.settings.locationAutoTag === true}
							label={endLocation}
							onChange={next => {
								endPoint = next;
								pointsEdited = true;
							}}
							onLabel={picked => (endLocation = picked)}
						/>
					</div>
				{:catch}
					<LoadErrorCard
						compact
						title="Couldn't load the location picker"
						message={locationChip.message}
						onRetry={locationChip.retry}
					/>
				{/await}
			{/if}

			<div class="space-y-2">
				<Label for="trip-note">Notes (optional)</Label>
				<Textarea id="trip-note" bind:value={note} rows={2} placeholder="Any extra details…" />
				{#if errors.note}<FormFieldError>{errors.note}</FormFieldError>{/if}
			</div>

			<Dialog.Footer>
				<Button
					type="button"
					variant="outline"
					onclick={() => (open = false)}
					disabled={isSubmitting}
				>
					Cancel
				</Button>
				<Button type="submit" disabled={isSubmitting || vehicles.length === 0}>
					{#if isSubmitting}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
						{isEdit ? 'Saving…' : 'Logging…'}
					{:else}
						{isEdit ? 'Save trip' : 'Log trip'}
					{/if}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
