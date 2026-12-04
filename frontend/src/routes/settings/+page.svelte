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
	import { LoaderCircle, ChevronRight, ArrowLeft } from '@lucide/svelte';
	import { page } from '$app/state';
	import { cn } from '#lib/utils.ts';
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { THEME_REGISTRY } from '#lib/theme/theme-registry.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Card, CardContent, CardHeader, CardTitle } from '#lib/components/ui/card/index.ts';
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
		UserSettings
	} from '#lib/types/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import type { UnitSwitchOffer } from '#lib/utils/vehicle-unit-switch.ts';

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

	type SectionId = 'display' | 'data' | 'connections' | 'community';
	const MODE_LABEL = { light: 'Light', dark: 'Dark', system: 'Auto' } as const;

	let sections = $derived.by(() => {
		const accent = THEME_REGISTRY[themeStore.themeId]?.label ?? 'Amber';
		const list: { id: SectionId; title: string; summary: string }[] = [
			{
				id: 'display',
				title: 'Look and units',
				summary: `${MODE_LABEL[themeStore.current]} · ${accent} · ${distanceUnit === 'miles' ? 'Miles' : 'Kilometers'} · ${currencyUnit}`
			},
			{ id: 'data', title: 'Your data', summary: 'Import, export, backups' },
			{ id: 'connections', title: 'Connections', summary: 'Calendar, phone reminders, AI helpers' }
		];
		if (settings && settings.communityStatsMode !== 'off') {
			list.push({
				id: 'community',
				title: 'Community comparisons',
				summary: settings.communityStatsOptIn ? 'Sharing anonymous averages' : 'Off'
			});
		}
		return list;
	});

	let active = $derived.by((): SectionId | null => {
		const id = page.url.searchParams.get('section');
		return sections.some(s => s.id === id) ? (id as SectionId) : null;
	});
	let shown = $derived<SectionId>(active ?? 'display');
	let shownTitle = $derived(sections.find(s => s.id === shown)?.title ?? 'Settings');

	function sectionHref(id: SectionId) {
		return `${resolve(routes.settings)}?section=${id}`;
	}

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
	let lastUnits: UnitPreferences | null = null;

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
		return Promise.all([settingsStore.load(), loadProviders()]);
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
			lastUnits = { ...settings.unitPreferences };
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

	const unitSwitcher = () => import('#lib/utils/vehicle-unit-switch.ts');
	let unitSwitch = $state<UnitSwitchOffer | null>(null);
	let unitSwitchOpen = $state(false);

	function stillChosen(offer: UnitSwitchOffer): boolean {
		const chosen = offer.change.key === 'distanceUnit' ? distanceUnit : volumeUnit;
		return chosen === offer.change.value;
	}

	async function offerVehicleSwitch(before: UnitPreferences, after: UnitPreferences) {
		if (user?.demo) return;
		const switcher = await unitSwitcher();
		const change = switcher.changedUnit(before, after);
		if (!change) return;
		const offer = await switcher.unitSwitchOffer(change);
		if (!offer) return;
		queuedSwitches = [...queuedSwitches.filter(q => q.change.key !== offer.change.key), offer];
	}

	let queuedSwitches = $state<UnitSwitchOffer[]>([]);

	$effect(() => {
		if (unitSwitchOpen || queuedSwitches.length === 0) return;
		const [next, ...rest] = queuedSwitches;
		queuedSwitches = rest;
		if (next && stillChosen(next)) {
			unitSwitch = next;
			unitSwitchOpen = true;
		}
	});

	async function switchAll() {
		if (!unitSwitch) return;
		const { success, error } = await (await unitSwitcher()).switchAndReport(unitSwitch);
		if (error) appStore.showError(error);
		if (success) appStore.showSuccess(success);
	}

	function saveUnits() {
		const before = lastUnits ?? settings?.unitPreferences;
		const after = { distanceUnit, volumeUnit, chargeUnit };
		lastUnits = after;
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
	<div class={cn('mb-6', active && 'hidden lg:block')}>
		<PageHeader variant="display" title="Settings" description="Manage your preferences and data" />
	</div>
	{#if active}
		<div class="mb-6 lg:hidden">
			<PageHeader title={shownTitle}>
				{#snippet back()}
					<Button
						variant="ghost"
						size="icon-lg"
						class="shrink-0"
						aria-label="Back to Settings"
						href={resolve(routes.settings)}
					>
						<ArrowLeft class="size-5" aria-hidden="true" />
					</Button>
				{/snippet}
			</PageHeader>
		</div>
	{/if}

	{#if loadError}
		<LoadErrorCard title="Couldn't load settings" message={loadError} onRetry={retryLoad} />
	{:else if !settings}
		<div class="flex items-center justify-center py-12">
			<LoaderCircle class="h-8 w-8 animate-spin text-primary" />
		</div>
	{:else}
		<div class="lg:grid lg:grid-cols-[18rem_minmax(0,1fr)] lg:items-start lg:gap-12">
			<nav
				aria-label="Settings sections"
				class={cn('space-y-6 lg:sticky lg:top-24', active && 'hidden lg:block')}
			>
				<a
					href={resolve(routes.profile)}
					class="group flex items-center gap-3 rounded-lg border bg-card px-4 py-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
					data-testid="settings-account-row"
				>
					<span class="min-w-0 flex-1">
						<span class="block truncate font-medium group-hover:underline">
							{user?.displayName ?? 'User'}
						</span>
						<span class="block truncate text-sm text-muted-foreground">
							{user?.demo ? 'Demo garage' : (user?.email ?? 'Profile')}
						</span>
					</span>
					<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
				</a>
				<ul class="divide-y rounded-lg border bg-card">
					{#each sections as s (s.id)}
						<li>
							<a
								href={sectionHref(s.id)}
								aria-current={shown === s.id && active ? 'page' : undefined}
								class={cn(
									'group flex min-h-14 items-center gap-3 px-4 py-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
									shown === s.id && 'lg:bg-sunk'
								)}
							>
								<span class="min-w-0 flex-1">
									<span class="block font-medium group-hover:underline">{s.title}</span>
									<span class="block truncate text-sm text-muted-foreground">{s.summary}</span>
								</span>
								<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
							</a>
						</li>
					{/each}
					{#if managesServer}
						<li>
							<a
								href={resolve(routes.admin)}
								class="group flex min-h-14 items-center gap-3 px-4 py-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
								data-testid="settings-server-link"
							>
								<span class="min-w-0 flex-1">
									<span class="block font-medium group-hover:underline">Admin</span>
									<span class="block text-sm text-muted-foreground">
										Users, roles and who can join this server
									</span>
								</span>
								<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
							</a>
						</li>
					{/if}
				</ul>
				{#if !user?.demo}
					<Button variant="outline" class="w-full" onclick={handleSignOut} disabled={signingOut}>
						{#if signingOut}
							<LoaderCircle class="animate-spin" aria-hidden="true" />
							Signing out…
						{:else}
							Sign out
						{/if}
					</Button>
				{/if}
			</nav>
			<div class={cn('min-w-0', !active && 'hidden lg:block')}>
				<h2 class="mb-4 hidden text-lg font-semibold lg:block">{shownTitle}</h2>
				{#if shown === 'display'}
					{@render display()}
				{:else if shown === 'data'}
					{@render data()}
				{:else if shown === 'connections'}
					{@render connections()}
				{:else}
					{@render community()}
				{/if}
			</div>
		</div>

		{#snippet display()}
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
			</div>
		{/snippet}

		{#snippet community()}
			{#if settings && settings.communityStatsMode !== 'off'}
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

		{#snippet data()}
			<div class="space-y-6">
				{#snippet storageCard()}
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
				{/snippet}

				<Card variant="section" role="region" aria-labelledby="settings-data">
					<CardHeader>
						<CardTitle level={2} id="settings-data" class="text-base">
							Import, export and restore
						</CardTitle>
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
				{@render storageCard()}
			</div>
		{/snippet}

		{#snippet connections()}
			<div class="space-y-6">
				<Card variant="section" role="region" aria-labelledby="settings-app">
					<CardHeader>
						<CardTitle level={2} id="settings-app" class="text-base">
							Calendar, notifications and the app
						</CardTitle>
					</CardHeader>
					<CardContent class="divide-y [&>*:first-child]:pt-0">
						{#await appCards then [{ default: PWAInstallCard }, { default: PushNotificationsCard }, { default: CalendarFeedCard }]}
							<CalendarFeedCard />
							<PushNotificationsCard />
							<PWAInstallCard />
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
		{/snippet}
	{/if}
</div>

<ConfirmDialog
	bind:open={unitSwitchOpen}
	title={unitSwitch?.title ?? ''}
	description={unitSwitch?.description ?? ''}
	confirmLabel="Switch all"
	cancelLabel="Only new vehicles"
	destructive={false}
	onConfirm={switchAll}
/>
