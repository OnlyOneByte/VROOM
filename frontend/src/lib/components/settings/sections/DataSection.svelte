<script lang="ts">
	import { resolve } from '$app/paths';
	import { ChevronRight, LoaderCircle } from '@lucide/svelte';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { routes } from '#lib/routes.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Card, CardContent, CardHeader, CardTitle } from '#lib/components/ui/card/index.ts';
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';
	import SettingsLoaded from '#lib/components/settings/SettingsLoaded.svelte';

	let user = $derived(authStore.user);
	let isBackingUp = $state(false);
	let exportPhotos = $state(false);
	let photosAvailable = $derived(settingsStore.settings?.backupPhotosAvailable !== false);

	async function handleBackup() {
		isBackingUp = true;
		try {
			await settingsStore.downloadBackup({ photos: photosAvailable && exportPhotos });
			appStore.showSuccess('Backup downloaded successfully');
		} catch (error) {
			appStore.showError(`Couldn't download the backup. ${userFacingErrorMessage(error)}`);
		} finally {
			isBackingUp = false;
		}
	}
</script>

<svelte:head>
	<title>Your data - VROOM Car Tracker</title>
	<meta name="description" content="Export your data, and back it up to storage you own" />
</svelte:head>

<SettingsPageHeader
	title="Your data"
	description="Export a copy, or keep backups in storage you own."
/>

<SettingsLoaded>
	<div class="space-y-6">
		<Card
			variant="section"
			role="region"
			aria-labelledby="settings-export-title"
			id="export"
			tabindex={-1}
			class="scroll-mt-24 outline-none"
		>
			<CardHeader>
				<CardTitle level={2} id="settings-export-title" class="text-base">Export</CardTitle>
			</CardHeader>
			<CardContent class="divide-y [&>*:first-child]:pt-0">
				<div class="flex items-center justify-between gap-4 py-3">
					<div class="min-w-0">
						<p class="font-medium">Export everything</p>
						<p class="text-sm text-muted-foreground">A ZIP of your data you can restore later</p>
						{#if photosAvailable}
							<Label
								for="export-include-photos"
								class="-ml-1 mt-1 flex min-h-10 cursor-pointer items-center gap-3 rounded-md px-1 font-normal"
							>
								<Checkbox
									id="export-include-photos"
									bind:checked={exportPhotos}
									aria-describedby="export-photos-note"
								/>
								Include photos
							</Label>
							<p id="export-photos-note" class="text-sm text-muted-foreground">
								{exportPhotos
									? "Photos go in this file, up to this server's size limit."
									: "Off: photos stay in your storage and aren't in this file."}
							</p>
						{/if}
					</div>
					<Button variant="outline" onclick={handleBackup} disabled={isBackingUp}>
						{#if isBackingUp}
							<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
							Exporting…
						{:else}
							Export
						{/if}
					</Button>
				</div>
			</CardContent>
		</Card>

		<Card variant="section" role="region" aria-labelledby="settings-backups-title">
			<CardHeader>
				<CardTitle level={2} id="settings-backups-title" class="text-base">
					Backups and restore
				</CardTitle>
			</CardHeader>
			<CardContent class="divide-y [&>*:first-child]:pt-0">
				<a
					href={resolve(routes.settingsStorage)}
					class="group flex items-center justify-between gap-4 rounded-md py-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
					data-testid="settings-storage-link"
				>
					<span class="min-w-0">
						<span class="block font-medium underline-offset-4 group-hover:underline">
							Backups and storage
						</span>
						<span class="block text-sm text-muted-foreground">
							Storage you own, automatic backups and Back up now
						</span>
					</span>
					<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
				</a>
				{#if !user?.demo}
					<p class="py-3 text-sm text-muted-foreground" data-testid="settings-restore-pointer">
						To bring a backup back, use
						<a
							href="{resolve(routes.settingsStorage)}#storage-restore"
							class="font-semibold text-foreground underline underline-offset-4"
						>
							Restore in Backups and storage
						</a>
					</p>
				{/if}
			</CardContent>
		</Card>
	</div>
</SettingsLoaded>
