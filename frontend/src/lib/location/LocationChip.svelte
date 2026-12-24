<script lang="ts">
	import { onMount } from 'svelte';
	import { Check, Fuel, LoaderCircle, MapPin, PlugZap, RefreshCw, X } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import {
		locationApi,
		type NearbyPlace,
		type PlaceSuggestion,
		type ReverseResult
	} from '#lib/services/location-api.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { LocationPrecision } from '#lib/types/index.ts';
	import {
		coarsenFix,
		currentFix,
		FIX_MESSAGES,
		formatAccuracy,
		formatPoint,
		formatShortDistance,
		LocationFixFailed,
		type LocationFix
	} from './position.ts';

	interface Props {
		id: string;
		addLabel?: string;
		pinnedLabel?: string;
		removeLabel?: string;
		value: LocationFix | null;
		precision: LocationPrecision;
		demo: boolean;
		auto?: boolean;
		label?: string | null;
		prefer?: 'fuel';
		maxAgeMs?: number;
		onChange: (_value: LocationFix | null) => void;
		onExact?: (_fix: LocationFix | null) => void;
		onLabel?: (_label: string) => void;
		onLocating?: (_busy: boolean) => void;
	}

	let {
		id,
		addLabel = 'Add location',
		pinnedLabel = 'Pinned location',
		removeLabel = 'Remove location',
		value,
		precision,
		demo,
		auto = false,
		label = null,
		prefer,
		maxAgeMs,
		onChange,
		onExact,
		onLabel,
		onLocating
	}: Props = $props();

	let locating = $state(false);
	let problem = $state<string | null>(null);
	let places = $state<PlaceSuggestion[]>([]);
	let finder = $state<ReverseResult | null>(null);

	const distanceUnit = $derived(settingsStore.unitPreferences.distanceUnit);
	const chosen = $derived(label?.trim().toLocaleLowerCase() ?? '');
	const nearby = $derived.by(() => {
		const own = places.map(place => place.label.toLocaleLowerCase());
		const found = finder?.candidates ?? [];
		const keys = found.map(c => c.label.toLocaleLowerCase());
		return found.filter((c, i) => {
			const key = c.label.toLocaleLowerCase();
			return !own.includes(key) && keys.indexOf(key) === i;
		});
	});

	$effect(() => {
		const point = value;
		const ranking = prefer;
		places = [];
		finder = null;
		if (!point || !onLabel || demo) return;
		let current = true;
		locationApi.places(point).then(
			found => {
				if (current) places = found;
			},
			() => undefined
		);
		locationApi.reverse(point, { lang: navigator.language, prefer: ranking }).then(
			found => {
				if (current) finder = found;
			},
			() => undefined
		);
		return () => {
			current = false;
		};
	});

	async function locate() {
		if (locating) return;
		locating = true;
		onLocating?.(true);
		problem = null;
		try {
			const fix = await currentFix({ demo, maxAgeMs });
			onExact?.(fix);
			onChange(coarsenFix(fix, precision));
		} catch (error) {
			problem = error instanceof LocationFixFailed ? error.message : FIX_MESSAGES.unavailable;
		} finally {
			locating = false;
			onLocating?.(false);
		}
	}

	function remove() {
		problem = null;
		onExact?.(null);
		onChange(null);
	}

	onMount(() => {
		if (auto && value === null) void locate();
	});
</script>

{#snippet choice(name: string, distanceM: number, kind: NearbyPlace['kind'] | null)}
	{@const picked = name.toLocaleLowerCase() === chosen}
	<Button
		type="button"
		variant="outline"
		class="h-10 max-w-full rounded-full px-3"
		aria-pressed={picked}
		onclick={() => onLabel?.(name)}
	>
		{#if picked}
			<Check class="h-4 w-4" aria-hidden="true" />
		{:else if kind === 'fuel_station'}
			<Fuel class="h-4 w-4" aria-hidden="true" />
		{:else if kind === 'charger'}
			<PlugZap class="h-4 w-4" aria-hidden="true" />
		{/if}
		<span class="min-w-0 truncate">{name}</span>
		<span class="text-muted-foreground tabular-nums">
			{formatShortDistance(distanceM, distanceUnit)}
		</span>
	</Button>
{/snippet}

<div class="space-y-1" data-testid="{id}-chip">
	{#if value}
		<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
			<MapPin class="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
			<p class="min-w-0 text-sm" id="{id}-summary">
				<span class="font-medium">{label?.trim() || pinnedLabel}</span>
				{#if value.accuracyM !== null && precision === 'exact'}
					<span class="text-muted-foreground">
						· {formatAccuracy(value.accuracyM, distanceUnit)}
					</span>
				{/if}
				<span class="block text-muted-foreground tabular-nums" data-testid="{id}-point">
					{formatPoint(value.latE6, value.lngE6)}
				</span>
			</p>
			<div class="ml-auto flex shrink-0 gap-1">
				<Button
					type="button"
					variant="ghost"
					class="h-10 rounded-full px-3"
					onclick={locate}
					disabled={locating}
					aria-describedby="{id}-summary"
				>
					{#if locating}
						<LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />
					{:else}
						<RefreshCw class="h-4 w-4" aria-hidden="true" />
					{/if}
					Change
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="h-10 w-10 rounded-full"
					onclick={remove}
					disabled={locating}
					aria-label={removeLabel}
				>
					<X class="h-4 w-4" aria-hidden="true" />
				</Button>
			</div>
		</div>
		{#if places.length > 0 && onLabel}
			<div
				role="group"
				aria-label="Your places nearby"
				class="flex flex-wrap gap-2"
				data-testid="{id}-places"
			>
				{#each places as place (place.label)}
					{@render choice(place.label, place.distanceM, null)}
				{/each}
			</div>
		{/if}
		{#if nearby.length > 0 && onLabel}
			<div class="space-y-1" data-testid="{id}-nearby">
				<div role="group" aria-label="Places nearby" class="flex flex-wrap gap-2">
					{#each nearby as place (place.label)}
						{@render choice(place.label, place.distanceM, place.kind)}
					{/each}
				</div>
				{#if finder?.attribution}
					<p class="text-sm text-muted-foreground" data-testid="{id}-attribution">
						{finder.attribution}
					</p>
				{/if}
			</div>
		{:else if onLabel && places.length === 0 && finder?.configured === false}
			<p class="text-sm text-muted-foreground" data-testid="{id}-provider-hint">
				Add a place finder in Settings › Location to see names nearby
			</p>
		{/if}
	{:else}
		<Button
			type="button"
			variant="ghost"
			class="h-10 rounded-full px-3"
			onclick={locate}
			disabled={locating}
			data-testid="{id}-add"
		>
			{#if locating}
				<LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />
				Finding your location…
			{:else}
				<MapPin class="h-4 w-4" aria-hidden="true" />
				{addLabel}
			{/if}
		</Button>
	{/if}
	{#if problem}
		<p class="text-sm text-destructive" role="alert" data-testid="{id}-problem">{problem}</p>
	{/if}
</div>
