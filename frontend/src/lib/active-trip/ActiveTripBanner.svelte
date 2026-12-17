<script lang="ts">
	import { CloudOff, Ellipsis, Flag, LoaderCircle, MapPin, RotateCw, Trash2 } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import { cn } from '#lib/utils.ts';
	import { formatNumberUpTo } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { activeTrip } from './active-trip.svelte.ts';
	import { metresIn } from './geo.ts';

	let { formRoute = false }: { formRoute?: boolean } = $props();

	const MENU_ID = 'active-trip-menu';
	let menuOpen = $state(false);
	let menuTrigger = $state<HTMLElement | null>(null);

	Popover.popoverPopup.load();

	let trip = $derived(activeTrip.trip);
	let refused = $derived(!!trip?.refused && !trip.discarded);
	let ending = $derived(trip !== null && (trip.end !== null || trip.discarded));
	let elapsed = $derived.by(() => {
		const minutes = Math.floor(activeTrip.elapsedMs / 60_000);
		return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
	});
	let gps = $derived(
		trip
			? `${formatNumberUpTo(metresIn(activeTrip.gpsDistanceM, trip.distanceUnit), 1)} ${getDistanceUnitLabel(trip.distanceUnit, true)}`
			: ''
	);

	function openEnd() {
		menuOpen = false;
		activeTrip.endOpen = true;
	}

	function openDiscard() {
		menuOpen = false;
		activeTrip.discardOpen = true;
	}

	function focusTrigger(event: Event) {
		if (!menuTrigger?.isConnected) return;
		event.preventDefault();
		menuTrigger.focus({ preventScroll: true });
	}
</script>

{#if trip}
	<section
		aria-label="Trip in progress"
		data-testid="active-trip-banner"
		class={cn(
			'fixed inset-x-3 bottom-[calc(6.5rem+env(safe-area-inset-bottom))] z-30 flex items-center gap-3 rounded-[var(--r-xl)] border border-border-strong bg-card px-4 py-3 text-card-foreground shadow-[var(--shadow-pop)]',
			'short:static short:mb-4 short:shadow-none lg:static lg:mb-6 lg:shadow-none',
			formRoute && 'max-lg:hidden short:hidden lg:flex'
		)}
	>
		<div class="min-w-0 flex-1">
			<p class="flex items-center gap-2 font-semibold">
				<span class="truncate">{trip.vehicleName}</span>
				{#if activeTrip.autoCheckin === 'live'}
					<span
						class="h-2 w-2 shrink-0 rounded-full bg-success forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none"
						data-testid="active-trip-auto"
						title="Checking in automatically"
					>
						<span class="sr-only">Checking in automatically</span>
					</span>
				{/if}
			</p>
			<p class="text-sm text-muted-foreground tabular-nums" data-testid="active-trip-stats">
				{#if ending}
					{trip.discarded ? 'Discarding' : 'Trip ended'} · waiting to sync
				{:else}
					<span class="max-sm:sr-only">Trip ·</span>
					{elapsed} · {gps} GPS
				{/if}
			</p>
			{#if refused}
				<p class="text-xs text-destructive" data-testid="active-trip-refused">
					Not synced. {trip.refused}
				</p>
			{:else if activeTrip.waiting && !ending}
				<p class="flex items-center gap-1 text-xs text-warning">
					<CloudOff class="h-3.5 w-3.5" aria-hidden="true" />
					Saved on this device until you're online
				</p>
			{:else if activeTrip.autoCheckin === 'blocked'}
				<p class="text-xs text-muted-foreground" data-testid="active-trip-auto-blocked">
					Automatic check-ins stopped: this browser isn't sharing your location.
				</p>
			{/if}
		</div>
		{#if !ending}
			{#if refused}
				<Button size="lg" class="shrink-0" onclick={() => void activeTrip.retry()}>
					<RotateCw class="mr-2 h-4 w-4" aria-hidden="true" />
					Try again
				</Button>
			{:else if activeTrip.canCheckIn}
				<Button
					size="lg"
					class="shrink-0"
					disabled={activeTrip.checkingIn}
					onclick={() => void activeTrip.checkIn()}
				>
					{#if activeTrip.checkingIn}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
						Checking in…
					{:else}
						<MapPin class="mr-2 h-4 w-4" aria-hidden="true" />
						Check in
					{/if}
				</Button>
			{:else}
				<Button size="lg" class="shrink-0" onclick={openEnd}>
					<Flag class="mr-2 h-4 w-4" aria-hidden="true" />
					End trip
				</Button>
			{/if}
			<Button
				bind:ref={menuTrigger}
				variant="outline"
				size="icon-lg"
				class="shrink-0"
				aria-label="Trip actions"
				aria-haspopup="dialog"
				aria-expanded={menuOpen}
				aria-controls={menuOpen ? MENU_ID : undefined}
				onclick={() => (menuOpen = !menuOpen)}
			>
				<Ellipsis class="h-4 w-4" aria-hidden="true" />
			</Button>
			<Popover.Root bind:open={menuOpen}>
				<Popover.Content
					id={MENU_ID}
					align="end"
					class="flex w-60 flex-col p-1"
					aria-label="Trip actions"
					customAnchor={menuTrigger}
					onCloseAutoFocus={focusTrigger}
				>
					{#if activeTrip.canCheckIn || refused}
						<Button variant="ghost" class="h-10 w-full justify-start" onclick={openEnd}>
							<Flag class="mr-2 h-4 w-4" aria-hidden="true" />
							End trip
						</Button>
					{/if}
					<Button variant="ghost" class="h-10 w-full justify-start" onclick={openDiscard}>
						<Trash2 class="mr-2 h-4 w-4" aria-hidden="true" />
						Discard trip
					</Button>
					<div class="flex min-h-10 items-center justify-between gap-3 border-t px-3 pt-1">
						<Label for="active-trip-keep-awake" class="font-normal">Keep screen on</Label>
						<Switch
							id="active-trip-keep-awake"
							checked={activeTrip.keepAwake}
							onCheckedChange={on => void activeTrip.setKeepAwake(on)}
						/>
					</div>
					<p class="px-3 pb-2 text-xs text-muted-foreground">
						Uses more battery. VROOM records only while it's open on screen.
					</p>
				</Popover.Content>
			</Popover.Root>
		{:else if refused}
			<Button size="lg" class="shrink-0" onclick={() => void activeTrip.retry()}>
				<RotateCw class="mr-2 h-4 w-4" aria-hidden="true" />
				Try again
			</Button>
			<Button
				variant="outline"
				size="icon-lg"
				class="shrink-0"
				aria-label="Discard trip"
				onclick={openDiscard}
			>
				<Trash2 class="h-4 w-4" aria-hidden="true" />
			</Button>
		{/if}
	</section>
{/if}
