<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { ChevronRight, LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { THEME_REGISTRY } from '#lib/theme/theme-registry.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { hasAdminAccess } from '#lib/utils/admin-access.ts';
	import { routes } from '#lib/routes.ts';
	import { cn } from '#lib/utils.ts';
	import type { UserProviderInfo } from '#lib/types/index.ts';

	let storageProviders = $state<UserProviderInfo[] | null | undefined>(undefined);
	let managesServer = $state(false);

	let storageSummary = $derived.by(() => {
		if (authStore.user?.demo) return 'not part of the demo';
		if (storageProviders === undefined) return 'checking…';
		if (storageProviders === null) return 'couldn’t check';
		if (storageProviders.length === 0) return 'not set up';
		return storageProviders.map(p => p.displayName).join(' · ');
	});

	onMount(() => {
		void settingsStore.load();
		if (!authStore.user?.demo) {
			void providerApi
				.getProviders('storage')
				.then(list => (storageProviders = list))
				.catch(() => (storageProviders = null));
		}
		void signupApi
			.serverRules()
			.then(rules => (managesServer = hasAdminAccess(rules)))
			.catch(error => logLoadFailure(error, "Couldn't check server permissions"));
	});

	const MODE_LABEL = { light: 'Light', dark: 'Dark', system: 'Auto' } as const;
	const PRECISION_LABEL = { exact: 'Exact', approx: 'About 1 km', city: 'City' } as const;

	let user = $derived(authStore.user);
	let settings = $derived(settingsStore.settings);
	let path = $derived(page.url.pathname.replace(/\/$/, ''));

	let lookSummary = $derived.by(() => {
		const accent = THEME_REGISTRY[themeStore.themeId]?.label ?? 'Amber';
		const parts: string[] = [MODE_LABEL[themeStore.current], accent];
		if (settings) {
			parts.push(settings.unitPreferences?.distanceUnit === 'kilometers' ? 'Kilometers' : 'Miles');
			if (settings.currencyUnit) parts.push(settings.currencyUnit);
		}
		return parts.join(' · ');
	});

	type Section = {
		route:
			| typeof routes.settingsDisplay
			| typeof routes.settingsData
			| typeof routes.settingsConnections
			| typeof routes.settingsCommunity
			| typeof routes.settingsLocation;
		title: string;
		summary: string;
		current: boolean;
		hubDefault?: boolean;
	};

	let sections = $derived.by(() => {
		const list: Section[] = [
			{
				route: routes.settingsDisplay,
				title: 'Look and units',
				summary: lookSummary,
				current: path === resolve(routes.settingsDisplay),
				hubDefault: path === resolve(routes.settings)
			},
			{
				route: routes.settingsData,
				title: 'Your data',
				summary: `Export · Backups: ${storageSummary}`,
				current: path === resolve(routes.settingsData) || path === resolve(routes.settingsStorage)
			},
			{
				route: routes.settingsConnections,
				title: 'Connections',
				summary: 'Calendar, reminders, app, AI',
				current: path === resolve(routes.settingsConnections) || path === resolve(routes.settingsAi)
			}
		];
		list.push({
			route: routes.settingsLocation,
			title: 'Location',
			summary: settings?.locationEnabled
				? `Tagging on · ${PRECISION_LABEL[settings.locationPrecision ?? 'exact']}`
				: 'Off',
			current: path === resolve(routes.settingsLocation)
		});
		if (settings && settings.communityStatsMode !== 'off') {
			list.push({
				route: routes.settingsCommunity,
				title: 'Community comparisons',
				summary: settings.communityStatsOptIn ? 'Sharing anonymous averages' : 'Off',
				current: path === resolve(routes.settingsCommunity)
			});
		}
		return list;
	});

	let accountCurrent = $derived(
		path === resolve(routes.settingsAccount) || path === resolve(routes.settingsAccountDelete)
	);

	const rowClass =
		'group flex min-h-14 items-center gap-3 px-4 py-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring';

	let signingOut = $state(false);

	async function handleSignOut() {
		if (signingOut) return;
		signingOut = true;
		try {
			const { signOutOfDevice } = await import('#lib/utils/sign-out.ts');
			await signOutOfDevice();
		} catch (error) {
			appStore.showError(`Couldn't sign out. ${userFacingErrorMessage(error)}`);
		} finally {
			signingOut = false;
		}
	}
</script>

<nav aria-label="Settings sections" class="space-y-4">
	<a
		href={resolve(routes.settingsAccount)}
		aria-current={accountCurrent ? 'page' : undefined}
		class={cn(rowClass, 'rounded-lg border bg-card', accountCurrent && 'lg:bg-sunk')}
		data-testid="settings-account-row"
	>
		<span class="min-w-0 flex-1">
			<span class="block truncate font-medium group-hover:underline">
				{user?.displayName ?? 'Account'}
			</span>
			<span class="block truncate text-sm text-muted-foreground">
				{user?.demo ? 'Demo garage' : (user?.email ?? 'Name, sign-in and sessions')}
			</span>
		</span>
		<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
	</a>

	<ul class="divide-y rounded-lg border bg-card">
		{#each sections as section (section.route)}
			<li>
				<a
					href={resolve(section.route)}
					aria-current={section.current ? 'page' : undefined}
					class={cn(rowClass, (section.current || section.hubDefault) && 'lg:bg-sunk')}
				>
					<span class="min-w-0 flex-1">
						<span class="block font-medium group-hover:underline">{section.title}</span>
						<span class="block truncate text-sm text-muted-foreground">{section.summary}</span>
					</span>
					<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
				</a>
			</li>
		{/each}
		{#if managesServer}
			<li>
				<a href={resolve(routes.admin)} class={rowClass} data-testid="settings-server-link">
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
		<Button
			variant="outline"
			size="lg"
			class="w-full"
			onclick={handleSignOut}
			disabled={signingOut}
		>
			{#if signingOut}
				<LoaderCircle class="animate-spin" aria-hidden="true" />
				Signing out…
			{:else}
				Sign out
			{/if}
		</Button>
	{:else}
		<p class="text-sm text-muted-foreground">Leave the demo from the banner above</p>
	{/if}
</nav>
