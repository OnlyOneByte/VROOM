<script lang="ts">
	import { MediaQuery } from 'svelte/reactivity';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import SettingsSearch from '#lib/components/settings/SettingsSearch.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';

	let { isHub }: { isHub: boolean } = $props();

	const wide = new MediaQuery('min-width: 1024px');
	const nav = lazyChunk(
		() => import('#lib/components/settings/SettingsNav.svelte'),
		"Couldn't load the settings list"
	);

	let query = $state('');
	let showNav = $derived((isHub || wide.current) && query.trim() === '');
</script>

<SettingsSearch bind:query />
{#if showNav}
	{#await nav.promise}
		<div class="space-y-4" aria-hidden="true" data-testid="settings-list-loading">
			<Skeleton class="h-[4.375rem] w-full" />
			<Skeleton class="h-[17.5rem] w-full" />
		</div>
	{:then { default: SettingsNav }}
		<SettingsNav />
	{:catch}
		<LoadErrorCard
			compact
			title="Couldn't load the settings list"
			message={nav.message}
			onRetry={nav.retry}
		/>
	{/await}
{/if}
