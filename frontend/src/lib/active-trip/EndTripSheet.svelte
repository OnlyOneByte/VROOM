<script lang="ts">
	import { untrack } from 'svelte';
	import { LoaderCircle } from '@lucide/svelte';
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { FormFieldDescription, FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import LocationChip from '#lib/location/LocationChip.svelte';
	import type { LocationFix } from '#lib/location/position.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatNumber, formatNumberUpTo } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { parseOdometer } from '#lib/components/trips/trip-form-validation.ts';
	import { activeTrip } from './active-trip.svelte.ts';
	import { FRESH_FIX_MAX_AGE_MS, metresIn } from './geo.ts';
	import { withEndPoint } from './trip-queue.ts';

	let { side }: { side: 'bottom' | 'right' } = $props();

	let trip = $derived(activeTrip.trip);
	let open = $derived(activeTrip.endOpen && trip !== null);
	let endOdometer = $state<string | number | null>('');
	let endLocation = $state('');
	let endPoint = $state<LocationFix | null>(null);
	let endExact = $state<LocationFix | null>(null);
	let note = $state('');
	let edited = $state(false);
	let odometerError = $state<string | null>(null);
	let problem = $state<string | null>(null);
	let saving = $state(false);
	let odometerInput = $state<HTMLInputElement | null>(null);

	let unitLabel = $derived(trip ? getDistanceUnitLabel(trip.distanceUnit, true) : '');
	let locationOn = $derived(settingsStore.settings?.locationEnabled === true);
	let points = $derived.by(() => {
		if (!trip) return [];
		if (!endPoint) return trip.points;
		const preview = {
			clientId: 'end-preview',
			recordedAt: new Date().toISOString(),
			latE6: endPoint.latE6,
			lngE6: endPoint.lngE6,
			kind: 'end' as const
		};
		return withEndPoint(trip.points, preview);
	});
	let gpsMetres = $derived(trip ? activeTrip.gpsDistanceTo(endPoint, endExact) : 0);
	let duration = $derived.by(() => {
		const minutes = Math.floor(activeTrip.elapsedMs / 60_000);
		const hours = Math.floor(minutes / 60);
		return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
	});

	$effect(() => {
		if (!open) return;
		untrack(() => {
			if (activeTrip.endProblem) return;
			endLocation = '';
			endPoint = null;
			endExact = null;
			note = '';
			edited = false;
			odometerError = null;
			problem = null;
			endOdometer = activeTrip.proposedEndOdometer();
		});
	});

	$effect(() => {
		const point = endPoint;
		const fix = endExact;
		if (!open || untrack(() => edited)) return;
		untrack(() => (endOdometer = activeTrip.proposedEndOdometer(point, fix)));
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!trip) return;
		const reading = parseOdometer(endOdometer);
		odometerError =
			reading === null
				? 'Enter the odometer reading as a whole number'
				: reading < trip.startOdometer
					? `The end reading can't be below the start (${formatNumber(trip.startOdometer, 0)} ${unitLabel})`
					: null;
		if (odometerError || reading === null) {
			odometerInput?.focus();
			return;
		}
		saving = true;
		problem = null;
		try {
			await activeTrip.end({
				endOdometer: reading,
				...(endLocation.trim() && { endLocation: endLocation.trim() }),
				endPoint,
				endExact,
				...(note.trim() && { note: note.trim() })
			});
		} catch (error) {
			problem = `Couldn't save the trip. ${userFacingErrorMessage(error)}`;
		} finally {
			saving = false;
		}
	}
</script>

<Sheet.Root
	{open}
	onOpenChange={next => {
		if (!next) activeTrip.endOpen = false;
	}}
>
	<Sheet.Content
		{side}
		class={side === 'bottom' ? 'max-h-[90dvh] overflow-y-auto' : 'overflow-y-auto sm:max-w-md'}
		data-testid="end-trip-sheet"
	>
		<Sheet.Header>
			<Sheet.Title>End trip</Sheet.Title>
			<Sheet.Description>{trip?.vehicleName ?? ''}</Sheet.Description>
		</Sheet.Header>

		{#if trip}
			<form id="end-trip-form" class="space-y-4 px-4" onsubmit={submit}>
				<dl
					class="grid grid-cols-3 gap-3 rounded-[var(--r-lg)] bg-sunk p-3"
					data-testid="end-trip-summary"
				>
					<div>
						<dt class="text-xs text-muted-foreground">Time</dt>
						<dd class="font-semibold tabular-nums">{duration}</dd>
					</div>
					<div>
						<dt class="text-xs text-muted-foreground">Check-ins</dt>
						<dd class="font-semibold tabular-nums">{formatNumber(points.length, 0)}</dd>
					</div>
					<div>
						<dt class="text-xs text-muted-foreground">GPS distance</dt>
						<dd class="font-semibold tabular-nums">
							{formatNumberUpTo(metresIn(gpsMetres, trip.distanceUnit), 1)}
							{unitLabel}
						</dd>
					</div>
				</dl>

				{#if activeTrip.endProblem}
					<Alert variant="destructive">
						<AlertDescription>
							The trip wasn't saved. {activeTrip.endProblem}
						</AlertDescription>
					</Alert>
				{/if}

				<div class="space-y-2">
					<Label for="end-trip-odometer">End odometer *</Label>
					<div class="relative">
						<Input
							bind:ref={odometerInput}
							id="end-trip-odometer"
							type="number"
							inputmode="numeric"
							min={trip.startOdometer}
							step="1"
							bind:value={endOdometer}
							oninput={() => (edited = true)}
							class="pr-12"
							aria-invalid={!!odometerError}
							aria-describedby={odometerError
								? 'end-trip-odometer-error'
								: 'end-trip-odometer-hint'}
						/>
						<span
							class="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-sm text-muted-foreground"
						>
							{unitLabel}
						</span>
					</div>
					{#if odometerError}
						<FormFieldError id="end-trip-odometer-error">{odometerError}</FormFieldError>
					{:else}
						<FormFieldDescription id="end-trip-odometer-hint">
							{gpsMetres > 0
								? 'Estimated from GPS. Check your dashboard.'
								: `Started at ${formatNumber(trip.startOdometer, 0)} ${unitLabel}. Enter the reading on your dashboard.`}
						</FormFieldDescription>
					{/if}
				</div>

				{#if locationOn && settingsStore.settings}
					<LocationChip
						id="end-trip-point"
						addLabel="Add end location"
						pinnedLabel="End pinned"
						removeLabel="Remove end location"
						value={endPoint}
						precision={settingsStore.settings.locationPrecision ?? 'exact'}
						demo={authStore.user?.demo === true}
						auto
						maxAgeMs={FRESH_FIX_MAX_AGE_MS}
						label={endLocation}
						onChange={next => (endPoint = next)}
						onExact={fix => (endExact = fix)}
						onLabel={picked => (endLocation = picked)}
					/>
				{/if}

				<div class="space-y-2">
					<Label for="end-trip-to">To (optional)</Label>
					<Input id="end-trip-to" bind:value={endLocation} placeholder="e.g. Office" />
				</div>

				<div class="space-y-2">
					<Label for="end-trip-note">Notes (optional)</Label>
					<Textarea
						id="end-trip-note"
						bind:value={note}
						rows={2}
						placeholder="Any extra details…"
					/>
				</div>

				{#if problem}
					<p class="text-sm text-destructive" role="alert">{problem}</p>
				{/if}
			</form>
		{/if}

		<Sheet.Footer class="flex-row gap-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
			<Button
				type="button"
				variant="outline"
				size="lg"
				class="flex-1"
				onclick={() => (activeTrip.endOpen = false)}
			>
				Keep driving
			</Button>
			<Button type="submit" form="end-trip-form" size="lg" class="flex-1" disabled={saving}>
				{#if saving}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
					Saving…
				{:else}
					Save trip
				{/if}
			</Button>
		</Sheet.Footer>
	</Sheet.Content>
</Sheet.Root>
