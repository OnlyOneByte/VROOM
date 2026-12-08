<script lang="ts">
	import { LoaderCircle } from '@lucide/svelte';
	import HowItWorks from '#lib/components/common/how-it-works.svelte';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import type {
		CheckinSettings,
		DistanceUnit,
		LocationPrecision,
		LocationSettingsUpdate
	} from '#lib/types/index.ts';
	import { formatNumberUpTo } from '#lib/utils/formatters.ts';
	import { metresIn } from '#lib/active-trip/geo.ts';

	interface Props {
		enabled: boolean;
		precision: LocationPrecision;
		autoTag: boolean;
		cadence: CheckinSettings;
		distanceUnit: DistanceUnit;
		readonly?: boolean;
		onSave: (_updates: LocationSettingsUpdate) => Promise<void>;
		onDeleteAll: (_options: { labels: boolean }) => Promise<void>;
	}

	let {
		enabled,
		precision,
		autoTag,
		cadence,
		distanceUnit,
		readonly = false,
		onSave,
		onDeleteAll
	}: Props = $props();

	const PRECISIONS: readonly { value: LocationPrecision; label: string }[] = [
		{ value: 'exact', label: 'Exact' },
		{ value: 'approx', label: 'About 1 km' },
		{ value: 'city', label: 'City' }
	];

	const withSaved = (presets: number[], saved: number) =>
		[...new Set([...presets, saved])].sort((a, b) => a - b);

	let pending = $state<LocationSettingsUpdate | null>(null);
	let confirmOpen = $state(false);
	let deleteLabels = $state(false);

	let shownEnabled = $derived(pending?.locationEnabled ?? enabled);
	let shownPrecision = $derived(pending?.locationPrecision ?? precision);
	let shownAutoTag = $derived(pending?.locationAutoTag ?? autoTag);
	let shownCadence = $derived(pending?.checkinSettings ?? cadence);
	let locked = $derived(readonly || pending !== null);

	let intervals = $derived(
		withSaved([2, 5, 10, 15], shownCadence.intervalMin).map(minutes => ({
			value: String(minutes),
			label: `${minutes} min`
		}))
	);

	const DISTANCE_PRESETS = [500, 1000, 2000, 5000];

	function distanceLabel(metres: number): string {
		if (distanceUnit === 'miles') return `${formatNumberUpTo(metresIn(metres, 'miles'), 1)} mi`;
		return metres < 1000 ? `${metres} m` : `${formatNumberUpTo(metres / 1000, 1)} km`;
	}

	let distances = $derived(
		withSaved(DISTANCE_PRESETS, shownCadence.distanceM).map(metres => {
			const label = distanceLabel(metres);
			const clash =
				!DISTANCE_PRESETS.includes(metres) &&
				DISTANCE_PRESETS.some(preset => distanceLabel(preset) === label);
			return { value: String(metres), label: clash ? `${label} (${metres} m)` : label };
		})
	);

	async function save(updates: LocationSettingsUpdate) {
		if (locked) return;
		pending = updates;
		await onSave(updates).catch(() => undefined);
		pending = null;
	}

	function saveCadence(change: Partial<CheckinSettings>) {
		void save({ checkinSettings: { ...shownCadence, ...change } });
	}

	function openDelete() {
		deleteLabels = false;
		confirmOpen = true;
	}
</script>

<Card variant="section" id="location-tags" tabindex={-1} class="scroll-mt-24 outline-none">
	<CardHeader>
		<CardTitle level={2} class="text-base">Location tags</CardTitle>
		<CardDescription>
			Pin where an expense, odometer reading or trip happened, so you can see it later.
		</CardDescription>
	</CardHeader>
	<CardContent class="space-y-5">
		<HowItWorks>
			<ul class="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
				<li>
					Nothing is read until you tap “Add location” on an entry, or until you turn on automatic
					tagging below. Your browser asks for permission the first time.
				</li>
				<li>
					What's stored: a map point on that entry, rounded to the precision you pick, and the place
					name if you type or choose one.
				</li>
				<li>
					Who sees it: you, and whoever added the entry. People you share a vehicle with don't see
					points unless you let that person see locations. Points are never used in community
					comparisons or shown to AI helpers.
				</li>
				<li>
					Remove a point from an entry you own or added, or delete them all below. Turning this off
					stops new points but keeps the ones you have.
				</li>
				<li>
					Points you added to a vehicle someone no longer shares with you stay with that vehicle's
					owner. You can't see or delete them any more; ask the owner to remove them.
				</li>
			</ul>
		</HowItWorks>

		{#if readonly}
			<p class="text-sm text-muted-foreground" data-testid="location-demo-note">
				Location tags can't be turned on in the demo.
			</p>
		{/if}

		<div class="flex items-center justify-between gap-4">
			<div class="min-w-0">
				<Label for="location-enabled" class="text-sm font-medium">
					Tag entries with a location
				</Label>
				<p class="text-sm text-muted-foreground">Off by default.</p>
			</div>
			<div class="flex shrink-0 items-center gap-2">
				{#if pending?.locationEnabled !== undefined}
					<LoaderCircle
						class="h-4 w-4 animate-spin text-muted-foreground"
						data-testid="location-saving"
					/>
				{/if}
				<Switch
					id="location-enabled"
					checked={shownEnabled}
					onCheckedChange={checked => void save({ locationEnabled: checked })}
					disabled={locked}
					data-testid="location-enabled"
				/>
			</div>
		</div>

		{#if shownEnabled}
			<div class="space-y-2" data-testid="location-precision">
				<div class="flex min-h-4 items-center gap-2">
					<p class="text-sm font-medium" id="location-precision-label">Precision</p>
					{#if pending?.locationPrecision !== undefined}
						<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
					{/if}
				</div>
				<Segmented
					value={shownPrecision}
					options={PRECISIONS}
					label="Precision"
					readonly={locked}
					describedby="location-precision-help"
					onValueChange={next => {
						if (next !== shownPrecision) void save({ locationPrecision: next });
					}}
				/>
				<p class="text-sm text-muted-foreground" id="location-precision-help">
					Points are rounded before they're saved. “About 1 km” and “City” can't be made exact
					later.
				</p>
			</div>

			<div class="flex items-center justify-between gap-4">
				<div class="min-w-0">
					<Label for="location-auto-tag" class="text-sm font-medium">
						Tag new entries automatically
					</Label>
					<p class="text-sm text-muted-foreground">
						Reads your location when you open a new expense, reading or trip.
					</p>
				</div>
				<div class="flex shrink-0 items-center gap-2">
					{#if pending?.locationAutoTag !== undefined}
						<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
					{/if}
					<Switch
						id="location-auto-tag"
						checked={shownAutoTag}
						onCheckedChange={checked => void save({ locationAutoTag: checked })}
						disabled={locked}
						data-testid="location-auto-tag"
					/>
				</div>
			</div>

			<div class="space-y-4 border-t pt-4" data-testid="location-auto-checkin">
				<div class="flex min-h-4 items-center gap-2">
					<p class="text-sm font-medium">Automatic check-ins during a trip</p>
					{#if pending?.checkinSettings !== undefined}
						<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
					{/if}
				</div>
				<p class="text-sm text-muted-foreground" id="checkin-cadence-help">
					While a trip is running and VROOM is open on screen, a point is kept when either of these
					has passed since the last one. Nothing is recorded while VROOM is closed or hidden.
				</p>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="text-sm">Every</p>
					<Segmented
						value={String(shownCadence.intervalMin)}
						options={intervals}
						label="Check in every"
						readonly={locked}
						describedby="checkin-cadence-help"
						onValueChange={next => saveCadence({ intervalMin: Number(next) })}
					/>
				</div>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="text-sm">Or after</p>
					<Segmented
						value={String(shownCadence.distanceM)}
						options={distances}
						label="Or check in after"
						readonly={locked}
						describedby="checkin-cadence-help"
						onValueChange={next => saveCadence({ distanceM: Number(next) })}
					/>
				</div>
				<div class="flex items-center justify-between gap-4">
					<div class="min-w-0">
						<Label for="checkin-wake-lock" class="text-sm font-medium">
							Keep the screen on during trips
						</Label>
						<p class="text-sm text-muted-foreground">
							Uses more battery. You can still turn it off from the trip banner.
						</p>
					</div>
					<Switch
						id="checkin-wake-lock"
						checked={shownCadence.wakeLock}
						onCheckedChange={checked => saveCadence({ wakeLock: checked })}
						disabled={locked}
						data-testid="checkin-wake-lock"
					/>
				</div>
			</div>
		{/if}

		{#if !readonly}
			<div class="border-t pt-4">
				<Button
					variant="outline"
					class="text-destructive"
					onclick={openDelete}
					data-testid="location-delete-all"
				>
					Delete all location data
				</Button>
			</div>
		{/if}
	</CardContent>
</Card>

<ConfirmDialog
	bind:open={confirmOpen}
	title="Delete all location data?"
	description="Every map point on your expenses, odometer readings and trips is removed. Points you added to vehicles you no longer have access to stay with each vehicle's owner. This can't be undone."
	confirmLabel="Delete points"
	onConfirm={() => onDeleteAll({ labels: deleteLabels })}
>
	<div class="flex items-start gap-3">
		<Checkbox
			id="location-delete-labels"
			bind:checked={deleteLabels}
			class="mt-0.5"
			data-testid="location-delete-labels"
		/>
		<Label for="location-delete-labels" class="text-sm font-normal">
			Also clear place names you typed
		</Label>
	</div>
</ConfirmDialog>
