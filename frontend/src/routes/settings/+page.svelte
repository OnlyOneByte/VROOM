<script lang="ts">
	import { onMount } from 'svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { resolve } from '$app/paths';
	import { goto } from '$app/navigation';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { routes } from '#lib/routes.ts';
	import { LoaderCircle, ChevronRight, CircleAlert } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import {
		Card,
		CardAction,
		CardContent,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import UnitPreferencesCard from '#lib/components/settings/cards/UnitPreferencesCard.svelte';
	import ThemeCard from '#lib/components/settings/cards/ThemeCard.svelte';
	import ThemePickerCard from '#lib/components/settings/cards/ThemePickerCard.svelte';
	import { fetchLastSyncTime } from '#lib/utils/sync/sync-loader.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { hasAdminAccess } from '#lib/utils/admin-access.ts';
	import type {
		CommunityStatsUpdate,
		UnitPreferences,
		UserProviderInfo,
		UserSettings,
		Vehicle
	} from '#lib/types/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import {
		changedUnit,
		switchVehicleUnits,
		unitName,
		vehiclesToSwitch,
		type UnitSwitch
	} from '#lib/utils/vehicle-unit-switch.ts';

	let user = $derived(authStore.user);

	let signingOut = $state(false);

	async function handleSignOut() {
		if (signingOut) return;
		signingOut = true;
		try {
			await authStore.logout();
		} catch (error) {
			appStore.showError(`Couldn't sign out. ${userFacingErrorMessage(error)}`);
		} finally {
			signingOut = false;
		}
	}

	let settings = $derived(settingsStore.settings);
	let loadError = $derived(settingsStore.error && !settings ? settingsStore.error : null);

	let savesInFlight = $state(0);

	onMount(() => trackPendingSave(() => savesInFlight > 0));
	let isBackingUp = $state(false);
	let exportPhotos = $state(false);
	let photosAvailable = $derived(settings?.backupPhotosAvailable !== false);

	let distanceUnit = $state<'miles' | 'kilometers'>('miles');
	let volumeUnit = $state<'gallons_us' | 'gallons_uk' | 'liters'>('gallons_us');
	let chargeUnit = $state<'kwh'>('kwh');
	let currencyUnit = $state('USD');
	let businessMileageRate = $state(0);

	let storageProviders = $state<UserProviderInfo[] | null>(null);

	let storageSummary = $derived.by(() => {
		if (user?.demo) return 'Not part of the demo garage';
		if (storageProviders === null) return "Couldn't check your storage right now";
		if (storageProviders.length === 0) return 'Not set up yet';
		return storageProviders.map(p => p.displayName).join(' · ');
	});

	const AI_ANCHORS = new Set(['#settings-ai', '#receipt-scanning', '#assistant-providers']);

	const migrateCard = import('#lib/components/settings/cards/MigrateFromTrackerCard.svelte');
	migrateCard.catch(() => undefined);
	const restoreRow = import('#lib/components/settings/cards/RestoreFromFileRow.svelte');
	restoreRow.catch(() => undefined);
	const communityStatsCard = import('#lib/components/settings/cards/CommunityStatsCard.svelte');
	communityStatsCard.catch(() => undefined);
	const appCards = Promise.all([
		import('#lib/components/settings/cards/PwaInstallCard.svelte'),
		import('#lib/components/settings/cards/PushNotificationsCard.svelte'),
		import('#lib/components/settings/cards/CalendarFeedCard.svelte')
	]);
	appCards.catch(() => undefined);

	let isInitialized = $state(false);

	onMount(() => {
		if (location.hash === '#settings-connections') {
			void goto(resolve(routes.settingsStorage), { replaceState: true });
			return;
		}
		if (AI_ANCHORS.has(location.hash)) {
			const anchor = location.hash === '#settings-ai' ? '' : location.hash;
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- the path is resolved; only the card's anchor is added
			void goto(`${resolve(routes.settingsAi)}${anchor}`, { replaceState: true });
			return;
		}
		settingsStore.load();
		loadProviders();
	});

	function retryLoad() {
		settingsStore.load();
		loadProviders();
	}

	async function loadProviders() {
		if (user?.demo) return;
		storageProviders = await providerApi
			.getProviders('storage')
			.catch((): UserProviderInfo[] | null => null);
	}

	let managesServer = $state(false);

	onMount(async () => {
		try {
			managesServer = hasAdminAccess(await signupApi.serverRules());
		} catch (error) {
			logLoadFailure(error, "Couldn't check server permissions");
			managesServer = false;
		}
	});

	$effect(() => {
		if (settings && !isInitialized) {
			distanceUnit = settings.unitPreferences.distanceUnit;
			volumeUnit = settings.unitPreferences.volumeUnit;
			chargeUnit = settings.unitPreferences.chargeUnit;
			currencyUnit = settings.currencyUnit;
			businessMileageRate = settings.businessMileageRate ?? 0;
			isInitialized = true;
		}
	});

	let savesOverlapped = false;
	let saveGeneration = 0;

	async function persist(updates: Partial<UserSettings>) {
		if (savesInFlight > 0) savesOverlapped = true;
		saveGeneration++;
		savesInFlight++;
		try {
			await settingsStore.update(updates);
		} finally {
			savesInFlight--;
			if (savesInFlight === 0) void resyncAfterSaves();
		}
	}

	let resyncing = false;

	async function resyncAfterSaves() {
		if (resyncing) return;
		resyncing = true;
		try {
			while (savesOverlapped) {
				savesOverlapped = false;
				const generation = saveGeneration;
				await settingsStore.load().catch(() => undefined);
				if (saveGeneration !== generation) {
					savesOverlapped = true;
					if (savesInFlight > 0) return;
				}
			}
			if (savesInFlight === 0) isInitialized = false;
		} finally {
			resyncing = false;
		}
	}

	async function saveSettings(updates: Partial<UserSettings>, savedMessage: string) {
		try {
			await persist(updates);
			await fetchLastSyncTime();
			appStore.showSuccess(savedMessage);
			return true;
		} catch (error) {
			appStore.showError(`Couldn't save settings. ${userFacingErrorMessage(error)}`);
			return false;
		}
	}

	let unitSwitch = $state<{ change: UnitSwitch; vehicles: Vehicle[] } | null>(null);
	let unitSwitchOpen = $state(false);

	let unitSwitchTitle = $derived.by(() => {
		if (!unitSwitch) return '';
		const [first] = unitSwitch.vehicles;
		const which =
			unitSwitch.vehicles.length === 1 && first
				? getVehicleDisplayName(first)
				: `your ${unitSwitch.vehicles.length} vehicles`;
		return `Also switch ${which} to ${unitName(unitSwitch.change)}?`;
	});

	async function offerVehicleSwitch(before: UnitPreferences, after: UnitPreferences) {
		const change = changedUnit(before, after);
		if (!change || user?.demo) return;
		const vehicles = await vehicleApi.getVehicles().catch((): Vehicle[] => []);
		const mismatched = vehiclesToSwitch(vehicles, change);
		if (mismatched.length === 0) return;
		unitSwitch = { change, vehicles: mismatched };
		unitSwitchOpen = true;
	}

	async function switchAll() {
		if (!unitSwitch) return;
		const { change, vehicles } = unitSwitch;
		const failed = await switchVehicleUnits(vehicles, change);
		const switched = vehicles.length - failed.length;
		if (failed.length > 0) {
			const names = failed.map(getVehicleDisplayName).join(', ');
			appStore.showError(
				`Couldn't switch ${names}. Change ${failed.length === 1 ? 'it' : 'them'} from Edit vehicle.`
			);
		}
		if (switched > 0) {
			appStore.showSuccess(
				`Switched ${switched === 1 ? '1 vehicle' : `${switched} vehicles`} to ${unitName(change)}`
			);
		}
	}

	function saveUnits() {
		const before = settings?.unitPreferences;
		const after = { distanceUnit, volumeUnit, chargeUnit };
		void saveSettings({ unitPreferences: after }, 'Units saved').then(saved => {
			if (saved && before) void offerVehicleSwitch(before, after);
		});
	}

	function saveCurrency() {
		void saveSettings({ currencyUnit }, 'Currency saved');
	}

	function saveRate() {
		void saveSettings({ businessMileageRate }, 'Mileage rate saved');
	}

	async function saveCommunityStats(updates: CommunityStatsUpdate) {
		try {
			await persist(updates);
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

	function handleRestored() {
		settingsStore.load();
		isInitialized = false;
	}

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
	<title>Settings - VROOM Car Tracker</title>
	<meta name="description" content="Manage your preferences, units and storage" />
</svelte:head>

<div class="mx-auto w-full max-w-2xl lg:max-w-5xl">
	<div class="mb-6">
		<PageHeader title="Settings" description="Manage your preferences and data" />
	</div>

	{#if loadError}
		<div class="rounded-lg border bg-card p-6">
			<div class="mb-4 flex items-center gap-3 text-destructive">
				<CircleAlert class="h-5 w-5" />
				<p class="font-medium">Couldn't load settings</p>
			</div>
			<p class="mb-4 text-sm text-muted-foreground">{loadError}</p>
			<Button onclick={retryLoad}>Retry</Button>
		</div>
	{:else if !settings}
		<div class="flex items-center justify-center py-12">
			<LoaderCircle class="h-8 w-8 animate-spin text-primary" />
		</div>
	{:else}
		<div class="space-y-6">
			<div class="grid grid-cols-1 gap-x-12 gap-y-6 lg:grid-cols-2 lg:items-start">
				<div class="space-y-6">
					<ThemeCard />
					<ThemePickerCard />
					<UnitPreferencesCard
						bind:distanceUnit
						bind:volumeUnit
						bind:chargeUnit
						bind:currencyUnit
						bind:businessMileageRate
						onUnitsChange={saveUnits}
						onCurrencyChange={saveCurrency}
						onRateChange={saveRate}
					/>
					{#if settings.communityStatsMode !== 'off'}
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
				</div>
				<div class="space-y-6">
					<Card variant="section" role="region" aria-labelledby="settings-account">
						<CardHeader>
							<CardTitle level={2} id="settings-account" class="text-base">Account</CardTitle>
							<CardAction>
								<a
									href={resolve(routes.profile)}
									class="-my-3 flex min-h-10 items-center text-sm font-semibold text-accent-ink underline-offset-4 hover:underline"
								>
									Profile
								</a>
							</CardAction>
						</CardHeader>
						<CardContent class="divide-y">
							<div class="flex items-center justify-between gap-4 pb-3">
								<div class="min-w-0">
									<p class="truncate font-medium">{user?.displayName ?? 'User'}</p>
									{#if user?.demo}
										<p class="text-sm text-muted-foreground">
											Leave the demo from the banner above
										</p>
									{:else if user?.email}
										<p class="truncate text-sm text-muted-foreground">{user.email}</p>
									{/if}
								</div>
								{#if !user?.demo}
									<Button variant="outline" onclick={handleSignOut} disabled={signingOut}>
										{#if signingOut}
											<LoaderCircle class="animate-spin" aria-hidden="true" />
											Signing out…
										{:else}
											Sign out
										{/if}
									</Button>
								{/if}
							</div>
							{#if managesServer}
								<a
									href={resolve(routes.admin)}
									class="group flex items-center justify-between gap-4 rounded-md py-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
									data-testid="settings-server-link"
								>
									<span class="min-w-0">
										<span class="block font-medium underline-offset-4 group-hover:underline">
											Admin
										</span>
										<span class="block text-sm text-muted-foreground">
											Users, roles and who can join this server
										</span>
									</span>
									<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
								</a>
							{/if}
						</CardContent>
					</Card>

					<Card variant="section" role="region" aria-labelledby="settings-storage">
						<CardHeader>
							<CardTitle level={2} id="settings-storage" class="text-base">
								Backups and storage
							</CardTitle>
						</CardHeader>
						<CardContent data-testid="settings-storage-summary">
							<a
								href={resolve(routes.settingsStorage)}
								class="group flex items-center justify-between gap-4 rounded-md pb-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
								data-testid="settings-storage-link"
							>
								<span class="min-w-0">
									<span class="block font-medium underline-offset-4 group-hover:underline">
										Storage you own
									</span>
									<span class="block truncate text-sm text-muted-foreground">{storageSummary}</span>
								</span>
								<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
							</a>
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

					<Card variant="section" role="region" aria-labelledby="settings-data">
						<CardHeader>
							<CardTitle level={2} id="settings-data" class="text-base">Your data</CardTitle>
						</CardHeader>
						<CardContent class="divide-y [&>*:first-child]:pt-0">
							{#await migrateCard then { default: MigrateFromTrackerCard }}
								<MigrateFromTrackerCard />
							{:catch}
								<p
									class="py-3 text-sm text-destructive"
									role="alert"
									data-testid="migrate-load-error"
								>
									Couldn't load the migration tool. Check your connection and reload.
								</p>
							{/await}
							<div class="flex items-center justify-between gap-4 py-3">
								<div class="min-w-0">
									<p class="font-medium">Export everything</p>
									<p class="text-sm text-muted-foreground">
										A ZIP of your data you can restore later
									</p>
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
							{#if !user?.demo}
								{#await restoreRow then { default: RestoreFromFileRow }}
									<RestoreFromFileRow onRestored={handleRestored} />
								{:catch}
									<p
										class="py-3 text-sm text-destructive"
										role="alert"
										data-testid="restore-load-error"
									>
										Couldn't load Restore. Check your connection and reload.
									</p>
								{/await}
							{/if}
						</CardContent>
					</Card>

					<Card variant="section" role="region" aria-labelledby="settings-app">
						<CardHeader>
							<CardTitle level={2} id="settings-app" class="text-base">
								App, notifications and calendar
							</CardTitle>
						</CardHeader>
						<CardContent class="divide-y [&>*:first-child]:pt-0">
							{#await appCards then [{ default: PWAInstallCard }, { default: PushNotificationsCard }, { default: CalendarFeedCard }]}
								<PWAInstallCard />
								<PushNotificationsCard />
								<CalendarFeedCard />
							{:catch}
								<p
									class="py-3 text-sm text-destructive"
									role="alert"
									data-testid="app-cards-load-error"
								>
									Couldn't load these settings. Check your connection and reload.
								</p>
							{/await}
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	{/if}
</div>

<ConfirmDialog
	bind:open={unitSwitchOpen}
	title={unitSwitchTitle}
	description={unitSwitch?.change.key === 'distanceUnit'
		? `Existing readings are not converted. A saved 100 ${unitSwitch.change.value === 'kilometers' ? 'miles' : 'kilometers'} would read 100 ${unitSwitch.change.value}.`
		: `Existing fill-ups are not converted. A saved 10 keeps reading 10, now in ${unitSwitch ? unitName(unitSwitch.change) : ''}.`}
	confirmLabel="Switch all"
	cancelLabel="Only new vehicles"
	destructive={false}
	onConfirm={switchAll}
/>
