<script lang="ts">
	import { onMount } from 'svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';
	import SettingsLoaded from '#lib/components/settings/SettingsLoaded.svelte';
	import { createSettingsSaver } from '#lib/components/settings/settings-saver.svelte.ts';
	import type { CommunityStatsUpdate } from '#lib/types/index.ts';

	const saver = createSettingsSaver(() => undefined);

	onMount(() => trackPendingSave(() => saver.busy));

	const communityStatsCard = import('#lib/components/settings/cards/CommunityStatsCard.svelte');
	communityStatsCard.catch(() => undefined);

	async function saveCommunityStats(updates: CommunityStatsUpdate) {
		try {
			await saver.persist(updates);
		} catch (error) {
			appStore.showError(`Couldn't save community settings. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		appStore.showSuccess(communitySavedMessage(updates));
	}

	function communitySavedMessage(updates: CommunityStatsUpdate): string {
		if (updates.communityStatsOptIn === undefined) return 'Region saved';
		return updates.communityStatsOptIn ? 'Community stats turned on' : 'Community stats turned off';
	}
</script>

<svelte:head>
	<title>Community comparisons - VROOM Car Tracker</title>
	<meta
		name="description"
		content="Choose whether your vehicles join anonymous community averages"
	/>
</svelte:head>

<SettingsPageHeader
	title="Community comparisons"
	description="See how your vehicles compare with other people on this server."
/>

<SettingsLoaded>
	{#snippet children(settings)}
		{#if settings.communityStatsMode === 'off'}
			<p class="text-sm text-muted-foreground" data-testid="community-off">
				Community comparisons are turned off on this server.
			</p>
		{:else}
			{#await communityStatsCard then { default: CommunityStatsCard }}
				<CommunityStatsCard
					optIn={settings.communityStatsOptIn ?? false}
					region={settings.communityRegion ?? null}
					minGroup={settings.communityStatsMinGroup}
					onSave={saveCommunityStats}
				/>
			{:catch}
				<p class="text-sm text-destructive" role="alert" data-testid="community-load-error">
					Couldn't load community stats. Check your connection and reload.
				</p>
			{/await}
		{/if}
	{/snippet}
</SettingsLoaded>
