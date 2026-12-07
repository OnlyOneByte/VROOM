<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { activeTrip } from './active-trip.svelte.ts';
	import ActiveTripBanner from './ActiveTripBanner.svelte';
	import EndTripSheet from './EndTripSheet.svelte';
	import StartTripSheet from './StartTripSheet.svelte';

	interface Props {
		owner: string;
		formRoute?: boolean;
		onShown?: (_shown: boolean) => void;
	}

	let { owner, formRoute = false, onShown }: Props = $props();

	const wide = new MediaQuery('min-width: 1024px');
	let side = $derived<'bottom' | 'right'>(wide.current ? 'right' : 'bottom');

	$effect(() => {
		const account = owner;
		untrack(() => void activeTrip.init(account));
	});

	$effect(() => {
		onShown?.(activeTrip.trip !== null && !formRoute);
	});

	onMount(() => () => {
		activeTrip.reset();
		onShown?.(false);
	});
</script>

<ActiveTripBanner {formRoute} />

<StartTripSheet {side} />

<EndTripSheet {side} />

<ConfirmDialog
	bind:open={() => activeTrip.discardOpen, open => (activeTrip.discardOpen = open)}
	title="Discard this trip?"
	description="This removes the trip in progress and its check-ins. Nothing is added to your mileage log. This cannot be undone."
	confirmLabel="Discard trip"
	onConfirm={() => activeTrip.discard()}
/>
