<script lang="ts">
	import { resolve } from '$app/paths';
	import { ChevronRight } from '@lucide/svelte';
	import { routes } from '#lib/routes.ts';
	import { Card, CardContent, CardHeader, CardTitle } from '#lib/components/ui/card/index.ts';
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';

	const appCards = Promise.all([
		import('#lib/components/settings/cards/CalendarFeedCard.svelte'),
		import('#lib/components/settings/cards/PushNotificationsCard.svelte'),
		import('#lib/components/settings/cards/PwaInstallCard.svelte'),
		import('#lib/components/settings/cards/DeviceStorageCard.svelte')
	]);
	appCards.catch(() => undefined);
</script>

<svelte:head>
	<title>Connections - VROOM Car Tracker</title>
	<meta
		name="description"
		content="Your calendar link, reminder notifications, the installed app and AI helpers"
	/>
</svelte:head>

<SettingsPageHeader
	title="Connections"
	description="Calendar, phone reminders, the installed app and AI helpers."
/>

<div class="space-y-6">
	<Card variant="section" role="region" aria-labelledby="settings-app">
		<CardHeader>
			<CardTitle level={2} id="settings-app" class="text-base">
				Calendar, notifications and the app
			</CardTitle>
		</CardHeader>
		<CardContent class="divide-y [&>*:first-child]:pt-0">
			{#await appCards then [{ default: CalendarFeedCard }, { default: PushNotificationsCard }, { default: PWAInstallCard }, { default: DeviceStorageCard }]}
				<CalendarFeedCard />
				<div id="notifications" tabindex="-1" class="scroll-mt-24 outline-none">
					<PushNotificationsCard />
				</div>
				<div id="install" tabindex="-1" class="scroll-mt-24 outline-none">
					<PWAInstallCard />
				</div>
				<div id="device-storage" tabindex="-1" class="scroll-mt-24 outline-none">
					<DeviceStorageCard />
				</div>
			{:catch}
				<p class="py-3 text-sm text-destructive" role="alert" data-testid="app-cards-load-error">
					Couldn't load these settings. Check your connection and reload.
				</p>
			{/await}
		</CardContent>
	</Card>

	<Card variant="section" role="region" aria-labelledby="settings-ai-helpers">
		<CardHeader>
			<CardTitle level={2} id="settings-ai-helpers" class="text-base">AI helpers</CardTitle>
		</CardHeader>
		<CardContent data-testid="settings-ai-summary">
			<a
				href={resolve(routes.settingsAi)}
				class="group flex items-center justify-between gap-4 rounded-md pb-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
				data-testid="settings-ai-link"
			>
				<span class="min-w-0">
					<span class="block font-medium underline-offset-4 group-hover:underline">
						Receipt scanning and the assistant
					</span>
					<span class="block text-sm text-muted-foreground">
						Optional, with your own provider and key
					</span>
				</span>
				<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
			</a>
		</CardContent>
	</Card>
</div>
