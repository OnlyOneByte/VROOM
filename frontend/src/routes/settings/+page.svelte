<script lang="ts">
	import { onMount } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import LookAndUnitsSection from '#lib/components/settings/sections/LookAndUnitsSection.svelte';

	const MOVED: Record<string, string> = {
		'#settings-connections': resolve(routes.settingsStorage),
		'#settings-ai': resolve(routes.settingsAi),
		'#receipt-scanning': `${resolve(routes.settingsAi)}#receipt-scanning`,
		'#assistant-providers': `${resolve(routes.settingsAi)}#assistant-providers`,
		'#settings-data': `${resolve(routes.settingsData)}#export`,
		'#business-mileage-rate': `${resolve(routes.settingsDisplay)}#business-mileage-rate`,
		'#community-comparisons': `${resolve(routes.settingsCommunity)}#community-comparisons`,
		'#calendar-feed': `${resolve(routes.settingsConnections)}#calendar-feed`,
		'#settings-account': resolve(routes.settingsAccount),
		'#settings-storage': resolve(routes.settingsStorage),
		'#settings-app': resolve(routes.settingsConnections),
		'#settings-ai-helpers': resolve(routes.settingsAi)
	};

	const wide = new MediaQuery('min-width: 1024px');

	onMount(() => {
		const moved = MOVED[location.hash];
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- every target is resolved above
		if (moved) void goto(moved, { replace: true });
	});
</script>

<svelte:head>
	<title>Settings - VROOM Car Tracker</title>
	<meta name="description" content="Manage your preferences, units and storage" />
</svelte:head>

{#if wide.current}
	<h2 class="mb-4 text-lg font-semibold">Look and units</h2>
	<LookAndUnitsSection />
{/if}
