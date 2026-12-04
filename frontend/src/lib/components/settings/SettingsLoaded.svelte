<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { LoaderCircle } from '@lucide/svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { UserSettings } from '#lib/types/index.ts';

	let {
		children,
		onRetry = () => settingsStore.load()
	}: { children: Snippet<[UserSettings]>; onRetry?: () => Promise<unknown> } = $props();

	let settings = $derived(settingsStore.settings);
	let loadError = $derived(settingsStore.error && !settings ? settingsStore.error : null);

	onMount(() => {
		if (!settingsStore.settings && !settingsStore.error) void settingsStore.load();
	});
</script>

{#if loadError}
	<LoadErrorCard title="Couldn't load settings" message={loadError} {onRetry} />
{:else if !settings}
	<div class="flex items-center justify-center py-12" role="status">
		<LoaderCircle class="h-8 w-8 animate-spin text-primary" aria-hidden="true" />
		<span class="sr-only">Loading settings</span>
	</div>
{:else}
	{@render children(settings)}
{/if}
