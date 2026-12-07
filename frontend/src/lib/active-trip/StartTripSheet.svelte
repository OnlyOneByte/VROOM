<script lang="ts">
	import { untrack } from 'svelte';
	import { LoaderCircle } from '@lucide/svelte';
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import DriverChip from '#lib/components/drivers/DriverChip.svelte';
	import LocationChip from '#lib/location/LocationChip.svelte';
	import type { LocationFix } from '#lib/location/position.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { resolveCurrentOdometer } from '#lib/utils/current-odometer.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { TRIP_PURPOSES, type TripPurpose, type Vehicle } from '#lib/types/index.ts';
	import { showsDriverChip } from '#lib/utils/driver-helpers.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { capitalize } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { parseOdometer } from '#lib/components/trips/trip-form-validation.ts';
	import { activeTrip } from './active-trip.svelte.ts';

	let { side }: { side: 'bottom' | 'right' } = $props();

	const LAST_VEHICLE_KEY = 'vroom:last-trip-vehicle';
	const purposes = TRIP_PURPOSES.map(value => ({ value, label: capitalize(value) }));

	let vehicles = $derived(activeTrip.startVehicles ?? []);
	let open = $derived(activeTrip.startVehicles !== null);
	let vehicleId = $state('');
	let purpose = $state<TripPurpose>('business');
	let driverId = $state<string | null | undefined>(undefined);
	let startOdometer = $state<string | number | null>('');
	let startLocation = $state('');
	let startPoint = $state<LocationFix | null>(null);
	let startExact: LocationFix | null = null;
	let odometerError = $state<string | null>(null);
	let problem = $state<string | null>(null);
	let starting = $state(false);
	let odometerInput = $state<HTMLInputElement | null>(null);

	let vehicle = $derived(vehicles.find(v => v.id === vehicleId));
	let unitLabel = $derived(
		getDistanceUnitLabel(
			(vehicle?.unitPreferences ?? settingsStore.unitPreferences).distanceUnit,
			true
		)
	);
	let locationOn = $derived(settingsStore.settings?.locationEnabled === true);

	function lastVehicle(list: Vehicle[]): string {
		const remembered = globalThis.localStorage?.getItem(LAST_VEHICLE_KEY);
		return list.find(v => v.id === remembered)?.id ?? list[0]?.id ?? '';
	}

	$effect(() => {
		if (!open) return;
		untrack(() => {
			vehicleId = lastVehicle(vehicles);
			purpose = 'business';
			driverId = undefined;
			startLocation = '';
			startPoint = null;
			startExact = null;
			odometerError = null;
			problem = null;
		});
	});

	$effect(() => {
		const car = vehicleId;
		if (!open || !car) return;
		let current = true;
		const fallback = vehicles.find(v => v.id === car)?.initialMileage;
		untrack(() => (startOdometer = fallback ?? ''));
		vehicleApi.getVehicleStats(car, 'all').then(
			stats => {
				const latest = resolveCurrentOdometer(stats.currentOdometer, stats.currentMileage, null);
				if (current && latest !== null) startOdometer = latest;
			},
			() => undefined
		);
		return () => {
			current = false;
		};
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		const reading = parseOdometer(startOdometer);
		odometerError = reading === null ? 'Enter the odometer reading as a whole number' : null;
		if (!vehicle || reading === null) {
			odometerInput?.focus();
			return;
		}
		starting = true;
		problem = null;
		try {
			await activeTrip.start({
				vehicle,
				startOdometer: reading,
				purpose,
				...(driverId !== undefined && { driverId }),
				...(startLocation.trim() && { startLocation: startLocation.trim() }),
				startPoint,
				startExact
			});
			globalThis.localStorage?.setItem(LAST_VEHICLE_KEY, vehicle.id);
		} catch (error) {
			problem = `Couldn't start the trip. ${userFacingErrorMessage(error)}`;
		} finally {
			starting = false;
		}
	}
</script>

<Sheet.Root
	{open}
	onOpenChange={next => {
		if (!next) activeTrip.closeStart();
	}}
>
	<Sheet.Content
		{side}
		class={side === 'bottom' ? 'max-h-[90dvh] overflow-y-auto' : 'overflow-y-auto sm:max-w-md'}
		data-testid="start-trip-sheet"
	>
		<Sheet.Header>
			<Sheet.Title>Start a trip</Sheet.Title>
			<Sheet.Description>
				VROOM records the trip while it's open on screen. End it when you arrive.
			</Sheet.Description>
		</Sheet.Header>

		<form id="start-trip-form" class="space-y-4 px-4" onsubmit={submit}>
			<div class="space-y-2">
				<Label for="start-trip-vehicle">Vehicle *</Label>
				<Select.Root type="single" bind:value={vehicleId}>
					<Select.Trigger id="start-trip-vehicle" class="w-full">
						{getVehicleDisplayName(vehicle) ?? 'Select a vehicle'}
					</Select.Trigger>
					<Select.Content>
						{#each vehicles as v (v.id)}
							<Select.Item value={v.id} label={getVehicleDisplayName(v)}>
								{getVehicleDisplayName(v)}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>

			<div class="space-y-2">
				<span class="text-sm font-medium" id="start-trip-purpose-label">Purpose *</span>
				<Segmented
					value={purpose}
					options={purposes}
					label="Purpose"
					class="flex w-full flex-wrap [&>*]:flex-1"
					onValueChange={next => (purpose = next)}
				/>
			</div>

			<DriverChip
				id="start-trip-driver"
				{vehicleId}
				bind:value={driverId}
				sharing={showsDriverChip(vehicle) ?? false}
			/>

			<div class="space-y-2">
				<Label for="start-trip-odometer">Start odometer *</Label>
				<div class="relative">
					<Input
						bind:ref={odometerInput}
						id="start-trip-odometer"
						type="number"
						inputmode="numeric"
						min="0"
						step="1"
						bind:value={startOdometer}
						class="pr-12"
						aria-invalid={!!odometerError}
						aria-describedby={odometerError ? 'start-trip-odometer-error' : undefined}
					/>
					<span
						class="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-sm text-muted-foreground"
					>
						{unitLabel}
					</span>
				</div>
				{#if odometerError}
					<FormFieldError id="start-trip-odometer-error">{odometerError}</FormFieldError>
				{/if}
			</div>

			{#if locationOn && settingsStore.settings}
				<LocationChip
					id="start-trip-point"
					addLabel="Use my location"
					pinnedLabel="Start pinned"
					removeLabel="Remove start location"
					value={startPoint}
					precision={settingsStore.settings.locationPrecision ?? 'exact'}
					demo={authStore.user?.demo === true}
					auto
					label={startLocation}
					onChange={next => (startPoint = next)}
					onExact={fix => (startExact = fix)}
					onLabel={picked => (startLocation = picked)}
				/>
			{/if}

			<div class="space-y-2">
				<Label for="start-trip-from">From (optional)</Label>
				<Input id="start-trip-from" bind:value={startLocation} placeholder="e.g. Home" />
			</div>

			{#if problem}
				<p class="text-sm text-destructive" role="alert">{problem}</p>
			{/if}
		</form>

		<Sheet.Footer class="flex-row gap-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
			<Button
				type="button"
				variant="outline"
				size="lg"
				class="flex-1"
				onclick={() => activeTrip.closeStart()}
			>
				Cancel
			</Button>
			<Button
				type="submit"
				form="start-trip-form"
				size="lg"
				class="flex-1"
				disabled={starting || !vehicle}
			>
				{#if starting}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
					Starting…
				{:else}
					Start
				{/if}
			</Button>
		</Sheet.Footer>
	</Sheet.Content>
</Sheet.Root>
